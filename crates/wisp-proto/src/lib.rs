use serde::{Deserialize, Serialize};
use std::time::{SystemTime, UNIX_EPOCH};

/// ALPN protocol identifier for Iroh RPC control & event streaming.
pub const WISP_RPC_ALPN: &[u8] = b"/wisp/rpc/1";
/// ALPN protocol identifier for authenticated BLAKE3 content-addressed blob streaming.
pub const WISP_BLOB_ALPN: &[u8] = b"/wisp/blob/1";
/// ALPN protocol identifier for authenticated loopback TCP/HTTP port tunneling.
pub const WISP_TUNNEL_ALPN: &[u8] = b"/wisp/tunnel/1";
/// ALPN protocol identifier for authenticated interactive remote PTY shell streaming.
pub const WISP_PTY_ALPN: &[u8] = b"/wisp/pty/1";

pub type SessionId = String;
pub type ThreadId = String;
pub type MessageId = String;
pub type ApprovalId = String;
pub type EndpointId = String;

pub fn new_session_id() -> SessionId {
    format!("ses_{}", ulid::Ulid::new().to_string().to_lowercase())
}

pub fn new_thread_id() -> ThreadId {
    format!("thr_{}", ulid::Ulid::new().to_string().to_lowercase())
}

pub fn new_approval_id() -> ApprovalId {
    format!("apr_{}", ulid::Ulid::new().to_string().to_lowercase())
}

pub fn new_message_id() -> MessageId {
    format!("msg_{}", uuid::Uuid::now_v7())
}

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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ApprovalDecision {
    AllowOnce,
    AllowSession,
    Deny { reason: Option<String> },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceSpec {
    pub path: String,
    #[serde(default)]
    pub repo_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceDeltaRef {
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

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionPolicy {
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

impl Default for SessionPolicy {
    fn default() -> Self {
        Self {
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

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TokenUsage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    #[serde(default)]
    pub cost_usd: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentEnvelope {
    pub msg_id: MessageId,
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
    },
    ToolCallOutput {
        call_id: String,
        output: serde_json::Value,
        is_error: bool,
    },
    ApprovalRequested {
        approval_id: ApprovalId,
        vendor_request_id: String,
        tool: String,
        summary: String,
        args: serde_json::Value,
    },
    ApprovalResolved {
        approval_id: ApprovalId,
        decision: ApprovalDecision,
        resolved_by: EndpointId,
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
            Self::ToolCallOutput { .. } => "tool_call_output",
            Self::ApprovalRequested { .. } => "approval_requested",
            Self::ApprovalResolved { .. } => "approval_resolved",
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
    #[serde(default)]
    pub models: Vec<ModelOption>,
    #[serde(default)]
    pub effort_levels: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub permission_modes: Vec<String>,
    #[serde(default)]
    pub supports_custom_model: bool,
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
    Viewer,
}

impl PeerRole {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Owner => "owner",
            Self::Server => "server",
            Self::Delegate => "delegate",
            Self::Viewer => "viewer",
        }
    }

    pub fn from_db(s: &str) -> Self {
        match s {
            "owner" => Self::Owner,
            "server" => Self::Server,
            "delegate" => Self::Delegate,
            "viewer" => Self::Viewer,
            _ => Self::Server,
        }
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

/// Shareable out-of-band pairing ticket (`wisp1_...`) exchanged to authorize two nodes over Iroh.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PairingTicket {
    pub endpoint_id: EndpointId,
    pub node_name: String,
    pub addr_json: String,
    pub token: String,
    pub role: PeerRole,
    pub expires_at_ms: i64,
}

impl PairingTicket {
    pub fn encode(&self) -> Result<String, serde_json::Error> {
        use base64::Engine;
        let bytes = serde_json::to_vec(self)?;
        Ok(format!(
            "wisp1_{}",
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
        ))
    }

    pub fn decode(raw: &str) -> Result<Self, String> {
        use base64::Engine;
        let mut trimmed = raw.trim();
        // Tolerate users pasting a full `wisp join wisp1_...` or quoted command
        if let Some(idx) = trimmed.find("wisp1_") {
            trimmed = trimmed[idx..].split_whitespace().next().unwrap_or(trimmed);
            trimmed = trimmed.trim_matches(|c: char| matches!(c, '\'' | '"' | '`' | ',' | ';' | ')'));
        }
        let body = trimmed
            .strip_prefix("wisp1_")
            .ok_or_else(|| "ticket must start with 'wisp1_'".to_string())?;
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
    /// Upgrades the bi-stream into a live push feed of `WsServerMessage` frames.
    Subscribe,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum RpcResponse {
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
    Approvals {
        approvals: Vec<PendingApproval>,
    },
    Migrated {
        ack: MigrationAck,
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
    Event { event: EventRecord },
    SessionUpdated { session: SessionSummary },
    SessionDeleted { session_id: SessionId },
    PeerUpdated { peer: PeerInfo },
    ReplayComplete { session_id: SessionId, last_seq: u64 },
    ClientPaired { client: PairedClientInfo },
    LanPeerDiscovered { peer: DiscoveredLanPeer },
    LanPairRequested { request: PendingLanPairRequest },
    LanPairResolved {
        request_id: String,
        approved: bool,
        #[serde(default)]
        peer_label: Option<String>,
    },
    DriversUpdated { drivers: Vec<DriverDescriptor> },
    SettingsUpdated { settings: UserSettings },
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
            addr_json: r#"{"id":"node_abc"}"#.into(),
            token: "tok_12345".into(),
            role: PeerRole::default(),
            expires_at_ms: 9_999_999_999_999,
        };
        let encoded = ticket.encode().expect("encode");
        assert!(encoded.starts_with("wisp1_"));

        // Raw ticket
        let d1 = PairingTicket::decode(&encoded).expect("raw decode");
        assert_eq!(d1.token, "tok_12345");

        // Full pasted `wisp join wisp1_...` command with whitespace/quotes
        let pasted = format!("  wisp join '{encoded}'  \n");
        let d2 = PairingTicket::decode(&pasted).expect("forgiving decode");
        assert_eq!(d2.endpoint_id, "node_abc");
        assert_eq!(d2.token, "tok_12345");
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
