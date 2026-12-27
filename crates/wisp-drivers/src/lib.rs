pub mod acp;
pub mod antigravity;
mod catalog;
pub mod claude;
pub mod codex;
pub mod mock;
pub mod pi;
pub mod process;
pub mod teleport;

use anyhow::{Result, anyhow, bail};
use async_trait::async_trait;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
use wisp_proto::{
    ApprovalDecision, CompactionPhase, DeltaChannel, DriverDescriptor, DriverHealth,
    HarnessCommand, InteractivePromptKind, ModelOption, PlanItem, PromptMode, SessionId,
    TokenUsage, ToolDeltaStream,
};

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DriverModelCatalog {
    pub source: &'static str,
    pub checked_at_ms: Option<i64>,
    pub models: Vec<ModelOption>,
    pub effort_levels: Vec<String>,
    pub permission_modes: Vec<String>,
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
    pub upgrade_command: Option<String>,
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
    pub supports_compaction: bool,
    pub supports_images: bool,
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
    /// Validated non-secret project variables. Credentials stay outside this context.
    pub variables: std::collections::BTreeMap<String, String>,
    pub session_id: SessionId,
    pub workspace_path: PathBuf,
    pub native_session_id: Option<String>,
    /// Optional model identifier or alias requested for this session (`None` = harness default).
    pub model: Option<String>,
    /// Optional reasoning/thinking effort level (`None` = harness default).
    pub effort: Option<String>,
    /// Optional review / permission mode (`ask`, `accept_edits`, `auto`, `bypass`, `plan`; `None` = harness default).
    pub permission_mode: Option<String>,
    /// Optional condensed checkpoint text used when cold-resuming after a cross-driver fork.
    pub handoff_context: Option<String>,
    /// Optional scoped local MCP server config auto-injected into native agent CLIs.
    pub mcp: Option<McpInjectionContext>,
}

/// Normalized events emitted by any driver subprocess/simulator up to the actor supervisor.
#[derive(Debug, Clone)]
pub enum DriverEvent {
    ProviderCatalog(DriverModelCatalog),
    NativeSessionBound {
        native_id: String,
    },
    MessageDelta {
        turn_id: String,
        channel: DeltaChannel,
        text: String,
        parent_call_id: Option<String>,
        raw: Option<serde_json::Value>,
    },
    ToolCallStarted {
        call_id: String,
        name: String,
        input: serde_json::Value,
        parent_call_id: Option<String>,
        tool_kind: Option<String>,
        raw: Option<serde_json::Value>,
    },
    ToolCallDelta {
        call_id: String,
        stream: ToolDeltaStream,
        chunk: String,
        replace: bool,
    },
    ToolCallOutput {
        call_id: String,
        output: serde_json::Value,
        is_error: bool,
        parent_call_id: Option<String>,
        raw: Option<serde_json::Value>,
    },
    ApprovalRequested {
        vendor_request_id: String,
        tool: String,
        summary: String,
        args: serde_json::Value,
        prompt_kind: Option<InteractivePromptKind>,
    },
    PlanUpdated {
        explanation: Option<String>,
        items: Vec<PlanItem>,
    },
    CompactionEvent {
        phase: CompactionPhase,
        trigger: Option<String>,
        tokens_before: Option<u64>,
        tokens_after: Option<u64>,
        summary: Option<String>,
    },
    ContextUsageUpdated {
        usage: TokenUsage,
    },
    RateLimitNotice {
        status: String,
        message: Option<String>,
        resets_at_ms: Option<i64>,
        utilization: Option<f64>,
    },
    SystemNotice {
        category: String,
        title: Option<String>,
        body: String,
    },
    CommandsUpdated {
        commands: Vec<HarnessCommand>,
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

    /// Update active model, effort, or permission mode mid-session.
    /// Returns `Ok(true)` if applied live in-process, or `Ok(false)` if the supervisor should
    /// recycle an idle subprocess so the new startup flags apply cleanly on the next turn.
    async fn update_config(
        &self,
        _model: Option<&str>,
        _effort: Option<&str>,
        _permission_mode: Option<&str>,
    ) -> Result<bool> {
        Ok(false)
    }

    /// Trigger manual context compaction when supported by the underlying harness.
    async fn compact(&self, _instructions: Option<&str>) -> Result<()> {
        bail!("this driver does not support manual context compaction")
    }

    async fn interrupt(&self) -> Result<()>;

    async fn shutdown(&self) -> Result<()>;
}

#[async_trait]
pub trait AgentDriver: Send + Sync {
    fn name(&self) -> &'static str;
    fn capabilities(&self) -> DriverCapabilities;
    fn is_available(&self) -> bool;

