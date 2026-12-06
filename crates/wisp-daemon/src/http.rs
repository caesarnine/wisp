use crate::Supervisor;
use crate::supervisor::EnvelopeOptions;
use axum::body::Body;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, Path, Query, Request, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{Html, IntoResponse, Redirect, Response};
use axum::routing::{any, delete, get, post};
use axum::{Json, Router};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use tokio::sync::broadcast::error::RecvError;
use tokio_tungstenite::tungstenite::Message as TungMsg;
use wisp_net::PtyFrame;
use wisp_proto::{
    ApprovalDecision, DeliveryPriority, PeerRole, PromptMode, SessionId, SessionPolicy,
    WorkspaceSpec, WsClientMessage, WsServerMessage,
};

const INDEX_HTML: &str = include_str!("../../../web/index.html");
const STYLES_CSS: &str = include_str!("../../../web/styles.css");
const APP_JS: &str = include_str!("../../../web/app.js");
const MANIFEST_JSON: &str = include_str!("../../../web/manifest.webmanifest");
const SW_JS: &str = include_str!("../../../web/sw.js");
const ICON_SVG: &str = r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#111318"/><circle cx="22" cy="32" r="7" fill="#eceef2"/><circle cx="42" cy="22" r="5" fill="#60a5fa"/><circle cx="42" cy="42" r="5" fill="#34d399"/><path d="M28 29l9-5M28 35l9 5" stroke="#6c7385" stroke-width="2.5" stroke-linecap="round"/></svg>"##;

pub fn build_router(supervisor: Arc<Supervisor>) -> Router {
    Router::new()
        .route("/", get(serve_index))
        .route("/styles.css", get(serve_css))
        .route("/app.js", get(serve_js))
        .route("/manifest.webmanifest", get(serve_manifest))
        .route("/sw.js", get(serve_sw))
        .route("/icon.svg", get(serve_icon))
        .route("/pair-client", get(pair_client_redirect))
        .route("/api/auth/status", get(auth_status))
        .route("/api/auth/login", post(auth_login))
        .route("/api/auth/logout", post(auth_logout))
        .route("/api/auth/mobile-link", post(create_mobile_pair_link))
        .route("/api/auth/enable-remote", post(enable_remote_access))
        .route("/api/auth/disable-remote", post(disable_remote_access))
        .route("/api/auth/clients/{client_id}/revoke", post(revoke_paired_client))
        .route("/api/info", get(get_info))
        .route("/api/drivers/refresh", post(refresh_drivers))
        .route("/api/peers", get(list_peers))
        .route("/api/pair", post(create_pair_ticket))
        .route("/api/join", post(join_pair_ticket))
        .route("/api/lan/peers", get(list_lan_peers))
        .route("/api/lan/pair", post(propose_lan_pair))
        .route("/api/lan/pair/{id}/approve", post(approve_lan_pair))
        .route("/api/lan/pair/{id}/decline", post(decline_lan_pair))
        .route("/api/sessions", get(list_sessions).post(create_session))
        .route("/api/sessions/{id}/events", get(list_events))
        .route("/api/sessions/{id}/prompt", post(send_prompt))
        .route("/api/sessions/{id}/interrupt", post(interrupt_session))
        .route("/api/sessions/{id}/hibernate", post(hibernate_session))
        .route("/api/sessions/{id}/fork", post(fork_session))
        .route("/api/sessions/{id}/move", post(move_session))
        .route("/api/sessions/{id}/diff", get(session_workspace_diff))
        .route("/api/sessions/{id}/commit", post(session_workspace_commit))
        .route("/api/sessions/{id}/revert", post(session_workspace_revert))
        .route("/api/sessions/{id}/pull-back", post(session_workspace_pull))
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
        .route("/ws/terminal/{id}", get(ws_terminal_handler))
        .route("/ws/setup-shell", get(ws_setup_shell_handler))
        .layer(middleware::from_fn_with_state(
            supervisor.clone(),
            remote_auth_middleware,
        ))
        .with_state(supervisor)
}

fn request_peer_ip(req: &Request) -> IpAddr {
    req.extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|ci| ci.0.ip())
        .unwrap_or(IpAddr::V4(Ipv4Addr::LOCALHOST))
}

