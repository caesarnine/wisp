pub mod acp;
pub mod claude;
pub mod codex;
pub mod mock;
pub mod pi;
pub mod process;
pub mod teleport;

use anyhow::{Result, anyhow};
use async_trait::async_trait;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
use wisp_proto::{
    ApprovalDecision, DeltaChannel, DriverDescriptor, DriverHealth, ModelOption, PromptMode,
    SessionId, TokenUsage,
};

#[derive(Debug, Clone, Default)]
pub struct DriverModelCatalog {
    pub models: Vec<ModelOption>,
    pub effort_levels: Vec<String>,
    pub supports_custom_model: bool,
}

#[derive(Debug, Clone)]
pub struct DriverDiagnostic {
    pub available: bool,
    pub health: DriverHealth,
    pub version: Option<String>,
    pub binary_path: Option<String>,
    pub status_detail: Option<String>,
    pub install_command: Option<String>,
    pub login_command: Option<String>,
    pub catalog: DriverModelCatalog,
}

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
    /// Optional model identifier or alias requested for this session (`None` = harness default).
    pub model: Option<String>,
    /// Optional reasoning/thinking effort level (`None` = harness default).
    pub effort: Option<String>,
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

    /// Update active model / effort mid-session.
    /// Returns `Ok(true)` if applied live in-process, or `Ok(false)` if the supervisor should
    /// recycle an idle subprocess so the new startup flags apply cleanly on the next turn.
    async fn update_config(&self, _model: Option<&str>, _effort: Option<&str>) -> Result<bool> {
        Ok(false)
    }

    async fn interrupt(&self) -> Result<()>;

    async fn shutdown(&self) -> Result<()>;
}

#[async_trait]
pub trait AgentDriver: Send + Sync {
    fn name(&self) -> &'static str;
    fn capabilities(&self) -> DriverCapabilities;
    fn is_available(&self) -> bool;

    /// Probe installation health, version, resolved binary path, and authentication status.
    fn diagnose(&self) -> DriverDiagnostic {
        let avail = self.is_available();
        DriverDiagnostic {
            available: avail,
            health: if avail {
                DriverHealth::Ready
            } else {
                DriverHealth::NotInstalled
            },
            version: None,
            binary_path: None,
            status_detail: None,
            install_command: None,
            login_command: None,
            catalog: DriverModelCatalog::default(),
        }
    }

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
    diagnostics: RwLock<HashMap<String, DriverDiagnostic>>,
}