    /// A peer's live correction must use a distinct steer operation.
    /// Some providers accept human input during streaming by writing
    /// another ordinary user message, which could start a later turn.
    fn supports_agent_steer(&self) -> bool {
        false
    }

    /// Lightweight sub-millisecond re-read of on-disk model/effort catalogs (no subprocesses).
    /// Returns `Some(catalog)` when the driver supports live disk catalog refresh.
    fn refresh_catalog(&self) -> Option<DriverModelCatalog> {
        None
    }

    /// Query the same executable used for turns, without sending a model prompt.
    /// Called only at startup and on explicit refresh, never in a request to list sessions.
    async fn discover_catalog(&self) -> Option<DriverModelCatalog> {
        None
    }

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
            upgrade_command: None,
            login_command: None,
            catalog: DriverModelCatalog::default(),
        }
    }

    async fn start(
        &self,
        ctx: DriverStartContext,
    ) -> Result<(Box<dyn DriverHandle>, mpsc::Receiver<DriverEvent>)>;

    /// Extra directories are host-verified and only explicitly supplied by
    /// the operator. A single-folder driver must never silently drop them.
    async fn start_with_workspaces(
        &self,
        ctx: DriverStartContext,
        additional: Vec<PathBuf>,
    ) -> Result<(Box<dyn DriverHandle>, mpsc::Receiver<DriverEvent>)> {
        if !additional.is_empty() {
            return Err(anyhow!(
                "{} needs a linked agent for each folder",
                self.name()
            ));
        }
        self.start(ctx).await
    }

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
        reg.register(Arc::new(antigravity::AntigravityDriver::default()));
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

    /// Validation must not start an agent or block on health checks. A cold
    /// registry can use that driver's own lightweight fallback.
    pub fn catalog(&self, driver: &str) -> Option<DriverModelCatalog> {
        self.diagnostics
            .read()
            .ok()?
            .get(driver)
            .map(|d| d.catalog.clone())
            .or_else(|| self.get(driver)?.refresh_catalog())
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

    /// Run independent, time-bounded catalog probes in parallel. The caller
    /// serializes this with health checks. Keep the disk fallback on failure.
    pub async fn discover_catalogs(&self) -> bool {
        let mut probes = tokio::task::JoinSet::new();
        for descriptor in self.descriptors() {
            if descriptor.health != DriverHealth::Ready {
                continue;
            }
            let Some(driver) = self.get(&descriptor.name) else {
                continue;
            };
            probes.spawn(async move { (driver.name(), driver.discover_catalog().await) });
        }
        let mut changed = false;
        while let Some(outcome) = probes.join_next().await {
            if let Ok((name, Some(catalog))) = outcome {
                changed |= self.set_provider_catalog(name, catalog);
            }
        }
        changed
    }

    pub fn set_provider_catalog(&self, name: &str, mut catalog: DriverModelCatalog) -> bool {
        let Ok(mut entries) = self.diagnostics.write() else {
            return false;
        };
        let Some(diag) = entries.get_mut(name) else {
            return false;
        };
        catalog.source = "cli";
        if diag.catalog.source == "cli"
            && diag.catalog.models == catalog.models
            && diag.catalog.effort_levels == catalog.effort_levels
            && diag.catalog.supports_custom_model == catalog.supports_custom_model
            && diag.catalog.permission_modes == catalog.permission_modes
        {
            return false;
        }
        catalog.checked_at_ms = Some(wisp_proto::now_ms());
        diag.catalog = catalog;
        true
    }

    /// Sub-millisecond check of on-disk model/effort catalogs across all drivers (no subprocesses).
    /// Updates the in-memory diagnostic cache and returns `Some(descriptors)` only if any catalog changed.
    pub fn refresh_catalogs_if_changed(&self) -> Option<Vec<DriverDescriptor>> {
        let mut updates: Vec<(String, DriverModelCatalog)> = Vec::new();
        for name in &self.order {
            let live = self.diagnostics.read().ok().is_some_and(|cache| {
                cache
                    .get(name)
                    .is_some_and(|entry| entry.catalog.source == "cli")
            });
            if !live && let Some(catalog) = self.drivers.get(name).and_then(|d| d.refresh_catalog())
            {
                updates.push((name.clone(), catalog));
            }
        }
        if updates.is_empty() {
            return None;
        }
        let mut changed = false;
        if let Ok(mut cache) = self.diagnostics.write() {
            for (name, cat) in updates {
                if let Some(diag) = cache.get_mut(&name) {
                    // A different desktop application may have just written its own list.
                    if diag.catalog.source != "cli" && diag.catalog != cat {
                        diag.catalog = cat;
                        changed = true;
                    }
                }
            }
        }
        if changed {
            Some(self.descriptors())
        } else {
            None
        }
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
                let mut diag = cache
                    .as_ref()
                    .and_then(|c| c.get(name))
                    .cloned()
                    .unwrap_or_else(|| d.diagnose());
                if !diag.available && diag.catalog.source == "fallback" {
                    diag.catalog.models.clear();
                    diag.catalog.effort_levels.clear();
                    diag.catalog.source = "";
                }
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
                    upgrade_command: diag.upgrade_command,
                    login_command: diag.login_command,
                    model_source: diag.catalog.source.to_owned(),
                    model_checked_at_ms: diag.catalog.checked_at_ms,
                    models: diag.catalog.models,
                    effort_levels: diag.catalog.effort_levels,
                    permission_modes: diag.catalog.permission_modes,
                    supports_custom_model: diag.catalog.supports_custom_model,
                    supports_compaction: cap.supports_compaction,
                    supports_images: cap.supports_images,
                }
            })
            .collect()
    }
}

