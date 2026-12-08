use anyhow::{Result, anyhow};
use futures_util::{SinkExt, StreamExt};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::time::Duration;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::header::{AUTHORIZATION, HeaderValue};
use wisp_proto::{
    ApprovalDecision, DiscoveredLanPeer, DrainReport, DriverDescriptor, DriverUpdateInfo,
    EventRecord, MigrationAck, NodeInfo, PeerInfo, PendingApproval, PendingLanPairRequest,
    PortTunnelInfo, PromptMode, SessionId, SessionSummary, UserSettings, WorkspaceCommitResult,
    WorkspaceDiffStatus, WorkspaceFilesResult, WorkspacePullResult, WorkspacePushResult,
    WsClientMessage, WsServerMessage,
};

#[derive(Clone)]
pub struct ApiClient {
    base_url: String,
    auth_token: Option<String>,
    http: reqwest::Client,
}

impl ApiClient {
    pub fn new(base_url: String, auth_token: Option<String>) -> Self {
        Self {
            base_url: base_url.trim_end_matches('/').to_string(),
            auth_token,
            http: reqwest::Client::builder()
                .timeout(Duration::from_secs(30))
                .build()
                .unwrap_or_default(),
        }
    }

    fn apply_auth(&self, req: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        if let Some(ref tok) = self.auth_token {
            req.bearer_auth(tok)
        } else {
            req
        }
    }

    async fn parse_resp<T: DeserializeOwned>(&self, resp: reqwest::Response) -> Result<T> {
        let status = resp.status();
        if !status.is_success() {
            let text = resp.text().await.unwrap_or_default();
            if let Ok(v) = serde_json::from_str::<Value>(&text) {
                if let Some(e) = v.get("error").and_then(Value::as_str) {
                    return Err(anyhow!("{e}"));
                }
            }
            return Err(anyhow!("HTTP {}: {}", status.as_u16(), text.trim()));
        }
        Ok(resp.json::<T>().await?)
    }

    async fn expect_ok(&self, resp: reqwest::Response) -> Result<()> {
        let status = resp.status();
        if !status.is_success() {
            let text = resp.text().await.unwrap_or_default();
            if let Ok(v) = serde_json::from_str::<Value>(&text) {
                if let Some(e) = v.get("error").and_then(Value::as_str) {
                    return Err(anyhow!("{e}"));
                }
            }
            return Err(anyhow!("HTTP {}: {}", status.as_u16(), text.trim()));
        }
        Ok(())
    }

    pub async fn get_json<T: DeserializeOwned>(&self, path: &str) -> Result<T> {
        let resp = self
            .apply_auth(self.http.get(format!("{}{path}", self.base_url)))
            .send()
            .await?;
        self.parse_resp(resp).await
    }

    pub async fn post_json<T: DeserializeOwned>(&self, path: &str, body: &Value) -> Result<T> {
        let resp = self
            .apply_auth(self.http.post(format!("{}{path}", self.base_url)))
            .json(body)
            .send()
            .await?;
        self.parse_resp(resp).await
    }

    pub async fn post_empty_json<T: DeserializeOwned>(&self, path: &str) -> Result<T> {
        let resp = self
            .apply_auth(self.http.post(format!("{}{path}", self.base_url)))
            .send()
            .await?;
        self.parse_resp(resp).await
    }

    pub async fn post_empty(&self, path: &str) -> Result<()> {
        let resp = self
            .apply_auth(self.http.post(format!("{}{path}", self.base_url)))
            .send()
            .await?;
        self.expect_ok(resp).await
    }

    pub async fn post_no_content(&self, path: &str, body: &Value) -> Result<()> {
        let resp = self
            .apply_auth(self.http.post(format!("{}{path}", self.base_url)))
            .json(body)
            .send()
            .await?;
        self.expect_ok(resp).await
    }

    pub async fn patch_json<T: DeserializeOwned>(&self, path: &str, body: &Value) -> Result<T> {
        let resp = self
            .apply_auth(self.http.patch(format!("{}{path}", self.base_url)))
            .json(body)
            .send()
            .await?;
        self.parse_resp(resp).await
    }