impl Default for DriverRegistry {
    fn default() -> Self {
        let mut reg = Self {
            drivers: HashMap::new(),
            order: Vec::new(),
            diagnostics: RwLock::new(HashMap::new()),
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
        self.drivers.insert(name.clone(), driver);
        if let Ok(mut cache) = self.diagnostics.write() {
            cache.remove(&name);
        }
    }

    pub fn get(&self, name: &str) -> Option<Arc<dyn AgentDriver>> {
        self.drivers.get(name).cloned()
    }

    /// Re-run live health & auth diagnostics across all registered drivers and update the cache.
    pub fn refresh_diagnostics(&self) -> Vec<DriverDescriptor> {
        let mut fresh = HashMap::new();
        for name in &self.order {
            if let Some(d) = self.drivers.get(name) {
                fresh.insert(name.clone(), d.diagnose());
            }
        }
        if let Ok(mut cache) = self.diagnostics.write() {
            *cache = fresh;
        }
        self.descriptors()
    }

    pub fn descriptors(&self) -> Vec<DriverDescriptor> {
        // Populate missing entries lazily once so `/api/info` stays instant after first call.
        let missing: Vec<String> = {
            let cache = self.diagnostics.read().ok();
            self.order
                .iter()
                .filter(|name| cache.as_ref().map(|c| !c.contains_key(*name)).unwrap_or(true))
                .cloned()
                .collect()
        };
        if !missing.is_empty() {
            let mut computed = Vec::with_capacity(missing.len());
            for name in missing {
                if let Some(d) = self.drivers.get(&name) {
                    computed.push((name, d.diagnose()));
                }
            }
            if let Ok(mut cache) = self.diagnostics.write() {
                for (name, diag) in computed {
                    cache.insert(name, diag);
                }
            }
        }

        let cache = self.diagnostics.read().ok();
        self.order
            .iter()
            .filter_map(|name| self.drivers.get(name).map(|d| (name, d)))
            .map(|(name, d)| {
                let cap = d.capabilities();
                let diag = cache
                    .as_ref()
                    .and_then(|c| c.get(name))
                    .cloned()
                    .unwrap_or_else(|| d.diagnose());
                DriverDescriptor {
                    name: d.name().to_string(),
                    description: cap.description.to_string(),
                    available: diag.available,
                    structured_events: cap.structured_events,
                    approvals: cap.approvals,
                    mid_turn_steer: cap.mid_turn_steer,
                    native_teleport: cap.native_teleport,
                    health: diag.health,
                    version: diag.version,
                    binary_path: diag.binary_path,
                    status_detail: diag.status_detail,
                    install_command: diag.install_command,
                    login_command: diag.login_command,
                    models: diag.catalog.models,
                    effort_levels: diag.catalog.effort_levels,
                    supports_custom_model: diag.catalog.supports_custom_model,
                }
            })
            .collect()
    }
}

/// Strictly allowlisted install & sign-in commands executed inside the interactive setup PTY.
/// Returns `(human_label, shell_command)` for recognized `(driver, action)` pairs.
pub fn setup_command_for(driver: &str, action: &str) -> Option<(&'static str, &'static str)> {
    match (driver, action) {
        ("claude", "install") => Some((
            "Install Claude Code",
            "curl -fsSL https://claude.ai/install.sh | bash",
        )),
        ("claude", "login") => Some(("Sign in to Claude Code", "claude auth login")),
        ("codex", "install") => Some(("Install / Repair Codex CLI", "npm install -g @openai/codex")),
        ("codex", "login") => Some(("Sign in to Codex", "codex login")),
        ("pi", "install") => Some((
            "Install Pi Coding Agent",
            "npm install -g @mariozechner/pi-coding-agent",
        )),
        ("pi", "login") => Some(("Configure Pi Coding Agent", "pi")),
        ("acp", "install") => Some(("Install OpenCode (ACP)", "npm install -g opencode-ai")),
        _ => None,
    }
}

pub(crate) fn resolve_binary_path(bin: &str) -> Option<PathBuf> {
    let direct = Path::new(bin);
    if direct.is_file() {
        return Some(direct.to_path_buf());
    }
    let path_var = std::env::var_os("PATH")?;
    std::env::split_paths(&path_var)
        .map(|dir| dir.join(bin))
        .find(|candidate| candidate.is_file())
}

pub(crate) fn binary_in_path(bin: &str) -> bool {
    resolve_binary_path(bin).is_some()
}

/// Run a short synchronous probe command (`--version`, `auth status`, etc.) with a hard timeout
/// so a stalled CLI can never block driver diagnostics.
pub(crate) fn run_probe_cmd(
    bin: &str,
    args: &[&str],
    timeout_ms: u64,
) -> Option<std::process::Output> {
    let mut child = std::process::Command::new(bin)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .ok()?;
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => return child.wait_with_output().ok(),
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(_) => return None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn setup_command_allowlist_blocks_arbitrary_commands() {
        assert!(setup_command_for("claude", "install").is_some());
        assert!(setup_command_for("claude", "login").is_some());
        assert!(setup_command_for("codex", "install").is_some());
        assert!(setup_command_for("codex", "login").is_some());
        assert!(setup_command_for("pi", "install").is_some());
        assert!(setup_command_for("acp", "install").is_some());

        assert!(setup_command_for("claude", "rm -rf /").is_none());
        assert!(setup_command_for("bash", "install").is_none());
        assert!(setup_command_for("mock", "install").is_none());
    }

    #[test]
    fn mock_driver_diagnoses_as_ready() {
        let mut reg = DriverRegistry {
            drivers: HashMap::new(),
            order: Vec::new(),
            diagnostics: RwLock::new(HashMap::new()),
        };
        reg.register(Arc::new(mock::MockDriver));
        let descs = reg.refresh_diagnostics();
        assert_eq!(descs.len(), 1);
        assert_eq!(descs[0].name, "mock");
        assert!(descs[0].available);
        assert_eq!(descs[0].health, DriverHealth::Ready);
    }
}
