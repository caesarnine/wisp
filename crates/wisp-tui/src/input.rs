use crate::api::{
    self, ActionResult, ApiClient,
};
use crate::state::{
    App, ConfigSection, FleetModal, Focus, InputMode, MainView, Modal, MoveModal, NewSessionField,
    TextInput, build_effort_options, build_simple_mode_options, build_simple_model_options,
};
use crossterm::event::{
    KeyCode, KeyEvent, KeyEventKind, KeyModifiers, MouseButton, MouseEvent, MouseEventKind,
};
use serde_json::json;
use tokio::sync::mpsc;
use wisp_proto::{ApprovalDecision, EventKind, PromptMode};

pub struct InputCtx<'a> {
    pub api: &'a ApiClient,
    pub tx: &'a mpsc::UnboundedSender<ActionResult>,
}

/// Returns `true` if the application should quit.
pub fn handle_key(app: &mut App, key: KeyEvent, ctx: &InputCtx<'_>) -> bool {
    if key.kind != KeyEventKind::Press {
        return false;
    }

    if key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Char('c') {
        return true;
    }

    if app.modal.is_some() {
        handle_modal_key(app, key, ctx);
        return false;
    }

    match app.input_mode {
        InputMode::Insert => {
            handle_insert_key(app, key, ctx);
            false
        }
        InputMode::Filter => {
            handle_filter_key(app, key, ctx);
            false
        }
        InputMode::Normal => handle_normal_key(app, key, ctx),
    }
}

pub fn handle_paste(app: &mut App, text: &str) {
    if let Some(ref mut modal) = app.modal {
        match modal {
            Modal::Rename { input, .. } | Modal::Commit { input, .. } => {
                input.insert_str(text.trim_end_matches(['\r', '\n']));
            }
            Modal::Config(m) if m.custom_model_editing => {
                m.custom_model_input
                    .insert_str(text.trim_end_matches(['\r', '\n']));
            }
            Modal::NewSession(m) => {
                let clean = text.trim_end_matches(['\r', '\n']);
                match m.field {
                    NewSessionField::Workspace => m.workspace.insert_str(clean),
                    NewSessionField::Branch => m.branch.insert_str(clean),
                    NewSessionField::Title => m.title.insert_str(clean),
                    NewSessionField::Prompt => m.prompt.insert_str(clean),
                    _ => {}
                }
            }
            Modal::Fork(m) if m.field == 3 => {
                m.title.insert_str(text.trim_end_matches(['\r', '\n']));
            }
            _ => {}
        }
        return;
    }

    match app.input_mode {
        InputMode::Insert => app.composer.insert_str(text),
        InputMode::Filter => app
            .sidebar_filter
            .insert_str(text.trim_end_matches(['\r', '\n'])),
        InputMode::Normal => {
            app.input_mode = InputMode::Insert;
            app.focus = Focus::Composer;
            app.composer.insert_str(text);
        }
    }
}

pub fn handle_mouse(app: &mut App, ev: MouseEvent, ctx: &InputCtx<'_>) {
    if app.modal.is_some() {
        return;
    }
    let pos = (ev.column, ev.row);
    match ev.kind {
        MouseEventKind::ScrollUp => {
            if app.main_view == MainView::Diff {
                app.diff_scroll = app.diff_scroll.saturating_sub(3);
            } else {
                app.auto_follow = false;
                app.scroll_offset = app.scroll_offset.saturating_sub(3);
            }
        }
        MouseEventKind::ScrollDown => {
            if app.main_view == MainView::Diff {
                app.diff_scroll = app.diff_scroll.saturating_add(3).min(app.last_max_scroll);
            } else {
                app.scroll_offset = app.scroll_offset.saturating_add(3).min(app.last_max_scroll);
                if app.scroll_offset >= app.last_max_scroll {
                    app.auto_follow = true;
                    app.unseen_below = false;
                }
            }
        }
        MouseEventKind::Down(MouseButton::Left) => {
            if rect_contains(app.regions.approve_once_btn, pos) {
                trigger_approval(app, ApprovalDecision::AllowOnce, ctx);
                return;
            }
            if rect_contains(app.regions.approve_session_btn, pos) {
                trigger_approval(app, ApprovalDecision::AllowSession, ctx);
                return;
            }
            if rect_contains(app.regions.approve_deny_btn, pos) {
                trigger_approval(app, ApprovalDecision::Deny { reason: None }, ctx);
                return;
            }
            if rect_contains(app.regions.header_config_pill, pos) {
                if let Some(cm) = app.build_config_modal() {
                    app.modal = Some(Modal::Config(cm));
                }
                return;
            }
            if rect_contains(app.regions.header_diff_pill, pos) {
                toggle_diff_view(app, ctx);
                return;
            }
            if let Some((_, sid)) = app
                .regions
                .sidebar_rows
                .iter()
                .find(|(r, _)| rect_contains(*r, pos))
                .cloned()
            {
                app.focus = Focus::Sidebar;
                app.input_mode = InputMode::Normal;
                app.select_session_id(sid.clone());
                load_if_needed(app, &sid, ctx);
                return;
            }
            if rect_contains(app.regions.composer, pos) {
                app.focus = Focus::Composer;
                app.input_mode = InputMode::Insert;
                return;
            }
            if rect_contains(app.regions.timeline, pos) {
                app.focus = Focus::Timeline;
                app.input_mode = InputMode::Normal;
            }
        }
        _ => {}
    }
}

