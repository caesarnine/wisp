mod api;
mod input;
mod state;
mod theme;
mod timeline;
mod ui;

use anyhow::Result;
use api::{ActionResult, ApiClient, WsNotice};
use base64::Engine;
use crossterm::ExecutableCommand;
use crossterm::event::{
    DisableBracketedPaste, DisableMouseCapture, EnableBracketedPaste, EnableMouseCapture, Event,
    EventStream,
};
use crossterm::terminal::{
    EnterAlternateScreen, LeaveAlternateScreen, disable_raw_mode, enable_raw_mode,
};
use futures_util::StreamExt;
use input::InputCtx;
use ratatui::Terminal;
use ratatui::backend::CrosstermBackend;
use state::{App, InputMode, Modal};
use std::io::{Write, stdout};
use std::time::Duration;
use tokio::sync::mpsc;
use wisp_proto::{EventKind, SessionState, WsServerMessage};

/// RAII guard that always restores raw mode, alternate screen, mouse capture,
/// and bracketed paste on drop (normal exit or error).
struct TerminalGuard;

impl TerminalGuard {
    fn enter_after_raw() -> Result<Self> {
        let mut out = stdout();
        out.execute(EnterAlternateScreen)?;
        out.execute(EnableMouseCapture)?;
        out.execute(EnableBracketedPaste)?;
        Ok(Self)
    }
}

impl Drop for TerminalGuard {
    fn drop(&mut self) {
        let mut out = stdout();
        let _ = out.execute(DisableBracketedPaste);
        let _ = out.execute(DisableMouseCapture);
        let _ = out.execute(LeaveAlternateScreen);
        let _ = disable_raw_mode();
    }
}

fn install_panic_restore_hook() {
    let prev = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let mut out = stdout();
        let _ = out.execute(DisableBracketedPaste);
        let _ = out.execute(DisableMouseCapture);
        let _ = out.execute(LeaveAlternateScreen);
        let _ = disable_raw_mode();
        prev(info);
    }));
}

pub async fn run_tui(daemon_url: String) -> Result<()> {
    install_panic_restore_hook();
    // Enter raw mode first, probe OSC 11 terminal background color (45ms max)
    // before enabling alternate screen/mouse capture so Ghostty/iTerm2 light/dark
    // themes match automatically on launch.
    enable_raw_mode()?;
    let detected_theme = theme::ThemeMode::probe_terminal_background();
    let _guard = TerminalGuard::enter_after_raw()?;
    let mut terminal = Terminal::new(CrosstermBackend::new(stdout()))?;

    let mut app = App::new(daemon_url);
    app.theme_mode = detected_theme;
    let client = ApiClient::new(app.base_url.clone(), app.auth_token.clone());

    let (action_tx, mut action_rx) = mpsc::unbounded_channel::<ActionResult>();
    let (ws_tx, mut ws_rx) = mpsc::unbounded_channel::<WsNotice>();

    // Kick off non-blocking control plane load + live WebSocket task
    api::spawn_load_control_plane(client.clone(), action_tx.clone());
    let ws_task = tokio::spawn(api::ws_loop(
        app.base_url.clone(),
        app.auth_token.clone(),
        ws_tx,
    ));

    let res = run_event_loop(
        &mut terminal,
        &mut app,
        &client,
        &action_tx,
        &mut action_rx,
        &mut ws_rx,
    )
    .await;

    ws_task.abort();
    res
}

async fn run_event_loop(
    terminal: &mut Terminal<CrosstermBackend<std::io::Stdout>>,
    app: &mut App,
    client: &ApiClient,
    action_tx: &mpsc::UnboundedSender<ActionResult>,
    action_rx: &mut mpsc::UnboundedReceiver<ActionResult>,
    ws_rx: &mut mpsc::UnboundedReceiver<WsNotice>,
) -> Result<()> {
    let mut events = EventStream::new();
    let mut tick_interval = tokio::time::interval(Duration::from_millis(100));

    loop {
        app.clear_expired_toast();
        if let Some(enable) = app.pending_mouse_toggle.take() {
            let mut out = stdout();
            if enable {
                let _ = out.execute(EnableMouseCapture);
            } else {
                let _ = out.execute(DisableMouseCapture);
            }
        }
        if let Some(text) = app.pending_osc52.take() {
            let encoded = base64::engine::general_purpose::STANDARD.encode(text.as_bytes());
            let mut out = stdout();
            let _ = write!(out, "\x1b]52;c;{encoded}\x07");
            let _ = out.flush();
        }
        terminal.draw(|f| ui::draw(f, app))?;

        let ctx = InputCtx {
            api: client,
            tx: action_tx,
        };

        tokio::select! {
            _ = tick_interval.tick() => {
                app.tick = app.tick.wrapping_add(1);
            }
            Some(act) = action_rx.recv() => {
                handle_action_result(app, act, &ctx);
            }
            Some(ws) = ws_rx.recv() => {
                handle_ws_notice(app, ws, &ctx);
            }
            Some(Ok(ev)) = events.next() => {
                match ev {
                    Event::Key(key) => {
                        if input::handle_key(app, key, &ctx) {
                            break;
                        }
                    }
                    Event::Paste(text) => input::handle_paste(app, &text),
                    Event::Mouse(mev) => input::handle_mouse(app, mev, &ctx),
                    Event::Resize(_, _) => {}
                    _ => {}
                }
            }
        }
    }

    Ok(())
}