async fn remote_auth_middleware(
    State(sup): State<Arc<Supervisor>>,
    req: Request,
    next: Next,
) -> Response {
    let path = req.uri().path();
    // Static UI shell, PWA files, auth endpoints, and per-session MCP bridge handle their own auth
    let exempt = matches!(
        path,
        "/" | "/styles.css"
            | "/app.js"
            | "/manifest.webmanifest"
            | "/sw.js"
            | "/icon.svg"
            | "/pair-client"
            | "/api/auth/status"
            | "/api/auth/login"
            | "/api/auth/logout"
            | "/api/mcp/call"
    );
    if exempt {
        return next.run(req).await;
    }

    if let Some(auth) = sup.remote_auth().await {
        let peer_ip = request_peer_ip(&req);
        if !auth.is_authorized(peer_ip, req.headers()) {
            return api_err(
                StatusCode::UNAUTHORIZED,
                "remote authentication required — sign in or scan a mobile pairing QR",
            );
        }
    }

    next.run(req).await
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

async fn serve_manifest() -> impl IntoResponse {
    (
        [(
            header::CONTENT_TYPE,
            "application/manifest+json; charset=utf-8",
        )],
        MANIFEST_JSON,
    )
}

async fn serve_sw() -> impl IntoResponse {
    (
        [
            (header::CONTENT_TYPE, "application/javascript; charset=utf-8"),
            (header::CACHE_CONTROL, "no-cache"),
        ],
        SW_JS,
    )
}

async fn serve_icon() -> impl IntoResponse {
    ([(header::CONTENT_TYPE, "image/svg+xml")], ICON_SVG)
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
    join_command: String,
    bootstrap_command: String,
    qr_svg: String,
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
        Ok((encoded, ticket)) => {
            let join_command = format!("wisp join {encoded}");
            let bootstrap_command = format!(
                "curl -fsSL https://raw.githubusercontent.com/caesarnine/wisp/main/install.sh | sh -s -- --join {encoded}"
            );
            let qr_svg = crate::auth::render_qr_svg(&encoded);
            Json(PairResponse {
                ticket: encoded,
                join_command,
                bootstrap_command,
                qr_svg,
                endpoint_id: ticket.endpoint_id,
                node_name: ticket.node_name,
                expires_at_ms: ticket.expires_at_ms,
            })
            .into_response()
        }
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

async fn refresh_drivers(State(sup): State<Arc<Supervisor>>) -> impl IntoResponse {
    Json(sup.refresh_drivers().await)
}

#[derive(Serialize)]
struct LanPeersResponse {
    peers: Vec<wisp_proto::DiscoveredLanPeer>,
    pending_requests: Vec<wisp_proto::PendingLanPairRequest>,
}

async fn list_lan_peers(State(sup): State<Arc<Supervisor>>) -> impl IntoResponse {
    let peers = sup.list_lan_peers().await;
    let pending_requests = sup.list_pending_lan_pairs().await;
    Json(LanPeersResponse {
        peers,
        pending_requests,
    })
}

#[derive(Deserialize)]
struct LanPairProposeRequest {
    endpoint_id: String,
}

async fn propose_lan_pair(
    State(sup): State<Arc<Supervisor>>,
    Json(req): Json<LanPairProposeRequest>,
) -> Response {
    match sup.propose_lan_pair(&req.endpoint_id).await {
        Ok(pending) => (StatusCode::ACCEPTED, Json(pending)).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

async fn approve_lan_pair(
    State(sup): State<Arc<Supervisor>>,
    Path(id): Path<String>,
) -> Response {
    match sup.approve_lan_pair(&id).await {
        Ok(peer) => Json(peer).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

async fn decline_lan_pair(
    State(sup): State<Arc<Supervisor>>,
    Path(id): Path<String>,
) -> Response {
    let _ = sup.decline_lan_pair(&id).await;
    StatusCode::NO_CONTENT.into_response()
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

fn infer_request_origin(headers: &HeaderMap, fallback_bind: &str) -> String {
    let proto = headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("http");
    if let Some(host) = headers
        .get("x-forwarded-host")
        .or_else(|| headers.get(header::HOST))
        .and_then(|v| v.to_str().ok())
    {
        return format!("{proto}://{host}");
    }
    format!("http://{fallback_bind}")
}

async fn auth_status(State(sup): State<Arc<Supervisor>>, req: Request) -> Response {
    let authed = if let Some(auth) = sup.remote_auth().await {
        let ip = request_peer_ip(&req);
        auth.is_authorized(ip, req.headers())
    } else {
        true
    };
    Json(sup.remote_auth_status(authed).await).into_response()
}

async fn enable_remote_access(State(sup): State<Arc<Supervisor>>) -> Response {
    match sup.enable_remote_http_listeners().await {
        Ok(status) => Json(status).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

async fn disable_remote_access(State(sup): State<Arc<Supervisor>>) -> Response {
    match sup.disable_remote_http_listeners().await {
        Ok(status) => Json(status).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

async fn revoke_paired_client(
    State(sup): State<Arc<Supervisor>>,
    Path(client_id): Path<String>,
) -> Response {
    let Some(auth) = sup.remote_auth().await else {
        return api_err(StatusCode::BAD_REQUEST, "remote auth not initialized");
    };
    if auth.revoke_paired_client(&client_id) {
        Json(sup.remote_auth_status(true).await).into_response()
    } else {
        api_err(StatusCode::NOT_FOUND, format!("paired client '{client_id}' not found"))
    }
}

#[derive(Deserialize)]
struct LoginRequest {
    token: String,
}

async fn auth_login(
    State(sup): State<Arc<Supervisor>>,
    headers: HeaderMap,
    Json(req): Json<LoginRequest>,
) -> Response {
    let Some(auth) = sup.remote_auth().await else {
        return StatusCode::OK.into_response();
    };
    if !auth.verify_bearer(&req.token) {
        return api_err(StatusCode::UNAUTHORIZED, "invalid access token");
    }
    let is_https = headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        .map(|p| p.eq_ignore_ascii_case("https"))
        .unwrap_or(false);
    let ua = headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let client = auth.register_paired_client(ua, IpAddr::V4(Ipv4Addr::UNSPECIFIED));
    let cookie = auth.issue_client_cookie_header(Some(&client.client_id), is_https);
    sup.emit_client_paired(client);
    let mut resp = Json(sup.remote_auth_status(true).await).into_response();
    if let Ok(hv) = HeaderValue::from_str(&cookie) {
        resp.headers_mut().append(header::SET_COOKIE, hv);
    }
    resp
}

async fn auth_logout(State(sup): State<Arc<Supervisor>>) -> Response {
    let mut resp = StatusCode::NO_CONTENT.into_response();
    if let Some(auth) = sup.remote_auth().await {
        if let Ok(hv) = HeaderValue::from_str(&auth.clear_cookie_header()) {
            resp.headers_mut().append(header::SET_COOKIE, hv);
        }
    }
    resp
}

#[derive(Deserialize, Default)]
struct MobileLinkRequest {
    #[serde(default)]
    origin: Option<String>,
}

async fn create_mobile_pair_link(
    State(sup): State<Arc<Supervisor>>,
    headers: HeaderMap,
    body: Option<Json<MobileLinkRequest>>,
) -> Response {
    let Some(auth) = sup.remote_auth().await else {
        return api_err(StatusCode::BAD_REQUEST, "remote auth not initialized");
    };
    let custom_origin = body
        .and_then(|Json(r)| r.origin)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let chosen_origin = if let Some(custom) = custom_origin {
        custom
    } else if let Some(ref pub_url) = auth.public_url {
        pub_url.clone()
    } else if auth.is_non_loopback_bind() || auth.is_lan_listener_active() {
        let detected = sup.detect_reachable_origins().await;
        if let Some(best) = detected
            .iter()
            .find(|o| o.recommended)
            .or_else(|| detected.first())
        {
            best.url.clone()
        } else {
            infer_request_origin(&headers, &auth.bind_addr.to_string())
        }
    } else {
        // Loopback-only listener: only use an HTTPS reverse proxy (e.g. `tailscale serve`) if present,
        // otherwise honor the request's actual reachable origin.
        let detected = sup.detect_reachable_origins().await;
        if let Some(https_proxy) = detected
            .iter()
            .find(|o| o.kind == "tailscale" && o.url.starts_with("https://"))
        {
            https_proxy.url.clone()
        } else {
            infer_request_origin(&headers, &auth.bind_addr.to_string())
        }
    };
    Json(auth.mint_mobile_pair_link(&chosen_origin)).into_response()
}

async fn pair_client_redirect(
    State(sup): State<Arc<Supervisor>>,
    req: Request,
) -> Response {
    let query_str = req.uri().query().unwrap_or("");
    let code = query_str
        .split('&')
        .find_map(|kv| kv.strip_prefix("code="))
        .unwrap_or("")
        .to_string();
    let Some(auth) = sup.remote_auth().await else {
        return Redirect::temporary("/").into_response();
    };
    if code.is_empty() || !auth.consume_mobile_code(&code) {
        return (
            StatusCode::UNAUTHORIZED,
            Html("<!doctype html><html><body style='font-family:sans-serif;padding:32px;background:#0d0e11;color:#eceef2'><h3>Pairing link expired or already used</h3><p>Generate a fresh mobile pairing QR code from your desktop Wisp UI.</p><p><a href='/' style='color:#60a5fa'>Go to sign in</a></p></body></html>"),
        )
            .into_response();
    }
    let headers = req.headers();
    let peer_ip = request_peer_ip(&req);
    let ua = headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let is_https = headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        .map(|p| p.eq_ignore_ascii_case("https"))
        .unwrap_or(false);
    let client = auth.register_paired_client(ua, peer_ip);
    let cookie = auth.issue_client_cookie_header(Some(&client.client_id), is_https);
    sup.emit_client_paired(client);
    let mut resp = Redirect::temporary("/").into_response();
    if let Ok(hv) = HeaderValue::from_str(&cookie) {
        resp.headers_mut().append(header::SET_COOKIE, hv);
    }
    resp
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
    #[serde(default)]
    isolate_worktree: bool,
    #[serde(default)]
    branch: Option<String>,
}

async fn create_session(
    State(sup): State<Arc<Supervisor>>,
    Json(req): Json<SpawnSessionRequest>,
) -> Response {
    match sup
        .spawn_session_on_opts(
            req.node_id,
            req.title,
            req.thread_id,
            req.driver,
            req.workspace,
            req.initial_prompt,
            req.policy,
            None,
            req.isolate_worktree,
            req.branch,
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

async fn session_workspace_diff(
    State(sup): State<Arc<Supervisor>>,
    Path(id): Path<SessionId>,
) -> Response {
    match sup.workspace_diff_routed(&id).await {
        Ok(status) => Json(status).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

#[derive(Deserialize)]
struct CommitWorkspaceRequest {
    message: String,
    #[serde(default)]
    paths: Vec<String>,
}

async fn session_workspace_commit(
    State(sup): State<Arc<Supervisor>>,
    Path(id): Path<SessionId>,
    Json(req): Json<CommitWorkspaceRequest>,
) -> Response {
    match sup
        .workspace_commit_routed(&id, req.message, req.paths)
        .await
    {
        Ok(result) => Json(result).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

#[derive(Deserialize, Default)]
struct RevertWorkspaceRequest {
    #[serde(default)]
    path: Option<String>,
}

async fn session_workspace_revert(
    State(sup): State<Arc<Supervisor>>,
    Path(id): Path<SessionId>,
    body: Option<Json<RevertWorkspaceRequest>>,
) -> Response {
    let path = body.and_then(|Json(r)| r.path);
    match sup.workspace_revert_routed(&id, path).await {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

#[derive(Deserialize, Default)]
struct PullWorkspaceRequest {
    #[serde(default)]
    target_path: Option<String>,
}

async fn session_workspace_pull(
    State(sup): State<Arc<Supervisor>>,
    Path(id): Path<SessionId>,
    body: Option<Json<PullWorkspaceRequest>>,
) -> Response {
    let target = body.and_then(|Json(r)| r.target_path);
    match sup.pull_session_workspace_back(&id, target).await {
        Ok(result) => Json(result).into_response(),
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
    use axum::extract::FromRequestParts;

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
    let trimmed_rest = rest.trim_start_matches('/').to_string();

    // Handle WebSocket upgrades (Vite HMR, Next.js Fast Refresh, live apps) directly over the Iroh tunnel!
    let is_ws_upgrade = req
        .headers()
        .get(header::UPGRADE)
        .and_then(|v| v.to_str().ok())
        .map(|v| v.eq_ignore_ascii_case("websocket"))
        .unwrap_or(false);

    if is_ws_upgrade {
        let (mut parts, _body) = req.into_parts();
        let protocols: Vec<String> = parts
            .headers
            .get(header::SEC_WEBSOCKET_PROTOCOL)
            .and_then(|v| v.to_str().ok())
            .map(|s| {
                s.split(',')
                    .map(|p| p.trim().to_string())
                    .filter(|p| !p.is_empty())
                    .collect()
            })
            .unwrap_or_default();
        match WebSocketUpgrade::from_request_parts(&mut parts, &sup).await {
            Ok(ws_upgrade) => {
                let upstream_ws_url = format!(
                    "ws://127.0.0.1:{}/{trimmed_rest}{query}",
                    tunnel.local_port
                );
                let ws_upgrade = if !protocols.is_empty() {
                    ws_upgrade.protocols(protocols.clone())
                } else {
                    ws_upgrade
                };
                return ws_upgrade
                    .on_upgrade(move |client_ws| {
                        bridge_preview_websocket(client_ws, upstream_ws_url, protocols)
                    })
                    .into_response();
            }
            Err(rejection) => return rejection.into_response(),
        }
    }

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
                    "<!doctype html><html><body style='font-family:monospace;padding:24px;background:#0d0e11;color:#9ba1b0'><h3>Preview unavailable (@{} : {port})</h3><p>Could not connect over Iroh tunnel: {}</p><p>Ensure a web server is listening on port <code>{port}</code> on node <code>@{}</code>.</p></body></html>",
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

    // Inject <base href> + rewrite root-absolute asset attributes (`src="/..."`, `href="/..."`) so Vite/Next.js SPAs work inside `/preview/{node}/{port}/`.
    let prefix = format!("/preview/{}/{port}/", tunnel.node_id);
    if content_type.to_ascii_lowercase().contains("text/html") {
        if let Ok(html) = String::from_utf8(payload.clone()) {
            let rewritten = rewrite_preview_html(&html, &prefix);
            payload = rewritten.into_bytes();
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

fn rewrite_preview_html(html: &str, prefix_with_slash: &str) -> String {
    let prefix_no_slash = prefix_with_slash.trim_end_matches('/');
    let mut out = html.to_string();

    // Rewrite root-absolute src="/...", href="/...", action="/..." (skip protocol-relative `//` and already-prefixed `/preview/`)
    for attr in ["src=\"/", "href=\"/", "action=\"/", "src='/", "href='/", "action='/"] {
        let quote = &attr[attr.len() - 2..attr.len() - 1];
        let name = &attr[..attr.len() - 2];
        let mut rebuilt = String::with_capacity(out.len() + 64);
        let mut rest = out.as_str();
        while let Some(pos) = rest.find(attr) {
            rebuilt.push_str(&rest[..pos]);
            let after_slash = &rest[pos + attr.len()..];
            if after_slash.starts_with('/') || after_slash.starts_with("preview/") {
                rebuilt.push_str(attr);
            } else {
                rebuilt.push_str(name);
                rebuilt.push_str(quote);
                rebuilt.push_str(prefix_no_slash);
                rebuilt.push('/');
            }
            rest = after_slash;
        }
        rebuilt.push_str(rest);
        out = rebuilt;
    }

    // Inject <base href> + lightweight WebSocket/fetch root-path shim for SPA HMR/API calls
    let lower = out.to_ascii_lowercase();
    if !lower.contains("<base ") {
        let shim = format!(
            "<base href=\"{prefix_with_slash}\"><script>(function(){{const P={prefix_json};const origWS=window.WebSocket;if(origWS){{window.WebSocket=function(u,p){{try{{const url=new URL(u,location.href);if(url.origin===location.origin&&!url.pathname.startsWith(P)){{url.pathname=P.replace(/\\/$/,'')+url.pathname;u=url.toString();}}}}catch{{}}return p!==undefined?new origWS(u,p):new origWS(u);}};window.WebSocket.prototype=origWS.prototype;}}}})();</script>",
            prefix_json = serde_json::to_string(prefix_with_slash).unwrap_or_else(|_| "\"/\"".into())
        );
        if let Some(idx) = lower.find("<head>") {
            out = format!("{}{shim}{}", &out[..idx + 6], &out[idx + 6..]);
        } else {
            out = format!("{shim}{out}");
        }
    }
    out
}

async fn bridge_preview_websocket(
    client_ws: WebSocket,
    upstream_url: String,
    protocols: Vec<String>,
) {
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    let Ok(mut req) = upstream_url.into_client_request() else {
        return;
    };
    if !protocols.is_empty() {
        if let Ok(hv) = HeaderValue::from_str(&protocols.join(", ")) {
            req.headers_mut().insert(header::SEC_WEBSOCKET_PROTOCOL, hv);
        }
    }
    let Ok((upstream_ws, _)) = tokio_tungstenite::connect_async(req).await else {
        return;
    };

    let (mut c_tx, mut c_rx) = client_ws.split();
    let (mut u_tx, mut u_rx) = upstream_ws.split();

    let client_to_upstream = async {
        while let Some(Ok(msg)) = c_rx.next().await {
            let mapped = match msg {
                Message::Text(t) => Some(TungMsg::Text(t.to_string().into())),
                Message::Binary(b) => Some(TungMsg::Binary(b.to_vec().into())),
                Message::Ping(p) => Some(TungMsg::Ping(p.to_vec().into())),
                Message::Pong(p) => Some(TungMsg::Pong(p.to_vec().into())),
                Message::Close(_) => {
                    let _ = u_tx.send(TungMsg::Close(None)).await;
                    break;
                }
            };
            if let Some(m) = mapped {
                if u_tx.send(m).await.is_err() {
                    break;
                }
            }
        }
    };

    let upstream_to_client = async {
        while let Some(Ok(msg)) = u_rx.next().await {
            let mapped = match msg {
                TungMsg::Text(t) => Some(Message::Text(t.to_string().into())),
                TungMsg::Binary(b) => Some(Message::Binary(b.to_vec().into())),
                TungMsg::Ping(p) => Some(Message::Ping(p.to_vec().into())),
                TungMsg::Pong(p) => Some(Message::Pong(p.to_vec().into())),
                TungMsg::Close(_) => {
                    let _ = c_tx.send(Message::Close(None)).await;
                    break;
                }
                TungMsg::Frame(_) => None,
            };
            if let Some(m) = mapped {
                if c_tx.send(m).await.is_err() {
                    break;
                }
            }
        }
    };

    tokio::select! {
        _ = client_to_upstream => {}
        _ = upstream_to_client => {}
    }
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

#[derive(Deserialize)]
struct TerminalQuery {
    #[serde(default = "default_term_cols")]
    cols: u16,
    #[serde(default = "default_term_rows")]
    rows: u16,
}

fn default_term_cols() -> u16 {
    100
}
fn default_term_rows() -> u16 {
    28
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum WsTermClientMsg {
    Input { data: String },
    Resize { cols: u16, rows: u16 },
}

async fn ws_terminal_handler(
    ws: WebSocketUpgrade,
    State(sup): State<Arc<Supervisor>>,
    Path(id): Path<SessionId>,
    Query(q): Query<TerminalQuery>,
) -> impl IntoResponse {
    ws.on_upgrade(move |socket| handle_ws_terminal(socket, sup, id, q.cols, q.rows))
}

async fn handle_ws_terminal(
    socket: WebSocket,
    sup: Arc<Supervisor>,
    session_id: SessionId,
    cols: u16,
    rows: u16,
) {
    let (mut ws_tx, mut ws_rx) = socket.split();
    let (pty_tx, mut pty_rx) = match sup.open_session_pty(&session_id, cols, rows).await {
        Ok(pair) => pair,
        Err(err) => {
            let msg = serde_json::json!({
                "type": "error",
                "message": err.to_string(),
            })
            .to_string();
            let _ = ws_tx.send(Message::Text(msg.into())).await;
            return;
        }
    };

    let ws_to_pty = async {
        while let Some(Ok(msg)) = ws_rx.next().await {
            match msg {
                Message::Text(txt) => {
                    if let Ok(parsed) = serde_json::from_str::<WsTermClientMsg>(&txt) {
                        let frame = match parsed {
                            WsTermClientMsg::Input { data } => PtyFrame::Input {
                                data: data.into_bytes(),
                            },
                            WsTermClientMsg::Resize { cols, rows } => {
                                PtyFrame::Resize { cols, rows }
                            }
                        };
                        if pty_tx.send(frame).await.is_err() {
                            break;
                        }
                    }
                }
                Message::Binary(bin) => {
                    if pty_tx
                        .send(PtyFrame::Input {
                            data: bin.to_vec(),
                        })
                        .await
                        .is_err()
                    {
                        break;
                    }
                }
                Message::Close(_) => break,
                _ => {}
            }
        }
    };

    let pty_to_ws = async {
        while let Some(frame) = pty_rx.recv().await {
            let payload = match frame {
                PtyFrame::Output { data } => serde_json::json!({
                    "type": "output",
                    "data": String::from_utf8_lossy(&data),
                }),
                PtyFrame::Exited { code } => serde_json::json!({
                    "type": "exited",
                    "code": code,
                }),
                _ => continue,
            };
            if ws_tx
                .send(Message::Text(payload.to_string().into()))
                .await
                .is_err()
            {
                break;
            }
        }
    };

    tokio::select! {
        _ = ws_to_pty => {}
        _ = pty_to_ws => {}
    }
}

#[derive(Deserialize)]
struct SetupShellQuery {
    driver: String,
    action: String,
    #[serde(default = "default_term_cols")]
    cols: u16,
    #[serde(default = "default_term_rows")]
    rows: u16,
}

async fn ws_setup_shell_handler(
    ws: WebSocketUpgrade,
    State(sup): State<Arc<Supervisor>>,
    Query(q): Query<SetupShellQuery>,
) -> impl IntoResponse {
    ws.on_upgrade(move |socket| handle_ws_setup_shell(socket, sup, q))
}

async fn handle_ws_setup_shell(socket: WebSocket, sup: Arc<Supervisor>, q: SetupShellQuery) {
    let (mut ws_tx, mut ws_rx) = socket.split();
    let Some((label, shell_cmd)) = wisp_drivers::setup_command_for(&q.driver, &q.action) else {
        let msg = serde_json::json!({
            "type": "error",
            "message": format!("unsupported setup action '{}/{}'", q.driver, q.action),
        })
        .to_string();
        let _ = ws_tx.send(Message::Text(msg.into())).await;
        return;
    };

    let banner = serde_json::json!({
        "type": "output",
        "data": format!("\x1b[90m# {label}: {shell_cmd}\x1b[0m\r\n"),
    })
    .to_string();
    let _ = ws_tx.send(Message::Text(banner.into())).await;

    let cwd = std::env::current_dir().unwrap_or_else(|_| std::path::PathBuf::from("."));
    let (pty_tx, mut pty_rx) =
        match crate::pty::spawn_command_pty(&cwd, shell_cmd, q.cols, q.rows) {
            Ok(pair) => pair,
            Err(err) => {
                let msg = serde_json::json!({
                    "type": "error",
                    "message": err.to_string(),
                })
                .to_string();
                let _ = ws_tx.send(Message::Text(msg.into())).await;
                return;
            }
        };

    let ws_to_pty = async {
        while let Some(Ok(msg)) = ws_rx.next().await {
            match msg {
                Message::Text(txt) => {
                    if let Ok(parsed) = serde_json::from_str::<WsTermClientMsg>(&txt) {
                        let frame = match parsed {
                            WsTermClientMsg::Input { data } => PtyFrame::Input {
                                data: data.into_bytes(),
                            },
                            WsTermClientMsg::Resize { cols, rows } => {
                                PtyFrame::Resize { cols, rows }
                            }
                        };
                        if pty_tx.send(frame).await.is_err() {
                            break;
                        }
                    }
                }
                Message::Binary(bin) => {
                    if pty_tx
                        .send(PtyFrame::Input { data: bin.to_vec() })
                        .await
                        .is_err()
                    {
                        break;
                    }
                }
                Message::Close(_) => break,
                _ => {}
            }
        }
    };

    let sup_refresh = Arc::clone(&sup);
    let pty_to_ws = async move {
        while let Some(frame) = pty_rx.recv().await {
            let (payload, done) = match frame {
                PtyFrame::Output { data } => (
                    serde_json::json!({
                        "type": "output",
                        "data": String::from_utf8_lossy(&data),
                    }),
                    false,
                ),
                PtyFrame::Exited { code } => (
                    serde_json::json!({
                        "type": "exited",
                        "code": code,
                    }),
                    true,
                ),
                _ => continue,
            };
            if ws_tx
                .send(Message::Text(payload.to_string().into()))
                .await
                .is_err()
            {
                break;
            }
            if done {
                let _ = sup_refresh.refresh_drivers().await;
                break;
            }
        }
    };

    tokio::select! {
        _ = ws_to_pty => {}
        _ = pty_to_ws => {}
    }
}