    pub async fn delete(&self, path: &str) -> Result<()> {
        let resp = self
            .apply_auth(self.http.delete(format!("{}{path}", self.base_url)))
            .send()
            .await?;
        self.expect_ok(resp).await
    }
}

pub enum ActionResult {
    ControlPlaneLoaded {
        info: NodeInfo,
        peers: Vec<PeerInfo>,
        sessions: Vec<SessionSummary>,
        lan_pending: Vec<PendingLanPairRequest>,
    },
    SessionDetailsLoaded {
        session_id: SessionId,
        events: Vec<EventRecord>,
        approvals: Vec<PendingApproval>,
    },
    DiffLoaded {
        session_id: SessionId,
        status: WorkspaceDiffStatus,
    },
    FilesLoaded {
        session_id: SessionId,
        files: Vec<String>,
    },
    Pushed {
        session_id: SessionId,
        result: WorkspacePushResult,
    },
    SessionUpserted {
        session: SessionSummary,
        select: bool,
        toast: Option<String>,
    },
    SessionDeleted {
        session_id: SessionId,
        toast: String,
    },
    Migrated {
        ack: MigrationAck,
    },
    Drained {
        report: DrainReport,
    },
    Committed {
        session_id: SessionId,
        result: WorkspaceCommitResult,
    },
    Pulled {
        result: WorkspacePullResult,
    },
    Reverted {
        session_id: SessionId,
        toast: String,
    },
    TunnelOpened {
        info: PortTunnelInfo,
    },
    FleetDataLoaded {
        peers: Vec<PeerInfo>,
        updates: Vec<DriverUpdateInfo>,
        tunnels: Vec<PortTunnelInfo>,
        lan_peers: Vec<DiscoveredLanPeer>,
        lan_pending: Vec<PendingLanPairRequest>,
    },
    DriversRefreshed {
        node_id: Option<String>,
        drivers: Vec<DriverDescriptor>,
    },
    PeerPaired {
        peer: PeerInfo,
    },
    SessionArchived {
        session: SessionSummary,
        archived: bool,
    },
    SettingsUpdated {
        settings: UserSettings,
    },
    Toast {
        message: String,
        is_error: bool,
    },
}

pub enum WsNotice {
    Connected,
    Disconnected,
    Message(WsServerMessage),
}

pub fn spawn_load_control_plane(api: ApiClient, tx: mpsc::UnboundedSender<ActionResult>) {
    tokio::spawn(async move {
        let info = match api.get_json::<NodeInfo>("/api/info").await {
            Ok(i) => i,
            Err(e) => {
                let _ = tx.send(ActionResult::Toast {
                    message: format!("Cannot reach daemon: {e}"),
                    is_error: true,
                });
                return;
            }
        };
        let peers = api.get_json::<Vec<PeerInfo>>("/api/peers").await.unwrap_or_default();
        let sessions = api
            .get_json::<Vec<SessionSummary>>("/api/sessions")
            .await
            .unwrap_or_default();
        let lan_pending = api
            .get_json::<Value>("/api/lan/peers")
            .await
            .ok()
            .and_then(|v| v.get("pending_requests").cloned())
            .and_then(|v| serde_json::from_value::<Vec<PendingLanPairRequest>>(v).ok())
            .unwrap_or_default();
        let _ = tx.send(ActionResult::ControlPlaneLoaded {
            info,
            peers,
            sessions,
            lan_pending,
        });
    });
}

pub fn spawn_load_session_details(
    api: ApiClient,
    tx: mpsc::UnboundedSender<ActionResult>,
    session_id: SessionId,
    after_seq: u64,
) {
    tokio::spawn(async move {
        let events = api
            .get_json::<Vec<EventRecord>>(&format!(
                "/api/sessions/{session_id}/events?after_seq={after_seq}"
            ))
            .await
            .unwrap_or_default();
        let approvals = api
            .get_json::<Vec<PendingApproval>>(&format!("/api/sessions/{session_id}/approvals"))
            .await
            .unwrap_or_default();
        let _ = tx.send(ActionResult::SessionDetailsLoaded {
            session_id,
            events,
            approvals,
        });
    });
}

