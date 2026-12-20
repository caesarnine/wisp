use anyhow::{Context, Result, anyhow, bail};
use async_trait::async_trait;
use iroh::endpoint::{Connection, RecvStream, SendStream, presets};
use iroh::protocol::{AcceptError, ProtocolHandler, Router};
use iroh::{Endpoint, EndpointAddr, EndpointId, RelayMap, RelayMode, RelayUrl, SecretKey};
use serde::Serialize;
use serde::de::DeserializeOwned;
use std::collections::HashMap;
use std::path::Path;
use std::str::FromStr;
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::{Mutex, broadcast, mpsc};
use tokio::time::{Duration, Instant};
use tracing::{debug, info};
pub use wisp_proto::wire::PtyFrame;
use wisp_proto::wire::{
    BLOB_CHUNK_BYTES, BlobRequest, BlobResponse, MAX_BLOB_TRANSFER_BYTES, MAX_FRAME_BYTES,
    PtyOpenRequest, PtyOpenResponse, TunnelRequest, TunnelResponse,
};
use wisp_proto::{
    PeerRole, RpcRequest, RpcResponse, WISP_BLOB_ALPN, WISP_PTY_ALPN, WISP_RPC_ALPN,
    WISP_TUNNEL_ALPN, WsServerMessage,
};
use wisp_workspace::BlobStore;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NetMode {
    /// Full Iroh N0 preset (global relay + DNS/pkarr lookup for NAT traversal).
    N0,
    /// Minimal direct-UDP preset (zero external relay/DNS traffic; ideal for LAN & tests).
    LocalOnly,
    /// Custom self-hosted Iroh relay URL alongside N0 address lookup.
    CustomRelay(String),
}

/// Application callback implemented by `wisp-daemon` to serve incoming Iroh RPCs and PTYs.
#[async_trait]
pub trait RpcHandler: Send + Sync + 'static {
    async fn handle_rpc(&self, remote_id: String, req: RpcRequest) -> RpcResponse;
    async fn authorize_subscriber(&self, remote_id: &str) -> bool;

    /// Returns the paired peer's role if authorized, or `None` if unknown/revoked.
    async fn authorize_peer_role(&self, remote_id: &str) -> Option<PeerRole> {
        if self.authorize_subscriber(remote_id).await {
            Some(PeerRole::Owner)
        } else {
            None
        }
    }

    async fn peer_access(&self, _id: &str) -> wisp_proto::work::PeerAccess {
        Default::default()
    }

    /// Only the destination can resolve service aliases. Never accept a host
    /// or port from the client as part of a named service request.
    async fn connect_service(&self, _remote_id: &str, _name: &str) -> Result<TcpStream> {
        bail!("service not available")
    }

    async fn check_loopback_port(&self, _port: u16) -> Result<()> {
        Ok(())
    }

    /// Passive presence hook invoked when an authorized peer opens a `Subscribe` stream.
    async fn on_subscriber_connected(&self, _remote_id: &str) {}

    /// Passive presence hook invoked when a peer's `Subscribe` stream ends.
    async fn on_subscriber_disconnected(&self, _remote_id: &str) {}

    fn subscribe_local_bus(&self) -> broadcast::Receiver<WsServerMessage>;

    async fn open_local_pty(
        &self,
        _actor: &str,
        _request: &PtyOpenRequest,
    ) -> Result<(mpsc::Sender<PtyFrame>, mpsc::Receiver<PtyFrame>)> {
        bail!("interactive PTY is not enabled on this node")
    }

    async fn open_local_setup_pty(
        &self,
        _remote_id: &str,
        _driver: &str,
        _action: &str,
        _cols: u16,
        _rows: u16,
    ) -> Result<(mpsc::Sender<PtyFrame>, mpsc::Receiver<PtyFrame>)> {
        bail!("remote agent setup PTY is not enabled on this node")
    }
}

type InboundConnMap = Arc<Mutex<HashMap<EndpointId, Vec<Connection>>>>;

async fn track_inbound_conn(map: &InboundConnMap, conn: &Connection) {
    let mut guard = map.lock().await;
    let list = guard.entry(conn.remote_id()).or_default();
    list.retain(|c| c.close_reason().is_none());
    list.push(conn.clone());
}

async fn untrack_inbound_conn(map: &InboundConnMap, peer: EndpointId) {
    let mut guard = map.lock().await;
    if let Some(list) = guard.get_mut(&peer) {
        list.retain(|c| c.close_reason().is_none());
        if list.is_empty() {
            guard.remove(&peer);
        }
    }
}

