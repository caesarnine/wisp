use crate::api::{self, ActionResult, ApiClient};
use crate::state::{
    App, CompletionItem, CompletionKind, ConfigSection, DiffCommentChip, FleetModal, Focus,
    InputMode, InspectTarget, MainView, Modal, MoveModal, NewSessionField, QuickSwitcherModal,
    RightSplit, TextInput, build_effort_options, build_simple_mode_options,
    build_simple_model_options,
};
use crate::theme;
use crate::ui::modals::{SwitcherAction, build_quick_switcher_items};
use crossterm::event::{
    KeyCode, KeyEvent, KeyEventKind, KeyModifiers, MouseButton, MouseEvent, MouseEventKind,
};
use serde_json::json;
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
use wisp_proto::{ApprovalDecision, EventKind, PromptMode, SessionState};

const SLASH_SPECS: &[(&str, &str)] = &[
    ("/compact", "Compact conversation context"),
    ("/model", "Switch or configure model"),
    ("/effort", "Switch reasoning effort"),
    ("/mode", "Switch review mode"),
    ("/diff", "Toggle Git Changes diff split"),
    ("/archive", "Archive or restore active session"),
    ("/push", "Push current git branch upstream"),
    ("/new", "Start a new session"),
    ("/rename", "Rename active session"),
    ("/fork", "Fork active session"),
    ("/move", "Move session to another machine"),
    ("/drain", "Move all local sessions to a server"),
    ("/fleet", "Inspect machines, agents & tunnels"),
    ("/pause", "Pause (hibernate) session"),
    ("/stop", "Interrupt running turn"),
    ("/theme", "Switch theme (dark / light / ansi)"),
    ("/help", "Open shortcuts reference"),
];

pub struct InputCtx<'a> {
    pub api: &'a ApiClient,
    pub tx: &'a mpsc::UnboundedSender<ActionResult>,
}