pub fn spawn_load_diff_scoped(
    api: ApiClient,
    tx: mpsc::UnboundedSender<ActionResult>,
    session_id: SessionId,
    scope: &str,
    silent: bool,
) {
    let scope_owned = scope.to_string();
    tokio::spawn(async move {
        let path = format!("/api/sessions/{session_id}/diff?scope={scope_owned}");
        match api.get_json::<WorkspaceDiffStatus>(&path).await {
            Ok(status) => {
                let _ = tx.send(ActionResult::DiffLoaded { session_id, status });
            }
            Err(e) => {
                if !silent {
                    let _ = tx.send(ActionResult::Toast {
                        message: format!("Diff failed: {e}"),
                        is_error: true,
                    });
                }
            }
        }
    });
}

pub fn spawn_load_files(
    api: ApiClient,
    tx: mpsc::UnboundedSender<ActionResult>,
    session_id: SessionId,
) {
    tokio::spawn(async move {
        if let Ok(res) = api
            .get_json::<WorkspaceFilesResult>(&format!("/api/sessions/{session_id}/files"))
            .await
        {
            let _ = tx.send(ActionResult::FilesLoaded {
                session_id,
                files: res.files,
            });
        }
    });
}

pub fn spawn_push(
    api: ApiClient,
    tx: mpsc::UnboundedSender<ActionResult>,
    session_id: SessionId,
) {
    tokio::spawn(async move {
        match api
            .post_json::<WorkspacePushResult>(
                &format!("/api/sessions/{session_id}/push"),
                &json!({}),
            )
            .await
        {
            Ok(result) => {
                let _ = tx.send(ActionResult::Pushed { session_id, result });
            }
            Err(e) => {
                let _ = tx.send(ActionResult::Toast {
                    message: format!("Push failed: {e}"),
                    is_error: true,
                });
            }
        }
    });
}

pub fn spawn_send_prompt(
    api: ApiClient,
    tx: mpsc::UnboundedSender<ActionResult>,
    session_id: SessionId,
    text: String,
    mode: PromptMode,
) {
    tokio::spawn(async move {
        let body = json!({
            "text": text,
            "mode": mode,
            "source": "tui",
        });
        if let Err(e) = api
            .post_json::<EventRecord>(&format!("/api/sessions/{session_id}/prompt"), &body)
            .await
        {
            let _ = tx.send(ActionResult::Toast {
                message: format!("Send failed: {e}"),
                is_error: true,
            });
        }
    });
}

pub fn spawn_send_envelope(
    api: ApiClient,
    tx: mpsc::UnboundedSender<ActionResult>,
    from_id: SessionId,
    to_id: SessionId,
    to_label: String,
    body: String,
) {
    tokio::spawn(async move {
        let payload = json!({
            "from_session_id": from_id,
            "to_session_id": to_id,
            "body": body,
        });
        match api.post_json::<Value>("/api/envelopes", &payload).await {
            Ok(_) => {
                let _ = tx.send(ActionResult::Toast {
                    message: format!("Sent message → {to_label}"),
                    is_error: false,
                });
            }
            Err(e) => {
                let _ = tx.send(ActionResult::Toast {
                    message: format!("Envelope failed: {e}"),
                    is_error: true,
                });
            }
        }
    });
}

pub fn spawn_resolve_approval(
    api: ApiClient,
    tx: mpsc::UnboundedSender<ActionResult>,
    session_id: SessionId,
    approval_id: String,
    decision: ApprovalDecision,
) {
    tokio::spawn(async move {
        let label = match &decision {
            ApprovalDecision::AllowOnce => "Allowed once",
            ApprovalDecision::AllowSession => "Allowed for session",
            ApprovalDecision::Deny { .. } => "Denied",
            ApprovalDecision::Submit { .. } => "Submitted",
        };
        let payload = json!({
            "decision": decision,
            "resolved_by": "tui",
        });
        match api
            .post_json::<EventRecord>(
                &format!("/api/sessions/{session_id}/approvals/{approval_id}"),
                &payload,
            )
            .await
        {
            Ok(_) => {
                let _ = tx.send(ActionResult::Toast {
                    message: label.into(),
                    is_error: false,
                });
                spawn_load_session_details(api, tx, session_id, 0);
            }
            Err(e) => {
                let _ = tx.send(ActionResult::Toast {
                    message: format!("Approval error: {e}"),
                    is_error: true,
                });
            }
        }
    });
}

