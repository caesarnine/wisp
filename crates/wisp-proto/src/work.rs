//! Additive work APIs. A task uses the existing durable thread ID, never a driver session ID.
use crate::{RpcRequest, WorkspaceDeltaRef};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Task {
    pub title: String,
    pub project: String,
    pub objective: String,
    pub summary: String,
    pub decisions: String,
    pub next: String,
    pub pinned: bool,
    pub revision: u64,
    pub anchor: String,
    pub updated_at_ms: i64,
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

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum WorkOp {
    Control {
        request: crate::control::Control,
    },
    AgentControl {
        session_id: String,
        request: crate::control::Control,
    },
    Overview,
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
        !matches!(
            self,
            Self::Control {
                request: crate::control::Control::List
            } | Self::Describe
                | Self::RunStatus { .. }
                | Self::Overview
                | Self::Artifacts { .. }
                | Self::Receipt { .. }
        )
    }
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
            Work { action } => match action {
                WorkOp::Control {
                    request: crate::control::Control::List,
                } => true,
                WorkOp::Control { .. } | WorkOp::AgentControl { .. } => self.manage && self.prompt,
                WorkOp::Describe
                | WorkOp::Overview
                | WorkOp::Artifacts { .. }
                | WorkOp::Receipt { .. } => true,
                WorkOp::RunStatus { .. } | WorkOp::Run { .. } | WorkOp::Cancel { .. } => {
                    self.commands
                }
                WorkOp::Preflight { .. } | WorkOp::CheckTarget { .. } => {
                    self.migrate && self.workspace && self.spawn
                }
                WorkOp::SaveProfile { .. } => self.manage,
                WorkOp::SaveTask { .. } => self.prompt,
                WorkOp::Revision { .. } | WorkOp::Review { .. } => self.workspace,
            },
            SpawnSession {
                workspace_delta, ..
            } => self.spawn && (workspace_delta.is_none() || self.workspace),
            ForkSession { .. } => self.spawn,
            ResolveApproval { .. } => self.approve,
            SendPrompt { .. } | CompactSession { .. } | Interrupt { .. } | Hibernate { .. } => {
                self.prompt
            }
            DeliverEnvelope { envelope } => {
                self.prompt && (envelope.workspace_ref.is_none() || self.workspace)
            }
            SendInterAgentMessage { .. } => self.prompt && self.workspace,
            RenameSession { .. }
            | UpdateSessionConfig { .. }
            | DeleteSession { .. }
            | ArchiveSession { .. }
            | RevokePeer { .. }
            | UpdateSettings { .. }
            | RefreshDrivers => self.manage,
            MigrateSession { .. } | RequestMove { .. } | DrainSessions { .. } => {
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
