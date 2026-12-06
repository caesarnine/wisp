use crate::Supervisor;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, Query, State};
use axum::http::{StatusCode, header};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::sync::Arc;
use tokio::sync::broadcast::error::RecvError;
use wisp_proto::{
    ApprovalDecision, PromptMode, SessionId, SessionPolicy, WorkspaceSpec, WsClientMessage,
    WsServerMessage,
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
        .route("/api/sessions", get(list_sessions).post(create_session))
        .route("/api/sessions/{id}/events", get(list_events))
        .route("/api/sessions/{id}/prompt", post(send_prompt))
        .route("/api/sessions/{id}/interrupt", post(interrupt_session))
        .route("/api/sessions/{id}/hibernate", post(hibernate_session))
        .route("/api/sessions/{id}/fork", post(fork_session))
        .route("/api/sessions/{id}/approvals", get(list_approvals))
        .route(
            "/api/sessions/{id}/approvals/{approval_id}",
            post(resolve_approval),
        )
        .route("/api/envelopes", post(send_envelope))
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

async fn list_sessions(State(sup): State<Arc<Supervisor>>) -> Response {
    match sup.list_sessions() {
        Ok(list) => Json(list).into_response(),
        Err(e) => api_err(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

#[derive(Deserialize)]
struct SpawnSessionRequest {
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
        .spawn_session(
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
    match sup.list_events_after(&id, q.after_seq) {
        Ok(events) => Json(events).into_response(),
        Err(e) => api_err(StatusCode::INTERNAL_SERVER_ERROR, e),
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
    match sup.send_prompt(&id, req.text, req.mode, source).await {
        Ok(ev) => Json(ev).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

async fn interrupt_session(
    State(sup): State<Arc<Supervisor>>,
    Path(id): Path<SessionId>,
) -> Response {
    match sup.interrupt(&id).await {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

async fn hibernate_session(
    State(sup): State<Arc<Supervisor>>,
    Path(id): Path<SessionId>,
) -> Response {
    match sup.hibernate(&id).await {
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
        .fork_session(&id, req.at_seq, req.override_driver, req.title)
        .await
    {
        Ok(summary) => (StatusCode::CREATED, Json(summary)).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

async fn list_approvals(
    State(sup): State<Arc<Supervisor>>,
    Path(id): Path<SessionId>,
) -> Response {
    match sup.list_pending_approvals(Some(&id)) {
        Ok(list) => Json(list).into_response(),
        Err(e) => api_err(StatusCode::INTERNAL_SERVER_ERROR, e),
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
    match sup.resolve_approval(&id, &approval_id, req.decision, by).await {
        Ok(ev) => Json(ev).into_response(),
        Err(e) => api_err(StatusCode::CONFLICT, e),
    }
}

#[derive(Deserialize)]
struct SendEnvelopeRequest {
    from_session_id: SessionId,
    to_session_id: SessionId,
    body: String,
}

async fn send_envelope(
    State(sup): State<Arc<Supervisor>>,
    Json(req): Json<SendEnvelopeRequest>,
) -> Response {
    match sup
        .send_inter_agent_message(&req.from_session_id, &req.to_session_id, req.body)
        .await
    {
        Ok(env) => (StatusCode::ACCEPTED, Json(env)).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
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
                            if let Ok(events) = sup.list_events_after(&session_id, after_seq) {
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
                            WsServerMessage::SessionUpdated { .. } => true,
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
