mod addresses;
mod assignments;
mod attachments;
mod briefing;
mod changes;
mod checkouts;
mod checks;
mod collaboration;
mod decisions;
mod discussions;
mod drafts;
mod envelopes;
mod environments;
mod exchange;
mod files;
mod handoff;
mod lan;
mod launch;
mod lifecycle;
mod publication;
mod managers;
mod mcp;
mod mesh;
mod migration;
mod preview;
mod remote_access;
mod rpc;
mod selection;
mod sessions;
mod team;
mod terminals;
mod tunnels;
mod watches;
mod work;
mod workspace;

pub use rpc::SupervisorRpc;

use crate::auth::RemoteAuth;
use crate::network::{
    derive_sas_code, detect_reachable_origins, non_loopback_bind_ips, spawn_lan_discovery,
};
use anyhow::{Context, Result, anyhow, bail};
use async_trait::async_trait;
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};
use tokio::io::AsyncWriteExt;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Mutex, RwLock, broadcast, mpsc, watch};
use tokio::task::JoinHandle;
use tracing::{debug, error, info, warn};
use wisp_drivers::{
    DriverEvent, DriverHandle, DriverRegistry, DriverStartContext, McpInjectionContext,
};
use wisp_net::{NetNode, PtyFrame, RpcHandler};
use wisp_proto::{
    ActorRef, AgentEnvelope, ApprovalDecision, BlobAttachment, DeliveryPriority, DeltaChannel,
    DiscoveredLanPeer, DrainFailure, DrainReport, DriverDescriptor, DriverHealth, DriverUpdateInfo,
    EndpointId, EventKind, EventRecord, MigrationAck, MigrationBundle, NativeStateRef, NodeInfo,
    PairedClientInfo, PairingTicket, PeerInfo, PeerRole, PendingApproval, PendingLanPairRequest,
    PlanSummary, PortTunnelInfo, PromptMode, ReachableOrigin, RemoteAuthStatus, RpcRequest,
    RpcResponse, SessionId, SessionPolicy, SessionState, SessionSummary, TargetRef, ThreadId,
    ThreadStatus, UserSettings, WorkspaceCommitResult, WorkspaceDeltaRef, WorkspaceDiffStatus,
    WorkspaceFilesResult, WorkspacePrResult, WorkspacePullResult, WorkspacePushResult,
    WorkspaceSpec, WsServerMessage, is_safe_id, new_approval_id, new_message_id, now_ms,
};
use wisp_store::{ApprovalResolveOutcome, Store};
use wisp_workspace::{
    BlobStore, MaterializedWorkspace, apply_delta_to_workspace, commit_workspace_changes,
    create_session_worktree_from, create_workspace_pr, inspect_workspace_diff_scoped,
    list_workspace_files, materialize_workspace_delta, pack_workspace_delta, push_workspace_branch,
    revert_workspace_changes,
};

#[derive(Debug, Clone)]
enum SessionOwner {
    Local,
    Remote(EndpointId),
}

struct ActiveTunnel {
    info: PortTunnelInfo,
    task: JoinHandle<()>,
}

#[derive(Debug, Clone, Default)]
pub struct EnvelopeOptions {
    pub correlation_id: Option<String>,
    pub attach_workspace: bool,
    pub priority: DeliveryPriority,
}

#[derive(Debug, Clone)]
struct StoredLanPair {
    request: PendingLanPairRequest,
    nonce: String,
    remote_addr_json: String,
    remote_drivers: Vec<DriverDescriptor>,
}

