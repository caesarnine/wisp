//! Zero-knowledge browser Iroh WASM transport for Wisp.
//!
//! Runs inside a dedicated Web Worker in the standalone static web client (`app.wisp.binal.pub`).
//! Speaks the exact same authenticated QUIC protocols (`/wisp/rpc/1`, `/wisp/blob/1`, `/wisp/pty/1`)
//! as native `wisp-net` over Iroh's browser WebSocket relay transport, with end-to-end TLS 1.3
//! encryption directly between the browser's Ed25519 keypair and each paired Wisp daemon.
//!
//! Privacy design:
//! - Uses `presets::Minimal` + `PkarrResolver::n0_dns()` ONLY (never `PkarrPublisher`), so the
//!   browser's own `EndpointId` is never published to `dns.iroh.link`.
//! - Normalizes trailing-dot n0 relay URLs so strict browser CSP `connect-src` rules work cleanly.
//! - Verifies BLAKE3 content digests in WASM on every `/wisp/blob/1` fetch before returning bytes.

use anyhow::{Context, Result, anyhow, bail};
use getrandom_03 as _;
use iroh::address_lookup::PkarrResolver;
use iroh::endpoint::{Connection, RecvStream, SendStream, presets};
use iroh::{Endpoint, EndpointAddr, EndpointId, RelayMap, RelayMode, RelayUrl, SecretKey, TransportAddr};
use js_sys::{Function, Uint8Array};
use serde::{Serialize, de::DeserializeOwned};
use std::collections::HashMap;
use std::rc::Rc;
use std::str::FromStr;
use std::sync::Arc;
use tokio::sync::{Mutex, mpsc};
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::spawn_local;
use wisp_proto::wire::{
    BLOB_CHUNK_BYTES, BlobRequest, BlobResponse, MAX_BLOB_TRANSFER_BYTES, MAX_FRAME_BYTES,
    PtyFrame, PtyOpenRequest, PtyOpenResponse,
};
use wisp_proto::{
    PairingTicket, RpcRequest, RpcResponse, WISP_BLOB_ALPN, WISP_PTY_ALPN, WISP_RPC_ALPN,
    WsServerMessage,
};

const DEFAULT_BROWSER_RELAYS: &[&str] = &[
    "https://use1-1.relay.n0.iroh.link",
    "https://usw1-1.relay.n0.iroh.link",
    "https://euc1-1.relay.n0.iroh.link",
    "https://aps1-1.relay.n0.iroh.link",
];

fn js_err(err: impl std::fmt::Display) -> JsValue {
    JsValue::from_str(&err.to_string())
}

fn normalize_relay_url(raw: &str) -> Option<RelayUrl> {
    let mut parsed = url::Url::parse(raw.trim()).ok()?;
    if let Some(host) = parsed.host_str().map(str::to_string) {
        if let Some(stripped) = host.strip_suffix('.') {
            let _ = parsed.set_host(Some(stripped));
        }
    }
    parsed.as_str().parse::<RelayUrl>().ok()
}

fn normalize_endpoint_addr(mut addr: EndpointAddr) -> EndpointAddr {
    let normalized = addr
        .addrs
        .into_iter()
        .map(|ta| match ta {
            TransportAddr::Relay(url) => {
                if let Some(clean) = normalize_relay_url(url.as_ref()) {
                    TransportAddr::Relay(clean)
                } else {
                    TransportAddr::Relay(url)
                }
            }
            // Browsers cannot dial raw UDP IP sockets directly — strip them to avoid wasted probes
            // while keeping relay addresses intact.
            TransportAddr::Ip(_) => ta,
            other => other,
        })
        .filter(|ta| !matches!(ta, TransportAddr::Ip(_)))
        .collect();
    addr.addrs = normalized;
    addr
}

fn build_relay_map(custom_relay: Option<&str>) -> Result<RelayMap> {
    if let Some(raw) = custom_relay.map(str::trim).filter(|s| !s.is_empty()) {
        let url = normalize_relay_url(raw)
            .ok_or_else(|| anyhow!("invalid custom relay URL '{raw}'"))?;
        return Ok(RelayMap::from(url));
    }
    let urls: Vec<RelayUrl> = DEFAULT_BROWSER_RELAYS
        .iter()
        .filter_map(|s| normalize_relay_url(s))
        .collect();
    if urls.is_empty() {
        bail!("no valid default relay URLs configured");
    }
    Ok(RelayMap::from_iter(urls))
}

