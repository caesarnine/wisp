use ratatui::layout::Rect;
use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};
use wisp_proto::{
    DiscoveredLanPeer, DriverDescriptor, DriverHealth, DriverUpdateInfo, EventKind, EventRecord,
    NodeInfo, PeerInfo, PendingApproval, PendingLanPairRequest, PortTunnelInfo, PromptMode,
    SessionId, SessionState, SessionSummary, UserSettings, WorkspaceDiffStatus,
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

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InspectTarget {
    Linked(SessionId),
    Subagent { parent_id: SessionId, call_id: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub enum RightSplit {
    #[default]
    None,
    Diff,
    Inspect(InspectTarget),
}

#[derive(Debug, Clone)]
pub struct DiffCommentChip {
    pub file: String,
    pub line: u32,
    pub snippet: String,
    pub note: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChildStatus {
    NeedsYou,
    Working,
    Done,
    Error,
}

#[derive(Debug, Clone)]
pub struct NativeSubagentSummary {
    pub call_id: String,
    pub title: String,
    pub agent_type: String,
    pub prompt: String,
    pub output: Option<String>,
    pub status: ChildStatus,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SortMode {
    Inbox,
    ByNode,
    Recent,
}

impl SortMode {
    pub fn label(self) -> &'static str {
        match self {
            Self::Inbox => "Inbox",
            Self::ByNode => "Machines",
            Self::Recent => "Recent",
        }
    }

    pub fn next(self) -> Self {
        match self {
            Self::Inbox => Self::ByNode,
            Self::ByNode => Self::Recent,
            Self::Recent => Self::Inbox,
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
    Child {
        target: InspectTarget,
        title: String,
        tag: String,
        status: ChildStatus,
    },
    ChildSummary {
        count: usize,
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
    DiffComment {
        file: String,
        line: u32,
        snippet: String,
        input: TextInput,
    },
}

/// Interactive hit regions recorded during render for mouse clicks & scrolling.
#[derive(Debug, Default, Clone)]
pub struct UiRegions {
    pub sidebar: Rect,
    pub sidebar_rows: Vec<(Rect, SessionId)>,
    pub sidebar_child_rows: Vec<(Rect, InspectTarget)>,
    pub timeline: Rect,
    pub diff_pane: Rect,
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
    pub settings: UserSettings,
    pub peers: Vec<PeerInfo>,
    pub sessions: Vec<SessionSummary>,
    pub active_session_id: Option<SessionId>,

    pub events: HashMap<SessionId, Vec<EventRecord>>,
    pub tool_deltas: HashMap<SessionId, HashMap<String, String>>,
    pub harness_commands: HashMap<SessionId, Vec<wisp_proto::HarnessCommand>>,
    pub plan_expanded: bool,
    pub approvals: HashMap<SessionId, Vec<PendingApproval>>,
    pub diffs: HashMap<SessionId, WorkspaceDiffStatus>,
    pub diff_scope: DiffScope,
    pub diff_wrap: bool,
    pub diff_selected_file: usize,
    pub diff_file_scroll: usize,
    pub diff_scroll: u16,
    pub diff_hunk_lines: Vec<u16>,
    pub diff_reviewed_files: HashSet<String>,
    pub diff_cursor_line: u32,
    pub diff_cursor_snippet: String,
    pub diff_last_max_scroll: u16,

    pub vim_mode: bool,
    pub leader_pending: Option<Instant>,
    pub right_split: RightSplit,
    pub focus: Focus,
    pub input_mode: InputMode,
    pub main_view: MainView,
    pub prompt_mode: PromptMode,
    pub sort_mode: SortMode,
    pub sidebar_visible: bool,
    pub sidebar_overlay: bool,
    pub sidebar_filter: TextInput,
    pub show_archived_sidebar: bool,

    pub composer: TextInput,
    pub composer_comments: Vec<DiffCommentChip>,
    drafts: HashMap<SessionId, (TextInput, Vec<DiffCommentChip>)>,
    pub queued_prompts: HashMap<SessionId, Vec<String>>,
    pub last_archived: Option<(SessionId, String, Instant)>,
    pub pending_editor_launch: bool,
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
    #[allow(dead_code)]
    pub fn new(base_url: String) -> Self {
        Self::new_with_opts(base_url, false)
    }

    pub fn new_with_opts(base_url: String, vim_mode: bool) -> Self {
        let auth_token = std::env::var("WISP_AUTH_TOKEN")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        Self {
            base_url: base_url.trim_end_matches('/').to_string(),
            auth_token,
            info: None,
            settings: UserSettings::default(),
            peers: Vec::new(),
            sessions: Vec::new(),
            active_session_id: None,
            events: HashMap::new(),
            tool_deltas: HashMap::new(),
            harness_commands: HashMap::new(),
            plan_expanded: false,
            approvals: HashMap::new(),
            diffs: HashMap::new(),
            diff_scope: DiffScope::Working,
            diff_wrap: true,
            diff_selected_file: 0,
            diff_file_scroll: 0,
            diff_scroll: 0,
            diff_hunk_lines: Vec::new(),
            diff_reviewed_files: HashSet::new(),
            diff_cursor_line: 1,
            diff_cursor_snippet: String::new(),
            diff_last_max_scroll: 0,
            vim_mode,
            leader_pending: None,
            right_split: RightSplit::None,
            focus: if vim_mode {
                Focus::Sidebar
            } else {
                Focus::Composer
            },
            input_mode: if vim_mode {
                InputMode::Normal
            } else {
                InputMode::Insert
            },
            main_view: MainView::Chat,
            prompt_mode: PromptMode::FollowUp,
            sort_mode: SortMode::Inbox,
            sidebar_visible: true,
            sidebar_overlay: false,
            sidebar_filter: TextInput::default(),
            show_archived_sidebar: false,
            composer: TextInput::default(),
            composer_comments: Vec::new(),
            drafts: HashMap::new(),
            queued_prompts: HashMap::new(),
            last_archived: None,
            pending_editor_launch: false,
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
                self.select_first();
            }
            return;
        }
        if let Some(slot) = self
            .sessions
            .iter_mut()
            .find(|s| s.session_id == summary.session_id)
        {
            if summary.generation < slot.generation ||
                (summary.generation == slot.generation && summary.last_seq < slot.last_seq) {
                return;
            }
            *slot = summary;
        } else {
            self.sessions.push(summary);
        }
        self.sort_sessions();
        if self.active_session_id.is_none() {
            self.select_first();
        }
    }

    pub fn remove_session(&mut self, session_id: &str) {
        self.sessions.retain(|s| s.session_id != session_id);
        self.events.remove(session_id);
        self.tool_deltas.remove(session_id);
        self.harness_commands.remove(session_id);
        self.approvals.remove(session_id);
        self.diffs.remove(session_id);
        self.loaded_sessions.remove(session_id);
        if self.active_session_id.as_deref() == Some(session_id) {
            self.select_first();
            self.scroll_offset = 0;
            self.auto_follow = true;
            self.unseen_below = false;
        }
        self.drafts.remove(session_id);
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
            SortMode::Inbox => {
                self.sessions
                    .sort_by(|a, b| b.updated_at_ms.cmp(&a.updated_at_ms));
            }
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
            SortMode::Recent => {
                self.sessions
                    .sort_by(|a, b| b.updated_at_ms.cmp(&a.updated_at_ms));
            }
        }
    }

    pub fn extract_subagents_for(&self, parent_id: &str) -> Vec<NativeSubagentSummary> {
        let Some(evs) = self.events.get(parent_id) else {
            return Vec::new();
        };
        let mut by_call: Vec<NativeSubagentSummary> = Vec::new();
        for ev in evs {
            match &ev.kind {
                EventKind::ToolCallStarted {
                    call_id,
                    name,
                    input,
                    parent_call_id,
                    tool_kind,
                } => {
                    if parent_call_id.is_some() {
                        continue;
                    }
                    let lower = name.trim().to_ascii_lowercase();
                    let is_sub = tool_kind.as_deref() == Some("subagent")
                        || matches!(
                            lower.as_str(),
                            "agent"
                                | "task"
                                | "spawn_agent"
                                | "subagent"
                                | "delegate"
                                | "run_subagent"
                        )
                        || lower.ends_with("_subagent")
                        || lower.ends_with(":agent")
                        || lower.ends_with(":task");
                    if !is_sub {
                        continue;
                    }
                    let title = input
                        .get("description")
                        .or_else(|| input.get("title"))
                        .or_else(|| input.get("role"))
                        .or_else(|| input.get("name"))
                        .and_then(|v| v.as_str())
                        .unwrap_or(name.as_str())
                        .trim()
                        .to_string();
                    let agent_type = input
                        .get("subagent_type")
                        .or_else(|| input.get("agent_type"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("sub")
                        .to_string();
                    let prompt = input
                        .get("prompt")
                        .or_else(|| input.get("task"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    by_call.push(NativeSubagentSummary {
                        call_id: call_id.clone(),
                        title,
                        agent_type,
                        prompt,
                        output: None,
                        status: ChildStatus::Working,
                    });
                }
                EventKind::ToolCallOutput {
                    call_id,
                    output,
                    is_error,
                    ..
                } => {
                    if let Some(sub) = by_call.iter_mut().find(|s| &s.call_id == call_id) {
                        sub.status = if *is_error {
                            ChildStatus::Error
                        } else {
                            ChildStatus::Done
                        };
                        sub.output = Some(
                            output
                                .as_str()
                                .map(String::from)
                                .or_else(|| output.get("output").and_then(|v| v.as_str()).map(String::from))
                                .unwrap_or_else(|| output.to_string()),
                        );
                    }
                }
                _ => {}
            }
        }
        by_call
    }

    pub fn child_rows_for_parent(&self, parent_id: &str) -> Vec<SidebarRow> {
        let mut children: Vec<(InspectTarget, String, String, ChildStatus)> = Vec::new();
        let parents: HashMap<_, _> = self
            .sessions
            .iter()
            .filter(|s| s.archived_at_ms.is_none())
            .map(|s| (s.session_id.as_str(), s.parent_session_id.as_deref()))
            .collect();
        for s in &self.sessions {
            let mut parent = s.parent_session_id.as_deref();
            let mut seen = HashSet::new();
            while let Some(id) = parent {
                if id == parent_id || !seen.insert(id) {
                    break;
                }
                parent = parents.get(id).copied().flatten();
            }
            if parent == Some(parent_id)
                && s.session_id != parent_id
                && s.archived_at_ms.is_none()
                && parents.contains_key(parent_id)
            {
                let status = if s.pending_approvals > 0 || s.state == SessionState::WaitingApproval
                {
                    ChildStatus::NeedsYou
                } else if s.state == SessionState::Failed {
                    ChildStatus::Error
                } else if matches!(s.state, SessionState::Running | SessionState::Migrating) {
                    ChildStatus::Working
                } else {
                    ChildStatus::Done
                };
                let short_drv = match s.driver.as_str() {
                    "claude" => "cld",
                    "codex" => "cdx",
                    "antigravity" => "agy",
                    "pi" => "pi",
                    "opencode" => "oc",
                    other => other,
                };
                children.push((
                    InspectTarget::Linked(s.session_id.clone()),
                    s.title.clone(),
                    if self.sessions.iter().any(|p| p.session_id == parent_id && p.owner_node != s.owner_node) {
                        format!("⇄ {short_drv} @{}", s.owner_name.chars().take(8).collect::<String>())
                    } else {
                        format!("⇄ {short_drv}")
                    },
                    status,
                ));
            }
        }
        for sub in self.extract_subagents_for(parent_id) {
            children.push((
                InspectTarget::Subagent {
                    parent_id: parent_id.to_string(),
                    call_id: sub.call_id,
                },
                sub.title,
                "sub".into(),
                sub.status,
            ));
        }

        if children.is_empty() {
            return Vec::new();
        }
        let is_focused = self.active_session_id.as_deref() == Some(parent_id);
        let any_active = children
            .iter()
            .any(|(_, _, _, st)| matches!(st, ChildStatus::Working | ChildStatus::NeedsYou | ChildStatus::Error));
        if !is_focused && !any_active {
            return vec![SidebarRow::ChildSummary {
                count: children.len(),
            }];
        }

        let mut out = Vec::new();
        children.sort_by_key(|(_, _, _, s)| match s {
            ChildStatus::NeedsYou => 0,
            ChildStatus::Error => 1,
            ChildStatus::Working => 2,
            ChildStatus::Done => 3,
        });
        let cap = 3usize.max(
            children
                .iter()
                .filter(|(_, _, _, s)| matches!(s, ChildStatus::NeedsYou))
                .count(),
        );
        for (target, title, tag, status) in children.iter().take(cap) {
            out.push(SidebarRow::Child {
                target: target.clone(),
                title: title.clone(),
                tag: tag.clone(),
                status: *status,
            });
        }
        if children.len() > cap {
            out.push(SidebarRow::ChildSummary {
                count: children.len() - cap,
            });
        }
        out
    }

    pub fn clear_expired_undo(&mut self) {
        if let Some((_, _, exp)) = &self.last_archived {
            if Instant::now() >= *exp {
                self.last_archived = None;
            }
        }
        if let Some(arm) = self.leader_pending {
            if arm.elapsed() >= Duration::from_secs(4) {
                self.leader_pending = None;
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

    /// Build grouped visual rows (Async Inbox, Machines, or Recent) with state-driven 1-row child trees.
    pub fn build_sidebar_rows(&self) -> Vec<SidebarRow> {
        let filtered = self.filtered_sessions();
        let all_ids: HashSet<&str> = filtered
            .iter()
            .filter(|s| s.archived_at_ms.is_none())
            .map(|s| s.session_id.as_str())
            .collect();
        let top_level: Vec<&SessionSummary> = filtered
            .iter()
            .copied()
            .filter(|s| {
                s.archived_at_ms.is_some()
                    || s.parent_session_id
                        .as_deref()
                        .map(|pid| !all_ids.contains(pid))
                        .unwrap_or(true)
            })
            .collect();

        let mut rows = Vec::new();
        match self.sort_mode {
            SortMode::Inbox => {
                let mut needs_you: Vec<&SessionSummary> = Vec::new();
                let mut ready: Vec<&SessionSummary> = Vec::new();
                let mut working: Vec<&SessionSummary> = Vec::new();
                let mut open: Vec<&SessionSummary> = Vec::new();
                let mut archived: Vec<&SessionSummary> = Vec::new();

                for s in top_level {
                    if s.archived_at_ms.is_some() && s.pending_approvals == 0 {
                        archived.push(s);
                        continue;
                    }
                    let children = self.child_rows_for_parent(&s.session_id);
                    let child_needs = children.iter().any(|r| {
                        matches!(
                            r,
                            SidebarRow::Child {
                                status: ChildStatus::NeedsYou | ChildStatus::Error,
                                ..
                            }
                        )
                    });
                    let child_working = children.iter().any(|r| {
                        matches!(
                            r,
                            SidebarRow::Child {
                                status: ChildStatus::Working,
                                ..
                            }
                        )
                    });

                    if s.pending_approvals > 0
                        || matches!(s.state, SessionState::WaitingApproval | SessionState::Failed)
                        || child_needs
                    {
                        needs_you.push(s);
                    } else if matches!(s.state, SessionState::Running | SessionState::Migrating)
                        || child_working
                    {
                        working.push(s);
                    } else if self.is_session_unread_done(s) {
                        ready.push(s);
                    } else {
                        open.push(s);
                    }
                }

                let push_bucket = |rows: &mut Vec<SidebarRow>, label: &str, list: Vec<&SessionSummary>, online: bool| {
                    if list.is_empty() {
                        return;
                    }
                    rows.push(SidebarRow::GroupHeader {
                        label: label.to_string(),
                        meta: list.len().to_string(),
                        online,
                    });
                    for s in list {
                        rows.push(SidebarRow::Session {
                            session_id: s.session_id.clone(),
                        });
                        rows.extend(self.child_rows_for_parent(&s.session_id));
                    }
                };

                push_bucket(&mut rows, "NEEDS YOU", needs_you, true);
                push_bucket(&mut rows, "READY", ready, true);
                push_bucket(&mut rows, "WORKING", working, true);
                push_bucket(&mut rows, "OPEN", open, false);

                if !archived.is_empty() {
                    let hdr = if self.show_archived_sidebar {
                        "ARCHIVED ▾"
                    } else {
                        "ARCHIVED ▸"
                    };
                    rows.push(SidebarRow::GroupHeader {
                        label: hdr.to_string(),
                        meta: archived.len().to_string(),
                        online: false,
                    });
                    if self.show_archived_sidebar {
                        for s in archived {
                            rows.push(SidebarRow::Session {
                                session_id: s.session_id.clone(),
                            });
                        }
                    }
                }
            }
            SortMode::ByNode => {
                // In Machines view, list EVERY non-archived session directly under its host
                // machine (including cross-machine spawned linked children) so remote servers
                // accurately display all agents running on them.
                let mut grouped: Vec<(String, String, bool, Vec<&SessionSummary>)> = Vec::new();
                for s in filtered {
                    if s.archived_at_ms.is_some() {
                        continue;
                    }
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
                        // Only attach native in-harness subagents here; linked sessions already
                        // have their own first-class row under their actual host machine.
                        for sub in self.extract_subagents_for(&s.session_id).into_iter().take(3) {
                            rows.push(SidebarRow::Child {
                                target: InspectTarget::Subagent {
                                    parent_id: s.session_id.clone(),
                                    call_id: sub.call_id,
                                },
                                title: sub.title,
                                tag: "sub".into(),
                                status: sub.status,
                            });
                        }
                    }
                }
            }
            SortMode::Recent => {
                for s in top_level {
                    if s.archived_at_ms.is_some() {
                        continue;
                    }
                    rows.push(SidebarRow::Session {
                        session_id: s.session_id.clone(),
                    });
                    rows.extend(self.child_rows_for_parent(&s.session_id));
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
                _ => None,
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

    pub fn active_plan(&self, session_id: &str) -> Option<(Option<&str>, &[wisp_proto::PlanItem])> {
        let evs = self.events.get(session_id)?;
        for ev in evs.iter().rev() {
            if let wisp_proto::EventKind::PlanUpdated {
                ref explanation,
                ref items,
            } = ev.kind
            {
                if items.is_empty() {
                    return None;
                }
                return Some((explanation.as_deref(), items.as_slice()));
            }
        }
        None
    }

    pub fn session_context_usage(
        &self,
        session_id: &str,
    ) -> (u64, u64, f64, Option<u64>, Option<u64>, bool) {
        let mut inp = 0u64;
        let mut out = 0u64;
        let mut cost = 0.0f64;
        let mut ctx_tokens: Option<u64> = None;
        let mut ctx_window: Option<u64> = None;
        let mut any = false;
        if let Some(evs) = self.events.get(session_id) {
            for ev in evs {
                match &ev.kind {
                    wisp_proto::EventKind::TurnCompleted { usage: Some(u), .. } => {
                        any = true;
                        inp = inp.saturating_add(u.input_tokens);
                        out = out.saturating_add(u.output_tokens);
                        if let Some(c) = u.cost_usd {
                            if c.is_finite() && c > 0.0 {
                                cost += c;
                            }
                        }
                        if let Some(ct) = u.context_tokens {
                            ctx_tokens = Some(ct);
                        }
                        if let Some(cw) = u.context_window {
                            ctx_window = Some(cw);
                        }
                    }
                    wisp_proto::EventKind::ContextUsageUpdated { usage: u } => {
                        any = true;
                        if let Some(ct) = u.context_tokens {
                            ctx_tokens = Some(ct);
                        } else if u.input_tokens > 0 {
                            ctx_tokens = Some(u.input_tokens);
                        }
                        if let Some(cw) = u.context_window {
                            ctx_window = Some(cw);
                        }
                        if let Some(c) = u.cost_usd {
                            if c.is_finite() && c > cost {
                                cost = c;
                            }
                        }
                    }
                    wisp_proto::EventKind::CompactionEvent {
                        phase: wisp_proto::CompactionPhase::Completed,
                        tokens_after: Some(after),
                        ..
                    } => {
                        any = true;
                        ctx_tokens = Some(*after);
                    }
                    _ => {}
                }
            }
        }
        if let Some(s) = self.sessions.iter().find(|x| x.session_id == session_id) {
            if ctx_tokens.is_none() {
                ctx_tokens = s.context_tokens;
            }
            if ctx_window.is_none() {
                ctx_window = s.context_window;
            }
            if let Some(sc) = s.total_cost_usd {
                if sc.is_finite() && sc > cost {
                    cost = sc;
                    any = true;
                }
            }
            if ctx_tokens.is_some() || ctx_window.is_some() {
                any = true;
            }
        }
        (inp, out, cost, ctx_tokens, ctx_window, any)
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
                parent_call_id: None,
            } = &ev.kind
            {
                if turn_id == tid {
                    out.push_str(text);
                }
            }
        }
        if out.trim().is_empty() { None } else { Some(out) }
    }

    pub fn history_cursor(&self, session_id: &str) -> u64 {
        let mut cursor = 0;
        if let Some(events) = self.events.get(session_id) {
            for event in events {
                if event.seq != cursor + 1 { break; }
                cursor = event.seq;
            }
        }
        cursor
    }

    pub fn clear_selection(&mut self) {
        if let Some(previous) = self.active_session_id.take() {
            let draft = (std::mem::take(&mut self.composer), std::mem::take(&mut self.composer_comments));
            if !draft.0.text.is_empty() || !draft.1.is_empty() {
                self.drafts.insert(previous, draft);
            }
        }
        self.history_idx = None;
        self.history_draft.clear();
        self.prompt_mode = PromptMode::FollowUp;
        self.completion.close();
    }

    fn select_first(&mut self) {
        if let Some(first) = self.sessions.first() {
            self.select_session_id(first.session_id.clone());
        } else {
            self.clear_selection();
        }
    }

    pub fn select_session_id(&mut self, session_id: SessionId) {
        if self.active_session_id.as_deref() != Some(session_id.as_str()) {
            // Demote the previous session smoothly on switch-away so rows never jump mid-click.
            if let Some(prev) = self.active_session_id.clone() {
                self.mark_session_seen(&prev, None);
            }
            self.clear_selection();
            (self.composer, self.composer_comments) = self.drafts.remove(&session_id).unwrap_or_default();
            self.active_session_id = Some(session_id.clone());
            self.scroll_offset = 0;
            self.auto_follow = true;
            self.unseen_below = false;
            self.diff_selected_file = 0;
            self.diff_file_scroll = 0;
            self.diff_scroll = 0;
            self.completion.close();
            if matches!(self.right_split, RightSplit::Inspect(_)) {
                self.right_split = RightSplit::None;
            }
        }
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
        for pref in ["claude", "codex", "antigravity", "pi", "acp"] {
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
        let mut peers: Vec<PeerInfo> = self
            .peers
            .iter()
            .filter(|p| p.role.hosts_sessions())
            .cloned()
            .collect();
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

        let default_mode_idx = mode_options
            .iter()
            .position(|(id, _)| id.as_deref() == Some(self.settings.default_permission_mode.as_str()))
            .unwrap_or(0);

        NewSessionModal {
            field: NewSessionField::Prompt,
            peers,
            peer_idx,
            drivers,
            driver_idx,
            model_options,
            model_idx: 0,
            mode_options,
            mode_idx: default_mode_idx,
            workspace: TextInput::new(cwd),
            isolate_worktree: self.settings.default_worktree,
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
            levels = m.effort_levels.clone();
        } else if model_id.is_none() {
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
    if desc.is_some_and(|d| d.name == "pi") {
        return vec![(
            None,
            "Pi controls tools".into(),
            "Wisp cannot restrict Pi writes or commands.".into(),
        )];
    }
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
    if desc.is_some_and(|d| d.name == "pi") {
        return vec![(None, "Pi controls tools".into())];
    }
    let mut out = vec![(None, "Default".into())];
    if let Some(d) = desc {
        for m in &d.permission_modes {
            out.push((Some(m.clone()), crate::theme::format_permission_mode(Some(m))));
        }
    }
    out
}