fn rect_contains(r: ratatui::layout::Rect, (x, y): (u16, u16)) -> bool {
    r.width > 0 && r.height > 0 && x >= r.x && x < r.right() && y >= r.y && y < r.bottom()
}

fn handle_normal_key(app: &mut App, key: KeyEvent, ctx: &InputCtx<'_>) -> bool {
    match key.code {
        KeyCode::Char('q') => return true,
        KeyCode::Char('?') => {
            app.modal = Some(Modal::Help { scroll: 0 });
        }
        KeyCode::Char('b') => {
            app.sidebar_visible = !app.sidebar_visible;
        }
        KeyCode::Char('h') => {
            app.focus = Focus::Sidebar;
        }
        KeyCode::Char('l') => {
            app.focus = Focus::Timeline;
        }
        KeyCode::Tab => {
            app.focus = match app.focus {
                Focus::Sidebar => Focus::Timeline,
                Focus::Timeline => Focus::Sidebar,
                Focus::Composer => Focus::Sidebar,
            };
        }
        KeyCode::Char('i') => {
            if app.active_session().is_some() {
                app.input_mode = InputMode::Insert;
                app.focus = Focus::Composer;
            } else {
                app.set_toast("No session selected — press [n] to start one", false);
            }
        }
        KeyCode::Char('/') => {
            app.input_mode = InputMode::Filter;
            app.sidebar_visible = true;
            app.focus = Focus::Sidebar;
        }
        KeyCode::Char('g') => {
            app.sort_mode = app.sort_mode.next();
            app.sort_sessions();
            app.set_toast(format!("Grouping: {}", app.sort_mode.label()), false);
        }
        KeyCode::Char('j') | KeyCode::Down => {
            if app.main_view == MainView::Diff && app.focus == Focus::Timeline {
                let max_f = app
                    .active_session_id
                    .as_deref()
                    .and_then(|id| app.diffs.get(id))
                    .map(|d| d.files.len().saturating_sub(1))
                    .unwrap_or(0);
                app.diff_selected_file = (app.diff_selected_file + 1).min(max_f);
                app.diff_scroll = 0;
            } else if app.focus == Focus::Timeline {
                app.scroll_offset = app.scroll_offset.saturating_add(1).min(app.last_max_scroll);
                if app.scroll_offset >= app.last_max_scroll {
                    app.auto_follow = true;
                    app.unseen_below = false;
                }
            } else if let Some(sid) = app.select_next_session(1) {
                load_if_needed(app, &sid, ctx);
            }
        }
        KeyCode::Char('k') | KeyCode::Up => {
            if app.main_view == MainView::Diff && app.focus == Focus::Timeline {
                app.diff_selected_file = app.diff_selected_file.saturating_sub(1);
                app.diff_scroll = 0;
            } else if app.focus == Focus::Timeline {
                app.auto_follow = false;
                app.scroll_offset = app.scroll_offset.saturating_sub(1);
            } else if let Some(sid) = app.select_next_session(-1) {
                load_if_needed(app, &sid, ctx);
            }
        }
        KeyCode::PageUp => {
            if app.main_view == MainView::Diff {
                app.diff_scroll = app.diff_scroll.saturating_sub(10);
            } else {
                app.auto_follow = false;
                app.scroll_offset = app.scroll_offset.saturating_sub(10);
            }
        }
        KeyCode::PageDown => {
            if app.main_view == MainView::Diff {
                app.diff_scroll = app.diff_scroll.saturating_add(10).min(app.last_max_scroll);
            } else {
                app.scroll_offset = app.scroll_offset.saturating_add(10).min(app.last_max_scroll);
                if app.scroll_offset >= app.last_max_scroll {
                    app.auto_follow = true;
                    app.unseen_below = false;
                }
            }
        }
        KeyCode::Char('G') | KeyCode::End => {
            app.auto_follow = true;
            app.unseen_below = false;
            app.scroll_offset = app.last_max_scroll;
        }
        KeyCode::Char('!') => {
            if let Some(sid) = app.jump_next_attention() {
                app.main_view = MainView::Chat;
                load_if_needed(app, &sid, ctx);
            } else {
                app.set_toast("No pending approvals across machines", false);
            }
        }
        KeyCode::Char('t') => {
            app.expand_thinking = !app.expand_thinking;
            app.set_toast(
                if app.expand_thinking {
                    "Thinking expanded"
                } else {
                    "Thinking collapsed"
                },
                false,
            );
        }
        KeyCode::Char('e') => {
            app.expand_tools = !app.expand_tools;
            app.set_toast(
                if app.expand_tools {
                    "Tool output expanded"
                } else {
                    "Tool output compact"
                },
                false,
            );
        }
        KeyCode::Char('a') => trigger_approval(app, ApprovalDecision::AllowOnce, ctx),
        KeyCode::Char('s') | KeyCode::Char('A') => {
            trigger_approval(app, ApprovalDecision::AllowSession, ctx)
        }
        KeyCode::Char('d') => trigger_approval(app, ApprovalDecision::Deny { reason: None }, ctx),
        KeyCode::Char('c') => {
            if let Some(cm) = app.build_config_modal() {
                app.modal = Some(Modal::Config(cm));
            } else {
                app.set_toast("Select a session first", false);
            }
        }
        KeyCode::Char('n') => {
            app.modal = Some(Modal::NewSession(app.build_new_session_modal()));
        }
        KeyCode::Char('r') => {
            if app.main_view == MainView::Diff {
                if let Some(sid) = app.active_session_id.clone() {
                    app.busy_ops += 1;
                    api::spawn_load_diff(ctx.api.clone(), ctx.tx.clone(), sid);
                }
            } else if let Some(s) = app.active_session().cloned() {
                app.modal = Some(Modal::Rename {
                    session_id: s.session_id,
                    input: TextInput::new(s.title),
                });
            }
        }
        KeyCode::Delete => {
            if let Some(s) = app.active_session().cloned() {
                app.modal = Some(Modal::DeleteConfirm {
                    session_id: s.session_id,
                    title: s.title,
                });
            }
        }
        KeyCode::Char('f') => {
            if let Some(fm) = app.build_fork_modal() {
                app.modal = Some(Modal::Fork(fm));
            }
        }
        KeyCode::Char('v') => toggle_diff_view(app, ctx),
        KeyCode::Char('C') => {
            if let Some(sid) = app.active_session_id.clone() {
                app.modal = Some(Modal::Commit {
                    session_id: sid,
                    input: TextInput::default(),
                });
            }
        }
        KeyCode::Char('P') => {
            if let Some(sid) = app.active_session_id.clone() {
                app.busy_ops += 1;
                api::spawn_pull_back(ctx.api.clone(), ctx.tx.clone(), sid);
            }
        }
        KeyCode::Char('u') if app.main_view == MainView::Diff => {
            if let Some(sid) = app.active_session_id.clone() {
                let path = app
                    .diffs
                    .get(&sid)
                    .and_then(|d| d.files.get(app.diff_selected_file))
                    .map(|f| f.path.clone());
                app.modal = Some(Modal::RevertConfirm {
                    session_id: sid,
                    path,
                });
            }
        }
        KeyCode::Char('p') => {
            if let Some(sid) = app.active_session_id.clone() {
                app.busy_ops += 1;
                api::spawn_hibernate(ctx.api.clone(), ctx.tx.clone(), sid);
            }
        }
        KeyCode::Char('x') => {
            if let Some(sid) = app.active_session_id.clone() {
                app.busy_ops += 1;
                api::spawn_interrupt(ctx.api.clone(), ctx.tx.clone(), sid);
            }
        }
        KeyCode::Char('m') => open_move_modal(app, false),
        KeyCode::Char('D') => open_move_modal(app, true),
        KeyCode::Char('o') => trigger_forward_latest_port(app, ctx),
        KeyCode::Char('F') => {
            app.modal = Some(Modal::Fleet(FleetModal {
                selected_node: 0,
                updates: Vec::new(),
                tunnels: Vec::new(),
                lan_peers: Vec::new(),
                lan_pending: app.lan_pending.clone(),
                checking_updates: false,
            }));
            app.busy_ops += 1;
            api::spawn_load_fleet(ctx.api.clone(), ctx.tx.clone(), false);
        }
        _ => {}
    }
    false
}

