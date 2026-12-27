pub mod assignments;
pub mod collaboration;
pub mod environments;
pub mod team;
pub mod watches;
pub mod work;
use serde::{Deserialize, Serialize};
use web_time::{SystemTime, UNIX_EPOCH};

/// ALPN protocol identifier for Iroh RPC control & event streaming.
pub const WISP_RPC_ALPN: &[u8] = b"/wisp/rpc/1";
/// ALPN protocol identifier for authenticated BLAKE3 content-addressed blob streaming.
pub const WISP_BLOB_ALPN: &[u8] = b"/wisp/blob/1";
/// ALPN protocol identifier for authenticated loopback TCP/HTTP port tunneling.
pub const WISP_TUNNEL_ALPN: &[u8] = b"/wisp/tunnel/1";
/// ALPN protocol identifier for authenticated interactive remote PTY shell streaming.
pub const WISP_PTY_ALPN: &[u8] = b"/wisp/pty/1";

/// Shared binary-stream wire protocol frames used by both native `wisp-net` and browser `wisp-wasm`.
pub mod wire {
    use serde::{Deserialize, Serialize};

    pub const MAX_FRAME_BYTES: usize = 32 * 1024 * 1024;
    pub const BLOB_CHUNK_BYTES: usize = 64 * 1024;
    pub const MAX_BLOB_TRANSFER_BYTES: u64 = 256 * 1024 * 1024;

    /// Interactive PTY frames multiplexed over local channels or Iroh `/wisp/pty/1`.
    #[derive(Debug, Clone, Serialize, Deserialize)]
    #[serde(tag = "type", rename_all = "snake_case")]
    pub enum PtyFrame {
        Input {
            data: Vec<u8>,
        },
        Resize {
            cols: u16,
            rows: u16,
        },
        Output {
            data: Vec<u8>,
        },
        /// Only sent for an explicitly addressed persistent terminal.
        Control {
            writable: bool,
        },
        Exited {
            code: i32,
        },
    }

    /// The web transports send text, but PTY reads and replay pages can split
    /// a UTF-8 character at any byte. Keep the incomplete suffix per viewer.
    #[derive(Default)]
    pub struct PtyText(Vec<u8>);

    impl PtyText {
        pub fn decode(&mut self, data: &[u8]) -> String {
            self.0.extend_from_slice(data);
            let mut input = self.0.as_slice();
            let mut text = String::with_capacity(input.len());
            while !input.is_empty() {
                match std::str::from_utf8(input) {
                    Ok(valid) => {
                        text.push_str(valid);
                        input = &[];
                    }
                    Err(error) => {
                        let (valid, tail) = input.split_at(error.valid_up_to());
                        text.push_str(std::str::from_utf8(valid).unwrap());
                        input = tail;
                        let Some(n) = error.error_len() else { break };
                        text.push(char::REPLACEMENT_CHARACTER);
                        input = &input[n..];
                    }
                }
            }
            self.0.drain(..self.0.len() - input.len());
            text
        }
    }

    #[test]
    fn terminal_text_across_frames() {
        let mut decoder = PtyText::default();
        let text: String = "→ café 🦀"
            .as_bytes()
            .chunks(1)
            .map(|chunk| decoder.decode(chunk))
            .collect();
        assert_eq!(text, "→ café 🦀");
        assert_eq!(decoder.decode(b"a\xffb"), "a�b");
    }

    #[derive(Debug, Clone, Serialize, Deserialize)]
    pub struct BlobRequest {
        pub hash: String,
    }

    #[derive(Debug, Clone, Serialize, Deserialize)]
    #[serde(tag = "type", rename_all = "snake_case")]
    pub enum BlobResponse {
        Ok { size: u64 },
        Error { message: String },
    }

    #[derive(Debug, Clone, Serialize, Deserialize)]
    pub struct TunnelRequest {
        pub port: u16,
    }

    #[derive(Debug, Clone, Serialize, Deserialize)]
    #[serde(tag = "type", rename_all = "snake_case")]
    pub enum TunnelResponse {
        Ok,
        Error { message: String },
    }

    #[derive(Debug, Default, Clone, Serialize, Deserialize)]
    pub struct PtyOpenRequest {
        #[serde(default)]
        pub session_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub terminal_id: Option<String>,
        /// Identifies a tab across a reload. Never grants a permission.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub view_id: Option<String>,
        #[serde(default)]
        pub take_control: bool,
        #[serde(default)]
        pub setup_driver: Option<String>,
        #[serde(default)]
        pub setup_action: Option<String>,
        pub cols: u16,
        pub rows: u16,
    }

    #[derive(Debug, Clone, Serialize, Deserialize)]
    #[serde(tag = "type", rename_all = "snake_case")]
    pub enum PtyOpenResponse {
        Ok,
        Error { message: String },
    }
}

pub type SessionId = String;
pub type ThreadId = String;
pub type MessageId = String;
pub type ApprovalId = String;
pub type EndpointId = String;

#[cfg(feature = "id-gen")]
pub fn new_session_id() -> SessionId {
    format!("ses_{}", ulid::Ulid::new().to_string().to_lowercase())
}

#[cfg(feature = "id-gen")]
pub fn new_thread_id() -> ThreadId {
    format!("thr_{}", ulid::Ulid::new().to_string().to_lowercase())
}

#[cfg(feature = "id-gen")]
pub fn new_approval_id() -> ApprovalId {
    format!("apr_{}", ulid::Ulid::new().to_string().to_lowercase())
}

#[cfg(feature = "id-gen")]
pub fn new_message_id() -> MessageId {
    format!("msg_{}", uuid::Uuid::now_v7())
}