/// Durable Actor Supervisor + Iroh P2P Mesh Coordinator for a wisp node.
pub struct Supervisor {
    pub node_id: EndpointId,
    pub node_name: String,
    pub(crate) store: Arc<Store>,
    pub(crate) drivers: Arc<DriverRegistry>,
    blobs: Arc<BlobStore>,
    data_dir: PathBuf,
    actors: RwLock<HashMap<SessionId, Arc<Box<dyn DriverHandle>>>>,
    // Running actors keep their startup configuration until their current
    // turn finishes. The next dispatch must use a fresh actor.
    restart_after_turn: Mutex<HashMap<SessionId, selection::Selection>>,
    wake_locks: Mutex<HashMap<SessionId, Arc<Mutex<()>>>>,
    /// Ephemeral per-session tokens authenticating local MCP bridges to this daemon.
    mcp_tokens: Mutex<HashMap<SessionId, String>>,
    local_http_url: OnceLock<String>,
    http_port: AtomicU16,
    /// Shared HTTP client for preview reverse proxying (avoids per-request client construction).
    pub(crate) proxy_http_client: reqwest::Client,
    /// Broadcast bus consumed by local Web UI/TUI WebSockets.
    bus: broadcast::Sender<WsServerMessage>,
    /// Local-origin bus forwarded to remote Iroh subscribers (avoids relay loops).
    local_origin_bus: broadcast::Sender<WsServerMessage>,
    net: RwLock<Option<Arc<NetNode>>>,
    pairing_tokens: Mutex<HashMap<String, (PeerRole, i64)>>,
    /// Sliding window of recent failed `RpcRequest::Pair` timestamps (ms) for brute-force protection.
    failed_pair_attempts: Mutex<Vec<i64>>,
    online_peers: RwLock<HashSet<EndpointId>>,
    watched_peers: Mutex<HashSet<EndpointId>>,
    /// Active inbound `Subscribe` refcounts for passive client/viewer peers (browsers & mobile apps).
    client_subscribers: Mutex<HashMap<EndpointId, usize>>,
    /// Commands live until both pipes drain and their final event has been recorded.
    runs: Mutex<HashMap<String, (SessionId, Option<tokio::sync::oneshot::Sender<()>>)>>,
    check_logs: Mutex<HashMap<String, work::LiveLog>>,
    /// Local listeners forwarding traffic over Iroh port tunnels.
    tunnels: RwLock<HashMap<String, ActiveTunnel>>,
    terminals: terminals::Terminals,
    /// Serializes tunnel check-and-open so concurrent preview requests never open duplicates.
    tunnel_open_lock: Mutex<()>,
    /// Dual-trust Remote & Phone Access authentication manager.
    remote_auth: RwLock<Option<Arc<RemoteAuth>>>,
    /// Dynamically hot-bound non-loopback HTTP listeners for 1-click LAN/Tailscale phone pairing.
    extra_http_listeners: Mutex<Vec<JoinHandle<()>>>,
    /// Nearby Wisp nodes discovered on the local Wi-Fi/LAN via UDP multicast beacon.
    lan_peers: RwLock<HashMap<EndpointId, DiscoveredLanPeer>>,
    /// In-flight LAN 6-digit SAS pairing proposals (`scoped_key -> StoredLanPair`).
    pending_lan_pairs: Mutex<HashMap<String, StoredLanPair>>,
    /// Cached latest published versions for external coding agent CLIs (15-min TTL).
    driver_updates_cache: Mutex<Option<(Instant, Vec<DriverUpdateInfo>)>>,
    /// Serializes & coalesces back-to-back driver diagnostic probes to avoid CPU storms on upgrade exit.
    driver_refresh_lock: Mutex<Option<Instant>>,
    /// Graceful daemon shutdown signal watched by HTTP servers, LAN discovery, and background loops.
    shutdown_tx: watch::Sender<bool>,
    followups: broadcast::Sender<watches::Hint>,
}

impl Supervisor {
    pub fn new(
        node_id: EndpointId,
        node_name: String,
        store: Arc<Store>,
        drivers: Arc<DriverRegistry>,
    ) -> Result<Arc<Self>> {
        let data_dir = std::env::temp_dir().join(format!(
            "wisp_data_{}",
            ulid::Ulid::new().to_string().to_lowercase()
        ));
        let blobs = Arc::new(BlobStore::open(data_dir.join("blobs"))?);
        let sup = Self::new_with_data_dir(node_id, node_name, store, drivers, blobs, data_dir)?;
        sup.resume_watches()?;
        Ok(sup)
    }

    pub fn new_with_data_dir(
        node_id: EndpointId,
        node_name: String,
        store: Arc<Store>,
        drivers: Arc<DriverRegistry>,
        blobs: Arc<BlobStore>,
        data_dir: PathBuf,
    ) -> Result<Arc<Self>> {
        let (bus, _) = broadcast::channel(4096);
        let (local_origin_bus, _) = broadcast::channel(4096);
        let (shutdown_tx, _) = watch::channel(false);
        let proxy_http_client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        let reconciled = store.reconcile_after_restart()?;
        store.reconcile_assignments(&node_id)?;
        store.reconcile_watches()?;
        if !reconciled.is_empty() {
            info!(
                count = reconciled.len(),
                "reconciled stale sessions from prior daemon run to cold"
            );
        }
        let sup = Arc::new(Self {
            node_id,
            node_name,
            store,
            drivers,
            blobs,
            data_dir,
            actors: RwLock::new(HashMap::new()),
            restart_after_turn: Mutex::new(HashMap::new()),
            wake_locks: Mutex::new(HashMap::new()),
            mcp_tokens: Mutex::new(HashMap::new()),
            local_http_url: OnceLock::new(),
            http_port: AtomicU16::new(7420),
            proxy_http_client,
            bus,
            local_origin_bus,
            net: RwLock::new(None),
            pairing_tokens: Mutex::new(HashMap::new()),
            failed_pair_attempts: Mutex::new(Vec::new()),
            online_peers: RwLock::new(HashSet::new()),
            watched_peers: Mutex::new(HashSet::new()),
            client_subscribers: Mutex::new(HashMap::new()),
            runs: Mutex::new(HashMap::new()),
            check_logs: Mutex::new(HashMap::new()),
            tunnels: RwLock::new(HashMap::new()),
            terminals: terminals::Terminals::default(),
            tunnel_open_lock: Mutex::new(()),
            remote_auth: RwLock::new(None),
            extra_http_listeners: Mutex::new(Vec::new()),
            lan_peers: RwLock::new(HashMap::new()),
            pending_lan_pairs: Mutex::new(HashMap::new()),
            driver_updates_cache: Mutex::new(None),
            driver_refresh_lock: Mutex::new(None),
            shutdown_tx,
            followups: broadcast::channel(128).0,
        });

        if let Ok(local_sessions) = sup.list_local_sessions() {
            for s in local_sessions {
                let _ = sup.store.upsert_directory_summary(&s);
            }
        }
        Ok(sup)
    }

