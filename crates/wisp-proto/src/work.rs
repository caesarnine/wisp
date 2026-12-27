//! Additive work APIs. A task uses the existing durable thread ID, never a driver session ID.
use crate::{BlobAttachment, PromptMode, RpcRequest, WorkspaceDeltaRef};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Task {
    pub title: String,
    pub project: String,
    /// Legacy assignments have a name only. Renaming a collection does not
    /// require migrating sessions or editing their workspace grants.
    pub project_id: Option<String>,
    /// The catalog owner stays fixed when work runs on another machine.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_node: Option<String>,
    pub objective: String,
    pub summary: String,
    pub decisions: String,
    pub next: String,
    pub pinned: bool,
    pub archived: bool,
    pub revision: u64,
    pub anchor: String,
    pub updated_at_ms: i64,
}

/// A user-created collection. Suggestions are descriptive, never permissions.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Project {
    pub id: String,
    pub name: String,
    pub instructions: String,
    pub driver: String,
    pub host: String,
    pub folders: Vec<String>,
    pub commands: std::collections::BTreeMap<String, String>,
    pub order: i32,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Projects {
    pub revision: u64,
    pub items: Vec<Project>,
}

/// A checkout lives on the machine which issued its ID. Identity is scoped
/// to the thread and canonical location, never a repository name or remote.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Checkout {
    pub id: String,
    pub thread_id: String,
    pub path: String,
    pub source: String,
    pub isolated: bool,
    pub detached: bool,
    /// Verified transfer revision of a worktree created for an agent message.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub received_patch: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Observation {
    pub text: String,
    pub session_id: String,
    pub driver: String,
    pub at_ms: i64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct MachineProfile {
    /// Human labels only. Routing and permissions always use the endpoint ID.
    pub display_name: String,
    pub group: String,
    pub description: String,
    pub capabilities: Vec<String>,
    pub notes: Vec<Observation>,
    pub revision: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Review {
    pub session_id: String,
    pub revision: String,
    pub result: String,
    pub notes: String,
    pub at_ms: i64,
    pub actor: String,
}

/// A shell belongs to its host, independent of the clients viewing it. Only
/// the opt-in command path accepts argv. Attaching never executes a command.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum TerminalCommand {
    List {
        session_id: Option<String>,
        agent_id: Option<String>,
    },
    Open {
        session_id: String,
        name: Option<String>,
        request_id: Option<String>,
    },
    Start {
        session_id: String,
        agent_id: String,
        name: String,
        argv: Vec<String>,
    },
    Read {
        session_id: String,
        agent_id: String,
        terminal_id: String,
    },
    Stop {
        session_id: String,
        agent_id: Option<String>,
        terminal_id: String,
    },
}

impl TerminalCommand {
    pub fn requires_commands(&self) -> bool {
        matches!(
            self,
            Self::Start { .. }
                | Self::Read { .. }
                | Self::Stop {
                    agent_id: Some(_),
                    ..
                }
                | Self::List {
                    agent_id: Some(_),
                    ..
                }
        )
    }
}

/// Unsent notes are versioned independently for each agent or checkout.
/// They are never executed by restoring a view or synchronizing two clients.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Draft {
    pub version: u64,
    /// The addressee follows an unsent prompt. Attachment confirmations never do.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub address: Option<DraftAddress>,
    pub text: String,
    pub title: String,
    pub attachments: Vec<BlobAttachment>,
    pub comments: Vec<LineComment>,
    pub viewed: std::collections::BTreeMap<String, String>,
}

