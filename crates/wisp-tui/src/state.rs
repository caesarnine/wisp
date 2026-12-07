use ratatui::layout::Rect;
use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};
use wisp_proto::{
    DiscoveredLanPeer, DriverDescriptor, DriverHealth, DriverUpdateInfo, EventRecord, NodeInfo,
    PeerInfo, PendingApproval, PendingLanPairRequest, PortTunnelInfo, PromptMode, SessionId,
    SessionState, SessionSummary, WorkspaceDiffStatus,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InputMode {
    Normal,
    Insert,
    Filter,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Focus {
    Sidebar,
    Timeline,
    Composer,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MainView {
    Chat,
    Diff,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum DiffScope {
    #[default]
    Working,
    Branch,
}

impl DiffScope {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Working => "working",
            Self::Branch => "branch",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Working => "Uncommitted",
            Self::Branch => "Branch",
        }
    }

    pub fn toggle(self) -> Self {
        match self {
            Self::Working => Self::Branch,
            Self::Branch => Self::Working,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CompletionKind {
    Slash,
    Session,
    File,
}

#[derive(Debug, Clone)]
pub struct CompletionItem {
    pub kind: CompletionKind,
    pub label: String,
    pub detail: String,
    pub insert_text: String,
}

#[derive(Debug, Clone, Default)]
pub struct CompletionState {
    pub open: bool,
    pub token_start: usize,
    pub token_end: usize,
    pub items: Vec<CompletionItem>,
    pub selected: usize,
}

impl CompletionState {
    pub fn close(&mut self) {
        self.open = false;
        self.items.clear();
        self.selected = 0;
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SortMode {
    ByNode,
    ByThread,
    Recent,
}

impl SortMode {
    pub fn label(self) -> &'static str {
        match self {
            Self::ByNode => "By Machine",
            Self::ByThread => "By Thread",
            Self::Recent => "Recent",
        }
    }

    pub fn next(self) -> Self {
        match self {
            Self::ByNode => Self::ByThread,
            Self::ByThread => Self::Recent,
            Self::Recent => Self::ByNode,
        }
    }
}

/// UTF-8 safe cursor-aware text input (supports single-line & multi-line).
#[derive(Debug, Clone, Default)]
pub struct TextInput {
    pub text: String,
    /// Byte offset into `text` (always on a UTF-8 char boundary).
    pub cursor: usize,
}

impl TextInput {
    pub fn new(initial: impl Into<String>) -> Self {
        let text = initial.into();
        let cursor = text.len();
        Self { text, cursor }
    }

    pub fn is_empty(&self) -> bool {
        self.text.is_empty()
    }

    pub fn clear(&mut self) {
        self.text.clear();
        self.cursor = 0;
    }

    pub fn insert_char(&mut self, c: char) {
        self.text.insert(self.cursor, c);
        self.cursor += c.len_utf8();
    }

    pub fn insert_str(&mut self, s: &str) {
        let normalized = s.replace("\r\n", "\n").replace('\r', "\n");
        self.text.insert_str(self.cursor, &normalized);
        self.cursor += normalized.len();
    }

    pub fn backspace(&mut self) {
        if self.cursor == 0 {
            return;
        }
        let prev = self.prev_char_boundary(self.cursor);
        self.text.replace_range(prev..self.cursor, "");
        self.cursor = prev;
    }

    pub fn delete(&mut self) {
        if self.cursor >= self.text.len() {
            return;
        }
        let next = self.next_char_boundary(self.cursor);
        self.text.replace_range(self.cursor..next, "");
    }

    pub fn delete_word_back(&mut self) {
        if self.cursor == 0 {
            return;
        }
        let before = &self.text[..self.cursor];
        let trimmed_end = before.trim_end_matches(|c: char| c.is_whitespace());
        let cut = trimmed_end
            .rfind(|c: char| c.is_whitespace())
            .map(|i| i + 1)
            .unwrap_or(0);
        self.text.replace_range(cut..self.cursor, "");
        self.cursor = cut;
    }

    pub fn delete_to_start(&mut self) {
        if self.cursor == 0 {
            return;
        }
        let line_start = self.text[..self.cursor]
            .rfind('\n')
            .map(|i| i + 1)
            .unwrap_or(0);
        let cut = if line_start == self.cursor && line_start > 0 {
            line_start - 1
        } else {
            line_start
        };
        self.text.replace_range(cut..self.cursor, "");
        self.cursor = cut;
    }

    pub fn move_left(&mut self) {
        if self.cursor > 0 {
            self.cursor = self.prev_char_boundary(self.cursor);
        }
    }

    pub fn move_right(&mut self) {
        if self.cursor < self.text.len() {
            self.cursor = self.next_char_boundary(self.cursor);
        }
    }

    pub fn move_home(&mut self) {
        let line_start = self.text[..self.cursor]
            .rfind('\n')
            .map(|i| i + 1)
            .unwrap_or(0);
        self.cursor = line_start;
    }

    pub fn move_end(&mut self) {
        let line_end = self.text[self.cursor..]
            .find('\n')
            .map(|rel| self.cursor + rel)
            .unwrap_or(self.text.len());
        self.cursor = line_end;
    }

    pub fn delete_to_end(&mut self) {
        if self.cursor >= self.text.len() {
            return;
        }
        let line_end = self.text[self.cursor..]
            .find('\n')
            .map(|rel| self.cursor + rel)
            .unwrap_or(self.text.len());
        let cut_end = if line_end == self.cursor && line_end < self.text.len() {
            line_end + 1
        } else {
            line_end
        };
        self.text.replace_range(self.cursor..cut_end, "");
    }

    pub fn move_word_left(&mut self) {
        if self.cursor == 0 {
            return;
        }
        let before = &self.text[..self.cursor];
        let trimmed = before.trim_end_matches(|c: char| c.is_whitespace());
        let target = trimmed
            .rfind(|c: char| c.is_whitespace())
            .map(|i| i + 1)
            .unwrap_or(0);
        self.cursor = target;
    }

    pub fn move_word_right(&mut self) {
        if self.cursor >= self.text.len() {
            return;
        }
        let after = &self.text[self.cursor..];
        let mut idx = 0usize;
        let mut chars = after.char_indices().peekable();
        // Skip leading whitespace
        while let Some(&(i, c)) = chars.peek() {
            if !c.is_whitespace() {
                idx = i;
                break;
            }
            chars.next();
            idx = after.len();
        }
        // Skip word chars
        while let Some((i, c)) = chars.next() {
            if c.is_whitespace() {
                idx = i;
                break;
            }
            idx = i + c.len_utf8();
        }
        self.cursor = (self.cursor + idx).min(self.text.len());
    }

    /// Move cursor up one logical line; returns `false` if already on the first line.
    pub fn move_up(&mut self) -> bool {
        let Some(prev_nl) = self.text[..self.cursor].rfind('\n') else {
            return false;
        };
        let col_chars = self.text[prev_nl + 1..self.cursor].chars().count();
        let prev_line_start = self.text[..prev_nl].rfind('\n').map(|i| i + 1).unwrap_or(0);
        let prev_line = &self.text[prev_line_start..prev_nl];
        let offset = prev_line
            .char_indices()
            .nth(col_chars)
            .map(|(i, _)| i)
            .unwrap_or(prev_line.len());
        self.cursor = prev_line_start + offset;
        true
    }

    /// Move cursor down one logical line; returns `false` if already on the last line.
    pub fn move_down(&mut self) -> bool {
        let Some(rel_nl) = self.text[self.cursor..].find('\n') else {
            return false;
        };
        let cur_line_start = self.text[..self.cursor]
            .rfind('\n')
            .map(|i| i + 1)
            .unwrap_or(0);
        let col_chars = self.text[cur_line_start..self.cursor].chars().count();
        let next_line_start = self.cursor + rel_nl + 1;
        let next_line_end = self.text[next_line_start..]
            .find('\n')
            .map(|r| next_line_start + r)
            .unwrap_or(self.text.len());
        let next_line = &self.text[next_line_start..next_line_end];
        let offset = next_line
            .char_indices()
            .nth(col_chars)
            .map(|(i, _)| i)
            .unwrap_or(next_line.len());
        self.cursor = next_line_start + offset;
        true
    }

    /// Horizontal scrolling window for single-line inputs: returns `(visible_slice, cursor_col)`.
    pub fn visible_slice_single_line(&self, max_w: usize) -> (String, usize) {
        let w = max_w.max(4);
        let chars: Vec<char> = self.text.chars().collect();
        let cur_char = self.text[..self.cursor].chars().count();
        let start = if cur_char >= w {
            cur_char.saturating_sub(w.saturating_sub(1))
        } else {
            0
        };
        let slice: String = chars.iter().skip(start).take(w).collect();
        let col = cur_char.saturating_sub(start).min(w.saturating_sub(1));
        (slice, col)
    }

    fn prev_char_boundary(&self, idx: usize) -> usize {
        let mut p = idx.saturating_sub(1);
        while p > 0 && !self.text.is_char_boundary(p) {
            p -= 1;
        }
        p
    }

    fn next_char_boundary(&self, idx: usize) -> usize {
        let mut n = (idx + 1).min(self.text.len());
        while n < self.text.len() && !self.text.is_char_boundary(n) {
            n += 1;
        }
        n
    }

    /// Compute `(visual_row, visual_col)` for `cursor` when wrapped at `inner_width` chars.
    pub fn visual_cursor_pos(&self, inner_width: usize) -> (usize, usize) {
        let w = inner_width.max(1);
        let mut row = 0usize;
        let mut col = 0usize;
        for ch in self.text[..self.cursor].chars() {
            if ch == '\n' {
                row += 1;
                col = 0;
            } else {
                col += 1;
                if col >= w {
                    row += 1;
                    col = 0;
                }
            }
        }
        (row, col)
    }

    pub fn visual_lines(&self, inner_width: usize) -> Vec<String> {
        let w = inner_width.max(1);
        let mut out = Vec::new();
        for raw_line in self.text.split('\n') {
            if raw_line.is_empty() {
                out.push(String::new());
                continue;
            }
            let mut cur = String::new();
            let mut len = 0usize;
            for ch in raw_line.chars() {
                if len >= w {
                    out.push(std::mem::take(&mut cur));
                    len = 0;
                }
                cur.push(ch);
                len += 1;
            }
            out.push(cur);
        }
        if out.is_empty() {
            out.push(String::new());
        }
        out
    }
}

#[derive(Debug, Clone)]
pub enum SidebarRow {
    GroupHeader {
        label: String,
        meta: String,
        online: bool,
    },
    Session {
        session_id: SessionId,
    },
}

#[derive(Debug, Clone)]
pub struct Toast {
    pub message: String,
    pub is_error: bool,
    pub expires_at: Instant,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConfigSection {
    Model,
    Effort,
    Mode,
}

impl ConfigSection {
    pub fn next(self) -> Self {
        match self {
            Self::Model => Self::Effort,
            Self::Effort => Self::Mode,
            Self::Mode => Self::Model,
        }
    }

    pub fn prev(self) -> Self {
        match self {
            Self::Model => Self::Mode,
            Self::Effort => Self::Model,
            Self::Mode => Self::Effort,
        }
    }
}

#[derive(Debug, Clone)]
pub struct ConfigModal {
    pub session_id: SessionId,
    pub driver_name: String,
    pub section: ConfigSection,
    pub model_options: Vec<(Option<String>, String, Option<String>)>,
    pub model_idx: usize,
    pub custom_model_editing: bool,
    pub custom_model_input: TextInput,
    pub effort_options: Vec<(Option<String>, String)>,
    pub effort_idx: usize,
    pub mode_options: Vec<(Option<String>, String, String)>,
    pub mode_idx: usize,
    pub driver_desc: Option<DriverDescriptor>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NewSessionField {
    Node,
    Driver,
    Model,
    Mode,
    Workspace,
    Worktree,
    Branch,
    Title,
    Prompt,
}

impl NewSessionField {
    pub const ALL: &'static [Self] = &[
        Self::Node,
        Self::Driver,
        Self::Model,
        Self::Mode,
        Self::Workspace,
        Self::Worktree,
        Self::Branch,
        Self::Title,
        Self::Prompt,
    ];
}

#[derive(Debug, Clone)]
pub struct NewSessionModal {
    pub field: NewSessionField,
    pub peers: Vec<PeerInfo>,
    pub peer_idx: usize,
    pub drivers: Vec<DriverDescriptor>,
    pub driver_idx: usize,
    pub model_options: Vec<(Option<String>, String)>,
    pub model_idx: usize,
    pub mode_options: Vec<(Option<String>, String)>,
    pub mode_idx: usize,
    pub workspace: TextInput,
    pub isolate_worktree: bool,
    pub branch: TextInput,
    pub title: TextInput,
    pub prompt: TextInput,
}

#[derive(Debug, Clone)]
pub struct ForkModal {
    pub source_session_id: SessionId,
    pub field: usize, // 0=driver, 1=model, 2=mode, 3=title
    pub drivers: Vec<DriverDescriptor>,
    pub driver_idx: usize,
    pub model_options: Vec<(Option<String>, String)>,
    pub model_idx: usize,
    pub mode_options: Vec<(Option<String>, String)>,
    pub mode_idx: usize,
    pub title: TextInput,
}

#[derive(Debug, Clone)]
pub struct MoveModal {
    pub is_drain: bool,
    pub session_id: Option<SessionId>,
    pub peers: Vec<PeerInfo>,
    pub selected: usize,
}

#[derive(Debug, Clone)]
pub struct FleetModal {
    pub selected_node: usize,
    pub updates: Vec<DriverUpdateInfo>,
    pub tunnels: Vec<PortTunnelInfo>,
    pub lan_peers: Vec<DiscoveredLanPeer>,
    pub lan_pending: Vec<PendingLanPairRequest>,
    pub checking_updates: bool,
}

#[derive(Debug, Clone)]
pub struct QuickSwitcherModal {
    pub query: TextInput,
    pub selected: usize,
}

#[derive(Debug, Clone)]
pub enum Modal {
    Help { scroll: u16 },
    Config(ConfigModal),
    NewSession(NewSessionModal),
    Rename { session_id: SessionId, input: TextInput },
    DeleteConfirm { session_id: SessionId, title: String },
    Fork(ForkModal),
    Move(MoveModal),
    Commit { session_id: SessionId, input: TextInput },
    RevertConfirm { session_id: SessionId, path: Option<String> },
    Fleet(FleetModal),
    ApprovalInspect { approval: PendingApproval, scroll: u16 },
    DenyReason {
        session_id: SessionId,
        approval_id: String,
        tool: String,
        input: TextInput,
    },
    QuickSwitcher(QuickSwitcherModal),
}

/// Interactive hit regions recorded during render for mouse clicks & scrolling.
#[derive(Debug, Default, Clone)]
pub struct UiRegions {
    pub sidebar: Rect,
    pub sidebar_rows: Vec<(Rect, SessionId)>,
    pub timeline: Rect,
    pub composer: Rect,
    pub header_config_pill: Rect,
    pub header_diff_pill: Rect,
    pub approve_once_btn: Rect,
    pub approve_session_btn: Rect,
    pub approve_deny_btn: Rect,
    pub approve_inspect_btn: Rect,
    pub diff_file_rows: Vec<(Rect, usize)>,
    pub thread_peer_pills: Vec<(Rect, SessionId)>,
}

pub struct App {
    pub base_url: String,
    pub auth_token: Option<String>,
    pub info: Option<NodeInfo>,
    pub peers: Vec<PeerInfo>,
    pub sessions: Vec<SessionSummary>,
    pub active_session_id: Option<SessionId>,

    pub events: HashMap<SessionId, Vec<EventRecord>>,
    pub approvals: HashMap<SessionId, Vec<PendingApproval>>,
    pub diffs: HashMap<SessionId, WorkspaceDiffStatus>,
    pub diff_scope: DiffScope,
    pub diff_wrap: bool,
    pub diff_selected_file: usize,
    pub diff_file_scroll: usize,
    pub diff_scroll: u16,
    pub diff_hunk_lines: Vec<u16>,

    pub focus: Focus,
    pub input_mode: InputMode,
    pub main_view: MainView,
    pub prompt_mode: PromptMode,
    pub sort_mode: SortMode,
    pub sidebar_visible: bool,
    pub sidebar_overlay: bool,
    pub sidebar_filter: TextInput,

    pub composer: TextInput,
    pub prompt_history: Vec<String>,
    pub history_idx: Option<usize>,
    pub history_draft: String,
    pub completion: CompletionState,
    pub workspace_files: HashMap<SessionId, Vec<String>>,

    pub scroll_offset: u16,
    pub last_max_scroll: u16,
    pub auto_follow: bool,
    pub unseen_below: bool,
    pub expand_thinking: bool,
    pub expand_tools: bool,

    pub last_seen_seq: HashMap<SessionId, u64>,
    pub unread_done: HashSet<SessionId>,
    pub last_ctrl_c: Option<Instant>,
    pub mouse_captured: bool,
    pub pending_mouse_toggle: Option<bool>,
    pub pending_osc52: Option<String>,
    pub last_terminal_width: u16,

    pub connected: bool,
    pub theme_mode: crate::theme::ThemeMode,
    pub tick: u64,
    pub busy_ops: usize,
    pub toast: Option<Toast>,
    pub modal: Option<Modal>,
    pub lan_pending: Vec<PendingLanPairRequest>,
    pub loaded_sessions: HashSet<SessionId>,
    pub regions: UiRegions,
}

impl App {
    pub fn new(base_url: String) -> Self {
        let auth_token = std::env::var("WISP_AUTH_TOKEN")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        Self {
            base_url: base_url.trim_end_matches('/').to_string(),
            auth_token,
            info: None,
            peers: Vec::new(),
            sessions: Vec::new(),
            active_session_id: None,
            events: HashMap::new(),
            approvals: HashMap::new(),
            diffs: HashMap::new(),
            diff_scope: DiffScope::Working,
            diff_wrap: true,
            diff_selected_file: 0,
            diff_file_scroll: 0,
            diff_scroll: 0,
            diff_hunk_lines: Vec::new(),
            focus: Focus::Sidebar,
            input_mode: InputMode::Normal,
            main_view: MainView::Chat,
            prompt_mode: PromptMode::FollowUp,
            sort_mode: SortMode::ByNode,
            sidebar_visible: true,
            sidebar_overlay: false,
            sidebar_filter: TextInput::default(),
            composer: TextInput::default(),
            prompt_history: Vec::new(),
            history_idx: None,
            history_draft: String::new(),
            completion: CompletionState::default(),
            workspace_files: HashMap::new(),
            scroll_offset: 0,
            last_max_scroll: 0,
            auto_follow: true,
            unseen_below: false,
            expand_thinking: false,
            expand_tools: false,
            last_seen_seq: HashMap::new(),
            unread_done: HashSet::new(),
            last_ctrl_c: None,
            mouse_captured: true,
            pending_mouse_toggle: None,
            pending_osc52: None,
            last_terminal_width: 120,
            connected: false,
            theme_mode: crate::theme::ThemeMode::detect(),
            tick: 0,
            busy_ops: 0,
            toast: None,
            modal: None,
            lan_pending: Vec::new(),
            loaded_sessions: HashSet::new(),
            regions: UiRegions::default(),
        }
    }

    pub fn theme(&self) -> crate::theme::Theme {
        crate::theme::Theme::for_mode(self.theme_mode)
    }

    pub fn set_toast(&mut self, msg: impl Into<String>, is_error: bool) {
        self.toast = Some(Toast {
            message: msg.into(),
            is_error,
            expires_at: Instant::now() + Duration::from_secs(if is_error { 6 } else { 4 }),
        });
    }

    pub fn clear_expired_toast(&mut self) {
        if let Some(ref t) = self.toast {
            if Instant::now() >= t.expires_at {
                self.toast = None;
            }
        }
    }

    pub fn active_session(&self) -> Option<&SessionSummary> {
        let id = self.active_session_id.as_deref()?;
        self.sessions.iter().find(|s| s.session_id == id)
    }

    pub fn active_approvals(&self) -> &[PendingApproval] {
        self.active_session_id
            .as_deref()
            .and_then(|id| self.approvals.get(id))
            .map(Vec::as_slice)
            .unwrap_or(&[])
    }

    pub fn total_pending_approvals(&self) -> usize {
        self.sessions
            .iter()
            .map(|s| s.pending_approvals as usize)
            .sum()
    }

    pub fn drivers_for_node(&self, node_id: &str) -> Vec<DriverDescriptor> {
        if let Some(peer) = self.peers.iter().find(|p| p.endpoint_id == node_id) {
            if !peer.drivers.is_empty() {
                return peer.drivers.clone();
            }
        }
        self.info
            .as_ref()
            .map(|i| i.drivers.clone())
            .unwrap_or_default()
    }

    pub fn driver_desc_for(&self, node_id: &str, driver_name: &str) -> Option<DriverDescriptor> {
        let list = self.drivers_for_node(node_id);
        list.into_iter()
            .find(|d| d.name == driver_name)
            .or_else(|| {
                self.info
                    .as_ref()
                    .and_then(|i| i.drivers.iter().find(|d| d.name == driver_name).cloned())
            })
    }

    pub fn upsert_session(&mut self, summary: SessionSummary) {
        if summary.state == SessionState::Moved {
            self.sessions.retain(|s| s.session_id != summary.session_id);
            if self.active_session_id.as_deref() == Some(summary.session_id.as_str()) {
                self.active_session_id = self.sessions.first().map(|s| s.session_id.clone());
            }
            return;
        }
        if let Some(slot) = self
            .sessions
            .iter_mut()
            .find(|s| s.session_id == summary.session_id)
        {
            *slot = summary;
        } else {
            self.sessions.push(summary);
        }
        self.sort_sessions();
        if self.active_session_id.is_none() {
            self.active_session_id = self.sessions.first().map(|s| s.session_id.clone());
        }
    }

    pub fn remove_session(&mut self, session_id: &str) {
        self.sessions.retain(|s| s.session_id != session_id);
        self.events.remove(session_id);
        self.approvals.remove(session_id);
        self.diffs.remove(session_id);
        self.loaded_sessions.remove(session_id);
        if self.active_session_id.as_deref() == Some(session_id) {
            self.active_session_id = self.sessions.first().map(|s| s.session_id.clone());
            self.scroll_offset = 0;
            self.auto_follow = true;
            self.unseen_below = false;
        }
    }

    pub fn upsert_peer(&mut self, peer: PeerInfo) {
        if let Some(slot) = self
            .peers
            .iter_mut()
            .find(|p| p.endpoint_id == peer.endpoint_id)
        {
            *slot = peer;
        } else {
            self.peers.push(peer);
        }
        self.sort_peers();
    }

    pub fn sort_peers(&mut self) {
        self.peers.sort_by(|a, b| {
            b.is_local
                .cmp(&a.is_local)
                .then_with(|| b.online.cmp(&a.online))
                .then_with(|| a.label.cmp(&b.label))
        });
    }

    pub fn sort_sessions(&mut self) {
        match self.sort_mode {
            SortMode::ByNode => {
                let local_id = self
                    .info
                    .as_ref()
                    .map(|i| i.node_id.clone())
                    .unwrap_or_default();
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
    }

    pub fn filtered_sessions(&self) -> Vec<&SessionSummary> {
        let q = self.sidebar_filter.text.trim().to_ascii_lowercase();
        self.sessions
            .iter()
            .filter(|s| {
                if q.is_empty() {
                    return true;
                }
                s.title.to_ascii_lowercase().contains(&q)
                    || s.driver.to_ascii_lowercase().contains(&q)
                    || s.owner_name.to_ascii_lowercase().contains(&q)
                    || s.session_id.to_ascii_lowercase().contains(&q)
                    || s.model
                        .as_deref()
                        .map(|m| m.to_ascii_lowercase().contains(&q))
                        .unwrap_or(false)
            })
            .collect()
    }

    /// Build grouped visual rows (with non-selectable machine/thread headers).
    pub fn build_sidebar_rows(&self) -> Vec<SidebarRow> {
        let filtered = self.filtered_sessions();
        let mut rows = Vec::new();
        match self.sort_mode {
            SortMode::ByNode => {
                let mut grouped: Vec<(String, String, bool, Vec<&SessionSummary>)> = Vec::new();
                for s in filtered {
                    if let Some(g) = grouped.iter_mut().find(|(id, _, _, _)| id == &s.owner_node) {
                        g.3.push(s);
                    } else {
                        let peer = self.peers.iter().find(|p| p.endpoint_id == s.owner_node);
                        let online = peer.map(|p| p.is_local || p.online).unwrap_or(true);
                        let is_local = peer.map(|p| p.is_local).unwrap_or_else(|| {
                            self.info
                                .as_ref()
                                .map(|i| i.node_id == s.owner_node)
                                .unwrap_or(false)
                        });
                        let label = if s.owner_name.is_empty() {
                            peer.map(|p| p.label.clone())
                                .unwrap_or_else(|| "local".into())
                        } else {
                            s.owner_name.clone()
                        };
                        let tag = if is_local {
                            "local"
                        } else if online {
                            "online"
                        } else {
                            "offline"
                        };
                        grouped.push((
                            s.owner_node.clone(),
                            format!("@{label} ({tag})"),
                            online,
                            vec![s],
                        ));
                    }
                }
                for (_, label, online, list) in grouped {
                    rows.push(SidebarRow::GroupHeader {
                        label,
                        meta: list.len().to_string(),
                        online,
                    });
                    for s in list {
                        rows.push(SidebarRow::Session {
                            session_id: s.session_id.clone(),
                        });
                    }
                }
            }
            SortMode::ByThread => {
                let mut last_tid = String::new();
                for s in filtered {
                    if s.thread_id != last_tid {
                        last_tid = s.thread_id.clone();
                        let short = &last_tid[..last_tid.len().min(10)];
                        rows.push(SidebarRow::GroupHeader {
                            label: format!("thread {short}"),
                            meta: String::new(),
                            online: true,
                        });
                    }
                    rows.push(SidebarRow::Session {
                        session_id: s.session_id.clone(),
                    });
                }
            }
            SortMode::Recent => {
                for s in filtered {
                    rows.push(SidebarRow::Session {
                        session_id: s.session_id.clone(),
                    });
                }
            }
        }
        rows
    }

    pub fn select_next_session(&mut self, delta: isize) -> Option<SessionId> {
        let ids: Vec<SessionId> = self
            .build_sidebar_rows()
            .into_iter()
            .filter_map(|r| match r {
                SidebarRow::Session { session_id } => Some(session_id),
                SidebarRow::GroupHeader { .. } => None,
            })
            .collect();
        if ids.is_empty() {
            return None;
        }
        let cur = self
            .active_session_id
            .as_deref()
            .and_then(|id| ids.iter().position(|x| x == id))
            .unwrap_or(0);
        let len = ids.len() as isize;
        let next = ((cur as isize + delta).rem_euclid(len)) as usize;
        let target = ids[next].clone();
        self.select_session_id(target.clone());
        Some(target)
    }

    pub fn seed_last_seen_if_absent(&mut self, s: &SessionSummary) {
        self.last_seen_seq
            .entry(s.session_id.clone())
            .or_insert(s.last_seq);
    }

    pub fn mark_session_seen(&mut self, session_id: &str, seq_override: Option<u64>) {
        let sum_seq = self
            .sessions
            .iter()
            .find(|s| s.session_id == session_id)
            .map(|s| s.last_seq)
            .unwrap_or(0);
        let ev_seq = self
            .events
            .get(session_id)
            .and_then(|v| v.last())
            .map(|e| e.seq)
            .unwrap_or(0);
        let cur = self.last_seen_seq.get(session_id).copied().unwrap_or(0);
        let next = cur.max(sum_seq).max(ev_seq).max(seq_override.unwrap_or(0));
        self.last_seen_seq.insert(session_id.to_string(), next);
        self.unread_done.remove(session_id);
    }

    pub fn is_session_unread_done(&self, s: &SessionSummary) -> bool {
        if s.state != SessionState::Idle || s.pending_approvals > 0 {
            return false;
        }
        if self.active_session_id.as_deref() == Some(s.session_id.as_str()) {
            return false;
        }
        if self.unread_done.contains(&s.session_id) {
            return true;
        }
        self.last_seen_seq
            .get(&s.session_id)
            .map(|&seen| s.last_seq > seen)
            .unwrap_or(false)
    }

    pub fn attention_tier(&self, s: &SessionSummary) -> Option<u8> {
        if s.state == SessionState::Moved {
            return None;
        }
        if s.pending_approvals > 0 || s.state == SessionState::WaitingApproval {
            return Some(0);
        }
        if s.state == SessionState::Failed {
            return Some(1);
        }
        if self.is_session_unread_done(s) {
            return Some(2);
        }
        None
    }

    pub fn total_unread_done(&self) -> usize {
        self.sessions
            .iter()
            .filter(|s| self.is_session_unread_done(s))
            .count()
    }

    pub fn session_usage_totals(&self, session_id: &str) -> (u64, u64, f64, bool) {
        let Some(evs) = self.events.get(session_id) else {
            return (0, 0, 0.0, false);
        };
        let mut inp = 0u64;
        let mut out = 0u64;
        let mut cost = 0.0f64;
        let mut any = false;
        for ev in evs {
            if let wisp_proto::EventKind::TurnCompleted {
                usage: Some(ref u), ..
            } = ev.kind
            {
                any = true;
                inp = inp.saturating_add(u.input_tokens);
                out = out.saturating_add(u.output_tokens);
                if let Some(c) = u.cost_usd {
                    if c.is_finite() && c > 0.0 {
                        cost += c;
                    }
                }
            }
        }
        (inp, out, cost, any)
    }

    pub fn thread_peers(&self, session: &SessionSummary) -> Vec<&SessionSummary> {
        if session.thread_id.is_empty() {
            return Vec::new();
        }
        let mut peers: Vec<&SessionSummary> = self
            .sessions
            .iter()
            .filter(|s| s.thread_id == session.thread_id && s.state != SessionState::Moved)
            .collect();
        peers.sort_by(|a, b| a.session_id.cmp(&b.session_id));
        if peers.len() < 2 {
            Vec::new()
        } else {
            peers
        }
    }

    pub fn last_assistant_text(&self) -> Option<String> {
        let sid = self.active_session_id.as_deref()?;
        let evs = self.events.get(sid)?;
        let mut last_turn: Option<&str> = None;
        for ev in evs.iter().rev() {
            if let wisp_proto::EventKind::MessageDelta {
                turn_id,
                channel: wisp_proto::DeltaChannel::Assistant,
                ..
            } = &ev.kind
            {
                last_turn = Some(turn_id.as_str());
                break;
            }
        }
        let tid = last_turn?;
        let mut out = String::new();
        for ev in evs {
            if let wisp_proto::EventKind::MessageDelta {
                turn_id,
                channel: wisp_proto::DeltaChannel::Assistant,
                text,
            } = &ev.kind
            {
                if turn_id == tid {
                    out.push_str(text);
                }
            }
        }
        if out.trim().is_empty() { None } else { Some(out) }
    }

    pub fn select_session_id(&mut self, session_id: SessionId) {
        if self.active_session_id.as_deref() != Some(session_id.as_str()) {
            self.active_session_id = Some(session_id.clone());
            self.scroll_offset = 0;
            self.auto_follow = true;
            self.unseen_below = false;
            self.diff_selected_file = 0;
            self.diff_file_scroll = 0;
            self.diff_scroll = 0;
            self.completion.close();
        }
        self.mark_session_seen(&session_id, None);
    }

    pub fn jump_next_attention(&mut self) -> Option<SessionId> {
        let mut ranked: Vec<(u8, i64, SessionId)> = self
            .sessions
            .iter()
            .filter_map(|s| {
                let tier = self.attention_tier(s)?;
                Some((tier, s.updated_at_ms, s.session_id.clone()))
            })
            .collect();
        if ranked.is_empty() {
            return None;
        }
        ranked.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| b.1.cmp(&a.1)));
        let ids: Vec<SessionId> = ranked.into_iter().map(|(_, _, id)| id).collect();
        let next_idx = self
            .active_session_id
            .as_deref()
            .and_then(|id| ids.iter().position(|x| x == id))
            .map(|i| (i + 1) % ids.len())
            .unwrap_or(0);
        let id = ids[next_idx].clone();
        self.select_session_id(id.clone());
        Some(id)
    }

    pub fn pick_best_driver_idx(drivers: &[DriverDescriptor]) -> usize {
        for pref in ["claude", "codex", "pi", "acp"] {
            if let Some(idx) = drivers
                .iter()
                .position(|d| d.name == pref && d.health == DriverHealth::Ready)
            {
                return idx;
            }
        }
        drivers
            .iter()
            .position(|d| d.name != "mock" && d.health == DriverHealth::Ready)
            .or_else(|| drivers.iter().position(|d| d.available))
            .unwrap_or(0)
    }

    pub fn build_config_modal(&self) -> Option<ConfigModal> {
        let s = self.active_session()?;
        let desc = self.driver_desc_for(&s.owner_node, &s.driver);

        let mut model_options: Vec<(Option<String>, String, Option<String>)> = Vec::new();
        let def_model_label = desc
            .as_ref()
            .and_then(|d| d.models.iter().find(|m| m.is_default))
            .map(|m| format!("Default ({})", m.label))
            .unwrap_or_else(|| "Default".into());
        model_options.push((None, def_model_label, None));
        if let Some(ref d) = desc {
            for m in &d.models {
                model_options.push((Some(m.id.clone()), m.label.clone(), m.description.clone()));
            }
        }
        if let Some(ref cur) = s.model {
            if !model_options
                .iter()
                .any(|(id, _, _)| id.as_deref() == Some(cur.as_str()))
            {
                model_options.push((Some(cur.clone()), cur.clone(), Some("Custom model".into())));
            }
        }
        if desc.as_ref().map(|d| d.supports_custom_model).unwrap_or(true) {
            model_options.push((
                Some("__custom__".into()),
                "Custom model ID…".into(),
                Some("Enter any provider/model string".into()),
            ));
        }
        let model_idx = model_options
            .iter()
            .position(|(id, _, _)| id.as_deref() == s.model.as_deref())
            .unwrap_or(0);

        let effort_options = build_effort_options(desc.as_ref(), s.model.as_deref(), s.effort.as_deref());
        let effort_idx = effort_options
            .iter()
            .position(|(id, _)| id.as_deref() == s.effort.as_deref())
            .unwrap_or(0);

        let mode_options = build_mode_options(desc.as_ref(), s.permission_mode.as_deref());
        let mode_idx = mode_options
            .iter()
            .position(|(id, _, _)| id.as_deref() == s.permission_mode.as_deref())
            .unwrap_or(0);

        Some(ConfigModal {
            session_id: s.session_id.clone(),
            driver_name: s.driver.clone(),
            section: ConfigSection::Model,
            model_options,
            model_idx,
            custom_model_editing: false,
            custom_model_input: TextInput::new(s.model.clone().unwrap_or_default()),
            effort_options,
            effort_idx,
            mode_options,
            mode_idx,
            driver_desc: desc,
        })
    }

    pub fn build_new_session_modal(&self) -> NewSessionModal {
        let mut peers = self.peers.clone();
        if peers.is_empty() {
            if let Some(ref info) = self.info {
                peers.push(PeerInfo {
                    endpoint_id: info.node_id.clone(),
                    label: info.node_name.clone(),
                    role: wisp_proto::PeerRole::Owner,
                    is_local: true,
                    online: true,
                    addr_json: None,
                    drivers: info.drivers.clone(),
                    last_seen_ms: None,
                });
            }
        }
        let peer_idx = 0;
        let drivers = peers
            .get(peer_idx)
            .map(|p| {
                if !p.drivers.is_empty() {
                    p.drivers.clone()
                } else {
                    self.info
                        .as_ref()
                        .map(|i| i.drivers.clone())
                        .unwrap_or_default()
                }
            })
            .unwrap_or_default();
        let driver_idx = Self::pick_best_driver_idx(&drivers);
        let desc = drivers.get(driver_idx);
        let model_options = build_simple_model_options(desc);
        let mode_options = build_simple_mode_options(desc);
        let cwd = self
            .info
            .as_ref()
            .and_then(|i| i.cwd.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or_else(|| ".".into());

        NewSessionModal {
            field: NewSessionField::Driver,
            peers,
            peer_idx,
            drivers,
            driver_idx,
            model_options,
            model_idx: 0,
            mode_options,
            mode_idx: 0,
            workspace: TextInput::new(cwd),
            isolate_worktree: false,
            branch: TextInput::default(),
            title: TextInput::default(),
            prompt: TextInput::default(),
        }
    }

    pub fn build_fork_modal(&self) -> Option<ForkModal> {
        let s = self.active_session()?;
        let drivers = self.drivers_for_node(&s.owner_node);
        let driver_idx = drivers
            .iter()
            .position(|d| d.name == s.driver)
            .unwrap_or(0);
        let desc = drivers.get(driver_idx);
        let model_options = build_simple_model_options(desc);
        let model_idx = model_options
            .iter()
            .position(|(id, _)| id.as_deref() == s.model.as_deref())
            .unwrap_or(0);
        let mode_options = build_simple_mode_options(desc);
        let mode_idx = mode_options
            .iter()
            .position(|(id, _)| id.as_deref() == s.permission_mode.as_deref())
            .unwrap_or(0);
        Some(ForkModal {
            source_session_id: s.session_id.clone(),
            field: 0,
            drivers,
            driver_idx,
            model_options,
            model_idx,
            mode_options,
            mode_idx,
            title: TextInput::new(format!("{} (fork)", s.title)),
        })
    }
}

pub fn build_effort_options(
    desc: Option<&DriverDescriptor>,
    model_id: Option<&str>,
    current: Option<&str>,
) -> Vec<(Option<String>, String)> {
    let mut levels: Vec<String> = Vec::new();
    let mut def_effort: Option<String> = None;
    if let Some(d) = desc {
        let matched = match model_id {
            Some(mid) => d.models.iter().find(|m| m.id == mid),
            None => d.models.iter().find(|m| m.is_default),
        };
        if let Some(m) = matched {
            def_effort = m.default_effort.clone();
            if !m.effort_levels.is_empty() {
                levels = m.effort_levels.clone();
            }
        }
        if levels.is_empty() {
            levels = d.effort_levels.clone();
        }
    }
    let mut out = vec![(
        None,
        match def_effort.as_deref() {
            Some(de) => format!("Default ({})", crate::theme::format_effort(Some(de))),
            None => "Default".into(),
        },
    )];
    for lv in levels {
        let label = crate::theme::format_effort(Some(&lv));
        out.push((Some(lv), label));
    }
    if let Some(cur) = current {
        if !out.iter().any(|(id, _)| id.as_deref() == Some(cur)) {
            out.push((
                Some(cur.to_string()),
                crate::theme::format_effort(Some(cur)),
            ));
        }
    }
    out
}

pub fn build_mode_options(
    desc: Option<&DriverDescriptor>,
    current: Option<&str>,
) -> Vec<(Option<String>, String, String)> {
    let mut out = vec![(
        None,
        "Default".into(),
        crate::theme::permission_mode_desc("").into(),
    )];
    if let Some(d) = desc {
        for m in &d.permission_modes {
            out.push((
                Some(m.clone()),
                crate::theme::format_permission_mode(Some(m)),
                crate::theme::permission_mode_desc(m).into(),
            ));
        }
    }
    if let Some(cur) = current {
        if !out.iter().any(|(id, _, _)| id.as_deref() == Some(cur)) {
            out.push((
                Some(cur.to_string()),
                crate::theme::format_permission_mode(Some(cur)),
                crate::theme::permission_mode_desc(cur).into(),
            ));
        }
    }
    out
}

pub fn build_simple_model_options(desc: Option<&DriverDescriptor>) -> Vec<(Option<String>, String)> {
    let mut out = vec![(None, "Default".into())];
    if let Some(d) = desc {
        for m in &d.models {
            out.push((Some(m.id.clone()), m.label.clone()));
        }
    }
    out
}

pub fn build_simple_mode_options(desc: Option<&DriverDescriptor>) -> Vec<(Option<String>, String)> {
    let mut out = vec![(None, "Default".into())];
    if let Some(d) = desc {
        for m in &d.permission_modes {
            out.push((Some(m.clone()), crate::theme::format_permission_mode(Some(m))));
        }
    }
    out
}