/// Returns `true` if the application should quit.
pub fn handle_key(app: &mut App, key: KeyEvent, ctx: &InputCtx<'_>) -> bool {
    if key.kind != KeyEventKind::Press {
        return false;
    }

    // Contextual Ctrl+C: leader → modal → drawer → popover → filter → clear draft → interrupt → double-tap quit
    if key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Char('c') {
        if app.leader_pending.take().is_some() {
            app.last_ctrl_c = None;
            return false;
        }
        if app.modal.is_some() {
            app.modal = None;
            app.last_ctrl_c = None;
            return false;
        }
        if app.sidebar_overlay {
            app.sidebar_overlay = false;
            app.last_ctrl_c = None;
            return false;
        }
        if app.input_mode == InputMode::Insert && app.completion.open {
            app.completion.close();
            app.last_ctrl_c = None;
            return false;
        }
        if app.input_mode == InputMode::Filter {
            app.sidebar_filter.clear();
            app.input_mode = InputMode::Normal;
            app.last_ctrl_c = None;
            return false;
        }
        if !app.composer.is_empty() {
            app.composer.clear();
            app.history_idx = None;
            app.completion.close();
            app.last_ctrl_c = None;
            app.set_toast("Draft cleared", false);
            return false;
        }
        if let Some(s) = app.active_session() {
            if s.state == SessionState::Running {
                let sid = s.session_id.clone();
                app.busy_ops += 1;
                api::spawn_interrupt(ctx.api.clone(), ctx.tx.clone(), sid);
                app.last_ctrl_c = None;
                return false;
            }
        }
        if app
            .last_ctrl_c
            .map(|t| t.elapsed() <= Duration::from_millis(1500))
            .unwrap_or(false)
        {
            return true;
        }
        app.last_ctrl_c = Some(Instant::now());
        app.set_toast("Press Ctrl+C again to quit (or Ctrl+X q)", false);
        return false;
    }
    app.last_ctrl_c = None;

    if app.modal.is_some() {
        app.leader_pending = None;
        handle_modal_key(app, key, ctx);
        return false;
    }

    // Active Ctrl+X leader chord dispatch (Which-Key)
    if app.leader_pending.take().is_some() {
        return handle_leader_key(app, key, ctx);
    }

    // Global Ctrl+X Leader chord (works in Type, Browse, and Filter modes)
    if key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Char('x') {
        app.completion.close();
        app.leader_pending = Some(Instant::now());
        return false;
    }

    // Global Ctrl+K and Ctrl+P Command Palette / Quick Switcher (works EVERYWHERE, including Type mode!)
    if key.modifiers.contains(KeyModifiers::CONTROL)
        && matches!(key.code, KeyCode::Char('k') | KeyCode::Char('p'))
    {
        app.sidebar_overlay = false;
        app.completion.close();
        app.modal = Some(Modal::QuickSwitcher(QuickSwitcherModal {
            query: TextInput::default(),
            selected: 0,
        }));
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

fn handle_leader_key(app: &mut App, key: KeyEvent, ctx: &InputCtx<'_>) -> bool {
    match key.code {
        KeyCode::Esc => {}
        KeyCode::Char('q') => return true,
        KeyCode::Char('d') | KeyCode::Char('v') => toggle_diff_view(app, ctx),
        KeyCode::Char('a') => trigger_archive_toggle(app, ctx),
        KeyCode::Char('u') => trigger_undo_archive(app, ctx),
        KeyCode::Char('n') => {
            app.modal = Some(Modal::NewSession(app.build_new_session_modal()));
        }
        KeyCode::Char('f') => open_fleet_modal(app, ctx),
        KeyCode::Char('m') | KeyCode::Char('c') => {
            if let Some(cm) = app.build_config_modal() {
                app.modal = Some(Modal::Config(cm));
            } else {
                app.set_toast("Select a session first", false);
            }
        }
        KeyCode::Char('e') => {
            app.pending_editor_launch = true;
        }
        KeyCode::Char('!') => {
            if let Some(sid) = app.jump_next_attention() {
                app.main_view = MainView::Chat;
                app.sidebar_overlay = false;
                load_if_needed(app, &sid, ctx);
            } else {
                app.set_toast("All caught up — no approvals, failures, or unread sessions", false);
            }
        }
        KeyCode::Char('j') | KeyCode::Down => {
            if let Some(sid) = app.select_next_session(1) {
                load_if_needed(app, &sid, ctx);
            }
        }
        KeyCode::Char('k') | KeyCode::Up => {
            if let Some(sid) = app.select_next_session(-1) {
                load_if_needed(app, &sid, ctx);
            }
        }
        KeyCode::Char('b') => {
            if app.last_terminal_width < 88 {
                app.sidebar_overlay = !app.sidebar_overlay;
            } else {
                app.sidebar_visible = !app.sidebar_visible;
            }
        }
        KeyCode::Char('g') => {
            app.sort_mode = app.sort_mode.next();
            app.sort_sessions();
            app.set_toast(format!("Grouping: {}", app.sort_mode.label()), false);
        }
        KeyCode::Char('y') => trigger_osc52_yank(app),
        KeyCode::Char('M') => {
            app.mouse_captured = !app.mouse_captured;
            app.pending_mouse_toggle = Some(app.mouse_captured);
            app.set_toast(
                if app.mouse_captured {
                    "Mouse capture ON"
                } else {
                    "Mouse capture OFF — drag to select text"
                },
                false,
            );
        }
        KeyCode::Char('o') => {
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
        KeyCode::Char('T') => {
            app.theme_mode = app.theme_mode.next();
            app.set_toast(format!("Theme: {}", app.theme_mode.label()), false);
        }
        KeyCode::Char('x') => {
            if let Some(sid) = app.active_session_id.clone() {
                app.busy_ops += 1;
                api::spawn_interrupt(ctx.api.clone(), ctx.tx.clone(), sid);
            }
        }
        KeyCode::Char('p') => {
            if let Some(sid) = app.active_session_id.clone() {
                app.busy_ops += 1;
                api::spawn_hibernate(ctx.api.clone(), ctx.tx.clone(), sid);
            }
        }
        KeyCode::Char('l') | KeyCode::Char('L') => {
            app.plan_expanded = !app.plan_expanded;
            app.set_toast(
                if app.plan_expanded {
                    "Plan checklist expanded"
                } else {
                    "Plan checklist collapsed"
                },
                false,
            );
        }
        KeyCode::Char('?') => {
            app.modal = Some(Modal::Help { scroll: 0 });
        }
        _ => {}
    }
    false
}

pub fn handle_paste(app: &mut App, text: &str) {
    if let Some(ref mut modal) = app.modal {
        match modal {
            Modal::Rename { input, .. }
            | Modal::Commit { input, .. }
            | Modal::DenyReason { input, .. }
            | Modal::DiffComment { input, .. } => {
                input.insert_str(text.trim_end_matches(['\r', '\n']));
            }
            Modal::QuickSwitcher(m) => {
                m.query.insert_str(text.trim_end_matches(['\r', '\n']));
                m.selected = 0;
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
            if rect_contains(app.regions.diff_pane, pos) || app.main_view == MainView::Diff {
                app.diff_scroll = app.diff_scroll.saturating_sub(3);
            } else {
                app.auto_follow = false;
                app.scroll_offset = app.scroll_offset.saturating_sub(3);
            }
        }
        MouseEventKind::ScrollDown => {
            if rect_contains(app.regions.diff_pane, pos) || app.main_view == MainView::Diff {
                app.diff_scroll = app.diff_scroll.saturating_add(3).min(app.diff_last_max_scroll);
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
            if rect_contains(app.regions.approve_inspect_btn, pos) {
                open_approval_inspector(app);
                return;
            }
            if let Some((_, peer_sid)) = app
                .regions
                .thread_peer_pills
                .iter()
                .find(|(r, _)| rect_contains(*r, pos))
                .cloned()
            {
                app.select_session_id(peer_sid.clone());
                load_if_needed(app, &peer_sid, ctx);
                return;
            }
            if app.main_view == MainView::Diff {
                if let Some((_, file_idx)) = app
                    .regions
                    .diff_file_rows
                    .iter()
                    .find(|(r, _)| rect_contains(*r, pos))
                    .copied()
                {
                    app.diff_selected_file = file_idx;
                    app.diff_scroll = 0;
                    app.focus = Focus::Timeline;
                    return;
                }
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
            if let Some((_, target)) = app
                .regions
                .sidebar_child_rows
                .iter()
                .find(|(r, _)| rect_contains(*r, pos))
                .cloned()
            {
                if let InspectTarget::Linked(ref child_sid) = target {
                    load_if_needed(app, child_sid, ctx);
                }
                app.right_split = RightSplit::Inspect(target);
                app.sidebar_overlay = false;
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
                app.sidebar_overlay = false;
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
    let diff_open = app.main_view == MainView::Diff || app.right_split == RightSplit::Diff;

    // Ctrl+D / Ctrl+U half-page scrolling in Browse mode
    if key.modifiers.contains(KeyModifiers::CONTROL) {
        match key.code {
            KeyCode::Char('d') => {
                if diff_open {
                    app.diff_scroll = app
                        .diff_scroll
                        .saturating_add(12)
                        .min(app.diff_last_max_scroll);
                } else {
                    app.scroll_offset = app
                        .scroll_offset
                        .saturating_add(12)
                        .min(app.last_max_scroll);
                    if app.scroll_offset >= app.last_max_scroll {
                        app.auto_follow = true;
                        app.unseen_below = false;
                    }
                }
                return false;
            }
            KeyCode::Char('u') => {
                if diff_open {
                    app.diff_scroll = app.diff_scroll.saturating_sub(12);
                } else {
                    app.auto_follow = false;
                    app.scroll_offset = app.scroll_offset.saturating_sub(12);
                }
                return false;
            }
            _ => {}
        }
    }

    match key.code {
        KeyCode::Esc if app.sidebar_overlay => {
            app.sidebar_overlay = false;
            app.focus = Focus::Timeline;
        }
        KeyCode::Esc if app.right_split != RightSplit::None => {
            app.right_split = RightSplit::None;
        }
        KeyCode::Char('?') => {
            app.modal = Some(Modal::Help { scroll: 0 });
        }
        KeyCode::Char('b') => {
            if app.last_terminal_width < 88 {
                app.sidebar_overlay = !app.sidebar_overlay;
                app.focus = if app.sidebar_overlay {
                    Focus::Sidebar
                } else {
                    Focus::Timeline
                };
            } else {
                app.sidebar_visible = !app.sidebar_visible;
            }
        }
        KeyCode::Char('h') => {
            app.focus = Focus::Sidebar;
        }
        KeyCode::Char('l') => {
            app.focus = Focus::Timeline;
            app.sidebar_overlay = false;
        }
        KeyCode::Tab => {
            if diff_open && app.focus != Focus::Sidebar {
                switch_diff_file(app, 1);
            } else {
                app.focus = match app.focus {
                    Focus::Sidebar => {
                        app.sidebar_overlay = false;
                        Focus::Timeline
                    }
                    Focus::Timeline => Focus::Sidebar,
                    Focus::Composer => Focus::Sidebar,
                };
            }
        }
        KeyCode::BackTab => {
            if diff_open && app.focus != Focus::Sidebar {
                switch_diff_file(app, -1);
            } else {
                cycle_review_mode(app, ctx);
            }
        }
        KeyCode::Char(']') if diff_open => {
            switch_diff_file(app, 1);
        }
        KeyCode::Char('[') if diff_open => {
            switch_diff_file(app, -1);
        }
        KeyCode::Char('n') if diff_open => {
            jump_diff_hunk(app, 1);
        }
        KeyCode::Char('N') if diff_open => {
            jump_diff_hunk(app, -1);
        }
        KeyCode::Char('w') if diff_open => {
            app.diff_wrap = !app.diff_wrap;
            app.set_toast(
                if app.diff_wrap {
                    "Diff line wrap ON"
                } else {
                    "Diff line wrap OFF"
                },
                false,
            );
        }
        KeyCode::Char('s') if diff_open => {
            app.diff_scope = app.diff_scope.toggle();
            app.diff_selected_file = 0;
            app.diff_file_scroll = 0;
            app.diff_scroll = 0;
            if let Some(sid) = app.active_session_id.clone() {
                app.busy_ops += 1;
                api::spawn_load_diff_scoped(
                    ctx.api.clone(),
                    ctx.tx.clone(),
                    sid,
                    app.diff_scope.as_str(),
                    false,
                );
            }
            app.set_toast(format!("Diff scope: {}", app.diff_scope.label()), false);
        }
        KeyCode::Char('i') => {
            if app.active_session().is_some() {
                app.sidebar_overlay = false;
                app.input_mode = InputMode::Insert;
                app.focus = Focus::Composer;
                ensure_workspace_files_loaded(app, ctx);
            } else {
                app.set_toast("No session selected — press [n] to start one", false);
            }
        }
        KeyCode::Char('/') => {
            app.input_mode = InputMode::Filter;
            if app.last_terminal_width < 88 {
                app.sidebar_overlay = true;
            } else {
                app.sidebar_visible = true;
            }
            app.focus = Focus::Sidebar;
        }
        KeyCode::Char('g') => {
            app.sort_mode = app.sort_mode.next();
            app.sort_sessions();
            app.set_toast(format!("Grouping: {}", app.sort_mode.label()), false);
        }
        KeyCode::Char('j') | KeyCode::Down => {
            if diff_open && app.focus != Focus::Sidebar {
                app.diff_scroll = app.diff_scroll.saturating_add(1).min(app.diff_last_max_scroll);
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
            if diff_open && app.focus != Focus::Sidebar {
                app.diff_scroll = app.diff_scroll.saturating_sub(1);
            } else if app.focus == Focus::Timeline {
                app.auto_follow = false;
                app.scroll_offset = app.scroll_offset.saturating_sub(1);
            } else if let Some(sid) = app.select_next_session(-1) {
                load_if_needed(app, &sid, ctx);
            }
        }
        KeyCode::PageUp => {
            if diff_open {
                app.diff_scroll = app.diff_scroll.saturating_sub(12);
            } else {
                app.auto_follow = false;
                app.scroll_offset = app.scroll_offset.saturating_sub(12);
            }
        }
        KeyCode::PageDown => {
            if diff_open {
                app.diff_scroll = app.diff_scroll.saturating_add(12).min(app.diff_last_max_scroll);
            } else {
                app.scroll_offset = app.scroll_offset.saturating_add(12).min(app.last_max_scroll);
                if app.scroll_offset >= app.last_max_scroll {
                    app.auto_follow = true;
                    app.unseen_below = false;
                }
            }
        }
        KeyCode::Char('G') | KeyCode::End => {
            if diff_open {
                app.diff_scroll = app.diff_last_max_scroll;
            } else {
                app.auto_follow = true;
                app.unseen_below = false;
                app.scroll_offset = app.last_max_scroll;
            }
        }
        KeyCode::Char('!') => {
            if let Some(sid) = app.jump_next_attention() {
                app.main_view = MainView::Chat;
                app.sidebar_overlay = false;
                load_if_needed(app, &sid, ctx);
            } else {
                app.set_toast("All caught up — no approvals, failures, or unread sessions", false);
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
        KeyCode::Char('T') => {
            app.theme_mode = app.theme_mode.next();
            app.set_toast(format!("Theme: {}", app.theme_mode.label()), false);
        }
        KeyCode::Char('e') => trigger_archive_toggle(app, ctx),
        KeyCode::Char('u') if !diff_open => trigger_undo_archive(app, ctx),
        KeyCode::Char('o') => {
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
        KeyCode::Char('y') => trigger_osc52_yank(app),
        KeyCode::Char('M') => {
            app.mouse_captured = !app.mouse_captured;
            app.pending_mouse_toggle = Some(app.mouse_captured);
            app.set_toast(
                if app.mouse_captured {
                    "Mouse capture ON"
                } else {
                    "Mouse capture OFF — drag to select text"
                },
                false,
            );
        }
        KeyCode::Char('I') => open_approval_inspector(app),
        KeyCode::Enter => {
            if app.focus == Focus::Sidebar {
                app.sidebar_overlay = false;
                if app.vim_mode {
                    app.focus = Focus::Timeline;
                } else {
                    app.input_mode = InputMode::Insert;
                    app.focus = Focus::Composer;
                }
            } else if !app.active_approvals().is_empty() {
                open_approval_inspector(app);
            } else if !app.vim_mode && app.active_session().is_some() {
                app.input_mode = InputMode::Insert;
                app.focus = Focus::Composer;
            }
        }
        KeyCode::Char('a') => trigger_approval(app, ApprovalDecision::AllowOnce, ctx),
        KeyCode::Char('s') => trigger_approval(app, ApprovalDecision::AllowSession, ctx),
        KeyCode::Char('A') => {
            if !app.active_approvals().is_empty() {
                trigger_approval(app, ApprovalDecision::AllowSession, ctx);
            } else {
                app.show_archived_sidebar = !app.show_archived_sidebar;
                app.set_toast(
                    if app.show_archived_sidebar {
                        "Showing archived sessions"
                    } else {
                        "Hiding archived sessions"
                    },
                    false,
                );
            }
        }
        KeyCode::Char('d') => trigger_approval(app, ApprovalDecision::Deny { reason: None }, ctx),
        KeyCode::Char('c') => {
            if diff_open {
                if let Some(sid) = app.active_session_id.clone() {
                    if let Some(file) = app
                        .diffs
                        .get(&sid)
                        .and_then(|d| d.files.get(app.diff_selected_file))
                        .map(|f| f.path.clone())
                    {
                        app.modal = Some(Modal::DiffComment {
                            file,
                            line: app.diff_cursor_line.max(1),
                            snippet: app.diff_cursor_snippet.clone(),
                            input: TextInput::default(),
                        });
                    }
                }
            } else if let Some(cm) = app.build_config_modal() {
                app.modal = Some(Modal::Config(cm));
            } else {
                app.set_toast("Select a session first", false);
            }
        }
        KeyCode::Char('n') => {
            app.modal = Some(Modal::NewSession(app.build_new_session_modal()));
        }
        KeyCode::Char('r') => {
            if diff_open {
                if let Some(sid) = app.active_session_id.clone() {
                    if let Some(path) = app
                        .diffs
                        .get(&sid)
                        .and_then(|d| d.files.get(app.diff_selected_file))
                        .map(|f| f.path.clone())
                    {
                        let key = format!("{sid}::{path}");
                        let added = if app.diff_reviewed_files.contains(&key) {
                            app.diff_reviewed_files.remove(&key);
                            false
                        } else {
                            app.diff_reviewed_files.insert(key);
                            true
                        };
                        app.set_toast(
                            if added {
                                format!("Marked {path} reviewed ✓")
                            } else {
                                format!("Unmarked {path}")
                            },
                            false,
                        );
                    }
                }
            } else if let Some(s) = app.active_session().cloned() {
                app.modal = Some(Modal::Rename {
                    session_id: s.session_id,
                    input: TextInput::new(s.title),
                });
            }
        }
        KeyCode::Char('R') if diff_open => {
            if let Some(sid) = app.active_session_id.clone() {
                app.busy_ops += 1;
                api::spawn_load_diff_scoped(
                    ctx.api.clone(),
                    ctx.tx.clone(),
                    sid,
                    app.diff_scope.as_str(),
                    false,
                );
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
        KeyCode::Char('u') if diff_open => {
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
        KeyCode::Char('m') => open_move_modal(app, false),
        KeyCode::Char('D') => {
            if let Some(apr) = app.active_approvals().first().cloned() {
                app.modal = Some(Modal::DenyReason {
                    session_id: apr.session_id,
                    approval_id: apr.approval_id,
                    tool: apr.tool,
                    input: TextInput::default(),
                });
            } else {
                open_move_modal(app, true);
            }
        }
        KeyCode::Char('F') => open_fleet_modal(app, ctx),
        KeyCode::Char('O') => trigger_forward_latest_port(app, ctx),
        KeyCode::Char('L') => {
            app.plan_expanded = !app.plan_expanded;
        }
        _ => {}
    }
    false
}

fn handle_insert_key(app: &mut App, key: KeyEvent, ctx: &InputCtx<'_>) {
    // Handle active /slash, @session or @file completion popover first
    if app.completion.open && !app.completion.items.is_empty() {
        let len = app.completion.items.len();
        match key.code {
            KeyCode::Down => {
                app.completion.selected = (app.completion.selected + 1) % len;
                return;
            }
            KeyCode::Up => {
                app.completion.selected = (app.completion.selected + len - 1) % len;
                return;
            }
            KeyCode::Esc => {
                app.completion.close();
                return;
            }
            KeyCode::Tab => {
                accept_completion(app, false, ctx);
                return;
            }
            KeyCode::Enter
                if !key.modifiers.contains(KeyModifiers::SHIFT)
                    && !key.modifiers.contains(KeyModifiers::ALT) =>
            {
                accept_completion(app, true, ctx);
                return;
            }
            _ => {}
        }
    }

    match key.code {
        KeyCode::Esc => {
            app.completion.close();
            app.input_mode = InputMode::Normal;
            app.focus = Focus::Timeline;
        }
        KeyCode::BackTab => {
            cycle_review_mode(app, ctx);
        }
        KeyCode::Tab => {
            app.prompt_mode = match app.prompt_mode {
                PromptMode::FollowUp => PromptMode::Steer,
                PromptMode::Steer => PromptMode::FollowUp,
            };
        }
        KeyCode::Char('g') if key.modifiers.contains(KeyModifiers::CONTROL) => {
            app.pending_editor_launch = true;
        }
        KeyCode::PageUp => {
            app.auto_follow = false;
            app.scroll_offset = app.scroll_offset.saturating_sub(12);
        }
        KeyCode::PageDown => {
            app.scroll_offset = app.scroll_offset.saturating_add(12).min(app.last_max_scroll);
            if app.scroll_offset >= app.last_max_scroll {
                app.auto_follow = true;
                app.unseen_below = false;
            }
        }
        KeyCode::Char('j') if key.modifiers.contains(KeyModifiers::CONTROL) => {
            // Universal Ctrl+J newline (works even when terminal swallows Shift+Enter!)
            app.composer.insert_char('\n');
            app.completion.close();
        }
        KeyCode::Enter
            if key.modifiers.contains(KeyModifiers::SHIFT)
                || key.modifiers.contains(KeyModifiers::ALT) =>
        {
            app.composer.insert_char('\n');
            app.completion.close();
        }
        KeyCode::Enter => {
            let text = app.composer.text.trim().to_string();
            if text.is_empty() && app.composer_comments.is_empty() {
                return;
            }
            app.completion.close();
            app.composer.clear();
            app.history_idx = None;
            app.history_draft.clear();

            if text.starts_with('/') && app.composer_comments.is_empty() {
                handle_slash_command(app, &text, ctx);
                return;
            }

            // Prepend attached inline diff comment chips if any
            let final_text = if app.composer_comments.is_empty() {
                text.clone()
            } else {
                let chips: Vec<String> = app
                    .composer_comments
                    .drain(..)
                    .map(|c| {
                        if c.snippet.trim().is_empty() {
                            format!("- `{}:{}`: {}", c.file, c.line, c.note)
                        } else {
                            format!("- `{}:{}` (`{}`): {}", c.file, c.line, c.snippet.trim(), c.note)
                        }
                    })
                    .collect();
                if text.is_empty() {
                    format!("Review comments:\n{}", chips.join("\n"))
                } else {
                    format!("Review comments:\n{}\n\n{text}", chips.join("\n"))
                }
            };

            match try_send_at_mention(app, &final_text, ctx) {
                AtMentionOutcome::Sent => {
                    record_prompt_history(app, &final_text);
                    if app.vim_mode {
                        app.input_mode = InputMode::Normal;
                    }
                    return;
                }
                AtMentionOutcome::UnresolvedTarget(bad_tok) => {
                    // Prevent silent fallthrough of typoed @target to the active LLM!
                    app.composer = TextInput::new(final_text);
                    app.set_toast(
                        format!("No session matched '@{bad_tok}' — use @ autocomplete"),
                        true,
                    );
                    return;
                }
                AtMentionOutcome::NotAMention => {}
            }
            if let Some(sid) = app.active_session_id.clone() {
                let is_running = app
                    .active_session()
                    .map(|s| s.state == SessionState::Running)
                    .unwrap_or(false);
                if is_running && app.prompt_mode == PromptMode::FollowUp {
                    app.queued_prompts
                        .entry(sid.clone())
                        .or_default()
                        .push(final_text.clone());
                }
                record_prompt_history(app, &final_text);
                app.auto_follow = true;
                app.unseen_below = false;
                api::spawn_send_prompt(
                    ctx.api.clone(),
                    ctx.tx.clone(),
                    sid,
                    final_text,
                    app.prompt_mode,
                );
                // Type-First default stays in Type mode; --vim returns to Normal mode.
                if app.vim_mode {
                    app.input_mode = InputMode::Normal;
                    app.focus = Focus::Timeline;
                }
            } else {
                // Composer-First New Session Canvas: typing & pressing Enter launches a new session!
                let modal = app.build_new_session_modal();
                let node_id = modal.peers.get(modal.peer_idx).map(|p| p.endpoint_id.clone());
                let driver = modal
                    .drivers
                    .get(modal.driver_idx)
                    .map(|d| d.name.clone())
                    .unwrap_or_else(|| "claude".into());
                let title = final_text.chars().take(48).collect::<String>();
                let payload = json!({
                    "node_id": node_id,
                    "title": title,
                    "driver": driver,
                    "permission_mode": app.settings.default_permission_mode,
                    "workspace": { "path": modal.workspace.text.trim() },
                    "initial_prompt": final_text,
                    "isolate_worktree": app.settings.default_worktree,
                });
                app.busy_ops += 1;
                api::spawn_create_session(ctx.api.clone(), ctx.tx.clone(), payload);
            }
        }
        KeyCode::Up => {
            if !app.composer.move_up() {
                recall_history(app, -1);
            }
            update_completion(app, ctx);
        }
        KeyCode::Down => {
            if !app.composer.move_down() {
                recall_history(app, 1);
            }
            update_completion(app, ctx);
        }
        KeyCode::Left if key.modifiers.contains(KeyModifiers::ALT) => {
            app.composer.move_word_left();
            update_completion(app, ctx);
        }
        KeyCode::Right if key.modifiers.contains(KeyModifiers::ALT) => {
            app.composer.move_word_right();
            update_completion(app, ctx);
        }
        KeyCode::Char('b') if key.modifiers.contains(KeyModifiers::ALT) => {
            app.composer.move_word_left();
            update_completion(app, ctx);
        }
        KeyCode::Char('f') if key.modifiers.contains(KeyModifiers::ALT) => {
            app.composer.move_word_right();
            update_completion(app, ctx);
        }
        KeyCode::Backspace => {
            app.composer.backspace();
            update_completion(app, ctx);
        }
        KeyCode::Delete => {
            app.composer.delete();
            update_completion(app, ctx);
        }
        KeyCode::Left => {
            app.composer.move_left();
            update_completion(app, ctx);
        }
        KeyCode::Right => {
            app.composer.move_right();
            update_completion(app, ctx);
        }
        KeyCode::Home => {
            app.composer.move_home();
            update_completion(app, ctx);
        }
        KeyCode::End => {
            app.composer.move_end();
            update_completion(app, ctx);
        }
        KeyCode::Char('w') if key.modifiers.contains(KeyModifiers::CONTROL) => {
            app.composer.delete_word_back();
            update_completion(app, ctx);
        }
        KeyCode::Char('u') if key.modifiers.contains(KeyModifiers::CONTROL) => {
            app.composer.delete_to_start();
            update_completion(app, ctx);
        }
        KeyCode::Char('a') if key.modifiers.contains(KeyModifiers::CONTROL) => {
            app.composer.move_home();
            update_completion(app, ctx);
        }
        KeyCode::Char('e') if key.modifiers.contains(KeyModifiers::CONTROL) => {
            app.composer.move_end();
            update_completion(app, ctx);
        }
        KeyCode::Char(c) if !key.modifiers.contains(KeyModifiers::CONTROL) => {
            app.composer.insert_char(c);
            update_completion(app, ctx);
        }
        _ => {}
    }
}

fn record_prompt_history(app: &mut App, text: &str) {
    if app.prompt_history.last().map(String::as_str) != Some(text) {
        app.prompt_history.push(text.to_string());
        if app.prompt_history.len() > 80 {
            app.prompt_history.remove(0);
        }
    }
}

fn recall_history(app: &mut App, delta: isize) {
    if app.prompt_history.is_empty() {
        return;
    }
    let len = app.prompt_history.len();
    match (app.history_idx, delta) {
        (None, -1) => {
            app.history_draft = app.composer.text.clone();
            let idx = len - 1;
            app.history_idx = Some(idx);
            app.composer = TextInput::new(app.prompt_history[idx].clone());
        }
        (Some(idx), -1) => {
            let next = idx.saturating_sub(1);
            app.history_idx = Some(next);
            app.composer = TextInput::new(app.prompt_history[next].clone());
        }
        (Some(idx), 1) => {
            if idx + 1 >= len {
                app.history_idx = None;
                let draft = std::mem::take(&mut app.history_draft);
                app.composer = TextInput::new(draft);
            } else {
                let next = idx + 1;
                app.history_idx = Some(next);
                app.composer = TextInput::new(app.prompt_history[next].clone());
            }
        }
        _ => {}
    }
}

fn ensure_workspace_files_loaded(app: &App, ctx: &InputCtx<'_>) {
    if let Some(sid) = app.active_session_id.clone() {
        if !app.workspace_files.contains_key(&sid) {
            api::spawn_load_files(ctx.api.clone(), ctx.tx.clone(), sid);
        }
    }
}

pub fn update_completion(app: &mut App, ctx: &InputCtx<'_>) {
    let cur = app.composer.cursor.min(app.composer.text.len());
    let before = &app.composer.text[..cur];

    // 1. Live `/` slash command popover at column 0 (Wisp built-ins + dynamic harness commands)
    if before.starts_with('/') && !before.contains(char::is_whitespace) {
        let q = before.to_ascii_lowercase();
        let mut items: Vec<CompletionItem> = SLASH_SPECS
            .iter()
            .filter(|(cmd, desc)| {
                q.len() <= 1 || cmd.contains(&q) || desc.to_ascii_lowercase().contains(&q[1..])
            })
            .map(|(cmd, desc)| CompletionItem {
                kind: CompletionKind::Slash,
                label: (*cmd).to_string(),
                detail: (*desc).to_string(),
                insert_text: format!("{cmd} "),
            })
            .collect();
        if let Some(dyn_cmds) = app
            .active_session_id
            .as_deref()
            .and_then(|sid| app.harness_commands.get(sid))
        {
            for hc in dyn_cmds {
                let slash = if hc.name.starts_with('/') {
                    hc.name.clone()
                } else {
                    format!("/{}", hc.name)
                };
                if items.iter().any(|it| it.label.eq_ignore_ascii_case(&slash)) {
                    continue;
                }
                let desc = hc.description.as_deref().unwrap_or("Harness command");
                if q.len() <= 1
                    || slash.to_ascii_lowercase().contains(&q)
                    || desc.to_ascii_lowercase().contains(&q[1..])
                {
                    items.push(CompletionItem {
                        kind: CompletionKind::Slash,
                        label: slash.clone(),
                        detail: desc.to_string(),
                        insert_text: format!("{slash} "),
                    });
                }
            }
        }
        app.completion.token_start = 0;
        app.completion.token_end = cur;
        app.completion.open = !items.is_empty();
        app.completion.items = items;
        app.completion.selected = 0;
        return;
    }

    // 2. Live `@` popover (at col 0 OR after whitespace anywhere in draft)
    if let Some(at_pos) = before.rfind('@') {
        let preceded_ok = at_pos == 0
            || before[..at_pos]
                .chars()
                .next_back()
                .map(|c| c.is_whitespace())
                .unwrap_or(false);
        let tok = &before[at_pos + 1..];
        if preceded_ok && !tok.contains(char::is_whitespace) {
            ensure_workspace_files_loaded(app, ctx);
            let at_col0 = at_pos == 0;
            let mut items: Vec<CompletionItem> = Vec::new();

            if at_col0 {
                let active_id = app.active_session_id.as_deref();
                let mut ses_scored: Vec<(u32, CompletionItem)> = app
                    .sessions
                    .iter()
                    .filter(|s| Some(s.session_id.as_str()) != active_id)
                    .filter_map(|s| {
                        let owner = if s.owner_name.is_empty() {
                            "local"
                        } else {
                            s.owner_name.as_str()
                        };
                        let slug = s.title.to_ascii_lowercase().replace(' ', "-");
                        let hay = format!("{owner}/{slug} {} {} {}", s.title, s.driver, owner);
                        let score = theme::fuzzy_score(&hay, tok)?;
                        Some((
                            score,
                            CompletionItem {
                                kind: CompletionKind::Session,
                                label: format!("@{owner}/{}", s.title),
                                detail: format!("{} · {}", s.driver, theme::state_label(s.state)),
                                insert_text: format!("@{owner}/{slug} "),
                            },
                        ))
                    })
                    .collect();
                ses_scored.sort_by_key(|(sc, _)| *sc);
                items.extend(ses_scored.into_iter().take(6).map(|(_, it)| it));
            }

            if let Some(files) = app
                .active_session_id
                .as_deref()
                .and_then(|id| app.workspace_files.get(id))
            {
                let mut file_scored: Vec<(u32, CompletionItem)> = files
                    .iter()
                    .filter_map(|p| {
                        let score = theme::fuzzy_score(p, tok)?;
                        let base = p.rsplit('/').next().unwrap_or(p.as_str());
                        let dir = p.rsplit_once('/').map(|(d, _)| d).unwrap_or("");
                        Some((
                            score,
                            CompletionItem {
                                kind: CompletionKind::File,
                                label: format!("@{base}"),
                                detail: dir.to_string(),
                                insert_text: format!("@{p} "),
                            },
                        ))
                    })
                    .collect();
                file_scored.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.insert_text.len().cmp(&b.1.insert_text.len())));
                items.extend(
                    file_scored
                        .into_iter()
                        .take(if at_col0 { 6 } else { 10 })
                        .map(|(_, it)| it),
                );
            }

            app.completion.token_start = at_pos;
            app.completion.token_end = cur;
            app.completion.open = !items.is_empty();
            app.completion.items = items;
            if app.completion.selected >= app.completion.items.len() {
                app.completion.selected = 0;
            }
            return;
        }
    }

    app.completion.close();
}

fn accept_completion(app: &mut App, execute_if_slash: bool, ctx: &InputCtx<'_>) {
    let idx = app
        .completion
        .selected
        .min(app.completion.items.len().saturating_sub(1));
    let Some(item) = app.completion.items.get(idx).cloned() else {
        app.completion.close();
        return;
    };
    let start = app.completion.token_start.min(app.composer.text.len());
    let end = app.completion.token_end.min(app.composer.text.len());
    app.completion.close();

    if item.kind == CompletionKind::Slash && execute_if_slash {
        let no_arg = matches!(
            item.label.as_str(),
            "/diff" | "/push" | "/new" | "/fork" | "/move" | "/drain" | "/fleet" | "/pause" | "/stop" | "/theme" | "/help" | "/model" | "/effort" | "/mode"
        );
        if no_arg {
            app.composer.clear();
            handle_slash_command(app, &item.label, ctx);
            return;
        }
    }

    app.composer.text.replace_range(start..end, &item.insert_text);
    app.composer.cursor = start + item.insert_text.len();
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
        "/compact" => {
            if app.vim_mode {
                app.input_mode = InputMode::Normal;
            }
            if let Some(sid) = app.active_session_id.clone() {
                app.busy_ops += 1;
                api::spawn_compact(
                    ctx.api.clone(),
                    ctx.tx.clone(),
                    sid,
                    arg.map(String::from),
                );
            } else {
                app.set_toast("Select a session first", false);
            }
        }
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
            if app.vim_mode {
                app.input_mode = InputMode::Normal;
            }
            toggle_diff_view(app, ctx);
        }
        "/archive" => {
            if app.vim_mode {
                app.input_mode = InputMode::Normal;
            }
            trigger_archive_toggle(app, ctx);
        }
        "/push" => {
            if app.vim_mode {
                app.input_mode = InputMode::Normal;
            }
            if let Some(sid) = app.active_session_id.clone() {
                app.busy_ops += 1;
                api::spawn_push(ctx.api.clone(), ctx.tx.clone(), sid);
            }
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
        "/theme" => {
            if app.vim_mode {
                app.input_mode = InputMode::Normal;
            }
            match arg {
                None => {
                    app.theme_mode = app.theme_mode.next();
                    app.set_toast(format!("Theme: {}", app.theme_mode.label()), false);
                }
                Some(val) => {
                    if let Some(mode) = theme::ThemeMode::from_arg(val) {
                        app.theme_mode = mode;
                        app.set_toast(format!("Theme: {}", app.theme_mode.label()), false);
                    } else {
                        app.set_toast("Usage: /theme dark | light | ansi", true);
                    }
                }
            }
        }
        "/help" => {
            app.input_mode = InputMode::Normal;
            app.modal = Some(Modal::Help { scroll: 0 });
        }
        _ => {
            // Pass harness-native slash commands (e.g. /review, /security-audit, custom skills)
            // directly through to the active agent!
            if let Some(sid) = app.active_session_id.clone() {
                let mode = app.prompt_mode;
                app.busy_ops += 1;
                api::spawn_send_prompt(
                    ctx.api.clone(),
                    ctx.tx.clone(),
                    sid,
                    raw.to_string(),
                    mode,
                );
            } else {
                app.set_toast(format!("Unknown command {cmd} — try /help"), true);
            }
        }
    }
}

enum AtMentionOutcome {
    NotAMention,
    Sent,
    UnresolvedTarget(String),
}

fn looks_like_workspace_file_ref(app: &App, token: &str) -> bool {
    if let Some(files) = app
        .active_session_id
        .as_deref()
        .and_then(|id| app.workspace_files.get(id))
    {
        if files.iter().any(|f| f == token || f.ends_with(&format!("/{token}"))) {
            return true;
        }
    }
    // Common file extensions or relative paths like `./foo`
    token.starts_with("./")
        || token.starts_with("src/")
        || token.starts_with("crates/")
        || token.starts_with("web/")
        || token
            .rsplit_once('.')
            .map(|(_, ext)| !ext.is_empty() && ext.len() <= 5 && ext.chars().all(|c| c.is_ascii_alphanumeric()))
            .unwrap_or(false)
}

fn try_send_at_mention(app: &mut App, text: &str, ctx: &InputCtx<'_>) -> AtMentionOutcome {
    let Some(rest) = text.strip_prefix('@') else {
        return AtMentionOutcome::NotAMention;
    };
    let Some((target_tok, body)) = rest.split_once(char::is_whitespace) else {
        return AtMentionOutcome::NotAMention;
    };
    let body = body.trim();
    if body.is_empty() || target_tok.is_empty() {
        return AtMentionOutcome::NotAMention;
    }
    if looks_like_workspace_file_ref(app, target_tok) {
        return AtMentionOutcome::NotAMention;
    }
    let Some(from_id) = app.active_session_id.clone() else {
        return AtMentionOutcome::NotAMention;
    };
    let target_l = target_tok.to_ascii_lowercase();
    let hit = app.sessions.iter().find(|s| {
        if s.session_id == from_id {
            return false;
        }
        let owner = s.owner_name.to_ascii_lowercase();
        let slug = s.title.to_ascii_lowercase().replace(' ', "-");
        if let Some((n, t)) = target_l.split_once('/') {
            owner.starts_with(n)
                && (slug.contains(t)
                    || s.title.to_ascii_lowercase().contains(t)
                    || s.driver.eq_ignore_ascii_case(t))
        } else {
            s.session_id.eq_ignore_ascii_case(&target_l)
                || slug == target_l
                || owner == target_l
        }
    });
    let Some(hit) = hit else {
        return AtMentionOutcome::UnresolvedTarget(target_tok.to_string());
    };
    let label = format!("@{}/{}", hit.owner_name, hit.title);
    api::spawn_send_envelope(
        ctx.api.clone(),
        ctx.tx.clone(),
        from_id,
        hit.session_id.clone(),
        label,
        body.to_string(),
    );
    AtMentionOutcome::Sent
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
        Modal::ApprovalInspect { approval, scroll } => {
            let mut next_modal: Option<Modal> = None;
            let keep_cur = match key.code {
                KeyCode::Esc | KeyCode::Char('q') | KeyCode::Char('I') => false,
                KeyCode::Char('j') | KeyCode::Down => {
                    *scroll = scroll.saturating_add(1);
                    true
                }
                KeyCode::Char('k') | KeyCode::Up => {
                    *scroll = scroll.saturating_sub(1);
                    true
                }
                KeyCode::PageDown => {
                    *scroll = scroll.saturating_add(10);
                    true
                }
                KeyCode::PageUp => {
                    *scroll = scroll.saturating_sub(10);
                    true
                }
                KeyCode::Char('a') => {
                    app.busy_ops += 1;
                    api::spawn_resolve_approval(
                        ctx.api.clone(),
                        ctx.tx.clone(),
                        approval.session_id.clone(),
                        approval.approval_id.clone(),
                        ApprovalDecision::AllowOnce,
                    );
                    false
                }
                KeyCode::Char('s') | KeyCode::Char('A') => {
                    app.busy_ops += 1;
                    api::spawn_resolve_approval(
                        ctx.api.clone(),
                        ctx.tx.clone(),
                        approval.session_id.clone(),
                        approval.approval_id.clone(),
                        ApprovalDecision::AllowSession,
                    );
                    false
                }
                KeyCode::Char('d') => {
                    app.busy_ops += 1;
                    api::spawn_resolve_approval(
                        ctx.api.clone(),
                        ctx.tx.clone(),
                        approval.session_id.clone(),
                        approval.approval_id.clone(),
                        ApprovalDecision::Deny { reason: None },
                    );
                    false
                }
                KeyCode::Char('D') => {
                    next_modal = Some(Modal::DenyReason {
                        session_id: approval.session_id.clone(),
                        approval_id: approval.approval_id.clone(),
                        tool: approval.tool.clone(),
                        input: TextInput::default(),
                    });
                    false
                }
                _ => true,
            };
            if let Some(nm) = next_modal {
                app.modal = Some(nm);
                return;
            }
            keep_cur
        }
        Modal::DenyReason {
            session_id,
            approval_id,
            input,
            ..
        } => match key.code {
            KeyCode::Esc => false,
            KeyCode::Enter => {
                let reason = input.text.trim().to_string();
                app.busy_ops += 1;
                api::spawn_resolve_approval(
                    ctx.api.clone(),
                    ctx.tx.clone(),
                    session_id.clone(),
                    approval_id.clone(),
                    ApprovalDecision::Deny {
                        reason: if reason.is_empty() { None } else { Some(reason) },
                    },
                );
                false
            }
            _ => {
                edit_single_line(input, key);
                true
            }
        },
        Modal::DiffComment {
            file,
            line,
            snippet,
            input,
        } => match key.code {
            KeyCode::Esc => false,
            KeyCode::Enter => {
                let note = input.text.trim().to_string();
                if !note.is_empty() {
                    let short = file.rsplit('/').next().unwrap_or(file).to_string();
                    app.composer_comments.push(DiffCommentChip {
                        file: file.clone(),
                        line: *line,
                        snippet: snippet.clone(),
                        note,
                    });
                    app.set_toast(format!("Added diff comment on {short}:{line}"), false);
                }
                false
            }
            _ => {
                edit_single_line(input, key);
                true
            }
        },
        Modal::QuickSwitcher(m) => {
            let items = build_quick_switcher_items(app, &m.query.text);
            match key.code {
                KeyCode::Esc => false,
                KeyCode::Down => {
                    if !items.is_empty() {
                        m.selected = (m.selected + 1) % items.len();
                    }
                    true
                }
                KeyCode::Up => {
                    if !items.is_empty() {
                        m.selected = (m.selected + items.len() - 1) % items.len();
                    }
                    true
                }
                KeyCode::Enter => {
                    if let Some(item) = items.get(m.selected.min(items.len().saturating_sub(1))) {
                        match item.action.clone() {
                            SwitcherAction::Session(sid) => {
                                app.select_session_id(sid.clone());
                                app.main_view = MainView::Chat;
                                app.focus = Focus::Timeline;
                                load_if_needed(app, &sid, ctx);
                            }
                            SwitcherAction::NewSession => {
                                app.modal = Some(Modal::NewSession(app.build_new_session_modal()));
                                return;
                            }
                            SwitcherAction::ToggleDiff => {
                                toggle_diff_view(app, ctx);
                            }
                            SwitcherAction::OpenConfig => {
                                if let Some(cm) = app.build_config_modal() {
                                    app.modal = Some(Modal::Config(cm));
                                    return;
                                }
                            }
                            SwitcherAction::OpenFleet => {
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
                                return;
                            }
                            SwitcherAction::PushBranch => {
                                if let Some(sid) = app.active_session_id.clone() {
                                    app.busy_ops += 1;
                                    api::spawn_push(ctx.api.clone(), ctx.tx.clone(), sid);
                                }
                            }
                            SwitcherAction::DrainLaptop => {
                                open_move_modal(app, true);
                                return;
                            }
                            SwitcherAction::YankReply => {
                                trigger_osc52_yank(app);
                            }
                            SwitcherAction::ToggleMouse => {
                                app.mouse_captured = !app.mouse_captured;
                                app.pending_mouse_toggle = Some(app.mouse_captured);
                                app.set_toast(
                                    if app.mouse_captured {
                                        "Mouse capture ON"
                                    } else {
                                        "Mouse capture OFF — drag to select text"
                                    },
                                    false,
                                );
                            }
                            SwitcherAction::CycleTheme => {
                                app.theme_mode = app.theme_mode.next();
                                app.set_toast(format!("Theme: {}", app.theme_mode.label()), false);
                            }
                            SwitcherAction::ArchiveActive => {
                                trigger_archive_toggle(app, ctx);
                            }
                            SwitcherAction::UndoArchive => {
                                trigger_undo_archive(app, ctx);
                            }
                            SwitcherAction::OpenEditor => {
                                app.pending_editor_launch = true;
                            }
                            SwitcherAction::InspectTarget(target) => {
                                if let InspectTarget::Linked(ref cid) = target {
                                    load_if_needed(app, cid, ctx);
                                }
                                app.right_split = RightSplit::Inspect(target);
                            }
                            SwitcherAction::ToggleDefaultWorktree => {
                                let next = !app.settings.default_worktree;
                                app.busy_ops += 1;
                                api::spawn_update_settings(
                                    ctx.api.clone(),
                                    ctx.tx.clone(),
                                    json!({ "default_worktree": next }),
                                );
                            }
                        }
                    }
                    false
                }
                _ => {
                    edit_single_line(&mut m.query, key);
                    m.selected = 0;
                    true
                }
            }
        }
    };

    if keep {
        app.modal = Some(modal);
    }
}

fn edit_single_line(inp: &mut TextInput, key: KeyEvent) {
    match key.code {
        KeyCode::Backspace => inp.backspace(),
        KeyCode::Delete => inp.delete(),
        KeyCode::Left if key.modifiers.contains(KeyModifiers::ALT) => inp.move_word_left(),
        KeyCode::Right if key.modifiers.contains(KeyModifiers::ALT) => inp.move_word_right(),
        KeyCode::Left => inp.move_left(),
        KeyCode::Right => inp.move_right(),
        KeyCode::Home => inp.move_home(),
        KeyCode::End => inp.move_end(),
        KeyCode::Char('a') if key.modifiers.contains(KeyModifiers::CONTROL) => inp.move_home(),
        KeyCode::Char('e') if key.modifiers.contains(KeyModifiers::CONTROL) => inp.move_end(),
        KeyCode::Char('k') if key.modifiers.contains(KeyModifiers::CONTROL) => inp.delete_to_end(),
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

fn open_approval_inspector(app: &mut App) {
    if let Some(apr) = app.active_approvals().first().cloned() {
        app.modal = Some(Modal::ApprovalInspect {
            approval: apr,
            scroll: 0,
        });
    } else {
        app.set_toast("No pending approval to inspect", false);
    }
}

fn switch_diff_file(app: &mut App, delta: isize) {
    let count = app
        .active_session_id
        .as_deref()
        .and_then(|id| app.diffs.get(id))
        .map(|d| d.files.len())
        .unwrap_or(0);
    if count == 0 {
        return;
    }
    let next = ((app.diff_selected_file as isize + delta).rem_euclid(count as isize)) as usize;
    app.diff_selected_file = next;
    app.diff_scroll = 0;
}

fn jump_diff_hunk(app: &mut App, dir: isize) {
    if app.diff_hunk_lines.is_empty() {
        return;
    }
    let cur = app.diff_scroll;
    if dir > 0 {
        if let Some(&target) = app.diff_hunk_lines.iter().find(|&&ln| ln > cur) {
            app.diff_scroll = target.min(app.last_max_scroll);
        } else if let Some(&first) = app.diff_hunk_lines.first() {
            app.diff_scroll = first.min(app.last_max_scroll);
        }
    } else if let Some(&target) = app.diff_hunk_lines.iter().rev().find(|&&ln| ln < cur) {
        app.diff_scroll = target;
    } else if let Some(&last) = app.diff_hunk_lines.last() {
        app.diff_scroll = last.min(app.last_max_scroll);
    }
}

fn cycle_review_mode(app: &mut App, ctx: &InputCtx<'_>) {
    let Some(s) = app.active_session().cloned() else {
        return;
    };
    let desc = app.driver_desc_for(&s.owner_node, &s.driver);
    let order = ["ask", "accept_edits", "auto", "plan"];
    let modes: Vec<&str> = match desc.as_ref() {
        Some(d) if !d.permission_modes.is_empty() => order
            .iter()
            .copied()
            .filter(|m| d.permission_modes.iter().any(|dm| dm == m))
            .collect(),
        _ => order.to_vec(),
    };
    if modes.is_empty() {
        app.set_toast("This agent has no configurable review modes", false);
        return;
    }
    let cur = s.permission_mode.as_deref().unwrap_or("");
    let idx = modes.iter().position(|&m| m == cur).map(|i| (i + 1) % modes.len()).unwrap_or(0);
    let next = modes[idx];
    app.busy_ops += 1;
    api::spawn_update_config(
        ctx.api.clone(),
        ctx.tx.clone(),
        s.session_id,
        json!({ "permission_mode": next }),
    );
}

fn trigger_osc52_yank(app: &mut App) {
    let payload = if app.main_view == MainView::Diff {
        app.active_session_id
            .as_deref()
            .and_then(|id| app.diffs.get(id))
            .map(|d| d.diff.clone())
            .filter(|t| !t.trim().is_empty())
    } else {
        app.last_assistant_text()
    };
    if let Some(text) = payload {
        app.pending_osc52 = Some(text);
        app.set_toast(
            if app.main_view == MainView::Diff {
                "Copied diff to clipboard (OSC 52)"
            } else {
                "Copied last reply to clipboard (OSC 52)"
            },
            false,
        );
    } else {
        app.set_toast("Nothing to copy yet", false);
    }
}

fn trigger_archive_toggle(app: &mut App, ctx: &InputCtx<'_>) {
    let Some(s) = app.active_session().cloned() else {
        app.set_toast("No active session to archive", false);
        return;
    };
    let archived = s.archived_at_ms.is_none();
    app.busy_ops += 1;
    api::spawn_archive_session(ctx.api.clone(), ctx.tx.clone(), s.session_id, archived);
}

fn trigger_undo_archive(app: &mut App, ctx: &InputCtx<'_>) {
    if let Some((sid, _, _)) = app.last_archived.take() {
        app.busy_ops += 1;
        api::spawn_archive_session(ctx.api.clone(), ctx.tx.clone(), sid, false);
    } else {
        app.set_toast("Nothing to undo", false);
    }
}

fn open_fleet_modal(app: &mut App, ctx: &InputCtx<'_>) {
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

fn toggle_diff_view(app: &mut App, ctx: &InputCtx<'_>) {
    if app.last_terminal_width >= 108 {
        // Wide & medium-wide: side-by-side right split!
        if app.right_split == RightSplit::Diff {
            app.right_split = RightSplit::None;
            app.main_view = MainView::Chat;
            return;
        }
        if let Some(sid) = app.active_session_id.clone() {
            app.main_view = MainView::Chat;
            app.right_split = RightSplit::Diff;
            app.diff_selected_file = 0;
            app.diff_file_scroll = 0;
            app.diff_scroll = 0;
            app.busy_ops += 1;
            api::spawn_load_diff_scoped(
                ctx.api.clone(),
                ctx.tx.clone(),
                sid,
                app.diff_scope.as_str(),
                false,
            );
        }
        return;
    }

    if app.main_view == MainView::Diff {
        app.main_view = MainView::Chat;
        app.right_split = RightSplit::None;
        return;
    }
    if let Some(sid) = app.active_session_id.clone() {
        app.main_view = MainView::Diff;
        app.right_split = RightSplit::None;
        app.focus = Focus::Timeline;
        app.diff_selected_file = 0;
        app.diff_file_scroll = 0;
        app.diff_scroll = 0;
        app.busy_ops += 1;
        api::spawn_load_diff_scoped(
            ctx.api.clone(),
            ctx.tx.clone(),
            sid,
            app.diff_scope.as_str(),
            false,
        );
    }
}

fn open_move_modal(app: &mut App, is_drain: bool) {
    let cur_owner = app.active_session().map(|s| s.owner_node.clone());
    let local_id = app.info.as_ref().map(|i| i.node_id.clone());
    let peers: Vec<_> = app
        .peers
        .iter()
        .filter(|p| {
            if !p.role.hosts_sessions() {
                return false;
            }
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