fn handle_insert_key(app: &mut App, key: KeyEvent, ctx: &InputCtx<'_>) {
    match key.code {
        KeyCode::Esc => {
            app.input_mode = InputMode::Normal;
            app.focus = Focus::Timeline;
        }
        KeyCode::Tab => {
            app.prompt_mode = match app.prompt_mode {
                PromptMode::FollowUp => PromptMode::Steer,
                PromptMode::Steer => PromptMode::FollowUp,
            };
        }
        KeyCode::Enter
            if key.modifiers.contains(KeyModifiers::SHIFT)
                || key.modifiers.contains(KeyModifiers::ALT) =>
        {
            app.composer.insert_char('\n');
        }
        KeyCode::Enter => {
            let text = app.composer.text.trim().to_string();
            if text.is_empty() {
                return;
            }
            app.composer.clear();
            if text.starts_with('/') {
                handle_slash_command(app, &text, ctx);
                return;
            }
            if let Some(routed) = try_send_at_mention(app, &text, ctx) {
                if routed {
                    app.input_mode = InputMode::Normal;
                    return;
                }
            }
            if let Some(sid) = app.active_session_id.clone() {
                app.auto_follow = true;
                app.unseen_below = false;
                api::spawn_send_prompt(ctx.api.clone(), ctx.tx.clone(), sid, text, app.prompt_mode);
                app.input_mode = InputMode::Normal;
                app.focus = Focus::Timeline;
            }
        }
        KeyCode::Backspace => app.composer.backspace(),
        KeyCode::Delete => app.composer.delete(),
        KeyCode::Left => app.composer.move_left(),
        KeyCode::Right => app.composer.move_right(),
        KeyCode::Home => app.composer.move_home(),
        KeyCode::End => app.composer.move_end(),
        KeyCode::Char('w') if key.modifiers.contains(KeyModifiers::CONTROL) => {
            app.composer.delete_word_back();
        }
        KeyCode::Char('u') if key.modifiers.contains(KeyModifiers::CONTROL) => {
            app.composer.delete_to_start();
        }
        KeyCode::Char('a') if key.modifiers.contains(KeyModifiers::CONTROL) => {
            app.composer.move_home();
        }
        KeyCode::Char('e') if key.modifiers.contains(KeyModifiers::CONTROL) => {
            app.composer.move_end();
        }
        KeyCode::Char(c) if !key.modifiers.contains(KeyModifiers::CONTROL) => {
            app.composer.insert_char(c);
        }
        _ => {}
    }
}