    pub fn blob_store(&self) -> Arc<BlobStore> {
        Arc::clone(&self.blobs)
    }

    pub fn set_local_http_url(&self, url: String) {
        let _ = self.local_http_url.set(url);
    }

    pub fn local_http_url(&self) -> Option<String> {
        self.local_http_url.get().cloned()
    }

    pub fn set_http_port(&self, port: u16) {
        self.http_port.store(port, Ordering::Relaxed);
    }

    pub fn http_port(&self) -> u16 {
        self.http_port.load(Ordering::Relaxed)
    }

    pub fn subscribe_shutdown(&self) -> watch::Receiver<bool> {
        self.shutdown_tx.subscribe()
    }

    /// Gracefully stop background tasks, hot-bound HTTP listeners, tunnels, active drivers, and networking.
    pub async fn shutdown(&self) {
        let _ = self.shutdown_tx.send(true);
        self.terminals.clear();
        {
            let mut tasks = self.extra_http_listeners.lock().await;
            for handle in tasks.drain(..) {
                handle.abort();
            }
        }
        {
            let mut tunnels = self.tunnels.write().await;
            for (_, t) in tunnels.drain() {
                t.task.abort();
            }
        }
        let running: Vec<(SessionId, Arc<Box<dyn DriverHandle>>)> = {
            let mut actors = self.actors.write().await;
            actors.drain().collect()
        };
        for (sid, handle) in running {
            let _ = handle.shutdown().await;
            self.cleanup_mcp_session(&sid).await;
        }
        if let Some(net) = self.net.write().await.take() {
            let _ = net.shutdown().await;
        }
    }

    pub async fn set_remote_auth(&self, auth: Arc<RemoteAuth>) {
        *self.remote_auth.write().await = Some(auth);
    }

    pub async fn remote_auth(&self) -> Option<Arc<RemoteAuth>> {
        self.remote_auth.read().await.clone()
    }

    /// Attach a live Iroh `NetNode`, start peer sync/subscription loops, and start outbox retries.
    pub async fn attach_net(self: &Arc<Self>, net: Arc<NetNode>) {
        *self.net.write().await = Some(net);

        if let Ok(peers) = self.store.list_peers() {
            for peer in peers {
                // Only actively poll & subscribe to daemon peers that host sessions;
                // passive browser/mobile clients (`Client`/`Viewer`) initiate connections inbound.
                if peer.role.hosts_sessions() {
                    self.ensure_peer_watcher(peer.endpoint_id).await;
                }
            }
        }
        self.spawn_outbox_retry_loop();
    }

    pub async fn net_node(&self) -> Option<Arc<NetNode>> {
        self.net.read().await.clone()
    }

    pub fn subscribe_bus(&self) -> broadcast::Receiver<WsServerMessage> {
        self.bus.subscribe()
    }

    pub fn settings(&self) -> UserSettings {
        self.store.get_settings().unwrap_or_default()
    }

    pub fn update_settings(&self, settings: UserSettings) -> Result<UserSettings> {
        let saved = self.store.save_settings(&settings)?;
        let _ = self.bus.send(WsServerMessage::SettingsUpdated {
            settings: saved.clone(),
        });
        Ok(saved)
    }