/// A random nonce makes the destination receipt recoverable from any client
/// with access to this draft, even when those clients have different actor IDs.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkerChoice {
    pub nonce: String,
    pub driver: String,
    pub model: String,
    pub effort: String,
    pub mode: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum DraftAddress {
    Session {
        node: String,
        session: String,
        generation: u64,
        from_agent: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        address: Option<crate::team::Address>,
        patch: bool,
    },
    Spawn {
        node: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        worker: Option<WorkerChoice>,
    },
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct LineComment {
    pub id: String,
    pub file: String,
    pub side: String,
    pub line: u32,
    pub start: Option<u32>,
    pub snippet: String,
    pub note: String,
    pub version: String,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DraftScope {
    Agent,
    Working,
    Staged,
    Branch,
    Commit,
    PullRequest,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum PromptAction {
    List,
    Submit {
        id: String,
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        address: Option<crate::team::Address>,
        mode: PromptMode,
        draft_version: Option<u64>,
        #[serde(default)]
        attachments: Vec<BlobAttachment>,
    },
    Steer {
        id: String,
    },
    Cancel {
        id: String,
    },
    Resume {
        id: String,
    },
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GitScope {
    #[default]
    Working,
    Staged,
    Branch,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum GitOp {
    Summary {
        #[serde(default)]
        scope: GitScope,
        base: Option<String>,
    },
    Patch {
        #[serde(default)]
        scope: GitScope,
        base: Option<String>,
        path: String,
        version: String,
        #[serde(default)]
        offset: usize,
    },
    /// Local, committed changes only. A base selects a PR comparison.
    Outgoing {
        remote: String,
        base: Option<String>,
        stamp: String,
    },
    Apply {
        request_id: String,
        stamp: String,
        change: GitChange,
    },
    Outcome {
        request_id: String,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum GitChange {
    Stage {
        path: String,
        #[serde(default)]
        whole_file: bool,
    },
    Unstage {
        path: String,
    },
    Discard {
        path: String,
    },
    Resolve {
        path: String,
    },
    Commit {
        message: String,
        paths: Vec<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        merge_heads: Vec<String>,
    },
    Push {
        remote: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        confirmation: Option<String>,
    },
    Pull {
        remote: String,
    },
    Branch {
        name: String,
        create: bool,
    },
    CreatePr {
        title: String,
        body: String,
        base: String,
        draft: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        confirmation: Option<String>,
    },
    RefreshPr,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum CheckOp {
    /// Capture the root of one loopback HTTP service in an ephemeral
    /// headless browser. No path, user profile or shell arguments.
    Preview {
        request_id: String,
        port: u16,
        desktop: bool,
    },
    Start {
        request_id: String,
        name: String,
        command: String,
        #[serde(default)]
        inputs: Vec<String>,
        /// Ordered fingerprints shown when reviewing a group of stale checks.
        /// The primary checkout comes first, followed by the declared inputs.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        expected_revisions: Vec<String>,
        artifact: Option<String>,
    },
    Save {
        name: String,
        command: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        inputs: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        artifact: Option<String>,
    },
    Log {
        run_id: String,
    },
    Stop {
        run_id: String,
    },
}

/// An existing file in a host-issued checkout. No operation accepts a
/// directory from the client or allows overwriting without a content stamp.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum FileOp {
    List {
        query: Option<String>,
    },
    Read {
        path: String,
    },
    Save {
        path: String,
        expected: String,
        text: String,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum HandoffOp {
    List {
        checkout_id: String,
    },
    Prepare {
        checkout_id: String,
        stamp: String,
        paths: Vec<String>,
    },
    Inspect {
        workspace: String,
        driver: String,
        delta: WorkspaceDeltaRef,
    },
    Receive {
        request_id: String,
        plan: Box<HandoffPlan>,
    },
    Status {
        request_id: String,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HandoffPlan {
    pub thread_id: String,
    pub parent_session_id: String,
    pub source_key: String,
    pub workspace: String,
    pub driver: String,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub permission_mode: Option<String>,
    pub title: String,
    pub prompt: String,
    pub delta: Option<WorkspaceDeltaRef>,
}

/// A local branch or remote-tracking branch, pinned to the revision shown
/// when the user chose it. Neither browsing nor launching fetches a remote.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct WorktreeBase {
    pub reference: String,
    pub revision: String,
}

/// A new task or agent only receives folders on its own host.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct LaunchFolder {
    pub path: String,
    #[serde(default)]
    pub isolated: bool,
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base: Option<WorktreeBase>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct LaunchPlan {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub environment: Option<crate::environments::EnvironmentRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub manager: Option<crate::team::ManagerStart>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lead: Option<crate::team::LeadSelection>,
    pub title: String,
    pub driver: String,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub permission_mode: Option<String>,
    pub thread_id: Option<String>,
    pub parent_session_id: Option<String>,
    #[serde(default)]
    pub project: String,
    pub project_id: Option<String>,
    /// The catalog owner stays fixed when work runs on another machine.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_node: Option<String>,
    #[serde(default)]
    pub folders: Vec<LaunchFolder>,
    #[serde(default)]
    pub share_writes: bool,
    pub prompt: String,
    #[serde(default)]
    pub attachments: Vec<BlobAttachment>,
}

impl LaunchPlan {
    pub fn allowed(&self, access: &PeerAccess) -> bool {
        access.spawn
            && access.prompt
            && ((self.lead.is_none() && self.manager.is_none())
                || access.workspace && access.manage)
            && (self.environment.is_none() || access.workspace && access.manage)
            && (self.folders.is_empty() || access.workspace)
            && (!self.share_writes || access.manage)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Contact {
    pub generation: u64,
    pub draft_version: Option<u64>,
    pub target_session: String,
    pub target_node: String,
    pub target_generation: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub address: Option<crate::team::Address>,
    pub body: String,
    #[serde(default)]
    pub attach_workspace: bool,
    pub revision: Option<String>,
    #[serde(default)]
    pub interrupt: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum DiscussionOp {
    List {
        since: Option<u64>,
    },
    Start {
        request_id: String,
        agent: String,
        node: String,
        scope: GitScope,
        base: Option<String>,
        notes: Vec<LineComment>,
    },
    Update {
        request_id: String,
        thread_id: String,
        expected: u64,
        body: String,
        resolved: Option<bool>,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum WorkOp {
    Environments {
        command: crate::environments::EnvironmentOp,
    },
    Execution {
        session_id: String,
        generation: u64,
        expected: u64,
        action: crate::environments::ExecutionAction,
    },
    Team {
        session_id: String,
        generation: u64,
        command: Box<crate::team::TeamOp>,
    },
    Discussion {
        checkout_id: String,
        command: DiscussionOp,
    },
    /// Peer-to-peer delivery from the Wisp host of an explicitly invited reviewer.
    ReviewAgent {
        checkout_id: String,
        session_id: String,
        command: DiscussionOp,
    },
    /// Search only the local, operator-visible message history on this host.
    SearchMessages {
        query: String,
        before: Option<(i64, i64)>,
    },
    /// Inspect an exchange on one host. Access to the other end is checked separately.
    Exchange {
        session_id: String,
        msg_id: String,
    },
    /// Read-only preview of the complete workspace attachment, before consent.
    AttachmentPreview {
        session_id: String,
    },
    InboxPolicy {
        session_id: String,
        generation: u64,
        expected: bool,
        replies_only: bool,
    },
    /// Omitting the message checks a previous operation, without sending.
    Contact {
        session_id: String,
        request_id: String,
        message: Option<Contact>,
    },
    /// Omitting the plan reads a receipt. It never starts an agent.
    Launch {
        request_id: String,
        plan: Option<Box<LaunchPlan>>,
    },
    /// Version 14. A separate operation makes older hosts reject the entire
    /// request instead of silently ignoring setup or handoff requirements.
    LaunchConfigured {
        request_id: String,
        plan: Option<Box<LaunchPlan>>,
    },
    /// A linked scratch worker. Requests share a draft-scoped receipt.
    LaunchWorker {
        request_id: String,
        plan: Option<Box<LaunchPlan>>,
    },
    ProjectNotes {
        project_id: String,
        operation: Box<crate::team::RecordOp>,
    },
    Assignments {
        after: Option<String>,
    },
    /// An acknowledgement is pinned to one failure occurrence. It never
    /// retries an operation or changes the underlying machine result.
    Acknowledge {
        session_id: String,
        checkout_id: Option<String>,
        key: String,
        expected: u64,
        acknowledged: bool,
    },
    Decision {
        assignment_id: String,
        version: u64,
        expected: u64,
        #[serde(flatten)]
        action: DecisionAction,
    },
    Handoff {
        command: HandoffOp,
    },
    AgentWorkspaces {
        session_id: String,
        generation: u64,
        expected: u64,
        checkout_ids: Vec<String>,
        #[serde(default)]
        share_writes: bool,
    },
    MoveStatus {
        session_id: String,
        target: String,
        generation: u64,
    },
    MoveConfirmed {
        session_id: String,
        target: String,
        workspace: Option<String>,
        confirmation: String,
    },
    Overview,
    Draft {
        id: String,
        scope: DraftScope,
        value: Option<Draft>,
    },
    Prompt {
        session_id: String,
        command: PromptAction,
    },
    Git {
        checkout_id: String,
        command: GitOp,
    },
    Check {
        checkout_id: String,
        command: CheckOp,
    },
    File {
        checkout_id: String,
        command: FileOp,
    },
    Terminal {
        command: TerminalCommand,
    },
    SaveProjects {
        projects: Projects,
    },
    Folders {
        path: Option<String>,
        #[serde(default)]
        hidden: bool,
    },
    Attach {
        thread_id: String,
        path: String,
        isolated: bool,
        branch: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        base: Option<WorktreeBase>,
    },
    Detach {
        checkout_id: String,
    },
    Describe,
    RunStatus {
        session_id: String,
        run_id: String,
    },
    Artifacts {
        thread_id: String,
    },
    SaveTask {
        session_id: String,
        task: Task,
    },
    SaveProfile {
        profile: MachineProfile,
    },
    Revision {
        session_id: String,
    },
    Review {
        session_id: String,
        revision: String,
        result: String,
        notes: String,
    },
    Run {
        session_id: String,
        argv: Vec<String>,
    },
    Cancel {
        run_id: String,
    },
    Preflight {
        session_id: String,
        target: String,
        workspace: Option<String>,
    },
    CheckTarget {
        driver: String,
        workspace: String,
        delta: WorkspaceDeltaRef,
    },
    Receipt {
        session_id: String,
        generation: u64,
    },
}

impl WorkOp {
    pub fn mutates(&self) -> bool {
        if let Self::Environments { command } = self {
            return command.mutates();
        }
        if let Self::ProjectNotes { operation, .. } = self {
            return operation.mutates();
        }
        if let Self::Team { command, .. } = self {
            return command.mutates();
        }
        !matches!(
            self,
            Self::Describe
                | Self::SearchMessages { .. }
                | Self::Discussion {
                    command: DiscussionOp::List { .. },
                    ..
                }
                | Self::Exchange { .. }
                | Self::AttachmentPreview { .. }
                | Self::Check {
                    command: CheckOp::Log { .. },
                    ..
                }
                | Self::Git {
                    command: GitOp::Summary { .. } | GitOp::Patch { .. } | GitOp::Outcome { .. },
                    ..
                }
                | Self::File {
                    command: FileOp::List { .. } | FileOp::Read { .. },
                    ..
                }
                | Self::RunStatus { .. }
                | Self::Assignments { .. }
                | Self::Overview
                | Self::Artifacts { .. }
                | Self::Receipt { .. }
        )
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum DecisionAction {
    Resolve,
    Reopen,
    Reply { text: String },
}

/// Local policy can only narrow a paired role. Commands require explicit opt-in.
#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct PeerAccess {
    pub spawn: bool,
    pub prompt: bool,
    pub approve: bool,
    pub manage: bool,
    pub workspace: bool,
    pub migrate: bool,
    pub terminal: bool,
    pub tunnel: bool,
    pub commands: bool,
}

impl Default for PeerAccess {
    fn default() -> Self {
        Self {
            spawn: true,
            prompt: true,
            approve: true,
            manage: true,
            workspace: true,
            migrate: true,
            terminal: true,
            tunnel: true,
            commands: false,
        }
    }
}

impl PeerAccess {
    pub fn permits(&self, req: &RpcRequest) -> bool {
        use RpcRequest::*;
        match req {
            Agent { action } => action.allowed(self),
            Work { action } => match action {
                WorkOp::Environments { command } => command.allowed(self),
                WorkOp::Execution { action, .. } => action.allowed(self),
                WorkOp::Team { command, .. } => command.allowed(self),
                WorkOp::Assignments { .. } => self.workspace,
                WorkOp::ProjectNotes { operation, .. } => {
                    self.workspace && (!operation.mutates() || self.prompt)
                }
                WorkOp::Acknowledge { .. } => self.workspace && self.manage,
                WorkOp::Decision { action, .. } => {
                    self.workspace
                        && self.manage
                        && (!matches!(action, DecisionAction::Reply { .. }) || self.prompt)
                }
                WorkOp::Discussion {
                    command: DiscussionOp::List { .. },
                    ..
                } => self.workspace,
                WorkOp::Discussion { .. } | WorkOp::ReviewAgent { .. } => {
                    self.workspace && self.prompt
                }
                WorkOp::Exchange { .. } => true,
                WorkOp::AttachmentPreview { .. } => self.workspace && self.prompt,
                WorkOp::InboxPolicy { .. } => self.manage,
                WorkOp::Contact { message, .. } => {
                    self.prompt
                        && (self.workspace || !message.as_ref().is_some_and(|m| m.attach_workspace))
                }
                WorkOp::Launch { plan, .. }
                | WorkOp::LaunchWorker { plan, .. }
                | WorkOp::LaunchConfigured { plan, .. } => {
                    self.spawn && self.prompt && plan.as_ref().is_none_or(|plan| plan.allowed(self))
                }
                WorkOp::AgentWorkspaces { .. } => {
                    self.manage && self.workspace && self.spawn && self.prompt
                }
                WorkOp::Handoff { command } => {
                    self.workspace
                        && self.spawn
                        && (!matches!(command, HandoffOp::Receive { plan, .. } if !plan.prompt.trim().is_empty())
                            || self.prompt)
                }
                WorkOp::Check {
                    command: CheckOp::Preview { .. },
                    ..
                } => self.commands && self.workspace && self.tunnel,
                WorkOp::Check { .. } => self.commands && self.workspace,
                WorkOp::Draft {
                    scope: DraftScope::Agent,
                    ..
                }
                | WorkOp::Prompt { .. } => self.prompt,
                WorkOp::Draft { .. } | WorkOp::Git { .. } | WorkOp::File { .. } => self.workspace,
                WorkOp::Terminal { command } => {
                    self.terminal && (!command.requires_commands() || self.commands)
                }
                WorkOp::Describe
                | WorkOp::SearchMessages { .. }
                | WorkOp::Overview
                | WorkOp::Artifacts { .. }
                | WorkOp::Receipt { .. } => true,
                WorkOp::RunStatus { .. } | WorkOp::Run { .. } | WorkOp::Cancel { .. } => {
                    self.commands
                }
                WorkOp::Preflight { .. }
                | WorkOp::CheckTarget { .. }
                | WorkOp::MoveConfirmed { .. }
                | WorkOp::MoveStatus { .. } => self.migrate && self.workspace && self.spawn,
                WorkOp::SaveProfile { .. } => self.manage,
                WorkOp::SaveTask { .. } | WorkOp::SaveProjects { .. } => self.prompt,
                WorkOp::Folders { .. } | WorkOp::Attach { .. } | WorkOp::Detach { .. } => {
                    self.workspace && self.spawn
                }
                WorkOp::Revision { .. } | WorkOp::Review { .. } => self.workspace,
            },
            SpawnSession {
                workspace_delta,
                initial_prompt,
                policy,
                ..
            } => {
                self.spawn
                    && ((initial_prompt.is_none() && policy.opening_message.is_none())
                        || self.prompt)
                    && (workspace_delta.is_none() || self.workspace)
            }
            ForkSession { .. } => self.spawn,
            ResolveApproval { .. } => self.approve,
            SendPrompt { .. } | CompactSession { .. } | Interrupt { .. } | Hibernate { .. } => {
                self.prompt
            }
            DeliverEnvelope { envelope } => {
                self.prompt
                    && (self.workspace
                        || (envelope.workspace_ref.is_none()
                            && envelope.assignment.is_none()
                            && !envelope.msg_id.starts_with("asn_")))
            }
            SendInterAgentMessage { .. } => self.prompt && self.workspace,
            RenameSession { .. }
            | UpdateSessionConfig { .. }
            | DeleteSession { .. }
            | ArchiveSession { .. }
            | RevokePeer { .. }
            | UpdateSettings { .. }
            | RefreshDrivers => self.manage,
            MigrateSession { bundle } => {
                self.migrate
                    && self.workspace
                    && self.spawn
                    && (self.manage
                        || bundle
                            .continuity
                            .as_ref()
                            .is_none_or(|c| c.identity.is_none()))
            }
            RequestMove { .. } | DrainSessions { .. } => {
                self.migrate && self.workspace && self.spawn
            }
            WorkspaceDiff { .. }
            | WorkspaceFiles { .. }
            | WorkspaceCommit { .. }
            | WorkspaceRevert { .. }
            | WorkspacePush { .. }
            | WorkspacePr { .. }
            | PublishArtifact { .. }
            | UploadBlob { .. }
            | ExportWorkspaceDelta { .. } => self.workspace,
            _ => !req.is_mutating(),
        }
    }
}