fn handle_filter_key(app: &mut App, key: KeyEvent, ctx: &InputCtx<'_>) {
    match key.code {
        KeyCode::Esc => {
            app.sidebar_filter.clear();
            app.input_mode = InputMode::Normal;
        }
        KeyCode::Enter => {
            app.input_mode = InputMode::Normal;
            if let Some(first) = app.filtered_sessions().first().map(|s| s.session_id.clone()) {
                app.select_session_id(first.clone());
                load_if_needed(app, &first, ctx);
            }
        }
        KeyCode::Backspace => app.sidebar_filter.backspace(),
        KeyCode::Left => app.sidebar_filter.move_left(),
        KeyCode::Right => app.sidebar_filter.move_right(),
        KeyCode::Char(c) if !key.modifiers.contains(KeyModifiers::CONTROL) => {
            app.sidebar_filter.insert_char(c);
        }
        _ => {}
    }
}

fn handle_slash_command(app: &mut App, raw: &str, ctx: &InputCtx<'_>) {
    let mut parts = raw.splitn(2, ' ');
    let cmd = parts.next().unwrap_or("").to_ascii_lowercase();
    let arg = parts.next().map(str::trim).filter(|s| !s.is_empty());

    match cmd.as_str() {
        "/model" => {
            if let Some(val) = arg {
                if let Some(sid) = app.active_session_id.clone() {
                    let v = if val.eq_ignore_ascii_case("default") {
                        serde_json::Value::Null
                    } else {
                        serde_json::Value::String(val.to_string())
                    };
                    app.busy_ops += 1;
                    api::spawn_update_config(
                        ctx.api.clone(),
                        ctx.tx.clone(),
                        sid,
                        json!({ "model": v }),
                    );
                }
            } else if let Some(mut cm) = app.build_config_modal() {
                cm.section = ConfigSection::Model;
                app.modal = Some(Modal::Config(cm));
            }
            app.input_mode = InputMode::Normal;
        }
        "/effort" => {
            if let Some(val) = arg {
                if let Some(sid) = app.active_session_id.clone() {
                    let v = if val.eq_ignore_ascii_case("default") {
                        serde_json::Value::Null
                    } else {
                        serde_json::Value::String(val.to_string())
                    };
                    app.busy_ops += 1;
                    api::spawn_update_config(
                        ctx.api.clone(),
                        ctx.tx.clone(),
                        sid,
                        json!({ "effort": v }),
                    );
                }
            } else if let Some(mut cm) = app.build_config_modal() {
                cm.section = ConfigSection::Effort;
                app.modal = Some(Modal::Config(cm));
            }
            app.input_mode = InputMode::Normal;
        }
        "/mode" | "/review" => {
            if let Some(val) = arg {
                if let Some(sid) = app.active_session_id.clone() {
                    let v = if val.eq_ignore_ascii_case("default") {
                        serde_json::Value::Null
                    } else {
                        serde_json::Value::String(val.to_string())
                    };
                    app.busy_ops += 1;
                    api::spawn_update_config(
                        ctx.api.clone(),
                        ctx.tx.clone(),
                        sid,
                        json!({ "permission_mode": v }),
                    );
                }
            } else if let Some(mut cm) = app.build_config_modal() {
                cm.section = ConfigSection::Mode;
                app.modal = Some(Modal::Config(cm));
            }
            app.input_mode = InputMode::Normal;
        }
        "/diff" | "/changes" => {
            app.input_mode = InputMode::Normal;
            toggle_diff_view(app, ctx);
        }
        "/new" => {
            app.input_mode = InputMode::Normal;
            app.modal = Some(Modal::NewSession(app.build_new_session_modal()));
        }
        "/rename" => {
            app.input_mode = InputMode::Normal;
            if let Some(s) = app.active_session().cloned() {
                if let Some(title) = arg {
                    app.busy_ops += 1;
                    api::spawn_rename_session(
                        ctx.api.clone(),
                        ctx.tx.clone(),
                        s.session_id,
                        title.to_string(),
                    );
                } else {
                    app.modal = Some(Modal::Rename {
                        session_id: s.session_id,
                        input: TextInput::new(s.title),
                    });
                }
            }
        }
        "/fork" => {
            app.input_mode = InputMode::Normal;
            if let Some(fm) = app.build_fork_modal() {
                app.modal = Some(Modal::Fork(fm));
            }
        }
        "/move" => {
            app.input_mode = InputMode::Normal;
            open_move_modal(app, false);
        }
        "/drain" => {
            app.input_mode = InputMode::Normal;
            open_move_modal(app, true);
        }
        "/fleet" | "/agents" => {
            app.input_mode = InputMode::Normal;
            app.modal = Some(Modal::Fleet(FleetModal {
                selected_node: 0,
                updates: Vec::new(),
                tunnels: Vec::new(),
                lan_peers: Vec::new(),
                lan_pending: app.lan_pending.clone(),
                checking_updates: false,
            }));
            app.busy_ops += 1;
            api::spawn_load_fleet(ctx.api.clone(), ctx.tx.clone(), false);
        }
        "/pause" | "/hibernate" => {
            app.input_mode = InputMode::Normal;
            if let Some(sid) = app.active_session_id.clone() {
                app.busy_ops += 1;
                api::spawn_hibernate(ctx.api.clone(), ctx.tx.clone(), sid);
            }
        }
        "/stop" | "/interrupt" => {
            app.input_mode = InputMode::Normal;
            if let Some(sid) = app.active_session_id.clone() {
                app.busy_ops += 1;
                api::spawn_interrupt(ctx.api.clone(), ctx.tx.clone(), sid);
            }
        }
        "/help" => {
            app.input_mode = InputMode::Normal;
            app.modal = Some(Modal::Help { scroll: 0 });
        }
        _ => {
            app.set_toast(format!("Unknown command {cmd} — try /help"), true);
        }
    }
}