fn handle_action_result(app: &mut App, act: ActionResult, ctx: &InputCtx<'_>) {
    app.busy_ops = app.busy_ops.saturating_sub(1);
    match act {
        ActionResult::ControlPlaneLoaded {
            info,
            peers,
            sessions,
            lan_pending,
        } => {
            app.info = Some(info);
            app.peers = peers;
            app.sort_peers();
            app.lan_pending = lan_pending;
            for s in sessions {
                app.seed_last_seen_if_absent(&s);
                app.upsert_session(s);
            }
            if let Some(sid) = app.active_session_id.clone() {
                app.mark_session_seen(&sid, None);
                input::load_if_needed(app, &sid, ctx);
            }
        }
        ActionResult::SessionDetailsLoaded {
            session_id,
            events,
            approvals,
        } => {
            app.loaded_sessions.insert(session_id.clone());
            let entry = app.events.entry(session_id.clone()).or_default();
            for ev in events {
                if !entry.iter().any(|x| x.seq == ev.seq) {
                    entry.push(ev);
                }
            }
            entry.sort_by_key(|e| e.seq);
            app.approvals.insert(session_id.clone(), approvals);
            if app.active_session_id.as_deref() == Some(session_id.as_str()) {
                app.mark_session_seen(&session_id, None);
            }
            if !app.diffs.contains_key(&session_id) {
                api::spawn_load_diff_scoped(
                    ctx.api.clone(),
                    ctx.tx.clone(),
                    session_id,
                    app.diff_scope.as_str(),
                    true,
                );
            }
        }
        ActionResult::DiffLoaded { session_id, status } => {
            app.diffs.insert(session_id, status);
        }
        ActionResult::FilesLoaded { session_id, files } => {
            app.workspace_files.insert(session_id.clone(), files);
            if app.input_mode == InputMode::Insert
                && app.active_session_id.as_deref() == Some(session_id.as_str())
            {
                input::update_completion(app, ctx);
            }
        }
        ActionResult::Pushed { session_id, result } => {
            app.set_toast(result.summary, false);
            api::spawn_load_diff_scoped(
                ctx.api.clone(),
                ctx.tx.clone(),
                session_id,
                app.diff_scope.as_str(),
                true,
            );
        }
        ActionResult::SessionUpserted {
            session,
            select,
            toast,
        } => {
            let sid = session.session_id.clone();
            app.upsert_session(session);
            if select {
                app.select_session_id(sid.clone());
                input::load_if_needed(app, &sid, ctx);
            }
            if let Some(msg) = toast {
                app.set_toast(msg, false);
            }
        }
        ActionResult::SessionDeleted { session_id, toast } => {
            app.remove_session(&session_id);
            app.set_toast(toast, false);
        }
        ActionResult::Migrated { ack } => {
            let kind = if ack.tier1_teleported {
                "full context"
            } else {
                "transcript"
            };
            app.set_toast(
                format!("Moved → @{} ({kind})", ack.target_node_name),
                false,
            );
            api::spawn_load_control_plane(ctx.api.clone(), ctx.tx.clone());
        }
        ActionResult::Drained { report } => {
            app.set_toast(
                format!(
                    "Drained {} session(s) → @{}",
                    report.moved.len(),
                    report.target_node_name
                ),
                !report.failed.is_empty(),
            );
            api::spawn_load_control_plane(ctx.api.clone(), ctx.tx.clone());
        }
        ActionResult::Committed { session_id, result } => {
            app.set_toast(format!("Committed {}", result.commit_hash), false);
            api::spawn_load_diff_scoped(
                ctx.api.clone(),
                ctx.tx.clone(),
                session_id,
                app.diff_scope.as_str(),
                false,
            );
        }
        ActionResult::Pulled { result } => {
            app.set_toast(
                format!(
                    "Pulled {} file(s) into {}",
                    result.files_changed,
                    theme::short_workspace(&result.applied_to)
                ),
                false,
            );
        }
        ActionResult::Reverted { session_id, toast } => {
            app.set_toast(toast, false);
            api::spawn_load_diff_scoped(
                ctx.api.clone(),
                ctx.tx.clone(),
                session_id,
                app.diff_scope.as_str(),
                false,
            );
        }
        ActionResult::TunnelOpened { info } => {
            app.set_toast(
                format!("Forwarding {} → @{}:{}", info.local_url, info.node_name, info.remote_port),
                false,
            );
        }
        ActionResult::FleetDataLoaded {
            peers,
            updates,
            tunnels,
            lan_peers,
            lan_pending,
        } => {
            app.peers = peers;
            app.sort_peers();
            app.lan_pending = lan_pending.clone();
            if let Some(Modal::Fleet(ref mut m)) = app.modal {
                m.updates = updates;
                m.tunnels = tunnels;
                m.lan_peers = lan_peers;
                m.lan_pending = lan_pending;
                m.checking_updates = false;
            }
        }
        ActionResult::DriversRefreshed { node_id, drivers } => {
            if let Some(nid) = node_id {
                if let Some(p) = app.peers.iter_mut().find(|p| p.endpoint_id == nid) {
                    p.drivers = drivers;
                }
            } else {
                if let Some(ref mut info) = app.info {
                    info.drivers = drivers.clone();
                }
                if let Some(p) = app.peers.iter_mut().find(|p| p.is_local) {
                    p.drivers = drivers;
                }
            }
            app.set_toast("Refreshed agent status", false);
        }
        ActionResult::PeerPaired { peer } => {
            let label = peer.label.clone();
            app.upsert_peer(peer);
            app.lan_pending.retain(|r| r.remote_name != label);
            if let Some(Modal::Fleet(ref mut m)) = app.modal {
                m.lan_pending = app.lan_pending.clone();
            }
            app.set_toast(format!("Paired with @{label}"), false);
        }
        ActionResult::Toast { message, is_error } => {
            app.set_toast(message, is_error);
        }
    }
}

