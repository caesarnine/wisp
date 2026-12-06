pub mod acp;
pub mod claude;
pub mod codex;
pub mod mock;
pub mod pi;
pub mod teleport;

use anyhow::{Result, anyhow};
use async_trait::async_trait;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::sync::mpsc;
use wisp_proto::{
    ApprovalDecision, DeltaChannel, DriverDescriptor, PromptMode, SessionId, TokenUsage,
};

#[derive(Debug, Clone)]
pub struct DriverCapabilities {
    pub description: &'static str,
    pub structured_events: bool,
    pub approvals: bool,
    pub mid_turn_steer: bool,
    pub native_teleport: bool,
}

#[derive(Debug, Clone)]
pub struct McpInjectionContext {
    pub wisp_binary: String,
    pub daemon_url: String,
    pub session_id: SessionId,
    pub token: String,
    pub config_file_path: PathBuf,
}

#[derive(Debug, Clone)]
pub struct DriverStartContext {
    pub session_id: SessionId,
    pub workspace_path: PathBuf,
    pub native_session_id: Option<String>,
    /// Optional condensed checkpoint text used when cold-resuming after a cross-driver fork.
    pub handoff_context: Option<String>,
    /// Optional scoped local MCP server config auto-injected into native agent CLIs.
    pub mcp: Option<McpInjectionContext>,
}

/// Normalized events emitted by any driver subprocess/simulator up to the actor supervisor.
#[derive(Debug, Clone)]
pub enum DriverEvent {
    NativeSessionBound {
        native_id: String,
    },
    MessageDelta {
        turn_id: String,
        channel: DeltaChannel,
        text: String,
        raw: Option<serde_json::Value>,
    },
    ToolCallStarted {
        call_id: String,
        name: String,
        input: serde_json::Value,
        raw: Option<serde_json::Value>,
    },
    ToolCallOutput {
        call_id: String,
        output: serde_json::Value,
        is_error: bool,
        raw: Option<serde_json::Value>,
    },
    ApprovalRequested {
        vendor_request_id: String,
        tool: String,
        summary: String,
        args: serde_json::Value,
    },
    TurnCompleted {
        turn_id: String,
        usage: Option<TokenUsage>,
        stop_reason: String,
        raw: Option<serde_json::Value>,
    },
    /// Allows a driver (or mock) to ask the supervisor to dispatch an inter-agent envelope.
    OutboundAgentMessage {
        target_session: SessionId,
        body: String,
    },
    Error {
        message: String,
    },
    Exited {
        reason: String,
    },
}

#[async_trait]
pub trait DriverHandle: Send + Sync {
    async fn send_turn(
        &self,
        prompt: &str,
        mode: PromptMode,
        attachments: &[PathBuf],
    ) -> Result<()>;

    async fn resolve_approval(
        &self,
        vendor_request_id: &str,
        decision: ApprovalDecision,
    ) -> Result<()>;

    async fn interrupt(&self) -> Result<()>;

    async fn shutdown(&self) -> Result<()>;
}

#[async_trait]
pub trait AgentDriver: Send + Sync {
    fn name(&self) -> &'static str;
    fn capabilities(&self) -> DriverCapabilities;
    fn is_available(&self) -> bool;

    async fn start(
        &self,
        ctx: DriverStartContext,
    ) -> Result<(Box<dyn DriverHandle>, mpsc::Receiver<DriverEvent>)>;

    async fn export_native_state(
        &self,
        _native_id: &str,
        _workspace_path: &Path,
    ) -> Result<Option<Vec<u8>>> {
        Ok(None)
    }

    async fn import_native_state(
        &self,
        _data: &[u8],
        _old_workspace: &Path,
        _new_workspace: &Path,
    ) -> Result<String> {
        Err(anyhow!(
            "driver '{}' does not support Tier-1 native teleport; use Tier-2 checkpoint",
            self.name()
        ))
    }
}

pub struct DriverRegistry {
    drivers: HashMap<String, Arc<dyn AgentDriver>>,
    order: Vec<String>,
}

impl Default for DriverRegistry {
    fn default() -> Self {
        let mut reg = Self {
            drivers: HashMap::new(),
            order: Vec::new(),
        };
        reg.register(Arc::new(mock::MockDriver));
        reg.register(Arc::new(claude::ClaudeCodeDriver::default()));
        reg.register(Arc::new(codex::CodexDriver::default()));
        reg.register(Arc::new(pi::PiDriver::default()));
        reg.register(Arc::new(acp::AcpDriver::default()));
        reg
    }
}

impl DriverRegistry {
    pub fn register(&mut self, driver: Arc<dyn AgentDriver>) {
        let name = driver.name().to_string();
        if !self.drivers.contains_key(&name) {
            self.order.push(name.clone());
        }
        self.drivers.insert(name, driver);
    }

    pub fn get(&self, name: &str) -> Option<Arc<dyn AgentDriver>> {
        self.drivers.get(name).cloned()
    }

    pub fn descriptors(&self) -> Vec<DriverDescriptor> {
        self.order
            .iter()
            .filter_map(|name| self.drivers.get(name))
            .map(|d| {
                let cap = d.capabilities();
                DriverDescriptor {
                    name: d.name().to_string(),
                    description: cap.description.to_string(),
                    available: d.is_available(),
                    structured_events: cap.structured_events,
                    approvals: cap.approvals,
                    mid_turn_steer: cap.mid_turn_steer,
                    native_teleport: cap.native_teleport,
                }
            })
            .collect()
    }
}

pub(crate) fn binary_in_path(bin: &str) -> bool {
    if Path::new(bin).is_file() {
        return true;
    }
    let Some(path_var) = std::env::var_os("PATH") else {
        return false;
    };
    std::env::split_paths(&path_var).any(|dir| {
        let candidate = dir.join(bin);
        candidate.is_file()
    })
}