fn try_send_at_mention(app: &mut App, text: &str, ctx: &InputCtx<'_>) -> Option<bool> {
    let rest = text.strip_prefix('@')?;
    let (target_tok, body) = rest.split_once(char::is_whitespace)?;
    let body = body.trim();
    if body.is_empty() {
        return Some(false);
    }
    let from_id = app.active_session_id.clone()?;
    let target_l = target_tok.to_ascii_lowercase();
    let hit = app.sessions.iter().find(|s| {
        if s.session_id == from_id {
            return false;
        }
        let owner = s.owner_name.to_ascii_lowercase();
        let slug = s.title.to_ascii_lowercase().replace(' ', "-");
        if let Some((n, t)) = target_l.split_once('/') {
            owner.starts_with(n) && (slug.contains(t) || s.driver.eq_ignore_ascii_case(t))
        } else {
            s.session_id.eq_ignore_ascii_case(&target_l)
                || slug == target_l
                || owner == target_l
        }
    })?;
    let label = format!("@{}/{}", hit.owner_name, hit.title);
    api::spawn_send_envelope(
        ctx.api.clone(),
        ctx.tx.clone(),
        from_id,
        hit.session_id.clone(),
        label,
        body.to_string(),
    );
    Some(true)
}

fn handle_modal_key(app: &mut App, key: KeyEvent, ctx: &InputCtx<'_>) {
    let Some(mut modal) = app.modal.take() else {
        return;
    };

    let keep = match &mut modal {
        Modal::Help { scroll } => match key.code {
            KeyCode::Esc | KeyCode::Char('?') | KeyCode::Char('q') => false,
            KeyCode::Char('j') | KeyCode::Down => {
                *scroll = scroll.saturating_add(1);
                true
            }
            KeyCode::Char('k') | KeyCode::Up => {
                *scroll = scroll.saturating_sub(1);
                true
            }
            _ => true,
        },
        Modal::Config(m) => {
            if m.custom_model_editing {
                match key.code {
                    KeyCode::Esc => {
                        m.custom_model_editing = false;
                        true
                    }
                    KeyCode::Enter => {
                        let val = m.custom_model_input.text.trim().to_string();
                        let model_val = if val.is_empty() {
                            serde_json::Value::Null
                        } else {
                            serde_json::Value::String(val)
                        };
                        app.busy_ops += 1;
                        api::spawn_update_config(
                            ctx.api.clone(),
                            ctx.tx.clone(),
                            m.session_id.clone(),
                            json!({ "model": model_val }),
                        );
                        false
                    }
                    KeyCode::Backspace => {
                        m.custom_model_input.backspace();
                        true
                    }
                    KeyCode::Left => {
                        m.custom_model_input.move_left();
                        true
                    }
                    KeyCode::Right => {
                        m.custom_model_input.move_right();
                        true
                    }
                    KeyCode::Char(c) if !key.modifiers.contains(KeyModifiers::CONTROL) => {
                        m.custom_model_input.insert_char(c);
                        true
                    }
                    _ => true,
                }
            } else {
                match key.code {
                    KeyCode::Esc => false,
                    KeyCode::Tab | KeyCode::Right | KeyCode::Char('l') => {
                        m.section = m.section.next();
                        true
                    }
                    KeyCode::BackTab | KeyCode::Left | KeyCode::Char('h') => {
                        m.section = m.section.prev();
                        true
                    }
                    KeyCode::Char('1') => {
                        m.section = ConfigSection::Model;
                        true
                    }
                    KeyCode::Char('2') => {
                        m.section = ConfigSection::Effort;
                        true
                    }
                    KeyCode::Char('3') => {
                        m.section = ConfigSection::Mode;
                        true
                    }
                    KeyCode::Char('j') | KeyCode::Down => {
                        match m.section {
                            ConfigSection::Model if !m.model_options.is_empty() => {
                                m.model_idx = (m.model_idx + 1) % m.model_options.len();
                                sync_config_effort_list(m);
                            }
                            ConfigSection::Effort if !m.effort_options.is_empty() => {
                                m.effort_idx = (m.effort_idx + 1) % m.effort_options.len();
                            }
                            ConfigSection::Mode if !m.mode_options.is_empty() => {
                                m.mode_idx = (m.mode_idx + 1) % m.mode_options.len();
                            }
                            _ => {}
                        }
                        true
                    }
                    KeyCode::Char('k') | KeyCode::Up => {
                        match m.section {
                            ConfigSection::Model if !m.model_options.is_empty() => {
                                m.model_idx =
                                    (m.model_idx + m.model_options.len() - 1) % m.model_options.len();
                                sync_config_effort_list(m);
                            }
                            ConfigSection::Effort if !m.effort_options.is_empty() => {
                                m.effort_idx = (m.effort_idx + m.effort_options.len() - 1)
                                    % m.effort_options.len();
                            }
                            ConfigSection::Mode if !m.mode_options.is_empty() => {
                                m.mode_idx =
                                    (m.mode_idx + m.mode_options.len() - 1) % m.mode_options.len();
                            }
                            _ => {}
                        }
                        true
                    }
                    KeyCode::Enter => {
                        if m.section == ConfigSection::Model
                            && m.model_options
                                .get(m.model_idx)
                                .and_then(|(id, _, _)| id.as_deref())
                                == Some("__custom__")
                        {
                            m.custom_model_editing = true;
                            true
                        } else {
                            let model = m
                                .model_options
                                .get(m.model_idx)
                                .and_then(|(id, _, _)| id.clone())
                                .filter(|id| id != "__custom__");
                            let effort = m
                                .effort_options
                                .get(m.effort_idx)
                                .and_then(|(id, _)| id.clone());
                            let mode = m
                                .mode_options
                                .get(m.mode_idx)
                                .and_then(|(id, _, _)| id.clone());
                            app.busy_ops += 1;
                            api::spawn_update_config(
                                ctx.api.clone(),
                                ctx.tx.clone(),
                                m.session_id.clone(),
                                json!({
                                    "model": model,
                                    "effort": effort,
                                    "permission_mode": mode,
                                }),
                            );
                            false
                        }
                    }
                    _ => true,
                }
            }
        }
        Modal::NewSession(m) => {
            let is_text = matches!(
                m.field,
                NewSessionField::Workspace
                    | NewSessionField::Branch
                    | NewSessionField::Title
                    | NewSessionField::Prompt
            );
            match key.code {
                KeyCode::Esc => false,
                KeyCode::Tab | KeyCode::Down => {
                    let idx = NewSessionField::ALL
                        .iter()
                        .position(|f| *f == m.field)
                        .unwrap_or(0);
                    m.field = NewSessionField::ALL[(idx + 1) % NewSessionField::ALL.len()];
                    true
                }
                KeyCode::BackTab | KeyCode::Up => {
                    let idx = NewSessionField::ALL
                        .iter()
                        .position(|f| *f == m.field)
                        .unwrap_or(0);
                    m.field = NewSessionField::ALL
                        [(idx + NewSessionField::ALL.len() - 1) % NewSessionField::ALL.len()];
                    true
                }
                KeyCode::Left if !is_text => {
                    cycle_new_session_field(app, m, -1);
                    true
                }
                KeyCode::Right | KeyCode::Char(' ') if !is_text => {
                    cycle_new_session_field(app, m, 1);
                    true
                }
                KeyCode::Enter => {
                    let node_id = m.peers.get(m.peer_idx).map(|p| p.endpoint_id.clone());
                    let driver = m
                        .drivers
                        .get(m.driver_idx)
                        .map(|d| d.name.clone())
                        .unwrap_or_else(|| "mock".into());
                    let model = m
                        .model_options
                        .get(m.model_idx)
                        .and_then(|(id, _)| id.clone());
                    let permission_mode = m
                        .mode_options
                        .get(m.mode_idx)
                        .and_then(|(id, _)| id.clone());
                    let ws = m.workspace.text.trim();
                    let ws_path = if ws.is_empty() { "." } else { ws };
                    let title = m.title.text.trim();
                    let prompt = m.prompt.text.trim();
                    let branch = m.branch.text.trim();
                    let payload = json!({
                        "node_id": node_id,
                        "title": if title.is_empty() { None } else { Some(title) },
                        "driver": driver,
                        "model": model,
                        "permission_mode": permission_mode,
                        "workspace": { "path": ws_path },
                        "initial_prompt": if prompt.is_empty() { None } else { Some(prompt) },
                        "isolate_worktree": m.isolate_worktree,
                        "branch": if m.isolate_worktree && !branch.is_empty() { Some(branch) } else { None },
                    });
                    app.busy_ops += 1;
                    api::spawn_create_session(ctx.api.clone(), ctx.tx.clone(), payload);
                    false
                }
                _ if is_text => {
                    let inp = match m.field {
                        NewSessionField::Workspace => &mut m.workspace,
                        NewSessionField::Branch => &mut m.branch,
                        NewSessionField::Title => &mut m.title,
                        NewSessionField::Prompt => &mut m.prompt,
                        _ => &mut m.title,
                    };
                    edit_single_line(inp, key);
                    true
                }
                _ => true,
            }
        }
        Modal::Rename { session_id, input } => match key.code {
            KeyCode::Esc => false,
            KeyCode::Enter => {
                let title = input.text.trim().to_string();
                if !title.is_empty() {
                    app.busy_ops += 1;
                    api::spawn_rename_session(ctx.api.clone(), ctx.tx.clone(), session_id.clone(), title);
                }
                false
            }
            _ => {
                edit_single_line(input, key);
                true
            }
        },
        Modal::Commit { session_id, input } => match key.code {
            KeyCode::Esc => false,
            KeyCode::Enter => {
                let msg = input.text.trim().to_string();
                if !msg.is_empty() {
                    app.busy_ops += 1;
                    api::spawn_commit(ctx.api.clone(), ctx.tx.clone(), session_id.clone(), msg);
                }
                false
            }
            _ => {
                edit_single_line(input, key);
                true
            }
        },
        Modal::DeleteConfirm { session_id, title } => match key.code {
            KeyCode::Enter | KeyCode::Char('y') | KeyCode::Char('Y') => {
                app.busy_ops += 1;
                api::spawn_delete_session(
                    ctx.api.clone(),
                    ctx.tx.clone(),
                    session_id.clone(),
                    title.clone(),
                );
                false
            }
            KeyCode::Esc | KeyCode::Char('n') | KeyCode::Char('N') => false,
            _ => true,
        },
        Modal::RevertConfirm { session_id, path } => match key.code {
            KeyCode::Enter | KeyCode::Char('y') | KeyCode::Char('Y') => {
                app.busy_ops += 1;
                api::spawn_revert(
                    ctx.api.clone(),
                    ctx.tx.clone(),
                    session_id.clone(),
                    path.clone(),
                );
                false
            }
            KeyCode::Esc | KeyCode::Char('n') | KeyCode::Char('N') => false,
            _ => true,
        },
        Modal::Fork(m) => {
            let is_text = m.field == 3;
            match key.code {
                KeyCode::Esc => false,
                KeyCode::Tab | KeyCode::Down => {
                    m.field = (m.field + 1) % 4;
                    true
                }
                KeyCode::BackTab | KeyCode::Up => {
                    m.field = (m.field + 3) % 4;
                    true
                }
                KeyCode::Left if !is_text => {
                    cycle_fork_field(m, -1);
                    true
                }
                KeyCode::Right | KeyCode::Char(' ') if !is_text => {
                    cycle_fork_field(m, 1);
                    true
                }
                KeyCode::Enter => {
                    let drv = m.drivers.get(m.driver_idx).map(|d| d.name.clone());
                    let model = m
                        .model_options
                        .get(m.model_idx)
                        .and_then(|(id, _)| id.clone());
                    let mode = m
                        .mode_options
                        .get(m.mode_idx)
                        .and_then(|(id, _)| id.clone());
                    let title = m.title.text.trim();
                    let payload = json!({
                        "override_driver": drv,
                        "model": model,
                        "permission_mode": mode,
                        "title": if title.is_empty() { None } else { Some(title) },
                    });
                    app.busy_ops += 1;
                    api::spawn_fork_session(
                        ctx.api.clone(),
                        ctx.tx.clone(),
                        m.source_session_id.clone(),
                        payload,
                    );
                    false
                }
                _ if is_text => {
                    edit_single_line(&mut m.title, key);
                    true
                }
                _ => true,
            }
        }
        Modal::Move(m) => match key.code {
            KeyCode::Esc => false,
            KeyCode::Char('j') | KeyCode::Down if !m.peers.is_empty() => {
                m.selected = (m.selected + 1) % m.peers.len();
                true
            }
            KeyCode::Char('k') | KeyCode::Up if !m.peers.is_empty() => {
                m.selected = (m.selected + m.peers.len() - 1) % m.peers.len();
                true
            }
            KeyCode::Enter => {
                if let Some(peer) = m.peers.get(m.selected) {
                    app.busy_ops += 1;
                    if m.is_drain {
                        api::spawn_drain(ctx.api.clone(), ctx.tx.clone(), peer.endpoint_id.clone());
                    } else if let Some(ref sid) = m.session_id {
                        api::spawn_move_session(
                            ctx.api.clone(),
                            ctx.tx.clone(),
                            sid.clone(),
                            peer.endpoint_id.clone(),
                        );
                    }
                }
                false
            }
            _ => true,
        },
        Modal::Fleet(m) => match key.code {
            KeyCode::Esc | KeyCode::Char('q') => false,
            KeyCode::Char('j') | KeyCode::Down if !app.peers.is_empty() => {
                m.selected_node = (m.selected_node + 1) % app.peers.len();
                true
            }
            KeyCode::Char('k') | KeyCode::Up if !app.peers.is_empty() => {
                m.selected_node = (m.selected_node + app.peers.len() - 1) % app.peers.len();
                true
            }
            KeyCode::Char('r') => {
                let node_id = app
                    .peers
                    .get(m.selected_node)
                    .filter(|p| !p.is_local)
                    .map(|p| p.endpoint_id.clone());
                app.busy_ops += 1;
                api::spawn_refresh_drivers(ctx.api.clone(), ctx.tx.clone(), node_id);
                true
            }
            KeyCode::Char('u') => {
                m.checking_updates = true;
                app.busy_ops += 1;
                api::spawn_load_fleet(ctx.api.clone(), ctx.tx.clone(), true);
                true
            }
            KeyCode::Char('y') => {
                if let Some(req) = m.lan_pending.first() {
                    app.busy_ops += 1;
                    api::spawn_approve_lan_pair(
                        ctx.api.clone(),
                        ctx.tx.clone(),
                        req.request_id.clone(),
                    );
                }
                true
            }
            _ => true,
        },
    };

    if keep {
        app.modal = Some(modal);
    }
}

