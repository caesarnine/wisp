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
    /// Optional presentation and routing preferences for named leads. A
    /// pre-v14 lead with no preferences is already a fully usable Manager.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub managers: BTreeMap<String, ManagerPreferences>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct ManagerPreferences {
    pub avatar: u8,
    pub limits: DelegationLimits,
    /// References are descriptive. They never grant access to another host.
    pub supervisor: Option<ResourceRef>,
    pub environments: Vec<ResourceRef>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ResourceRef {
    pub node: String,
    pub id: String,
}

/// Limits only narrow the agent and host grants. None inherits the default,
/// while an empty list deliberately permits no destinations.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct DelegationLimits {
    pub workers: u8,
    pub depth: u8,
    pub machines: Option<Vec<String>>,
    pub environments: Option<Vec<ResourceRef>>,
}

impl Default for DelegationLimits {
    fn default() -> Self {
        Self {
            workers: crate::assignments::MAX_ACTIVE,
            depth: crate::assignments::MAX_ACTIVE,
            machines: None,
            environments: None,
        }
    }
}

impl DelegationLimits {
    pub fn valid(&self) -> bool {
        self.workers <= crate::assignments::MAX_ACTIVE
            && self.depth <= crate::assignments::MAX_ACTIVE
            && self.machines.as_ref().is_none_or(|items| {
                items.len() <= 64 && items.iter().all(|node| crate::is_safe_id(node))
            })
            && self.environments.as_ref().is_none_or(|items| {
                items.len() <= 64
                    && items
                        .iter()
                        .all(|r| crate::is_safe_id(&r.node) && crate::is_safe_id(&r.id))
            })
    }
    pub fn permits(&self, node: &str) -> bool {
        self.machines
            .as_ref()
            .is_none_or(|items| items.iter().any(|id| id == node))
    }
    pub fn permits_launch(
        &self,
        node: &str,
        environment: Option<&crate::environments::EnvironmentRef>,
    ) -> bool {
        self.permits(node)
            && self.environments.as_ref().is_none_or(|items| {
                items
                    .iter()
                    .any(|r| r.node == node && environment.is_some_and(|env| env.id == r.id))
            })
    }
    pub fn intersect(mut self, other: &Self) -> Self {
        fn common<T: PartialEq + Clone>(left: &mut Option<Vec<T>>, right: &Option<Vec<T>>) {
            if let Some(r) = right {
                match left {
                    Some(l) => l.retain(|item| r.contains(item)),
                    None => *left = Some(r.clone()),
                }
            }
        }
        self.workers = self.workers.min(other.workers);
        self.depth = self.depth.min(other.depth);
        common(&mut self.machines, &other.machines);
        common(&mut self.environments, &other.environments);
        self
    }
    pub fn child(&self) -> Option<Self> {
        // Unrestricted requests retain the previous protocol representation.
        if *self == Self::default() {
            return None;
        }
        Some(Self {
            depth: self.depth.saturating_sub(1),
            ..self.clone()
        })
    }
}

/// The user explicitly creates a project or selects an existing one. A
/// rotation can carry over a bounded handoff from the previous default.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ManagerStart {
    pub catalog_revision: u64,
    #[serde(default)]
    pub create_project: bool,
    pub preferences: ManagerPreferences,
    pub previous: Option<String>,
    #[serde(default)]
    pub handoff: bool,
    pub coordination: Option<crate::Coordination>,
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
    Appoint {
        lead: LeadSelection,
        project_id: Option<String>,
        /// Only provided for an explicit, unfiled root task on this machine.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        file_task_revision: Option<u64>,
    },
    ManagerSettings {
        expected: u64,
        identity_id: String,
        preferences: ManagerPreferences,
    },
    Permissions {
        expected: crate::Coordination,
        value: crate::Coordination,
    },
    Direct {
        request: Box<Direction>,
    },
    DirectReceipt {
        request: Box<Direction>,
    },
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
    AssignmentRecords {
        assignment_id: String,
        operation: RecordOp,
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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LeadSelection {
    pub expected: u64,
    pub identity_id: Option<String>,
    pub profile: Option<Profile>,
}

/// An operator can pin a destination. Agent-supplied JSON cannot provide
/// these credentials or set another worker's approval policy.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Direction {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub environment: Option<crate::environments::EnvironmentRef>,
    pub request_id: String,
    pub role: String,
    pub objective: String,
    #[serde(default)]
    pub acceptance: String,
    #[serde(default)]
    pub slots: u8,
    pub parent_id: Option<String>,
    pub node: String,
    pub session: Option<String>,
    pub generation: Option<u64>,
    pub address: Option<Address>,
    pub driver: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub permission_mode: Option<String>,
    pub checkout_id: Option<String>,
}

impl TeamOp {
    pub fn mutates(&self) -> bool {
        match self {
            Self::Snapshot | Self::DirectReceipt { .. } => false,
            Self::AssignmentRecords { operation, .. } | Self::Records { operation, .. } => {
                operation.mutates()
            }
            _ => true,
        }
    }
    pub fn allowed(&self, a: &PeerAccess) -> bool {
        a.workspace
            && match self {
                Self::Snapshot | Self::DirectReceipt { .. } => true,
                Self::Appoint { .. } => a.manage,
                Self::ManagerSettings { .. } | Self::Permissions { .. } | Self::Direct { .. } => {
                    a.manage && a.spawn && a.prompt
                }
                Self::AssignmentRecords { operation, .. } | Self::Records { operation, .. } => {
                    !operation.mutates() || a.prompt
                }
                Self::Bind { .. } | Self::Inbox { .. } | Self::Lead { .. } => a.manage,
                Self::Watch { .. } | Self::Unwatch { .. } | Self::Stop { .. } => {
                    a.prompt && a.manage
                }
            }
    }
}