/// Load a persisted 32-byte Ed25519 SecretKey or generate & save a new one.
pub fn load_or_generate_secret_key(path: &Path) -> Result<SecretKey> {
    if path.exists() {
        let raw = std::fs::read(path)
            .with_context(|| format!("reading secret key from {}", path.display()))?;
        if raw.len() == 32 {
            let mut arr = [0u8; 32];
            arr.copy_from_slice(&raw);
            return Ok(SecretKey::from_bytes(&arr));
        }
        let text = String::from_utf8_lossy(&raw).trim().to_string();
        if let Ok(key) = SecretKey::from_str(&text) {
            return Ok(key);
        }
        bail!(
            "corrupted key file at {} (expected 32 bytes or SecretKey string)",
            path.display()
        );
    }

    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)?;
        }
    }
    let key = SecretKey::generate();
    std::fs::write(path, key.to_bytes())
        .with_context(|| format!("writing secret key to {}", path.display()))?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }

    Ok(key)
}

#[derive(Clone)]
struct WispRpcProtocol {
    handler: Arc<dyn RpcHandler>,
    inbound: InboundConnMap,
}

impl std::fmt::Debug for WispRpcProtocol {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WispRpcProtocol").finish()
    }
}

impl ProtocolHandler for WispRpcProtocol {
    async fn accept(&self, connection: Connection) -> Result<(), AcceptError> {
        let peer_id = connection.remote_id();
        let remote_id = peer_id.to_string();
        track_inbound_conn(&self.inbound, &connection).await;
        debug!(remote = %remote_id, "accepted iroh rpc connection");

        loop {
            let (mut send, mut recv) = match connection.accept_bi().await {
                Ok(streams) => streams,
                Err(_) => break,
            };
            let handler = Arc::clone(&self.handler);
            let remote = remote_id.clone();

            tokio::spawn(async move {
                let req: RpcRequest = match read_frame(&mut recv).await {
                    Ok(r) => r,
                    Err(err) => {
                        debug!(remote = %remote, ?err, "failed reading rpc request frame");
                        return;
                    }
                };

                if matches!(req, RpcRequest::Subscribe) {
                    if !handler.authorize_subscriber(&remote).await {
                        let _ = write_frame(
                            &mut send,
                            &RpcResponse::Error {
                                message: "unauthorized peer".into(),
                            },
                        )
                        .await;
                        let _ = send.finish();
                        return;
                    }
                    let mut rx = handler.subscribe_local_bus();
                    if write_frame(&mut send, &RpcResponse::Ok).await.is_err() {
                        return;
                    }
                    handler.on_subscriber_connected(&remote).await;
                    if let Err(err) = forward_subscription(&mut rx, &mut send).await {
                        debug!(remote = %remote, ?err, "subscription ended");
                    }
                    handler.on_subscriber_disconnected(&remote).await;
                    let _ = send.finish();
                    return;
                }

                let resp = handler.handle_rpc(remote.clone(), req).await;
                if let Err(err) = write_frame(&mut send, &resp).await {
                    debug!(remote = %remote, ?err, "failed writing rpc response frame");
                }
                let _ = send.finish();
            });
        }

        untrack_inbound_conn(&self.inbound, peer_id).await;
        Ok(())
    }
}

/// Authenticated BLAKE3 blob streaming protocol (`ALPN: /wisp/blob/1`).
#[derive(Clone)]
struct WispBlobProtocol {
    handler: Arc<dyn RpcHandler>,
    blobs: Arc<BlobStore>,
    inbound: InboundConnMap,
}

impl std::fmt::Debug for WispBlobProtocol {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WispBlobProtocol").finish()
    }
}

impl ProtocolHandler for WispBlobProtocol {
    async fn accept(&self, connection: Connection) -> Result<(), AcceptError> {
        let peer_id = connection.remote_id();
        let remote_id = peer_id.to_string();
        track_inbound_conn(&self.inbound, &connection).await;
        debug!(remote = %remote_id, "accepted iroh blob connection");

        loop {
            let (mut send, mut recv) = match connection.accept_bi().await {
                Ok(streams) => streams,
                Err(_) => break,
            };
            let handler = Arc::clone(&self.handler);
            let blobs = Arc::clone(&self.blobs);
            let remote = remote_id.clone();

            tokio::spawn(async move {
                if !handler.authorize_subscriber(&remote).await
                    || !handler.peer_access(&remote).await.workspace
                {
                    let _ = write_frame(
                        &mut send,
                        &BlobResponse::Error {
                            message: "unauthorized peer".into(),
                        },
                    )
                    .await;
                    let _ = send.finish();
                    return;
                }

                let req: BlobRequest = match read_frame(&mut recv).await {
                    Ok(r) => r,
                    Err(_) => return,
                };

                let path = match blobs.blob_path(&req.hash) {
                    Ok(p) if p.is_file() => p,
                    _ => {
                        let _ = write_frame(
                            &mut send,
                            &BlobResponse::Error {
                                message: format!("blob '{}' not found", req.hash),
                            },
                        )
                        .await;
                        let _ = send.finish();
                        return;
                    }
                };

                let Ok(mut file) = tokio::fs::File::open(&path).await else {
                    let _ = write_frame(
                        &mut send,
                        &BlobResponse::Error {
                            message: "failed opening blob file".into(),
                        },
                    )
                    .await;
                    let _ = send.finish();
                    return;
                };
                let size = file.metadata().await.map(|m| m.len()).unwrap_or(0);
                if write_frame(&mut send, &BlobResponse::Ok { size })
                    .await
                    .is_err()
                {
                    return;
                }

                let mut buf = vec![0u8; BLOB_CHUNK_BYTES];
                loop {
                    match file.read(&mut buf).await {
                        Ok(0) => break,
                        Ok(n) => {
                            if send.write_all(&buf[..n]).await.is_err() {
                                return;
                            }
                        }
                        Err(_) => return,
                    }
                }
                let _ = send.finish();
            });
        }

        untrack_inbound_conn(&self.inbound, peer_id).await;
        Ok(())
    }
}

