//! Host owned execution recipes. References pin a revision on *one* machine.
//! Secret material is deliberately not a protocol field.
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct EnvironmentRef {
    pub id: String,
    pub revision: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Folder {
    pub path: String,
    pub isolated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(default, deny_unknown_fields)]
pub struct Environment {
    pub id: String,
    pub name: String,
    pub revision: u64,
    pub description: String,
    /// First folder is the working directory. Remaining folders are tracked
    /// inputs, not implicit write grants.
    pub folders: Vec<Folder>,
    pub share_writes: bool,
    pub driver: String,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub permission_mode: Option<String>,
    pub setup: Vec<String>,
    pub checks: Vec<String>,
    pub variables: BTreeMap<String, String>,
    /// Environment variable -> private, local secret file name.
    pub secrets: BTreeMap<String, String>,
    pub tools: Vec<String>,
    pub instructions: String,
    /// Opt-in for a Manager's own MCP calls. Never implied by association.
    pub allow_agents: bool,
    pub retries: u8,
    pub publish: bool,
    pub publish_base: String,
    /// Git's sanitized origin, pinned by the host on save and checked again before delivery.
    pub publish_target: String,
    pub archive_merged: bool,
}

impl Environment {
    pub fn reference(&self) -> EnvironmentRef {
        EnvironmentRef {
            id: self.id.clone(),
            revision: self.revision,
        }
    }
    pub fn requires_commands(&self) -> bool {
        !self.setup.is_empty()
            || !self.checks.is_empty()
            || !self.variables.is_empty()
            || !self.secrets.is_empty()
            || self.publish
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct Catalog {
    pub revision: u64,
    pub items: Vec<Environment>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum EnvironmentOp {
    List,
    Save {
        expected: u64,
        environment: Box<Environment>,
    },
    Remove {
        expected: u64,
        environment: EnvironmentRef,
    },
}

impl EnvironmentOp {
    pub fn mutates(&self) -> bool {
        !matches!(self, Self::List)
    }
    pub fn allowed(&self, access: &crate::work::PeerAccess) -> bool {
        access.workspace
            && access.manage
            && (!matches!(self,Self::Save {environment,..} if environment.requires_commands())
                || access.commands)
    }
}

/// Each transition compares the last observed run revision and generation.
/// Running commands and external writes are never repeated on a lost reply.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ExecutionAction {
    RetrySetup,
    Verify,
    Stop,
    Complete,
    Reopen,
    RefreshPr,
}

impl ExecutionAction {
    pub fn allowed(self, a: &crate::work::PeerAccess) -> bool {
        a.manage
            && a.workspace
            && (matches!(self, Self::Stop | Self::Complete | Self::Reopen)
                || (a.commands && a.prompt))
    }
}