pub fn spawn_compact(
    api: ApiClient,
    tx: mpsc::UnboundedSender<ActionResult>,
    session_id: SessionId,
    instructions: Option<String>,
) {
    tokio::spawn(async move {
        let payload = json!({ "instructions": instructions });
        match api
            .post_no_content(&format!("/api/sessions/{session_id}/compact"), &payload)
            .await
        {
            Ok(()) => {
                let _ = tx.send(ActionResult::Toast {
                    message: "Compacting conversation context…".into(),
                    is_error: false,
                });
            }
            Err(e) => {
                let _ = tx.send(ActionResult::Toast {
                    message: format!("Compact failed: {e}"),
                    is_error: true,
                });
            }
        }
    });
}

pub fn spawn_update_config(
    api: ApiClient,
    tx: mpsc::UnboundedSender<ActionResult>,
    session_id: SessionId,
    patch: Value,
) {
    tokio::spawn(async move {
        match api
            .patch_json::<SessionSummary>(&format!("/api/sessions/{session_id}/config"), &patch)
            .await
        {
            Ok(session) => {
                let msg = format!(
                    "Config → {} · {} · {}",
                    session.model.as_deref().unwrap_or("default"),
                    session.effort.as_deref().unwrap_or("default"),
                    crate::theme::format_permission_mode(session.permission_mode.as_deref()),
                );
                let _ = tx.send(ActionResult::SessionUpserted {
                    session,
                    select: false,
                    toast: Some(msg),
                });
            }
            Err(e) => {
                let _ = tx.send(ActionResult::Toast {
                    message: format!("Config update failed: {e}"),
                    is_error: true,
                });
            }
        }
    });
}

pub fn spawn_create_session(
    api: ApiClient,
    tx: mpsc::UnboundedSender<ActionResult>,
    payload: Value,
) {
    tokio::spawn(async move {
        match api.post_json::<SessionSummary>("/api/sessions", &payload).await {
            Ok(session) => {
                let toast = format!(
                    "Started {} ({}) on @{}",
                    session.title, session.driver, session.owner_name
                );
                let _ = tx.send(ActionResult::SessionUpserted {
                    session,
                    select: true,
                    toast: Some(toast),
                });
            }
            Err(e) => {
                let _ = tx.send(ActionResult::Toast {
                    message: format!("Spawn failed: {e}"),
                    is_error: true,
                });
            }
        }
    });
}

pub fn spawn_rename_session(
    api: ApiClient,
    tx: mpsc::UnboundedSender<ActionResult>,
    session_id: SessionId,
    title: String,
) {
    tokio::spawn(async move {
        match api
            .patch_json::<SessionSummary>(
                &format!("/api/sessions/{session_id}"),
                &json!({ "title": title }),
            )
            .await
        {
            Ok(session) => {
                let toast = format!("Renamed to \"{}\"", session.title);
                let _ = tx.send(ActionResult::SessionUpserted {
                    session,
                    select: false,
                    toast: Some(toast),
                });
            }
            Err(e) => {
                let _ = tx.send(ActionResult::Toast {
                    message: format!("Rename failed: {e}"),
                    is_error: true,
                });
            }
        }
    });
}

pub fn spawn_delete_session(
    api: ApiClient,
    tx: mpsc::UnboundedSender<ActionResult>,
    session_id: SessionId,
    title: String,
) {
    tokio::spawn(async move {
        match api.delete(&format!("/api/sessions/{session_id}")).await {
            Ok(()) => {
                let _ = tx.send(ActionResult::SessionDeleted {
                    session_id,
                    toast: format!("Deleted \"{title}\""),
                });
            }
            Err(e) => {
                let _ = tx.send(ActionResult::Toast {
                    message: format!("Delete failed: {e}"),
                    is_error: true,
                });
            }
        }
    });
}