/// Authenticated loopback TCP/HTTP port tunneling protocol mounted on `WISP_TUNNEL_ALPN` (`/wisp/tunnel/1`).
/// Port requests are strictly loopback. Service requests are delegated to the destination ACL.
#[derive(Clone)]
struct WispTunnelProtocol {
    handler: Arc<dyn RpcHandler>,
    inbound: InboundConnMap,
}

impl std::fmt::Debug for WispTunnelProtocol {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WispTunnelProtocol").finish()
    }
}

impl ProtocolHandler for WispTunnelProtocol {
    async fn accept(&self, conn: Connection) -> Result<(), AcceptError> {
        let peer_id = conn.remote_id();
        let remote_id = peer_id.to_string();
        let allowed = self
            .handler
            .authorize_peer_role(&remote_id)
            .await
            .map(|role| role.can_open_tunnel())
            .unwrap_or(false);
        if !allowed || !self.handler.peer_access(&remote_id).await.tunnel {
            debug!(
                remote_id,
                "rejecting unauthorized or viewer peer on /wisp/tunnel/1"
            );
            if let Ok((mut send, mut recv)) = conn.accept_bi().await {
                let _ = read_frame::<TunnelRequest>(&mut recv).await;
                let _ = write_frame(
                    &mut send,
                    &TunnelResponse::Error {
                        message: format!("peer {remote_id} is not authorized to open tunnels"),
                    },
                )
                .await;
                let _ = send.finish();
            }
            return Ok(());
        }
        track_inbound_conn(&self.inbound, &conn).await;

        loop {
            let (mut send, mut recv) = match conn.accept_bi().await {
                Ok(pair) => pair,
                Err(_) => break,
            };
            let handler = self.handler.clone();
            let remote_id = remote_id.clone();
            tokio::spawn(async move {
                let req: TunnelRequest = match read_frame(&mut recv).await {
                    Ok(r) => r,
                    Err(_) => return,
                };
                // Recheck each stream, including streams on a cached connection.
                let connect = async {
                    if !handler
                        .authorize_peer_role(&remote_id)
                        .await
                        .is_some_and(PeerRole::can_open_tunnel)
                        || !handler.peer_access(&remote_id).await.tunnel
                    {
                        bail!("tunnel access denied");
                    }
                    match (req.port, req.service.as_deref()) {
                        (0, Some(name)) => handler.connect_service(&remote_id, name).await,
                        (0, _) | (_, Some(_)) => bail!("invalid tunnel target"),
                        (port, None) => {
                            handler.check_loopback_port(port).await?;
                            match TcpStream::connect(("127.0.0.1", port)).await {
                                Ok(s) => Ok(s),
                                Err(e4) => {
                                    TcpStream::connect(("::1", port)).await.with_context(|| {
                                        format!("nothing listening on loopback port {port}: {e4}")
                                    })
                                }
                            }
                        }
                    }
                };
                let tcp = match tokio::time::timeout(Duration::from_secs(7), connect).await {
                    Ok(Ok(s)) => s,
                    result => {
                        let message = match result {
                            Ok(Err(e)) => e.to_string(),
                            _ => "tunnel destination timed out".into(),
                        };
                        let _ = write_frame(&mut send, &TunnelResponse::Error { message }).await;
                        let _ = send.finish();
                        return;
                    }
                };

                if write_frame(&mut send, &TunnelResponse::Ok).await.is_err() {
                    return;
                }

                let (mut tcp_r, mut tcp_w) = tcp.into_split();
                let quic_to_tcp = async {
                    let _ = tokio::io::copy(&mut recv, &mut tcp_w).await;
                    let _ = tcp_w.shutdown().await;
                };
                let tcp_to_quic = async {
                    let _ = tokio::io::copy(&mut tcp_r, &mut send).await;
                    let _ = send.finish();
                };
                tokio::join!(quic_to_tcp, tcp_to_quic);
            });
        }

        untrack_inbound_conn(&self.inbound, peer_id).await;
        Ok(())
    }
}

/// Authenticated interactive PTY streaming protocol mounted on `WISP_PTY_ALPN` (`/wisp/pty/1`).
#[derive(Clone)]
struct WispPtyProtocol {
    handler: Arc<dyn RpcHandler>,
    inbound: InboundConnMap,
}

impl std::fmt::Debug for WispPtyProtocol {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WispPtyProtocol").finish()
    }
}