    pub fn node_info(&self) -> NodeInfo {
        let cwd = std::env::current_dir()
            .ok()
            .map(|p| p.display().to_string());
        let home_dir = std::env::var("HOME").ok();
        NodeInfo {
            node_id: self.node_id.clone(),
            node_name: self.node_name.clone(),
            version: env!("CARGO_PKG_VERSION").to_string(),
            drivers: self.drivers.descriptors(),
            cwd,
            home_dir,
            settings: self.settings(),
        }
    }

    fn tag_local(&self, mut summary: SessionSummary) -> SessionSummary {
        if summary.state != SessionState::Moved {
            summary.owner_node = self.node_id.clone();
            summary.owner_name = self.node_name.clone();
        }
        summary
    }

    fn emit_local(&self, event: EventRecord, summary: SessionSummary) {
        let tagged = self.tag_local(summary);
        let _ = self.store.upsert_directory_summary(&tagged);
        // Deltas advance the cursor but do not change session metadata. Sending
        // an entire summary per token dwarfs the actual text over a shared relay.
        let streaming = matches!(event.kind, EventKind::MessageDelta { .. });
        if matches!(event.kind, EventKind::EnvelopeReceived { .. })
            || (matches!(event.kind, EventKind::SessionStateChanged { .. })
                && matches!(tagged.state, SessionState::Cold | SessionState::Idle))
        {
            let _ = self
                .followups
                .send(watches::Hint::Session(tagged.session_id.clone()));
        }
        let mut remote = event.clone();
        // The normalized event suffices for live rendering. Full vendor payloads
        // remain in the event log, accessible through ListEvents and migration.
        remote.raw_payload = None;
        let _ = self.bus.send(WsServerMessage::Event { event });
        let _ = self
            .local_origin_bus
            .send(WsServerMessage::Event { event: remote });
        let sum_msg = WsServerMessage::SessionUpdated {
            session: tagged,
            work_changed: false,
        };
        let _ = self.bus.send(sum_msg.clone());
        if !streaming {
            let _ = self.local_origin_bus.send(sum_msg);
        }
    }

    /// Broadcast an ephemeral live event (such as `ToolCallDelta`) to local and remote
    /// subscribers without persisting it to SQLite.
    fn emit_ephemeral_event(&self, session_id: &str, kind: EventKind) {
        let event = EventRecord {
            session_id: session_id.to_string(),
            thread_id: String::new(),
            generation: 0,
            seq: 0,
            timestamp_ms: now_ms(),
            kind,
            raw_payload: None,
        };
        let msg = WsServerMessage::Event { event };
        let _ = self.bus.send(msg.clone());
        let _ = self.local_origin_bus.send(msg);
    }

    fn invalidate_work(&self, sid: &str) {
        // Clients still reconcile on reconnect and visibility changes.
        let Ok(session) = self.local_work_session(sid) else {
            return;
        };
        let msg = WsServerMessage::SessionUpdated {
            session: self.tag_local(session),
            work_changed: true,
        };
        let _ = self.bus.send(msg.clone());
        let _ = self.local_origin_bus.send(msg);
    }

    fn emit_summary_only(&self, summary: SessionSummary, from_local: bool) {
        let _ = self.store.upsert_directory_summary(&summary);
        let msg = WsServerMessage::SessionUpdated {
            session: summary,
            work_changed: false,
        };
        let _ = self.bus.send(msg.clone());
        if from_local {
            let _ = self.local_origin_bus.send(msg);
        }
    }

    async fn session_wake_lock(&self, session_id: &str) -> Arc<Mutex<()>> {
        let mut map = self.wake_locks.lock().await;
        // Some keys represent a single assignment, notice, or launch. Drop
        // idle entries in batches. Every holder and waiter keeps its own Arc.
        if map.len() >= 256 && !map.contains_key(session_id) {
            map.retain(|_, lock| Arc::strong_count(lock) > 1);
        }
        map.entry(session_id.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }

    // ── Blobs & Workspace Transfer ───────────────────────────────────────────
}

pub(crate) fn resolve_workspace_path(raw: &str) -> PathBuf {
    let trimmed = raw.trim();
    let expanded = if trimmed == "~" {
        std::env::var("HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|_| PathBuf::from(trimmed))
    } else if let Some(rest) = trimmed.strip_prefix("~/") {
        std::env::var("HOME")
            .map(|h| PathBuf::from(h).join(rest))
            .unwrap_or_else(|_| PathBuf::from(trimmed))
    } else {
        PathBuf::from(trimmed)
    };
    let joined = if expanded.is_absolute() {
        expanded
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(expanded)
    };
    std::fs::canonicalize(&joined).unwrap_or_else(|_| {
        let mut cleaned = PathBuf::new();
        for comp in joined.components() {
            if comp != std::path::Component::CurDir {
                cleaned.push(comp);
            }
        }
        cleaned
    })
}
