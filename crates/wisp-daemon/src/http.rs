use crate::Supervisor;
use crate::supervisor::EnvelopeOptions;
use axum::body::Body;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, Query, Request, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode, header};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::{any, delete, get, post};
use axum::{Json, Router};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;
use std::sync::Arc;
use tokio::sync::broadcast::error::RecvError;
use wisp_proto::{
    ApprovalDecision, DeliveryPriority, PeerRole, PromptMode, SessionId, SessionPolicy,
    WorkspaceSpec, WsClientMessage, WsServerMessage,
};

const INDEX_HTML: &str = include_str!("../../../web/index.html");
const STYLES_CSS: &str = include_str!("../../../web/styles.css");
const APP_JS: &str = include_str!("../../../web/app.js");

pub fn build_router(supervisor: Arc<Supervisor>) -> Router {
    Router::new()
        .route("/", get(serve_index))
        .route("/styles.css", get(serve_css))
        .route("/app.js", get(serve_js))
        .route("/api/info", get(get_info))
        .route("/api/peers", get(list_peers))
        .route("/api/pair", post(create_pair_ticket))
        .route("/api/join", post(join_pair_ticket))
        .route("/api/sessions", get(list_sessions).post(create_session))
        .route("/api/sessions/{id}/events", get(list_events))
        .route("/api/sessions/{id}/prompt", post(send_prompt))
        .route("/api/sessions/{id}/interrupt", post(interrupt_session))
        .route("/api/sessions/{id}/hibernate", post(hibernate_session))
        .route("/api/sessions/{id}/fork", post(fork_session))
        .route("/api/sessions/{id}/move", post(move_session))
        .route("/api/drain", post(drain_local_sessions))
        .route("/api/sessions/{id}/artifacts", post(publish_artifact))
        .route("/api/sessions/{id}/approvals", get(list_approvals))
        .route(
            "/api/sessions/{id}/approvals/{approval_id}",
            post(resolve_approval),
        )
        .route("/api/envelopes", post(send_envelope))
        .route("/api/blobs/{hash}", get(get_blob))
        .route("/api/tunnels", get(list_tunnels).post(open_tunnel))
        .route("/api/tunnels/{id}", delete(close_tunnel))
        .route("/preview/{node}/{port}", any(proxy_preview_root))
        .route("/preview/{node}/{port}/", any(proxy_preview_root))
        .route("/preview/{node}/{port}/{*rest}", any(proxy_preview_subpath))
        .route("/api/mcp/call", post(call_mcp_tool))
        .route("/ws", get(ws_handler))
        .with_state(supervisor)
}

async fn serve_index() -> Html<&'static str> {
    Html(INDEX_HTML)
}

async fn serve_css() -> impl IntoResponse {
    ([(header::CONTENT_TYPE, "text/css; charset=utf-8")], STYLES_CSS)
}

async fn serve_js() -> impl IntoResponse {
    (
        [(header::CONTENT_TYPE, "application/javascript; charset=utf-8")],
        APP_JS,
    )
}

#[derive(Serialize)]
struct ErrorBody {
    error: String,
}

fn api_err(status: StatusCode, err: impl std::fmt::Display) -> Response {
    (
        status,
        Json(ErrorBody {
            error: err.to_string(),
        }),
    )
        .into_response()
}

async fn get_info(State(sup): State<Arc<Supervisor>>) -> impl IntoResponse {
    Json(sup.node_info())
}