impl ProtocolHandler for WispPtyProtocol {
    async fn accept(&self, conn: Connection) -> Result<(), AcceptError> {
        let peer_id = conn.remote_id();
        let remote_id = peer_id.to_string();
        let role_opt = self.handler.authorize_peer_role(&remote_id).await;
        let deny_msg = match role_opt {
            Some(role)
                if role.can_open_pty() && self.handler.peer_access(&remote_id).await.terminal =>
            {
                None
            }
            Some(_) => Some(format!(
                "viewer peers cannot run or open PTY shells on this node (peer {remote_id})"
            )),
            None => Some(format!("unauthorized peer {remote_id} cannot open PTY shells")),
        };
        if let Some(message) = deny_msg {
            debug!(remote_id, "rejecting unauthorized or viewer peer on /wisp/pty/1");
            if let Ok((mut send, mut recv)) = conn.accept_bi().await {
                let _ = read_frame::<PtyOpenRequest>(&mut recv).await;
                let _ = write_frame(&mut send, &PtyOpenResponse::Error { message }).await;
                let _ = send.finish();
                let _ = tokio::time::timeout(std::time::Duration::from_millis(200), send.stopped()).await;
            }
            return Ok(());
        }
        track_inbound_conn(&self.inbound, &conn).await;

        loop {
            let (mut send, mut recv) = match conn.accept_bi().await {
                Ok(pair) => pair,
                Err(_) => break,
            };
            let handler = Arc::clone(&self.handler);
            let remote_for_task = remote_id.clone();
            tokio::spawn(async move {
                let req: PtyOpenRequest = match read_frame(&mut recv).await {
                    Ok(r) => r,
                    Err(_) => return,
                };
                let pty_res = if let (Some(drv), Some(act)) =
                    (req.setup_driver.as_deref(), req.setup_action.as_deref())
                {
                    handler
                        .open_local_setup_pty(&remote_for_task, drv, act, req.cols, req.rows)
                        .await
                } else {
                    handler.open_local_pty(&remote_for_task, &req).await
                };
                let (pty_tx, mut pty_rx) = match pty_res {
                    Ok(pair) => pair,
                    Err(err) => {
                        let _ = write_frame(
                            &mut send,
                            &PtyOpenResponse::Error {
                                message: err.to_string(),
                            },
                        )
                        .await;
                        let _ = send.finish();
                        return;
                    }
                };
                if write_frame(&mut send, &PtyOpenResponse::Ok).await.is_err() {
                    return;
                }

                let quic_to_pty = async {
                    while let Ok(frame) = read_frame::<PtyFrame>(&mut recv).await {
                        if pty_tx.send(frame).await.is_err() {
                            break;
                        }
                    }
                };
                let pty_to_quic = async {
                    while let Some(frame) = pty_rx.recv().await {
                        if write_frame(&mut send, &frame).await.is_err() {
                            break;
                        }
                    }
                    let _ = send.finish();
                };
                tokio::select! {
                    _ = quic_to_pty => {}
                    _ = pty_to_quic => {}
                }
            });
        }

        untrack_inbound_conn(&self.inbound, peer_id).await;
        Ok(())
    }
}

