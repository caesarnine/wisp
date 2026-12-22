use super::api_err;
use crate::Supervisor;
use crate::supervisor::EnvelopeOptions;
use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::Arc;
use wisp_proto::{
    ApprovalDecision, BlobAttachment, DeliveryPriority, PeerRole, PromptMode, SessionId,
    SessionPolicy, UserSettings, WorkspaceSpec, deserialize_patch_opt,
};

pub(super) async fn get_info(State(sup): State<Arc<Supervisor>>) -> impl IntoResponse {
    Json(sup.node_info())
}

pub(super) async fn get_settings(State(sup): State<Arc<Supervisor>>) -> impl IntoResponse {
    Json(sup.settings())
}

#[derive(Deserialize)]
pub(super) struct UpdateSettingsRequest {
    #[serde(default)]
    default_permission_mode: Option<String>,
    #[serde(default)]
    default_worktree: Option<bool>,
}

pub(super) async fn update_settings(
    State(sup): State<Arc<Supervisor>>,
    Json(req): Json<UpdateSettingsRequest>,
) -> Response {
    let mut current: UserSettings = sup.settings();
    if let Some(pm) = req.default_permission_mode {
        current.default_permission_mode = pm;
    }
    if let Some(wt) = req.default_worktree {
        current.default_worktree = wt;
    }
    match sup.update_settings(current) {
        Ok(saved) => Json(saved).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

pub(super) async fn list_peers(State(sup): State<Arc<Supervisor>>) -> Response {
    match sup.list_peers().await {
        Ok(peers) => Json(peers).into_response(),
        Err(e) => api_err(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

pub(super) async fn revoke_peer(
    State(sup): State<Arc<Supervisor>>,
    Path(id): Path<String>,
) -> Response {
    match sup.revoke_peer(&id).await {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => api_err(StatusCode::NOT_FOUND, format!("peer '{id}' not found")),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

#[derive(Deserialize, Default)]
pub(super) struct PairRequest {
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
    endpoint_id: String,
    node_name: String,
    expires_at_ms: i64,
}

pub(super) async fn create_pair_ticket(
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
            Json(PairResponse {
                ticket: encoded,
                join_command,
                bootstrap_command,
                endpoint_id: ticket.endpoint_id,
                node_name: ticket.node_name,
                expires_at_ms: ticket.expires_at_ms,
            })
            .into_response()
        }
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

#[derive(Deserialize, Default)]
pub(super) struct WebPairRequest {
    #[serde(default = "default_client_role")]
    role: PeerRole,
    #[serde(default = "default_pair_ttl")]
    ttl_secs: u64,
    #[serde(default)]
    web_app_url: Option<String>,
}

fn default_client_role() -> PeerRole {
    PeerRole::Client
}

#[derive(Serialize)]
struct WebPairResponse {
    ticket: String,
    pair_url: String,
    qr_svg: String,
    node_name: String,
    role: PeerRole,
    expires_at_ms: i64,
}

pub(super) async fn create_web_pair_link(
    State(sup): State<Arc<Supervisor>>,
    body: axum::body::Bytes,
) -> Response {
    let req = if body.is_empty() {
        WebPairRequest::default()
    } else {
        match serde_json::from_slice::<WebPairRequest>(&body) {
            Ok(r) => r,
            Err(e) => return api_err(StatusCode::BAD_REQUEST, e),
        }
    };
    match sup
        .create_web_pair_link(req.role, req.ttl_secs, req.web_app_url.as_deref())
        .await
    {
        Ok((ticket, pair_url, qr_svg, node_name, expires_at_ms)) => Json(WebPairResponse {
            ticket,
            pair_url,
            qr_svg,
            node_name,
            role: req.role,
            expires_at_ms,
        })
        .into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

#[derive(Deserialize, Default)]
pub(super) struct RefreshDriversRequest {
    #[serde(default)]
    node_id: Option<String>,
}

pub(super) async fn refresh_drivers(
    State(sup): State<Arc<Supervisor>>,
    body: axum::body::Bytes,
) -> Response {
    let node_id = if body.is_empty() {
        None
    } else {
        serde_json::from_slice::<RefreshDriversRequest>(&body)
            .ok()
            .and_then(|r| r.node_id)
    };
    match sup.refresh_drivers_on(node_id.as_deref()).await {
        Ok(drivers) => Json(drivers).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

pub(super) async fn get_driver_updates(State(sup): State<Arc<Supervisor>>) -> impl IntoResponse {
    Json(sup.check_driver_updates(false).await)
}

pub(super) async fn check_driver_updates(State(sup): State<Arc<Supervisor>>) -> impl IntoResponse {
    Json(sup.check_driver_updates(true).await)
}

#[derive(Serialize)]
struct LanPeersResponse {
    peers: Vec<wisp_proto::DiscoveredLanPeer>,
    pending_requests: Vec<wisp_proto::PendingLanPairRequest>,
}

pub(super) async fn list_lan_peers(State(sup): State<Arc<Supervisor>>) -> impl IntoResponse {
    let peers = sup.list_lan_peers().await;
    let pending_requests = sup.list_pending_lan_pairs().await;
    Json(LanPeersResponse {
        peers,
        pending_requests,
    })
}

#[derive(Deserialize)]
pub(super) struct LanPairProposeRequest {
    endpoint_id: String,
}

pub(super) async fn propose_lan_pair(
    State(sup): State<Arc<Supervisor>>,
    Json(req): Json<LanPairProposeRequest>,
) -> Response {
    match sup.propose_lan_pair(&req.endpoint_id).await {
        Ok(pending) => (StatusCode::ACCEPTED, Json(pending)).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

pub(super) async fn approve_lan_pair(
    State(sup): State<Arc<Supervisor>>,
    Path(id): Path<String>,
) -> Response {
    match sup.approve_lan_pair(&id).await {
        Ok(peer) => Json(peer).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

pub(super) async fn decline_lan_pair(
    State(sup): State<Arc<Supervisor>>,
    Path(id): Path<String>,
) -> Response {
    let _ = sup.decline_lan_pair(&id).await;
    StatusCode::NO_CONTENT.into_response()
}

#[derive(Deserialize)]
pub(super) struct JoinRequest {
    ticket: String,
}

pub(super) async fn join_pair_ticket(
    State(sup): State<Arc<Supervisor>>,
    Json(req): Json<JoinRequest>,
) -> Response {
    match sup.join_pairing_ticket(&req.ticket).await {
        Ok(peer) => Json(peer).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

pub(super) async fn list_sessions(State(sup): State<Arc<Supervisor>>) -> Response {
    match sup.list_sessions() {
        Ok(list) => Json(list).into_response(),
        Err(e) => api_err(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

#[derive(Deserialize)]
pub(super) struct SpawnSessionRequest {
    workspace_delta: Option<wisp_proto::WorkspaceDeltaRef>,
    #[serde(default)]
    node_id: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    thread_id: Option<String>,
    driver: String,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    effort: Option<String>,
    #[serde(default)]
    permission_mode: Option<String>,
    workspace: WorkspaceSpec,
    #[serde(default)]
    initial_prompt: Option<String>,
    #[serde(default)]
    policy: SessionPolicy,
    #[serde(default)]
    isolate_worktree: bool,
    #[serde(default)]
    branch: Option<String>,
    #[serde(default)]
    parent_session_id: Option<SessionId>,
}

pub(super) async fn create_session(
    State(sup): State<Arc<Supervisor>>,
    Json(req): Json<SpawnSessionRequest>,
) -> Response {
    match sup
        .spawn_session_on_opts_with_parent(
            req.node_id,
            req.title,
            req.thread_id,
            req.driver,
            req.model,
            req.effort,
            req.permission_mode,
            req.workspace,
            req.initial_prompt,
            req.policy,
            req.workspace_delta,
            req.isolate_worktree,
            req.branch,
            req.parent_session_id,
        )
        .await
    {
        Ok(summary) => (StatusCode::CREATED, Json(summary)).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

#[derive(Deserialize)]
pub(super) struct RenameSessionRequest {
    title: String,
}

pub(super) async fn rename_session(
    State(sup): State<Arc<Supervisor>>,
    Path(id): Path<SessionId>,
    Json(req): Json<RenameSessionRequest>,
) -> Response {
    match sup.rename_session_routed(&id, req.title).await {
        Ok(summary) => Json(summary).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

#[derive(Deserialize)]
pub(super) struct UpdateSessionConfigRequest {
    #[serde(default, deserialize_with = "deserialize_patch_opt")]
    model: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_patch_opt")]
    effort: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_patch_opt")]
    permission_mode: Option<Option<String>>,
}

pub(super) async fn update_session_config(
    State(sup): State<Arc<Supervisor>>,
    Path(id): Path<SessionId>,
    Json(req): Json<UpdateSessionConfigRequest>,
) -> Response {
    match sup
        .update_session_config_routed(&id, req.model, req.effort, req.permission_mode)
        .await
    {
        Ok(summary) => Json(summary).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

pub(super) async fn delete_session(
    State(sup): State<Arc<Supervisor>>,
    Path(id): Path<SessionId>,
) -> Response {
    match sup.delete_session_routed(&id).await {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => api_err(StatusCode::NOT_FOUND, format!("session '{id}' not found")),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

#[derive(Deserialize)]
pub(super) struct ArchiveSessionRequest {
    #[serde(default = "default_true_archive")]
    archived: bool,
}

fn default_true_archive() -> bool {
    true
}

pub(super) async fn archive_session(
    State(sup): State<Arc<Supervisor>>,
    Path(id): Path<SessionId>,
    body: axum::body::Bytes,
) -> Response {
    let archived = if body.is_empty() {
        true
    } else {
        serde_json::from_slice::<ArchiveSessionRequest>(&body)
            .map(|r| r.archived)
            .unwrap_or(true)
    };
    match sup.archive_session_routed(&id, archived).await {
        Ok(summary) => Json(summary).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

#[derive(Deserialize, Default)]
pub(super) struct OpenEditorRequest {
    #[serde(default)]
    editor: Option<String>,
}

#[derive(Serialize)]
struct OpenEditorResponse {
    editor: String,
}

pub(super) async fn open_session_in_editor(
    State(sup): State<Arc<Supervisor>>,
    Path(id): Path<SessionId>,
    body: axum::body::Bytes,
) -> Response {
    let editor = if body.is_empty() {
        None
    } else {
        serde_json::from_slice::<OpenEditorRequest>(&body)
            .ok()
            .and_then(|r| r.editor)
    };
    match sup.open_session_in_editor(&id, editor).await {
        Ok(launched) => Json(OpenEditorResponse { editor: launched }).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

#[derive(Deserialize)]
pub(super) struct EventsQuery {
    #[serde(default)]
    after_seq: u64,
}

pub(super) async fn list_events(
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
pub(super) struct PromptRequest {
    text: String,
    #[serde(default)]
    mode: PromptMode,
    #[serde(default)]
    source: Option<String>,
    #[serde(default)]
    attachments: Vec<BlobAttachment>,
}

pub(super) async fn send_prompt(
    State(sup): State<Arc<Supervisor>>,
    Path(id): Path<SessionId>,
    Json(req): Json<PromptRequest>,
) -> Response {
    let source = req.source.unwrap_or_else(|| "operator".into());
    match sup
        .send_prompt_routed_with_attachments(&id, req.text, req.mode, source, req.attachments)
        .await
    {
        Ok(ev) => Json(ev).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

#[derive(Deserialize, Default)]
pub(super) struct CompactRequest {
    #[serde(default)]
    instructions: Option<String>,
}

pub(super) async fn compact_session(
    State(sup): State<Arc<Supervisor>>,
    Path(id): Path<SessionId>,
    body: axum::body::Bytes,
) -> Response {
    let instructions = if body.is_empty() {
        None
    } else {
        serde_json::from_slice::<CompactRequest>(&body)
            .ok()
            .and_then(|r| r.instructions)
    };
    match sup.compact_session_routed(&id, instructions).await {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

pub(super) async fn interrupt_session(
    State(sup): State<Arc<Supervisor>>,
    Path(id): Path<SessionId>,
) -> Response {
    match sup.interrupt_routed(&id).await {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

pub(super) async fn hibernate_session(
    State(sup): State<Arc<Supervisor>>,
    Path(id): Path<SessionId>,
) -> Response {
    match sup.hibernate_routed(&id).await {
        Ok(summary) => Json(summary).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

#[derive(Deserialize)]
pub(super) struct ForkRequest {
    #[serde(default)]
    at_seq: Option<u64>,
    #[serde(default)]
    override_driver: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    effort: Option<String>,
    #[serde(default)]
    permission_mode: Option<String>,
}

pub(super) async fn fork_session(
    State(sup): State<Arc<Supervisor>>,
    Path(id): Path<SessionId>,
    Json(req): Json<ForkRequest>,
) -> Response {
    match sup
        .fork_session_routed_with_config(
            &id,
            req.at_seq,
            req.override_driver,
            req.title,
            req.model,
            req.effort,
            req.permission_mode,
        )
        .await
    {
        Ok(summary) => (StatusCode::CREATED, Json(summary)).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

#[derive(Deserialize)]
pub(super) struct MoveRequest {
    target_node: String,
    #[serde(default)]
    workspace_hint: Option<String>,
}

pub(super) async fn move_session(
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
pub(super) struct DrainRequest {
    target_node: String,
    #[serde(default)]
    workspace_hint: Option<String>,
}

pub(super) async fn drain_local_sessions(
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

#[derive(Deserialize, Default)]
pub(super) struct DiffQuery {
    #[serde(default)]
    scope: Option<String>,
}

pub(super) async fn session_workspace_diff(
    State(sup): State<Arc<Supervisor>>,
    Path(id): Path<SessionId>,
    Query(q): Query<DiffQuery>,
) -> Response {
    match sup.workspace_diff_routed(&id, q.scope).await {
        Ok(status) => Json(status).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

pub(super) async fn session_workspace_push(
    State(sup): State<Arc<Supervisor>>,
    Path(id): Path<SessionId>,
) -> Response {
    match sup.workspace_push_routed(&id).await {
        Ok(result) => Json(result).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

#[derive(Deserialize)]
pub(super) struct CreatePrRequest {
    title: String,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    draft: bool,
}

pub(super) async fn session_workspace_pr(
    State(sup): State<Arc<Supervisor>>,
    Path(id): Path<SessionId>,
    Json(req): Json<CreatePrRequest>,
) -> Response {
    match sup
        .workspace_pr_routed(&id, req.title, req.body, req.draft)
        .await
    {
        Ok(result) => (StatusCode::CREATED, Json(result)).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

#[derive(Deserialize, Default)]
pub(super) struct FilesQuery {
    #[serde(default)]
    q: Option<String>,
}

pub(super) async fn session_workspace_files(
    State(sup): State<Arc<Supervisor>>,
    Path(id): Path<SessionId>,
    Query(query): Query<FilesQuery>,
) -> Response {
    match sup.workspace_files_routed(&id, query.q).await {
        Ok(result) => Json(result).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

#[derive(Deserialize)]
pub(super) struct CommitWorkspaceRequest {
    message: String,
    #[serde(default)]
    paths: Vec<String>,
}

pub(super) async fn session_workspace_commit(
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
pub(super) struct RevertWorkspaceRequest {
    #[serde(default)]
    path: Option<String>,
}

pub(super) async fn session_workspace_revert(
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
pub(super) struct PullWorkspaceRequest {
    #[serde(default)]
    target_path: Option<String>,
}

pub(super) async fn session_workspace_pull(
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
pub(super) struct PublishArtifactRequest {
    path: String,
}

pub(super) async fn publish_artifact(
    State(sup): State<Arc<Supervisor>>,
    Path(id): Path<SessionId>,
    Json(req): Json<PublishArtifactRequest>,
) -> Response {
    match sup.publish_artifact(&id, &req.path).await {
        Ok(att) => (StatusCode::CREATED, Json(att)).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

pub(super) async fn list_approvals(
    State(sup): State<Arc<Supervisor>>,
    Path(id): Path<SessionId>,
) -> Response {
    match sup.list_approvals_routed(&id).await {
        Ok(list) => Json(list).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

#[derive(Deserialize)]
pub(super) struct ResolveApprovalRequest {
    decision: ApprovalDecision,
    #[serde(default)]
    resolved_by: Option<String>,
}

pub(super) async fn resolve_approval(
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
pub(super) struct SendEnvelopeRequest {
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

pub(super) async fn send_envelope(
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
pub(super) struct UploadBlobRequest {
    node: Option<String>,
    #[serde(default)]
    name: String,
    #[serde(default)]
    mime: String,
    data_base64: String,
}

pub(super) async fn upload_blob(
    State(sup): State<Arc<Supervisor>>,
    Json(req): Json<UploadBlobRequest>,
) -> Response {
    match sup
        .upload_blob_on(req.node.as_deref(), req.name, req.mime, req.data_base64)
        .await
    {
        Ok(att) => (StatusCode::CREATED, Json(att)).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

#[derive(Deserialize)]
pub(super) struct BlobQuery {
    #[serde(default)]
    node: Option<String>,
}

fn sniff_safe_image_mime(bytes: &[u8]) -> &'static str {
    if bytes.len() >= 8 && bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        "image/png"
    } else if bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
        "image/jpeg"
    } else if bytes.len() >= 6 && (bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a")) {
        "image/gif"
    } else if bytes.len() >= 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
        "image/webp"
    } else {
        "application/octet-stream"
    }
}

pub(super) async fn get_blob(
    State(sup): State<Arc<Supervisor>>,
    Path(hash): Path<String>,
    Query(q): Query<BlobQuery>,
) -> Response {
    match sup.read_blob_bytes(&hash, q.node.as_deref()).await {
        Ok(bytes) => {
            let mime = sniff_safe_image_mime(&bytes);
            (
                [
                    (header::CONTENT_TYPE, mime),
                    (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
                    (header::CACHE_CONTROL, "private, max-age=31536000, immutable"),
                ],
                bytes,
            )
                .into_response()
        }
        Err(e) => api_err(StatusCode::NOT_FOUND, e),
    }
}

pub(super) async fn list_tunnels(State(sup): State<Arc<Supervisor>>) -> impl IntoResponse {
    Json(sup.list_tunnels().await)
}

#[derive(Deserialize)]
pub(super) struct OpenTunnelRequest {
    #[serde(default)]
    node: Option<String>,
    remote_port: u16,
    #[serde(default)]
    local_port: Option<u16>,
    #[serde(default)]
    label: Option<String>,
}

pub(super) async fn open_tunnel(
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

pub(super) async fn close_tunnel(
    State(sup): State<Arc<Supervisor>>,
    Path(id): Path<String>,
) -> Response {
    match sup.close_tunnel(&id).await {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => api_err(StatusCode::NOT_FOUND, format!("tunnel '{id}' not found")),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

#[derive(Deserialize)]
pub(super) struct McpCallRequest {
    tool: String,
    #[serde(default)]
    arguments: Value,
}

pub(super) async fn call_mcp_tool(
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

#[derive(Deserialize)]
pub(super) struct WorkRequest {
    node_id: String,
    action: wisp_proto::work::WorkOp,
}
pub(super) async fn work(
    State(sup): State<Arc<Supervisor>>,
    Json(req): Json<WorkRequest>,
) -> Response {
    match sup.work_on(&req.node_id, req.action).await {
        Ok(value) => Json(value).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

pub(super) async fn access(State(sup): State<Arc<Supervisor>>, Path(id): Path<String>) -> Response {
    match sup.access(&id) {
        Ok(access) => Json(access).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}
pub(super) async fn update_access(
    State(sup): State<Arc<Supervisor>>,
    Path(id): Path<String>,
    Json(access): Json<wisp_proto::work::PeerAccess>,
) -> Response {
    match sup.save_access(&id, access).await {
        Ok(()) => Json(access).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}