/// Strictly allowlisted install, upgrade & sign-in commands executed inside the interactive setup PTY.
/// Uses official native installers for fresh installs and auto-detects the existing installation
/// method (native binary, Homebrew, or npm) on upgrades so duplicate binaries never shadow PATH.
/// Returns `(human_label, shell_command)` for recognized `(driver, action)` pairs.
pub fn setup_command_for(driver: &str, action: &str) -> Option<(&'static str, &'static str)> {
    const CLAUDE_UPGRADE: &str = concat!(
        "export PATH=\"$HOME/.local/bin:$PATH\"; ",
        "bin=\"$(command -v claude 2>/dev/null || true)\"; ",
        "real=\"$(readlink \"$bin\" 2>/dev/null || true)\"; ",
        "case \"$bin:$real\" in ",
        "*Caskroom/claude-code*|*homebrew*claude*) brew upgrade --cask claude-code ;; ",
        "*node_modules/@anthropic-ai/claude-code*) npm install -g --no-fund --no-audit --progress=false @anthropic-ai/claude-code@latest ;; ",
        "*) (command -v claude >/dev/null 2>&1 && claude update) || curl -fsSL https://claude.ai/install.sh | bash ;; ",
        "esac"
    );

    const CODEX_INSTALL: &str = concat!(
        "export PATH=\"$HOME/.local/bin:$PATH\"; ",
        "bin=\"$(command -v codex 2>/dev/null || true)\"; ",
        "real=\"$(readlink \"$bin\" 2>/dev/null || true)\"; ",
        "case \"$bin:$real\" in ",
        "*node_modules/@openai/codex*) npm install -g --no-fund --no-audit --progress=false @openai/codex@latest ;; ",
        "*Caskroom/codex*) brew upgrade --cask codex ;; ",
        "*) curl -fsSL https://chatgpt.com/codex/install.sh | CODEX_NON_INTERACTIVE=true sh ;; ",
        "esac"
    );

    const CODEX_UPGRADE: &str = concat!(
        "export PATH=\"$HOME/.local/bin:$PATH\"; ",
        "bin=\"$(command -v codex 2>/dev/null || true)\"; ",
        "real=\"$(readlink \"$bin\" 2>/dev/null || true)\"; ",
        "if [ -n \"$bin\" ] && codex update; then exit 0; fi; ",
        "case \"$bin:$real\" in ",
        "*Caskroom/codex*) brew upgrade --cask codex ;; ",
        "*node_modules/@openai/codex*) npm install -g --no-fund --no-audit --progress=false @openai/codex@latest ;; ",
        "*) curl -fsSL https://chatgpt.com/codex/install.sh | CODEX_NON_INTERACTIVE=true sh ;; ",
        "esac"
    );

    const ANTIGRAVITY_INSTALL: &str = "curl -fsSL https://antigravity.google/cli/install.sh | bash";

    const ANTIGRAVITY_UPGRADE: &str = concat!(
        "export PATH=\"$HOME/.local/bin:$PATH\"; ",
        "bin=\"$(command -v agy 2>/dev/null || true)\"; ",
        "real=\"$(readlink \"$bin\" 2>/dev/null || true)\"; ",
        "case \"$bin:$real\" in ",
        "*Caskroom/antigravity-cli*|*homebrew*antigravity*) brew upgrade --cask antigravity-cli ;; ",
        "*) (command -v agy >/dev/null 2>&1 && agy update) || curl -fsSL https://antigravity.google/cli/install.sh | bash ;; ",
        "esac"
    );

    const ANTIGRAVITY_LOGIN: &str = concat!(
        "export PATH=\"$HOME/.local/bin:$PATH\"; ",
        "export AGY_CLI_DISABLE_AUTO_UPDATE=true; ",
        "if [ \"$(uname -s)\" = \"Linux\" ] && [ -z \"${DBUS_SESSION_BUS_ADDRESS:-}\" ]; then ",
        "export AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1; ",
        "fi; ",
        "agy acp --login"
    );

    const PI_INSTALL: &str =
        "npm install -g --ignore-scripts --no-fund --no-audit --progress=false @earendil-works/pi-coding-agent@latest";

    const PI_UPGRADE: &str = concat!(
        "export PATH=\"$HOME/.local/bin:$PATH\"; ",
        "bin=\"$(command -v pi 2>/dev/null || true)\"; ",
        "real=\"$(readlink \"$bin\" 2>/dev/null || true)\"; ",
        "case \"$bin:$real\" in ",
        "*node_modules/@mariozechner/pi-coding-agent*) ",
        "echo '==> Migrating deprecated @mariozechner/pi-coding-agent to @earendil-works/pi-coding-agent...'; ",
        "npm uninstall -g @mariozechner/pi-coding-agent || true; ",
        "npm install -g --ignore-scripts --no-fund --no-audit --progress=false @earendil-works/pi-coding-agent@latest ;; ",
        "*) (command -v pi >/dev/null 2>&1 && pi update self) || npm install -g --ignore-scripts --no-fund --no-audit --progress=false @earendil-works/pi-coding-agent@latest ;; ",
        "esac"
    );

    const ACP_INSTALL: &str = "curl -fsSL https://opencode.ai/v2/install | bash";

    const ACP_UPGRADE: &str = concat!(
        "export PATH=\"$HOME/.opencode/bin:$HOME/.local/bin:$PATH\"; ",
        "bin=\"$(command -v opencode 2>/dev/null || true)\"; ",
        "real=\"$(readlink \"$bin\" 2>/dev/null || true)\"; ",
        "case \"$bin:$real\" in ",
        "*Cellar/opencode*|*homebrew*opencode*) brew upgrade opencode || brew upgrade anomalyco/tap/opencode-v2 ;; ",
        "*node_modules/@opencode/cli*) npm install -g --no-fund --no-audit --progress=false @opencode/cli@latest ;; ",
        "*node_modules/opencode-ai*) npm install -g --no-fund --no-audit --progress=false opencode-ai@latest ;; ",
        "*) (command -v opencode >/dev/null 2>&1 && opencode upgrade) || curl -fsSL https://opencode.ai/v2/install | bash ;; ",
        "esac"
    );

    const ALL_UPGRADE: &str = concat!(
        "export PATH=\"$HOME/.opencode/bin:$HOME/.local/bin:$PATH\"; ",
        "wisp_rc=0; wisp_found=0; ",
        "if command -v claude >/dev/null 2>&1; then wisp_found=1; echo '==> Upgrading Claude Code...'; ",
        "(bin=\"$(command -v claude)\"; real=\"$(readlink \"$bin\" 2>/dev/null || true)\"; ",
        "case \"$bin:$real\" in ",
        "*Caskroom/claude-code*|*homebrew*claude*) brew upgrade --cask claude-code ;; ",
        "*node_modules/@anthropic-ai/claude-code*) npm install -g --no-fund --no-audit --progress=false @anthropic-ai/claude-code@latest ;; ",
        "*) claude update || curl -fsSL https://claude.ai/install.sh | bash ;; esac) || wisp_rc=1; fi; ",
        "if command -v codex >/dev/null 2>&1; then wisp_found=1; echo '==> Upgrading Codex CLI...'; ",
        "(bin=\"$(command -v codex)\"; real=\"$(readlink \"$bin\" 2>/dev/null || true)\"; ",
        "codex update || case \"$bin:$real\" in ",
        "*Caskroom/codex*) brew upgrade --cask codex ;; ",
        "*node_modules/@openai/codex*) npm install -g --no-fund --no-audit --progress=false @openai/codex@latest ;; ",
        "*) curl -fsSL https://chatgpt.com/codex/install.sh | CODEX_NON_INTERACTIVE=true sh ;; esac) || wisp_rc=1; fi; ",
        "if command -v agy >/dev/null 2>&1; then wisp_found=1; echo '==> Upgrading Antigravity CLI...'; ",
        "(bin=\"$(command -v agy)\"; real=\"$(readlink \"$bin\" 2>/dev/null || true)\"; ",
        "case \"$bin:$real\" in ",
        "*Caskroom/antigravity-cli*|*homebrew*antigravity*) brew upgrade --cask antigravity-cli ;; ",
        "*) agy update || curl -fsSL https://antigravity.google/cli/install.sh | bash ;; esac) || wisp_rc=1; fi; ",
        "if command -v pi >/dev/null 2>&1; then wisp_found=1; echo '==> Upgrading Pi Coding Agent...'; ",
        "(bin=\"$(command -v pi)\"; real=\"$(readlink \"$bin\" 2>/dev/null || true)\"; ",
        "case \"$bin:$real\" in ",
        "*node_modules/@mariozechner/pi-coding-agent*) npm uninstall -g @mariozechner/pi-coding-agent || true; npm install -g --ignore-scripts --no-fund --no-audit --progress=false @earendil-works/pi-coding-agent@latest ;; ",
        "*) pi update self || npm install -g --ignore-scripts --no-fund --no-audit --progress=false @earendil-works/pi-coding-agent@latest ;; esac) || wisp_rc=1; fi; ",
        "if command -v opencode >/dev/null 2>&1; then wisp_found=1; echo '==> Upgrading OpenCode (ACP)...'; ",
        "(bin=\"$(command -v opencode)\"; real=\"$(readlink \"$bin\" 2>/dev/null || true)\"; ",
        "case \"$bin:$real\" in ",
        "*Cellar/opencode*|*homebrew*opencode*) brew upgrade opencode || brew upgrade anomalyco/tap/opencode-v2 ;; ",
        "*node_modules/@opencode/cli*) npm install -g --no-fund --no-audit --progress=false @opencode/cli@latest ;; ",
        "*node_modules/opencode-ai*) npm install -g --no-fund --no-audit --progress=false opencode-ai@latest ;; ",
        "*) opencode upgrade || curl -fsSL https://opencode.ai/v2/install | bash ;; esac) || wisp_rc=1; fi; ",
        "if [ \"$wisp_found\" -eq 0 ]; then echo 'No upgradable coding agents found on PATH.'; fi; ",
        "exit \"$wisp_rc\""
    );

    match (driver, action) {
        ("claude", "install") => Some((
            "Install Claude Code",
            "curl -fsSL https://claude.ai/install.sh | bash",
        )),
        ("claude", "upgrade") => Some(("Upgrade Claude Code", CLAUDE_UPGRADE)),
        ("claude", "login") => Some((
            "Sign in to Claude Code",
            "export PATH=\"$HOME/.local/bin:$PATH\"; claude auth login",
        )),
        ("codex", "install") => Some(("Install / Repair Codex CLI", CODEX_INSTALL)),
        ("codex", "upgrade") => Some(("Upgrade Codex CLI", CODEX_UPGRADE)),
        ("codex", "login") => Some((
            "Sign in to Codex",
            "export PATH=\"$HOME/.local/bin:$PATH\"; codex login",
        )),
        ("antigravity", "install") => Some(("Install Antigravity CLI", ANTIGRAVITY_INSTALL)),
        ("antigravity", "upgrade") => Some(("Upgrade Antigravity CLI", ANTIGRAVITY_UPGRADE)),
        ("antigravity", "login") => Some(("Sign in to Antigravity", ANTIGRAVITY_LOGIN)),
        ("pi", "install") => Some(("Install Pi Coding Agent", PI_INSTALL)),
        ("pi", "upgrade") => Some(("Upgrade Pi Coding Agent", PI_UPGRADE)),
        ("pi", "login") => Some((
            "Configure Pi Coding Agent",
            "export PATH=\"$HOME/.local/bin:$PATH\"; pi",
        )),
        ("acp", "install") => Some(("Install OpenCode (ACP)", ACP_INSTALL)),
        ("acp", "upgrade") => Some(("Upgrade OpenCode (ACP)", ACP_UPGRADE)),
        ("all", "upgrade") => Some(("Upgrade All Installed Agents", ALL_UPGRADE)),
        _ => None,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ParsedSemver {
    major: u64,
    minor: u64,
    patch: u64,
    pre: Vec<PreIdent>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum PreIdent {
    Num(u64),
    Alpha(String),
}

impl Ord for PreIdent {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        match (self, other) {
            (PreIdent::Num(a), PreIdent::Num(b)) => a.cmp(b),
            (PreIdent::Num(_), PreIdent::Alpha(_)) => std::cmp::Ordering::Less,
            (PreIdent::Alpha(_), PreIdent::Num(_)) => std::cmp::Ordering::Greater,
            (PreIdent::Alpha(a), PreIdent::Alpha(b)) => a.cmp(b),
        }
    }
}

impl PartialOrd for PreIdent {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for ParsedSemver {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        (self.major, self.minor, self.patch)
            .cmp(&(other.major, other.minor, other.patch))
            .then_with(|| match (self.pre.is_empty(), other.pre.is_empty()) {
                (true, true) => std::cmp::Ordering::Equal,
                (true, false) => std::cmp::Ordering::Greater,
                (false, true) => std::cmp::Ordering::Less,
                (false, false) => self.pre.cmp(&other.pre),
            })
    }
}

impl PartialOrd for ParsedSemver {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

/// Extract a normalized semver token (e.g. `"0.173.0-alpha.4.1"` or `"2.1.108"`) from raw CLI
/// `--version` output such as `"codex-cli 0.118.0"` or `"2.1.108 (Claude Code)"`.
pub fn extract_semver_str(raw: &str) -> Option<String> {
    let parsed = parse_semver(raw)?;
    if parsed.pre.is_empty() {
        Some(format!("{}.{}.{}", parsed.major, parsed.minor, parsed.patch))
    } else {
        let pre = parsed
            .pre
            .iter()
            .map(|p| match p {
                PreIdent::Num(n) => n.to_string(),
                PreIdent::Alpha(s) => s.clone(),
            })
            .collect::<Vec<_>>()
            .join(".");
        Some(format!(
            "{}.{}.{}-{}",
            parsed.major, parsed.minor, parsed.patch, pre
        ))
    }
}

/// Returns `true` strictly when `latest` parses to a higher SemVer than `installed`.
pub fn is_newer_version(installed: &str, latest: &str) -> bool {
    match (parse_semver(installed), parse_semver(latest)) {
        (Some(cur), Some(lat)) => lat > cur,
        _ => false,
    }
}

fn parse_semver(raw: &str) -> Option<ParsedSemver> {
    for token in raw.split_whitespace() {
        let cleaned = token.trim_matches(|c: char| {
            matches!(c, '(' | ')' | '[' | ']' | ',' | ';' | ':' | '"' | '\'')
        });
        let candidate = cleaned
            .strip_prefix('v')
            .or_else(|| cleaned.strip_prefix('V'))
            .unwrap_or(cleaned);
        // Strip optional `+build` metadata
        let without_build = candidate.split('+').next().unwrap_or(candidate);
        let (core, pre_str) = match without_build.split_once('-') {
            Some((c, p)) => (c, Some(p)),
            None => (without_build, None),
        };
        let mut parts = core.split('.');
        let (Some(maj), Some(min), Some(pat), None) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        else {
            continue;
        };
        let (Ok(major), Ok(minor), Ok(patch)) = (
            maj.parse::<u64>(),
            min.parse::<u64>(),
            pat.parse::<u64>(),
        ) else {
            continue;
        };
        let pre = pre_str
            .filter(|p| !p.is_empty())
            .map(|p| {
                p.split('.')
                    .filter(|seg| !seg.is_empty())
                    .map(|seg| {
                        if let Ok(n) = seg.parse::<u64>() {
                            PreIdent::Num(n)
                        } else {
                            PreIdent::Alpha(seg.to_string())
                        }
                    })
                    .collect()
            })
            .unwrap_or_default();
        return Some(ParsedSemver {
            major,
            minor,
            patch,
            pre,
        });
    }
    None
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

/// Extract the first non-empty version line from a probe command's stdout, falling back to stderr
/// (some CLIs such as `pi 0.73+` print `--version` to stderr).
pub(crate) fn extract_probe_version(output: &std::process::Output) -> Option<String> {
    let from_stdout = String::from_utf8_lossy(&output.stdout)
        .lines()
        .map(str::trim)
        .find(|s| !s.is_empty())
        .map(String::from);
    if from_stdout.is_some() {
        return from_stdout;
    }
    String::from_utf8_lossy(&output.stderr)
        .lines()
        .map(str::trim)
        .find(|s| !s.is_empty())
        .map(String::from)
}

/// Run a short synchronous probe command (`--version`, `auth status`, etc.) with a hard timeout
/// so a stalled CLI can never block driver diagnostics.
pub(crate) fn run_probe_cmd(
    bin: &str,
    args: &[&str],
    timeout_ms: u64,
) -> Option<std::process::Output> {
    run_probe_cmd_env(bin, args, &[], timeout_ms)
}

pub(crate) fn run_probe_cmd_env(
    bin: &str,
    args: &[&str],
    envs: &[(&str, &str)],
    timeout_ms: u64,
) -> Option<std::process::Output> {
    let mut cmd = std::process::Command::new(bin);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for (k, v) in envs {
        cmd.env(k, v);
    }
    let mut child = cmd.spawn().ok()?;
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

/// Detect image MIME type from file header magic bytes or extension and base64-encode up to 15 MiB.
pub(crate) fn encode_image_attachment(path: &Path) -> Option<(String, String)> {
    use base64::Engine;
    const MAX_IMAGE_BYTES: u64 = 15 * 1024 * 1024;
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_IMAGE_BYTES {
        return None;
    }
    let bytes = std::fs::read(path).ok()?;
    let mime = image_mime_from_header(&bytes).or_else(|| image_mime_from_extension(path))?;
    let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
    Some((mime.to_string(), b64))
}

/// Inspect the first twelve bytes without trusting a supplied name or MIME type.
pub fn image_mime_from_header(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        return Some("image/png");
    }
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Some("image/jpeg");
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Some("image/gif");
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    None
}

fn image_mime_from_extension(path: &Path) -> Option<&'static str> {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("png") => Some("image/png"),
        Some("jpg" | "jpeg") => Some("image/jpeg"),
        Some("gif") => Some("image/gif"),
        Some("webp") => Some("image/webp"),
        _ => None,
    }
}

/// Map a harness tool name to a normalized Wisp `tool_kind` (`read`, `search`, `edit`, `execute`, `web`, `subagent`, `mcp`).
pub(crate) fn normalize_tool_kind(name: &str) -> Option<&'static str> {
    let lower = name.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return None;
    }
    if lower.starts_with("mcp__") || lower.contains('/') {
        return Some("mcp");
    }
    match lower.as_str() {
        "read" | "read_file" | "view" | "view_file" | "ls" | "list" | "list_dir" => Some("read"),
        "grep" | "ripgrep" | "search" | "grep_search" | "glob" | "find" | "find_by_name"
        | "toolsearch" => Some("search"),
        "edit" | "multiedit" | "write" | "write_file" | "notebookedit" | "filechange"
        | "apply_patch" => Some("edit"),
        "bash" | "commandexecution" | "execute" | "shell" | "run_command" => Some("execute"),
        "websearch" | "web_search" | "webfetch" | "web_fetch" | "fetch" => Some("web"),
        "agent" | "task" | "dispatch_agent" | "collabagenttoolcall" | "subagent" => {
            Some("subagent")
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn setup_command_allowlist_blocks_arbitrary_commands() {
        assert!(setup_command_for("claude", "install").is_some());
        assert!(setup_command_for("claude", "upgrade").is_some());
        assert!(setup_command_for("claude", "login").is_some());
        assert!(setup_command_for("codex", "install").is_some());
        assert!(setup_command_for("codex", "upgrade").is_some());
        assert!(setup_command_for("codex", "login").is_some());
        assert!(setup_command_for("antigravity", "install").is_some());
        assert!(setup_command_for("antigravity", "upgrade").is_some());
        assert!(setup_command_for("antigravity", "login").is_some());
        assert!(setup_command_for("pi", "install").is_some());
        assert!(setup_command_for("pi", "upgrade").is_some());
        assert!(setup_command_for("acp", "install").is_some());
        assert!(setup_command_for("acp", "upgrade").is_some());
        assert!(setup_command_for("all", "upgrade").is_some());

        assert!(setup_command_for("all", "install").is_none());
        assert!(setup_command_for("claude", "rm -rf /").is_none());
        assert!(setup_command_for("bash", "install").is_none());
        assert!(setup_command_for("mock", "install").is_none());
        assert!(setup_command_for("mock", "upgrade").is_none());

        // Guard against zsh read-only `$status` variable assignment across all setup scripts.
        for (drv, act) in [
            ("claude", "install"),
            ("claude", "upgrade"),
            ("codex", "install"),
            ("codex", "upgrade"),
            ("antigravity", "install"),
            ("antigravity", "upgrade"),
            ("antigravity", "login"),
            ("pi", "install"),
            ("pi", "upgrade"),
            ("acp", "install"),
            ("acp", "upgrade"),
            ("all", "upgrade"),
        ] {
            let (_, script) = setup_command_for(drv, act).expect("valid setup action");
            assert!(
                !script.contains("status="),
                "{drv}/{act} script must not assign to zsh read-only variable `status`"
            );
        }
    }

    #[test]
    fn semver_parsing_and_comparison_handle_real_cli_outputs() {
        assert_eq!(
            extract_semver_str("2.1.108 (Claude Code)").as_deref(),
            Some("2.1.108")
        );
        assert_eq!(
            extract_semver_str("codex-cli 0.118.0").as_deref(),
            Some("0.118.0")
        );
        assert_eq!(
            extract_semver_str("codex-cli 0.173.0-alpha.4.1").as_deref(),
            Some("0.173.0-alpha.4.1")
        );
        assert_eq!(extract_semver_str("v0.55.3+abc123").as_deref(), Some("0.55.3"));

        // Numeric patch ordering (2.1.108 > 2.1.9)
        assert!(is_newer_version("2.1.9 (Claude Code)", "2.1.108"));
        assert!(!is_newer_version("2.1.108 (Claude Code)", "2.1.9"));
        assert!(!is_newer_version("2.1.108 (Claude Code)", "2.1.108"));

        // Pre-release handling: newer alpha should NOT trigger downgrade to older stable
        assert!(!is_newer_version("codex-cli 0.173.0-alpha.4.1", "0.118.0"));
        assert!(is_newer_version("codex-cli 0.118.0-alpha.1", "0.118.0"));
        assert!(is_newer_version("codex-cli 0.118.0", "0.119.0"));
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