type PoolKey = (EndpointId, &'static [u8]);

/// Live Iroh 1.6 networking node managing QUIC endpoint, RPC + Blob + Tunnel + PTY routers, and pooled connections.
pub struct NetNode {
    endpoint: Endpoint,
    router: Router,
    conns: Mutex<HashMap<PoolKey, Connection>>,
    dials: Mutex<HashMap<PoolKey, std::sync::Weak<Mutex<()>>>>,
    inbound_conns: InboundConnMap,
}

impl NetNode {
    pub async fn start(
        secret_key: SecretKey,
        mode: NetMode,
        handler: Arc<dyn RpcHandler>,
        blobs: Arc<BlobStore>,
    ) -> Result<Arc<Self>> {
        let endpoint = match &mode {
            NetMode::N0 => Endpoint::builder(presets::N0)
                .secret_key(secret_key)
                .bind()
                .await
                .context("binding iroh N0 endpoint")?,
            NetMode::LocalOnly => Endpoint::builder(presets::Minimal)
                .secret_key(secret_key)
                .bind()
                .await
                .context("binding iroh Minimal endpoint")?,
            NetMode::CustomRelay(url_str) => {
                let relay_url: RelayUrl = url_str
                    .parse()
                    .with_context(|| format!("invalid custom relay URL '{url_str}'"))?;
                let relay_map = RelayMap::from(relay_url);
                Endpoint::builder(presets::N0)
                    .relay_mode(RelayMode::Custom(relay_map))
                    .secret_key(secret_key)
                    .bind()
                    .await
                    .context("binding iroh custom-relay endpoint")?
            }
        };

        let inbound_conns: InboundConnMap = Arc::new(Mutex::new(HashMap::new()));
        let rpc_proto = WispRpcProtocol {
            handler: Arc::clone(&handler),
            inbound: Arc::clone(&inbound_conns),
        };
        let blob_proto = WispBlobProtocol {
            handler: Arc::clone(&handler),
            blobs,
            inbound: Arc::clone(&inbound_conns),
        };
        let tunnel_proto = WispTunnelProtocol {
            handler: Arc::clone(&handler),
            inbound: Arc::clone(&inbound_conns),
        };
        let pty_proto = WispPtyProtocol {
            handler,
            inbound: Arc::clone(&inbound_conns),
        };

        let router = Router::builder(endpoint.clone())
            .accept(WISP_RPC_ALPN, rpc_proto)
            .accept(WISP_BLOB_ALPN, blob_proto)
            .accept(WISP_TUNNEL_ALPN, tunnel_proto)
            .accept(WISP_PTY_ALPN, pty_proto)
            .spawn();

        info!(
            endpoint_id = %endpoint.id(),
            ?mode,
            "iroh endpoint bound with RPC + BLAKE3 Blob + Port Tunnel + PTY protocols"
        );

        Ok(Arc::new(Self {
            endpoint,
            router,
            conns: Mutex::new(HashMap::new()),
            dials: Mutex::new(HashMap::new()),
            inbound_conns,
        }))
    }

    /// Immediately terminate all cached outbound and active inbound QUIC connections for a revoked peer.
    pub async fn disconnect_peer(&self, endpoint_id: &str) {
        let Ok(id) = EndpointId::from_str(endpoint_id) else {
            return;
        };
        {
            let mut guard = self.conns.lock().await;
            for alpn in [WISP_RPC_ALPN, WISP_BLOB_ALPN, WISP_TUNNEL_ALPN, WISP_PTY_ALPN] {
                if let Some(conn) = guard.remove(&(id, alpn)) {
                    conn.close(4001u32.into(), b"peer revoked");
                }
            }
        }
        {
            let mut guard = self.inbound_conns.lock().await;
            if let Some(list) = guard.remove(&id) {
                for conn in list {
                    conn.close(4001u32.into(), b"peer revoked");
                }
            }
        }
    }

    pub async fn wait_online(&self, timeout: std::time::Duration) {
        let _ = tokio::time::timeout(timeout, self.endpoint.online()).await;
    }

    pub fn endpoint_id(&self) -> String {
        self.endpoint.id().to_string()
    }

    pub fn addr(&self) -> EndpointAddr {
        self.endpoint.addr()
    }

    pub fn addr_json(&self) -> Result<String> {
        serde_json::to_string(&self.endpoint.addr()).context("serializing EndpointAddr")
    }

    fn resolve_target_addr(
        &self,
        endpoint_id: &str,
        addr_json: Option<&str>,
    ) -> Result<EndpointAddr> {
        if let Some(json) = addr_json {
            if let Ok(addr) = serde_json::from_str::<EndpointAddr>(json) {
                return Ok(addr);
            }
        }
        let id = EndpointId::from_str(endpoint_id)
            .with_context(|| format!("invalid iroh EndpointId '{endpoint_id}'"))?;
        Ok(EndpointAddr::from(id))
    }

    async fn get_or_connect_alpn(
        &self,
        addr: EndpointAddr,
        alpn: &'static [u8],
    ) -> Result<Connection> {
        let key = (addr.id, alpn);
        if let Some(existing) = self.conns.lock().await.get(&key)
            && existing.close_reason().is_none()
        {
            return Ok(existing.clone());
        }
        // A reconnect often races a UI refresh and outbox retries. Only one
        // caller should dial a given endpoint/protocol at a time. Unrelated
        // peers proceed independently, even when a dial hangs or is cancelled.
        let dial = {
            let mut dials = self.dials.lock().await;
            dials.retain(|_, lock| lock.strong_count() != 0);
            if let Some(lock) = dials.get(&key).and_then(std::sync::Weak::upgrade) {
                lock
            } else {
                let lock = Arc::new(Mutex::new(()));
                dials.insert(key, Arc::downgrade(&lock));
                lock
            }
        };
        let _dialing = dial.lock().await;
        {
            let mut guard = self.conns.lock().await;
            if let Some(existing) = guard.get(&key) {
                if existing.close_reason().is_none() {
                    return Ok(existing.clone());
                }
                guard.remove(&key);
            }
        }

        let id = addr.id;
        let conn = self
            .endpoint
            .connect(addr, alpn)
            .await
            .with_context(|| format!("dialing peer {id} over iroh"))?;

        // The handshake often finishes on a relay just before hole punching
        // succeeds. Give Iroh a bounded opportunity to select a direct route
        // before exchanging whole driver catalogs, session snapshots or blobs.
        if (alpn == WISP_RPC_ALPN || alpn == WISP_BLOB_ALPN)
            && !conn.paths().iter().any(|p| p.is_selected() && p.is_ip())
        {
            let mut paths = conn.paths_stream();
            let _ = tokio::time::timeout(
                Duration::from_millis(900),
                paths.wait_any(|p| p.is_selected() && p.is_ip()),
            )
            .await;
            debug!(
                peer = %id,
                direct = conn.paths().iter().any(|p| p.is_selected() && p.is_ip()),
                "initial Iroh route"
            );
        }
        self.conns.lock().await.insert(key, conn.clone());
        Ok(conn)
    }

    async fn invalidate_conn(&self, id: EndpointId, alpn: &'static [u8]) {
        self.conns.lock().await.remove(&(id, alpn));
    }

    pub async fn call_addr(&self, addr_json: &str, req: RpcRequest) -> Result<RpcResponse> {
        let addr: EndpointAddr =
            serde_json::from_str(addr_json).context("parsing peer EndpointAddr JSON")?;
        self.call_endpoint_addr(addr, req).await
    }

    pub async fn call_peer(
        &self,
        endpoint_id: &str,
        addr_json: Option<&str>,
        req: RpcRequest,
    ) -> Result<RpcResponse> {
        let addr = self.resolve_target_addr(endpoint_id, addr_json)?;
        self.call_endpoint_addr(addr, req).await
    }

    async fn call_endpoint_addr(&self, addr: EndpointAddr, req: RpcRequest) -> Result<RpcResponse> {
        let id = addr.id;
        let conn = self.get_or_connect_alpn(addr.clone(), WISP_RPC_ALPN).await?;
        match self.send_rpc_on(&conn, &req).await {
            Ok(resp) => Ok(resp),
            Err(first_err) => {
                self.invalidate_conn(id, WISP_RPC_ALPN).await;
                // A lost reply does not mean the mutation failed. Never replay a command, spawn or prompt.
                if req.is_mutating() {
                    return Err(first_err);
                }
                let fresh = self
                    .get_or_connect_alpn(addr, WISP_RPC_ALPN)
                    .await
                    .map_err(|_| first_err)?;
                self.send_rpc_on(&fresh, &req).await
            }
        }
    }

    async fn send_rpc_on(&self, conn: &Connection, req: &RpcRequest) -> Result<RpcResponse> {
        let (mut send, mut recv) = conn
            .open_bi()
            .await
            .context("opening QUIC bi-stream for RPC")?;
        write_frame(&mut send, req).await?;
        send.finish().context("finishing RPC request stream")?;
        read_frame(&mut recv).await
    }

    /// Stream a BLAKE3-verified blob from a peer over `/wisp/blob/1` directly into `dest_store`.
    pub async fn fetch_blob(
        &self,
        endpoint_id: &str,
        addr_json: Option<&str>,
        hash: &str,
        dest_store: &BlobStore,
    ) -> Result<u64> {
        if !BlobStore::is_valid_hash(hash) {
            bail!("invalid BLAKE3 hash '{hash}'");
        }
        if dest_store.has(hash) {
            return dest_store.size(hash);
        }

        let addr = self.resolve_target_addr(endpoint_id, addr_json)?;
        let conn = self.get_or_connect_alpn(addr, WISP_BLOB_ALPN).await?;
        let (mut send, mut recv) = conn
            .open_bi()
            .await
            .context("opening QUIC bi-stream for blob fetch")?;

        write_frame(
            &mut send,
            &BlobRequest {
                hash: hash.to_string(),
            },
        )
        .await?;
        send.finish()?;

        let header: BlobResponse = read_frame(&mut recv).await?;
        let expected_size = match header {
            BlobResponse::Ok { size } => size,
            BlobResponse::Error { message } => bail!("remote blob fetch failed: {message}"),
        };
        if expected_size > MAX_BLOB_TRANSFER_BYTES {
            bail!("blob exceeds maximum transfer limit ({expected_size} bytes)");
        }

        let tmp = dest_store.temp_path();
        let mut out = tokio::fs::File::create(&tmp).await?;
        let mut hasher = blake3::Hasher::new();
        let mut received: u64 = 0;
        let mut buf = vec![0u8; BLOB_CHUNK_BYTES];

        loop {
            match recv.read(&mut buf).await? {
                None => break,
                Some(n) => {
                    received += n as u64;
                    if received > expected_size {
                        let _ = tokio::fs::remove_file(&tmp).await;
                        bail!("remote sent more bytes than declared blob size");
                    }
                    hasher.update(&buf[..n]);
                    out.write_all(&buf[..n]).await?;
                }
            }
        }
        out.flush().await?;
        drop(out);

        if received != expected_size {
            let _ = tokio::fs::remove_file(&tmp).await;
            bail!("truncated blob stream: got {received} bytes, expected {expected_size}");
        }
        let actual_hash = hasher.finalize().to_hex().to_string();
        if actual_hash != hash {
            let _ = tokio::fs::remove_file(&tmp).await;
            bail!("BLAKE3 digest mismatch: expected {hash}, got {actual_hash}");
        }

        dest_store.commit_verified_temp(&tmp, hash)
    }

    /// Open an authenticated QUIC bi-stream tunneled to `127.0.0.1:<remote_port>` on a paired peer.
    pub async fn open_tunnel_stream(
        &self,
        endpoint_id: &str,
        addr_json: Option<&str>,
        remote_port: u16,
    ) -> Result<(SendStream, RecvStream)> {
        self.open_target_stream(
            endpoint_id,
            addr_json,
            TunnelRequest {
                port: remote_port,
                service: None,
            },
        )
        .await
    }

    pub async fn open_service_stream(
        &self,
        endpoint_id: &str,
        addr_json: Option<&str>,
        service: &str,
    ) -> Result<(SendStream, RecvStream)> {
        self.open_target_stream(
            endpoint_id,
            addr_json,
            TunnelRequest {
                port: 0,
                service: Some(service.to_owned()),
            },
        )
        .await
    }

    async fn open_target_stream(
        &self,
        endpoint_id: &str,
        addr_json: Option<&str>,
        request: TunnelRequest,
    ) -> Result<(SendStream, RecvStream)> {
        let addr = self.resolve_target_addr(endpoint_id, addr_json)?;
        let id = addr.id;
        let conn = self.get_or_connect_alpn(addr.clone(), WISP_TUNNEL_ALPN).await?;
        match self.open_tunnel_on_conn(&conn, &request).await {
            Ok(pair) => Ok(pair),
            Err(first_err) => {
                // Only retry if the QUIC stream/connection died (not an explicit remote TunnelResponse::Error)
                if first_err.to_string().contains("remote tunnel rejected") {
                    return Err(first_err);
                }
                self.invalidate_conn(id, WISP_TUNNEL_ALPN).await;
                let fresh = self
                    .get_or_connect_alpn(addr, WISP_TUNNEL_ALPN)
                    .await
                    .map_err(|_| first_err)?;
                self.open_tunnel_on_conn(&fresh, &request).await
            }
        }
    }

    async fn open_tunnel_on_conn(
        &self,
        conn: &Connection,
        request: &TunnelRequest,
    ) -> Result<(SendStream, RecvStream)> {
        let (mut send, mut recv) = conn
            .open_bi()
            .await
            .context("opening QUIC bi-stream for port tunnel")?;
        write_frame(&mut send, request).await?;
        let ack: TunnelResponse = read_frame(&mut recv).await?;
        match ack {
            TunnelResponse::Ok => Ok((send, recv)),
            TunnelResponse::Error { message } => {
                bail!("remote tunnel rejected: {message}")
            }
        }
    }

    /// Open an authenticated interactive PTY stream to a session hosted on a paired remote peer over `/wisp/pty/1`.
    pub async fn open_remote_pty(
        &self,
        endpoint_id: &str,
        addr_json: Option<&str>,
        session_id: &str,
        cols: u16,
        rows: u16,
    ) -> Result<(mpsc::Sender<PtyFrame>, mpsc::Receiver<PtyFrame>)> {
        self.open_remote_pty_req(
            endpoint_id,
            addr_json,
            PtyOpenRequest {
                session_id: session_id.to_string(),
                terminal_id: None,
                take_control: false,
                setup_driver: None,
                setup_action: None,
                cols,
                rows,
            },
        )
        .await
    }

    /// Open an authenticated allowlisted agent setup/upgrade PTY on a paired remote peer over `/wisp/pty/1`.
    pub async fn open_remote_setup_pty(
        &self,
        endpoint_id: &str,
        addr_json: Option<&str>,
        driver: &str,
        action: &str,
        cols: u16,
        rows: u16,
    ) -> Result<(mpsc::Sender<PtyFrame>, mpsc::Receiver<PtyFrame>)> {
        self.open_remote_pty_req(
            endpoint_id,
            addr_json,
            PtyOpenRequest {
                session_id: String::new(),
                setup_driver: Some(driver.to_string()),
                terminal_id: None,
                take_control: false,
                setup_action: Some(action.to_string()),
                cols,
                rows,
            },
        )
        .await
    }

    pub async fn open_remote_pty_req(
        &self,
        endpoint_id: &str,
        addr_json: Option<&str>,
        req: PtyOpenRequest,
    ) -> Result<(mpsc::Sender<PtyFrame>, mpsc::Receiver<PtyFrame>)> {
        let addr = self.resolve_target_addr(endpoint_id, addr_json)?;
        let id = addr.id;
        let conn = self.get_or_connect_alpn(addr.clone(), WISP_PTY_ALPN).await?;

        let open_on = |c: Connection| {
            let req_cloned = req.clone();
            async move {
                let (mut send, mut recv) = c
                    .open_bi()
                    .await
                    .context("opening QUIC bi-stream for remote PTY")?;
                write_frame(&mut send, &req_cloned).await?;
                let ack: PtyOpenResponse = read_frame(&mut recv).await?;
                match ack {
                    PtyOpenResponse::Ok => Ok((send, recv)),
                    PtyOpenResponse::Error { message } => {
                        bail!("remote PTY rejected: {message}")
                    }
                }
            }
        };

        let (mut send, mut recv) = match open_on(conn).await {
            Ok(pair) => pair,
            Err(first_err) => {
                if first_err.to_string().contains("remote PTY rejected") {
                    return Err(first_err);
                }
                self.invalidate_conn(id, WISP_PTY_ALPN).await;
                let fresh = self
                    .get_or_connect_alpn(addr, WISP_PTY_ALPN)
                    .await
                    .map_err(|_| first_err)?;
                open_on(fresh).await?
            }
        };

        let (in_tx, mut in_rx) = mpsc::channel::<PtyFrame>(64);
        let (out_tx, out_rx) = mpsc::channel::<PtyFrame>(64);

        tokio::spawn(async move {
            let to_quic = async {
                while let Some(frame) = in_rx.recv().await {
                    if write_frame(&mut send, &frame).await.is_err() {
                        break;
                    }
                }
                let _ = send.finish();
            };
            let from_quic = async {
                while let Ok(frame) = read_frame::<PtyFrame>(&mut recv).await {
                    if out_tx.send(frame).await.is_err() {
                        break;
                    }
                }
            };
            tokio::select! {
                _ = to_quic => {}
                _ = from_quic => {}
            }
        });

        Ok((in_tx, out_rx))
    }

    pub async fn open_subscription(
        &self,
        endpoint_id: &str,
        addr_json: Option<&str>,
    ) -> Result<Subscription> {
        let addr = self.resolve_target_addr(endpoint_id, addr_json)?;
        let conn = self.get_or_connect_alpn(addr, WISP_RPC_ALPN).await?;
        let (mut send, mut recv) = conn
            .open_bi()
            .await
            .context("opening QUIC bi-stream for subscribe")?;
        write_frame(&mut send, &RpcRequest::Subscribe).await?;
        send.finish()?;

        let ack: RpcResponse = read_frame(&mut recv).await?;
        match ack {
            RpcResponse::Ok => {}
            RpcResponse::Error { message } => bail!("subscribe rejected: {message}"),
            other => bail!("unexpected subscribe ack: {other:?}"),
        }

        Ok(Subscription(recv))
    }

    pub async fn shutdown(&self) -> Result<()> {
        self.router
            .shutdown()
            .await
            .map_err(|e| anyhow!("shutting down iroh router: {e}"))
    }
}

pub struct Subscription(RecvStream);
impl Subscription {
    pub async fn next_message(&mut self) -> Result<WsServerMessage> {
        read_frame(&mut self.0).await
    }
}

// Preserve the existing length-prefixed wire format. A short bounded batch
// reduces small QUIC writes without delaying decisions or state transitions.
async fn forward_subscription(
    rx: &mut broadcast::Receiver<WsServerMessage>,
    send: &mut SendStream,
) -> Result<()> {
    let mut batch = Vec::with_capacity(4096);
    loop {
        let mut msg = rx.recv().await?;
        let deadline = Instant::now() + Duration::from_millis(25);
        loop {
            append_frame(&mut batch, &msg)?;
            if batch.len() >= 32 * 1024 || !is_stream_delta(&msg) || Instant::now() >= deadline {
                break;
            }
            match tokio::time::timeout_at(deadline, rx.recv()).await {
                Ok(Ok(next)) => msg = next,
                Ok(Err(err)) => {
                    send.write_all(&batch).await?;
                    return Err(err.into());
                }
                Err(_) => break,
            }
        }
        send.write_all(&batch).await?;
        batch.clear();
        if batch.capacity() > 128 * 1024 {
            batch.shrink_to(4096);
        }
    }
}

fn is_stream_delta(msg: &WsServerMessage) -> bool {
    matches!(msg, WsServerMessage::Event { event } if matches!(event.kind,
        wisp_proto::EventKind::MessageDelta { .. } | wisp_proto::EventKind::ToolCallDelta { .. }))
}

fn append_frame<T: Serialize>(buf: &mut Vec<u8>, value: &T) -> Result<()> {
    let offset = buf.len();
    buf.extend_from_slice(&[0; 4]);
    serde_json::to_writer(&mut *buf, value).context("serializing RPC frame")?;
    let len = buf.len() - offset - 4;
    if len > MAX_FRAME_BYTES {
        bail!("RPC frame too large ({len} bytes)");
    }
    buf[offset..offset + 4].copy_from_slice(&(len as u32).to_be_bytes());
    Ok(())
}

async fn write_frame<T: Serialize>(send: &mut SendStream, value: &T) -> Result<()> {
    let mut frame = Vec::new();
    append_frame(&mut frame, value)?;
    send.write_all(&frame).await.context("writing frame")?;
    Ok(())
}

async fn read_frame<T: DeserializeOwned>(recv: &mut RecvStream) -> Result<T> {
    let mut len_buf = [0u8; 4];
    recv.read_exact(&mut len_buf)
        .await
        .context("reading frame length")?;
    let len = u32::from_be_bytes(len_buf) as usize;
    if len > MAX_FRAME_BYTES {
        bail!("incoming RPC frame exceeds max size ({len} bytes)");
    }
    let mut buf = vec![0u8; len];
    recv.read_exact(&mut buf)
        .await
        .context("reading frame payload")?;
    serde_json::from_slice(&buf).context("deserializing RPC frame")
}