fn edit_single_line(inp: &mut TextInput, key: KeyEvent) {
    match key.code {
        KeyCode::Backspace => inp.backspace(),
        KeyCode::Delete => inp.delete(),
        KeyCode::Left => inp.move_left(),
        KeyCode::Right => inp.move_right(),
        KeyCode::Home => inp.move_home(),
        KeyCode::End => inp.move_end(),
        KeyCode::Char('w') if key.modifiers.contains(KeyModifiers::CONTROL) => {
            inp.delete_word_back();
        }
        KeyCode::Char('u') if key.modifiers.contains(KeyModifiers::CONTROL) => {
            inp.delete_to_start();
        }
        KeyCode::Char(c) if !key.modifiers.contains(KeyModifiers::CONTROL) => {
            inp.insert_char(c);
        }
        _ => {}
    }
}

fn sync_config_effort_list(m: &mut crate::state::ConfigModal) {
    let selected_model = m
        .model_options
        .get(m.model_idx)
        .and_then(|(id, _, _)| id.as_deref())
        .filter(|id| *id != "__custom__");
    let prev_effort = m
        .effort_options
        .get(m.effort_idx)
        .and_then(|(id, _)| id.clone());
    m.effort_options = build_effort_options(
        m.driver_desc.as_ref(),
        selected_model,
        prev_effort.as_deref(),
    );
    m.effort_idx = m
        .effort_options
        .iter()
        .position(|(id, _)| *id == prev_effort)
        .unwrap_or(0);
}