pub fn spawn_fork_session(
    api: ApiClient,
    tx: mpsc::UnboundedSender<ActionResult>,
    source_id: SessionId,
    payload: Value,
) {
    tokio::spawn(async move {
        match api
            .post_json::<SessionSummary>(&format!("/api/sessions/{source_id}/fork"), &payload)
            .await
        {
            Ok(session) => {
                let toast = format!("Forked → \"{}\"", session.title);
                let _ = tx.send(ActionResult::SessionUpserted {
                    session,
                    select: true,
                    toast: Some(toast),
                });
            }
            Err(e) => {
                let _ = tx.send(ActionResult::Toast {
                    message: format!("Fork failed: {e}"),
                    is_error: true,
                });
            }
        }
    });
}

pub fn spawn_interrupt(
    api: ApiClient,
    tx: mpsc::UnboundedSender<ActionResult>,
    session_id: SessionId,
) {
    tokio::spawn(async move {
        match api
            .post_empty(&format!("/api/sessions/{session_id}/interrupt"))
            .await
        {
            Ok(()) => {
                let _ = tx.send(ActionResult::Toast {
                    message: "Sent interrupt".into(),
                    is_error: false,
                });
            }
            Err(e) => {
                let _ = tx.send(ActionResult::Toast {
                    message: format!("Interrupt failed: {e}"),
                    is_error: true,
                });
            }
        }
    });
}

pub fn spawn_hibernate(
    api: ApiClient,
    tx: mpsc::UnboundedSender<ActionResult>,
    session_id: SessionId,
) {
    tokio::spawn(async move {
        match api
            .post_empty_json::<SessionSummary>(&format!("/api/sessions/{session_id}/hibernate"))
            .await
        {
            Ok(session) => {
                let _ = tx.send(ActionResult::SessionUpserted {
                    session,
                    select: false,
                    toast: Some("Paused session".into()),
                });
            }
            Err(e) => {
                let _ = tx.send(ActionResult::Toast {
                    message: format!("Pause failed: {e}"),
                    is_error: true,
                });
            }
        }
    });
}

pub fn spawn_move_session(
    api: ApiClient,
    tx: mpsc::UnboundedSender<ActionResult>,
    session_id: SessionId,
    target_node: String,
) {
    tokio::spawn(async move {
        match api
            .post_json::<MigrationAck>(
                &format!("/api/sessions/{session_id}/move"),
                &json!({ "target_node": target_node }),
            )
            .await
        {
            Ok(ack) => {
                let _ = tx.send(ActionResult::Migrated { ack });
            }
            Err(e) => {
                let _ = tx.send(ActionResult::Toast {
                    message: format!("Move failed: {e}"),
                    is_error: true,
                });
            }
        }
    });
}

pub fn spawn_drain(
    api: ApiClient,
    tx: mpsc::UnboundedSender<ActionResult>,
    target_node: String,
) {
    tokio::spawn(async move {
        match api
            .post_json::<DrainReport>("/api/drain", &json!({ "target_node": target_node }))
            .await
        {
            Ok(report) => {
                let _ = tx.send(ActionResult::Drained { report });
            }
            Err(e) => {
                let _ = tx.send(ActionResult::Toast {
                    message: format!("Drain failed: {e}"),
                    is_error: true,
                });
            }
        }
    });
}

pub fn spawn_commit(
    api: ApiClient,
    tx: mpsc::UnboundedSender<ActionResult>,
    session_id: SessionId,
    message: String,
) {
    tokio::spawn(async move {
        match api
            .post_json::<WorkspaceCommitResult>(
                &format!("/api/sessions/{session_id}/commit"),
                &json!({ "message": message, "paths": [] }),
            )
            .await
        {
            Ok(result) => {
                let _ = tx.send(ActionResult::Committed { session_id, result });
            }
            Err(e) => {
                let _ = tx.send(ActionResult::Toast {
                    message: format!("Commit failed: {e}"),
                    is_error: true,
                });
            }
        }
    });
}

