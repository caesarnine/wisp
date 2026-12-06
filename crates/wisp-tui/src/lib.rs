use anyhow::{Context, Result};
use crossterm::event::{Event, EventStream, KeyCode, KeyEventKind, KeyModifiers};
use crossterm::terminal::{
    EnterAlternateScreen, LeaveAlternateScreen, disable_raw_mode, enable_raw_mode,
};
use crossterm::ExecutableCommand;
use futures_util::{SinkExt, StreamExt};
use ratatui::Terminal;
use ratatui::backend::CrosstermBackend;
use ratatui::layout::{Constraint, Direction, Layout, Rect};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Borders, Clear, List, ListItem, ListState, Paragraph, Wrap};
use std::collections::HashMap;
use std::io::stdout;
use std::time::Duration;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::header::{AUTHORIZATION, HeaderValue};
use wisp_proto::{
    ApprovalDecision, DeltaChannel, DrainReport, DriverHealth, EventKind, EventRecord,
    MigrationAck, NodeInfo, PeerInfo, PendingApproval, PortTunnelInfo, PromptMode, SessionId,
    SessionState, SessionSummary, WsClientMessage, WsServerMessage,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum InputMode {
    Normal,
    Insert,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SortMode {
    ByNode,
    ByThread,
    Recent,
}

struct MovePicker {
    is_drain: bool,
    peers: Vec<PeerInfo>,
    selected: usize,
}

struct App {
    base_url: String,
    http: reqwest::Client,
    auth_token: Option<String>,
    info: Option<NodeInfo>,
    peers: Vec<PeerInfo>,
    sessions: Vec<SessionSummary>,
    selected: usize,
    events: HashMap<SessionId, Vec<EventRecord>>,
    approvals: HashMap<SessionId, Vec<PendingApproval>>,
    input_mode: InputMode,
    prompt_mode: PromptMode,
    sort_mode: SortMode,
    input_buf: String,
    scroll_offset: u16,
    auto_follow: bool,
    connected: bool,
    status_msg: String,
    spawn_driver_idx: usize,
    spawn_peer_idx: usize,
    show_help: bool,
    move_picker: Option<MovePicker>,
}

impl App {
    fn new(base_url: String) -> Self {
        let auth_token = std::env::var("WISP_AUTH_TOKEN")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        Self {
            base_url: base_url.trim_end_matches('/').to_string(),
            http: reqwest::Client::new(),
            auth_token,
            info: None,
            peers: Vec::new(),
            sessions: Vec::new(),
            selected: 0,
            events: HashMap::new(),
            approvals: HashMap::new(),
            input_mode: InputMode::Normal,
            prompt_mode: PromptMode::FollowUp,
            sort_mode: SortMode::ByNode,
            input_buf: String::new(),
            scroll_offset: 0,
            auto_follow: true,
            connected: false,
            status_msg: "Connecting to wisp…".into(),
            spawn_driver_idx: 0,
            spawn_peer_idx: 0,
            show_help: false,
            move_picker: None,
        }
    }

    fn req_get(&self, path: &str) -> reqwest::RequestBuilder {
        let req = self.http.get(format!("{}{}", self.base_url, path));
        if let Some(ref tok) = self.auth_token {
            req.bearer_auth(tok)
        } else {
            req
        }
    }

    fn req_post(&self, path: &str) -> reqwest::RequestBuilder {
        let req = self.http.post(format!("{}{}", self.base_url, path));
        if let Some(ref tok) = self.auth_token {
            req.bearer_auth(tok)
        } else {
            req
        }
    }

    fn pick_default_driver_idx(&self) -> usize {
        let Some(ref info) = self.info else {
            return 0;
        };
        for preferred in ["claude", "codex", "pi", "acp"] {
            if let Some(idx) = info
                .drivers
                .iter()
                .position(|d| d.name == preferred && d.health == DriverHealth::Ready)
            {
                return idx;
            }
        }
        info.drivers
            .iter()
            .position(|d| d.name != "mock" && d.health == DriverHealth::Ready)
            .or_else(|| info.drivers.iter().position(|d| d.name == "mock"))
            .unwrap_or(0)
    }

    fn cycle_driver(&mut self) {
        let Some(ref info) = self.info else {
            return;
        };
        if info.drivers.is_empty() {
            return;
        }
        let eligible: Vec<usize> = info
            .drivers
            .iter()
            .enumerate()
            .filter(|(_, d)| d.health == DriverHealth::Ready || d.name == "mock")
            .map(|(i, _)| i)
            .collect();
        if eligible.is_empty() {
            self.spawn_driver_idx = (self.spawn_driver_idx + 1) % info.drivers.len();
        } else {
            let pos = eligible
                .iter()
                .position(|&i| i == self.spawn_driver_idx)
                .map(|p| (p + 1) % eligible.len())
                .unwrap_or(0);
            self.spawn_driver_idx = eligible[pos];
        }
        let drv = &info.drivers[self.spawn_driver_idx];
        let tag = if drv.name == "mock" {
            "demo"
        } else {
            "ready"
        };
        self.status_msg = format!("Next agent: {} ({tag})", drv.name);
    }

    fn remove_session(&mut self, session_id: &str) {
        self.sessions.retain(|s| s.session_id != session_id);
        self.events.remove(session_id);
        self.approvals.remove(session_id);
        if self.selected >= self.sessions.len() && !self.sessions.is_empty() {
            self.selected = self.sessions.len() - 1;
        }
    }

    fn active_session(&self) -> Option<&SessionSummary> {
        self.sessions.get(self.selected)
    }

    fn active_session_id(&self) -> Option<String> {
        self.active_session().map(|s| s.session_id.clone())
    }

    fn total_pending_approvals(&self) -> usize {
        self.sessions.iter().map(|s| s.pending_approvals).sum()
    }

    fn sort_sessions(&mut self) {
        let prev_active = self.active_session_id();
        let local_id = self
            .info
            .as_ref()
            .map(|i| i.node_id.clone())
            .unwrap_or_default();

        match self.sort_mode {
            SortMode::ByNode => {
                self.sessions.sort_by(|a, b| {
                    let a_local = a.owner_node == local_id;
                    let b_local = b.owner_node == local_id;
                    b_local
                        .cmp(&a_local)
                        .then_with(|| a.owner_name.cmp(&b.owner_name))
                        .then_with(|| b.pending_approvals.cmp(&a.pending_approvals))
                        .then_with(|| b.updated_at_ms.cmp(&a.updated_at_ms))
                });
            }
            SortMode::ByThread => {
                self.sessions.sort_by(|a, b| {
                    a.thread_id
                        .cmp(&b.thread_id)
                        .then_with(|| b.updated_at_ms.cmp(&a.updated_at_ms))
                });
            }
            SortMode::Recent => {
                self.sessions
                    .sort_by(|a, b| b.updated_at_ms.cmp(&a.updated_at_ms));
            }
        }

        if let Some(prev) = prev_active {
            if let Some(idx) = self.sessions.iter().position(|s| s.session_id == prev) {
                self.selected = idx;
            }
        }
        if self.selected >= self.sessions.len() && !self.sessions.is_empty() {
            self.selected = self.sessions.len() - 1;
        }
    }

    fn upsert_peer(&mut self, peer: PeerInfo) {
        if let Some(existing) = self
            .peers
            .iter_mut()
            .find(|p| p.endpoint_id == peer.endpoint_id)
        {
            *existing = peer;
        } else {
            self.peers.push(peer);
        }
        self.peers.sort_by(|a, b| {
            b.is_local
                .cmp(&a.is_local)
                .then_with(|| b.online.cmp(&a.online))
                .then_with(|| a.label.cmp(&b.label))
        });
        if self.spawn_peer_idx >= self.peers.len() {
            self.spawn_peer_idx = 0;
        }
    }

    fn upsert_session(&mut self, summary: SessionSummary) {
        if let Some(existing) = self
            .sessions
            .iter_mut()
            .find(|s| s.session_id == summary.session_id)
        {
            *existing = summary;
        } else {
            self.sessions.push(summary);
        }
        self.sort_sessions();
    }

    fn merge_events(&mut self, session_id: &str, incoming: Vec<EventRecord>) {
        let entry = self.events.entry(session_id.to_string()).or_default();
        for ev in incoming {
            if !entry.iter().any(|e| e.seq == ev.seq) {
                entry.push(ev);
            }
        }
        entry.sort_by_key(|e| e.seq);
    }

    async fn fetch_initial(&mut self) -> Result<()> {
        let info: NodeInfo = self
            .req_get("/api/info")
            .send()
            .await
            .context("could not reach wisp — start it with `wisp`")?
            .error_for_status()
            .context("wisp returned an error (if auth is enabled, set WISP_AUTH_TOKEN)")?
            .json()
            .await?;
        self.info = Some(info);
        self.spawn_driver_idx = self.pick_default_driver_idx();

        if let Ok(resp) = self.req_get("/api/peers").send().await {
            if let Ok(peers) = resp.json::<Vec<PeerInfo>>().await {
                self.peers.clear();
                for p in peers {
                    self.upsert_peer(p);
                }
            }
        }

        let sessions: Vec<SessionSummary> = self
            .req_get("/api/sessions")
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        self.sessions = sessions;
        self.sort_sessions();
        if let Some(sid) = self.active_session_id() {
            self.load_session_details(&sid).await?;
        }
        self.status_msg =
            "Ready · [i] prompt · [!] approval · [m] move · [D] drain laptop · [o] preview · [g] group · [?] help"
                .into();
        Ok(())
    }

    async fn load_session_details(&mut self, session_id: &str) -> Result<()> {
        let after_seq = self
            .events
            .get(session_id)
            .and_then(|v| v.last())
            .map(|e| e.seq)
            .unwrap_or(0);
        let events: Vec<EventRecord> = self
            .req_get(&format!(
                "/api/sessions/{session_id}/events?after_seq={after_seq}"
            ))
            .send()
            .await?
            .json()
            .await?;
        self.merge_events(session_id, events);

        let approvals: Vec<PendingApproval> = self
            .req_get(&format!("/api/sessions/{session_id}/approvals"))
            .send()
            .await?
            .json()
            .await?;
        self.approvals.insert(session_id.to_string(), approvals);
        Ok(())
    }

    async fn jump_next_attention(&mut self) {
        let urgent_indices: Vec<usize> = self
            .sessions
            .iter()
            .enumerate()
            .filter(|(_, s)| {
                s.pending_approvals > 0
                    || matches!(s.state, SessionState::WaitingApproval | SessionState::Failed)
            })
            .map(|(i, _)| i)
            .collect();
        if urgent_indices.is_empty() {
            self.status_msg = "All clear — no pending approvals across fleet".into();
            return;
        }
        let next_idx = urgent_indices
            .iter()
            .copied()
            .find(|&i| i > self.selected)
            .unwrap_or(urgent_indices[0]);
        self.selected = next_idx;
        self.auto_follow = true;
        if let Some(s) = self.active_session().cloned() {
            let _ = self.load_session_details(&s.session_id).await;
            self.status_msg = format!(
                "Jumped to @{} / {} ({} pending approval)",
                s.owner_name, s.title, s.pending_approvals
            );
        }
    }

    async fn spawn_session(&mut self) {
        let driver = self
            .info
            .as_ref()
            .and_then(|i| i.drivers.get(self.spawn_driver_idx))
            .map(|d| d.name.clone())
            .unwrap_or_else(|| "mock".into());
        let target_peer = self.peers.get(self.spawn_peer_idx).cloned();
        let node_id = target_peer.as_ref().map(|p| p.endpoint_id.clone());
        let node_label = target_peer
            .as_ref()
            .map(|p| p.label.clone())
            .unwrap_or_else(|| "local".into());

        let is_local = target_peer.as_ref().map(|p| p.is_local).unwrap_or(true);
        let ws_path = if is_local {
            std::env::current_dir()
                .map(|p| p.display().to_string())
                .unwrap_or_else(|_| ".".into())
        } else {
            ".".into()
        };
        let body = serde_json::json!({
            "node_id": node_id,
            "title": format!("{driver} on {node_label}"),
            "driver": driver,
            "workspace": { "path": ws_path },
            "initial_prompt": if driver == "mock" {
                Some("Inspect the workspace and summarize current status")
            } else {
                None::<&str>
            }
        });
        match self.req_post("/api/sessions").json(&body).send().await {
            Ok(resp) if resp.status().is_success() => {
                if let Ok(sum) = resp.json::<SessionSummary>().await {
                    let sid = sum.session_id.clone();
                    let owner = sum.owner_name.clone();
                    self.upsert_session(sum);
                    if let Some(idx) = self.sessions.iter().position(|s| s.session_id == sid) {
                        self.selected = idx;
                    }
                    let _ = self.load_session_details(&sid).await;
                    self.status_msg = format!("Started {sid} on @{owner} ({driver})");
                }
            }
            Ok(resp) => {
                self.status_msg = format!("Spawn failed: {}", extract_http_err(resp).await);
            }
            Err(e) => {
                self.status_msg = format!("Spawn error: {e}");
            }
        }
    }

    /// Resolve optional leading `@node/title` or `@node` prefix so operators can address any agent
    /// across any paired node directly from the TUI composer.
    fn resolve_at_target(&self, raw: &str) -> Option<(String, String, String)> {
        let rest = raw.strip_prefix('@')?;
        let mut parts = rest.splitn(2, char::is_whitespace);
        let token = parts.next()?.trim().to_lowercase();
        let body = parts.next()?.trim().to_string();
        if token.is_empty() || body.is_empty() {
            return None;
        }

        if let Some((node_q, title_q)) = token.split_once('/') {
            if let Some(s) = self.sessions.iter().find(|s| {
                let owner = s.owner_name.to_lowercase();
                let slug = s.title.to_lowercase().replace(' ', "-");
                owner.starts_with(node_q)
                    && (slug.contains(title_q)
                        || s.title.to_lowercase().contains(title_q)
                        || s.session_id.to_lowercase().starts_with(title_q))
            }) {
                return Some((
                    s.session_id.clone(),
                    format!("@{} / {}", s.owner_name, s.title),
                    body,
                ));
            }
        }

        if let Some(s) = self.sessions.iter().find(|s| {
            s.session_id.to_lowercase() == token
                || s.title.to_lowercase().replace(' ', "-") == token
        }) {
            return Some((
                s.session_id.clone(),
                format!("@{} / {}", s.owner_name, s.title),
                body,
            ));
        }

        // Match by peer label -> most recent session on that node
        if let Some(peer) = self
            .peers
            .iter()
            .find(|p| p.label.to_lowercase() == token || p.endpoint_id.to_lowercase().starts_with(&token))
        {
            if let Some(s) = self
                .sessions
                .iter()
                .filter(|s| s.owner_node == peer.endpoint_id)
                .max_by_key(|s| s.updated_at_ms)
            {
                return Some((
                    s.session_id.clone(),
                    format!("@{} / {}", peer.label, s.title),
                    body,
                ));
            }
        }

        None
    }

    async fn send_prompt(&mut self) {
        let raw = self.input_buf.trim().to_string();
        if raw.is_empty() {
            return;
        }

        let (target_sid, routed_label, text) = if let Some((sid, lbl, body)) = self.resolve_at_target(&raw) {
            (sid, Some(lbl), body)
        } else {
            let Some(sid) = self.active_session_id() else {
                self.status_msg = "No session selected — press [n] to spawn one".into();
                return;
            };
            (sid, None, raw)
        };

        self.input_buf.clear();
        let body = serde_json::json!({
            "text": text,
            "mode": self.prompt_mode,
            "source": "tui",
        });
        match self
            .req_post(&format!("/api/sessions/{target_sid}/prompt"))
            .json(&body)
            .send()
            .await
        {
            Ok(r) if r.status().is_success() => {
                self.auto_follow = true;
                if let Some(lbl) = routed_label {
                    self.status_msg = format!("Routed prompt → {lbl} ({:?})", self.prompt_mode);
                } else {
                    self.status_msg = format!("Prompt sent ({:?})", self.prompt_mode);
                }
            }
            Ok(r) => {
                self.status_msg = format!("Send failed: {}", extract_http_err(r).await);
            }
            Err(e) => {
                self.status_msg = format!("Send error: {e}");
            }
        }
    }

    async fn resolve_first_approval(&mut self, decision: ApprovalDecision) {
        let Some(sid) = self.active_session_id() else {
            return;
        };
        let Some(apr) = self.approvals.get(&sid).and_then(|v| v.first()).cloned() else {
            self.status_msg = "No pending approvals on this session".into();
            return;
        };
        let body = serde_json::json!({
            "decision": decision,
            "resolved_by": "wisp-tui",
        });
        match self
            .req_post(&format!(
                "/api/sessions/{sid}/approvals/{}",
                apr.approval_id
            ))
            .json(&body)
            .send()
            .await
        {
            Ok(r) if r.status().is_success() => {
                let _ = self.load_session_details(&sid).await;
                self.status_msg = format!("Resolved approval {}", apr.approval_id);
            }
            Ok(r) => {
                let _ = self.load_session_details(&sid).await;
                self.status_msg = format!("Approval error: {}", extract_http_err(r).await);
            }
            Err(e) => {
                self.status_msg = format!("Approval error: {e}");
            }
        }
    }

    fn open_move_picker(&mut self, is_drain: bool) {
        let exclude_node = if is_drain {
            self.info
                .as_ref()
                .map(|i| i.node_id.clone())
                .unwrap_or_default()
        } else {
            let Some(active) = self.active_session() else {
                self.status_msg = "No session selected to hand off".into();
                return;
            };
            active.owner_node.clone()
        };

        let candidates: Vec<PeerInfo> = self
            .peers
            .iter()
            .filter(|p| p.endpoint_id != exclude_node && (p.is_local || p.online))
            .cloned()
            .collect();

        if candidates.is_empty() {
            self.status_msg = "No other online paired machine available".into();
            return;
        }
        self.move_picker = Some(MovePicker {
            is_drain,
            peers: candidates,
            selected: 0,
        });
    }

    async fn confirm_move_picker(&mut self) {
        let Some(picker) = self.move_picker.take() else {
            return;
        };
        let Some(dest) = picker.peers.get(picker.selected).cloned() else {
            return;
        };

        if picker.is_drain {
            self.status_msg = format!("Moving all local sessions → @{}…", dest.label);
            match self
                .req_post("/api/drain")
                .json(&serde_json::json!({ "target_node": dest.endpoint_id }))
                .send()
                .await
            {
                Ok(r) if r.status().is_success() => {
                    if let Ok(report) = r.json::<DrainReport>().await {
                        if report.failed.is_empty() {
                            self.status_msg = format!(
                                "Moved {} session(s) → @{}. Safe to close your laptop.",
                                report.moved.len(),
                                report.target_node_name
                            );
                        } else {
                            self.status_msg = format!(
                                "Moved {} session(s), {} failed.",
                                report.moved.len(),
                                report.failed.len()
                            );
                        }
                    }
                }
                Ok(r) => self.status_msg = format!("Drain failed: {}", extract_http_err(r).await),
                Err(e) => self.status_msg = format!("Drain error: {e}"),
            }
            return;
        }

        let Some(active) = self.active_session().cloned() else {
            return;
        };
        self.status_msg = format!("Moving {} → @{}…", active.title, dest.label);
        match self
            .req_post(&format!("/api/sessions/{}/move", active.session_id))
            .json(&serde_json::json!({ "target_node": dest.endpoint_id }))
            .send()
            .await
        {
            Ok(r) if r.status().is_success() => {
                if let Ok(ack) = r.json::<MigrationAck>().await {
                    let _ = self.load_session_details(&ack.session_id).await;
                    let mode = if ack.tier1_teleported {
                        "full context"
                    } else {
                        "transcript"
                    };
                    self.status_msg = format!(
                        "Moved {} → @{} ({mode})",
                        active.title, ack.target_node_name
                    );
                }
            }
            Ok(r) => self.status_msg = format!("Move failed: {}", extract_http_err(r).await),
            Err(e) => self.status_msg = format!("Move error: {e}"),
        }
    }

    async fn open_active_port_tunnel(&mut self) {
        let Some(active) = self.active_session().cloned() else {
            return;
        };
        let port = self
            .events
            .get(&active.session_id)
            .and_then(|evs| {
                evs.iter().rev().find_map(|ev| match &ev.kind {
                    EventKind::PortExposed { port, .. } => Some(*port),
                    _ => None,
                })
            });
        let Some(remote_port) = port else {
            self.status_msg =
                "No exposed port in this session yet (use `wisp forward <node> <port>`)".into();
            return;
        };
        match self
            .req_post("/api/tunnels")
            .json(&serde_json::json!({
                "node": active.owner_node,
                "remote_port": remote_port,
                "label": format!("tui@{}", active.owner_name),
            }))
            .send()
            .await
        {
            Ok(r) if r.status().is_success() => {
                if let Ok(info) = r.json::<PortTunnelInfo>().await {
                    self.status_msg = format!(
                        "Preview active: {} -> @{}:{} ({}{})",
                        info.local_url,
                        info.node_name,
                        info.remote_port,
                        self.base_url,
                        info.preview_path
                    );
                }
            }
            Ok(r) => self.status_msg = format!("Preview failed: {}", extract_http_err(r).await),
            Err(e) => self.status_msg = format!("Preview error: {e}"),
        }
    }

    async fn hibernate_active(&mut self) {
        let Some(sid) = self.active_session_id() else {
            return;
        };
        match self
            .req_post(&format!("/api/sessions/{sid}/hibernate"))
            .send()
            .await
        {
            Ok(r) if r.status().is_success() => {
                self.status_msg = format!("Paused {sid}");
            }
            Ok(r) => self.status_msg = format!("Pause failed: {}", extract_http_err(r).await),
            Err(e) => self.status_msg = format!("Pause error: {e}"),
        }
    }

    async fn interrupt_active(&mut self) {
        let Some(sid) = self.active_session_id() else {
            return;
        };
        let _ = self
            .req_post(&format!("/api/sessions/{sid}/interrupt"))
            .send()
            .await;
        self.status_msg = format!("Stopping response on {sid}…");
    }

    async fn fork_active(&mut self) {
        let Some(sid) = self.active_session_id() else {
            return;
        };
        match self
            .req_post(&format!("/api/sessions/{sid}/fork"))
            .json(&serde_json::json!({}))
            .send()
            .await
        {
            Ok(r) if r.status().is_success() => {
                if let Ok(forked) = r.json::<SessionSummary>().await {
                    let new_id = forked.session_id.clone();
                    self.upsert_session(forked);
                    if let Some(idx) = self.sessions.iter().position(|s| s.session_id == new_id) {
                        self.selected = idx;
                    }
                    let _ = self.load_session_details(&new_id).await;
                    self.status_msg = format!("Forked into {new_id}");
                }
            }
            Ok(r) => self.status_msg = format!("Fork failed: {}", extract_http_err(r).await),
            Err(e) => self.status_msg = format!("Fork error: {e}"),
        }
    }
}

async fn extract_http_err(resp: reqwest::Response) -> String {
    let status = resp.status();
    let body = resp.text().await.unwrap_or_default();
    if let Ok(val) = serde_json::from_str::<serde_json::Value>(&body) {
        if let Some(msg) = val.get("error").and_then(|v| v.as_str()) {
            if !msg.trim().is_empty() {
                return msg.trim().to_string();
            }
        }
    }
    format!("HTTP {status}")
}

pub async fn run_tui(daemon_url: String) -> Result<()> {
    let mut app = App::new(daemon_url.clone());
    app.fetch_initial().await?;

    let (ws_tx, mut ws_rx) = mpsc::channel::<Option<WsServerMessage>>(512);
    spawn_ws_listener(daemon_url, app.auth_token.clone(), ws_tx);

    enable_raw_mode()?;
    let mut out = stdout();
    out.execute(EnterAlternateScreen)?;
    let backend = CrosstermBackend::new(out);
    let mut terminal = Terminal::new(backend)?;

    let res = run_event_loop(&mut terminal, &mut app, &mut ws_rx).await;

    disable_raw_mode()?;
    terminal.backend_mut().execute(LeaveAlternateScreen)?;
    terminal.show_cursor()?;
    res
}

fn spawn_ws_listener(
    base_url: String,
    auth_token: Option<String>,
    tx: mpsc::Sender<Option<WsServerMessage>>,
) {
    let ws_url = base_url
        .trim_end_matches('/')
        .replacen("http://", "ws://", 1)
        .replacen("https://", "wss://", 1)
        + "/ws";

    tokio::spawn(async move {
        loop {
            let req = ws_url.as_str().into_client_request().map(|mut r| {
                if let Some(ref tok) = auth_token {
                    if let Ok(hv) = HeaderValue::from_str(&format!("Bearer {tok}")) {
                        r.headers_mut().insert(AUTHORIZATION, hv);
                    }
                }
                r
            });
            let conn = match req {
                Ok(r) => tokio_tungstenite::connect_async(r).await,
                Err(_) => break,
            };
            match conn {
                Ok((stream, _)) => {
                    let (mut write, mut read) = stream.split();
                    let sub = serde_json::to_string(&WsClientMessage::SubscribeAll).unwrap();
                    let _ = write.send(WsMessage::Text(sub.into())).await;
                    let _ = tx.send(Some(WsServerMessage::Pong)).await;

                    while let Some(msg) = read.next().await {
                        match msg {
                            Ok(WsMessage::Text(txt)) => {
                                if let Ok(frame) = serde_json::from_str::<WsServerMessage>(&txt) {
                                    if tx.send(Some(frame)).await.is_err() {
                                        return;
                                    }
                                }
                            }
                            Ok(WsMessage::Close(_)) | Err(_) => break,
                            _ => {}
                        }
                    }
                    let _ = tx.send(None).await;
                }
                Err(_) => {
                    let _ = tx.send(None).await;
                }
            }
            tokio::time::sleep(Duration::from_secs(2)).await;
        }
    });
}

async fn run_event_loop(
    terminal: &mut Terminal<CrosstermBackend<std::io::Stdout>>,
    app: &mut App,
    ws_rx: &mut mpsc::Receiver<Option<WsServerMessage>>,
) -> Result<()> {
    let mut term_events = EventStream::new();
    let mut tick = tokio::time::interval(Duration::from_millis(80));

    loop {
        terminal.draw(|f| draw_ui(f, app))?;

        tokio::select! {
            _ = tick.tick() => {}
            ws_item = ws_rx.recv() => {
                match ws_item {
                    Some(Some(WsServerMessage::Pong)) => {
                        app.connected = true;
                    }
                    Some(Some(WsServerMessage::PeerUpdated { peer })) => {
                        app.connected = true;
                        app.upsert_peer(peer);
                    }
                    Some(Some(WsServerMessage::SessionUpdated { session })) => {
                        app.connected = true;
                        app.upsert_session(session);
                    }
                    Some(Some(WsServerMessage::SessionDeleted { session_id })) => {
                        app.connected = true;
                        app.remove_session(&session_id);
                    }
                    Some(Some(WsServerMessage::Event { event })) => {
                        app.connected = true;
                        let sid = event.session_id.clone();
                        let refresh_apr = matches!(
                            event.kind,
                            EventKind::ApprovalRequested { .. } | EventKind::ApprovalResolved { .. }
                        );
                        app.merge_events(&sid, vec![event]);
                        if refresh_apr {
                            let _ = app.load_session_details(&sid).await;
                        }
                    }
                    Some(None) => {
                        app.connected = false;
                    }
                    _ => {}
                }
            }
            ev = term_events.next() => {
                let Some(Ok(ev)) = ev else { break; };
                if let Event::Key(key) = ev {
                    if key.kind != KeyEventKind::Press {
                        continue;
                    }
                    if key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Char('c') {
                        break;
                    }
                    if app.show_help {
                        match key.code {
                            KeyCode::Esc | KeyCode::Char('?') | KeyCode::Char('q') => {
                                app.show_help = false;
                            }
                            _ => {}
                        }
                        continue;
                    }
                    if let Some(picker) = app.move_picker.as_mut() {
                        match key.code {
                            KeyCode::Esc | KeyCode::Char('q') => {
                                app.move_picker = None;
                            }
                            KeyCode::Char('j') | KeyCode::Down => {
                                if !picker.peers.is_empty() {
                                    picker.selected = (picker.selected + 1) % picker.peers.len();
                                }
                            }
                            KeyCode::Char('k') | KeyCode::Up => {
                                if !picker.peers.is_empty() {
                                    picker.selected = (picker.selected + picker.peers.len() - 1)
                                        % picker.peers.len();
                                }
                            }
                            KeyCode::Enter => {
                                app.confirm_move_picker().await;
                            }
                            _ => {}
                        }
                        continue;
                    }
                    match app.input_mode {
                        InputMode::Normal => match key.code {
                            KeyCode::Char('q') => break,
                            KeyCode::Char('?') => app.show_help = true,
                            KeyCode::Char('j') | KeyCode::Down => {
                                if !app.sessions.is_empty() {
                                    app.selected = (app.selected + 1).min(app.sessions.len() - 1);
                                    app.auto_follow = true;
                                    if let Some(sid) = app.active_session_id() {
                                        let _ = app.load_session_details(&sid).await;
                                    }
                                }
                            }
                            KeyCode::Char('k') | KeyCode::Up => {
                                if !app.sessions.is_empty() {
                                    app.selected = app.selected.saturating_sub(1);
                                    app.auto_follow = true;
                                    if let Some(sid) = app.active_session_id() {
                                        let _ = app.load_session_details(&sid).await;
                                    }
                                }
                            }
                            KeyCode::Char('!') => app.jump_next_attention().await,
                            KeyCode::Char('g') => {
                                app.sort_mode = match app.sort_mode {
                                    SortMode::ByNode => SortMode::ByThread,
                                    SortMode::ByThread => SortMode::Recent,
                                    SortMode::Recent => SortMode::ByNode,
                                };
                                app.sort_sessions();
                                app.status_msg = format!(
                                    "Session grouping: {}",
                                    match app.sort_mode {
                                        SortMode::ByNode => "By Node",
                                        SortMode::ByThread => "By Thread",
                                        SortMode::Recent => "Recent",
                                    }
                                );
                            }
                            KeyCode::Char('p') => {
                                if !app.peers.is_empty() {
                                    app.spawn_peer_idx = (app.spawn_peer_idx + 1) % app.peers.len();
                                    let p = &app.peers[app.spawn_peer_idx];
                                    let st = if p.is_local { "local" } else if p.online { "online" } else { "offline" };
                                    app.status_msg = format!("Next spawn target node: @{} ({st})", p.label);
                                }
                            }
                            KeyCode::Char('i') => {
                                app.input_mode = InputMode::Insert;
                            }
                            KeyCode::Tab => {
                                app.prompt_mode = match app.prompt_mode {
                                    PromptMode::FollowUp => PromptMode::Steer,
                                    PromptMode::Steer => PromptMode::FollowUp,
                                };
                            }
                            KeyCode::Char('n') => app.spawn_session().await,
                            KeyCode::Char('N') => app.cycle_driver(),
                            KeyCode::Char('m') => app.open_move_picker(false),
                            KeyCode::Char('D') => app.open_move_picker(true),
                            KeyCode::Char('o') => app.open_active_port_tunnel().await,
                            KeyCode::Char('a') => app.resolve_first_approval(ApprovalDecision::AllowOnce).await,
                            KeyCode::Char('A') => app.resolve_first_approval(ApprovalDecision::AllowSession).await,
                            KeyCode::Char('d') => app.resolve_first_approval(ApprovalDecision::Deny { reason: Some("Denied in TUI".into()) }).await,
                            KeyCode::Char('h') => app.hibernate_active().await,
                            KeyCode::Char('x') => app.interrupt_active().await,
                            KeyCode::Char('f') => app.fork_active().await,
                            KeyCode::PageUp => {
                                app.auto_follow = false;
                                app.scroll_offset = app.scroll_offset.saturating_sub(6);
                            }
                            KeyCode::PageDown => {
                                app.scroll_offset = app.scroll_offset.saturating_add(6);
                            }
                            _ => {}
                        },
                        InputMode::Insert => match key.code {
                            KeyCode::Esc => {
                                app.input_mode = InputMode::Normal;
                            }
                            KeyCode::Tab => {
                                app.prompt_mode = match app.prompt_mode {
                                    PromptMode::FollowUp => PromptMode::Steer,
                                    PromptMode::Steer => PromptMode::FollowUp,
                                };
                            }
                            KeyCode::Enter => {
                                app.send_prompt().await;
                                app.input_mode = InputMode::Normal;
                            }
                            KeyCode::Backspace => {
                                app.input_buf.pop();
                            }
                            KeyCode::Char(c) => {
                                app.input_buf.push(c);
                            }
                            _ => {}
                        },
                    }
                }
            }
        }
    }

    Ok(())
}

fn draw_ui(f: &mut ratatui::Frame<'_>, app: &mut App) {
    let root = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Length(1),
            Constraint::Min(8),
            Constraint::Length(1),
        ])
        .split(f.area());

    // Header
    let node_label = app
        .info
        .as_ref()
        .map(|i| i.node_name.as_str())
        .unwrap_or("local");
    let online_peers = app.peers.iter().filter(|p| p.is_local || p.online).count();
    let total_peers = app.peers.len().max(1);
    let conn_span = if app.connected {
        Span::styled(
            format!(" ● live ({online_peers}/{total_peers} nodes) "),
            Style::default().fg(Color::Green),
        )
    } else {
        Span::styled(" ○ reconnecting ", Style::default().fg(Color::Yellow))
    };
    let pending_total = app.total_pending_approvals();
    let mut header_spans = vec![
        Span::styled(
            " wisp ",
            Style::default()
                .fg(Color::Black)
                .bg(Color::White)
                .add_modifier(Modifier::BOLD),
        ),
        Span::raw(format!(" @{node_label} ")),
        conn_span,
    ];
    if pending_total > 0 {
        header_spans.push(Span::styled(
            format!(" [!{pending_total} approval · press !] "),
            Style::default()
                .fg(Color::Black)
                .bg(Color::Yellow)
                .add_modifier(Modifier::BOLD),
        ));
    }
    header_spans.push(Span::styled(
        "  [i] prompt  [m] hand off  [D] drain  [o] tunnel  [g] group  [?] help  [q] quit",
        Style::default().fg(Color::DarkGray),
    ));
    f.render_widget(Paragraph::new(Line::from(header_spans)), root[0]);

    // Body split: Sessions sidebar | Main timeline + approvals + composer
    let cols = Layout::default()
        .direction(Direction::Horizontal)
        .constraints([Constraint::Length(36), Constraint::Min(40)])
        .split(root[1]);

    let items: Vec<ListItem> = app
        .sessions
        .iter()
        .map(|s| {
            let color = match s.state {
                SessionState::Running => Color::Green,
                SessionState::WaitingApproval => Color::Yellow,
                SessionState::Idle => Color::Cyan,
                SessionState::Failed => Color::Red,
                _ => Color::DarkGray,
            };
            let apr = if s.pending_approvals > 0 {
                format!(" [!{}]", s.pending_approvals)
            } else {
                String::new()
            };
            let owner = if s.owner_name.is_empty() {
                "local"
            } else {
                s.owner_name.as_str()
            };
            let thread_prefix = if app.sort_mode == SortMode::ByThread {
                format!("{} · ", &s.thread_id[..s.thread_id.len().min(8)])
            } else {
                String::new()
            };
            ListItem::new(vec![
                Line::from(vec![
                    Span::styled("● ", Style::default().fg(color)),
                    Span::styled(&s.title, Style::default().add_modifier(Modifier::BOLD)),
                    Span::styled(apr, Style::default().fg(Color::Yellow)),
                ]),
                Line::from(Span::styled(
                    format!(
                        "  {thread_prefix}@{} · {} · {} · #{}",
                        owner,
                        s.driver,
                        s.state.as_str(),
                        s.last_seq
                    ),
                    Style::default().fg(Color::DarkGray),
                )),
            ])
        })
        .collect();

    let mut list_state = ListState::default();
    if !app.sessions.is_empty() {
        list_state.select(Some(app.selected));
    }
    let sort_tag = match app.sort_mode {
        SortMode::ByNode => "By Node",
        SortMode::ByThread => "By Thread",
        SortMode::Recent => "Recent",
    };
    let session_list = List::new(items)
        .block(
            Block::default()
                .title(format!(" Fleet ({}) · {sort_tag} ", app.sessions.len()))
                .borders(Borders::ALL),
        )
        .highlight_style(
            Style::default()
                .bg(Color::DarkGray)
                .add_modifier(Modifier::BOLD),
        );
    f.render_stateful_widget(session_list, cols[0], &mut list_state);

    // Right column — dynamic wrapped height for Approval Dock so commands never clip
    let active_approvals = app
        .active_session_id()
        .and_then(|id| app.approvals.get(&id))
        .cloned()
        .unwrap_or_default();
    let (apr_lines, approval_height) = if let Some(apr) = active_approvals.first() {
        let cmd_line = apr
            .args
            .get("command")
            .or_else(|| apr.args.get("cmd"))
            .and_then(|v| v.as_str())
            .map(|c| format!(" $ {c}"))
            .unwrap_or_else(|| format!(" args: {}", apr.args));
        let inner_w = cols[1].width.saturating_sub(4).max(20) as usize;
        let wrapped_rows = (cmd_line.chars().count() / inner_w).saturating_add(1).min(5) as u16;
        let lines = vec![
            Line::from(vec![
                Span::styled(
                    format!(" APPROVAL · {} ", apr.tool),
                    Style::default()
                        .fg(Color::Black)
                        .bg(Color::Yellow)
                        .add_modifier(Modifier::BOLD),
                ),
                Span::raw(format!("  {}", apr.summary)),
            ]),
            Line::from(Span::styled(cmd_line, Style::default().fg(Color::White))),
            Line::from(Span::styled(
                " [a] Allow Once   [A] Allow Session   [d] Deny",
                Style::default()
                    .fg(Color::Yellow)
                    .add_modifier(Modifier::BOLD),
            )),
        ];
        let h = (4 + wrapped_rows).min(10);
        (Some(lines), h)
    } else {
        (None, 0)
    };

    let right = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Min(6),
            Constraint::Length(approval_height),
            Constraint::Length(3),
        ])
        .split(cols[1]);

    // Timeline rendering
    let mut lines: Vec<Line> = Vec::new();
    let title = if let Some(s) = app.active_session() {
        let events = app
            .events
            .get(&s.session_id)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        build_timeline_lines(events, &mut lines);
        let owner = if s.owner_name.is_empty() {
            "local"
        } else {
            s.owner_name.as_str()
        };
        format!(
            " {} [@{} · {} · {} · g{} · #{}] ",
            s.title,
            owner,
            s.driver,
            s.state.as_str(),
            s.generation,
            s.last_seq
        )
    } else {
        lines.push(Line::from(
            "No sessions yet. Press [p] to pick a node and [n] to spawn a session.",
        ));
        " Timeline ".to_string()
    };

    let visible_height = right[0].height.saturating_sub(2) as usize;
    let total_lines = lines.len();
    if app.auto_follow {
        app.scroll_offset = total_lines.saturating_sub(visible_height) as u16;
    }

    let timeline = Paragraph::new(lines)
        .block(Block::default().title(title).borders(Borders::ALL))
        .wrap(Wrap { trim: false })
        .scroll((app.scroll_offset, 0));
    f.render_widget(timeline, right[0]);

    // Pending approval bar (wrapped so shell commands are never clipped)
    if let Some(lines) = apr_lines {
        let apr_widget = Paragraph::new(lines)
            .wrap(Wrap { trim: false })
            .block(
                Block::default()
                    .borders(Borders::ALL)
                    .border_style(Style::default().fg(Color::Yellow)),
            );
        f.render_widget(apr_widget, right[1]);
    }

    // Composer
    let mode_tag = match app.prompt_mode {
        PromptMode::FollowUp => "Follow-Up",
        PromptMode::Steer => "Steer",
    };
    let input_title = match app.input_mode {
        InputMode::Insert => {
            format!(" INSERT ({mode_tag}) · prefix @node/agent to route · [Enter] send · [Tab] mode · [Esc] normal ")
        }
        InputMode::Normal => {
            format!(" Prompt ({mode_tag}) · [i] type (or @node/agent msg) · [Tab] mode ")
        }
    };
    let border_style = match app.input_mode {
        InputMode::Insert => Style::default().fg(Color::Green),
        InputMode::Normal => Style::default(),
    };
    let composer = Paragraph::new(app.input_buf.as_str()).block(
        Block::default()
            .title(input_title)
            .borders(Borders::ALL)
            .border_style(border_style),
    );
    f.render_widget(composer, right[2]);

    // Status bar
    let footer = Paragraph::new(Line::from(Span::styled(
        format!(" {}", app.status_msg),
        Style::default().fg(Color::Gray),
    )));
    f.render_widget(footer, root[2]);

    // Interactive Move / Drain target picker modal
    if let Some(ref picker) = app.move_picker {
        let area = centered_rect(56, 42, f.area());
        f.render_widget(Clear, area);
        let modal_title = if picker.is_drain {
            " Hand Off All Local Sessions (Shut Laptop) · [Enter] confirm · [Esc] cancel "
        } else {
            " Hand Off Active Session · [Enter] confirm · [Esc] cancel "
        };
        let peer_items: Vec<ListItem> = picker
            .peers
            .iter()
            .map(|p| {
                let st = if p.is_local { "local" } else { "online" };
                let drv = p
                    .drivers
                    .iter()
                    .filter(|d| d.available)
                    .map(|d| d.name.as_str())
                    .collect::<Vec<_>>()
                    .join(", ");
                ListItem::new(format!(" @{} ({st}) · drivers: {drv}", p.label))
            })
            .collect();
        let mut pstate = ListState::default();
        pstate.select(Some(picker.selected));
        let widget = List::new(peer_items)
            .block(
                Block::default()
                    .title(modal_title)
                    .borders(Borders::ALL)
                    .border_style(Style::default().fg(Color::Cyan)),
            )
            .highlight_style(
                Style::default()
                    .bg(Color::DarkGray)
                    .add_modifier(Modifier::BOLD),
            );
        f.render_stateful_widget(widget, area, &mut pstate);
    }

    // [?] Keybinding cheatsheet overlay
    if app.show_help {
        let area = centered_rect(64, 62, f.area());
        f.render_widget(Clear, area);
        let help_lines = vec![
            Line::from(Span::styled(" Navigation & Fleet", Style::default().add_modifier(Modifier::BOLD))),
            Line::from("  j / k or ↑ / ↓     Select session"),
            Line::from("  !                  Jump to next pending approval across fleet"),
            Line::from("  g                  Cycle grouping (By Node → By Thread → Recent)"),
            Line::from("  PageUp / PageDown  Scroll timeline"),
            Line::from(""),
            Line::from(Span::styled(" Actions & Hand Off", Style::default().add_modifier(Modifier::BOLD))),
            Line::from("  i                  Compose prompt (prefix @node/agent to route)"),
            Line::from("  Tab                Toggle Follow-Up vs Steer"),
            Line::from("  a / A / d          Allow Once / Allow Session / Deny approval"),
            Line::from("  m                  Hand off active session (opens target picker)"),
            Line::from("  D                  Hand off ALL local sessions (shut laptop)"),
            Line::from("  o                  Open preview for exposed port"),
            Line::from("  p / N / n          Cycle machine / agent / start session"),
            Line::from("  f / h / x          Fork / Pause / Stop active turn"),
            Line::from("  ? / Esc / q        Toggle help / close modal / quit"),
        ];
        let help = Paragraph::new(help_lines)
            .wrap(Wrap { trim: false })
            .block(
                Block::default()
                    .title(" wisp-tui Keyboard Shortcuts · [Esc / ?] close ")
                    .borders(Borders::ALL)
                    .border_style(Style::default().fg(Color::White)),
            );
        f.render_widget(help, area);
    }
}

