//! A delegation is a bounded relationship between sessions, not a new
//! container for sessions. Roles are descriptive and carry no authority.
use serde::{Deserialize, Serialize};

pub const MAX_ACTIVE: u8 = 4;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    Preparing,
    Queued,
    Running,
    NeedsApproval,
    Waiting,
    Stopping,
    Returned,
    Completed,
    Blocked,
    Failed,
    Stopped,
    Unknown,
}

impl Phase {
    pub fn active(self) -> bool {
        matches!(
            self,
            Self::Preparing
                | Self::Queued
                | Self::Running
                | Self::NeedsApproval
                | Self::Waiting
                | Self::Stopping
        )
    }
}

/// Snapshots from a recorded command, never an assertion parsed from a model's text.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Evidence {
    pub run_id: String,
    pub session_id: String,
    pub node: String,
    pub exit_code: Option<i64>,
    pub checkout_id: Option<String>,
    pub revision: Option<String>,
    pub inputs: Vec<CheckInput>,
    pub finished_at_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CheckInput {
    pub checkout_id: String,
    pub revision: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Report {
    pub version: u64,
    /// One assignment can resume after a worker replies. Progress and
    /// approvals update the report version without changing the turn.
    #[serde(default)]
    pub turn: u64,
    pub phase: Phase,
    /// The immediate child whose blocker the requester is passing upstream.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forwarded_from: Option<String>,
    /// Short suggestions for the operator, never approvals or executable actions.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub choices: Vec<String>,
    pub summary: String,
    pub evidence: Vec<Evidence>,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Participant {
    pub node: String,
    pub session_id: String,
    pub thread_id: String,
    pub generation: u64,
    pub title: String,
}

impl From<&crate::SessionSummary> for Participant {
    fn from(s: &crate::SessionSummary) -> Self {
        Self {
            node: s.owner_node.clone(),
            session_id: s.session_id.clone(),
            thread_id: s.thread_id.clone(),
            generation: s.generation,
            title: s.title.clone(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Assignment {
    /// The remaining inherited policy is checked by every delegation hop.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limits: Option<crate::team::DelegationLimits>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub environment: Option<crate::environments::EnvironmentRef>,
    pub id: String,
    pub fingerprint: String,
    pub requester: Participant,
    pub destination: String,
    pub task_home: String,
    pub worker: Option<Participant>,
    pub parent_id: Option<String>,
    /// The chain of requesting sessions above this requester, oldest
    /// first. It travels with the job even between partially paired hosts.
    #[serde(default)]
    pub ancestors: Vec<String>,
    pub role: String,
    pub objective: String,
    pub acceptance: String,
    pub slots: u8,
    pub created_at_ms: i64,
    pub report: Report,
}

impl Assignment {
    pub fn child_ancestors(&self) -> Vec<String> {
        let mut chain = self.ancestors.clone();
        chain.push(self.requester.session_id.clone());
        chain
    }

    pub fn message(&self) -> String {
        if self.acceptance.is_empty() {
            self.objective.clone()
        } else {
            format!("{}\nExpected outcome: {}", self.objective, self.acceptance)
        }
    }

    pub fn update(&mut self, phase: Phase, summary: String) {
        self.report.version = self.report.version.saturating_add(1);
        self.report.updated_at_ms = crate::now_ms();
        self.report.phase = phase;
        self.report.forwarded_from = None;
        self.report.choices.clear();
        self.report.summary = summary;
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum WorkerSpec {
    /// Separate variant so legacy hosts cannot accidentally run in scratch.
    Environment {
        environment: crate::environments::EnvironmentRef,
        operator: bool,
        coordination: Option<crate::Coordination>,
        replies_only: bool,
        max_hops: u32,
        max_thread_turns: u32,
    },
    Existing {
        session: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        address: Option<crate::team::Address>,
        generation: u64,
    },
    Start {
        driver: String,
        model: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        effort: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        permission_mode: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        coordination: Option<crate::Coordination>,
        checkout_id: Option<String>,
        changes: Option<crate::WorkspaceDeltaRef>,
        new_task: bool,
        identity_id: Option<String>,
        #[serde(default)]
        replies_only: bool,
        max_hops: u32,
        max_thread_turns: u32,
    },
}

/// Kept separate from message text. A message containing a pasted report
/// or a guessed ID must never update an assignment.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AssignmentSignal {
    Steer {
        id: String,
        #[serde(default)]
        turn: u64,
    },
    Result {
        report: Report,
    },
}
