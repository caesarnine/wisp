use anyhow::{Context, Result, anyhow, bail};
use async_trait::async_trait;
use iroh::endpoint::{Connection, RecvStream, SendStream, presets};
use iroh::protocol::{AcceptError, ProtocolHandler, Router};
use iroh::{Endpoint, EndpointAddr, EndpointId, SecretKey};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;
use std::str::FromStr;
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::broadcast::error::RecvError;
use tokio::sync::{Mutex, broadcast, mpsc};
use tracing::{debug, info, warn};
use wisp_proto::{
    RpcRequest, RpcResponse, WISP_BLOB_ALPN, WISP_PTY_ALPN, WISP_RPC_ALPN, WISP_TUNNEL_ALPN,
    WsServerMessage,
};
use wisp_workspace::BlobStore;

const MAX_FRAME_BYTES: usize = 32 * 1024 * 1024;
const BLOB_CHUNK_BYTES: usize = 64 * 1024;
const MAX_BLOB_TRANSFER_BYTES: u64 = 256 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NetMode {
    /// Full Iroh N0 preset (global relay + DNS/pkarr lookup for NAT traversal).
    N0,
    /// Minimal direct-UDP preset (zero external relay/DNS traffic; ideal for LAN & tests).
    LocalOnly,
}

/// Interactive PTY frames multiplexed over local channels or Iroh `/wisp/pty/1`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum PtyFrame {
    Input { data: Vec<u8> },
    Resize { cols: u16, rows: u16 },
    Output { data: Vec<u8> },
    Exited { code: i32 },
}

/// Application callback implemented by `wisp-daemon` to serve incoming Iroh RPCs and PTYs.
#[async_trait]
pub trait RpcHandler: Send + Sync + 'static {
    async fn handle_rpc(&self, remote_id: String, req: RpcRequest) -> RpcResponse;
    async fn authorize_subscriber(&self, remote_id: &str) -> bool;
    fn subscribe_local_bus(&self) -> broadcast::Receiver<WsServerMessage>;

    async fn open_local_pty(
        &self,
        _session_id: &str,
        _cols: u16,
        _rows: u16,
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

#[derive(Debug, Serialize, Deserialize)]
struct BlobRequest {
    hash: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum BlobResponse {
    Ok { size: u64 },
    Error { message: String },
}

#[derive(Clone)]
struct WispRpcProtocol {
    handler: Arc<dyn RpcHandler>,
}

impl std::fmt::Debug for WispRpcProtocol {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WispRpcProtocol").finish()
    }
}

impl ProtocolHandler for WispRpcProtocol {
    async fn accept(&self, connection: Connection) -> Result<(), AcceptError> {
        let remote_id = connection.remote_id().to_string();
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
                    if write_frame(&mut send, &RpcResponse::Ok).await.is_err() {
                        return;
                    }
                    let mut rx = handler.subscribe_local_bus();
                    loop {
                        match rx.recv().await {
                            Ok(msg) => {
                                if write_frame(&mut send, &msg).await.is_err() {
                                    break;
                                }
                            }
                            Err(RecvError::Lagged(_)) => continue,
                            Err(RecvError::Closed) => break,
                        }
                    }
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

        Ok(())
    }
}

/// Authenticated BLAKE3 blob streaming protocol (`ALPN: /wisp/blob/1`).
#[derive(Clone)]
struct WispBlobProtocol {
    handler: Arc<dyn RpcHandler>,
    blobs: Arc<BlobStore>,
}

impl std::fmt::Debug for WispBlobProtocol {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WispBlobProtocol").finish()
    }
}