pub fn spawn_pull_back(
    api: ApiClient,
    tx: mpsc::UnboundedSender<ActionResult>,
    session_id: SessionId,
) {
    tokio::spawn(async move {
        let cwd = std::env::current_dir()
            .ok()
            .map(|p| p.display().to_string());
        let body = match cwd {
            Some(p) => json!({ "target_path": p }),
            None => json!({}),
        };
        match api
            .post_json::<WorkspacePullResult>(
                &format!("/api/sessions/{session_id}/pull-back"),
                &body,
            )
            .await
        {
            Ok(result) => {
                let _ = tx.send(ActionResult::Pulled { result });
            }
            Err(e) => {
                let _ = tx.send(ActionResult::Toast {
                    message: format!("Pull failed: {e}"),
                    is_error: true,
                });
            }
        }
    });
}

pub fn spawn_revert(
    api: ApiClient,
    tx: mpsc::UnboundedSender<ActionResult>,
    session_id: SessionId,
    path: Option<String>,
) {
    tokio::spawn(async move {
        let label = path.clone().unwrap_or_else(|| "all files".into());
        match api
            .post_no_content(
                &format!("/api/sessions/{session_id}/revert"),
                &json!({ "path": path }),
            )
            .await
        {
            Ok(()) => {
                let _ = tx.send(ActionResult::Reverted {
                    session_id,
                    toast: format!("Reverted {label}"),
                });
            }
            Err(e) => {
                let _ = tx.send(ActionResult::Toast {
                    message: format!("Revert failed: {e}"),
                    is_error: true,
                });
            }
        }
    });
}

pub fn spawn_open_tunnel(
    api: ApiClient,
    tx: mpsc::UnboundedSender<ActionResult>,
    node: String,
    port: u16,
) {
    tokio::spawn(async move {
        match api
            .post_json::<PortTunnelInfo>(
                "/api/tunnels",
                &json!({ "node": node, "remote_port": port }),
            )
            .await
        {
            Ok(info) => {
                let _ = tx.send(ActionResult::TunnelOpened { info });
            }
            Err(e) => {
                let _ = tx.send(ActionResult::Toast {
                    message: format!("Port forward failed: {e}"),
                    is_error: true,
                });
            }
        }
    });
}

pub fn spawn_load_fleet(
    api: ApiClient,
    tx: mpsc::UnboundedSender<ActionResult>,
    check_updates: bool,
) {
    tokio::spawn(async move {
        let peers = api.get_json::<Vec<PeerInfo>>("/api/peers").await.unwrap_or_default();
        let updates = if check_updates {
            api.post_empty_json::<Vec<DriverUpdateInfo>>("/api/drivers/updates")
                .await
                .unwrap_or_default()
        } else {
            api.get_json::<Vec<DriverUpdateInfo>>("/api/drivers/updates")
                .await
                .unwrap_or_default()
        };
        let tunnels = api
            .get_json::<Vec<PortTunnelInfo>>("/api/tunnels")
            .await
            .unwrap_or_default();
        let lan_val = api.get_json::<Value>("/api/lan/peers").await.ok();
        let lan_peers = lan_val
            .as_ref()
            .and_then(|v| v.get("peers").cloned())
            .and_then(|v| serde_json::from_value::<Vec<DiscoveredLanPeer>>(v).ok())
            .unwrap_or_default();
        let lan_pending = lan_val
            .as_ref()
            .and_then(|v| v.get("pending_requests").cloned())
            .and_then(|v| serde_json::from_value::<Vec<PendingLanPairRequest>>(v).ok())
            .unwrap_or_default();
        let _ = tx.send(ActionResult::FleetDataLoaded {
            peers,
            updates,
            tunnels,
            lan_peers,
            lan_pending,
        });
    });
}

