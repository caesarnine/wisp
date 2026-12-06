use anyhow::{Context, Result, anyhow, bail};
use async_trait::async_trait;
use iroh::endpoint::{Connection, RecvStream, SendStream, presets};
use iroh::protocol::{AcceptError, ProtocolHandler, Router};
use iroh::{Endpoint, EndpointAddr, EndpointId, SecretKey};
use serde::Serialize;
use serde::de::DeserializeOwned;
use std::collections::HashMap;
use std::path::Path;
use std::str::FromStr;
use std::sync::Arc;
use tokio::sync::broadcast::error::RecvError;
use tokio::sync::{Mutex, broadcast, mpsc};
use tracing::{debug, info, warn};
use wisp_proto::{RpcRequest, RpcResponse, WISP_RPC_ALPN, WsServerMessage};

const MAX_FRAME_BYTES: usize = 32 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NetMode {
    /// Full Iroh N0 preset (global relay + DNS/pkarr lookup for NAT traversal).
    N0,
    /// Minimal direct-UDP preset (zero external relay/DNS traffic; ideal for LAN & tests).
    LocalOnly,
}

/// Application callback implemented by `wisp-daemon` to serve incoming Iroh RPCs.
#[async_trait]
pub trait RpcHandler: Send + Sync + 'static {
    async fn handle_rpc(&self, remote_id: String, req: RpcRequest) -> RpcResponse;
    async fn authorize_subscriber(&self, remote_id: &str) -> bool;
    fn subscribe_local_bus(&self) -> broadcast::Receiver<WsServerMessage>;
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
}

impl std::fmt::Debug for WispRpcProtocol {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WispRpcProtocol").finish()
    }
}

impl ProtocolHandler for WispRpcProtocol {
    async fn accept(&self, connection: Connection) -> Result<(), AcceptError> {
        let remote_id = connection.remote_id().to_string();
        debug!(remote = %remote_id, "accepted iroh connection");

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

/// Live Iroh 1.6 networking node managing QUIC endpoint, router, and pooled peer connections.
pub struct NetNode {
    endpoint: Endpoint,
    router: Router,
    conns: Mutex<HashMap<EndpointId, Connection>>,
}

impl NetNode {
    pub async fn start(
        secret_key: SecretKey,
        mode: NetMode,
        handler: Arc<dyn RpcHandler>,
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

        let protocol = WispRpcProtocol { handler };
        let router = Router::builder(endpoint.clone())
            .accept(WISP_RPC_ALPN, protocol)
            .spawn();

        info!(
            endpoint_id = %endpoint.id(),
            ?mode,
            "iroh endpoint bound and router spawned"
        );

        Ok(Arc::new(Self {
            endpoint,
            router,
            conns: Mutex::new(HashMap::new()),
        }))
    }

    /// Wait briefly for relay / network online readiness in N0 mode (best-effort; never fatal).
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

    async fn get_or_connect(&self, addr: EndpointAddr) -> Result<Connection> {
        let id = addr.id;
        {
            let mut guard = self.conns.lock().await;
            if let Some(existing) = guard.get(&id) {
                if existing.close_reason().is_none() {
                    return Ok(existing.clone());
                }
                guard.remove(&id);
            }
        }

        let conn = self
            .endpoint
            .connect(addr, WISP_RPC_ALPN)
            .await
            .with_context(|| format!("dialing peer {id} over iroh"))?;

        self.conns.lock().await.insert(id, conn.clone());
        Ok(conn)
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
        let conn = self.get_or_connect(addr.clone()).await?;
        match self.send_rpc_on(&conn, &req).await {
            Ok(resp) => Ok(resp),
            Err(first_err) => {
                // Retry once with a fresh connection in case the cached QUIC conn went stale.
                self.conns.lock().await.remove(&id);
                let fresh = self.get_or_connect(addr).await.map_err(|_| first_err)?;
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

    /// Open a persistent Iroh subscription stream and forward every pushed `WsServerMessage` into `tx`.
    pub async fn subscribe_peer(
        &self,
        endpoint_id: &str,
        addr_json: Option<&str>,
        tx: mpsc::Sender<WsServerMessage>,
    ) -> Result<()> {
        let addr = self.resolve_target_addr(endpoint_id, addr_json)?;
        let conn = self.get_or_connect(addr).await?;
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