impl ProtocolHandler for WispBlobProtocol {
    async fn accept(&self, connection: Connection) -> Result<(), AcceptError> {
        let remote_id = connection.remote_id().to_string();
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
                if !handler.authorize_subscriber(&remote).await {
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

        Ok(())
    }
}

#[derive(Debug, Serialize, Deserialize)]
struct TunnelRequest {
    port: u16,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum TunnelResponse {
    Ok,
    Error { message: String },
}

/// Authenticated loopback TCP/HTTP port tunneling protocol mounted on `WISP_TUNNEL_ALPN` (`/wisp/tunnel/1`).
/// Strictly dials `127.0.0.1:<port>` (or `[::1]:<port>` fallback) on the local host and enforces
/// the same mutual-TLS peer ACL as `/wisp/rpc/1`.
#[derive(Clone)]
struct WispTunnelProtocol {
    handler: Arc<dyn RpcHandler>,
}

impl std::fmt::Debug for WispTunnelProtocol {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WispTunnelProtocol").finish()
    }
}

impl ProtocolHandler for WispTunnelProtocol {
    async fn accept(&self, conn: Connection) -> Result<(), AcceptError> {
        let remote_id = conn.remote_id().to_string();
        if !self.handler.authorize_subscriber(&remote_id).await {
            debug!(remote_id, "rejecting unauthorized peer on /wisp/tunnel/1");
            if let Ok((mut send, mut recv)) = conn.accept_bi().await {
                let _ = read_frame::<TunnelRequest>(&mut recv).await;
                let _ = write_frame(
                    &mut send,
                    &TunnelResponse::Error {
                        message: format!("unauthorized peer {remote_id}"),
                    },
                )
                .await;
                let _ = send.finish();
            }
            return Ok(());
        }

        loop {
            let (mut send, mut recv) = match conn.accept_bi().await {
                Ok(pair) => pair,
                Err(_) => break,
            };
            tokio::spawn(async move {
                let req: TunnelRequest = match read_frame(&mut recv).await {
                    Ok(r) => r,
                    Err(_) => return,
                };
                if req.port == 0 {
                    let _ = write_frame(
                        &mut send,
                        &TunnelResponse::Error {
                            message: "invalid port 0".into(),
                        },
                    )
                    .await;
                    let _ = send.finish();
                    return;
                }

                // Strictly connect to loopback only so peers cannot proxy to arbitrary hosts.
                let tcp = match TcpStream::connect(("127.0.0.1", req.port)).await {
                    Ok(s) => s,
                    Err(e4) => match TcpStream::connect(("::1", req.port)).await {
                        Ok(s) => s,
                        Err(_) => {
                            let _ = write_frame(
                                &mut send,
                                &TunnelResponse::Error {
                                    message: format!(
                                        "nothing listening on loopback port {}: {e4}",
                                        req.port
                                    ),
                                },
                            )
                            .await;
                            let _ = send.finish();
                            return;
                        }
                    },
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

        Ok(())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PtyOpenRequest {
    #[serde(default)]
    session_id: String,
    #[serde(default)]
    setup_driver: Option<String>,
    #[serde(default)]
    setup_action: Option<String>,
    cols: u16,
    rows: u16,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum PtyOpenResponse {
    Ok,
    Error { message: String },
}

/// Authenticated interactive PTY streaming protocol mounted on `WISP_PTY_ALPN` (`/wisp/pty/1`).
#[derive(Clone)]
struct WispPtyProtocol {
    handler: Arc<dyn RpcHandler>,
}

impl std::fmt::Debug for WispPtyProtocol {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WispPtyProtocol").finish()
    }
}

impl ProtocolHandler for WispPtyProtocol {
    async fn accept(&self, conn: Connection) -> Result<(), AcceptError> {
        let remote_id = conn.remote_id().to_string();
        if !self.handler.authorize_subscriber(&remote_id).await {
            debug!(remote_id, "rejecting unauthorized peer on /wisp/pty/1");
            if let Ok((mut send, mut recv)) = conn.accept_bi().await {
                let _ = read_frame::<PtyOpenRequest>(&mut recv).await;
                let _ = write_frame(
                    &mut send,
                    &PtyOpenResponse::Error {
                        message: format!("unauthorized peer {remote_id}"),
                    },
                )
                .await;
                let _ = send.finish();
                let _ = tokio::time::timeout(std::time::Duration::from_millis(200), send.stopped()).await;
            }
            return Ok(());
        }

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
                    handler
                        .open_local_pty(&req.session_id, req.cols, req.rows)
                        .await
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

        Ok(())
    }
}

/// Live Iroh 1.6 networking node managing QUIC endpoint, RPC + Blob + Tunnel + PTY routers, and pooled connections.
pub struct NetNode {
    endpoint: Endpoint,
    router: Router,
    conns: Mutex<HashMap<(EndpointId, &'static [u8]), Connection>>,
}

impl NetNode {
    pub async fn start(
        secret_key: SecretKey,
        mode: NetMode,
        handler: Arc<dyn RpcHandler>,
        blobs: Arc<BlobStore>,
    ) -> Result<Arc<Self>> {
        let endpoint = match mode {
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
        };

        let rpc_proto = WispRpcProtocol {
            handler: Arc::clone(&handler),
        };
        let blob_proto = WispBlobProtocol {
            handler: Arc::clone(&handler),
            blobs,
        };
        let tunnel_proto = WispTunnelProtocol {
            handler: Arc::clone(&handler),
        };
        let pty_proto = WispPtyProtocol { handler };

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
        }))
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
        let addr = self.resolve_target_addr(endpoint_id, addr_json)?;
        let id = addr.id;
        let conn = self.get_or_connect_alpn(addr.clone(), WISP_TUNNEL_ALPN).await?;
        match self.open_tunnel_on_conn(&conn, remote_port).await {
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
                self.open_tunnel_on_conn(&fresh, remote_port).await
            }
        }
    }

    async fn open_tunnel_on_conn(
        &self,
        conn: &Connection,
        remote_port: u16,
    ) -> Result<(SendStream, RecvStream)> {
        let (mut send, mut recv) = conn
            .open_bi()
            .await
            .context("opening QUIC bi-stream for port tunnel")?;
        write_frame(&mut send, &TunnelRequest { port: remote_port }).await?;
        let ack: TunnelResponse = read_frame(&mut recv).await?;
        match ack {
            TunnelResponse::Ok => Ok((send, recv)),
            TunnelResponse::Error { message } => {
                bail!("remote tunnel rejected port {remote_port}: {message}")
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
                setup_action: Some(action.to_string()),
                cols,
                rows,
            },
        )
        .await
    }

    async fn open_remote_pty_req(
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

    pub async fn subscribe_peer(
        &self,
        endpoint_id: &str,
        addr_json: Option<&str>,
        tx: mpsc::Sender<WsServerMessage>,
    ) -> Result<()> {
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

        loop {
            match read_frame::<WsServerMessage>(&mut recv).await {
                Ok(msg) => {
                    if tx.send(msg).await.is_err() {
                        break;
                    }
                }
                Err(err) => {
                    warn!(peer = endpoint_id, ?err, "peer subscription stream ended");
                    return Err(err);
                }
            }
        }
        Ok(())
    }

    pub async fn shutdown(&self) -> Result<()> {
        self.router
            .shutdown()
            .await
            .map_err(|e| anyhow!("shutting down iroh router: {e}"))
    }
}

async fn write_frame<T: Serialize>(send: &mut SendStream, value: &T) -> Result<()> {
    let payload = serde_json::to_vec(value).context("serializing RPC frame")?;
    if payload.len() > MAX_FRAME_BYTES {
        bail!("RPC frame too large ({} bytes)", payload.len());
    }
    let len = (payload.len() as u32).to_be_bytes();
    send.write_all(&len).await.context("writing frame length")?;
    send.write_all(&payload)
        .await
        .context("writing frame payload")?;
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