fn centered_rect(percent_x: u16, percent_y: u16, r: Rect) -> Rect {
    let vert = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Percentage((100 - percent_y) / 2),
            Constraint::Percentage(percent_y),
            Constraint::Percentage((100 - percent_y) / 2),
        ])
        .split(r);
    Layout::default()
        .direction(Direction::Horizontal)
        .constraints([
            Constraint::Percentage((100 - percent_x) / 2),
            Constraint::Percentage(percent_x),
            Constraint::Percentage((100 - percent_x) / 2),
        ])
        .split(vert[1])[1]
}

fn build_timeline_lines(events: &[EventRecord], out: &mut Vec<Line<'static>>) {
    let mut active_turn: Option<String> = None;
    let mut reasoning_buf = String::new();
    let mut assistant_buf = String::new();

    let flush_turn = |out: &mut Vec<Line<'static>>, r: &mut String, a: &mut String| {
        if !r.is_empty() {
            out.push(Line::from(Span::styled(
                format!("  [thinking] {}", r.trim()),
                Style::default().fg(Color::DarkGray),
            )));
            r.clear();
        }
        if !a.is_empty() {
            for line in a.lines() {
                out.push(Line::from(format!("  {line}")));
            }
            out.push(Line::from(""));
            a.clear();
        }
    };

    for ev in events {
        match &ev.kind {
            EventKind::MessageDelta {
                turn_id,
                channel,
                text,
            } => {
                if active_turn.as_deref() != Some(turn_id.as_str()) {
                    flush_turn(out, &mut reasoning_buf, &mut assistant_buf);
                    active_turn = Some(turn_id.clone());
                    out.push(Line::from(Span::styled(
                        format!("agent (#{})", ev.seq),
                        Style::default()
                            .fg(Color::Green)
                            .add_modifier(Modifier::BOLD),
                    )));
                }
                match channel {
                    DeltaChannel::Reasoning => reasoning_buf.push_str(text),
                    DeltaChannel::Assistant => assistant_buf.push_str(text),
                }
            }
            EventKind::TurnCompleted { stop_reason, .. } => {
                flush_turn(out, &mut reasoning_buf, &mut assistant_buf);
                active_turn = None;
                out.push(Line::from(Span::styled(
                    format!("  ── turn complete ({stop_reason}) ──"),
                    Style::default().fg(Color::DarkGray),
                )));
            }
            other => {
                flush_turn(out, &mut reasoning_buf, &mut assistant_buf);
                active_turn = None;
                match other {
                    EventKind::PromptAccepted {
                        source, text, mode, ..
                    } => {
                        out.push(Line::from(Span::styled(
                            format!("{} [{:?}] (#{})", source.label, mode, ev.seq),
                            Style::default()
                                .fg(Color::Cyan)
                                .add_modifier(Modifier::BOLD),
                        )));
                        out.push(Line::from(format!("  {text}")));
                        out.push(Line::from(""));
                    }
                    EventKind::ToolCallStarted { name, input, .. } => {
                        out.push(Line::from(Span::styled(
                            format!("  ⚙ tool {name}: {input}"),
                            Style::default().fg(Color::Blue),
                        )));
                    }
                    EventKind::ToolCallOutput {
                        output, is_error, ..
                    } => {
                        let color = if *is_error {
                            Color::Red
                        } else {
                            Color::DarkGray
                        };
                        out.push(Line::from(Span::styled(
                            format!("    ↳ {output}"),
                            Style::default().fg(color),
                        )));
                    }
                    EventKind::ApprovalRequested { tool, summary, .. } => {
                        out.push(Line::from(Span::styled(
                            format!("  ⚠ approval requested ({tool}): {summary}"),
                            Style::default().fg(Color::Yellow),
                        )));
                    }
                    EventKind::ApprovalResolved {
                        decision,
                        resolved_by,
                        ..
                    } => {
                        out.push(Line::from(Span::styled(
                            format!("  ✓ approval resolved ({decision:?}) by {resolved_by}"),
                            Style::default().fg(Color::Green),
                        )));
                    }
                    EventKind::EnvelopeSent { envelope } => {
                        let ws = envelope
                            .workspace_ref
                            .as_ref()
                            .map(|w| {
                                format!(
                                    " [+workspace blake3:{}]",
                                    &w.blob_hash[..w.blob_hash.len().min(10)]
                                )
                            })
                            .unwrap_or_default();
                        out.push(Line::from(Span::styled(
                            format!("  ✉ sent envelope -> {:?}{ws}", envelope.to),
                            Style::default().fg(Color::LightBlue),
                        )));
                    }
                    EventKind::EnvelopeReceived { envelope } => {
                        let ws = envelope
                            .workspace_ref
                            .as_ref()
                            .map(|w| {
                                format!(
                                    " [+workspace blake3:{}]",
                                    &w.blob_hash[..w.blob_hash.len().min(10)]
                                )
                            })
                            .unwrap_or_default();
                        out.push(Line::from(Span::styled(
                            format!(
                                "  ✉ received envelope from {}: {}{ws}",
                                envelope.from.label, envelope.body
                            ),
                            Style::default().fg(Color::LightBlue),
                        )));
                    }
                    EventKind::ArtifactPublished {
                        name,
                        blob_hash,
                        bytes,
                        ..
                    } => {
                        out.push(Line::from(Span::styled(
                            format!(
                                "  📎 shared artifact {name} ({bytes} B · blake3:{})",
                                &blob_hash[..blob_hash.len().min(12)]
                            ),
                            Style::default().fg(Color::Magenta),
                        )));
                    }
                    EventKind::PortExposed { port, label, .. } => {
                        let lbl = label
                            .as_deref()
                            .map(|l| format!(" ({l})"))
                            .unwrap_or_default();
                        out.push(Line::from(Span::styled(
                            format!("  🌐 exposed local port :{port}{lbl} — press [o] to open preview"),
                            Style::default().fg(Color::Green),
                        )));
                    }
                    EventKind::SessionMigrated {
                        from_node,
                        to_node,
                        new_generation,
                    } => {
                        out.push(Line::from(Span::styled(
                            format!(
                                "  ── handed off {} → {} (g{new_generation}) ──",
                                &from_node[..from_node.len().min(8)],
                                &to_node[..to_node.len().min(8)]
                            ),
                            Style::default().fg(Color::Cyan),
                        )));
                    }
                    EventKind::SessionStateChanged { state, reason } => {
                        let r = reason
                            .as_deref()
                            .map(|s| format!(" ({s})"))
                            .unwrap_or_default();
                        out.push(Line::from(Span::styled(
                            format!("  · state -> {}{r}", state.as_str()),
                            Style::default().fg(Color::DarkGray),
                        )));
                    }
                    EventKind::MigrationNote { text } => {
                        out.push(Line::from(Span::styled(
                            format!("  · {text}"),
                            Style::default().fg(Color::Yellow),
                        )));
                    }
                    EventKind::Error { message } => {
                        out.push(Line::from(Span::styled(
                            format!("  ✗ error: {message}"),
                            Style::default().fg(Color::Red),
                        )));
                    }
                    _ => {}
                }
            }
        }
    }
    flush_turn(out, &mut reasoning_buf, &mut assistant_buf);
}
