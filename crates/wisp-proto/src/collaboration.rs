//! Daemon-to-daemon operations for agent tools. The authenticated sending
//! endpoint, never an argument supplied by a model, identifies the peer.
use crate::assignments::{Assignment, WorkerSpec};
use crate::team::{RecordOp, Scope};
use crate::work::PeerAccess;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum AgentOp {
    CommandStatus {
        origin: crate::assignments::Participant,
        session_id: String,
        run_id: String,
    },
    Observe {
        origin: crate::assignments::Participant,
        checkout_id: String,
        revision: bool,
    },
    Checks {
        origin: crate::assignments::Participant,
        checkout_id: Option<String>,
        run_id: Option<String>,
        limit: u32,
    },
    Brief {
        origin: crate::assignments::Participant,
    },
    Records {
        origin: crate::assignments::Participant,
        source_seq: u64,
        scope: Scope,
        operation: Box<RecordOp>,
    },
    Prepare {
        assignment: Box<Assignment>,
        spec: Box<WorkerSpec>,
    },
    Inspect {
        id: String,
        requester: String,
    },
    Progress {
        id: String,
        worker: String,
        report: crate::assignments::Report,
    },
    Stop {
        id: String,
        requester: String,
        turn: u64,
    },
    Resolve {
        target: String,
        thread: String,
    },
    Directory {
        query: String,
        driver: Option<String>,
        state: Option<String>,
        thread: Option<String>,
        before: Option<(i64, String)>,
        limit: usize,
    },
    Search {
        query: String,
        thread: Option<String>,
        before: Option<(i64, i64)>,
        limit: usize,
    },
    History {
        session: String,
        thread: Option<String>,
        before: Option<u64>,
        limit: usize,
    },
    Receipt {
        sender: String,
        recipient: String,
        msg_id: String,
    },
    Withdraw {
        sender: String,
        recipient: String,
        msg_id: String,
    },
}

impl AgentOp {
    pub fn mutates(&self) -> bool {
        if let Self::Records { operation, .. } = self {
            return operation.mutates();
        }
        if matches!(
            self,
            Self::CommandStatus { .. }
                | Self::Observe { .. }
                | Self::Brief { .. }
                | Self::Checks { .. }
        ) {
            return false;
        }
        !matches!(
            self,
            Self::Resolve { .. }
                | Self::Directory { .. }
                | Self::Search { .. }
                | Self::History { .. }
                | Self::Receipt { .. }
                | Self::Inspect { .. }
        )
    }

    pub fn allowed(&self, access: &PeerAccess) -> bool {
        match self {
            Self::Records { .. }
            | Self::Observe { .. }
            | Self::Brief { .. }
            | Self::Checks { .. } => access.workspace && access.prompt,
            Self::Prepare { assignment, spec } => {
                access.prompt
                    && access.workspace
                    && ((matches!(spec.as_ref(), WorkerSpec::Existing { .. })
                        && assignment.slots == 0)
                        || access.spawn)
            }
            Self::CommandStatus { .. } => access.prompt && access.workspace && access.commands,
            Self::Stop { .. } => access.prompt && access.manage,
            Self::Inspect { .. } => access.prompt && access.workspace,
            Self::Progress { .. } => access.prompt && access.workspace,
            Self::Receipt { .. } | Self::Withdraw { .. } => access.prompt,
            Self::Resolve { .. }
            | Self::Directory { .. }
            | Self::Search { .. }
            | Self::History { .. } => access.workspace && access.prompt,
        }
    }
}