fn resolve_target_addr(endpoint_id: &str, addr_json: Option<&str>) -> Result<EndpointAddr> {
    let id = EndpointId::from_str(endpoint_id.trim())
        .with_context(|| format!("invalid endpoint id '{endpoint_id}'"))?;
    if let Some(raw) = addr_json.map(str::trim).filter(|s| !s.is_empty()) {
        if let Ok(parsed) = serde_json::from_str::<EndpointAddr>(raw) {
            if parsed.id == id {
                return Ok(normalize_endpoint_addr(parsed));
            }
        }
    }
    Ok(EndpointAddr::new(id))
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

/// Generate a fresh 32-byte Ed25519 Iroh secret key using WebCrypto CSPRNG (`getrandom`).
#[wasm_bindgen]
pub fn generate_secret_key() -> Vec<u8> {
    SecretKey::generate().to_bytes().to_vec()
}

/// Parse a `wisp1_...` or compact `wisp2_...` pairing ticket (or full `#join=...` URL)
/// without connecting, returning JSON for the confirmation UI preview.
#[wasm_bindgen]
pub fn parse_pairing_ticket(raw: &str) -> std::result::Result<String, JsValue> {
    let trimmed = raw.trim();
    let token_str = if let Some(idx) = trimmed.find("#join=") {
        let after = &trimmed[idx + 6..];
        after.split('&').next().unwrap_or(after).trim()
    } else if let Some(idx) = trimmed.find("join=") {
        let after = &trimmed[idx + 5..];
        after.split('&').next().unwrap_or(after).trim()
    } else {
        trimmed
    };

    let ticket = PairingTicket::decode(token_str).map_err(js_err)?;
    serde_json::to_string(&ticket).map_err(js_err)
}

/// Handle returned by `WispIrohClient::subscribe` allowing JS to cancel a live event stream.
#[wasm_bindgen]
pub struct SubscriptionHandle {
    cancel_tx: Option<tokio::sync::oneshot::Sender<()>>,
}

#[wasm_bindgen]
impl SubscriptionHandle {
    pub fn close(&mut self) {
        if let Some(tx) = self.cancel_tx.take() {
            let _ = tx.send(());
        }
    }
}

/// Bidirectional handle for an interactive `/wisp/pty/1` stream in the browser.
#[wasm_bindgen]
pub struct PtyHandle {
    tx: Option<mpsc::UnboundedSender<PtyFrame>>,
}

#[wasm_bindgen]
impl PtyHandle {
    pub fn send_input(&self, data: &str) -> std::result::Result<(), JsValue> {
        let Some(ref tx) = self.tx else {
            return Err(js_err("PTY stream closed"));
        };
        tx.send(PtyFrame::Input {
            data: data.as_bytes().to_vec(),
        })
        .map_err(|_| js_err("PTY stream closed"))
    }

    pub fn resize(&self, cols: u16, rows: u16) -> std::result::Result<(), JsValue> {
        let Some(ref tx) = self.tx else {
            return Err(js_err("PTY stream closed"));
        };
        tx.send(PtyFrame::Resize { cols, rows })
            .map_err(|_| js_err("PTY stream closed"))
    }

    pub fn close(&mut self) {
        self.tx.take();
    }
}

/// Browser-side Iroh client holding a single Ed25519 identity and pooled QUIC connections.
#[wasm_bindgen]
pub struct WispIrohClient {
    endpoint: Endpoint,
    conns: Arc<Mutex<HashMap<(EndpointId, Vec<u8>), Connection>>>,
}

impl WispIrohClient {
    async fn get_or_connect_alpn(&self, addr: EndpointAddr, alpn: &[u8]) -> Result<Connection> {
        let key = (addr.id, alpn.to_vec());
        {
            let guard = self.conns.lock().await;
            if let Some(conn) = guard.get(&key) {
                if conn.close_reason().is_none() {
                    return Ok(conn.clone());
                }
            }
        }
        let conn = self
            .endpoint
            .connect(addr, alpn)
            .await
            .with_context(|| format!("connecting over Iroh ALPN {}", String::from_utf8_lossy(alpn)))?;
        let mut guard = self.conns.lock().await;
        guard.insert(key, conn.clone());
        Ok(conn)
    }

    async fn invalidate_conn(&self, id: EndpointId, alpn: &[u8]) {
        let mut guard = self.conns.lock().await;
        guard.remove(&(id, alpn.to_vec()));
    }

    async fn call_rpc_inner(
        &self,
        addr: EndpointAddr,
        req: &RpcRequest,
    ) -> Result<RpcResponse> {
        let id = addr.id;
        let conn = self.get_or_connect_alpn(addr.clone(), WISP_RPC_ALPN).await?;
        let send_once = |c: Connection| async move {
            let (mut send, mut recv) = c
                .open_bi()
                .await
                .context("opening QUIC bi-stream for RPC")?;
            write_frame(&mut send, req).await?;
            send.finish()?;
            read_frame::<RpcResponse>(&mut recv).await
        };

        match send_once(conn).await {
            Ok(resp) => Ok(resp),
            Err(first_err) => {
                // Retry once on stale/dropped QUIC connection after browser backgrounding
                self.invalidate_conn(id, WISP_RPC_ALPN).await;
                // A lost reply does not mean the mutation failed. Never replay a command, spawn or prompt.
                if req.is_mutating() {
                    return Err(first_err);
                }
                let fresh = self
                    .get_or_connect_alpn(addr, WISP_RPC_ALPN)
                    .await
                    .map_err(|_| first_err)?;
                send_once(fresh).await
            }
        }
    }
}

#[wasm_bindgen]
impl WispIrohClient {
    /// Construct and bind a browser Iroh `Endpoint` from a 32-byte Ed25519 secret key.
    pub async fn create(
        secret_key_bytes: &[u8],
        custom_relay_url: Option<String>,
    ) -> std::result::Result<WispIrohClient, JsValue> {
        if secret_key_bytes.len() != 32 {
            return Err(js_err(format!(
                "expected 32-byte Ed25519 secret key, got {}",
                secret_key_bytes.len()
            )));
        }
        let mut arr = [0u8; 32];
        arr.copy_from_slice(secret_key_bytes);
        let secret_key = SecretKey::from_bytes(&arr);

        let relay_map = build_relay_map(custom_relay_url.as_deref()).map_err(js_err)?;
        let mut builder = Endpoint::builder(presets::Minimal)
            .secret_key(secret_key)
            .relay_mode(RelayMode::Custom(relay_map));
        // A custom build uses the addresses in its pairing tickets without
        // looking up a private fleet through a public address resolver.
        if custom_relay_url
            .as_deref()
            .is_none_or(|url| url.trim().is_empty())
        {
            builder = builder.address_lookup(PkarrResolver::n0_dns());
        }
        let endpoint = builder.bind().await.map_err(js_err)?;

        Ok(Self {
            endpoint,
            conns: Arc::new(Mutex::new(HashMap::new())),
        })
    }

    /// Return this browser client's hex/z32 Iroh `EndpointId`.
    pub fn endpoint_id(&self) -> String {
        self.endpoint.id().to_string()
    }

    /// Redeem a one-time `wisp1_...` or `wisp2_...` pairing ticket against the target daemon.
    /// Returns serialized JSON `{ endpoint_id, node_name, addr_json, role }`.
    pub async fn pair_ticket(
        &self,
        raw_ticket: String,
        client_label: String,
    ) -> std::result::Result<String, JsValue> {
        let parsed_json = parse_pairing_ticket(&raw_ticket)?;
        let ticket: PairingTicket = serde_json::from_str(&parsed_json).map_err(js_err)?;
        let addr = resolve_target_addr(&ticket.endpoint_id, Some(&ticket.addr_json)).map_err(js_err)?;

        // Wait briefly for relay connectivity if freshly started
        let my_addr = self.endpoint.addr();
        let my_addr_json = serde_json::to_string(&my_addr).unwrap_or_else(|_| "{}".into());

        let resp = self
            .call_rpc_inner(
                addr,
                &RpcRequest::Pair {
                    token: ticket.token,
                    node_name: if client_label.trim().is_empty() {
                        "Browser Client".into()
                    } else {
                        client_label.trim().to_string()
                    },
                    addr_json: my_addr_json,
                    drivers: vec![],
                },
            )
            .await
            .map_err(js_err)?;

        match resp {
            RpcResponse::Paired {
                node_id,
                node_name,
                role,
                addr_json,
                drivers,
            } => {
                // Normalize relay URLs in returned addr_json so future reconnects stay clean
                let clean_addr_json = serde_json::from_str::<EndpointAddr>(&addr_json)
                    .ok()
                    .map(normalize_endpoint_addr)
                    .and_then(|a| serde_json::to_string(&a).ok())
                    .unwrap_or(addr_json);
                let out = serde_json::json!({
                    "endpoint_id": node_id,
                    "node_name": node_name,
                    "role": role,
                    "addr_json": clean_addr_json,
                    "drivers": drivers,
                });
                serde_json::to_string(&out).map_err(js_err)
            }
            RpcResponse::Error { message } => Err(js_err(message)),
            other => Err(js_err(format!("unexpected pair response: {other:?}"))),
        }
    }

    /// Execute any serialized `RpcRequest` JSON against a paired daemon and return `RpcResponse` JSON.
    pub async fn call_rpc(
        &self,
        endpoint_id: String,
        addr_json: Option<String>,
        req_json: String,
    ) -> std::result::Result<String, JsValue> {
        let addr = resolve_target_addr(&endpoint_id, addr_json.as_deref()).map_err(js_err)?;
        let req: RpcRequest = serde_json::from_str(&req_json).map_err(js_err)?;
        let resp = self.call_rpc_inner(addr, &req).await.map_err(js_err)?;
        serde_json::to_string(&resp).map_err(js_err)
    }

    /// Open a persistent `/wisp/rpc/1` `Subscribe` stream to a paired daemon.
    /// Calls `on_msg(json_str)` for each `WsServerMessage` and `on_close(err_or_null)` on end.
    pub async fn subscribe(
        &self,
        endpoint_id: String,
        addr_json: Option<String>,
        on_msg: Function,
        on_close: Function,
    ) -> std::result::Result<SubscriptionHandle, JsValue> {
        let addr = resolve_target_addr(&endpoint_id, addr_json.as_deref()).map_err(js_err)?;
        let id = addr.id;
        let conn = self
            .get_or_connect_alpn(addr, WISP_RPC_ALPN)
            .await
            .map_err(js_err)?;
        let (mut send, mut recv) = conn.open_bi().await.map_err(js_err)?;
        write_frame(&mut send, &RpcRequest::Subscribe)
            .await
            .map_err(js_err)?;
        send.finish().map_err(js_err)?;

        let ack: RpcResponse = read_frame(&mut recv).await.map_err(js_err)?;
        match ack {
            RpcResponse::Ok => {}
            RpcResponse::Error { message } => return Err(js_err(message)),
            other => return Err(js_err(format!("unexpected subscribe ack: {other:?}"))),
        }

        let (cancel_tx, mut cancel_rx) = tokio::sync::oneshot::channel::<()>();
        let conns = Arc::clone(&self.conns);
        spawn_local(async move {
            let reason: Option<String> = loop {
                tokio::select! {
                    _ = &mut cancel_rx => {
                        break None;
                    }
                    res = read_frame::<WsServerMessage>(&mut recv) => {
                        match res {
                            Ok(msg) => {
                                if let Ok(json_str) = serde_json::to_string(&msg) {
                                    let _ = on_msg.call1(&JsValue::NULL, &JsValue::from_str(&json_str));
                                }
                            }
                            Err(e) => {
                                let mut guard = conns.lock().await;
                                guard.remove(&(id, WISP_RPC_ALPN.to_vec()));
                                break Some(e.to_string());
                            }
                        }
                    }
                }
            };
            let arg = match reason {
                Some(r) => JsValue::from_str(&r),
                None => JsValue::NULL,
            };
            let _ = on_close.call1(&JsValue::NULL, &arg);
        });

        Ok(SubscriptionHandle {
            cancel_tx: Some(cancel_tx),
        })
    }

    /// Fetch a content-addressed blob over `/wisp/blob/1` and verify its BLAKE3 hash before returning bytes.
    pub async fn fetch_blob(
        &self,
        endpoint_id: String,
        addr_json: Option<String>,
        hash: String,
    ) -> std::result::Result<Uint8Array, JsValue> {
        let hash_trimmed = hash.trim();
        if hash_trimmed.len() != 64 || !hash_trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(js_err(format!("invalid BLAKE3 hash '{hash_trimmed}'")));
        }

        let addr = resolve_target_addr(&endpoint_id, addr_json.as_deref()).map_err(js_err)?;
        let conn = self
            .get_or_connect_alpn(addr, WISP_BLOB_ALPN)
            .await
            .map_err(js_err)?;
        let (mut send, mut recv) = conn.open_bi().await.map_err(js_err)?;

        write_frame(
            &mut send,
            &BlobRequest {
                hash: hash_trimmed.to_string(),
            },
        )
        .await
        .map_err(js_err)?;
        send.finish().map_err(js_err)?;

        let header: BlobResponse = read_frame(&mut recv).await.map_err(js_err)?;
        let expected_size = match header {
            BlobResponse::Ok { size } => size,
            BlobResponse::Error { message } => return Err(js_err(message)),
        };
        if expected_size > MAX_BLOB_TRANSFER_BYTES {
            return Err(js_err(format!(
                "blob exceeds max transfer size ({expected_size} bytes)"
            )));
        }

        let mut data = Vec::with_capacity(expected_size as usize);
        let mut hasher = blake3::Hasher::new();
        let mut buf = vec![0u8; BLOB_CHUNK_BYTES];
        loop {
            match recv.read(&mut buf).await.map_err(js_err)? {
                None => break,
                Some(n) => {
                    if (data.len() + n) as u64 > expected_size {
                        return Err(js_err("remote sent more bytes than declared blob size"));
                    }
                    hasher.update(&buf[..n]);
                    data.extend_from_slice(&buf[..n]);
                }
            }
        }
        if data.len() as u64 != expected_size {
            return Err(js_err(format!(
                "truncated blob stream: got {}, expected {}",
                data.len(),
                expected_size
            )));
        }
        let actual_hash = hasher.finalize().to_hex().to_string();
        if actual_hash != hash_trimmed {
            return Err(js_err(format!(
                "BLAKE3 digest mismatch: expected {hash_trimmed}, got {actual_hash}"
            )));
        }

        Ok(Uint8Array::from(data.as_slice()))
    }

    /// Open an authenticated `/wisp/pty/1` interactive shell or agent-setup stream.
    /// `req_json` is a serialized `PtyOpenRequest`. `on_frame(json_str)` receives `PtyFrame` JSON.
    pub async fn open_pty(
        &self,
        endpoint_id: String,
        addr_json: Option<String>,
        req_json: String,
        on_frame: Function,
    ) -> std::result::Result<PtyHandle, JsValue> {
        let addr = resolve_target_addr(&endpoint_id, addr_json.as_deref()).map_err(js_err)?;
        let req: PtyOpenRequest = serde_json::from_str(&req_json).map_err(js_err)?;
        let conn = self
            .get_or_connect_alpn(addr, WISP_PTY_ALPN)
            .await
            .map_err(js_err)?;
        let (mut send, mut recv) = conn.open_bi().await.map_err(js_err)?;
        write_frame(&mut send, &req).await.map_err(js_err)?;
        let ack: PtyOpenResponse = read_frame(&mut recv).await.map_err(js_err)?;
        match ack {
            PtyOpenResponse::Ok => {}
            PtyOpenResponse::Error { message } => return Err(js_err(message)),
        }

        let (tx, mut rx) = mpsc::unbounded_channel::<PtyFrame>();
        let cb = Rc::new(on_frame);

        spawn_local(async move {
            let to_quic = async {
                while let Some(frame) = rx.recv().await {
                    if write_frame(&mut send, &frame).await.is_err() {
                        break;
                    }
                }
                let _ = send.finish();
            };
            let from_quic = async {
                let mut output = wisp_proto::wire::PtyText::default();
                loop {
                    match read_frame::<PtyFrame>(&mut recv).await {
                        Ok(PtyFrame::Control { writable }) => {
                            let msg = serde_json::json!({"type":"control","writable":writable});
                            let _ = cb.call1(&JsValue::NULL, &JsValue::from_str(&msg.to_string()));
                        }
                        Ok(PtyFrame::Output { data }) => {
                            let text = output.decode(&data);
                            let json_str = serde_json::json!({
                                "type": "output",
                                "data": text,
                            })
                            .to_string();
                            let _ = cb.call1(&JsValue::NULL, &JsValue::from_str(&json_str));
                        }
                        Ok(PtyFrame::Exited { code }) => {
                            let json_str = serde_json::json!({
                                "type": "exited",
                                "code": code,
                            })
                            .to_string();
                            let _ = cb.call1(&JsValue::NULL, &JsValue::from_str(&json_str));
                            break;
                        }
                        Ok(_) => {}
                        Err(_) => {
                            let _ =
                                cb.call1(&JsValue::NULL, &JsValue::from_str(r#"{"type":"close"}"#));
                            break;
                        }
                    }
                }
            };
            tokio::select! {
                _ = to_quic => {
                    let _ = cb.call1(&JsValue::NULL, &JsValue::from_str(r#"{"type":"close"}"#));
                }
                _ = from_quic => {}
            }
        });

        Ok(PtyHandle { tx: Some(tx) })
    }

    /// Force drop cached QUIC connections (e.g., after mobile Safari wakes from backgrounding).
    pub async fn reset_connections(&self) {
        let mut guard = self.conns.lock().await;
        for (_, conn) in guard.drain() {
            conn.close(0u32.into(), b"reconnect");
        }
    }
}
