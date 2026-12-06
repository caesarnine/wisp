use crate::auth::RemoteAuth;
use crate::network::{
    derive_sas_code, detect_reachable_origins, non_loopback_bind_ips, spawn_lan_discovery,
};
use crate::pty::spawn_workspace_pty;
use anyhow::{Context, Result, anyhow, bail};
use async_trait::async_trait;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::AsyncWriteExt;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Mutex, RwLock, broadcast, mpsc};
use tokio::task::JoinHandle;
use tracing::{debug, error, info, warn};
use wisp_drivers::{
    DriverEvent, DriverHandle, DriverRegistry, DriverStartContext, McpInjectionContext,
};
use wisp_net::{NetNode, PtyFrame, RpcHandler};
use wisp_proto::{
    ActorRef, AgentEnvelope, ApprovalDecision, BlobAttachment, DeliveryPriority, DiscoveredLanPeer,
    DrainFailure, DrainReport, DriverDescriptor, DriverHealth, EndpointId, EventKind, EventRecord,
    MigrationAck, MigrationBundle, NativeStateRef, NodeInfo, PairedClientInfo, PairingTicket,
    PeerInfo, PeerRole, PendingApproval, PendingLanPairRequest, PortTunnelInfo, PromptMode,
    ReachableOrigin, RemoteAuthStatus, RpcRequest, RpcResponse, SessionId, SessionPolicy,
    SessionState, SessionSummary, TargetRef, ThreadId, ThreadStatus, WorkspaceCommitResult,
    WorkspaceDeltaRef, WorkspaceDiffStatus, WorkspacePullResult, WorkspaceSpec, WsServerMessage,
    new_approval_id, new_message_id, now_ms,
};
use wisp_store::{ApprovalResolveOutcome, Store};
use wisp_workspace::{
    BlobStore, MaterializedWorkspace, apply_delta_to_workspace, commit_workspace_changes,
    create_session_worktree, inspect_workspace_diff, materialize_workspace_delta,
    pack_workspace_delta, revert_workspace_changes,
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
    store: Arc<Store>,
    drivers: Arc<DriverRegistry>,
    blobs: Arc<BlobStore>,
    data_dir: PathBuf,
    actors: RwLock<HashMap<SessionId, Arc<Box<dyn DriverHandle>>>>,
    wake_locks: Mutex<HashMap<SessionId, Arc<Mutex<()>>>>,
    /// Ephemeral per-session tokens authenticating local MCP bridges to this daemon.
    mcp_tokens: Mutex<HashMap<SessionId, String>>,
    local_http_url: RwLock<Option<String>>,
    http_port: RwLock<u16>,
    /// Broadcast bus consumed by local Web UI/TUI WebSockets.
    bus: broadcast::Sender<WsServerMessage>,
    /// Local-origin bus forwarded to remote Iroh subscribers (avoids relay loops).
    local_origin_bus: broadcast::Sender<WsServerMessage>,
    net: RwLock<Option<Arc<NetNode>>>,
    pairing_tokens: Mutex<HashMap<String, (PeerRole, i64)>>,
    online_peers: RwLock<HashSet<EndpointId>>,
    watched_peers: Mutex<HashSet<EndpointId>>,
    /// Active local TCP listeners forwarding traffic to remote nodes over `/wisp/tunnel/1`.
    tunnels: RwLock<HashMap<String, ActiveTunnel>>,
    /// Dual-trust Remote & Phone Access authentication manager.
    remote_auth: RwLock<Option<Arc<RemoteAuth>>>,
    /// Dynamically hot-bound non-loopback HTTP listeners for 1-click LAN/Tailscale phone pairing.
    extra_http_listeners: Mutex<Vec<JoinHandle<()>>>,
    /// Nearby Wisp nodes discovered on the local Wi-Fi/LAN via UDP multicast beacon.
    lan_peers: RwLock<HashMap<EndpointId, DiscoveredLanPeer>>,
    /// In-flight LAN 6-digit SAS pairing proposals (`request_id -> StoredLanPair`).
    pending_lan_pairs: Mutex<HashMap<String, StoredLanPair>>,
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
        Self::new_with_data_dir(node_id, node_name, store, drivers, blobs, data_dir)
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
        let reconciled = store.reconcile_after_restart()?;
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
            wake_locks: Mutex::new(HashMap::new()),
            mcp_tokens: Mutex::new(HashMap::new()),
            local_http_url: RwLock::new(None),
            http_port: RwLock::new(7420),
            bus,
            local_origin_bus,
            net: RwLock::new(None),
            pairing_tokens: Mutex::new(HashMap::new()),
            online_peers: RwLock::new(HashSet::new()),
            watched_peers: Mutex::new(HashSet::new()),
            tunnels: RwLock::new(HashMap::new()),
            remote_auth: RwLock::new(None),
            extra_http_listeners: Mutex::new(Vec::new()),
            lan_peers: RwLock::new(HashMap::new()),
            pending_lan_pairs: Mutex::new(HashMap::new()),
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

    pub async fn set_local_http_url(&self, url: String) {
        *self.local_http_url.write().await = Some(url);
    }

    pub async fn set_http_port(&self, port: u16) {
        *self.http_port.write().await = port;
    }

    pub async fn http_port(&self) -> u16 {
        *self.http_port.read().await
    }

    pub async fn set_remote_auth(&self, auth: Arc<RemoteAuth>) {
        *self.remote_auth.write().await = Some(auth);
    }

    pub async fn remote_auth(&self) -> Option<Arc<RemoteAuth>> {
        self.remote_auth.read().await.clone()
    }

    /// Re-run live health & auth diagnostics on all drivers and broadcast the refreshed descriptors.
    pub async fn refresh_drivers(&self) -> Vec<DriverDescriptor> {
        let drivers = Arc::clone(&self.drivers);
        let refreshed = tokio::task::spawn_blocking(move || drivers.refresh_diagnostics())
            .await
            .unwrap_or_else(|_| self.drivers.descriptors());
        let _ = self.bus.send(WsServerMessage::DriversUpdated {
            drivers: refreshed.clone(),
        });
        if let Ok(peers) = self.list_peers().await {
            if let Some(local) = peers.into_iter().find(|p| p.is_local) {
                let _ = self.bus.send(WsServerMessage::PeerUpdated { peer: local });
            }
        }
        refreshed
    }

    /// Detect reachable non-loopback HTTP/HTTPS origins (Public URL, Tailscale, Wi-Fi/LAN) for QR pairing.
    pub async fn detect_reachable_origins(&self) -> Vec<ReachableOrigin> {
        let port = self.http_port().await;
        let pub_url = self
            .remote_auth()
            .await
            .and_then(|a| a.public_url.clone());
        tokio::task::spawn_blocking(move || detect_reachable_origins(port, pub_url.as_deref()))
            .await
            .unwrap_or_default()
    }

    /// Return current Remote & Phone access auth status enriched with auto-detected LAN/Tailscale origins.
    pub async fn remote_auth_status(&self, authenticated: bool) -> RemoteAuthStatus {
        let origins = self.detect_reachable_origins().await;
        if let Some(auth) = self.remote_auth().await {
            auth.status_with_origins(authenticated, origins)
        } else {
            RemoteAuthStatus {
                remote_access_enabled: false,
                require_auth_always: false,
                authenticated: true,
                bind_addr: "127.0.0.1:7420".into(),
                public_url: None,
                lan_listener_active: false,
                detected_origins: origins,
                paired_clients: Vec::new(),
            }
        }
    }

    pub fn emit_client_paired(&self, client: PairedClientInfo) {
        let _ = self.bus.send(WsServerMessage::ClientPaired { client });
    }

    /// Hot-bind authenticated HTTP/WS listeners on non-loopback LAN/Tailscale IPv4 interfaces
    /// without restarting the daemon or interrupting existing localhost WebSockets.
    pub async fn enable_remote_http_listeners(self: &Arc<Self>) -> Result<RemoteAuthStatus> {
        let Some(auth) = self.remote_auth().await else {
            bail!("remote auth not initialized");
        };
        if auth.is_non_loopback_bind() || auth.is_lan_listener_active() {
            return Ok(self.remote_auth_status(true).await);
        }
        let port = self.http_port().await;
        let ips = tokio::task::spawn_blocking(non_loopback_bind_ips)
            .await
            .unwrap_or_default();
        if ips.is_empty() {
            bail!("no active Wi-Fi/LAN or Tailscale IPv4 interface detected on this machine");
        }

        let mut tasks = self.extra_http_listeners.lock().await;
        let mut bound_any = false;
        let mut last_err: Option<anyhow::Error> = None;
        for ip in ips {
            let bind_addr = std::net::SocketAddr::new(ip, port);
            match TcpListener::bind(bind_addr).await {
                Ok(listener) => {
                    let app = crate::http::build_router(Arc::clone(self));
                    info!(addr = %bind_addr, "hot-bound remote LAN/Tailscale listener for phone access");
                    let handle = tokio::spawn(async move {
                        if let Err(err) = axum::serve(
                            listener,
                            app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
                        )
                        .await
                        {
                            warn!(?err, "hot-bound remote listener stopped");
                        }
                    });
                    tasks.push(handle);
                    bound_any = true;
                }
                Err(err) => {
                    warn!(addr = %bind_addr, ?err, "failed hot-binding interface");
                    last_err = Some(err.into());
                }
            }
        }
        drop(tasks);

        if !bound_any {
            if let Some(err) = last_err {
                return Err(err).context("binding LAN/Tailscale interface for phone access");
            }
            bail!("could not bind any LAN/Tailscale interface on port {port}");
        }
        auth.set_lan_listener_active(true);
        Ok(self.remote_auth_status(true).await)
    }

    pub async fn disable_remote_http_listeners(&self) -> Result<RemoteAuthStatus> {
        let mut tasks = self.extra_http_listeners.lock().await;
        for handle in tasks.drain(..) {
            handle.abort();
        }
        if let Some(auth) = self.remote_auth().await {
            auth.set_lan_listener_active(false);
        }
        Ok(self.remote_auth_status(true).await)
    }

    /// Start background UDP multicast LAN discovery so nearby Wisp machines appear automatically.
    pub fn start_lan_discovery(self: &Arc<Self>) {
        let sup_snap = Arc::clone(self);
        let snapshot: crate::network::LocalBeaconSnapshot = Arc::new(move || {
            let net = sup_snap.net.try_read().ok()?.clone()?;
            let addr_json = net.addr_json().ok()?;
            let port = sup_snap.http_port.try_read().ok().map(|p| *p).unwrap_or(7420);
            let drivers_ready: Vec<String> = sup_snap
                .drivers
                .descriptors()
                .into_iter()
                .filter(|d| d.name != "mock" && d.health == DriverHealth::Ready)
                .map(|d| d.name)
                .collect();
            Some((
                sup_snap.node_id.clone(),
                sup_snap.node_name.clone(),
                addr_json,
                port,
                drivers_ready,
            ))
        });

        let sup_rx = Arc::clone(self);
        let on_discovered: crate::network::LanBeaconCallback = Arc::new(move |mut peer| {
            let sup = Arc::clone(&sup_rx);
            tokio::spawn(async move {
                peer.already_paired = sup
                    .store
                    .is_peer_authorized(&peer.endpoint_id)
                    .unwrap_or(false);
                let is_new_or_changed = {
                    let mut map = sup.lan_peers.write().await;
                    let changed = map
                        .get(&peer.endpoint_id)
                        .map(|old| {
                            old.node_name != peer.node_name
                                || old.already_paired != peer.already_paired
                                || old.lan_ip != peer.lan_ip
                        })
                        .unwrap_or(true);
                    map.insert(peer.endpoint_id.clone(), peer.clone());
                    changed
                };
                if is_new_or_changed {
                    let _ = sup.bus.send(WsServerMessage::LanPeerDiscovered { peer });
                }
            });
        });

        spawn_lan_discovery(snapshot, on_discovered);
    }

    pub async fn register_lan_peer(&self, peer: DiscoveredLanPeer) {
        if peer.endpoint_id == self.node_id {
            return;
        }
        self.lan_peers
            .write()
            .await
            .insert(peer.endpoint_id.clone(), peer);
    }

    pub async fn list_lan_peers(&self) -> Vec<DiscoveredLanPeer> {
        let cutoff = now_ms() - 15_000;
        let mut map = self.lan_peers.write().await;
        map.retain(|_, p| p.last_seen_ms >= cutoff);
        let mut out: Vec<DiscoveredLanPeer> = map
            .values()
            .cloned()
            .map(|mut p| {
                p.already_paired = self
                    .store
                    .is_peer_authorized(&p.endpoint_id)
                    .unwrap_or(false);
                p
            })
            .collect();
        out.sort_by(|a, b| a.node_name.cmp(&b.node_name));
        out
    }

    pub async fn list_pending_lan_pairs(&self) -> Vec<PendingLanPairRequest> {
        let now = now_ms();
        let mut map = self.pending_lan_pairs.lock().await;
        map.retain(|_, v| v.request.expires_at_ms > now);
        let mut out: Vec<PendingLanPairRequest> =
            map.values().map(|v| v.request.clone()).collect();
        out.sort_by(|a, b| b.created_at_ms.cmp(&a.created_at_ms));
        out
    }

    /// Initiate zero-copy-paste LAN pairing with a discovered peer; returns a 6-digit SAS code.
    pub async fn propose_lan_pair(
        self: &Arc<Self>,
        target_endpoint_id: &str,
    ) -> Result<PendingLanPairRequest> {
        let discovered = self
            .lan_peers
            .read()
            .await
            .get(target_endpoint_id)
            .cloned()
            .ok_or_else(|| anyhow!("LAN peer '{target_endpoint_id}' not found (expired or offline)"))?;
        if discovered.endpoint_id == self.node_id {
            bail!("cannot pair a node with itself");
        }
        let net = self
            .net
            .read()
            .await
            .clone()
            .ok_or_else(|| anyhow!("iroh networking not enabled"))?;

        let request_id = format!("lpr_{}", ulid::Ulid::new().to_string().to_lowercase());
        let nonce = format!("n_{}", ulid::Ulid::new().to_string().to_lowercase());
        let sas_code = derive_sas_code(&self.node_id, &discovered.endpoint_id, &nonce);
        let now = now_ms();
        let req = PendingLanPairRequest {
            request_id: request_id.clone(),
            remote_endpoint_id: discovered.endpoint_id.clone(),
            remote_name: discovered.node_name.clone(),
            sas_code: sas_code.clone(),
            direction: "outgoing".into(),
            created_at_ms: now,
            expires_at_ms: now + 5 * 60 * 1000,
        };

        self.pending_lan_pairs.lock().await.insert(
            request_id.clone(),
            StoredLanPair {
                request: req.clone(),
                nonce: nonce.clone(),
                remote_addr_json: discovered.addr_json.clone(),
                remote_drivers: Vec::new(),
            },
        );

        let resp = net
            .call_addr(
                &discovered.addr_json,
                RpcRequest::LanPairPropose {
                    request_id: request_id.clone(),
                    nonce,
                    node_name: self.node_name.clone(),
                    addr_json: net.addr_json()?,
                    drivers: self.drivers.descriptors(),
                },
            )
            .await;

        match resp {
            Ok(RpcResponse::Ok) => Ok(req),
            Ok(RpcResponse::Error { message }) => {
                self.pending_lan_pairs.lock().await.remove(&request_id);
                bail!("LAN pair proposal rejected: {message}")
            }
            Err(err) => {
                self.pending_lan_pairs.lock().await.remove(&request_id);
                Err(err)
            }
            other => {
                self.pending_lan_pairs.lock().await.remove(&request_id);
                bail!("unexpected LAN pair proposal response: {other:?}")
            }
        }
    }

    /// Approve an incoming LAN pairing request (matching by `request_id` or 6-digit SAS code).
    pub async fn approve_lan_pair(self: &Arc<Self>, id_or_code: &str) -> Result<PeerInfo> {
        let needle = id_or_code.trim().replace([' ', '-'], "");
        let stored = {
            let mut map = self.pending_lan_pairs.lock().await;
            let now = now_ms();
            map.retain(|_, v| v.request.expires_at_ms > now);
            let key = map
                .iter()
                .find(|(k, v)| {
                    v.request.direction == "incoming"
                        && (k.as_str() == id_or_code.trim()
                            || v.request.sas_code.replace([' ', '-'], "") == needle)
                })
                .map(|(k, _)| k.clone())
                .ok_or_else(|| anyhow!("no incoming LAN pairing request matching '{id_or_code}'"))?;
            map.remove(&key).unwrap()
        };

        let net = self
            .net
            .read()
            .await
            .clone()
            .ok_or_else(|| anyhow!("iroh networking not enabled"))?;

        // Call back the initiator to complete mutual authorization
        let resp = net
            .call_addr(
                &stored.remote_addr_json,
                RpcRequest::LanPairApprove {
                    request_id: stored.request.request_id.clone(),
                    nonce: stored.nonce,
                    node_name: self.node_name.clone(),
                    addr_json: net.addr_json()?,
                    drivers: self.drivers.descriptors(),
                },
            )
            .await?;

        match resp {
            RpcResponse::Paired {
                node_id,
                node_name,
                role,
                addr_json,
                drivers,
            } => {
                let peer = PeerInfo {
                    endpoint_id: node_id.clone(),
                    label: node_name.clone(),
                    role,
                    is_local: false,
                    online: true,
                    addr_json: Some(addr_json),
                    drivers: if drivers.is_empty() {
                        stored.remote_drivers
                    } else {
                        drivers
                    },
                    last_seen_ms: Some(now_ms()),
                };
                self.store.upsert_peer(&peer)?;
                self.online_peers.write().await.insert(node_id.clone());
                let _ = self.bus.send(WsServerMessage::PeerUpdated {
                    peer: peer.clone(),
                });
                let _ = self.bus.send(WsServerMessage::LanPairResolved {
                    request_id: stored.request.request_id,
                    approved: true,
                    peer_label: Some(node_name),
                });
                self.ensure_peer_watcher(node_id).await;
                Ok(peer)
            }
            RpcResponse::Error { message } => bail!("initiator rejected LAN approval: {message}"),
            other => bail!("unexpected LanPairApprove response: {other:?}"),
        }
    }

    pub async fn decline_lan_pair(&self, request_id: &str) -> bool {
        let removed = self.pending_lan_pairs.lock().await.remove(request_id).is_some();
        if removed {
            let _ = self.bus.send(WsServerMessage::LanPairResolved {
                request_id: request_id.to_string(),
                approved: false,
                peer_label: None,
            });
        }
        removed
    }

    pub async fn issue_mcp_token(&self, session_id: &str) -> String {
        let mut map = self.mcp_tokens.lock().await;
        map.entry(session_id.to_string())
            .or_insert_with(|| format!("mcp_{}", ulid::Ulid::new().to_string().to_lowercase()))
            .clone()
    }

    async fn prepare_mcp_injection(&self, session_id: &str) -> Option<McpInjectionContext> {
        let daemon_url = self.local_http_url.read().await.clone()?;
        let token = self.issue_mcp_token(session_id).await;
        let wisp_binary = std::env::current_exe()
            .map(|p| p.display().to_string())
            .unwrap_or_else(|_| "wisp".into());

        let mcp_dir = self.data_dir.join("mcp");
        let _ = std::fs::create_dir_all(&mcp_dir);
        let config_file_path = mcp_dir.join(format!("{session_id}.json"));
        let cfg_json =
            wisp_mcp::build_mcp_config_json(&wisp_binary, &daemon_url, session_id, &token);
        if let Ok(bytes) = serde_json::to_vec_pretty(&cfg_json) {
            let _ = std::fs::write(&config_file_path, bytes);
        }

        Some(McpInjectionContext {
            wisp_binary,
            daemon_url,
            session_id: session_id.to_string(),
            token,
            config_file_path,
        })
    }

    /// Attach a live Iroh `NetNode`, start peer sync/subscription loops, and start outbox retries.
    pub async fn attach_net(self: &Arc<Self>, net: Arc<NetNode>) {
        *self.net.write().await = Some(net);

        if let Ok(peers) = self.store.list_peers() {
            for peer in peers {
                self.ensure_peer_watcher(peer.endpoint_id).await;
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

    pub fn node_info(&self) -> NodeInfo {
        NodeInfo {
            node_id: self.node_id.clone(),
            node_name: self.node_name.clone(),
            version: env!("CARGO_PKG_VERSION").to_string(),
            drivers: self.drivers.descriptors(),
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
        let ev_msg = WsServerMessage::Event { event };
        let sum_msg = WsServerMessage::SessionUpdated { session: tagged };
        let _ = self.bus.send(ev_msg.clone());
        let _ = self.bus.send(sum_msg.clone());
        let _ = self.local_origin_bus.send(ev_msg);
        let _ = self.local_origin_bus.send(sum_msg);
    }

    fn emit_summary_only(&self, summary: SessionSummary, from_local: bool) {
        let _ = self.store.upsert_directory_summary(&summary);
        let msg = WsServerMessage::SessionUpdated { session: summary };
        let _ = self.bus.send(msg.clone());
        if from_local {
            let _ = self.local_origin_bus.send(msg);
        }
    }

    async fn session_wake_lock(&self, session_id: &str) -> Arc<Mutex<()>> {
        let mut map = self.wake_locks.lock().await;
        map.entry(session_id.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }

    // ── Blobs & Workspace Transfer ───────────────────────────────────────────

    /// Ensure a BLAKE3 blob exists locally, fetching it over `/wisp/blob/1` from `source_node` if needed.
    pub async fn ensure_blob_local(&self, source_node: &str, hash: &str) -> Result<PathBuf> {
        if self.blobs.has(hash) {
            return self.blobs.blob_path(hash);
        }
        if source_node.is_empty() || source_node == self.node_id {
            bail!("blob '{hash}' not found in local blob store");
        }
        let net = self
            .net
            .read()
            .await
            .clone()
            .ok_or_else(|| anyhow!("iroh networking not enabled to fetch blob {hash}"))?;
        let peer = self
            .store
            .get_peer(source_node)?
            .ok_or_else(|| anyhow!("source peer '{source_node}' not paired"))?;
        net.fetch_blob(&peer.endpoint_id, peer.addr_json.as_deref(), hash, &self.blobs)
            .await?;
        self.blobs.blob_path(hash)
    }

    pub async fn read_blob_bytes(&self, hash: &str, source_node: Option<&str>) -> Result<Vec<u8>> {
        if !self.blobs.has(hash) {
            if let Some(src) = source_node {
                self.ensure_blob_local(src, hash).await?;
            }
        }
        self.blobs.read_bytes(hash)
    }

    async fn materialize_incoming_delta(
        &self,
        delta: &WorkspaceDeltaRef,
        subdir_name: &str,
        base_repo_hint: Option<&Path>,
    ) -> Result<MaterializedWorkspace> {
        self.ensure_blob_local(&delta.source_node, &delta.blob_hash)
            .await?;
        let dest = self.data_dir.join("workspaces").join(subdir_name);
        let blobs = self.blobs.clone();
        let delta_clone = delta.clone();
        let hint_owned = base_repo_hint.map(PathBuf::from);
        let mut mat = tokio::task::spawn_blocking(move || {
            materialize_workspace_delta(&blobs, &delta_clone, &dest, hint_owned.as_deref())
        })
        .await??;
        if let Ok(canon) = std::fs::canonicalize(&mat.path) {
            mat.path = canon;
        }
        Ok(mat)
    }

    async fn pack_local_workspace(&self, workspace_path: &Path) -> Result<WorkspaceDeltaRef> {
        let ws = workspace_path.to_path_buf();
        let blobs = self.blobs.clone();
        let node_id = self.node_id.clone();
        tokio::task::spawn_blocking(move || pack_workspace_delta(&ws, &blobs, &node_id)).await?
    }

    pub async fn publish_artifact(
        &self,
        session_id: &str,
        rel_or_abs_path: &str,
    ) -> Result<BlobAttachment> {
        self.publish_artifact_scoped(session_id, rel_or_abs_path, false)
            .await
    }

    pub async fn publish_artifact_scoped(
        &self,
        session_id: &str,
        rel_or_abs_path: &str,
        confine_to_workspace: bool,
    ) -> Result<BlobAttachment> {
        let row = self
            .store
            .get_session(session_id)?
            .ok_or_else(|| anyhow!("session {session_id} not found locally"))?;
        let ws_root = PathBuf::from(&row.summary.workspace_path);
        let raw_path = PathBuf::from(rel_or_abs_path);
        let full_path = if raw_path.is_absolute() {
            raw_path
        } else {
            ws_root.join(raw_path)
        };
        let blobs = self.blobs.clone();
        let attachment = tokio::task::spawn_blocking(move || -> Result<BlobAttachment> {
            let resolved = std::fs::canonicalize(&full_path)
                .map_err(|e| anyhow!("artifact path '{}' not found: {e}", full_path.display()))?;
            if confine_to_workspace {
                let canon_ws = std::fs::canonicalize(&ws_root).map_err(|e| {
                    anyhow!("session workspace '{}' not found: {e}", ws_root.display())
                })?;
                if !resolved.starts_with(&canon_ws) {
                    bail!(
                        "policy forbids sharing artifact outside session workspace: {}",
                        resolved.display()
                    );
                }
            }
            blobs.ingest_artifact(&resolved)
        })
        .await??;

        let (ev, sum) = self.store.append_event(
            session_id,
            EventKind::ArtifactPublished {
                name: attachment.name.clone(),
                blob_hash: attachment.blob_hash.clone(),
                mime: attachment.mime.clone(),
                bytes: attachment.bytes,
            },
            None,
        )?;
        self.emit_local(ev, sum);
        Ok(attachment)
    }

    // ── Peers & Pairing ──────────────────────────────────────────────────────

    pub async fn list_peers(&self) -> Result<Vec<PeerInfo>> {
        let addr_json = match self.net.read().await.as_ref() {
            Some(n) => n.addr_json().ok(),
            None => None,
        };
        let mut out = vec![PeerInfo {
            endpoint_id: self.node_id.clone(),
            label: self.node_name.clone(),
            role: PeerRole::Owner,
            is_local: true,
            online: true,
            addr_json,
            drivers: self.drivers.descriptors(),
            last_seen_ms: Some(now_ms()),
        }];

        let online = self.online_peers.read().await;
        for mut p in self.store.list_peers()? {
            p.online = online.contains(&p.endpoint_id);
            out.push(p);
        }
        Ok(out)
    }

    pub async fn create_pairing_ticket(
        &self,
        role: PeerRole,
        ttl_secs: u64,
    ) -> Result<(String, PairingTicket)> {
        let net = self
            .net
            .read()
            .await
            .clone()
            .ok_or_else(|| anyhow!("iroh networking is not enabled on this supervisor"))?;
        let token = format!("tok_{}", ulid::Ulid::new().to_string().to_lowercase());
        let expires_at_ms = now_ms() + (ttl_secs as i64) * 1000;
        self.pairing_tokens
            .lock()
            .await
            .insert(token.clone(), (role, expires_at_ms));

        let ticket = PairingTicket {
            endpoint_id: self.node_id.clone(),
            node_name: self.node_name.clone(),
            addr_json: net.addr_json()?,
            token,
            role,
            expires_at_ms,
        };
        let encoded = ticket.encode()?;
        Ok((encoded, ticket))
    }

    pub async fn join_pairing_ticket(self: &Arc<Self>, raw_ticket: &str) -> Result<PeerInfo> {
        let ticket = PairingTicket::decode(raw_ticket).map_err(|e| anyhow!(e))?;
        if ticket.endpoint_id == self.node_id {
            bail!("cannot pair a node with itself");
        }
        if now_ms() > ticket.expires_at_ms {
            bail!("pairing ticket has expired");
        }
        let net = self
            .net
            .read()
            .await
            .clone()
            .ok_or_else(|| anyhow!("iroh networking is not enabled on this supervisor"))?;

        let resp = net
            .call_addr(
                &ticket.addr_json,
                RpcRequest::Pair {
                    token: ticket.token,
                    node_name: self.node_name.clone(),
                    addr_json: net.addr_json()?,
                    drivers: self.drivers.descriptors(),
                },
            )
            .await?;

        match resp {
            RpcResponse::Paired {
                node_id,
                node_name,
                role,
                addr_json,
                drivers,
            } => {
                let peer = PeerInfo {
                    endpoint_id: node_id.clone(),
                    label: node_name,
                    role,
                    is_local: false,
                    online: true,
                    addr_json: Some(addr_json),
                    drivers,
                    last_seen_ms: Some(now_ms()),
                };
                self.store.upsert_peer(&peer)?;
                self.online_peers.write().await.insert(node_id.clone());
                let _ = self.bus.send(WsServerMessage::PeerUpdated {
                    peer: peer.clone(),
                });
                self.ensure_peer_watcher(node_id).await;
                Ok(peer)
            }
            RpcResponse::Error { message } => bail!("pairing rejected: {message}"),
            other => bail!("unexpected pair response: {other:?}"),
        }
    }

    async fn resolve_peer_query(&self, query: &str) -> Result<Option<PeerInfo>> {
        if query.eq_ignore_ascii_case("local")
            || query.eq_ignore_ascii_case(&self.node_name)
            || query == self.node_id
            || self.node_id.starts_with(query)
        {
            return Ok(None);
        }
        let peer = self
            .store
            .find_peer_by_name_or_id(query)?
            .ok_or_else(|| anyhow!("unknown node/peer '{query}'"))?;
        Ok(Some(peer))
    }

    async fn call_remote(&self, peer_id: &str, req: RpcRequest) -> Result<RpcResponse> {
        let net = self
            .net
            .read()
            .await
            .clone()
            .ok_or_else(|| anyhow!("iroh networking not enabled"))?;
        let peer = self
            .store
            .get_peer(peer_id)?
            .ok_or_else(|| anyhow!("peer {peer_id} not paired"))?;
        let resp = net
            .call_peer(&peer.endpoint_id, peer.addr_json.as_deref(), req)
            .await?;
        if let RpcResponse::Error { message } = resp {
            bail!("remote peer {} error: {message}", peer.label);
        }
        Ok(resp)
    }

    fn route_owner(&self, session_id: &str) -> Result<SessionOwner> {
        if let Some(local) = self.store.get_session(session_id)? {
            if local.summary.state != SessionState::Moved {
                return Ok(SessionOwner::Local);
            }
            if let Some((dir_owner, dir_gen)) = self.store.get_directory_owner(session_id)? {
                if dir_gen >= local.summary.generation && dir_owner != self.node_id {
                    return Ok(SessionOwner::Remote(dir_owner));
                }
            }
            if let Some(moved_to) = local.summary.moved_to_endpoint {
                if moved_to != self.node_id {
                    return Ok(SessionOwner::Remote(moved_to));
                }
            }
        }
        if let Some((owner, _gen)) = self.store.get_directory_owner(session_id)? {
            if owner == self.node_id {
                return Ok(SessionOwner::Local);
            }
            return Ok(SessionOwner::Remote(owner));
        }
        bail!("session {session_id} not found locally or in fleet directory")
    }

    // ── Background Peer Watcher & Outbox Retries ─────────────────────────────

    async fn ensure_peer_watcher(self: &Arc<Self>, peer_id: EndpointId) {
        {
            let mut watched = self.watched_peers.lock().await;
            if !watched.insert(peer_id.clone()) {
                return;
            }
        }
        let sup = Arc::clone(self);
        tokio::spawn(async move {
            loop {
                let Some(net) = sup.net.read().await.clone() else {
                    break;
                };
                let Ok(Some(mut peer)) = sup.store.get_peer(&peer_id) else {
                    sup.watched_peers.lock().await.remove(&peer_id);
                    break;
                };

                match net
                    .call_peer(&peer.endpoint_id, peer.addr_json.as_deref(), RpcRequest::NodeStatus)
                    .await
                {
                    Ok(RpcResponse::NodeStatus { info, sessions }) => {
                        peer.label = info.node_name;
                        peer.drivers = info.drivers;
                        peer.last_seen_ms = Some(now_ms());
                        peer.online = true;
                        let _ = sup.store.upsert_peer(&peer);
                        sup.online_peers.write().await.insert(peer_id.clone());
                        let _ = sup.bus.send(WsServerMessage::PeerUpdated { peer: peer.clone() });
                        for s in sessions {
                            if s.state != SessionState::Moved {
                                let _ = sup.store.upsert_directory_summary(&s);
                                let _ = sup.bus.send(WsServerMessage::SessionUpdated { session: s });
                            }
                        }

                        let (tx, mut rx) = mpsc::channel::<WsServerMessage>(256);
                        let sup_fwd = Arc::clone(&sup);
                        let fwd_task = tokio::spawn(async move {
                            while let Some(msg) = rx.recv().await {
                                match &msg {
                                    WsServerMessage::SessionUpdated { session } => {
                                        if session.state != SessionState::Moved {
                                            let _ = sup_fwd.store.upsert_directory_summary(session);
                                        }
                                        let _ = sup_fwd.bus.send(msg);
                                    }
                                    WsServerMessage::Event { .. } => {
                                        let _ = sup_fwd.bus.send(msg);
                                    }
                                    _ => {}
                                }
                            }
                        });

                        let _ = net
                            .subscribe_peer(&peer.endpoint_id, peer.addr_json.as_deref(), tx)
                            .await;
                        fwd_task.abort();
                    }
                    Ok(_) | Err(_) => {
                        debug!(peer = %peer_id, "peer currently unreachable; will retry");
                    }
                }

                sup.online_peers.write().await.remove(&peer_id);
                peer.online = false;
                let _ = sup.bus.send(WsServerMessage::PeerUpdated { peer });
                tokio::time::sleep(Duration::from_secs(3)).await;
            }
        });
    }

    fn spawn_outbox_retry_loop(self: &Arc<Self>) {
        let sup = Arc::clone(self);
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(2));
            loop {
                interval.tick().await;
                let now = now_ms();
                let Ok(due) = sup.store.list_due_outbox(now) else {
                    continue;
                };
                for item in due {
                    if now > item.expires_at_ms {
                        let _ = sup.store.mark_outbox_expired(&item.msg_id);
                        continue;
                    }
                    if item.target_endpoint == sup.node_id {
                        if sup.deliver_envelope(item.envelope).await.is_ok() {
                            let _ = sup.store.mark_outbox_acked(&item.msg_id);
                        }
                        continue;
                    }
                    match sup
                        .call_remote(
                            &item.target_endpoint,
                            RpcRequest::DeliverEnvelope {
                                envelope: item.envelope,
                            },
                        )
                        .await
                    {
                        Ok(RpcResponse::Ok) => {
                            let _ = sup.store.mark_outbox_acked(&item.msg_id);
                        }
                        _ => {
                            let next_attempts = item.attempts + 1;
                            let backoff_ms = (2000i64 * (1i64 << next_attempts.min(5))).min(60_000);
                            let _ = sup.store.schedule_outbox_retry(
                                &item.msg_id,
                                next_attempts,
                                now + backoff_ms,
                            );
                        }
                    }
                }
            }
        });
    }

    // ── Local & Routed Session Operations ────────────────────────────────────

    pub fn list_local_sessions(&self) -> Result<Vec<SessionSummary>> {
        Ok(self
            .store
            .list_sessions()?
            .into_iter()
            .filter(|s| s.state != SessionState::Moved)
            .map(|s| self.tag_local(s))
            .collect())
    }

    pub fn list_sessions(&self) -> Result<Vec<SessionSummary>> {
        let mut by_id: HashMap<SessionId, SessionSummary> = HashMap::new();
        for s in self.list_local_sessions()? {
            by_id.insert(s.session_id.clone(), s);
        }
        for remote in self.store.list_remote_directory_summaries(&self.node_id)? {
            match by_id.get(&remote.session_id) {
                Some(existing) if existing.generation > remote.generation => {}
                _ => {
                    by_id.insert(remote.session_id.clone(), remote);
                }
            }
        }
        let mut all: Vec<SessionSummary> = by_id.into_values().collect();
        all.sort_by(|a, b| b.updated_at_ms.cmp(&a.updated_at_ms));
        Ok(all)
    }

    pub fn list_events_after(&self, session_id: &str, after_seq: u64) -> Result<Vec<EventRecord>> {
        self.store.list_events_after(session_id, after_seq)
    }

    pub async fn list_events_routed(
        &self,
        session_id: &str,
        after_seq: u64,
    ) -> Result<Vec<EventRecord>> {
        match self.route_owner(session_id)? {
            SessionOwner::Local => self.store.list_events_after(session_id, after_seq),
            SessionOwner::Remote(peer_id) => {
                match self
                    .call_remote(
                        &peer_id,
                        RpcRequest::ListEvents {
                            session_id: session_id.to_string(),
                            after_seq,
                        },
                    )
                    .await?
                {
                    RpcResponse::Events { events } => Ok(events),
                    other => bail!("unexpected ListEvents response: {other:?}"),
                }
            }
        }
    }

    pub fn list_pending_approvals(&self, session_id: Option<&str>) -> Result<Vec<PendingApproval>> {
        self.store.list_pending_approvals(session_id)
    }

    pub async fn list_approvals_routed(&self, session_id: &str) -> Result<Vec<PendingApproval>> {
        match self.route_owner(session_id)? {
            SessionOwner::Local => self.store.list_pending_approvals(Some(session_id)),
            SessionOwner::Remote(peer_id) => {
                match self
                    .call_remote(
                        &peer_id,
                        RpcRequest::ListApprovals {
                            session_id: session_id.to_string(),
                        },
                    )
                    .await?
                {
                    RpcResponse::Approvals { approvals } => Ok(approvals),
                    other => bail!("unexpected ListApprovals response: {other:?}"),
                }
            }
        }
    }

    pub async fn spawn_session_on(
        self: &Arc<Self>,
        target_node: Option<String>,
        title: Option<String>,
        thread_id: Option<ThreadId>,
        driver_name: String,
        workspace: WorkspaceSpec,
        initial_prompt: Option<String>,
        policy: SessionPolicy,
    ) -> Result<SessionSummary> {
        self.spawn_session_on_with_delta(
            target_node,
            title,
            thread_id,
            driver_name,
            workspace,
            initial_prompt,
            policy,
            None,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn spawn_session_on_with_delta(
        self: &Arc<Self>,
        target_node: Option<String>,
        title: Option<String>,
        thread_id: Option<ThreadId>,
        driver_name: String,
        workspace: WorkspaceSpec,
        initial_prompt: Option<String>,
        policy: SessionPolicy,
        workspace_delta: Option<WorkspaceDeltaRef>,
    ) -> Result<SessionSummary> {
        self.spawn_session_on_opts(
            target_node,
            title,
            thread_id,
            driver_name,
            workspace,
            initial_prompt,
            policy,
            workspace_delta,
            false,
            None,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn spawn_session_on_opts(
        self: &Arc<Self>,
        target_node: Option<String>,
        title: Option<String>,
        thread_id: Option<ThreadId>,
        driver_name: String,
        workspace: WorkspaceSpec,
        initial_prompt: Option<String>,
        policy: SessionPolicy,
        workspace_delta: Option<WorkspaceDeltaRef>,
        isolate_worktree: bool,
        branch: Option<String>,
    ) -> Result<SessionSummary> {
        if let Some(q) = target_node.filter(|s| !s.trim().is_empty()) {
            if let Some(peer) = self.resolve_peer_query(&q).await? {
                match self
                    .call_remote(
                        &peer.endpoint_id,
                        RpcRequest::SpawnSession {
                            title,
                            thread_id,
                            driver: driver_name,
                            workspace,
                            initial_prompt,
                            policy,
                            workspace_delta,
                            isolate_worktree,
                            branch,
                        },
                    )
                    .await?
                {
                    RpcResponse::Session { session } => {
                        self.emit_summary_only(session.clone(), false);
                        return Ok(session);
                    }
                    other => bail!("unexpected remote SpawnSession response: {other:?}"),
                }
            }
        }
        self.spawn_session_with_opts(
            title,
            thread_id,
            driver_name,
            workspace,
            initial_prompt,
            policy,
            workspace_delta,
            isolate_worktree,
            branch,
        )
        .await
    }

    pub async fn spawn_session(
        self: &Arc<Self>,
        title: Option<String>,
        thread_id: Option<ThreadId>,
        driver_name: String,
        workspace: WorkspaceSpec,
        initial_prompt: Option<String>,
        policy: SessionPolicy,
    ) -> Result<SessionSummary> {
        self.spawn_session_with_opts(
            title,
            thread_id,
            driver_name,
            workspace,
            initial_prompt,
            policy,
            None,
            false,
            None,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn spawn_session_with_delta(
        self: &Arc<Self>,
        title: Option<String>,
        thread_id: Option<ThreadId>,
        driver_name: String,
        workspace: WorkspaceSpec,
        initial_prompt: Option<String>,
        policy: SessionPolicy,
        workspace_delta: Option<WorkspaceDeltaRef>,
    ) -> Result<SessionSummary> {
        self.spawn_session_with_opts(
            title,
            thread_id,
            driver_name,
            workspace,
            initial_prompt,
            policy,
            workspace_delta,
            false,
            None,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn spawn_session_with_opts(
        self: &Arc<Self>,
        title: Option<String>,
        thread_id: Option<ThreadId>,
        driver_name: String,
        workspace: WorkspaceSpec,
        initial_prompt: Option<String>,
        policy: SessionPolicy,
        workspace_delta: Option<WorkspaceDeltaRef>,
        isolate_worktree: bool,
        branch: Option<String>,
    ) -> Result<SessionSummary> {
        if self.drivers.get(&driver_name).is_none() {
            bail!("unknown driver '{driver_name}'");
        }

        let mut materialized_note: Option<String> = None;
        let resolved_ws = if let Some(ref delta) = workspace_delta {
            let hint_path = resolve_workspace_path(&workspace.path);
            let hint_opt = if hint_path.exists() {
                Some(hint_path.as_path())
            } else {
                None
            };
            let subdir = format!(
                "spawn_{}",
                ulid::Ulid::new().to_string().to_lowercase()
            );
            let mat = self
                .materialize_incoming_delta(delta, &subdir, hint_opt)
                .await?;
            materialized_note = Some(mat.summary);
            mat.path
        } else if isolate_worktree {
            let base = resolve_workspace_path(&workspace.path);
            let wt_tag = format!("wt_{}", ulid::Ulid::new().to_string().to_lowercase());
            let data_dir = self.data_dir.clone();
            let br = branch.clone();
            let wt = tokio::task::spawn_blocking(move || {
                create_session_worktree(&base, &data_dir, &wt_tag, br.as_deref())
            })
            .await??;
            materialized_note = Some(format!(
                "Isolated git worktree created at {}{}",
                wt.display(),
                branch
                    .as_deref()
                    .filter(|s| !s.trim().is_empty())
                    .map(|b| format!(" (branch {b})"))
                    .unwrap_or_default()
            ));
            wt
        } else {
            resolve_workspace_path(&workspace.path)
        };

        let ws = WorkspaceSpec {
            path: resolved_ws.display().to_string(),
            repo_url: workspace.repo_url,
        };
        let title = title
            .filter(|t| !t.trim().is_empty())
            .unwrap_or_else(|| format!("{driver_name} session"));

        let (summary, created_ev) =
            self.store
                .create_session(title, thread_id, driver_name, ws, policy, None)?;
        let tagged = self.tag_local(summary);
        self.emit_local(created_ev, tagged.clone());

        if let Some(note) = materialized_note {
            if let Ok((ev, sum)) = self.store.append_event(
                &tagged.session_id,
                EventKind::MigrationNote { text: note },
                None,
            ) {
                self.emit_local(ev, sum);
            }
        }

        if let Some(prompt) = initial_prompt.filter(|p| !p.trim().is_empty()) {
            let sid = tagged.session_id.clone();
            let sup = Arc::clone(self);
            tokio::spawn(async move {
                if let Err(err) = sup
                    .send_prompt(&sid, prompt, PromptMode::FollowUp, "operator".into())
                    .await
                {
                    warn!(session_id = %sid, ?err, "initial prompt failed");
                }
            });
        }

        Ok(tagged)
    }

    async fn ensure_warm(
        self: &Arc<Self>,
        session_id: &str,
    ) -> Result<(Arc<Box<dyn DriverHandle>>, bool)> {
        if let Some(handle) = self.actors.read().await.get(session_id).cloned() {
            return Ok((handle, false));
        }

        let lock = self.session_wake_lock(session_id).await;
        let _guard = lock.lock().await;

        if let Some(handle) = self.actors.read().await.get(session_id).cloned() {
            return Ok((handle, false));
        }

        let row = self
            .store
            .get_session(session_id)?
            .ok_or_else(|| anyhow!("session {session_id} not found"))?;
        if row.summary.state == SessionState::Moved {
            bail!(
                "session {session_id} moved to {:?}",
                row.summary.moved_to_endpoint
            );
        }

        let driver = self
            .drivers
            .get(&row.summary.driver)
            .ok_or_else(|| anyhow!("driver '{}' not registered", row.summary.driver))?;

        let handoff_context = if row.summary.native_session_id.is_none() && row.summary.last_seq > 1
        {
            Some(self.build_tier2_checkpoint(session_id)?)
        } else {
            None
        };

        let mcp = self.prepare_mcp_injection(session_id).await;

        let ctx = DriverStartContext {
            session_id: session_id.to_string(),
            workspace_path: PathBuf::from(&row.summary.workspace_path),
            native_session_id: row.summary.native_session_id.clone(),
            handoff_context,
            mcp,
        };

        let (handle, rx) = match driver.start(ctx).await {
            Ok(pair) => pair,
            Err(err) => {
                let (ev, sum) = self.store.append_event(
                    session_id,
                    EventKind::Error {
                        message: format!("failed to start driver '{}': {err}", row.summary.driver),
                    },
                    None,
                )?;
                self.emit_local(ev, sum);
                return Err(err);
            }
        };

        let handle = Arc::new(handle);
        self.actors
            .write()
            .await
            .insert(session_id.to_string(), handle.clone());

        self.spawn_driver_pump(session_id.to_string(), row.summary.driver.clone(), rx);
        Ok((handle, true))
    }

    fn spawn_driver_pump(
        self: &Arc<Self>,
        session_id: SessionId,
        driver_name: String,
        mut rx: mpsc::Receiver<DriverEvent>,
    ) {
        let sup = Arc::clone(self);
        tokio::spawn(async move {
            while let Some(ev) = rx.recv().await {
                match ev {
                    DriverEvent::NativeSessionBound { native_id } => {
                        if let Ok((rec, sum)) =
                            sup.store
                                .bind_native_session(&session_id, driver_name.clone(), native_id)
                        {
                            sup.emit_local(rec, sum);
                        }
                    }
                    DriverEvent::MessageDelta {
                        turn_id,
                        channel,
                        text,
                        raw,
                    } => {
                        if let Ok((rec, sum)) = sup.store.append_event(
                            &session_id,
                            EventKind::MessageDelta {
                                turn_id,
                                channel,
                                text,
                            },
                            raw,
                        ) {
                            sup.emit_local(rec, sum);
                        }
                    }
                    DriverEvent::ToolCallStarted {
                        call_id,
                        name,
                        input,
                        raw,
                    } => {
                        if let Ok((rec, sum)) = sup.store.append_event(
                            &session_id,
                            EventKind::ToolCallStarted {
                                call_id,
                                name,
                                input,
                            },
                            raw,
                        ) {
                            sup.emit_local(rec, sum);
                        }
                    }
                    DriverEvent::ToolCallOutput {
                        call_id,
                        output,
                        is_error,
                        raw,
                    } => {
                        if let Ok((rec, sum)) = sup.store.append_event(
                            &session_id,
                            EventKind::ToolCallOutput {
                                call_id,
                                output,
                                is_error,
                            },
                            raw,
                        ) {
                            sup.emit_local(rec, sum);
                        }
                    }
                    DriverEvent::ApprovalRequested {
                        vendor_request_id,
                        tool,
                        summary,
                        args,
                    } => {
                        let approval_id = new_approval_id();
                        if let Ok((_pending, rec, sum)) = sup.store.record_approval_request(
                            &session_id,
                            approval_id,
                            vendor_request_id,
                            tool,
                            summary,
                            args,
                        ) {
                            sup.emit_local(rec, sum);
                        }
                    }
                    DriverEvent::TurnCompleted {
                        turn_id,
                        usage,
                        stop_reason,
                        raw,
                    } => {
                        if let Ok((rec, sum)) = sup.store.append_event(
                            &session_id,
                            EventKind::TurnCompleted {
                                turn_id,
                                usage,
                                stop_reason,
                            },
                            raw,
                        ) {
                            sup.emit_local(rec, sum);
                        }
                        if let Ok((rec, sum)) =
                            sup.store.set_state(&session_id, SessionState::Idle, None)
                        {
                            sup.emit_local(rec, sum);
                        }
                        let sup_drain = Arc::clone(&sup);
                        let sid_drain = session_id.clone();
                        tokio::spawn(async move {
                            if let Err(err) = sup_drain.drain_inbox(&sid_drain).await {
                                warn!(session_id = %sid_drain, ?err, "inbox drain failed");
                            }
                        });
                    }
                    DriverEvent::OutboundAgentMessage {
                        target_session,
                        body,
                    } => {
                        if let Err(err) = sup
                            .send_inter_agent_message(&session_id, &target_session, body)
                            .await
                        {
                            if let Ok((rec, sum)) = sup.store.append_event(
                                &session_id,
                                EventKind::Error {
                                    message: format!("failed to send envelope: {err}"),
                                },
                                None,
                            ) {
                                sup.emit_local(rec, sum);
                            }
                        }
                    }
                    DriverEvent::Error { message } => {
                        if let Ok((rec, sum)) =
                            sup.store
                                .append_event(&session_id, EventKind::Error { message }, None)
                        {
                            sup.emit_local(rec, sum);
                        }
                    }
                    DriverEvent::Exited { reason } => {
                        sup.actors.write().await.remove(&session_id);
                        if let Ok(Some(row)) = sup.store.get_session(&session_id) {
                            if row.summary.state != SessionState::Cold
                                && row.summary.state != SessionState::Moved
                            {
                                if let Ok((rec, sum)) = sup.store.set_state(
                                    &session_id,
                                    SessionState::Cold,
                                    Some(format!("driver_exited: {reason}")),
                                ) {
                                    sup.emit_local(rec, sum);
                                }
                            }
                        }
                        break;
                    }
                }
            }
        });
    }

    pub async fn send_prompt_routed(
        self: &Arc<Self>,
        session_id: &str,
        text: String,
        mode: PromptMode,
        source_label: String,
    ) -> Result<EventRecord> {
        match self.route_owner(session_id)? {
            SessionOwner::Local => self.send_prompt(session_id, text, mode, source_label).await,
            SessionOwner::Remote(peer_id) => {
                match self
                    .call_remote(
                        &peer_id,
                        RpcRequest::SendPrompt {
                            session_id: session_id.to_string(),
                            text,
                            mode,
                            source: source_label,
                        },
                    )
                    .await?
                {
                    RpcResponse::Event { event } => Ok(event),
                    other => bail!("unexpected remote SendPrompt response: {other:?}"),
                }
            }
        }
    }

    pub async fn send_prompt(
        self: &Arc<Self>,
        session_id: &str,
        text: String,
        mode: PromptMode,
        source_label: String,
    ) -> Result<EventRecord> {
        let row = self
            .store
            .get_session(session_id)?
            .ok_or_else(|| anyhow!("session {session_id} not found"))?;
        if row.summary.state == SessionState::Moved {
            bail!("session {session_id} has moved to another node");
        }

        let (handle, was_cold) = self.ensure_warm(session_id).await?;

        // Build Tier-2 checkpoint ONLY when cold-waking a session that has prior history
        // and no native session ID to resume — and build it BEFORE appending the new prompt
        // so the prompt isn't duplicated inside its own checkpoint.
        let effective_prompt =
            if was_cold && row.summary.native_session_id.is_none() && row.summary.last_seq > 1 {
                let cp = self.build_tier2_checkpoint(session_id)?;
                if cp.is_empty() {
                    text.clone()
                } else {
                    format!(
                        "[Context checkpoint from prior events]\n{cp}\n\n[User prompt]\n{text}"
                    )
                }
            } else {
                text.clone()
            };

        let (prompt_ev, sum) = self.store.append_event(
            session_id,
            EventKind::PromptAccepted {
                source: ActorRef {
                    node: self.node_id.clone(),
                    session_id: None,
                    label: source_label,
                },
                text,
                mode,
                attachments: vec![],
            },
            None,
        )?;
        self.emit_local(prompt_ev.clone(), sum);

        if row.summary.state != SessionState::Running {
            let (st_ev, st_sum) = self
                .store
                .set_state(session_id, SessionState::Running, None)?;
            self.emit_local(st_ev, st_sum);
        }

        if let Err(err) = handle.send_turn(&effective_prompt, mode, &[]).await {
            error!(session_id, ?err, "driver send_turn failed");
            let (err_ev, err_sum) = self.store.append_event(
                session_id,
                EventKind::Error {
                    message: format!("driver rejected turn: {err}"),
                },
                None,
            )?;
            self.emit_local(err_ev, err_sum);
            let next_state = if self.actors.read().await.contains_key(session_id) {
                SessionState::Idle
            } else {
                SessionState::Cold
            };
            if let Ok((st_ev, st_sum)) =
                self.store
                    .set_state(session_id, next_state, Some("turn_rejected".into()))
            {
                self.emit_local(st_ev, st_sum);
            }
            return Err(err);
        }

        Ok(prompt_ev)
    }

    pub async fn send_inter_agent_message(
        self: &Arc<Self>,
        from_session_id: &str,
        to_session_id: &str,
        body: String,
    ) -> Result<AgentEnvelope> {
        self.send_inter_agent_message_opts(
            from_session_id,
            to_session_id,
            body,
            EnvelopeOptions::default(),
        )
        .await
    }

    pub async fn send_inter_agent_message_opts(
        self: &Arc<Self>,
        from_session_id: &str,
        to_session_id: &str,
        body: String,
        opts: EnvelopeOptions,
    ) -> Result<AgentEnvelope> {
        let (thread_id, from_label, from_is_local, from_workspace) =
            if let Some(row) = self.store.get_session(from_session_id)? {
                (
                    row.summary.thread_id.clone(),
                    format!(
                        "{}@{} ({})",
                        row.summary.title, self.node_name, row.summary.driver
                    ),
                    row.summary.state != SessionState::Moved,
                    Some(PathBuf::from(&row.summary.workspace_path)),
                )
            } else {
                let remote = self
                    .list_sessions()?
                    .into_iter()
                    .find(|s| s.session_id == from_session_id)
                    .ok_or_else(|| anyhow!("sender session {from_session_id} not found"))?;
                (
                    remote.thread_id,
                    format!("{}@{} ({})", remote.title, remote.owner_name, remote.driver),
                    false,
                    None,
                )
            };

        let workspace_ref = if opts.attach_workspace {
            let ws = from_workspace.ok_or_else(|| {
                anyhow!("attach_workspace requires sender session to be hosted on this node")
            })?;
            Some(self.pack_local_workspace(&ws).await?)
        } else {
            None
        };

        let target_owner = self.route_owner(to_session_id)?;
        let target_endpoint = match &target_owner {
            SessionOwner::Local => self.node_id.clone(),
            SessionOwner::Remote(peer_id) => peer_id.clone(),
        };

        let envelope = AgentEnvelope {
            msg_id: new_message_id(),
            thread_id,
            correlation_id: opts.correlation_id,
            from: ActorRef {
                node: self.node_id.clone(),
                session_id: Some(from_session_id.to_string()),
                label: from_label,
            },
            to: TargetRef::Session {
                session_id: to_session_id.to_string(),
            },
            priority: opts.priority,
            body,
            workspace_ref,
            attachments: vec![],
            hop_count: 1,
            expires_at_ms: now_ms() + 15 * 60 * 1000,
        };

        self.store
            .record_outbox(&target_endpoint, Some(to_session_id), &envelope)?;
        if from_is_local {
            let (sent_ev, sent_sum) = self.store.append_event(
                from_session_id,
                EventKind::EnvelopeSent {
                    envelope: envelope.clone(),
                },
                None,
            )?;
            self.emit_local(sent_ev, sent_sum);
        }

        match target_owner {
            SessionOwner::Local => {
                self.deliver_envelope(envelope.clone()).await?;
                self.store.mark_outbox_acked(&envelope.msg_id)?;
            }
            SessionOwner::Remote(peer_id) => {
                match self
                    .call_remote(
                        &peer_id,
                        RpcRequest::DeliverEnvelope {
                            envelope: envelope.clone(),
                        },
                    )
                    .await
                {
                    Ok(RpcResponse::Ok) => {
                        self.store.mark_outbox_acked(&envelope.msg_id)?;
                    }
                    Err(err) => {
                        warn!(
                            peer = %peer_id,
                            msg_id = %envelope.msg_id,
                            ?err,
                            "remote peer offline; envelope queued in durable outbox for retry"
                        );
                    }
                    Ok(other) => {
                        warn!(peer = %peer_id, ?other, "unexpected DeliverEnvelope response");
                    }
                }
            }
        }
        Ok(envelope)
    }

    pub async fn deliver_envelope(self: &Arc<Self>, envelope: AgentEnvelope) -> Result<()> {
        let target_session = match &envelope.to {
            TargetRef::Session { session_id } => session_id.clone(),
            TargetRef::Role { .. } => bail!("role-based routing not yet implemented"),
        };

        let target = self
            .store
            .get_session(&target_session)?
            .ok_or_else(|| anyhow!("target session {target_session} not found"))?;
        if target.summary.state == SessionState::Moved {
            if let Some(new_owner) = target.summary.moved_to_endpoint {
                self.call_remote(&new_owner, RpcRequest::DeliverEnvelope { envelope })
                    .await?;
                return Ok(());
            }
        }

        let existing_count = self.store.count_thread_envelopes(&envelope.thread_id)?;
        if envelope.hop_count > target.policy.max_hops
            || existing_count >= target.policy.max_thread_turns
        {
            let (ev, sum) = self.store.append_event(
                &target_session,
                EventKind::ThreadBudgetReached {
                    thread_id: envelope.thread_id.clone(),
                    limit: format!(
                        "hops={}/{}, turns={}/{}",
                        envelope.hop_count,
                        target.policy.max_hops,
                        existing_count,
                        target.policy.max_thread_turns
                    ),
                },
                None,
            )?;
            self.emit_local(ev, sum);
            bail!("thread budget reached for {}", envelope.thread_id);
        }

        let is_new = self.store.enqueue_inbox(&target_session, &envelope)?;
        if !is_new {
            return Ok(());
        }

        let (recv_ev, recv_sum) = self.store.append_event(
            &target_session,
            EventKind::EnvelopeReceived {
                envelope: envelope.clone(),
            },
            None,
        )?;
        self.emit_local(recv_ev, recv_sum);

        if matches!(target.summary.state, SessionState::Cold | SessionState::Idle) {
            self.drain_inbox(&target_session).await?;
        }
        Ok(())
    }

    async fn drain_inbox(self: &Arc<Self>, session_id: &str) -> Result<()> {
        let Some(envelope) = self.store.next_pending_inbox(session_id)? else {
            return Ok(());
        };
        let row = self
            .store
            .get_session(session_id)?
            .ok_or_else(|| anyhow!("session {session_id} not found"))?;
        if matches!(
            row.summary.state,
            SessionState::Running | SessionState::WaitingApproval | SessionState::Moved
        ) {
            return Ok(());
        }

        self.store.mark_inbox_status(&envelope.msg_id, "delivered")?;

        // If the sender attached a workspace delta, fetch the BLAKE3 blob over Iroh & materialize it!
        let mut ws_block = String::new();
        if let Some(ref delta) = envelope.workspace_ref {
            let hint = PathBuf::from(&row.summary.workspace_path);
            let hint_opt = if hint.exists() {
                Some(hint.as_path())
            } else {
                None
            };
            let subdir = format!("env_{}", envelope.msg_id);
            match self
                .materialize_incoming_delta(delta, &subdir, hint_opt)
                .await
            {
                Ok(mat) => {
                    let note = format!(
                        "Workspace delta {} materialized at {} ({})",
                        &delta.blob_hash[..12],
                        mat.path.display(),
                        mat.mode
                    );
                    if let Ok((ev, sum)) = self.store.append_event(
                        session_id,
                        EventKind::MigrationNote { text: note },
                        None,
                    ) {
                        self.emit_local(ev, sum);
                    }
                    ws_block = format!(
                        "\n[Attached workspace materialized at {} ({}) — {}]",
                        mat.path.display(),
                        mat.mode,
                        mat.summary
                    );
                }
                Err(err) => {
                    warn!(session_id, ?err, "failed materializing attached workspace delta");
                    ws_block = format!("\n[Warning: failed to fetch attached workspace blob: {err}]");
                }
            }
        }

        let corr = envelope
            .correlation_id
            .as_deref()
            .map(|c| format!(", correlation_id: {c}"))
            .unwrap_or_default();
        let sender_sid = envelope
            .from
            .session_id
            .as_deref()
            .map(|s| format!(", from_session: {s}"))
            .unwrap_or_default();
        let prompt = format!(
            "[Message from {} (msg_id: {}{}{})]\n{}{}",
            envelope.from.label, envelope.msg_id, sender_sid, corr, envelope.body, ws_block
        );
        let mode = match envelope.priority {
            DeliveryPriority::Interrupt => PromptMode::Steer,
            DeliveryPriority::Normal => PromptMode::FollowUp,
        };
        self.send_prompt(session_id, prompt, mode, envelope.from.label)
            .await?;
        Ok(())
    }

    // ── Scoped MCP Tool Execution (Called by `wisp mcp-bridge`) ──────────────

    pub async fn execute_mcp_tool(
        self: &Arc<Self>,
        session_id: &str,
        token: &str,
        tool_name: &str,
        args: Value,
    ) -> Result<Value> {
        // Authenticate ephemeral per-session MCP token
        {
            let tokens = self.mcp_tokens.lock().await;
            let expected = tokens.get(session_id);
            if expected.map(String::as_str) != Some(token) {
                bail!("unauthorized MCP token for session '{session_id}'");
            }
        }

        let caller = self
            .store
            .get_session(session_id)?
            .ok_or_else(|| anyhow!("caller session '{session_id}' not found"))?;

        match tool_name {
            "wisp_list_peers" => {
                let peers = self.list_peers().await?;
                let sessions = self.list_sessions()?;
                Ok(json!({
                    "local_node": self.node_name,
                    "peers": peers,
                    "sessions": sessions,
                }))
            }
            "wisp_spawn" => {
                if !caller.policy.can_spawn {
                    bail!("session policy forbids spawning peer sessions (`can_spawn = false`)");
                }
                let node = args.get("node").and_then(Value::as_str).map(String::from);
                let driver = args
                    .get("driver")
                    .and_then(Value::as_str)
                    .ok_or_else(|| anyhow!("missing required argument 'driver'"))?
                    .to_string();
                let title = args.get("title").and_then(Value::as_str).map(String::from);
                let workspace_path = args
                    .get("workspace")
                    .and_then(Value::as_str)
                    .unwrap_or(".")
                    .to_string();
                let prompt = args.get("prompt").and_then(Value::as_str).map(String::from);
                let attach_ws = args
                    .get("attach_workspace")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);

                let delta = if attach_ws {
                    Some(
                        self.pack_local_workspace(Path::new(&caller.summary.workspace_path))
                            .await?,
                    )
                } else {
                    None
                };

                // Spawned children inherit safe policy (reduced spawn permission by default).
                let mut child_policy = caller.policy.clone();
                child_policy.can_spawn = false;

                let spawned = self
                    .spawn_session_on_with_delta(
                        node,
                        title,
                        Some(caller.summary.thread_id.clone()),
                        driver,
                        WorkspaceSpec {
                            path: workspace_path,
                            repo_url: caller.summary.repo_url.clone(),
                        },
                        prompt,
                        child_policy,
                        delta.clone(),
                    )
                    .await?;

                Ok(json!({
                    "status": "dispatched",
                    "session_id": spawned.session_id,
                    "thread_id": spawned.thread_id,
                    "owner_node": spawned.owner_node,
                    "owner_name": spawned.owner_name,
                    "driver": spawned.driver,
                    "workspace_path": spawned.workspace_path,
                    "workspace_blob": delta.map(|d| d.blob_hash),
                }))
            }
            "wisp_send" | "wisp_reply" => {
                let target_session = args
                    .get("target_session")
                    .and_then(Value::as_str)
                    .ok_or_else(|| anyhow!("missing required argument 'target_session'"))?;
                let message = args
                    .get("message")
                    .and_then(Value::as_str)
                    .ok_or_else(|| anyhow!("missing required argument 'message'"))?
                    .to_string();
                let correlation_id = args
                    .get("correlation_id")
                    .and_then(Value::as_str)
                    .map(String::from);
                if tool_name == "wisp_reply" && correlation_id.is_none() {
                    bail!("wisp_reply requires 'correlation_id'");
                }
                let attach_workspace = args
                    .get("attach_workspace")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let priority = if args.get("interrupt").and_then(Value::as_bool).unwrap_or(false) {
                    DeliveryPriority::Interrupt
                } else {
                    DeliveryPriority::Normal
                };

                let env = self
                    .send_inter_agent_message_opts(
                        session_id,
                        target_session,
                        message,
                        EnvelopeOptions {
                            correlation_id,
                            attach_workspace,
                            priority,
                        },
                    )
                    .await?;

                Ok(json!({
                    "status": "dispatched",
                    "msg_id": env.msg_id,
                    "thread_id": env.thread_id,
                    "target_session": target_session,
                    "workspace_blob": env.workspace_ref.map(|w| w.blob_hash),
                }))
            }
            "wisp_share_artifact" => {
                let path = args
                    .get("path")
                    .and_then(Value::as_str)
                    .ok_or_else(|| anyhow!("missing required argument 'path'"))?;
                let attachment = self.publish_artifact_scoped(session_id, path, true).await?;
                Ok(serde_json::to_value(attachment)?)
            }
            "wisp_expose_port" => {
                let port = args
                    .get("port")
                    .and_then(Value::as_u64)
                    .and_then(|p| u16::try_from(p).ok())
                    .filter(|&p| p > 0)
                    .ok_or_else(|| anyhow!("missing or invalid 'port' (1..=65535)"))?;
                let label = args
                    .get("label")
                    .and_then(Value::as_str)
                    .map(String::from);
                let ev = self.expose_session_port(session_id, port, label.clone())?;
                Ok(json!({
                    "status": "exposed",
                    "port": port,
                    "label": label,
                    "node_id": self.node_id,
                    "node_name": self.node_name,
                    "preview_path": format!("/preview/{}/{}/", self.node_id, port),
                    "event_seq": ev.seq,
                }))
            }
            "wisp_thread_status" => {
                let all = self.list_sessions()?;
                let thread_sessions: Vec<SessionSummary> = all
                    .into_iter()
                    .filter(|s| s.thread_id == caller.summary.thread_id)
                    .collect();
                let used_turns = self.store.count_thread_envelopes(&caller.summary.thread_id)?;
                let status = ThreadStatus {
                    thread_id: caller.summary.thread_id,
                    session_id: caller.summary.session_id,
                    sessions: thread_sessions,
                    used_turns,
                    max_thread_turns: caller.policy.max_thread_turns,
                    max_hops: caller.policy.max_hops,
                    can_spawn: caller.policy.can_spawn,
                };
                Ok(serde_json::to_value(status)?)
            }
            other => bail!("unknown MCP tool '{other}'"),
        }
    }

    // ── Approvals, Interrupt, Hibernate, Fork ────────────────────────────────

    pub async fn resolve_approval_routed(
        self: &Arc<Self>,
        session_id: &str,
        approval_id: &str,
        decision: ApprovalDecision,
        resolved_by: EndpointId,
    ) -> Result<EventRecord> {
        match self.route_owner(session_id)? {
            SessionOwner::Local => {
                self.resolve_approval(session_id, approval_id, decision, resolved_by)
                    .await
            }
            SessionOwner::Remote(peer_id) => {
                match self
                    .call_remote(
                        &peer_id,
                        RpcRequest::ResolveApproval {
                            session_id: session_id.to_string(),
                            approval_id: approval_id.to_string(),
                            decision,
                            resolved_by,
                        },
                    )
                    .await?
                {
                    RpcResponse::Event { event } => Ok(event),
                    other => bail!("unexpected remote ResolveApproval response: {other:?}"),
                }
            }
        }
    }

    pub async fn resolve_approval(
        self: &Arc<Self>,
        session_id: &str,
        approval_id: &str,
        decision: ApprovalDecision,
        resolved_by: EndpointId,
    ) -> Result<EventRecord> {
        let outcome = self.store.resolve_approval_atomic(
            session_id,
            approval_id,
            decision.clone(),
            resolved_by,
        )?;
        let resolved = match outcome {
            ApprovalResolveOutcome::Resolved(r) => r,
            ApprovalResolveOutcome::AlreadyResolved => {
                bail!("approval {approval_id} was already resolved by another client")
            }
            ApprovalResolveOutcome::NotFound => {
                bail!("approval {approval_id} not found on session {session_id}")
            }
        };

        self.emit_local(resolved.event.clone(), resolved.summary);

        if let Some(handle) = self.actors.read().await.get(session_id).cloned() {
            let (st_ev, st_sum) = self.store.set_state(
                session_id,
                SessionState::Running,
                Some("approval_resolved".into()),
            )?;
            self.emit_local(st_ev, st_sum);
            handle
                .resolve_approval(&resolved.vendor_request_id, decision)
                .await?;
        } else {
            let (note_ev, note_sum) = self.store.append_event(
                session_id,
                EventKind::MigrationNote {
                    text: "Approval resolved while process was cold; next prompt will resume with updated policy.".into(),
                },
                None,
            )?;
            self.emit_local(note_ev, note_sum);
            let (st_ev, st_sum) = self.store.set_state(session_id, SessionState::Cold, None)?;
            self.emit_local(st_ev, st_sum);
        }

        Ok(resolved.event)
    }

    pub async fn interrupt_routed(self: &Arc<Self>, session_id: &str) -> Result<()> {
        match self.route_owner(session_id)? {
            SessionOwner::Local => self.interrupt(session_id).await,
            SessionOwner::Remote(peer_id) => {
                self.call_remote(
                    &peer_id,
                    RpcRequest::Interrupt {
                        session_id: session_id.to_string(),
                    },
                )
                .await?;
                Ok(())
            }
        }
    }

    pub async fn interrupt(self: &Arc<Self>, session_id: &str) -> Result<()> {
        if let Some(handle) = self.actors.read().await.get(session_id).cloned() {
            handle.interrupt().await?;
        }
        Ok(())
    }

    pub async fn hibernate_routed(self: &Arc<Self>, session_id: &str) -> Result<SessionSummary> {
        match self.route_owner(session_id)? {
            SessionOwner::Local => self.hibernate(session_id).await,
            SessionOwner::Remote(peer_id) => {
                match self
                    .call_remote(
                        &peer_id,
                        RpcRequest::Hibernate {
                            session_id: session_id.to_string(),
                        },
                    )
                    .await?
                {
                    RpcResponse::Session { session } => {
                        self.emit_summary_only(session.clone(), false);
                        Ok(session)
                    }
                    other => bail!("unexpected remote Hibernate response: {other:?}"),
                }
            }
        }
    }

    pub async fn hibernate(self: &Arc<Self>, session_id: &str) -> Result<SessionSummary> {
        if let Some(handle) = self.actors.write().await.remove(session_id) {
            let _ = handle.shutdown().await;
        }
        let (ev, sum) = self.store.set_state(
            session_id,
            SessionState::Cold,
            Some("hibernated_by_operator".into()),
        )?;
        let tagged = self.tag_local(sum);
        self.emit_local(ev, tagged.clone());
        Ok(tagged)
    }

    pub async fn fork_session_routed(
        self: &Arc<Self>,
        source_session_id: &str,
        at_seq: Option<u64>,
        override_driver: Option<String>,
        title: Option<String>,
    ) -> Result<SessionSummary> {
        match self.route_owner(source_session_id)? {
            SessionOwner::Local => {
                self.fork_session(source_session_id, at_seq, override_driver, title)
                    .await
            }
            SessionOwner::Remote(peer_id) => {
                match self
                    .call_remote(
                        &peer_id,
                        RpcRequest::ForkSession {
                            source_session_id: source_session_id.to_string(),
                            at_seq,
                            override_driver,
                            title,
                        },
                    )
                    .await?
                {
                    RpcResponse::Session { session } => {
                        self.emit_summary_only(session.clone(), false);
                        Ok(session)
                    }
                    other => bail!("unexpected remote ForkSession response: {other:?}"),
                }
            }
        }
    }

    pub async fn fork_session(
        self: &Arc<Self>,
        source_session_id: &str,
        at_seq: Option<u64>,
        override_driver: Option<String>,
        title: Option<String>,
    ) -> Result<SessionSummary> {
        if let Some(ref d) = override_driver {
            if self.drivers.get(d).is_none() {
                bail!("unknown driver '{d}'");
            }
        }
        let (summary, events) =
            self.store
                .fork_session(source_session_id, at_seq, override_driver, title)?;
        let tagged = self.tag_local(summary);
        let _ = self.store.upsert_directory_summary(&tagged);
        for ev in events {
            let msg = WsServerMessage::Event { event: ev };
            let _ = self.bus.send(msg.clone());
            let _ = self.local_origin_bus.send(msg);
        }
        let sum_msg = WsServerMessage::SessionUpdated {
            session: tagged.clone(),
        };
        let _ = self.bus.send(sum_msg.clone());
        let _ = self.local_origin_bus.send(sum_msg);
        Ok(tagged)
    }

    // ── Remote Port Tunnels & Previews (`/wisp/tunnel/1`) ────────────────────

    pub fn expose_session_port(
        &self,
        session_id: &str,
        port: u16,
        label: Option<String>,
    ) -> Result<EventRecord> {
        let (ev, sum) = self.store.append_event(
            session_id,
            EventKind::PortExposed {
                port,
                label,
                protocol: "http".into(),
            },
            None,
        )?;
        self.emit_local(ev.clone(), sum);
        Ok(ev)
    }

    pub async fn list_tunnels(&self) -> Vec<PortTunnelInfo> {
        let mut out: Vec<PortTunnelInfo> = self
            .tunnels
            .read()
            .await
            .values()
            .map(|t| t.info.clone())
            .collect();
        out.sort_by(|a, b| b.created_at_ms.cmp(&a.created_at_ms));
        out
    }

    pub async fn close_tunnel(&self, tunnel_id: &str) -> Result<bool> {
        if let Some(active) = self.tunnels.write().await.remove(tunnel_id) {
            active.task.abort();
            return Ok(true);
        }
        Ok(false)
    }

    /// Open (or reuse) a local loopback TCP forwarder (`127.0.0.1:<local_port>`) that tunnels
    /// traffic to `127.0.0.1:<remote_port>` on the specified local or paired remote Iroh node.
    pub async fn open_port_tunnel(
        self: &Arc<Self>,
        target_node_query: Option<&str>,
        remote_port: u16,
        desired_local_port: Option<u16>,
        label: Option<String>,
    ) -> Result<PortTunnelInfo> {
        if remote_port == 0 {
            bail!("remote_port must be 1..=65535");
        }

        let target_peer = match target_node_query.map(str::trim).filter(|s| !s.is_empty()) {
            Some(q) => self.resolve_peer_query(q).await?,
            None => None,
        };

        let (target_node_id, target_node_name, peer_addr_json, is_remote) = match target_peer {
            Some(peer) => (peer.endpoint_id, peer.label, peer.addr_json, true),
            None => (self.node_id.clone(), self.node_name.clone(), None, false),
        };

        // Reuse an existing tunnel for the same (node, remote_port) if no conflicting local port was requested.
        {
            let guard = self.tunnels.read().await;
            if let Some(existing) = guard.values().find(|t| {
                t.info.node_id == target_node_id
                    && t.info.remote_port == remote_port
                    && desired_local_port
                        .map(|p| p == 0 || p == t.info.local_port)
                        .unwrap_or(true)
            }) {
                return Ok(existing.info.clone());
            }
        }

        let bind_port = desired_local_port.unwrap_or(0);
        let listener = TcpListener::bind(("127.0.0.1", bind_port))
            .await
            .with_context(|| format!("binding local tunnel port 127.0.0.1:{bind_port}"))?;
        let local_port = listener.local_addr()?.port();
        let tunnel_id = format!("tun_{}", ulid::Ulid::new().to_string().to_lowercase());
        let info = PortTunnelInfo {
            tunnel_id: tunnel_id.clone(),
            node_id: target_node_id.clone(),
            node_name: target_node_name.clone(),
            remote_port,
            local_port,
            local_url: format!("http://127.0.0.1:{local_port}/"),
            preview_path: format!("/preview/{target_node_id}/{remote_port}/"),
            label,
            created_at_ms: now_ms(),
        };

        let sup = Arc::clone(self);
        let tid_log = tunnel_id.clone();
        let task = tokio::spawn(async move {
            loop {
                let Ok((inbound, _)) = listener.accept().await else {
                    break;
                };
                let sup_conn = Arc::clone(&sup);
                let target_id = target_node_id.clone();
                let addr_json = peer_addr_json.clone();
                let tid = tid_log.clone();
                tokio::spawn(async move {
                    if !is_remote {
                        let Ok(outbound) = TcpStream::connect(("127.0.0.1", remote_port)).await
                        else {
                            return;
                        };
                        let (mut r1, mut w1) = inbound.into_split();
                        let (mut r2, mut w2) = outbound.into_split();
                        let c1 = async {
                            let _ = tokio::io::copy(&mut r1, &mut w2).await;
                            let _ = w2.shutdown().await;
                        };
                        let c2 = async {
                            let _ = tokio::io::copy(&mut r2, &mut w1).await;
                            let _ = w1.shutdown().await;
                        };
                        tokio::join!(c1, c2);
                        return;
                    }

                    let Some(net) = sup_conn.net.read().await.clone() else {
                        return;
                    };
                    match net
                        .open_tunnel_stream(&target_id, addr_json.as_deref(), remote_port)
                        .await
                    {
                        Ok((mut send, mut recv)) => {
                            let (mut tcp_r, mut tcp_w) = inbound.into_split();
                            let tcp_to_quic = async {
                                let _ = tokio::io::copy(&mut tcp_r, &mut send).await;
                                let _ = send.finish();
                            };
                            let quic_to_tcp = async {
                                let _ = tokio::io::copy(&mut recv, &mut tcp_w).await;
                                let _ = tcp_w.shutdown().await;
                            };
                            tokio::join!(tcp_to_quic, quic_to_tcp);
                        }
                        Err(err) => {
                            debug!(tunnel = %tid, remote_port, ?err, "iroh tunnel stream failed");
                        }
                    }
                });
            }
        });

        self.tunnels
            .write()
            .await
            .insert(tunnel_id, ActiveTunnel { info: info.clone(), task });
        Ok(info)
    }

    // ── Live Session Migration (`wisp move` & `wisp drain`) ──────────────────

    /// Migrate either a locally-owned session or ask a remote owner peer to migrate it to `target_node_query`.
    pub async fn move_session_routed(
        self: &Arc<Self>,
        session_id: &str,
        target_node_query: &str,
        target_workspace_hint: Option<String>,
    ) -> Result<MigrationAck> {
        match self.route_owner(session_id)? {
            SessionOwner::Local => {
                self.move_session(session_id, target_node_query, target_workspace_hint)
                    .await
            }
            SessionOwner::Remote(owner_peer) => {
                let target_id = match self.resolve_peer_query(target_node_query).await? {
                    Some(peer) => peer.endpoint_id,
                    None => self.node_id.clone(),
                };
                if target_id == owner_peer {
                    bail!("session is already hosted on that node");
                }
                match self
                    .call_remote(
                        &owner_peer,
                        RpcRequest::RequestMove {
                            session_id: session_id.to_string(),
                            target_node: target_id,
                            target_workspace_hint,
                        },
                    )
                    .await?
                {
                    RpcResponse::Migrated { ack } => Ok(ack),
                    other => bail!("unexpected remote RequestMove response: {other:?}"),
                }
            }
        }
    }

    /// Hand off all active/cold local sessions on this node to a paired remote node (e.g., before closing a laptop).
    pub async fn drain_local_sessions(
        self: &Arc<Self>,
        target_node_query: &str,
        target_workspace_hint: Option<String>,
    ) -> Result<DrainReport> {
        let Some(target_peer) = self.resolve_peer_query(target_node_query).await? else {
            bail!("target node resolves to this same local node");
        };

        let candidates: Vec<SessionSummary> = self
            .store
            .list_sessions()?
            .into_iter()
            .filter(|s| s.state != SessionState::Moved)
            .collect();

        let mut moved = Vec::new();
        let mut failed = Vec::new();
        for s in candidates {
            match self
                .move_session(
                    &s.session_id,
                    &target_peer.endpoint_id,
                    target_workspace_hint.clone(),
                )
                .await
            {
                Ok(ack) => moved.push(ack),
                Err(err) => failed.push(DrainFailure {
                    session_id: s.session_id,
                    title: s.title,
                    error: err.to_string(),
                }),
            }
        }

        Ok(DrainReport {
            from_node: self.node_id.clone(),
            from_node_name: self.node_name.clone(),
            target_node: target_peer.endpoint_id,
            target_node_name: target_peer.label,
            moved,
            failed,
        })
    }

    pub async fn move_session(
        self: &Arc<Self>,
        session_id: &str,
        target_node_query: &str,
        target_workspace_hint: Option<String>,
    ) -> Result<MigrationAck> {
        let Some(target_peer) = self.resolve_peer_query(target_node_query).await? else {
            bail!("target node resolves to this same local node");
        };

        if let Some(handle) = self.actors.write().await.remove(session_id) {
            let _ = handle.shutdown().await;
        }
        let _ = self.store.set_state(
            session_id,
            SessionState::Migrating,
            Some(format!("migrating_to_{}", target_peer.label)),
        );

        let (row, events, pending_inbox) = self.store.export_session_for_migration(session_id)?;
        let ws_path = PathBuf::from(&row.summary.workspace_path);
        let workspace_delta = if ws_path.exists() {
            self.pack_local_workspace(&ws_path).await.ok()
        } else {
            None
        };

        // Tier-1 native state export (lossless driver transcript/session teleport over `/wisp/blob/1`)
        let native_state = if let Some(ref native_id) = row.summary.native_session_id {
            if let Some(driver) = self.drivers.get(&row.summary.driver) {
                match driver.export_native_state(native_id, &ws_path).await {
                    Ok(Some(bytes)) => match self.blobs.put_bytes(&bytes) {
                        Ok(meta) => Some(NativeStateRef {
                            source_node: self.node_id.clone(),
                            driver: row.summary.driver.clone(),
                            native_id: native_id.clone(),
                            old_workspace: row.summary.workspace_path.clone(),
                            blob_hash: meta.hash,
                            bytes: meta.bytes,
                        }),
                        Err(err) => {
                            warn!(session_id, ?err, "failed storing Tier-1 native state blob");
                            None
                        }
                    },
                    Ok(None) => None,
                    Err(err) => {
                        warn!(session_id, ?err, "Tier-1 native export failed; falling back to Tier-2");
                        None
                    }
                }
            } else {
                None
            }
        } else {
            None
        };

        let bundle = MigrationBundle {
            from_node: self.node_id.clone(),
            from_node_name: self.node_name.clone(),
            session: self.tag_local(row.summary.clone()),
            policy: row.policy,
            events,
            pending_inbox,
            target_workspace_hint,
            workspace_patch: None,
            workspace_delta,
            native_state,
        };

        let resp = match self
            .call_remote(&target_peer.endpoint_id, RpcRequest::MigrateSession { bundle })
            .await
        {
            Ok(r) => r,
            Err(err) => {
                let _ = self.store.set_state(
                    session_id,
                    SessionState::Cold,
                    Some("migration_aborted".into()),
                );
                return Err(err);
            }
        };

        let ack = match resp {
            RpcResponse::Migrated { ack } => ack,
            other => {
                let _ = self.store.set_state(
                    session_id,
                    SessionState::Cold,
                    Some("migration_aborted".into()),
                );
                bail!("unexpected MigrateSession response: {other:?}");
            }
        };

        let mut moved_summary = self.store.tombstone_moved_session(
            session_id,
            &ack.target_node,
            ack.new_generation,
        )?;
        moved_summary.state = SessionState::Cold;
        moved_summary.owner_node = ack.target_node.clone();
        moved_summary.owner_name = ack.target_node_name.clone();
        moved_summary.last_seq = ack.last_seq;
        moved_summary.moved_to_endpoint = None;
        self.emit_summary_only(moved_summary, false);

        Ok(ack)
    }

    async fn accept_migrated_session(
        self: &Arc<Self>,
        bundle: MigrationBundle,
    ) -> Result<MigrationAck> {
        let base_hint = match &bundle.target_workspace_hint {
            Some(hint) if !hint.trim().is_empty() => Some(resolve_workspace_path(hint)),
            _ => {
                let orig = PathBuf::from(&bundle.session.workspace_path);
                if orig.exists() { Some(orig) } else { None }
            }
        };

        let resolved_ws = if let Some(ref delta) = bundle.workspace_delta {
            let subdir = format!(
                "mig_{}_g{}",
                bundle.session.session_id,
                bundle.session.generation + 1
            );
            match self
                .materialize_incoming_delta(delta, &subdir, base_hint.as_deref())
                .await
            {
                Ok(mat) => mat.path,
                Err(err) => {
                    warn!(?err, "workspace delta transfer failed during migration; falling back to path");
                    base_hint
                        .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")))
                }
            }
        } else {
            base_hint
                .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")))
        };

        let resolved_ws_str = resolved_ws.display().to_string();

        // Attempt Tier-1 native state teleport (fetch blob over `/wisp/blob/1` & remap paths)
        let mut imported_native_id: Option<String> = None;
        let mut tier1_note: Option<String> = None;
        if let Some(ref ns) = bundle.native_state {
            if let Some(driver) = self.drivers.get(&ns.driver) {
                match self.read_blob_bytes(&ns.blob_hash, Some(&ns.source_node)).await {
                    Ok(bytes) => {
                        match driver
                            .import_native_state(&bytes, Path::new(&ns.old_workspace), &resolved_ws)
                            .await
                        {
                            Ok(new_native_id) => {
                                info!(
                                    session_id = %bundle.session.session_id,
                                    driver = %ns.driver,
                                    native_id = %new_native_id,
                                    "Tier-1 native state teleported over Iroh"
                                );
                                tier1_note = Some(format!(
                                    "Tier-1 native state teleported ({} · blake3:{} · native session restored).",
                                    ns.driver,
                                    &ns.blob_hash[..ns.blob_hash.len().min(12)]
                                ));
                                imported_native_id = Some(new_native_id);
                            }
                            Err(err) => {
                                warn!(?err, "Tier-1 import failed; using Tier-2 checkpoint fallback");
                                tier1_note = Some(format!(
                                    "Tier-1 import fell back to Tier-2 checkpoint ({err})."
                                ));
                            }
                        }
                    }
                    Err(err) => {
                        warn!(?err, "fetching Tier-1 native state blob failed; using Tier-2 fallback");
                    }
                }
            }
        }

        let (ack, summary, emitted) = self.store.import_migrated_session(
            &bundle,
            &self.node_id,
            &self.node_name,
            &resolved_ws_str,
            imported_native_id.as_deref(),
            tier1_note.as_deref(),
        )?;
        let _ = self.store.upsert_directory_summary(&summary);
        for ev in emitted {
            let msg = WsServerMessage::Event { event: ev };
            let _ = self.bus.send(msg.clone());
            let _ = self.local_origin_bus.send(msg);
        }
        let sum_msg = WsServerMessage::SessionUpdated {
            session: summary.clone(),
        };
        let _ = self.bus.send(sum_msg.clone());
        let _ = self.local_origin_bus.send(sum_msg);

        let sup_drain = Arc::clone(self);
        let sid = summary.session_id.clone();
        tokio::spawn(async move {
            let _ = sup_drain.drain_inbox(&sid).await;
        });

        Ok(ack)
    }

    fn build_tier2_checkpoint(&self, session_id: &str) -> Result<String> {
        let events = self.store.list_events_after(session_id, 0)?;
        let mut lines = Vec::new();
        let mut current_assistant = String::new();
        for ev in events {
            match ev.kind {
                EventKind::PromptAccepted { source, text, .. } => {
                    if !current_assistant.is_empty() {
                        lines.push(format!(
                            "Assistant: {}",
                            std::mem::take(&mut current_assistant)
                        ));
                    }
                    lines.push(format!("{}: {}", source.label, text));
                }
                EventKind::MessageDelta {
                    channel: wisp_proto::DeltaChannel::Assistant,
                    text,
                    ..
                } => {
                    current_assistant.push_str(&text);
                }
                EventKind::TurnCompleted { .. } => {
                    if !current_assistant.is_empty() {
                        lines.push(format!(
                            "Assistant: {}",
                            std::mem::take(&mut current_assistant)
                        ));
                    }
                }
                _ => {}
            }
        }
        if !current_assistant.is_empty() {
            lines.push(format!("Assistant: {current_assistant}"));
        }
        let tail_start = lines.len().saturating_sub(12);
        Ok(lines[tail_start..].join("\n"))
    }
}

#[async_trait]
impl RpcHandler for Supervisor {
    async fn authorize_subscriber(&self, remote_id: &str) -> bool {
        self.store.is_peer_authorized(remote_id).unwrap_or(false)
    }

    fn subscribe_local_bus(&self) -> broadcast::Receiver<WsServerMessage> {
        self.local_origin_bus.subscribe()
    }

    async fn handle_rpc(&self, remote_id: String, req: RpcRequest) -> RpcResponse {
        if let RpcRequest::Pair {
            token,
            node_name,
            addr_json,
            drivers,
        } = req
        {
            let maybe_grant = self.pairing_tokens.lock().await.remove(&token);
            let Some((role, expires_at)) = maybe_grant else {
                return RpcResponse::Error {
                    message: "invalid or already used pairing token".into(),
                };
            };
            if now_ms() > expires_at {
                return RpcResponse::Error {
                    message: "pairing token expired".into(),
                };
            }

            let peer = PeerInfo {
                endpoint_id: remote_id.clone(),
                label: node_name,
                role,
                is_local: false,
                online: true,
                addr_json: Some(addr_json),
                drivers,
                last_seen_ms: Some(now_ms()),
            };
            if let Err(e) = self.store.upsert_peer(&peer) {
                return RpcResponse::Error {
                    message: format!("failed saving peer: {e}"),
                };
            }
            self.online_peers.write().await.insert(remote_id.clone());
            let _ = self.bus.send(WsServerMessage::PeerUpdated { peer });

            let our_addr = match self.net.read().await.as_ref() {
                Some(n) => n.addr_json().unwrap_or_default(),
                None => String::new(),
            };
            return RpcResponse::Paired {
                node_id: self.node_id.clone(),
                node_name: self.node_name.clone(),
                role: PeerRole::Owner,
                addr_json: our_addr,
                drivers: self.drivers.descriptors(),
            };
        }

        if let RpcRequest::LanPairPropose {
            request_id,
            nonce,
            node_name,
            addr_json,
            drivers,
        } = req
        {
            let sas_code = derive_sas_code(&self.node_id, &remote_id, &nonce);
            let now = now_ms();
            let pending_req = PendingLanPairRequest {
                request_id: request_id.clone(),
                remote_endpoint_id: remote_id.clone(),
                remote_name: node_name.clone(),
                sas_code: sas_code.clone(),
                direction: "incoming".into(),
                created_at_ms: now,
                expires_at_ms: now + 5 * 60 * 1000,
            };
            {
                let mut map = self.pending_lan_pairs.lock().await;
                map.retain(|_, v| v.request.expires_at_ms > now);
                map.insert(
                    request_id,
                    StoredLanPair {
                        request: pending_req.clone(),
                        nonce,
                        remote_addr_json: addr_json,
                        remote_drivers: drivers,
                    },
                );
            }
            info!(
                from = %node_name,
                sas_code = %sas_code,
                "incoming LAN pairing request — approve in Web UI or run `wisp pair --approve {}`",
                sas_code.replace(' ', "")
            );
            let _ = self.bus.send(WsServerMessage::LanPairRequested {
                request: pending_req,
            });
            return RpcResponse::Ok;
        }

        if let RpcRequest::LanPairApprove {
            request_id,
            nonce,
            node_name,
            addr_json,
            drivers,
        } = req
        {
            let matched = {
                let mut map = self.pending_lan_pairs.lock().await;
                let now = now_ms();
                map.retain(|_, v| v.request.expires_at_ms > now);
                let ok = map
                    .get(&request_id)
                    .map(|s| {
                        s.request.direction == "outgoing"
                            && s.request.remote_endpoint_id == remote_id
                            && s.nonce == nonce
                    })
                    .unwrap_or(false);
                if ok { map.remove(&request_id) } else { None }
            };
            if matched.is_none() {
                return RpcResponse::Error {
                    message: "no matching outgoing LAN pairing request (expired or invalid nonce)"
                        .into(),
                };
            }
            let peer = PeerInfo {
                endpoint_id: remote_id.clone(),
                label: node_name.clone(),
                role: PeerRole::Owner,
                is_local: false,
                online: true,
                addr_json: Some(addr_json),
                drivers,
                last_seen_ms: Some(now_ms()),
            };
            if let Err(e) = self.store.upsert_peer(&peer) {
                return RpcResponse::Error {
                    message: format!("failed saving LAN peer: {e}"),
                };
            }
            self.online_peers.write().await.insert(remote_id.clone());
            let _ = self.bus.send(WsServerMessage::PeerUpdated { peer });
            let _ = self.bus.send(WsServerMessage::LanPairResolved {
                request_id,
                approved: true,
                peer_label: Some(node_name),
            });
            let our_addr = match self.net.read().await.as_ref() {
                Some(n) => n.addr_json().unwrap_or_default(),
                None => String::new(),
            };
            return RpcResponse::Paired {
                node_id: self.node_id.clone(),
                node_name: self.node_name.clone(),
                role: PeerRole::Owner,
                addr_json: our_addr,
                drivers: self.drivers.descriptors(),
            };
        }

        if !self.store.is_peer_authorized(&remote_id).unwrap_or(false) {
            return RpcResponse::Error {
                message: format!("unauthorized peer {remote_id}"),
            };
        }

        match req {
            RpcRequest::NodeStatus => match self.list_local_sessions() {
                Ok(sessions) => RpcResponse::NodeStatus {
                    info: self.node_info(),
                    sessions,
                },
                Err(e) => RpcResponse::Error {
                    message: e.to_string(),
                },
            },
            RpcRequest::ListSessions => match self.list_local_sessions() {
                Ok(sessions) => RpcResponse::Sessions { sessions },
                Err(e) => RpcResponse::Error {
                    message: e.to_string(),
                },
            },
            RpcRequest::ListEvents {
                session_id,
                after_seq,
            } => match self.store.list_events_after(&session_id, after_seq) {
                Ok(events) => RpcResponse::Events { events },
                Err(e) => RpcResponse::Error {
                    message: e.to_string(),
                },
            },
            RpcRequest::ListApprovals { session_id } => {
                match self.store.list_pending_approvals(Some(&session_id)) {
                    Ok(approvals) => RpcResponse::Approvals { approvals },
                    Err(e) => RpcResponse::Error {
                        message: e.to_string(),
                    },
                }
            }
            _ => RpcResponse::Error {
                message: "internal: use SupervisorRpc for mutating RPCs".into(),
            },
        }
    }
}

impl Supervisor {
    // ── Live Workspace Diff, Commit, Revert & Pull-Back (Pillar 1) ───────────

    pub async fn workspace_diff_routed(
        self: &Arc<Self>,
        session_id: &str,
    ) -> Result<WorkspaceDiffStatus> {
        match self.route_owner(session_id)? {
            SessionOwner::Local => self.workspace_diff_local(session_id).await,
            SessionOwner::Remote(peer_id) => {
                match self
                    .call_remote(
                        &peer_id,
                        RpcRequest::WorkspaceDiff {
                            session_id: session_id.to_string(),
                        },
                    )
                    .await?
                {
                    RpcResponse::WorkspaceDiff { status } => Ok(status),
                    other => bail!("unexpected remote WorkspaceDiff response: {other:?}"),
                }
            }
        }
    }

    async fn workspace_diff_local(&self, session_id: &str) -> Result<WorkspaceDiffStatus> {
        let row = self
            .store
            .get_session(session_id)?
            .ok_or_else(|| anyhow!("session {session_id} not found"))?;
        let ws = PathBuf::from(row.summary.workspace_path);
        tokio::task::spawn_blocking(move || inspect_workspace_diff(&ws)).await?
    }

    pub async fn workspace_commit_routed(
        self: &Arc<Self>,
        session_id: &str,
        message: String,
        paths: Vec<String>,
    ) -> Result<WorkspaceCommitResult> {
        match self.route_owner(session_id)? {
            SessionOwner::Local => {
                self.workspace_commit_local(session_id, message, paths).await
            }
            SessionOwner::Remote(peer_id) => {
                match self
                    .call_remote(
                        &peer_id,
                        RpcRequest::WorkspaceCommit {
                            session_id: session_id.to_string(),
                            message,
                            paths,
                        },
                    )
                    .await?
                {
                    RpcResponse::WorkspaceCommit { result } => Ok(result),
                    other => bail!("unexpected remote WorkspaceCommit response: {other:?}"),
                }
            }
        }
    }

    async fn workspace_commit_local(
        &self,
        session_id: &str,
        message: String,
        paths: Vec<String>,
    ) -> Result<WorkspaceCommitResult> {
        let row = self
            .store
            .get_session(session_id)?
            .ok_or_else(|| anyhow!("session {session_id} not found"))?;
        let ws = PathBuf::from(row.summary.workspace_path);
        tokio::task::spawn_blocking(move || commit_workspace_changes(&ws, &message, &paths)).await?
    }

    pub async fn workspace_revert_routed(
        self: &Arc<Self>,
        session_id: &str,
        path: Option<String>,
    ) -> Result<()> {
        match self.route_owner(session_id)? {
            SessionOwner::Local => self.workspace_revert_local(session_id, path).await,
            SessionOwner::Remote(peer_id) => {
                match self
                    .call_remote(
                        &peer_id,
                        RpcRequest::WorkspaceRevert {
                            session_id: session_id.to_string(),
                            path,
                        },
                    )
                    .await?
                {
                    RpcResponse::Ok => Ok(()),
                    other => bail!("unexpected remote WorkspaceRevert response: {other:?}"),
                }
            }
        }
    }

    async fn workspace_revert_local(
        &self,
        session_id: &str,
        path: Option<String>,
    ) -> Result<()> {
        let row = self
            .store
            .get_session(session_id)?
            .ok_or_else(|| anyhow!("session {session_id} not found"))?;
        let ws = PathBuf::from(row.summary.workspace_path);
        tokio::task::spawn_blocking(move || revert_workspace_changes(&ws, path.as_deref())).await?
    }

    async fn export_session_workspace_delta(&self, session_id: &str) -> Result<WorkspaceDeltaRef> {
        let row = self
            .store
            .get_session(session_id)?
            .ok_or_else(|| anyhow!("session {session_id} not found"))?;
        let ws = PathBuf::from(row.summary.workspace_path);
        self.pack_local_workspace(&ws).await
    }

    /// Pull uncommitted changes from a session (remote over Iroh `/wisp/blob/1`, or local worktree)
    /// directly onto a target local checkout on this machine.
    pub async fn pull_session_workspace_back(
        self: &Arc<Self>,
        session_id: &str,
        target_local_path: Option<String>,
    ) -> Result<WorkspacePullResult> {
        let delta = match self.route_owner(session_id)? {
            SessionOwner::Local => self.export_session_workspace_delta(session_id).await?,
            SessionOwner::Remote(peer_id) => {
                match self
                    .call_remote(
                        &peer_id,
                        RpcRequest::ExportWorkspaceDelta {
                            session_id: session_id.to_string(),
                        },
                    )
                    .await?
                {
                    RpcResponse::WorkspaceDelta { delta } => delta,
                    other => bail!("unexpected ExportWorkspaceDelta response: {other:?}"),
                }
            }
        };

        let archive_bytes = self
            .read_blob_bytes(&delta.blob_hash, Some(&delta.source_node))
            .await?;

        let target_path = match target_local_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(p) => resolve_workspace_path(p),
            None => std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")),
        };

        tokio::task::spawn_blocking(move || apply_delta_to_workspace(&target_path, &archive_bytes))
            .await?
    }

    // ── Interactive Session PTY (Local + Remote over `/wisp/pty/1`, Pillar 3) ─

    pub async fn open_local_pty(
        &self,
        session_id: &str,
        cols: u16,
        rows: u16,
    ) -> Result<(mpsc::Sender<PtyFrame>, mpsc::Receiver<PtyFrame>)> {
        let row = self
            .store
            .get_session(session_id)?
            .ok_or_else(|| anyhow!("session {session_id} not found on this node"))?;
        let ws = PathBuf::from(row.summary.workspace_path);
        spawn_workspace_pty(&ws, cols, rows)
    }

    pub async fn open_session_pty(
        self: &Arc<Self>,
        session_id: &str,
        cols: u16,
        rows: u16,
    ) -> Result<(mpsc::Sender<PtyFrame>, mpsc::Receiver<PtyFrame>)> {
        match self.route_owner(session_id)? {
            SessionOwner::Local => self.open_local_pty(session_id, cols, rows).await,
            SessionOwner::Remote(peer_id) => {
                let net = self
                    .net
                    .read()
                    .await
                    .clone()
                    .ok_or_else(|| anyhow!("iroh networking not enabled for remote PTY"))?;
                let peer = self
                    .store
                    .get_peer(&peer_id)?
                    .ok_or_else(|| anyhow!("peer '{peer_id}' not found"))?;
                net.open_remote_pty(
                    &peer.endpoint_id,
                    peer.addr_json.as_deref(),
                    session_id,
                    cols,
                    rows,
                )
                .await
            }
        }
    }
}

pub struct SupervisorRpc(pub Arc<Supervisor>);

#[async_trait]
impl RpcHandler for SupervisorRpc {
    async fn authorize_subscriber(&self, remote_id: &str) -> bool {
        self.0.authorize_subscriber(remote_id).await
    }

    fn subscribe_local_bus(&self) -> broadcast::Receiver<WsServerMessage> {
        self.0.subscribe_local_bus()
    }

    async fn open_local_pty(
        &self,
        session_id: &str,
        cols: u16,
        rows: u16,
    ) -> Result<(mpsc::Sender<PtyFrame>, mpsc::Receiver<PtyFrame>)> {
        self.0.open_local_pty(session_id, cols, rows).await
    }

    async fn handle_rpc(&self, remote_id: String, req: RpcRequest) -> RpcResponse {
        match req {
            RpcRequest::Pair { .. }
            | RpcRequest::LanPairPropose { .. }
            | RpcRequest::LanPairApprove { .. } => {
                let resp = self.0.handle_rpc(remote_id.clone(), req).await;
                if matches!(resp, RpcResponse::Paired { .. }) {
                    self.0.ensure_peer_watcher(remote_id).await;
                }
                resp
            }
            RpcRequest::NodeStatus
            | RpcRequest::ListSessions
            | RpcRequest::ListEvents { .. }
            | RpcRequest::ListApprovals { .. } => self.0.handle_rpc(remote_id, req).await,
            other => {
                if !self.0.store.is_peer_authorized(&remote_id).unwrap_or(false) {
                    return RpcResponse::Error {
                        message: format!("unauthorized peer {remote_id}"),
                    };
                }
                match other {
                    RpcRequest::SpawnSession {
                        title,
                        thread_id,
                        driver,
                        workspace,
                        initial_prompt,
                        policy,
                        workspace_delta,
                        isolate_worktree,
                        branch,
                    } => match self
                        .0
                        .spawn_session_with_opts(
                            title,
                            thread_id,
                            driver,
                            workspace,
                            initial_prompt,
                            policy,
                            workspace_delta,
                            isolate_worktree,
                            branch,
                        )
                        .await
                    {
                        Ok(session) => RpcResponse::Session { session },
                        Err(e) => RpcResponse::Error {
                            message: e.to_string(),
                        },
                    },
                    RpcRequest::SendPrompt {
                        session_id,
                        text,
                        mode,
                        source,
                    } => match self.0.send_prompt(&session_id, text, mode, source).await {
                        Ok(event) => RpcResponse::Event { event },
                        Err(e) => RpcResponse::Error {
                            message: e.to_string(),
                        },
                    },
                    RpcRequest::ResolveApproval {
                        session_id,
                        approval_id,
                        decision,
                        resolved_by,
                    } => match self
                        .0
                        .resolve_approval(&session_id, &approval_id, decision, resolved_by)
                        .await
                    {
                        Ok(event) => RpcResponse::Event { event },
                        Err(e) => RpcResponse::Error {
                            message: e.to_string(),
                        },
                    },
                    RpcRequest::Interrupt { session_id } => match self.0.interrupt(&session_id).await
                    {
                        Ok(()) => RpcResponse::Ok,
                        Err(e) => RpcResponse::Error {
                            message: e.to_string(),
                        },
                    },
                    RpcRequest::Hibernate { session_id } => match self.0.hibernate(&session_id).await
                    {
                        Ok(session) => RpcResponse::Session { session },
                        Err(e) => RpcResponse::Error {
                            message: e.to_string(),
                        },
                    },
                    RpcRequest::ForkSession {
                        source_session_id,
                        at_seq,
                        override_driver,
                        title,
                    } => match self
                        .0
                        .fork_session(&source_session_id, at_seq, override_driver, title)
                        .await
                    {
                        Ok(session) => RpcResponse::Session { session },
                        Err(e) => RpcResponse::Error {
                            message: e.to_string(),
                        },
                    },
                    RpcRequest::DeliverEnvelope { envelope } => {
                        match self.0.deliver_envelope(envelope).await {
                            Ok(()) => RpcResponse::Ok,
                            Err(e) => RpcResponse::Error {
                                message: e.to_string(),
                            },
                        }
                    }
                    RpcRequest::MigrateSession { bundle } => {
                        match self.0.accept_migrated_session(bundle).await {
                            Ok(ack) => RpcResponse::Migrated { ack },
                            Err(e) => RpcResponse::Error {
                                message: e.to_string(),
                            },
                        }
                    }
                    RpcRequest::RequestMove {
                        session_id,
                        target_node,
                        target_workspace_hint,
                    } => match self
                        .0
                        .move_session(&session_id, &target_node, target_workspace_hint)
                        .await
                    {
                        Ok(ack) => RpcResponse::Migrated { ack },
                        Err(e) => RpcResponse::Error {
                            message: e.to_string(),
                        },
                    },
                    RpcRequest::WorkspaceDiff { session_id } => {
                        match self.0.workspace_diff_local(&session_id).await {
                            Ok(status) => RpcResponse::WorkspaceDiff { status },
                            Err(e) => RpcResponse::Error {
                                message: e.to_string(),
                            },
                        }
                    }
                    RpcRequest::WorkspaceCommit {
                        session_id,
                        message,
                        paths,
                    } => match self
                        .0
                        .workspace_commit_local(&session_id, message, paths)
                        .await
                    {
                        Ok(result) => RpcResponse::WorkspaceCommit { result },
                        Err(e) => RpcResponse::Error {
                            message: e.to_string(),
                        },
                    },
                    RpcRequest::WorkspaceRevert { session_id, path } => {
                        match self.0.workspace_revert_local(&session_id, path).await {
                            Ok(()) => RpcResponse::Ok,
                            Err(e) => RpcResponse::Error {
                                message: e.to_string(),
                            },
                        }
                    }
                    RpcRequest::ExportWorkspaceDelta { session_id } => {
                        match self.0.export_session_workspace_delta(&session_id).await {
                            Ok(delta) => RpcResponse::WorkspaceDelta { delta },
                            Err(e) => RpcResponse::Error {
                                message: e.to_string(),
                            },
                        }
                    }
                    RpcRequest::Subscribe
                    | RpcRequest::Pair { .. }
                    | RpcRequest::LanPairPropose { .. }
                    | RpcRequest::LanPairApprove { .. }
                    | RpcRequest::NodeStatus
                    | RpcRequest::ListSessions
                    | RpcRequest::ListEvents { .. }
                    | RpcRequest::ListApprovals { .. } => RpcResponse::Ok,
                }
            }
        }
    }
}

fn resolve_workspace_path(raw: &str) -> PathBuf {
    let p = PathBuf::from(raw);
    let joined = if p.is_absolute() {
        p
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(p)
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