#[cfg(feature = "id-gen")]
pub fn new_turn_id() -> String {
    format!("trn_{}", ulid::Ulid::new().to_string().to_lowercase())
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Validates that an identifier (`session_id`, `msg_id`, `native_id`, etc.) is safe for
/// path interpolation and storage keys: ASCII alphanumeric, `_`, or `-`, 1..=128 bytes.
pub fn is_safe_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionState {
    Cold,
    Idle,
    Running,
    WaitingApproval,
    Migrating,
    Moved,
    Failed,
}

impl SessionState {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Cold => "cold",
            Self::Idle => "idle",
            Self::Running => "running",
            Self::WaitingApproval => "waiting_approval",
            Self::Migrating => "migrating",
            Self::Moved => "moved",
            Self::Failed => "failed",
        }
    }

    pub fn from_db(s: &str) -> Self {
        match s {
            "cold" => Self::Cold,
            "idle" => Self::Idle,
            "running" => Self::Running,
            "waiting_approval" => Self::WaitingApproval,
            "migrating" => Self::Migrating,
            "moved" => Self::Moved,
            "failed" => Self::Failed,
            _ => Self::Cold,
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PromptMode {
    /// Queued and executed after the active turn completes.
    #[default]
    FollowUp,
    /// Injected mid-turn when the driver supports steering.
    Steer,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryPriority {
    #[default]
    Normal,
    Interrupt,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeltaChannel {
    Assistant,
    Reasoning,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ApprovalDecision {
    AllowOnce,
    AllowSession,
    Deny {
        reason: Option<String>,
    },
    /// Structured response for interactive questions (AskUserQuestion / requestUserInput),
    /// MCP/Pi forms & elicitations, or Plan Review approvals with feedback/answers.
    Submit {
        answers: serde_json::Value,
        #[serde(default)]
        persist_session: bool,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InteractiveQuestionOption {
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InteractiveQuestion {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub header: Option<String>,
    pub prompt: String,
    #[serde(default)]
    pub options: Vec<InteractiveQuestionOption>,
    #[serde(default)]
    pub multi_select: bool,
    #[serde(default = "default_true_setting")]
    pub allow_other: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum InteractivePromptKind {
    ToolPermission,
    PlanReview {
        plan_markdown: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        allowed_prompts: Vec<serde_json::Value>,
    },
    Questions {
        questions: Vec<InteractiveQuestion>,
    },
    Form {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        schema: serde_json::Value,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceSpec {
    pub path: String,
    #[serde(default)]
    pub repo_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceDeltaRef {
    /// BLAKE3 over the transferable content, excluding branch and remote metadata.
    #[serde(default)]
    pub revision: String,
    #[serde(default)]
    pub has_bundle: bool,
    #[serde(default)]
    pub has_index: bool,
    #[serde(default)]
    pub source_node: EndpointId,
    #[serde(default)]
    pub kind: String, // "git_delta" | "snapshot"
    pub repo_url: Option<String>,
    pub base_commit: Option<String>,
    pub blob_hash: String,
    #[serde(default)]
    pub bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BlobAttachment {
    pub name: String,
    pub blob_hash: String,
    pub mime: String,
    pub bytes: u64,
}

/// The one opening prompt authorized when an agent creates a child with a
/// restricted inbox. Consumed on creation, never part of the saved policy.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OpeningMessage {
    pub node: EndpointId,
    pub sender: SessionId,
    pub msg_id: MessageId,
    pub body: String,
}

/// Wisp-to-Wisp capabilities, separate from the provider's tool sandbox.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Coordination {
    pub read_projects: bool,
    pub message: bool,
    pub assign: bool,
    pub spawn: bool,
    pub control: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionPolicy {
    /// Resolves exclusively through an immutable local execution snapshot.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub environment: Option<environments::EnvironmentRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub coordination: Option<Coordination>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub opening_message: Option<OpeningMessage>,
    /// Require a matching, unused reply to a question sent by this session.
    /// Operator prompts are independent of the agent inbox.
    #[serde(default)]
    pub replies_only: bool,
    #[serde(default)]
    pub auto_approve_safe_tools: bool,
    #[serde(default = "default_max_thread_turns")]
    pub max_thread_turns: u32,
    #[serde(default = "default_max_hops")]
    pub max_hops: u32,
    #[serde(default = "default_can_spawn")]
    pub can_spawn: bool,
    #[serde(default = "default_idle_hibernate_secs")]
    pub idle_hibernate_secs: u64,
}

fn default_max_thread_turns() -> u32 {
    24
}
fn default_max_hops() -> u32 {
    8
}
fn default_can_spawn() -> bool {
    true
}
fn default_idle_hibernate_secs() -> u64 {
    300
}

impl SessionPolicy {
    pub fn coordination(&self) -> Coordination {
        self.coordination.unwrap_or(Coordination {
            read_projects: self.can_spawn,
            message: true,
            assign: true,
            spawn: true,
            control: true,
        })
    }
    pub fn may_start_workers(&self) -> bool {
        self.can_spawn && self.coordination().spawn
    }
}

impl Default for SessionPolicy {
    fn default() -> Self {
        Self {
            environment: None,
            coordination: None,
            opening_message: None,
            replies_only: false,
            auto_approve_safe_tools: false,
            max_thread_turns: default_max_thread_turns(),
            max_hops: default_max_hops(),
            can_spawn: default_can_spawn(),
            idle_hibernate_secs: default_idle_hibernate_secs(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ActorRef {
    pub node: EndpointId,
    pub session_id: Option<SessionId>,
    pub label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum TargetRef {
    Session {
        session_id: SessionId,
    },
    Role {
        node: Option<EndpointId>,
        driver: String,
        alias: Option<String>,
    },
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct TokenUsage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_read_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_creation_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_tokens: Option<u64>,
    /// Current live context occupancy from the latest model call (not cumulative across turns).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_tokens: Option<u64>,
    /// Maximum model context window in tokens (e.g. 200_000, 1_000_000).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost_usd: Option<f64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PlanItemStatus {
    Pending,
    InProgress,
    Completed,
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PlanItem {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub content: String,
    pub status: PlanItemStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_form: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PlanSummary {
    pub completed: u32,
    pub total: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active: Option<String>,
}

impl PlanSummary {
    pub fn from_items(items: &[PlanItem]) -> Option<Self> {
        if items.is_empty() {
            return None;
        }
        let total = items
            .iter()
            .filter(|i| i.status != PlanItemStatus::Cancelled)
            .count() as u32;
        let completed = items
            .iter()
            .filter(|i| i.status == PlanItemStatus::Completed)
            .count() as u32;
        let active = items
            .iter()
            .find(|i| i.status == PlanItemStatus::InProgress)
            .map(|i| i.active_form.clone().unwrap_or_else(|| i.content.clone()))
            .or_else(|| {
                items
                    .iter()
                    .find(|i| i.status == PlanItemStatus::Pending)
                    .map(|i| i.content.clone())
            });
        Some(Self {
            completed,
            total,
            active,
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CompactionPhase {
    Started,
    Completed,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ToolDeltaStream {
    Stdout,
    Stderr,
    Output,
    Diff,
    Progress,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HarnessCommand {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub argument_hint: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentEnvelope {
    pub msg_id: MessageId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assignment: Option<assignments::AssignmentSignal>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub address: Option<team::Address>,
    pub thread_id: ThreadId,
    #[serde(default)]
    pub correlation_id: Option<MessageId>,
    pub from: ActorRef,
    pub to: TargetRef,
    #[serde(default)]
    pub priority: DeliveryPriority,
    pub body: String,
    #[serde(default)]
    pub workspace_ref: Option<WorkspaceDeltaRef>,
    #[serde(default)]
    pub attachments: Vec<BlobAttachment>,
    #[serde(default)]
    pub hop_count: u32,
    pub expires_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EventRecord {
    pub session_id: SessionId,
    pub thread_id: ThreadId,
    pub generation: u64,
    pub seq: u64,
    pub timestamp_ms: i64,
    pub kind: EventKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw_payload: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum EventKind {
    SessionCreated {
        title: String,
        driver: String,
        workspace: WorkspaceSpec,
        policy: SessionPolicy,
        #[serde(default)]
        forked_from: Option<SessionId>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        model: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        effort: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        permission_mode: Option<String>,
    },
    SessionConfigUpdated {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        model: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        effort: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        permission_mode: Option<String>,
    },
    NativeSessionBound {
        driver: String,
        native_id: String,
    },
    SessionStateChanged {
        state: SessionState,
        #[serde(default)]
        reason: Option<String>,
    },
    PromptAccepted {
        source: ActorRef,
        text: String,
        mode: PromptMode,
        #[serde(default)]
        attachments: Vec<BlobAttachment>,
    },
    MessageDelta {
        turn_id: String,
        channel: DeltaChannel,
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        parent_call_id: Option<String>,
    },
    TurnCompleted {
        turn_id: String,
        #[serde(default)]
        usage: Option<TokenUsage>,
        stop_reason: String,
    },
    ToolCallStarted {
        call_id: String,
        name: String,
        input: serde_json::Value,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        parent_call_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tool_kind: Option<String>,
    },
    ToolCallDelta {
        call_id: String,
        stream: ToolDeltaStream,
        chunk: String,
        #[serde(default)]
        replace: bool,
    },
    ToolCallOutput {
        call_id: String,
        output: serde_json::Value,
        is_error: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        parent_call_id: Option<String>,
    },
    ApprovalRequested {
        approval_id: ApprovalId,
        vendor_request_id: String,
        tool: String,
        summary: String,
        args: serde_json::Value,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        prompt_kind: Option<InteractivePromptKind>,
    },
    ApprovalResolved {
        approval_id: ApprovalId,
        decision: ApprovalDecision,
        resolved_by: EndpointId,
    },
    PlanUpdated {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        explanation: Option<String>,
        items: Vec<PlanItem>,
    },
    CompactionEvent {
        phase: CompactionPhase,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        trigger: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tokens_before: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tokens_after: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        summary: Option<String>,
    },
    ContextUsageUpdated {
        usage: TokenUsage,
    },
    RateLimitNotice {
        status: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        message: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        resets_at_ms: Option<i64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        utilization: Option<f64>,
    },
    SystemNotice {
        category: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        body: String,
    },
    CommandsUpdated {
        commands: Vec<HarnessCommand>,
    },
    EnvelopeSent {
        envelope: AgentEnvelope,
    },
    EnvelopeReceived {
        envelope: AgentEnvelope,
    },
    ThreadBudgetReached {
        thread_id: ThreadId,
        limit: String,
    },
    ArtifactPublished {
        name: String,
        blob_hash: String,
        mime: String,
        bytes: u64,
    },
    PortExposed {
        port: u16,
        #[serde(default)]
        label: Option<String>,
        #[serde(default = "default_http_protocol")]
        protocol: String,
    },
    SessionMigrated {
        from_node: EndpointId,
        to_node: EndpointId,
        new_generation: u64,
    },
    MigrationNote {
        text: String,
    },
    Error {
        message: String,
    },
}

fn default_http_protocol() -> String {
    "http".into()
}

impl EventKind {
    pub fn event_type(&self) -> &'static str {
        match self {
            Self::SessionCreated { .. } => "session_created",
            Self::SessionConfigUpdated { .. } => "session_config_updated",
            Self::NativeSessionBound { .. } => "native_session_bound",
            Self::SessionStateChanged { .. } => "session_state_changed",
            Self::PromptAccepted { .. } => "prompt_accepted",
            Self::MessageDelta { .. } => "message_delta",
            Self::TurnCompleted { .. } => "turn_completed",
            Self::ToolCallStarted { .. } => "tool_call_started",
            Self::ToolCallDelta { .. } => "tool_call_delta",
            Self::ToolCallOutput { .. } => "tool_call_output",
            Self::ApprovalRequested { .. } => "approval_requested",
            Self::ApprovalResolved { .. } => "approval_resolved",
            Self::PlanUpdated { .. } => "plan_updated",
            Self::CompactionEvent { .. } => "compaction_event",
            Self::ContextUsageUpdated { .. } => "context_usage_updated",
            Self::RateLimitNotice { .. } => "rate_limit_notice",
            Self::SystemNotice { .. } => "system_notice",
            Self::CommandsUpdated { .. } => "commands_updated",
            Self::EnvelopeSent { .. } => "envelope_sent",
            Self::EnvelopeReceived { .. } => "envelope_received",
            Self::ThreadBudgetReached { .. } => "thread_budget_reached",
            Self::ArtifactPublished { .. } => "artifact_published",
            Self::PortExposed { .. } => "port_exposed",
            Self::SessionMigrated { .. } => "session_migrated",
            Self::MigrationNote { .. } => "migration_note",
            Self::Error { .. } => "error",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PendingApproval {
    pub approval_id: ApprovalId,
    pub session_id: SessionId,
    pub vendor_request_id: String,
    pub tool: String,
    pub summary: String,
    pub args: serde_json::Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_kind: Option<InteractivePromptKind>,
    pub event_seq: u64,
    pub created_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionSummary {
    pub session_id: SessionId,
    pub thread_id: ThreadId,
    pub title: String,
    pub generation: u64,
    pub driver: String,
    pub native_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<String>,
    pub workspace_path: String,
    pub repo_url: Option<String>,
    pub state: SessionState,
    pub moved_to_endpoint: Option<EndpointId>,
    pub last_seq: u64,
    pub pending_approvals: usize,
    pub updated_at_ms: i64,
    #[serde(default)]
    pub owner_node: EndpointId,
    #[serde(default)]
    pub owner_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_session_id: Option<SessionId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archived_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_started_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_cost_usd: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan_summary: Option<PlanSummary>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DriverHealth {
    #[default]
    Ready,
    NeedsAuth,
    Broken,
    NotInstalled,
}

impl DriverHealth {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Ready => "ready",
            Self::NeedsAuth => "needs_auth",
            Self::Broken => "broken",
            Self::NotInstalled => "not_installed",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelOption {
    pub id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub effort_levels: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_effort: Option<String>,
    #[serde(default)]
    pub is_default: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DriverDescriptor {
    pub name: String,
    pub description: String,
    pub available: bool,
    pub structured_events: bool,
    pub approvals: bool,
    pub mid_turn_steer: bool,
    pub native_teleport: bool,
    #[serde(default)]
    pub health: DriverHealth,
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub binary_path: Option<String>,
    #[serde(default)]
    pub status_detail: Option<String>,
    #[serde(default)]
    pub install_command: Option<String>,
    #[serde(default)]
    pub upgrade_command: Option<String>,
    #[serde(default)]
    pub login_command: Option<String>,
    /// How this host obtained the current model menu. Older hosts omit the source.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub model_source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_checked_at_ms: Option<i64>,
    #[serde(default)]
    pub models: Vec<ModelOption>,
    #[serde(default)]
    pub effort_levels: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub permission_modes: Vec<String>,
    #[serde(default)]
    pub supports_custom_model: bool,
    #[serde(default)]
    pub supports_compaction: bool,
    #[serde(default)]
    pub supports_images: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DriverUpdateInfo {
    pub driver: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

fn default_permission_mode_setting() -> String {
    "auto".into()
}

fn default_true_setting() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UserSettings {
    /// Global default approval/autonomy mode for new sessions (`auto`, `accept_edits`, `ask`, `plan`, `bypass`).
    #[serde(default = "default_permission_mode_setting")]
    pub default_permission_mode: String,
    /// Whether new sessions default to isolated git worktrees.
    #[serde(default = "default_true_setting")]
    pub default_worktree: bool,
}

impl Default for UserSettings {
    fn default() -> Self {
        Self {
            default_permission_mode: default_permission_mode_setting(),
            default_worktree: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NodeInfo {
    pub node_id: EndpointId,
    pub node_name: String,
    pub version: String,
    pub drivers: Vec<DriverDescriptor>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub home_dir: Option<String>,
    #[serde(default)]
    pub settings: UserSettings,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PeerRole {
    #[default]
    Owner,
    Server,
    Delegate,
    /// Browser or mobile controller with full operator access; unidirectional (does not host sessions).
    Client,
    /// Read-only browser or mobile observer; unidirectional (does not host sessions).
    Viewer,
}

impl PeerRole {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Owner => "owner",
            Self::Server => "server",
            Self::Delegate => "delegate",
            Self::Client => "client",
            Self::Viewer => "viewer",
        }
    }

    pub fn from_db(s: &str) -> Self {
        match s {
            "owner" => Self::Owner,
            "server" => Self::Server,
            "delegate" => Self::Delegate,
            "client" => Self::Client,
            "viewer" => Self::Viewer,
            _ => Self::Server,
        }
    }

    /// True if this peer is a daemon node that hosts sessions and should be watched/polled in the mesh.
    pub fn hosts_sessions(self) -> bool {
        matches!(self, Self::Owner | Self::Server | Self::Delegate)
    }

    /// True if this peer is allowed to execute mutating RPCs (spawn, prompt, approve, commit, delete, etc.).
    pub fn can_mutate(self) -> bool {
        !matches!(self, Self::Viewer)
    }

    /// True if this peer is allowed to open interactive PTY shells (`/wisp/pty/1`).
    pub fn can_open_pty(self) -> bool {
        !matches!(self, Self::Viewer)
    }

    /// True if this peer is allowed to open loopback port tunnels (`/wisp/tunnel/1`).
    pub fn can_open_tunnel(self) -> bool {
        !matches!(self, Self::Viewer)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PeerInfo {
    pub endpoint_id: EndpointId,
    pub label: String,
    pub role: PeerRole,
    #[serde(default)]
    pub is_local: bool,
    #[serde(default)]
    pub online: bool,
    #[serde(default)]
    pub addr_json: Option<String>,
    #[serde(default)]
    pub drivers: Vec<DriverDescriptor>,
    #[serde(default)]
    pub last_seen_ms: Option<i64>,
}

/// Shareable out-of-band pairing ticket (`wisp1_...` full or `wisp2_...` compact QR) exchanged over Iroh.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PairingTicket {
    pub endpoint_id: EndpointId,
    pub node_name: String,
    pub addr_json: String,
    pub token: String,
    pub role: PeerRole,
    pub expires_at_ms: i64,
}

#[derive(Debug, Serialize, Deserialize)]
struct CompactPairingTicket {
    /// endpoint_id
    i: String,
    /// node_name
    n: String,
    /// optional relay_url (omits LAN/IPv6 direct addrs to keep QR compact)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    r: Option<String>,
    /// one-time pairing token
    t: String,
    /// role string
    o: String,
    /// expires_at_ms
    e: i64,
}

impl PairingTicket {
    /// Extract the first relay URL from `addr_json` (if present in Iroh's `EndpointAddr` JSON).
    pub fn relay_url(&self) -> Option<String> {
        let val: serde_json::Value = serde_json::from_str(&self.addr_json).ok()?;
        let addrs = val.get("addrs")?.as_array()?;
        for item in addrs {
            if let Some(url) = item.get("Relay").and_then(serde_json::Value::as_str) {
                let trimmed = url.trim();
                if !trimmed.is_empty() {
                    return Some(trimmed.to_string());
                }
            }
        }
        None
    }

    pub fn encode(&self) -> Result<String, serde_json::Error> {
        use base64::Engine;
        let bytes = serde_json::to_vec(self)?;
        Ok(format!(
            "wisp1_{}",
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
        ))
    }

    /// Encode a compact QR-friendly `wisp2_...` ticket omitting ephemeral LAN/IPv6 direct addresses.
    pub fn encode_compact(&self) -> Result<String, serde_json::Error> {
        use base64::Engine;
        let compact = CompactPairingTicket {
            i: self.endpoint_id.clone(),
            n: self.node_name.clone(),
            r: self.relay_url(),
            t: self.token.clone(),
            o: self.role.as_str().to_string(),
            e: self.expires_at_ms,
        };
        let bytes = serde_json::to_vec(&compact)?;
        Ok(format!(
            "wisp2_{}",
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
        ))
    }

    pub fn decode(raw: &str) -> Result<Self, String> {
        use base64::Engine;
        let mut trimmed = raw.trim();
        // Tolerate users pasting a full `wisp join wisp1_...`, URL `#join=wisp2_...`, or quoted command.
        if let Some(idx) = trimmed.find("wisp2_").or_else(|| trimmed.find("wisp1_")) {
            trimmed = trimmed[idx..]
                .split(|c: char| {
                    c.is_whitespace() || matches!(c, '&' | '#' | '\'' | '"' | '`' | ',' | ';' | ')')
                })
                .next()
                .unwrap_or(trimmed);
        }
        if let Some(body) = trimmed.strip_prefix("wisp2_") {
            let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
                .decode(body)
                .map_err(|e| format!("invalid base64 compact ticket: {e}"))?;
            let c: CompactPairingTicket = serde_json::from_slice(&bytes)
                .map_err(|e| format!("invalid compact ticket JSON: {e}"))?;
            let addrs: Vec<serde_json::Value> =
                c.r.filter(|s| !s.trim().is_empty())
                    .map(|url| vec![serde_json::json!({ "Relay": url })])
                    .unwrap_or_default();
            let addr_json = serde_json::json!({
                "id": c.i,
                "addrs": addrs,
            })
            .to_string();
            return Ok(Self {
                endpoint_id: c.i,
                node_name: c.n,
                addr_json,
                token: c.t,
                role: PeerRole::from_db(&c.o),
                expires_at_ms: c.e,
            });
        }
        let body = trimmed
            .strip_prefix("wisp1_")
            .ok_or_else(|| "ticket must start with 'wisp1_' or 'wisp2_'".to_string())?;
        let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(body)
            .map_err(|e| format!("invalid base64 ticket: {e}"))?;
        serde_json::from_slice(&bytes).map_err(|e| format!("invalid ticket JSON: {e}"))
    }
}

/// Content-addressed reference to a driver's Tier-1 native session state blob (streamed over `/wisp/blob/1`).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NativeStateRef {
    pub source_node: EndpointId,
    pub driver: String,
    pub native_id: String,
    pub old_workspace: String,
    pub blob_hash: String,
    pub bytes: u64,
}

/// Complete durable payload streamed over Iroh when moving a session between nodes.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MigrationBundle {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub continuity: Option<team::Continuity>,
    #[serde(default)]
    pub scratch: bool,
    #[serde(default)]
    pub source_key: Option<String>,
    #[serde(default)]
    pub draft: Option<work::Draft>,
    #[serde(default)]
    pub task: Option<work::Task>,
    #[serde(default)]
    pub reviews: Vec<work::Review>,
    pub from_node: EndpointId,
    pub from_node_name: String,
    pub session: SessionSummary,
    pub policy: SessionPolicy,
    pub events: Vec<EventRecord>,
    pub pending_inbox: Vec<AgentEnvelope>,
    #[serde(default)]
    pub target_workspace_hint: Option<String>,
    #[serde(default)]
    pub workspace_delta: Option<WorkspaceDeltaRef>,
    #[serde(default)]
    pub native_state: Option<NativeStateRef>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MigrationAck {
    #[serde(default)]
    pub workspace: String,
    pub session_id: SessionId,
    pub new_generation: u64,
    pub last_seq: u64,
    pub target_node: EndpointId,
    pub target_node_name: String,
    #[serde(default)]
    pub tier1_teleported: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DrainFailure {
    pub session_id: SessionId,
    pub title: String,
    pub error: String,
}

/// Summary returned by `POST /api/drain` / `wisp drain` after handing off all local sessions.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DrainReport {
    pub from_node: EndpointId,
    pub from_node_name: String,
    pub target_node: EndpointId,
    pub target_node_name: String,
    pub moved: Vec<MigrationAck>,
    #[serde(default)]
    pub failed: Vec<DrainFailure>,
}

/// Active P2P TCP/HTTP port tunnel managed by the local daemon over Iroh `/wisp/tunnel/1`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PortTunnelInfo {
    pub tunnel_id: String,
    pub node_id: EndpointId,
    pub node_name: String,
    pub remote_port: u16,
    pub local_port: u16,
    pub local_url: String,
    pub preview_path: String,
    #[serde(default)]
    pub label: Option<String>,
    pub created_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ThreadStatus {
    pub thread_id: ThreadId,
    pub session_id: SessionId,
    pub sessions: Vec<SessionSummary>,
    pub used_turns: u32,
    pub max_thread_turns: u32,
    pub max_hops: u32,
    pub can_spawn: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceFileChange {
    pub path: String,
    /// "modified" | "added" | "deleted" | "renamed" | "untracked"
    pub status: String,
    #[serde(default)]
    pub staged: bool,
    #[serde(default)]
    pub insertions: u32,
    #[serde(default)]
    pub deletions: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceDiffStatus {
    pub workspace_path: String,
    pub is_git: bool,
    #[serde(default)]
    pub branch: Option<String>,
    #[serde(default)]
    pub head_commit: Option<String>,
    #[serde(default)]
    pub ahead: u32,
    #[serde(default)]
    pub behind: u32,
    #[serde(default)]
    pub files: Vec<WorkspaceFileChange>,
    #[serde(default)]
    pub diff: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_ref: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspacePushResult {
    #[serde(default)]
    pub branch: Option<String>,
    pub remote: String,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspacePrResult {
    pub url: String,
    pub title: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceFilesResult {
    pub files: Vec<String>,
    #[serde(default)]
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceCommitResult {
    pub commit_hash: String,
    #[serde(default)]
    pub branch: Option<String>,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspacePullResult {
    pub applied_to: String,
    #[serde(default)]
    pub branch: Option<String>,
    pub files_changed: usize,
    pub patch_bytes: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReachableOrigin {
    pub label: String,
    /// "public" | "tailscale" | "lan" | "loopback"
    pub kind: String,
    pub url: String,
    #[serde(default)]
    pub recommended: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PairedClientInfo {
    pub client_id: String,
    pub label: String,
    #[serde(default)]
    pub user_agent: String,
    #[serde(default)]
    pub ip: String,
    pub paired_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoteAuthStatus {
    pub remote_access_enabled: bool,
    pub require_auth_always: bool,
    pub authenticated: bool,
    pub bind_addr: String,
    #[serde(default)]
    pub public_url: Option<String>,
    #[serde(default)]
    pub lan_listener_active: bool,
    #[serde(default)]
    pub detected_origins: Vec<ReachableOrigin>,
    #[serde(default)]
    pub paired_clients: Vec<PairedClientInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MobilePairLink {
    pub pair_url: String,
    pub bearer_token_preview: String,
    pub expires_at_ms: i64,
    pub qr_svg: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscoveredLanPeer {
    pub endpoint_id: EndpointId,
    pub node_name: String,
    pub addr_json: String,
    pub lan_ip: String,
    pub http_port: u16,
    #[serde(default)]
    pub drivers_ready: Vec<String>,
    #[serde(default)]
    pub already_paired: bool,
    pub last_seen_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PendingLanPairRequest {
    pub request_id: String,
    pub remote_endpoint_id: EndpointId,
    pub remote_name: String,
    pub sas_code: String,
    /// "incoming" | "outgoing"
    pub direction: String,
    pub created_at_ms: i64,
    pub expires_at_ms: i64,
}

/// Deserializer for tri-state optional patches: omitted -> `None`, `null` -> `Some(None)`, `"x"` -> `Some(Some("x"))`.
pub fn deserialize_patch_opt<'de, D>(deserializer: D) -> Result<Option<Option<String>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Some(Option::<String>::deserialize(deserializer)?))
}

/// Normalize an optional string config value (trimming whitespace and turning empty/"default" into `None`).
pub fn normalize_config_value(raw: Option<String>) -> Option<String> {
    raw.and_then(|s| {
        let trimmed = s.trim();
        if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("default") {
            None
        } else {
            Some(trimmed.to_string())
        }
    })
}

/// RPC requests exchanged over Iroh QUIC bi-streams on `WISP_RPC_ALPN`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum RpcRequest {
    Agent {
        action: Box<collaboration::AgentOp>,
    },
    Work {
        action: work::WorkOp,
    },
    Pair {
        token: String,
        node_name: String,
        addr_json: String,
        drivers: Vec<DriverDescriptor>,
    },
    /// LAN auto-discovery pairing step 1: initiator proposes pairing with a random nonce;
    /// both nodes derive the identical 6-digit SAS verification code from `(id_a, id_b, nonce)`.
    LanPairPropose {
        request_id: String,
        nonce: String,
        node_name: String,
        addr_json: String,
        drivers: Vec<DriverDescriptor>,
    },
    /// LAN auto-discovery pairing step 2: target confirms SAS code and completes mutual pairing.
    LanPairApprove {
        request_id: String,
        nonce: String,
        node_name: String,
        addr_json: String,
        drivers: Vec<DriverDescriptor>,
    },
    NodeStatus,
    RefreshDrivers,
    ListSessions,
    SpawnSession {
        #[serde(default)]
        title: Option<String>,
        #[serde(default)]
        thread_id: Option<ThreadId>,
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
        workspace_delta: Option<WorkspaceDeltaRef>,
        #[serde(default)]
        isolate_worktree: bool,
        #[serde(default)]
        branch: Option<String>,
        #[serde(default)]
        parent_session_id: Option<SessionId>,
    },
    ListEvents {
        session_id: SessionId,
        #[serde(default)]
        after_seq: u64,
    },
    SendPrompt {
        session_id: SessionId,
        text: String,
        #[serde(default)]
        mode: PromptMode,
        source: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        attachments: Vec<BlobAttachment>,
    },
    CompactSession {
        session_id: SessionId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        instructions: Option<String>,
    },
    ListApprovals {
        session_id: SessionId,
    },
    ResolveApproval {
        session_id: SessionId,
        approval_id: ApprovalId,
        decision: ApprovalDecision,
        resolved_by: EndpointId,
    },
    Interrupt {
        session_id: SessionId,
    },
    Hibernate {
        session_id: SessionId,
    },
    RenameSession {
        session_id: SessionId,
        title: String,
    },
    UpdateSessionConfig {
        session_id: SessionId,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_patch_opt"
        )]
        model: Option<Option<String>>,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_patch_opt"
        )]
        effort: Option<Option<String>>,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_patch_opt"
        )]
        permission_mode: Option<Option<String>>,
    },
    DeleteSession {
        session_id: SessionId,
    },
    ArchiveSession {
        session_id: SessionId,
        archived: bool,
    },
    ForkSession {
        source_session_id: SessionId,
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
    },
    DeliverEnvelope {
        envelope: AgentEnvelope,
    },
    SendInterAgentMessage {
        from_session_id: SessionId,
        to_session_id: SessionId,
        body: String,
        #[serde(default)]
        attach_workspace: bool,
        #[serde(default)]
        priority: DeliveryPriority,
    },
    PublishArtifact {
        session_id: SessionId,
        path: String,
    },
    UploadBlob {
        name: String,
        mime: String,
        data_base64: String,
    },
    MigrateSession {
        bundle: MigrationBundle,
    },
    /// Ask the owning remote node to migrate `session_id` to `target_node` (e.g., pulling a server session back to laptop).
    RequestMove {
        session_id: SessionId,
        target_node: EndpointId,
        #[serde(default)]
        target_workspace_hint: Option<String>,
    },
    DrainSessions {
        target_node: String,
        #[serde(default)]
        workspace_hint: Option<String>,
    },
    /// Live workspace diff & git review operations routed to the session owner node.
    WorkspaceDiff {
        session_id: SessionId,
        #[serde(default)]
        scope: Option<String>,
    },
    WorkspaceCommit {
        session_id: SessionId,
        message: String,
        #[serde(default)]
        paths: Vec<String>,
    },
    WorkspaceRevert {
        session_id: SessionId,
        #[serde(default)]
        path: Option<String>,
    },
    WorkspacePush {
        session_id: SessionId,
    },
    WorkspacePr {
        session_id: SessionId,
        title: String,
        #[serde(default)]
        body: Option<String>,
        #[serde(default)]
        draft: bool,
    },
    WorkspaceFiles {
        session_id: SessionId,
        #[serde(default)]
        query: Option<String>,
    },
    /// Pack the session's current uncommitted diff into a BLAKE3 delta so a peer can pull changes back.
    ExportWorkspaceDelta {
        session_id: SessionId,
    },
    ListPeers,
    RevokePeer {
        endpoint_id: EndpointId,
    },
    GetSettings,
    UpdateSettings {
        settings: UserSettings,
    },
    CheckDriverUpdates {
        #[serde(default)]
        force: bool,
    },
    /// Upgrades the bi-stream into a live push feed of `WsServerMessage` frames.
    Subscribe,
}

impl RpcRequest {
    /// Exhaustively classifies whether an authenticated RPC requires mutation permissions (`PeerRole::can_mutate`).
    pub fn is_mutating(&self) -> bool {
        match self {
            Self::Work { action } => action.mutates(),
            Self::Agent { action } => action.mutates(),
            Self::Pair { .. }
            | Self::LanPairPropose { .. }
            | Self::LanPairApprove { .. }
            | Self::NodeStatus
            | Self::ListSessions
            | Self::ListEvents { .. }
            | Self::ListApprovals { .. }
            | Self::WorkspaceDiff { .. }
            | Self::WorkspaceFiles { .. }
            | Self::ListPeers
            | Self::GetSettings
            | Self::CheckDriverUpdates { .. }
            | Self::Subscribe => false,

            Self::RefreshDrivers
            | Self::SpawnSession { .. }
            | Self::SendPrompt { .. }
            | Self::CompactSession { .. }
            | Self::ResolveApproval { .. }
            | Self::Interrupt { .. }
            | Self::Hibernate { .. }
            | Self::RenameSession { .. }
            | Self::UpdateSessionConfig { .. }
            | Self::DeleteSession { .. }
            | Self::ArchiveSession { .. }
            | Self::ForkSession { .. }
            | Self::DeliverEnvelope { .. }
            | Self::SendInterAgentMessage { .. }
            | Self::PublishArtifact { .. }
            | Self::UploadBlob { .. }
            | Self::MigrateSession { .. }
            | Self::RequestMove { .. }
            | Self::DrainSessions { .. }
            | Self::WorkspaceCommit { .. }
            | Self::WorkspaceRevert { .. }
            | Self::WorkspacePush { .. }
            | Self::WorkspacePr { .. }
            | Self::ExportWorkspaceDelta { .. }
            | Self::RevokePeer { .. }
            | Self::UpdateSettings { .. } => true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum RpcResponse {
    Work {
        result: serde_json::Value,
    },
    Ok,
    Error {
        message: String,
    },
    Paired {
        node_id: EndpointId,
        node_name: String,
        role: PeerRole,
        addr_json: String,
        drivers: Vec<DriverDescriptor>,
    },
    NodeStatus {
        info: NodeInfo,
        sessions: Vec<SessionSummary>,
    },
    Drivers {
        drivers: Vec<DriverDescriptor>,
    },
    DriverUpdates {
        updates: Vec<DriverUpdateInfo>,
    },
    Peers {
        peers: Vec<PeerInfo>,
    },
    Settings {
        settings: UserSettings,
    },
    Sessions {
        sessions: Vec<SessionSummary>,
    },
    Session {
        session: SessionSummary,
    },
    Events {
        events: Vec<EventRecord>,
    },
    Event {
        event: EventRecord,
    },
    Blob {
        attachment: BlobAttachment,
    },
    Approvals {
        approvals: Vec<PendingApproval>,
    },
    Migrated {
        ack: MigrationAck,
    },
    DrainReport {
        report: DrainReport,
    },
    WorkspaceDiff {
        status: WorkspaceDiffStatus,
    },
    WorkspaceCommit {
        result: WorkspaceCommitResult,
    },
    WorkspacePush {
        result: WorkspacePushResult,
    },
    WorkspacePr {
        result: WorkspacePrResult,
    },
    WorkspaceFiles {
        result: WorkspaceFilesResult,
    },
    WorkspaceDelta {
        delta: WorkspaceDeltaRef,
    },
}

/// Client -> Daemon WebSocket frames.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum WsClientMessage {
    SubscribeAll,
    SubscribeSession {
        session_id: SessionId,
        #[serde(default)]
        after_seq: u64,
    },
    Ping,
}

/// Daemon -> Client WebSocket frames.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum WsServerMessage {
    Event {
        event: EventRecord,
    },
    SessionUpdated {
        session: SessionSummary,
        /// Invalidate the authenticated work view, including decisions made
        /// without a turn. Never send report content through the public hint.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        work_changed: bool,
    },
    SessionDeleted {
        session_id: SessionId,
    },
    PeerUpdated {
        peer: PeerInfo,
    },
    PeerRemoved {
        endpoint_id: EndpointId,
    },
    ReplayComplete {
        session_id: SessionId,
        last_seq: u64,
    },
    ClientPaired {
        client: PairedClientInfo,
    },
    LanPeerDiscovered {
        peer: DiscoveredLanPeer,
    },
    LanPairRequested {
        request: PendingLanPairRequest,
    },
    LanPairResolved {
        request_id: String,
        approved: bool,
        #[serde(default)]
        peer_label: Option<String>,
    },
    DriversUpdated {
        drivers: Vec<DriverDescriptor>,
    },
    SettingsUpdated {
        settings: UserSettings,
    },
    Pong,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pairing_ticket_decode_accepts_full_wisp_join_command() {
        let ticket = PairingTicket {
            endpoint_id: "node_abc".into(),
            node_name: "laptop".into(),
            addr_json: r#"{"id":"node_abc","addrs":[{"Relay":"https://use1-1.relay.n0.iroh.link./"},{"Ip":"192.168.1.5:12345"}]}"#.into(),
            token: "tok_12345".into(),
            role: PeerRole::Client,
            expires_at_ms: 9_999_999_999_999,
        };
        let encoded = ticket.encode().expect("encode");
        assert!(encoded.starts_with("wisp1_"));

        // Raw ticket
        let d1 = PairingTicket::decode(&encoded).expect("raw decode");
        assert_eq!(d1.token, "tok_12345");
        assert_eq!(d1.role, PeerRole::Client);

        // Full pasted `wisp join wisp1_...` command with whitespace/quotes
        let pasted = format!("  wisp join '{encoded}'  \n");
        let d2 = PairingTicket::decode(&pasted).expect("forgiving decode");
        assert_eq!(d2.endpoint_id, "node_abc");
        assert_eq!(d2.token, "tok_12345");

        // Compact wisp2_ ticket (QR-friendly & URL fragment decoding)
        let compact = ticket.encode_compact().expect("encode compact");
        assert!(compact.starts_with("wisp2_"));
        assert!(compact.len() < encoded.len());
        let url_pasted = format!("https://app.wisp.binal.pub/#join={compact}&source=qr");
        let d3 = PairingTicket::decode(&url_pasted).expect("compact url decode");
        assert_eq!(d3.endpoint_id, "node_abc");
        assert_eq!(d3.node_name, "laptop");
        assert_eq!(d3.role, PeerRole::Client);
        assert_eq!(
            d3.relay_url().as_deref(),
            Some("https://use1-1.relay.n0.iroh.link./")
        );
    }

    #[test]
    fn peer_role_capabilities_enforced() {
        assert!(PeerRole::Owner.hosts_sessions());
        assert!(PeerRole::Owner.can_mutate());
        assert!(PeerRole::Server.hosts_sessions());
        assert!(!PeerRole::Client.hosts_sessions());
        assert!(PeerRole::Client.can_mutate());
        assert!(PeerRole::Client.can_open_pty());
        assert!(!PeerRole::Viewer.hosts_sessions());
        assert!(!PeerRole::Viewer.can_mutate());
        assert!(!PeerRole::Viewer.can_open_pty());
        assert!(!PeerRole::Viewer.can_open_tunnel());
    }

    #[test]
    fn update_session_config_tri_state_roundtrip() {
        // 1. Omitted field stays None (unchanged), explicit null becomes Some(None) (clear to default)
        let req = RpcRequest::UpdateSessionConfig {
            session_id: "ses_1".into(),
            model: Some(Some("opus".into())),
            effort: Some(None),
            permission_mode: Some(Some("auto".into())),
        };
        let raw = serde_json::to_string(&req).expect("serialize");
        let decoded: RpcRequest = serde_json::from_str(&raw).expect("deserialize");
        match decoded {
            RpcRequest::UpdateSessionConfig {
                session_id,
                model,
                effort,
                permission_mode,
            } => {
                assert_eq!(session_id, "ses_1");
                assert_eq!(model, Some(Some("opus".into())));
                assert_eq!(effort, Some(None));
                assert_eq!(permission_mode, Some(Some("auto".into())));
            }
            other => panic!("unexpected variant: {other:?}"),
        }

        // 2. Omitted effort & permission_mode stay None
        let req2 = RpcRequest::UpdateSessionConfig {
            session_id: "ses_2".into(),
            model: Some(Some("sonnet".into())),
            effort: None,
            permission_mode: None,
        };
        let raw2 = serde_json::to_string(&req2).expect("serialize");
        assert!(!raw2.contains("\"effort\""));
        assert!(!raw2.contains("\"permission_mode\""));
        let decoded2: RpcRequest = serde_json::from_str(&raw2).expect("deserialize");
        match decoded2 {
            RpcRequest::UpdateSessionConfig {
                model,
                effort,
                permission_mode,
                ..
            } => {
                assert_eq!(model, Some(Some("sonnet".into())));
                assert_eq!(effort, None);
                assert_eq!(permission_mode, None);
            }
            other => panic!("unexpected variant: {other:?}"),
        }
    }
}
