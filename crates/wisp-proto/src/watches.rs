//! A conditional follow-up has one owning session, an end time and a finite
//! number of turns. No executable code, capabilities or credentials travel.
use crate::assignments::Participant;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "event", rename_all = "snake_case", deny_unknown_fields)]
pub enum Condition {
    Assignments {
        assignment_ids: Vec<String>,
    },
    Reply {
        msg_id: String,
    },
    Checks {
        checkout_id: String,
        node: Option<String>,
        run_id: Option<String>,
        /// A fixed selection from one checkout. None watches new results.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        run_ids: Option<Vec<String>>,
        #[serde(default)]
        failures_only: bool,
    },
    Revision {
        checkout_id: String,
        node: Option<String>,
    },
    Command {
        run_id: String,
        session_id: Option<String>,
    },
    Deadline,
}

impl Condition {
    pub fn checkout(&self) -> Option<(&str, Option<&str>)> {
        match self {
            Self::Checks {
                checkout_id, node, ..
            }
            | Self::Revision { checkout_id, node } => Some((checkout_id, node.as_deref())),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct WatchRequest {
    pub request_id: String,
    pub purpose: String,
    pub condition: Condition,
    pub timeout_seconds: u32,
    #[serde(default = "once")]
    pub max_wakes: u8,
}

fn once() -> u8 {
    1
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum WatchState {
    Watching,
    Sending,
    Completed,
    Cancelled,
    Expired,
    Unknown,
}

impl WatchState {
    pub fn active(self) -> bool {
        matches!(self, Self::Watching | Self::Sending)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Watch {
    pub id: String,
    pub owner: Participant,
    pub request: WatchRequest,
    pub actor: String,
    pub agent_created: bool,
    /// A temporary coordinator may batch only replies from its own children.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    /// Resolved once. A renamed machine never redirects an existing watch.
    pub node: String,
    pub identity_id: Option<String>,
    pub created_at_ms: i64,
    pub expires_at_ms: i64,
    pub state: WatchState,
    pub wakes: u8,
    pub last_at_ms: Option<i64>,
    pub last_reason: String,
    pub last_seq: Option<u64>,
    pub problem: Option<String>,
    pub revision: Option<String>,
    pub seen: Vec<String>,
}