fn handle_ws_notice(app: &mut App, notice: WsNotice, ctx: &InputCtx<'_>) {
    match notice {
        WsNotice::Connected => {
            let was_disconnected = !app.connected;
            app.connected = true;
            if was_disconnected {
                // Always resync state cleanly after initial connect or reconnect
                api::spawn_load_control_plane(ctx.api.clone(), ctx.tx.clone());
            }
        }
        WsNotice::Disconnected => {
            app.connected = false;
        }
        WsNotice::Message(msg) => match msg {
            WsServerMessage::Event { event } => {
                let sid = event.session_id.clone();
                let ev_seq = event.seq;
                let is_apr = matches!(
                    event.kind,
                    EventKind::ApprovalRequested { .. } | EventKind::ApprovalResolved { .. }
                );
                let is_turn_done = matches!(event.kind, EventKind::TurnCompleted { .. });
                let is_active = app.active_session_id.as_deref() == Some(sid.as_str());
                let entry = app.events.entry(sid.clone()).or_default();
                if !entry.iter().any(|e| e.seq == ev_seq) {
                    entry.push(event);
                    entry.sort_by_key(|e| e.seq);
                    if is_active && !app.auto_follow {
                        app.unseen_below = true;
                    }
                }
                if is_active {
                    app.mark_session_seen(&sid, Some(ev_seq));
                }
                if is_turn_done {
                    if !is_active {
                        app.unread_done.insert(sid.clone());
                    } else {
                        api::spawn_load_diff_scoped(
                            ctx.api.clone(),
                            ctx.tx.clone(),
                            sid.clone(),
                            app.diff_scope.as_str(),
                            true,
                        );
                    }
                }
                if is_apr {
                    let after_seq = app
                        .events
                        .get(&sid)
                        .and_then(|v| v.last())
                        .map(|e| e.seq)
                        .unwrap_or(0);
                    api::spawn_load_session_details(ctx.api.clone(), ctx.tx.clone(), sid, after_seq);
                }
            }
            WsServerMessage::SessionUpdated { session } => {
                let sid = session.session_id.clone();
                let is_active = app.active_session_id.as_deref() == Some(sid.as_str());
                let prev_state = app
                    .sessions
                    .iter()
                    .find(|s| s.session_id == sid)
                    .map(|s| s.state);
                if !is_active
                    && matches!(
                        prev_state,
                        Some(SessionState::Running | SessionState::WaitingApproval)
                    )
                    && session.state == SessionState::Idle
                    && session.pending_approvals == 0
                {
                    app.unread_done.insert(sid.clone());
                }
                let last_seq = session.last_seq;
                app.upsert_session(session);
                if is_active {
                    app.mark_session_seen(&sid, Some(last_seq));
                }
            }
            WsServerMessage::SessionDeleted { session_id } => {
                app.remove_session(&session_id);
            }
            WsServerMessage::PeerUpdated { peer } => {
                app.upsert_peer(peer);
            }
            WsServerMessage::DriversUpdated { drivers } => {
                if let Some(ref mut info) = app.info {
                    info.drivers = drivers.clone();
                }
                if let Some(p) = app.peers.iter_mut().find(|p| p.is_local) {
                    p.drivers = drivers;
                }
            }
            WsServerMessage::LanPairRequested { request } => {
                let label = request.remote_name.clone();
                let code = request.sas_code.clone();
                app.lan_pending.retain(|r| r.request_id != request.request_id);
                app.lan_pending.push(request);
                app.set_toast(format!("LAN pair from @{label} ({code}) · press F"), false);
            }
            WsServerMessage::LanPairResolved { request_id, .. } => {
                app.lan_pending.retain(|r| r.request_id != request_id);
            }
            WsServerMessage::Pong => {
                app.connected = true;
            }
            _ => {}
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ratatui::backend::TestBackend;
    use wisp_proto::{
        ActorRef, DeltaChannel, DriverDescriptor, DriverHealth, EventRecord, ModelOption,
        NodeInfo, PeerInfo, PeerRole, PendingApproval, PromptMode, SessionState, SessionSummary,
        TokenUsage,
    };

    #[test]
    fn renders_full_tui_frame_cleanly_without_panic() {
        let mut app = App::new("http://127.0.0.1:7420".into());
        app.connected = true;
        let claude_drv = DriverDescriptor {
            name: "claude".into(),
            description: "Claude Code".into(),
            available: true,
            health: DriverHealth::Ready,
            version: Some("2.1.76".into()),
            binary_path: Some("/usr/local/bin/claude".into()),
            status_detail: Some("Authenticated".into()),
            install_command: None,
            upgrade_command: None,
            login_command: None,
            structured_events: true,
            approvals: true,
            mid_turn_steer: true,
            native_teleport: true,
            models: vec![ModelOption {
                id: "opus".into(),
                label: "Claude Opus".into(),
                description: Some("Deep reasoning".into()),
                effort_levels: vec!["low".into(), "medium".into(), "high".into()],
                default_effort: Some("high".into()),
                is_default: true,
            }],
            effort_levels: vec!["low".into(), "medium".into(), "high".into()],
            permission_modes: vec![
                "ask".into(),
                "accept_edits".into(),
                "auto".into(),
                "bypass".into(),
                "plan".into(),
            ],
            supports_custom_model: true,
        };
        app.info = Some(NodeInfo {
            node_id: "node_mac".into(),
            node_name: "macbook".into(),
            version: "0.1.0".into(),
            cwd: Some("/Users/me/code/wisp".into()),
            home_dir: Some("/Users/me".into()),
            drivers: vec![claude_drv.clone()],
        });
        app.peers = vec![
            PeerInfo {
                endpoint_id: "node_mac".into(),
                label: "macbook".into(),
                role: PeerRole::Owner,
                is_local: true,
                online: true,
                addr_json: None,
                drivers: vec![claude_drv.clone()],
                last_seen_ms: None,
            },
            PeerInfo {
                endpoint_id: "node_gpu".into(),
                label: "gpu-box".into(),
                role: PeerRole::Owner,
                is_local: false,
                online: true,
                addr_json: None,
                drivers: vec![claude_drv],
                last_seen_ms: None,
            },
        ];
        app.upsert_session(SessionSummary {
            session_id: "ses_1".into(),
            thread_id: "thr_1".into(),
            title: "Refactor QUIC framing".into(),
            owner_node: "node_gpu".into(),
            owner_name: "gpu-box".into(),
            generation: 1,
            driver: "claude".into(),
            native_session_id: None,
            model: Some("opus".into()),
            effort: Some("high".into()),
            permission_mode: Some("ask".into()),
            workspace_path: "/home/ubuntu/code/wisp".into(),
            repo_url: None,
            state: SessionState::WaitingApproval,
            moved_to_endpoint: None,
            last_seq: 4,
            pending_approvals: 1,
            updated_at_ms: 1_700_000_000_000,
        });
        app.events.insert(
            "ses_1".into(),
            vec![
                EventRecord {
                    session_id: "ses_1".into(),
                    seq: 1,
                    generation: 1,
                    thread_id: "thr_1".into(),
                    timestamp_ms: 1_700_000_000_000,
                    kind: EventKind::PromptAccepted {
                        source: ActorRef {
                            node: "node_mac".into(),
                            session_id: None,
                            label: "operator".into(),
                        },
                        text: "Run the workspace test suite and check framing".into(),
                        mode: PromptMode::FollowUp,
                        attachments: vec![],
                    },
                    raw_payload: None,
                },
                EventRecord {
                    session_id: "ses_1".into(),
                    seq: 2,
                    generation: 1,
                    thread_id: "thr_1".into(),
                    timestamp_ms: 1_700_000_001_000,
                    kind: EventKind::MessageDelta {
                        turn_id: "t1".into(),
                        channel: DeltaChannel::Assistant,
                        text: "Found a length-prefix edge case in `crates/wisp-net`. Running tests now.".into(),
                    },
                    raw_payload: None,
                },
                EventRecord {
                    session_id: "ses_1".into(),
                    seq: 3,
                    generation: 1,
                    thread_id: "thr_1".into(),
                    timestamp_ms: 1_700_000_002_000,
                    kind: EventKind::TurnCompleted {
                        turn_id: "t1".into(),
                        usage: Some(TokenUsage {
                            input_tokens: 1850,
                            output_tokens: 140,
                            cost_usd: Some(0.014),
                        }),
                        stop_reason: "end_turn".into(),
                    },
                    raw_payload: None,
                },
            ],
        );
        app.approvals.insert(
            "ses_1".into(),
            vec![PendingApproval {
                approval_id: "apr_1".into(),
                session_id: "ses_1".into(),
                vendor_request_id: "vr_1".into(),
                tool: "Bash".into(),
                summary: "Run cargo test across workspace".into(),
                args: serde_json::json!({ "command": "cargo test --workspace" }),
                event_seq: 4,
                created_at_ms: 1_700_000_003_000,
            }],
        );

        let backend = TestBackend::new(112, 30);
        let mut terminal = Terminal::new(backend).unwrap();
        terminal.draw(|f| ui::draw(f, &mut app)).unwrap();
        let buf = terminal.backend().buffer();
        let text: String = buf
            .content
            .iter()
            .map(|c| c.symbol())
            .collect();
        assert!(text.contains("wisp"));
        assert!(text.contains("@gpu-box"));
        assert!(text.contains("APPROVAL"));
        assert!(text.contains("Allow Once"));
        assert!(text.contains("Claude Opus"));

        if let Ok(out_dir) = std::env::var("WISP_TUI_EXPORT_DIR") {
            export_demo_tui_html(&out_dir);
        }
    }

    fn export_demo_tui_html(out_dir: &str) {
        use ratatui::style::{Color, Modifier};
        use wisp_proto::{
            AgentEnvelope, DeliveryPriority, TargetRef, WorkspaceDiffStatus, WorkspaceFileChange,
        };

        let mut app = App::new("http://127.0.0.1:7420".into());
        app.connected = true;
        app.focus = state::Focus::Timeline;
        let claude_drv = DriverDescriptor {
            name: "claude".into(),
            description: "Claude Code".into(),
            available: true,
            health: DriverHealth::Ready,
            version: Some("2.1.76".into()),
            binary_path: Some("/usr/local/bin/claude".into()),
            status_detail: Some("Authenticated".into()),
            install_command: None,
            upgrade_command: None,
            login_command: None,
            structured_events: true,
            approvals: true,
            mid_turn_steer: true,
            native_teleport: true,
            models: vec![ModelOption {
                id: "opus".into(),
                label: "Claude Opus".into(),
                description: Some("Deep reasoning".into()),
                effort_levels: vec!["low".into(), "medium".into(), "high".into()],
                default_effort: Some("high".into()),
                is_default: true,
            }],
            effort_levels: vec!["low".into(), "medium".into(), "high".into()],
            permission_modes: vec![
                "ask".into(),
                "accept_edits".into(),
                "auto".into(),
                "bypass".into(),
                "plan".into(),
            ],
            supports_custom_model: true,
        };
        let codex_drv = DriverDescriptor {
            name: "codex".into(),
            description: "OpenAI Codex".into(),
            available: true,
            health: DriverHealth::Ready,
            version: Some("0.174.0".into()),
            binary_path: Some("/usr/local/bin/codex".into()),
            status_detail: Some("Authenticated".into()),
            install_command: None,
            upgrade_command: None,
            login_command: None,
            structured_events: true,
            approvals: true,
            mid_turn_steer: true,
            native_teleport: true,
            models: vec![ModelOption {
                id: "gpt-5.4".into(),
                label: "GPT-5.4".into(),
                description: None,
                effort_levels: vec!["low".into(), "medium".into(), "high".into()],
                default_effort: Some("high".into()),
                is_default: true,
            }],
            effort_levels: vec!["low".into(), "medium".into(), "high".into()],
            permission_modes: vec!["ask".into(), "auto".into(), "bypass".into(), "plan".into()],
            supports_custom_model: true,
        };
        app.info = Some(NodeInfo {
            node_id: "node_mac".into(),
            node_name: "macbook".into(),
            version: "0.1.0".into(),
            cwd: Some("/Users/dev/code/wisp".into()),
            home_dir: Some("/Users/dev".into()),
            drivers: vec![claude_drv.clone(), codex_drv.clone()],
        });
        app.peers = vec![
            PeerInfo {
                endpoint_id: "node_mac".into(),
                label: "macbook".into(),
                role: PeerRole::Owner,
                is_local: true,
                online: true,
                addr_json: None,
                drivers: vec![claude_drv.clone(), codex_drv.clone()],
                last_seen_ms: None,
            },
            PeerInfo {
                endpoint_id: "node_gpu".into(),
                label: "gpu-box".into(),
                role: PeerRole::Owner,
                is_local: false,
                online: true,
                addr_json: None,
                drivers: vec![claude_drv, codex_drv],
                last_seen_ms: None,
            },
        ];

        app.upsert_session(SessionSummary {
            session_id: "ses_mac_1".into(),
            thread_id: "thr_1".into(),
            title: "Refactor QUIC framing".into(),
            owner_node: "node_mac".into(),
            owner_name: "macbook".into(),
            generation: 1,
            driver: "claude".into(),
            native_session_id: Some("native_1".into()),
            model: Some("opus".into()),
            effort: Some("high".into()),
            permission_mode: Some("ask".into()),
            workspace_path: "/Users/dev/code/wisp".into(),
            repo_url: None,
            state: SessionState::WaitingApproval,
            moved_to_endpoint: None,
            last_seq: 8,
            pending_approvals: 1,
            updated_at_ms: 1_765_100_060_000,
        });
        app.upsert_session(SessionSummary {
            session_id: "ses_mac_2".into(),
            thread_id: "thr_2".into(),
            title: "Worktree cleanup tests".into(),
            owner_node: "node_mac".into(),
            owner_name: "macbook".into(),
            generation: 1,
            driver: "pi".into(),
            native_session_id: None,
            model: None,
            effort: None,
            permission_mode: None,
            workspace_path: "/Users/dev/code/wisp".into(),
            repo_url: None,
            state: SessionState::Cold,
            moved_to_endpoint: None,
            last_seq: 4,
            pending_approvals: 0,
            updated_at_ms: 1_765_099_000_000,
        });
        app.upsert_session(SessionSummary {
            session_id: "ses_gpu_1".into(),
            thread_id: "thr_3".into(),
            title: "Fix WAL checkpoint".into(),
            owner_node: "node_gpu".into(),
            owner_name: "gpu-box".into(),
            generation: 2,
            driver: "codex".into(),
            native_session_id: Some("native_2".into()),
            model: Some("gpt-5.4".into()),
            effort: Some("high".into()),
            permission_mode: Some("auto".into()),
            workspace_path: "/home/ubuntu/code/wisp".into(),
            repo_url: None,
            state: SessionState::Running,
            moved_to_endpoint: None,
            last_seq: 9,
            pending_approvals: 0,
            updated_at_ms: 1_765_100_050_000,
        });
        app.upsert_session(SessionSummary {
            session_id: "ses_gpu_2".into(),
            thread_id: "thr_1".into(),
            title: "Bench Iroh blob sync".into(),
            owner_node: "node_gpu".into(),
            owner_name: "gpu-box".into(),
            generation: 1,
            driver: "claude".into(),
            native_session_id: None,
            model: Some("sonnet".into()),
            effort: Some("medium".into()),
            permission_mode: Some("auto".into()),
            workspace_path: "/home/ubuntu/code/wisp".into(),
            repo_url: None,
            state: SessionState::Idle,
            moved_to_endpoint: None,
            last_seq: 5,
            pending_approvals: 0,
            updated_at_ms: 1_765_099_500_000,
        });
        app.last_seen_seq.insert("ses_gpu_2".into(), 2);
        app.unread_done.insert("ses_gpu_2".into());
        app.select_session_id("ses_mac_1".into());
        app.diffs.insert(
            "ses_mac_1".into(),
            WorkspaceDiffStatus {
                workspace_path: "/Users/dev/code/wisp".into(),
                is_git: true,
                branch: Some("fix/quic-framing".into()),
                head_commit: Some("7b20583".into()),
                ahead: 1,
                behind: 0,
                scope: Some("working".into()),
                base_ref: None,
                files: vec![
                    WorkspaceFileChange {
                        path: "crates/wisp-net/src/framing.rs".into(),
                        status: "modified".into(),
                        staged: false,
                        insertions: 18,
                        deletions: 6,
                    },
                    WorkspaceFileChange {
                        path: "crates/wisp-net/src/lib.rs".into(),
                        status: "modified".into(),
                        staged: false,
                        insertions: 6,
                        deletions: 2,
                    },
                ],
                diff: String::new(),
            },
        );
        app.events.insert(
            "ses_mac_1".into(),
            vec![
                EventRecord {
                    session_id: "ses_mac_1".into(),
                    seq: 1,
                    generation: 1,
                    thread_id: "thr_1".into(),
                    timestamp_ms: 1_765_100_000_000,
                    kind: EventKind::PromptAccepted {
                        source: ActorRef {
                            node: "node_mac".into(),
                            session_id: None,
                            label: "operator".into(),
                        },
                        text: "Check why large blob frames stall on reconnect and add a regression test.".into(),
                        mode: PromptMode::FollowUp,
                        attachments: vec![],
                    },
                    raw_payload: None,
                },
                EventRecord {
                    session_id: "ses_mac_1".into(),
                    seq: 2,
                    generation: 1,
                    thread_id: "thr_1".into(),
                    timestamp_ms: 1_765_100_005_000,
                    kind: EventKind::EnvelopeReceived {
                        envelope: AgentEnvelope {
                            msg_id: "msg_bench_1".into(),
                            thread_id: "thr_1".into(),
                            from: ActorRef {
                                node: "node_gpu".into(),
                                session_id: Some("ses_gpu_2".into()),
                                label: "Bench Iroh blob sync@gpu-box (claude)".into(),
                            },
                            to: TargetRef::Session {
                                session_id: "ses_mac_1".into(),
                            },
                            correlation_id: None,
                            priority: DeliveryPriority::Normal,
                            body: "Confirmed 8MB blob stall after stream EOF — partial header blocks.".into(),
                            workspace_ref: None,
                            attachments: vec![],
                            hop_count: 0,
                            expires_at_ms: 0,
                        },
                    },
                    raw_payload: None,
                },
                // Paired injected PromptAccepted is automatically deduplicated by timeline.rs
                EventRecord {
                    session_id: "ses_mac_1".into(),
                    seq: 3,
                    generation: 1,
                    thread_id: "thr_1".into(),
                    timestamp_ms: 1_765_100_006_000,
                    kind: EventKind::PromptAccepted {
                        source: ActorRef {
                            node: "node_mac".into(),
                            session_id: Some("ses_gpu_2".into()),
                            label: "Bench Iroh blob sync@gpu-box (claude)".into(),
                        },
                        text: "[Message from Bench Iroh blob sync@gpu-box (claude) (msg_id: msg_bench_1, from_session: ses_gpu_2)]\nConfirmed 8MB blob stall after stream EOF — partial header blocks.".into(),
                        mode: PromptMode::FollowUp,
                        attachments: vec![],
                    },
                    raw_payload: None,
                },
                EventRecord {
                    session_id: "ses_mac_1".into(),
                    seq: 4,
                    generation: 1,
                    thread_id: "thr_1".into(),
                    timestamp_ms: 1_765_100_010_000,
                    kind: EventKind::MessageDelta {
                        turn_id: "t1".into(),
                        channel: DeltaChannel::Reasoning,
                        text: "Inspecting read_frame length cap and partial buffer handling in crates/wisp-net/src/framing.rs\nChecking retry path after stream EOF.".into(),
                    },
                    raw_payload: None,
                },
                EventRecord {
                    session_id: "ses_mac_1".into(),
                    seq: 5,
                    generation: 1,
                    thread_id: "thr_1".into(),
                    timestamp_ms: 1_765_100_020_000,
                    kind: EventKind::ToolCallStarted {
                        call_id: "c1".into(),
                        name: "Edit".into(),
                        input: serde_json::json!({ "file_path": "crates/wisp-net/src/framing.rs" }),
                    },
                    raw_payload: None,
                },
                EventRecord {
                    session_id: "ses_mac_1".into(),
                    seq: 6,
                    generation: 1,
                    thread_id: "thr_1".into(),
                    timestamp_ms: 1_765_100_030_000,
                    kind: EventKind::ToolCallOutput {
                        call_id: "c1".into(),
                        output: serde_json::json!({ "stdout": "Validated header length cap before allocation in read_frame() (+18 -6)" }),
                        is_error: false,
                    },
                    raw_payload: None,
                },
                EventRecord {
                    session_id: "ses_mac_1".into(),
                    seq: 7,
                    generation: 1,
                    thread_id: "thr_1".into(),
                    timestamp_ms: 1_765_100_040_000,
                    kind: EventKind::MessageDelta {
                        turn_id: "t1".into(),
                        channel: DeltaChannel::Assistant,
                        text: "Fixed in `crates/wisp-net/src/framing.rs`:\n- **Bounded header read** prevents partial length stalls on reconnect\n- Added a regression test covering truncated frame recovery".into(),
                    },
                    raw_payload: None,
                },
                EventRecord {
                    session_id: "ses_mac_1".into(),
                    seq: 8,
                    generation: 1,
                    thread_id: "thr_1".into(),
                    timestamp_ms: 1_765_100_050_000,
                    kind: EventKind::TurnCompleted {
                        turn_id: "t1".into(),
                        usage: Some(TokenUsage {
                            input_tokens: 2480,
                            output_tokens: 185,
                            cost_usd: Some(0.019),
                        }),
                        stop_reason: "end_turn".into(),
                    },
                    raw_payload: None,
                },
            ],
        );
        app.approvals.insert(
            "ses_mac_1".into(),
            vec![PendingApproval {
                approval_id: "apr_1".into(),
                session_id: "ses_mac_1".into(),
                vendor_request_id: "vr_1".into(),
                tool: "Bash".into(),
                summary: "Run cargo test across the workspace".into(),
                args: serde_json::json!({ "command": "cargo test --workspace" }),
                event_seq: 8,
                created_at_ms: 1_765_100_060_000,
            }],
        );

        let mut render_html = |mode: theme::ThemeMode| -> String {
            app.theme_mode = mode;
            let backend = TestBackend::new(112, 31);
            let mut terminal = Terminal::new(backend).unwrap();
            terminal.draw(|f| ui::draw(f, &mut app)).unwrap();
            let buf = terminal.backend().buffer().clone();

            let dark = mode != theme::ThemeMode::StudioLight;
            let (
                bg_page,
                fg_default,
                dim_col,
                cyan,
                green,
                yellow,
                red,
                blue,
                magenta,
                black,
                white,
            ) = if dark {
                (
                    "#0d0f14", "#e8ecf4", "#5c6478", "#60a5fa", "#4ade80", "#fbbf24", "#f87171",
                    "#60a5fa", "#a78bfa", "#0d0f14", "#ffffff",
                )
            } else {
                (
                    "#fcfcfb", "#14171f", "#868ea0", "#2563eb", "#15803d", "#b45309", "#dc2626",
                    "#2563eb", "#7c3aed", "#14171f", "#ffffff",
                )
            };

            let map_col = |c: Color, fallback: &str| -> String {
                match c {
                    Color::Rgb(r, g, b) => format!("rgb({r},{g},{b})"),
                    Color::Reset => fallback.to_string(),
                    Color::Black => black.to_string(),
                    Color::White => white.to_string(),
                    Color::Cyan => cyan.to_string(),
                    Color::Green => green.to_string(),
                    Color::Yellow => yellow.to_string(),
                    Color::Red => red.to_string(),
                    Color::Blue => blue.to_string(),
                    Color::Magenta => magenta.to_string(),
                    Color::Gray | Color::DarkGray => dim_col.to_string(),
                    _ => fallback.to_string(),
                }
            };

            let resolve_bg = |x: u16, y: u16| -> String {
                let cell = &buf[(x, y)];
                let m = cell.modifier;
                if m.contains(Modifier::REVERSED) {
                    map_col(cell.fg, fg_default)
                } else if cell.bg == Color::Reset {
                    String::new()
                } else {
                    map_col(cell.bg, bg_page)
                }
            };

            let mut rows_html = String::new();
            for y in 0..buf.area.height {
                rows_html.push_str("<div class=\"r\">");
                for x in 0..buf.area.width {
                    let cell = &buf[(x, y)];
                    let mut fg = map_col(cell.fg, fg_default);
                    let mut bg = if cell.bg == Color::Reset {
                        String::new()
                    } else {
                        map_col(cell.bg, bg_page)
                    };
                    let m = cell.modifier;
                    if m.contains(Modifier::REVERSED) {
                        let new_bg = fg.clone();
                        fg = if bg.is_empty() { bg_page.to_string() } else { bg };
                        bg = new_bg;
                    } else if m.contains(Modifier::DIM) && cell.fg == Color::Reset {
                        fg = dim_col.to_string();
                    }
                    let mut style = format!("color:{fg};");
                    if !bg.is_empty() {
                        style.push_str(&format!("background:{bg};"));
                        if x + 1 < buf.area.width && resolve_bg(x + 1, y) == bg {
                            style.push_str(&format!("box-shadow:0.6px 0 0 {bg};"));
                        }
                    }
                    if m.contains(Modifier::BOLD) {
                        style.push_str("font-weight:700;");
                    }
                    if m.contains(Modifier::ITALIC) {
                        style.push_str("font-style:italic;");
                    }
                    let sym = cell
                        .symbol()
                        .replace('&', "&amp;")
                        .replace('<', "&lt;")
                        .replace('>', "&gt;");
                    let sym = if sym == " " { "&nbsp;".to_string() } else { sym };
                    rows_html.push_str(&format!("<span style=\"{style}\">{sym}</span>"));
                }
                rows_html.push_str("</div>");
            }

            format!(
                r#"<!doctype html>
<html><head><meta charset="utf-8"><style>
*{{box-sizing:border-box;margin:0;padding:0}}
html,body{{background:{bg_page};display:flex;align-items:center;justify-content:center;width:100vw;height:100vh;overflow:hidden;}}
.term{{font-family:"SF Mono","Menlo","JetBrains Mono",ui-monospace,monospace;font-size:13.5px;line-height:19px;padding:18px 22px;background:{bg_page};color:{fg_default};}}
.r{{display:flex;height:19px;white-space:pre;}}
.r span{{display:inline-flex;align-items:center;justify-content:center;width:8.6px;height:19px;flex:0 0 8.6px;overflow:visible;}}
</style></head><body><div class="term">{rows_html}</div></body></html>"#
            )
        };

        let _ = std::fs::create_dir_all(out_dir);
        std::fs::write(
            format!("{out_dir}/tui-dark.html"),
            render_html(theme::ThemeMode::StudioDark),
        )
        .unwrap();
        std::fs::write(
            format!("{out_dir}/tui-light.html"),
            render_html(theme::ThemeMode::StudioLight),
        )
        .unwrap();
    }

    #[test]
    fn contextual_ctrl_c_closes_modal_clears_draft_and_double_tap_quits() {
        use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};

        let mut app = App::new("http://127.0.0.1:7420".into());
        let client = ApiClient::new(app.base_url.clone(), None);
        let (tx, _rx) = mpsc::unbounded_channel();
        let ctx = InputCtx { api: &client, tx: &tx };
        let ctrl_c = KeyEvent::new(KeyCode::Char('c'), KeyModifiers::CONTROL);

        // 1. Closes open modal without quitting
        app.modal = Some(Modal::Help { scroll: 0 });
        assert!(!input::handle_key(&mut app, ctrl_c, &ctx));
        assert!(app.modal.is_none());

        // 2. Clears non-empty draft without quitting
        app.input_mode = InputMode::Insert;
        app.composer = state::TextInput::new("in-progress prompt");
        assert!(!input::handle_key(&mut app, ctrl_c, &ctx));
        assert!(app.composer.is_empty());

        // 3. First empty Ctrl+C warns, second within window quits
        assert!(!input::handle_key(&mut app, ctrl_c, &ctx));
        assert!(app.last_ctrl_c.is_some());
        assert!(input::handle_key(&mut app, ctrl_c, &ctx));
    }

    #[test]
    fn text_input_multiline_vertical_nav_and_single_line_scroll() {
        let mut ti = state::TextInput::new("first line\nsecond line\nthird");
        assert_eq!(ti.cursor, ti.text.len());
        // Move up from line 3 ("third", col 5) -> line 2 col 5
        assert!(ti.move_up());
        assert_eq!(ti.cursor, "first line\n".len() + 5);
        // Move up -> line 1 col 5
        assert!(ti.move_up());
        assert_eq!(ti.cursor, 5);
        // Already on first line -> returns false (so history recall can trigger)
        assert!(!ti.move_up());
        // Move down -> line 2 col 5
        assert!(ti.move_down());
        assert_eq!(ti.cursor, "first line\n".len() + 5);

        let long = state::TextInput::new("abcdefghijklmnopqrstuvwxyz0123456789");
        let (slice, col) = long.visible_slice_single_line(10);
        assert!(slice.chars().count() <= 10);
        assert!(col < 10);
        assert!(slice.ends_with("123456789"));
    }

    #[test]
    fn diff_header_matching_is_anchored_and_avoids_substring_collision() {
        let hdr = "diff --git a/crates/wisp-net/src/lib.rs b/crates/wisp-net/src/lib.rs";
        assert!(ui::main_pane::diff_header_matches_path(
            hdr,
            "crates/wisp-net/src/lib.rs"
        ));
        assert!(!ui::main_pane::diff_header_matches_path(hdr, "lib.rs"));
        assert!(!ui::main_pane::diff_header_matches_path(hdr, "src/lib.rs"));
        assert!(!ui::main_pane::diff_header_matches_path(
            hdr,
            "crates/wisp-net/src/lib.rs.bak"
        ));
    }

    #[test]
    fn attention_jump_prioritizes_approval_then_failed_then_unread_done() {
        let make = |id: &str, state: SessionState, pending: usize, seq: u64| SessionSummary {
            session_id: id.into(),
            thread_id: format!("thr_{id}"),
            title: id.into(),
            owner_node: "node_mac".into(),
            owner_name: "macbook".into(),
            generation: 1,
            driver: "claude".into(),
            native_session_id: None,
            model: None,
            effort: None,
            permission_mode: None,
            workspace_path: "/tmp/wisp".into(),
            repo_url: None,
            state,
            moved_to_endpoint: None,
            last_seq: seq,
            pending_approvals: pending,
            updated_at_ms: 1_700_000_000_000,
        };

        let mut app = App::new("http://127.0.0.1:7420".into());
        app.upsert_session(make("ses_done", SessionState::Idle, 0, 5));
        app.upsert_session(make("ses_fail", SessionState::Failed, 0, 3));
        app.upsert_session(make("ses_apr", SessionState::WaitingApproval, 1, 4));
        app.unread_done.insert("ses_done".into());
        app.active_session_id = None;

        // First jump hits WaitingApproval
        assert_eq!(app.jump_next_attention().as_deref(), Some("ses_apr"));
        // Next jump hits Failed
        assert_eq!(app.jump_next_attention().as_deref(), Some("ses_fail"));
        // Next jump hits Unread Done
        assert_eq!(app.jump_next_attention().as_deref(), Some("ses_done"));
    }

    #[test]
    fn renders_narrow_terminal_drawer_and_quick_switcher_without_panic() {
        let mut app = App::new("http://127.0.0.1:7420".into());
        app.connected = true;
        app.upsert_session(SessionSummary {
            session_id: "ses_1".into(),
            thread_id: "thr_1".into(),
            title: "Narrow layout smoke test".into(),
            owner_node: "node_mac".into(),
            owner_name: "macbook".into(),
            generation: 1,
            driver: "claude".into(),
            native_session_id: None,
            model: Some("opus".into()),
            effort: Some("high".into()),
            permission_mode: Some("ask".into()),
            workspace_path: "/Users/dev/code/wisp".into(),
            repo_url: None,
            state: SessionState::Idle,
            moved_to_endpoint: None,
            last_seq: 1,
            pending_approvals: 0,
            updated_at_ms: 1_700_000_000_000,
        });

        let backend = TestBackend::new(72, 24);
        let mut terminal = Terminal::new(backend).unwrap();

        // Narrow layout with overlay sidebar drawer
        app.sidebar_overlay = true;
        terminal.draw(|f| ui::draw(f, &mut app)).unwrap();

        // Quick Switcher (Ctrl+K) modal on narrow layout
        app.sidebar_overlay = false;
        app.modal = Some(Modal::QuickSwitcher(state::QuickSwitcherModal {
            query: state::TextInput::default(),
            selected: 0,
        }));
        terminal.draw(|f| ui::draw(f, &mut app)).unwrap();
    }

    #[test]
    fn cycles_theme_via_key_and_slash_command() {
        use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};

        let mut app = App::new("http://127.0.0.1:7420".into());
        app.theme_mode = theme::ThemeMode::StudioDark;
        let client = ApiClient::new(app.base_url.clone(), None);
        let (tx, _rx) = mpsc::unbounded_channel();
        let ctx = InputCtx { api: &client, tx: &tx };

        let press_t = KeyEvent::new(KeyCode::Char('T'), KeyModifiers::SHIFT);
        assert!(!input::handle_key(&mut app, press_t, &ctx));
        assert_eq!(app.theme_mode, theme::ThemeMode::StudioLight);

        assert!(!input::handle_key(&mut app, press_t, &ctx));
        assert_eq!(app.theme_mode, theme::ThemeMode::Ansi);

        // Switch explicitly via `/theme dark`
        app.input_mode = InputMode::Insert;
        app.composer = state::TextInput::new("/theme dark");
        let enter = KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE);
        assert!(!input::handle_key(&mut app, enter, &ctx));
        assert_eq!(app.theme_mode, theme::ThemeMode::StudioDark);
        assert_eq!(app.input_mode, InputMode::Normal);
    }

    #[test]
    fn parses_osc11_terminal_background_replies() {
        // Light macOS / Ghostty background
        assert_eq!(
            theme::ThemeMode::from_osc11_reply("\x1b]11;rgb:ffff/ffff/ffff\x07"),
            Some(theme::ThemeMode::StudioLight)
        );
        // Dark Ghostty default (#282c34) with ST terminator
        assert_eq!(
            theme::ThemeMode::from_osc11_reply("\x1b]11;rgb:2828/2c2c/3434\x1b\\"),
            Some(theme::ThemeMode::StudioDark)
        );
        // Invalid reply returns None
        assert_eq!(theme::ThemeMode::from_osc11_reply("garbage"), None);
    }
}
