//! Optional, user-named collaborators and explicit knowledge scopes.
//! Session links and lead designations never change runtime permissions.
use crate::{ActorRef, work::PeerAccess};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Profile {
    pub name: String,
    pub purpose: String,
    pub instructions: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Directory {
    pub revision: u64,
    pub people: BTreeMap<String, Profile>,
    /// session ID -> persistent identity
    pub bindings: BTreeMap<String, String>,
    /// explicit scope key -> persistent identity
    pub leads: BTreeMap<String, String>,
    /// Identity -> operator-selected delivery session, only needed when linked more than once.
    pub inboxes: BTreeMap<String, String>,
}

/// Pin a resolved address to its concrete recipient. Revalidate at the
/// receiving host too, including after an outbox retry or a draft restore.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Address {
    pub identity_id: String,
    pub name: String,
    pub generation: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
    #[serde(default)]
    pub preferred: bool,
}

/// Only the named agent and the anchor's task travel with an explicit
/// session move. Personal/project boards and leadership never travel.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct Continuity {
    pub identity: Option<(String, Profile)>,
    pub agent_notes: Vec<Entry>,
    pub task_notes: Vec<Entry>,
    pub assignments: Vec<crate::assignments::Assignment>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Scope {
    #[default]
    Task,
    Project,
    Personal,
    Agent,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    #[default]
    Post,
    Decision,
    Observation,
    Question,
    Convention,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Entry {
    pub id: String,
    pub revision: u64,
    pub cursor: i64,
    pub kind: Kind,
    pub body: String,
    pub evidence: String,
    pub reason: String,
    pub retired: bool,
    pub reply_to: Option<String>,
    pub references: Vec<String>,
    pub author: ActorRef,
    pub source_seq: Option<u64>,
    pub at_ms: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Change {
    pub request_id: String,
    pub expected_scope: Option<String>,
    pub id: Option<String>,
    pub expected: Option<u64>,
    pub kind: Kind,
    pub body: String,
    pub evidence: String,
    pub reason: String,
    pub retired: bool,
    pub reply_to: Option<String>,
    pub references: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Read {
    pub kind: Option<Kind>,
    pub query: String,
    pub history: Option<String>,
    pub after: Option<i64>,
    pub before: Option<i64>,
    pub limit: Option<u32>,
    pub include_retired: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum RecordOp {
    Read {
        #[serde(flatten)]
        filter: Read,
    },
    Write {
        #[serde(flatten)]
        change: Change,
    },
    Follow {
        through: Option<i64>,
        enabled: bool,
    },
}

impl RecordOp {
    pub fn mutates(&self) -> bool {
        !matches!(self, Self::Read { .. })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum TeamOp {
    Snapshot,
    Bind {
        expected: u64,
        identity_id: Option<String>,
        profile: Option<Profile>,
    },
    Inbox {
        expected: u64,
        enabled: bool,
    },
    Lead {
        expected: u64,
        scope: Scope,
        expected_scope: String,
        enabled: bool,
    },
    Records {
        scope: Scope,
        operation: RecordOp,
    },
    Watch {
        request: crate::watches::WatchRequest,
    },
    Unwatch {
        id: String,
    },
    Stop {
        assignment_id: String,
        expected_turn: Option<u64>,
    },
}

impl TeamOp {
    pub fn mutates(&self) -> bool {
        match self {
            Self::Snapshot => false,
            Self::Records { operation, .. } => operation.mutates(),
            _ => true,
        }
    }
    pub fn allowed(&self, a: &PeerAccess) -> bool {
        a.workspace
            && match self {
                Self::Snapshot => true,
                Self::Records { operation, .. } => !operation.mutates() || a.prompt,
                Self::Bind { .. } | Self::Inbox { .. } | Self::Lead { .. } => a.manage,
                Self::Watch { .. } | Self::Unwatch { .. } | Self::Stop { .. } => {
                    a.prompt && a.manage
                }
            }
    }
}
