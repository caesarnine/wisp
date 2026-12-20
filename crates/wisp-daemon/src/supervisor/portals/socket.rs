//! WebSocket traffic uses the existing authenticated Work RPC on both
//! transports. The browser long-polls one frame at a time, so an abandoned
//! view can't accumulate unbounded pending events on the daemon.
use super::*;
use base64::engine::general_purpose::STANDARD;
use futures_util::{
    SinkExt, StreamExt,
    stream::{SplitSink, SplitStream},
};
use tokio::time::timeout;
use tokio_tungstenite::{
    WebSocketStream, client_async_with_config,
    tungstenite::{Message, client::IntoClientRequest, http::header, protocol::WebSocketConfig},
};
use wisp_proto::portal::AppSocket;

const MAX_BYTES: usize = 1024 * 1024;
const MAX_SOCKETS: usize = 8;
const WAIT: Duration = Duration::from_secs(4);
type Socket = WebSocketStream<TcpStream>;

pub(super) struct AppConnection {
    pub actor: String,
    pub view_id: String,
    last_used: Instant,
    write: Arc<Mutex<SplitSink<Socket, Message>>>,
    read: Arc<Mutex<SplitStream<Socket>>>,
    stop: watch::Sender<()>,
}

impl AppConnection {
    pub fn active(&self) -> bool {
        self.last_used.elapsed() < Duration::from_secs(45)
    }
}

impl Supervisor {
    pub(super) async fn app_socket(
        &self,
        actor: &str,
        id: &str,
        version: u64,
        view: &str,
        op: AppSocket,
    ) -> Result<Value> {
        use AppSocket::*;
        if !valid_id(view) {
            bail!("invalid view")
        }
        let closed = || json!({"event":"close"});
        let socket_id = match &op {
            Open { path, protocols } => {
                if protocols.len() > 8 || protocols.iter().any(|v| !valid_id(v)) {
                    bail!("invalid WebSocket protocols")
                }
                let (mut url, port, mut stop) = {
                    let live = self.portals.live();
                    // HMR clients can retry between portal closure and the
                    // browser's next overview. A stale view gets a normal
                    // close event and must never dial the replacement app.
                    let Some(preview) = live
                        .get(id)
                        .filter(|p| p.version == version && p.visible(actor, None))
                        .and_then(|p| p.preview.as_ref())
                    else {
                        return Ok(closed());
                    };
                    if preview.sockets.len() >= MAX_SOCKETS {
                        bail!("too many sockets for this preview")
                    }
                    (
                        preview::app_url(&preview.origin, path)?,
                        preview.port,
                        preview.stop.subscribe(),
                    )
                };
                let origin = url.origin().ascii_serialization();
                url.set_scheme("ws")
                    .map_err(|_| anyhow!("invalid socket path"))?;
                let mut request = url.as_str().into_client_request()?;
                request
                    .headers_mut()
                    .insert(header::ORIGIN, origin.parse()?);
                if !protocols.is_empty() {
                    request.headers_mut().insert(
                        header::SEC_WEBSOCKET_PROTOCOL,
                        protocols.join(", ").parse()?,
                    );
                }
                let config = WebSocketConfig::default()
                    .max_message_size(Some(MAX_BYTES))
                    .max_frame_size(Some(MAX_BYTES));
                // Use a pinned TCP stream. Never follow a WebSocket redirect.
                let connect = async {
                    let _slot = self.portals.slots.acquire().await?;
                    self.check_app_port(port).await?;
                    let stream = TcpStream::connect((
                        url.host_str()
                            .context("missing app host")?
                            .trim_matches(['[', ']']),
                        port,
                    ))
                    .await?;
                    let result = client_async_with_config(request, stream, Some(config)).await?;
                    Ok::<_, anyhow::Error>(result)
                };
                let (socket, response) = tokio::select! {
                    _ = stop.changed() => return Ok(closed()),
                    result = timeout(Duration::from_secs(8), connect) =>
                        result.context("WebSocket timed out")?.map_err(|_| anyhow!("app declined the WebSocket"))?,
                };
                let protocol = response
                    .headers()
                    .get(header::SEC_WEBSOCKET_PROTOCOL)
                    .and_then(|h| h.to_str().ok())
                    .unwrap_or("");
                let (write, read) = socket.split();
                let mut live = self.portals.live();
                self.check_portal_access(actor, false, None)?;
                let Some(preview) = live
                    .get_mut(id)
                    .filter(|p| p.version == version && p.visible(actor, None))
                    .and_then(|p| p.preview.as_mut())
                else {
                    return Ok(closed());
                };
                let sockets = &mut preview.sockets;
                if sockets.len() >= MAX_SOCKETS {
                    bail!("too many sockets for this preview")
                }
                let key = ulid::Ulid::new().to_string();
                sockets.insert(
                    key.clone(),
                    AppConnection {
                        actor: actor.into(),
                        view_id: view.into(),
                        last_used: Instant::now(),
                        write: Arc::new(Mutex::new(write)),
                        read: Arc::new(Mutex::new(read)),
                        stop: watch::channel(()).0,
                    },
                );
                return Ok(json!({"event":"open","id":key,"protocol":protocol}));
            }
            Read { id } | Send { id, .. } | Close { id } => id.as_str(),
        };
        let (read, write, mut stop) = {
            let mut live = self.portals.live();
            let Some(preview) = live
                .get_mut(id)
                .filter(|p| p.version == version && p.visible(actor, None))
                .and_then(|p| p.preview.as_mut())
            else {
                return Ok(closed());
            };
            let Some(s) = preview
                .sockets
                .get_mut(socket_id)
                .filter(|s| s.actor == actor && s.view_id == view)
            else {
                return Ok(closed());
            };
            s.last_used = Instant::now();
            if matches!(op, Close { .. }) {
                preview.sockets.remove(socket_id);
                return Ok(closed());
            }
            (s.read.clone(), s.write.clone(), s.stop.subscribe())
        };
        if let Send { data, binary, .. } = &op {
            if data.len() > MAX_BYTES.div_ceil(3) * 4 {
                bail!("message too large")
            }
            let frame = if *binary {
                Message::binary(STANDARD.decode(data)?)
            } else {
                Message::text(data.clone())
            };
            if frame.len() > MAX_BYTES {
                bail!("message too large")
            }
            let send = async { write.lock().await.send(frame).await };
            return tokio::select! {
                _ = stop.changed() => Ok(closed()),
                result = timeout(WAIT, send) => {
                    result.context("send timed out")?.map_err(|_| anyhow!("socket closed"))?;
                    Ok(json!({"event":"sent"}))
                }
            };
        }
        let mut read = read.try_lock().context("already reading this socket")?;
        let next = async {
            loop {
                match read.next().await {
                    Some(Ok(Message::Text(text))) => {
                        return json!({"event":"message","data":text.as_str()});
                    }
                    Some(Ok(Message::Binary(bytes))) => {
                        return json!({"event":"message","data":STANDARD.encode(bytes),"binary":true});
                    }
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => return closed(),
                    _ => continue,
                }
            }
        };
        let result = tokio::select! {
            _ = stop.changed() => return Ok(closed()),
            result = timeout(WAIT, next) => result.unwrap_or_else(|_| json!({"event":"pending"})),
        };
        if result["event"] == "close" {
            if let Some(preview) = self
                .portals
                .live()
                .get_mut(id)
                .and_then(|p| p.preview.as_mut())
            {
                preview.sockets.remove(socket_id);
            }
        }
        Ok(result)
    }
}