pub fn spawn_refresh_drivers(
    api: ApiClient,
    tx: mpsc::UnboundedSender<ActionResult>,
    node_id: Option<String>,
) {
    tokio::spawn(async move {
        let body = match &node_id {
            Some(n) => json!({ "node_id": n }),
            None => json!({}),
        };
        match api
            .post_json::<Vec<DriverDescriptor>>("/api/drivers/refresh", &body)
            .await
        {
            Ok(drivers) => {
                let _ = tx.send(ActionResult::DriversRefreshed { node_id, drivers });
            }
            Err(e) => {
                let _ = tx.send(ActionResult::Toast {
                    message: format!("Refresh failed: {e}"),
                    is_error: true,
                });
            }
        }
    });
}

pub fn spawn_archive_session(
    api: ApiClient,
    tx: mpsc::UnboundedSender<ActionResult>,
    session_id: SessionId,
    archived: bool,
) {
    tokio::spawn(async move {
        match api
            .post_json::<SessionSummary>(
                &format!("/api/sessions/{session_id}/archive"),
                &json!({ "archived": archived }),
            )
            .await
        {
            Ok(session) => {
                let _ = tx.send(ActionResult::SessionArchived { session, archived });
            }
            Err(e) => {
                let _ = tx.send(ActionResult::Toast {
                    message: format!("Archive failed: {e}"),
                    is_error: true,
                });
            }
        }
    });
}

pub fn spawn_update_settings(
    api: ApiClient,
    tx: mpsc::UnboundedSender<ActionResult>,
    patch: Value,
) {
    tokio::spawn(async move {
        match api.patch_json::<UserSettings>("/api/settings", &patch).await {
            Ok(settings) => {
                let _ = tx.send(ActionResult::SettingsUpdated { settings });
            }
            Err(e) => {
                let _ = tx.send(ActionResult::Toast {
                    message: format!("Settings update failed: {e}"),
                    is_error: true,
                });
            }
        }
    });
}

pub fn spawn_approve_lan_pair(
    api: ApiClient,
    tx: mpsc::UnboundedSender<ActionResult>,
    request_id: String,
) {
    tokio::spawn(async move {
        match api
            .post_empty_json::<PeerInfo>(&format!("/api/lan/pair/{request_id}/approve"))
            .await
        {
            Ok(peer) => {
                let _ = tx.send(ActionResult::PeerPaired { peer });
            }
            Err(e) => {
                let _ = tx.send(ActionResult::Toast {
                    message: format!("LAN pair failed: {e}"),
                    is_error: true,
                });
            }
        }
    });
}

pub async fn ws_loop(
    base_url: String,
    auth_token: Option<String>,
    tx: mpsc::UnboundedSender<WsNotice>,
) {
    let ws_url = if let Some(rest) = base_url.strip_prefix("https://") {
        format!("wss://{rest}/ws")
    } else if let Some(rest) = base_url.strip_prefix("http://") {
        format!("ws://{rest}/ws")
    } else {
        format!("{base_url}/ws")
    };

    loop {
        let req_res = ws_url.as_str().into_client_request().map(|mut req| {
            if let Some(ref tok) = auth_token {
                if let Ok(val) = HeaderValue::from_str(&format!("Bearer {tok}")) {
                    req.headers_mut().insert(AUTHORIZATION, val);
                }
            }
            req
        });
        let Ok(req) = req_res else {
            tokio::time::sleep(Duration::from_secs(2)).await;
            continue;
        };

        if let Ok((stream, _)) = tokio_tungstenite::connect_async(req).await {
            let _ = tx.send(WsNotice::Connected);
            let (mut write, mut read) = stream.split();
            let sub_all = serde_json::to_string(&WsClientMessage::SubscribeAll).unwrap_or_default();
            let _ = write.send(WsMessage::Text(sub_all.into())).await;
            let ping = serde_json::to_string(&WsClientMessage::Ping).unwrap_or_default();
            let _ = write.send(WsMessage::Text(ping.into())).await;

            while let Some(Ok(msg)) = read.next().await {
                if let WsMessage::Text(txt) = msg {
                    if let Ok(server_msg) = serde_json::from_str::<WsServerMessage>(&txt) {
                        if tx.send(WsNotice::Message(server_msg)).is_err() {
                            return;
                        }
                    }
                }
            }
            let _ = tx.send(WsNotice::Disconnected);
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
    }
}