fn cycle_new_session_field(app: &App, m: &mut crate::state::NewSessionModal, delta: isize) {
    match m.field {
        NewSessionField::Node if !m.peers.is_empty() => {
            let n = m.peers.len() as isize;
            m.peer_idx = ((m.peer_idx as isize + delta).rem_euclid(n)) as usize;
            let pid = m.peers[m.peer_idx].endpoint_id.clone();
            m.drivers = app.drivers_for_node(&pid);
            m.driver_idx = App::pick_best_driver_idx(&m.drivers);
            let desc = m.drivers.get(m.driver_idx);
            m.model_options = build_simple_model_options(desc);
            m.model_idx = 0;
            m.mode_options = build_simple_mode_options(desc);
            m.mode_idx = 0;
        }
        NewSessionField::Driver if !m.drivers.is_empty() => {
            let n = m.drivers.len() as isize;
            m.driver_idx = ((m.driver_idx as isize + delta).rem_euclid(n)) as usize;
            let desc = m.drivers.get(m.driver_idx);
            m.model_options = build_simple_model_options(desc);
            m.model_idx = 0;
            m.mode_options = build_simple_mode_options(desc);
            m.mode_idx = 0;
        }
        NewSessionField::Model if !m.model_options.is_empty() => {
            let n = m.model_options.len() as isize;
            m.model_idx = ((m.model_idx as isize + delta).rem_euclid(n)) as usize;
        }
        NewSessionField::Mode if !m.mode_options.is_empty() => {
            let n = m.mode_options.len() as isize;
            m.mode_idx = ((m.mode_idx as isize + delta).rem_euclid(n)) as usize;
        }
        NewSessionField::Worktree => {
            m.isolate_worktree = !m.isolate_worktree;
        }
        _ => {}
    }
}