async fn list_peers(State(sup): State<Arc<Supervisor>>) -> Response {
    match sup.list_peers().await {
        Ok(peers) => Json(peers).into_response(),
        Err(e) => api_err(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

#[derive(Deserialize, Default)]
struct PairRequest {
    #[serde(default)]
    role: PeerRole,
    #[serde(default = "default_pair_ttl")]
    ttl_secs: u64,
}

fn default_pair_ttl() -> u64 {
    300
}

#[derive(Serialize)]
struct PairResponse {
    ticket: String,
    endpoint_id: String,
    node_name: String,
    expires_at_ms: i64,
}

async fn create_pair_ticket(
    State(sup): State<Arc<Supervisor>>,
    req: Option<Json<PairRequest>>,
) -> Response {
    let req = req.map(|j| j.0).unwrap_or_default();
    match sup.create_pairing_ticket(req.role, req.ttl_secs).await {
        Ok((encoded, ticket)) => Json(PairResponse {
            ticket: encoded,
            endpoint_id: ticket.endpoint_id,
            node_name: ticket.node_name,
            expires_at_ms: ticket.expires_at_ms,
        })
        .into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

#[derive(Deserialize)]
struct JoinRequest {
    ticket: String,
}

async fn join_pair_ticket(
    State(sup): State<Arc<Supervisor>>,
    Json(req): Json<JoinRequest>,
) -> Response {
    match sup.join_pairing_ticket(&req.ticket).await {
        Ok(peer) => Json(peer).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

async fn list_sessions(State(sup): State<Arc<Supervisor>>) -> Response {
    match sup.list_sessions() {
        Ok(list) => Json(list).into_response(),
        Err(e) => api_err(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

#[derive(Deserialize)]
struct SpawnSessionRequest {
    #[serde(default)]
    node_id: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    thread_id: Option<String>,
    driver: String,
    workspace: WorkspaceSpec,
    #[serde(default)]
    initial_prompt: Option<String>,
    #[serde(default)]
    policy: SessionPolicy,
}

async fn create_session(
    State(sup): State<Arc<Supervisor>>,
    Json(req): Json<SpawnSessionRequest>,
) -> Response {
    match sup
        .spawn_session_on(
            req.node_id,
            req.title,
            req.thread_id,
            req.driver,
            req.workspace,
            req.initial_prompt,
            req.policy,
        )
        .await
    {
        Ok(summary) => (StatusCode::CREATED, Json(summary)).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

#[derive(Deserialize)]
struct EventsQuery {
    #[serde(default)]
    after_seq: u64,
}

async fn list_events(
    State(sup): State<Arc<Supervisor>>,
    Path(id): Path<SessionId>,
    Query(q): Query<EventsQuery>,
) -> Response {
    match sup.list_events_routed(&id, q.after_seq).await {
        Ok(events) => Json(events).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

#[derive(Deserialize)]
struct PromptRequest {
    text: String,
    #[serde(default)]
    mode: PromptMode,
    #[serde(default)]
    source: Option<String>,
}

async fn send_prompt(
    State(sup): State<Arc<Supervisor>>,
    Path(id): Path<SessionId>,
    Json(req): Json<PromptRequest>,
) -> Response {
    let source = req.source.unwrap_or_else(|| "operator".into());
    match sup.send_prompt_routed(&id, req.text, req.mode, source).await {
        Ok(ev) => Json(ev).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

async fn interrupt_session(
    State(sup): State<Arc<Supervisor>>,
    Path(id): Path<SessionId>,
) -> Response {
    match sup.interrupt_routed(&id).await {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

async fn hibernate_session(
    State(sup): State<Arc<Supervisor>>,
    Path(id): Path<SessionId>,
) -> Response {
    match sup.hibernate_routed(&id).await {
        Ok(summary) => Json(summary).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

#[derive(Deserialize)]
struct ForkRequest {
    #[serde(default)]
    at_seq: Option<u64>,
    #[serde(default)]
    override_driver: Option<String>,
    #[serde(default)]
    title: Option<String>,
}

async fn fork_session(
    State(sup): State<Arc<Supervisor>>,
    Path(id): Path<SessionId>,
    Json(req): Json<ForkRequest>,
) -> Response {
    match sup
        .fork_session_routed(&id, req.at_seq, req.override_driver, req.title)
        .await
    {
        Ok(summary) => (StatusCode::CREATED, Json(summary)).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

#[derive(Deserialize)]
struct MoveRequest {
    target_node: String,
    #[serde(default)]
    workspace_hint: Option<String>,
}

async fn move_session(
    State(sup): State<Arc<Supervisor>>,
    Path(id): Path<SessionId>,
    Json(req): Json<MoveRequest>,
) -> Response {
    match sup
        .move_session_routed(&id, &req.target_node, req.workspace_hint)
        .await
    {
        Ok(ack) => Json(ack).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

#[derive(Deserialize)]
struct DrainRequest {
    target_node: String,
    #[serde(default)]
    workspace_hint: Option<String>,
}

async fn drain_local_sessions(
    State(sup): State<Arc<Supervisor>>,
    Json(req): Json<DrainRequest>,
) -> Response {
    match sup
        .drain_local_sessions(&req.target_node, req.workspace_hint)
        .await
    {
        Ok(report) => Json(report).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

#[derive(Deserialize)]
struct PublishArtifactRequest {
    path: String,
}

async fn publish_artifact(
    State(sup): State<Arc<Supervisor>>,
    Path(id): Path<SessionId>,
    Json(req): Json<PublishArtifactRequest>,
) -> Response {
    match sup.publish_artifact(&id, &req.path).await {
        Ok(att) => (StatusCode::CREATED, Json(att)).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

async fn list_approvals(
    State(sup): State<Arc<Supervisor>>,
    Path(id): Path<SessionId>,
) -> Response {
    match sup.list_approvals_routed(&id).await {
        Ok(list) => Json(list).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

#[derive(Deserialize)]
struct ResolveApprovalRequest {
    decision: ApprovalDecision,
    #[serde(default)]
    resolved_by: Option<String>,
}

async fn resolve_approval(
    State(sup): State<Arc<Supervisor>>,
    Path((id, approval_id)): Path<(SessionId, String)>,
    Json(req): Json<ResolveApprovalRequest>,
) -> Response {
    let by = req.resolved_by.unwrap_or_else(|| "operator".into());
    match sup
        .resolve_approval_routed(&id, &approval_id, req.decision, by)
        .await
    {
        Ok(ev) => Json(ev).into_response(),
        Err(e) => api_err(StatusCode::CONFLICT, e),
    }
}

#[derive(Deserialize)]
struct SendEnvelopeRequest {
    from_session_id: SessionId,
    to_session_id: SessionId,
    body: String,
    #[serde(default)]
    correlation_id: Option<String>,
    #[serde(default)]
    attach_workspace: bool,
    #[serde(default)]
    priority: DeliveryPriority,
}

async fn send_envelope(
    State(sup): State<Arc<Supervisor>>,
    Json(req): Json<SendEnvelopeRequest>,
) -> Response {
    match sup
        .send_inter_agent_message_opts(
            &req.from_session_id,
            &req.to_session_id,
            req.body,
            EnvelopeOptions {
                correlation_id: req.correlation_id,
                attach_workspace: req.attach_workspace,
                priority: req.priority,
            },
        )
        .await
    {
        Ok(env) => (StatusCode::ACCEPTED, Json(env)).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

#[derive(Deserialize)]
struct BlobQuery {
    #[serde(default)]
    node: Option<String>,
}

async fn get_blob(
    State(sup): State<Arc<Supervisor>>,
    Path(hash): Path<String>,
    Query(q): Query<BlobQuery>,
) -> Response {
    match sup.read_blob_bytes(&hash, q.node.as_deref()).await {
        Ok(bytes) => (
            [(header::CONTENT_TYPE, "application/octet-stream")],
            bytes,
        )
            .into_response(),
        Err(e) => api_err(StatusCode::NOT_FOUND, e),
    }
}

async fn list_tunnels(State(sup): State<Arc<Supervisor>>) -> impl IntoResponse {
    Json(sup.list_tunnels().await)
}

#[derive(Deserialize)]
struct OpenTunnelRequest {
    #[serde(default)]
    node: Option<String>,
    remote_port: u16,
    #[serde(default)]
    local_port: Option<u16>,
    #[serde(default)]
    label: Option<String>,
}

async fn open_tunnel(
    State(sup): State<Arc<Supervisor>>,
    Json(req): Json<OpenTunnelRequest>,
) -> Response {
    match sup
        .open_port_tunnel(req.node.as_deref(), req.remote_port, req.local_port, req.label)
        .await
    {
        Ok(info) => (StatusCode::CREATED, Json(info)).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

async fn close_tunnel(
    State(sup): State<Arc<Supervisor>>,
    Path(id): Path<String>,
) -> Response {
    match sup.close_tunnel(&id).await {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => api_err(StatusCode::NOT_FOUND, format!("tunnel '{id}' not found")),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

async fn proxy_preview_root(
    State(sup): State<Arc<Supervisor>>,
    Path((node, port)): Path<(String, u16)>,
    req: Request,
) -> Response {
    proxy_preview_impl(sup, node, port, String::new(), req).await
}

async fn proxy_preview_subpath(
    State(sup): State<Arc<Supervisor>>,
    Path((node, port, rest)): Path<(String, u16, String)>,
    req: Request,
) -> Response {
    proxy_preview_impl(sup, node, port, rest, req).await
}

async fn proxy_preview_impl(
    sup: Arc<Supervisor>,
    node: String,
    port: u16,
    rest: String,
    req: Request,
) -> Response {
    let tunnel = match sup
        .open_port_tunnel(Some(&node), port, None, Some("web-preview".into()))
        .await
    {
        Ok(t) => t,
        Err(e) => return api_err(StatusCode::BAD_GATEWAY, e),
    };

    let query = req
        .uri()
        .query()
        .map(|q| format!("?{q}"))
        .unwrap_or_default();
    let trimmed_rest = rest.trim_start_matches('/');
    let upstream_url = format!(
        "http://127.0.0.1:{}/{trimmed_rest}{query}",
        tunnel.local_port
    );

    let method = req.method().clone();
    let req_headers = req.headers().clone();
    let body_bytes = match axum::body::to_bytes(req.into_body(), 16 * 1024 * 1024).await {
        Ok(b) => b,
        Err(e) => return api_err(StatusCode::BAD_REQUEST, e),
    };

    let client = match reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(15))
        .build()
    {
        Ok(c) => c,
        Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, e),
    };

    let req_method = match reqwest::Method::from_bytes(method.as_str().as_bytes()) {
        Ok(m) => m,
        Err(e) => return api_err(StatusCode::BAD_REQUEST, e),
    };

    let mut builder = client.request(req_method, &upstream_url);
    for (k, v) in &req_headers {
        let lower = k.as_str().to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "host" | "connection" | "content-length" | "transfer-encoding" | "accept-encoding"
        ) {
            continue;
        }
        if let Ok(val) = v.to_str() {
            builder = builder.header(k.as_str(), val);
        }
    }
    if !body_bytes.is_empty() {
        builder = builder.body(body_bytes.to_vec());
    }

    let upstream_resp = match builder.send().await {
        Ok(r) => r,
        Err(e) => {
            return (
                StatusCode::BAD_GATEWAY,
                Html(format!(
                    "<!doctype html><html><body style='font-family:monospace;padding:24px;color:#444'><h3>Preview unavailable (@{} : {port})</h3><p>Could not connect over Iroh tunnel: {}</p><p>Ensure a web server is listening on port <code>{port}</code> on node <code>@{}</code>.</p></body></html>",
                    tunnel.node_name, e, tunnel.node_name
                )),
            )
                .into_response();
        }
    };

    let status = StatusCode::from_u16(upstream_resp.status().as_u16())
        .unwrap_or(StatusCode::BAD_GATEWAY);
    let resp_headers = upstream_resp.headers().clone();
    let content_type = resp_headers
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();

    let mut payload = match upstream_resp.bytes().await {
        Ok(b) => b.to_vec(),
        Err(e) => return api_err(StatusCode::BAD_GATEWAY, e),
    };

    // Inject <base href="/preview/{node}/{port}/"> into HTML so relative assets work in iframe previews.
    let prefix = format!("/preview/{}/{port}/", tunnel.node_id);
    if content_type.to_ascii_lowercase().contains("text/html") {
        if let Ok(html) = String::from_utf8(payload.clone()) {
            let lower = html.to_ascii_lowercase();
            if !lower.contains("<base ") {
                let base_tag = format!("<base href=\"{prefix}\">");
                let rewritten = if let Some(idx) = lower.find("<head>") {
                    format!("{}{base_tag}{}", &html[..idx + 6], &html[idx + 6..])
                } else {
                    format!("{base_tag}{html}")
                };
                payload = rewritten.into_bytes();
            }
        }
    }

    let mut response = Response::builder().status(status);
    for (k, v) in &resp_headers {
        let lower = k.as_str().to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "content-length"
                | "transfer-encoding"
                | "connection"
                | "x-frame-options"
                | "content-security-policy"
        ) {
            continue;
        }
        if lower == "location" {
            if let Ok(loc) = v.to_str() {
                if loc.starts_with('/') && !loc.starts_with("//") {
                    let rewritten_loc = format!("{}{}", prefix.trim_end_matches('/'), loc);
                    if let Ok(hv) = HeaderValue::from_str(&rewritten_loc) {
                        response = response.header(header::LOCATION, hv);
                        continue;
                    }
                }
            }
        }
        if let (Ok(hn), Ok(hv)) = (
            HeaderName::from_bytes(k.as_str().as_bytes()),
            HeaderValue::from_bytes(v.as_bytes()),
        ) {
            response = response.header(hn, hv);
        }
    }

    response
        .body(Body::from(payload))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

#[derive(Deserialize)]
struct McpCallRequest {
    tool: String,
    #[serde(default)]
    arguments: Value,
}

async fn call_mcp_tool(
    State(sup): State<Arc<Supervisor>>,
    headers: HeaderMap,
    Json(req): Json<McpCallRequest>,
) -> Response {
    let Some(session_id) = headers
        .get(wisp_mcp::HEADER_SESSION)
        .and_then(|v| v.to_str().ok())
    else {
        return api_err(StatusCode::UNAUTHORIZED, "missing X-Wisp-Session header");
    };
    let Some(token) = headers
        .get(wisp_mcp::HEADER_TOKEN)
        .and_then(|v| v.to_str().ok())
    else {
        return api_err(StatusCode::UNAUTHORIZED, "missing X-Wisp-Mcp-Token header");
    };

    match sup
        .execute_mcp_tool(session_id, token, &req.tool, req.arguments)
        .await
    {
        Ok(payload) => Json(payload).into_response(),
        Err(e) => {
            let status = if e.to_string().contains("unauthorized") {
                StatusCode::UNAUTHORIZED
            } else if e.to_string().contains("policy forbids") {
                StatusCode::FORBIDDEN
            } else {
                StatusCode::BAD_REQUEST
            };
            api_err(status, e)
        }
    }
}

async fn ws_handler(
    ws: WebSocketUpgrade,
    State(sup): State<Arc<Supervisor>>,
) -> impl IntoResponse {
    ws.on_upgrade(move |socket| handle_ws(socket, sup))
}

async fn handle_ws(socket: WebSocket, sup: Arc<Supervisor>) {
    let (mut sender, mut receiver) = socket.split();
    let mut rx = sup.subscribe_bus();

    let mut subscribe_all = false;
    let mut subscribed_sessions: HashSet<SessionId> = HashSet::new();

    loop {
        tokio::select! {
            incoming = receiver.next() => {
                let Some(Ok(msg)) = incoming else { break; };
                if let Message::Text(text) = msg {
                    let Ok(cmd) = serde_json::from_str::<WsClientMessage>(&text) else {
                        continue;
                    };
                    match cmd {
                        WsClientMessage::Ping => {
                            let _ = send_ws(&mut sender, &WsServerMessage::Pong).await;
                        }
                        WsClientMessage::SubscribeAll => {
                            subscribe_all = true;
                        }
                        WsClientMessage::SubscribeSession { session_id, after_seq } => {
                            subscribed_sessions.insert(session_id.clone());
                            if let Ok(events) = sup.list_events_routed(&session_id, after_seq).await {
                                let mut last_seq = after_seq;
                                for ev in events {
                                    last_seq = ev.seq;
                                    if send_ws(&mut sender, &WsServerMessage::Event { event: ev }).await.is_err() {
                                        return;
                                    }
                                }
                                let _ = send_ws(
                                    &mut sender,
                                    &WsServerMessage::ReplayComplete { session_id, last_seq }
                                ).await;
                            }
                        }
                    }
                } else if matches!(msg, Message::Close(_)) {
                    break;
                }
            }
            bus_msg = rx.recv() => {
                match bus_msg {
                    Ok(frame) => {
                        let should_send = match &frame {
                            WsServerMessage::SessionUpdated { .. }
                            | WsServerMessage::PeerUpdated { .. } => true,
                            WsServerMessage::Event { event } => {
                                subscribe_all || subscribed_sessions.contains(&event.session_id)
                            }
                            _ => true,
                        };
                        if should_send && send_ws(&mut sender, &frame).await.is_err() {
                            break;
                        }
                    }
                    Err(RecvError::Lagged(_)) => continue,
                    Err(RecvError::Closed) => break,
                }
            }
        }
    }
}

async fn send_ws(
    sender: &mut futures_util::stream::SplitSink<WebSocket, Message>,
    msg: &WsServerMessage,
) -> Result<(), axum::Error> {
    let payload = serde_json::to_string(msg).unwrap_or_default();
    sender.send(Message::Text(payload.into())).await
}