fn cycle_fork_field(m: &mut crate::state::ForkModal, delta: isize) {
    match m.field {
        0 if !m.drivers.is_empty() => {
            let n = m.drivers.len() as isize;
            m.driver_idx = ((m.driver_idx as isize + delta).rem_euclid(n)) as usize;
            let desc = m.drivers.get(m.driver_idx);
            m.model_options = build_simple_model_options(desc);
            m.model_idx = 0;
            m.mode_options = build_simple_mode_options(desc);
            m.mode_idx = 0;
        }
        1 if !m.model_options.is_empty() => {
            let n = m.model_options.len() as isize;
            m.model_idx = ((m.model_idx as isize + delta).rem_euclid(n)) as usize;
        }
        2 if !m.mode_options.is_empty() => {
            let n = m.mode_options.len() as isize;
            m.mode_idx = ((m.mode_idx as isize + delta).rem_euclid(n)) as usize;
        }
        _ => {}
    }
}

fn trigger_approval(app: &mut App, decision: ApprovalDecision, ctx: &InputCtx<'_>) {
    let Some(sid) = app.active_session_id.clone() else {
        return;
    };
    let Some(first) = app.active_approvals().first().cloned() else {
        app.set_toast("No pending approval on this session", false);
        return;
    };
    app.busy_ops += 1;
    api::spawn_resolve_approval(
        ctx.api.clone(),
        ctx.tx.clone(),
        sid,
        first.approval_id,
        decision,
    );
}

fn toggle_diff_view(app: &mut App, ctx: &InputCtx<'_>) {
    if app.main_view == MainView::Diff {
        app.main_view = MainView::Chat;
        return;
    }
    if let Some(sid) = app.active_session_id.clone() {
        app.main_view = MainView::Diff;
        app.focus = Focus::Timeline;
        app.diff_selected_file = 0;
        app.diff_scroll = 0;
        app.busy_ops += 1;
        api::spawn_load_diff(ctx.api.clone(), ctx.tx.clone(), sid);
    }
}

fn open_move_modal(app: &mut App, is_drain: bool) {
    let cur_owner = app.active_session().map(|s| s.owner_node.clone());
    let local_id = app.info.as_ref().map(|i| i.node_id.clone());
    let peers: Vec<_> = app
        .peers
        .iter()
        .filter(|p| {
            if is_drain {
                !p.is_local && Some(p.endpoint_id.as_str()) != local_id.as_deref()
            } else {
                Some(p.endpoint_id.as_str()) != cur_owner.as_deref()
            }
        })
        .cloned()
        .collect();
    app.modal = Some(Modal::Move(MoveModal {
        is_drain,
        session_id: app.active_session_id.clone(),
        peers,
        selected: 0,
    }));
}

fn trigger_forward_latest_port(app: &mut App, ctx: &InputCtx<'_>) {
    let Some(s) = app.active_session().cloned() else {
        return;
    };
    let port = app
        .events
        .get(&s.session_id)
        .and_then(|evs| {
            evs.iter().rev().find_map(|e| match &e.kind {
                EventKind::PortExposed { port, .. } => Some(*port),
                _ => None,
            })
        });
    if let Some(p) = port {
        app.busy_ops += 1;
        api::spawn_open_tunnel(ctx.api.clone(), ctx.tx.clone(), s.owner_node, p);
    } else {
        app.set_toast("No exposed port in this session (use `wisp forward`)", false);
    }
}

pub fn load_if_needed(app: &mut App, session_id: &str, ctx: &InputCtx<'_>) {
    let after_seq = app
        .events
        .get(session_id)
        .and_then(|evs| evs.last())
        .map(|e| e.seq)
        .unwrap_or(0);
    api::spawn_load_session_details(
        ctx.api.clone(),
        ctx.tx.clone(),
        session_id.to_string(),
        after_seq,
    );
}
