use crate::teleport::{
    Tier1StateEnvelope, encode_pi_session_dir, find_file_recursive, home_dir, normalize_path_str,
    remap_workspace_in_jsonl,
};
use crate::{
    AgentDriver, DriverCapabilities, DriverDiagnostic, DriverEvent, DriverHandle,
    DriverModelCatalog, DriverStartContext, binary_in_path, encode_image_attachment,
    normalize_tool_kind, resolve_binary_path, run_probe_cmd,
};
use anyhow::{Context, Result, anyhow, bail};
use async_trait::async_trait;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{Mutex, mpsc};
use wisp_proto::{
    ApprovalDecision, CompactionPhase, DeltaChannel, DriverHealth, HarnessCommand,
    InteractivePromptKind, InteractiveQuestion, InteractiveQuestionOption, ModelOption, PromptMode,
    TokenUsage, ToolDeltaStream, new_turn_id,
};

/// Subprocess adapter driving Pi (`pi.dev`) via `pi --mode rpc` stdio JSON-RPC.
pub struct PiDriver {
    pub binary: String,
    /// Optional override for `PI_CODING_AGENT_DIR` (defaults to env or `~/.pi/agent`).
    pub config_dir: Option<PathBuf>,
}

impl Default for PiDriver {
    fn default() -> Self {
        Self {
            binary: std::env::var("WISP_PI_BIN").unwrap_or_else(|_| "pi".into()),
            config_dir: None,
        }
    }
}

impl PiDriver {
    fn effective_agent_dir(&self) -> PathBuf {
        if let Some(ref dir) = self.config_dir {
            return dir.clone();
        }
        std::env::var("PI_CODING_AGENT_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|_| home_dir().join(".pi").join("agent"))
    }

    fn resolved_binary(&self) -> String {
        if binary_in_path(&self.binary) {
            return self.binary.clone();
        }
        if self.binary == "pi" {
            let local_bin = home_dir().join(".local/bin/pi");
            if local_bin.is_file() {
                return local_bin.display().to_string();
            }
        }
        self.binary.clone()
    }

    fn build_catalog(&self) -> DriverModelCatalog {
        let thinking_levels = vec![
            "off".to_string(),
            "minimal".to_string(),
            "low".to_string(),
            "medium".to_string(),
            "high".to_string(),
            "xhigh".to_string(),
        ];

        let agent_dir = self.effective_agent_dir();
        let settings_json: Option<Value> = std::fs::read_to_string(agent_dir.join("settings.json"))
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok());
        let default_provider = settings_json
            .as_ref()
            .and_then(|v| v.get("defaultProvider"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);
        let default_model = settings_json
            .as_ref()
            .and_then(|v| v.get("defaultModel"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);
        let default_thinking = settings_json
            .as_ref()
            .and_then(|v| v.get("defaultThinkingLevel"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);
        let default_full = match (default_provider.as_deref(), default_model.as_deref()) {
            (Some(p), Some(m)) => Some(format!("{p}/{m}")),
            _ => None,
        };

        let mut models = Vec::new();
        // Load any custom provider/model definitions from `~/.pi/agent/models.json`
        if let Ok(raw) = std::fs::read_to_string(agent_dir.join("models.json")) {
            if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                if let Some(providers) = val.get("providers").and_then(Value::as_object) {
                    for (prov_name, prov_val) in providers {
                        if let Some(arr) = prov_val.get("models").and_then(Value::as_array) {
                            for m in arr {
                                let Some(mid) = m
                                    .get("id")
                                    .and_then(Value::as_str)
                                    .map(str::trim)
                                    .filter(|s| !s.is_empty())
                                else {
                                    continue;
                                };
                                let id = format!("{prov_name}/{mid}");
                                let name = m
                                    .get("name")
                                    .and_then(Value::as_str)
                                    .map(str::trim)
                                    .filter(|s| !s.is_empty())
                                    .unwrap_or(mid);
                                let reasoning = m
                                    .get("reasoning")
                                    .and_then(Value::as_bool)
                                    .unwrap_or(true);
                                let is_default = default_full.as_deref() == Some(id.as_str());
                                models.push(ModelOption {
                                    id,
                                    label: format!("{name} ({prov_name})"),
                                    description: Some("Configured in Pi models.json".into()),
                                    effort_levels: if reasoning {
                                        thinking_levels.clone()
                                    } else {
                                        vec!["off".into()]
                                    },
                                    default_effort: if reasoning {
                                        default_thinking.clone()
                                    } else {
                                        Some("off".into())
                                    },
                                    is_default,
                                });
                            }
                        }
                    }
                }
            }
        }

        if let Some(df) = default_full {
            if !models.iter().any(|m| m.id == df) {
                models.insert(
                    0,
                    ModelOption {
                        id: df.clone(),
                        label: df,
                        description: Some("Configured Pi default".into()),
                        effort_levels: thinking_levels.clone(),
                        default_effort: default_thinking,
                        is_default: true,
                    },
                );
            }
        }

        DriverModelCatalog {
            models,
            effort_levels: thinking_levels,
            permission_modes: Vec::new(),
            supports_custom_model: true,
            source: "configured",
            checked_at_ms: None,
        }
    }
}

struct PiHandle {
    intentional_shutdown: Arc<AtomicBool>,
    stdin: Arc<Mutex<ChildStdin>>,
    child: Arc<Mutex<Child>>,
    active_model: Arc<Mutex<Option<String>>>,
    active_effort: Arc<Mutex<Option<String>>>,
    pending_ui: Arc<Mutex<HashMap<String, String>>>,
}

impl PiHandle {
    async fn write_json(&self, val: &Value) -> Result<()> {
        let mut line = serde_json::to_string(val)?;
        line.push('\n');
        let mut stdin = self.stdin.lock().await;
        stdin.write_all(line.as_bytes()).await?;
        stdin.flush().await?;
        Ok(())
    }
}

fn extract_pi_ui_value(answers: &Value) -> String {
    if let Some(s) = answers.as_str() {
        return s.to_string();
    }
    if let Some(obj) = answers.as_object() {
        if let Some(v) = obj.get("value").and_then(Value::as_str) {
            return v.to_string();
        }
        if let Some(arr) = obj.get("value").and_then(Value::as_array) {
            if let Some(first) = arr.first().and_then(Value::as_str) {
                return first.to_string();
            }
        }
        for v in obj.values() {
            if let Some(s) = v.as_str() {
                return s.to_string();
            }
            if let Some(arr) = v.as_array() {
                if let Some(first) = arr.first().and_then(Value::as_str) {
                    return first.to_string();
                }
            }
        }
    }
    if let Some(arr) = answers.as_array() {
        if let Some(first) = arr.first().and_then(Value::as_str) {
            return first.to_string();
        }
    }
    String::new()
}

#[async_trait]
impl DriverHandle for PiHandle {
    async fn send_turn(
        &self,
        prompt: &str,
        mode: PromptMode,
        attachments: &[PathBuf],
    ) -> Result<()> {
        let mut frame = match mode {
            PromptMode::Steer => json!({
                "type": "steer",
                "message": prompt,
            }),
            PromptMode::FollowUp => json!({
                "type": "prompt",
                "message": prompt,
                "streamingBehavior": "followUp",
            }),
        };
        if !attachments.is_empty() {
            let mut images = Vec::new();
            for path in attachments {
                if let Some((mime, b64)) = encode_image_attachment(path) {
                    images.push(json!({
                        "type": "image",
                        "data": b64,
                        "mimeType": mime,
                    }));
                }
            }
            if !images.is_empty() {
                frame["images"] = Value::Array(images);
            }
        }
        self.write_json(&frame).await
    }

    async fn resolve_approval(
        &self,
        vendor_request_id: &str,
        decision: ApprovalDecision,
    ) -> Result<()> {
        let ui_method = self
            .pending_ui
            .lock()
            .await
            .remove(vendor_request_id)
            .unwrap_or_else(|| "confirm".to_string());

        let frame = match ui_method.as_str() {
            "select" | "input" | "editor" => match decision {
                ApprovalDecision::Submit { answers, .. } => json!({
                    "type": "extension_ui_response",
                    "id": vendor_request_id,
                    "value": extract_pi_ui_value(&answers),
                }),
                ApprovalDecision::AllowOnce | ApprovalDecision::AllowSession => json!({
                    "type": "extension_ui_response",
                    "id": vendor_request_id,
                    "value": "",
                }),
                ApprovalDecision::Deny { .. } => json!({
                    "type": "extension_ui_response",
                    "id": vendor_request_id,
                    "cancelled": true,
                }),
            },
            _ => {
                let confirmed = !matches!(decision, ApprovalDecision::Deny { .. });
                json!({
                    "type": "extension_ui_response",
                    "id": vendor_request_id,
                    "confirmed": confirmed,
                })
            }
        };
        self.write_json(&frame).await
    }

    async fn update_config(
        &self,
        model: Option<&str>,
        effort: Option<&str>,
        _permission_mode: Option<&str>,
    ) -> Result<bool> {
        let new_model = model.map(String::from);
        let new_effort = effort.map(String::from);

        let model_changed = {
            let mut m = self.active_model.lock().await;
            let changed = *m != new_model;
            *m = new_model.clone();
            changed
        };
        let effort_changed = {
            let mut e = self.active_effort.lock().await;
            let changed = *e != new_effort;
            *e = new_effort.clone();
            changed
        };

        if !model_changed && !effort_changed {
            return Ok(true);
        }

        let mut applied_live = true;
        if model_changed {
            if let Some((provider, model_id)) = new_model.as_deref().and_then(|s| s.split_once('/'))
            {
                let frame = json!({
                    "id": format!("mdl_{}", ulid::Ulid::new()),
                    "type": "set_model",
                    "provider": provider,
                    "modelId": model_id,
                });
                self.write_json(&frame).await?;
            } else {
                // Fuzzy pattern or reset to default -> recycle idle process so `--model` / default applies.
                applied_live = false;
            }
        }
        if effort_changed {
            if let Some(level) = new_effort.as_deref() {
                let frame = json!({
                    "id": format!("thk_{}", ulid::Ulid::new()),
                    "type": "set_thinking_level",
                    "level": level,
                });
                self.write_json(&frame).await?;
            } else {
                applied_live = false;
            }
        }

        Ok(applied_live)
    }

    async fn compact(&self, instructions: Option<&str>) -> Result<()> {
        let mut frame = json!({ "type": "compact" });
        if let Some(inst) = instructions.map(str::trim).filter(|s| !s.is_empty()) {
            frame["customInstructions"] = Value::String(inst.to_string());
        }
        self.write_json(&frame).await
    }

    async fn interrupt(&self) -> Result<()> {
        self.write_json(&json!({ "type": "abort" })).await
    }

    async fn shutdown(&self) -> Result<()> {
        let mut child = self.child.lock().await;
        // An idle CLI is stopped on hibernate, move and daemon shutdown.
        // Keep failures that happened before we asked the process to exit.
        if child.try_wait()?.is_none() {
            child.start_kill()?;
            self.intentional_shutdown.store(true, Ordering::Release);
            child.wait().await?;
        }
        Ok(())
    }
}

#[async_trait]
impl AgentDriver for PiDriver {
    fn supports_agent_steer(&self) -> bool {
        true
    }

    fn name(&self) -> &'static str {
        "pi"
    }

    fn capabilities(&self) -> DriverCapabilities {
        DriverCapabilities {
            description: "Pi coding agent (pi.dev) via `pi --mode rpc` (native steer, followUp, Tier-1 teleport)",
            structured_events: true,
            approvals: true,
            mid_turn_steer: true,
            native_teleport: true,
            supports_compaction: true,
            supports_images: true,
        }
    }

    fn is_available(&self) -> bool {
        binary_in_path(&self.resolved_binary())
    }

    fn refresh_catalog(&self) -> Option<DriverModelCatalog> {
        Some(self.build_catalog())
    }

    async fn discover_catalog(&self) -> Option<DriverModelCatalog> {
        let mut command = Command::new(self.resolved_binary());
        command
            .args([
                "--mode",
                "rpc",
                "--no-session",
                "--no-extensions",
                "--no-skills",
                "--no-themes",
                "--no-prompt-templates",
            ])
            .env("PI_CODING_AGENT_DIR", self.effective_agent_dir());
        let data = crate::catalog::query(command, crate::catalog::Request::Pi).await?;
        let mut catalog = self.build_catalog();
        let mut discovered = Vec::<ModelOption>::new();
        for row in data.as_array()? {
            let (Some(provider), Some(model)) = (row["provider"].as_str(), row["id"].as_str())
            else {
                continue;
            };
            let id = format!("{provider}/{model}");
            if discovered.iter().any(|m| m.id == id) {
                continue;
            }
            let configured = catalog.models.iter().find(|m| m.id == id);
            let levels = if row["reasoning"] == true {
                catalog.effort_levels.clone()
            } else {
                vec![]
            };
            let name = row["name"].as_str().unwrap_or(model);
            discovered.push(ModelOption {
                id,
                label: format!("{name} ({provider})"),
                description: None,
                is_default: configured.is_some_and(|m| m.is_default),
                default_effort: configured
                    .and_then(|m| m.default_effort.clone())
                    .filter(|e| levels.contains(e)),
                effort_levels: levels,
            });
        }
        if discovered.is_empty() {
            return None;
        }
        catalog.models = discovered;
        Some(catalog)
    }

    fn diagnose(&self) -> DriverDiagnostic {
        let install_cmd = Some(
            "npm install -g --ignore-scripts @earendil-works/pi-coding-agent@latest".to_string(),
        );
        let upgrade_cmd = Some("pi update self".to_string());
        let login_cmd = Some("pi".to_string());
        let bin = self.resolved_binary();
        let Some(path) = resolve_binary_path(&bin) else {
            return DriverDiagnostic {
                available: false,
                health: DriverHealth::NotInstalled,
                version: None,
                binary_path: None,
                status_detail: Some("Pi CLI not found on PATH".into()),
                install_command: install_cmd,
                upgrade_command: upgrade_cmd,
                login_command: login_cmd,
                catalog: self.build_catalog(),
            };
        };
        let path_str = path.display().to_string();
        // Node.js cold startup right after npm upgrade can take >2s on small VMs; allow 4s.
        let ver_out = run_probe_cmd(&path_str, &["--version"], 4000);
        let version = ver_out
            .as_ref()
            .filter(|o| o.status.success())
            .and_then(crate::extract_probe_version);
        let ok = ver_out.as_ref().map(|o| o.status.success()).unwrap_or(false);
        if !ok {
            return DriverDiagnostic {
                available: false,
                health: DriverHealth::Broken,
                version: None,
                binary_path: Some(path_str),
                status_detail: Some("`pi --version` failed".into()),
                install_command: install_cmd,
                upgrade_command: upgrade_cmd,
                login_command: login_cmd,
                catalog: self.build_catalog(),
            };
        }
        let has_auth = self.effective_agent_dir().join("auth.json").is_file()
            || ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "OPENROUTER_API_KEY"]
                .iter()
                .any(|k| std::env::var(k).map(|v| !v.trim().is_empty()).unwrap_or(false));
        let catalog = self.build_catalog();
        DriverDiagnostic {
            available: true,
            health: if has_auth {
                DriverHealth::Ready
            } else {
                DriverHealth::NeedsAuth
            },
            version,
            binary_path: Some(path_str),
            status_detail: Some(if has_auth {
                "Ready".into()
            } else {
                "Installed — run `pi` to configure provider auth".into()
            }),
            install_command: install_cmd,
            upgrade_command: upgrade_cmd,
            login_command: login_cmd,
            catalog,
        }
    }

    async fn start(
        &self,
        ctx: DriverStartContext,
    ) -> Result<(Box<dyn DriverHandle>, mpsc::Receiver<DriverEvent>)> {
        let bin = self.resolved_binary();
        let mut cmd = Command::new(&bin);
        cmd.envs(&ctx.variables);
        cmd.current_dir(&ctx.workspace_path)
            .args(["--mode", "rpc"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        if let Some(ref cfg_dir) = self.config_dir {
            cmd.env("PI_CODING_AGENT_DIR", cfg_dir);
        }
        if let Some(native_id) = &ctx.native_session_id {
            cmd.args(["--session", native_id]);
        }
        if let Some(model) = ctx.model.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            cmd.args(["--model", model]);
        }
        if let Some(effort) = ctx.effort.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            cmd.args(["--thinking", effort]);
        }
        if let Some(mcp) = &ctx.mcp {
            cmd.env("WISP_MCP_CONFIG", &mcp.config_file_path)
                .env("WISP_SESSION_ID", &mcp.session_id)
                .env("WISP_DAEMON_URL", &mcp.daemon_url)
                .env("WISP_MCP_TOKEN", &mcp.token);
        }

        let mut child = cmd.spawn().with_context(|| {
            format!(
                "spawning Pi CLI '{}' (is `pi` installed on PATH?)",
                self.binary
            )
        })?;

        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| anyhow!("failed to open pi stdin"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| anyhow!("failed to open pi stdout"))?;
        let stderr = child.stderr.take();

        let stderr_tail = stderr
            .map(|s| crate::process::spawn_stderr_tail(s, 16))
            .unwrap_or_else(|| Arc::new(Mutex::new(Vec::new())));

        let child_arc = Arc::new(Mutex::new(child));
        let stdin_arc = Arc::new(Mutex::new(stdin));
        let pending_ui: Arc<Mutex<HashMap<String, String>>> = Arc::new(Mutex::new(HashMap::new()));
        let intentional_shutdown = Arc::new(AtomicBool::new(false));
        let handle = PiHandle {
            intentional_shutdown: Arc::clone(&intentional_shutdown),
            stdin: Arc::clone(&stdin_arc),
            child: Arc::clone(&child_arc),
            active_model: Arc::new(Mutex::new(ctx.model)),
            active_effort: Arc::new(Mutex::new(ctx.effort)),
            pending_ui: Arc::clone(&pending_ui),
        };

        // Query initial state immediately so Pi reports its `sessionFile` / `sessionId`
        // for durable NativeSessionBound tracking and Tier-1 teleport, plus slash commands.
        let _ = handle.write_json(&json!({ "type": "get_state" })).await;
        let _ = handle.write_json(&json!({ "type": "get_commands" })).await;

        let (event_tx, event_rx) = mpsc::channel(256);

        let tx_out = event_tx.clone();
        let stdin_out = Arc::clone(&stdin_arc);
        let ui_out = Arc::clone(&pending_ui);
        tokio::spawn(async move {
            let mut reader = BufReader::new(stdout).lines();
            let mut active_turn = new_turn_id();
            let mut acc_usage = TokenUsage::default();
            let mut has_usage = false;
            let mut last_stop_reason: Option<String> = None;
            let mut last_context_window: Option<u64> = None;
            let mut saw_compaction_event = false;

            while let Ok(Some(line)) = reader.next_line().await {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
                    continue;
                };
                match val.get("type").and_then(Value::as_str).unwrap_or("") {
                    "response" => {
                        let cmd = val.get("command").and_then(Value::as_str).unwrap_or("");
                        let ok = val.get("success").and_then(Value::as_bool).unwrap_or(false);
                        if !ok {
                            // Ignore unsupported optional discovery queries on older Pi versions
                            if !matches!(cmd, "get_state" | "get_commands" | "get_session_stats") {
                                let err_msg = val
                                    .get("error")
                                    .and_then(Value::as_str)
                                    .unwrap_or("Pi RPC command failed");
                                let _ = tx_out
                                    .send(DriverEvent::Error {
                                        message: format!("pi `{cmd}` failed: {err_msg}"),
                                    })
                                    .await;
                            }
                            continue;
                        }
                        match cmd {
                            "get_state" => {
                                if let Some(data) = val.get("data") {
                                    if let Some(cw) = data
                                        .pointer("/model/contextWindow")
                                        .and_then(Value::as_u64)
                                    {
                                        last_context_window = Some(cw);
                                    }
                                    let native_id = data
                                        .get("sessionFile")
                                        .and_then(Value::as_str)
                                        .or_else(|| data.get("sessionId").and_then(Value::as_str));
                                    if let Some(nid) = native_id {
                                        let _ = tx_out
                                            .send(DriverEvent::NativeSessionBound {
                                                native_id: nid.to_string(),
                                            })
                                            .await;
                                    }
                                }
                            }
                            "get_commands" => {
                                if let Some(arr) =
                                    val.pointer("/data/commands").and_then(Value::as_array)
                                {
                                    let commands: Vec<HarnessCommand> = arr
                                        .iter()
                                        .filter_map(|c| {
                                            let name = c
                                                .get("name")
                                                .and_then(Value::as_str)?
                                                .trim()
                                                .trim_start_matches('/')
                                                .to_string();
                                            if name.is_empty() {
                                                return None;
                                            }
                                            let description = c
                                                .get("description")
                                                .and_then(Value::as_str)
                                                .map(str::trim)
                                                .filter(|s| !s.is_empty())
                                                .map(String::from);
                                            let argument_hint = c
                                                .get("argumentHint")
                                                .or_else(|| c.get("argument_hint"))
                                                .and_then(Value::as_str)
                                                .map(str::trim)
                                                .filter(|s| !s.is_empty())
                                                .map(String::from);
                                            Some(HarnessCommand {
                                                name,
                                                description,
                                                argument_hint,
                                            })
                                        })
                                        .collect();
                                    if !commands.is_empty() {
                                        let _ = tx_out
                                            .send(DriverEvent::CommandsUpdated { commands })
                                            .await;
                                    }
                                }
                            }
                            "get_session_stats" => {
                                if let Some(data) = val.get("data") {
                                    let ctx_tokens = data
                                        .pointer("/contextUsage/tokens")
                                        .and_then(Value::as_u64);
                                    let ctx_window = data
                                        .pointer("/contextUsage/contextWindow")
                                        .and_then(Value::as_u64)
                                        .or(last_context_window);
                                    if let Some(cw) = ctx_window {
                                        last_context_window = Some(cw);
                                    }
                                    let input_tokens = data
                                        .pointer("/tokens/input")
                                        .and_then(Value::as_u64)
                                        .unwrap_or(0);
                                    let output_tokens = data
                                        .pointer("/tokens/output")
                                        .and_then(Value::as_u64)
                                        .unwrap_or(0);
                                    let cache_read_tokens = data
                                        .pointer("/tokens/cacheRead")
                                        .and_then(Value::as_u64)
                                        .filter(|&v| v > 0);
                                    let cache_creation_tokens = data
                                        .pointer("/tokens/cacheWrite")
                                        .and_then(Value::as_u64)
                                        .filter(|&v| v > 0);
                                    let cost_usd = data.get("cost").and_then(Value::as_f64);
                                    if ctx_tokens.is_some()
                                        || ctx_window.is_some()
                                        || input_tokens > 0
                                    {
                                        let _ = tx_out
                                            .send(DriverEvent::ContextUsageUpdated {
                                                usage: TokenUsage {
                                                    input_tokens,
                                                    output_tokens,
                                                    cache_read_tokens,
                                                    cache_creation_tokens,
                                                    reasoning_tokens: None,
                                                    context_tokens: ctx_tokens,
                                                    context_window: ctx_window,
                                                    cost_usd,
                                                },
                                            })
                                            .await;
                                    }
                                }
                            }
                            "compact" => {
                                if !saw_compaction_event {
                                    if let Some(data) = val.get("data") {
                                        let _ = tx_out
                                            .send(DriverEvent::CompactionEvent {
                                                phase: CompactionPhase::Completed,
                                                trigger: Some("manual".into()),
                                                tokens_before: data
                                                    .get("tokensBefore")
                                                    .and_then(Value::as_u64),
                                                tokens_after: data
                                                    .get("tokensAfter")
                                                    .and_then(Value::as_u64),
                                                summary: data
                                                    .get("summary")
                                                    .and_then(Value::as_str)
                                                    .map(String::from),
                                            })
                                            .await;
                                    }
                                }
                                saw_compaction_event = false;
                            }
                            _ => {}
                        }
                    }
                    "message_update" => {
                        if let Some(ev) = val.get("assistantMessageEvent") {
                            let sub = ev.get("type").and_then(Value::as_str).unwrap_or("");
                            if sub == "text_delta" {
                                if let Some(delta) = ev.get("delta").and_then(Value::as_str) {
                                    let _ = tx_out
                                        .send(DriverEvent::MessageDelta {
                                            turn_id: active_turn.clone(),
                                            channel: DeltaChannel::Assistant,
                                            text: delta.to_string(),
                                            parent_call_id: None,
                                            raw: None,
                                        })
                                        .await;
                                }
                            } else if sub == "thinking_delta" {
                                if let Some(delta) = ev.get("delta").and_then(Value::as_str) {
                                    let _ = tx_out
                                        .send(DriverEvent::MessageDelta {
                                            turn_id: active_turn.clone(),
                                            channel: DeltaChannel::Reasoning,
                                            text: delta.to_string(),
                                            parent_call_id: None,
                                            raw: None,
                                        })
                                        .await;
                                }
                            }
                        }
                    }
                    "message_end" => {
                        if let Some(msg) = val.get("message") {
                            if let Some(sr) = msg.get("stopReason").and_then(Value::as_str) {
                                last_stop_reason = Some(sr.to_string());
                            }
                            if let Some(u) = parse_pi_usage(msg.get("usage"), last_context_window) {
                                accumulate_pi_usage(&mut acc_usage, &u);
                                has_usage = true;
                                let _ = tx_out
                                    .send(DriverEvent::ContextUsageUpdated { usage: u })
                                    .await;
                            }
                        }
                    }
                    "turn_end" => {
                        // Do NOT emit TurnCompleted on `turn_end` — Pi emits `turn_end` after each
                        // LLM/tool round inside a prompt, and `agent_end` when the whole prompt finishes.
                        if let Some(msg) = val.get("message") {
                            if let Some(sr) = msg.get("stopReason").and_then(Value::as_str) {
                                last_stop_reason = Some(sr.to_string());
                            }
                            if !has_usage {
                                if let Some(u) =
                                    parse_pi_usage(msg.get("usage"), last_context_window)
                                {
                                    accumulate_pi_usage(&mut acc_usage, &u);
                                    has_usage = true;
                                }
                            }
                        }
                    }
                    "tool_execution_start" => {
                        let call_id = val
                            .get("toolCallId")
                            .and_then(Value::as_str)
                            .unwrap_or("call")
                            .to_string();
                        let name = val
                            .get("toolName")
                            .and_then(Value::as_str)
                            .unwrap_or("tool")
                            .to_string();
                        let tool_kind = normalize_tool_kind(&name).map(String::from);
                        let input = val.get("args").cloned().unwrap_or(Value::Null);
                        let _ = tx_out
                            .send(DriverEvent::ToolCallStarted {
                                call_id,
                                name,
                                input,
                                parent_call_id: None,
                                tool_kind,
                                raw: Some(val.clone()),
                            })
                            .await;
                    }
                    "tool_execution_update" => {
                        let call_id = val
                            .get("toolCallId")
                            .and_then(Value::as_str)
                            .unwrap_or("call")
                            .to_string();
                        if let Some(delta) = extract_pi_partial_output(val.get("partialResult")) {
                            let _ = tx_out
                                .send(DriverEvent::ToolCallDelta {
                                    call_id,
                                    stream: ToolDeltaStream::Output,
                                    chunk: delta,
                                    replace: true,
                                })
                                .await;
                        }
                    }
                    "tool_execution_end" => {
                        let call_id = val
                            .get("toolCallId")
                            .and_then(Value::as_str)
                            .unwrap_or("call")
                            .to_string();
                        let output = val.get("result").cloned().unwrap_or(Value::Null);
                        let is_error = val
                            .get("isError")
                            .and_then(Value::as_bool)
                            .unwrap_or(false);
                        let _ = tx_out
                            .send(DriverEvent::ToolCallOutput {
                                call_id,
                                output,
                                is_error,
                                parent_call_id: None,
                                raw: Some(val.clone()),
                            })
                            .await;
                    }
                    "extension_ui_request" => {
                        let method = val.get("method").and_then(Value::as_str).unwrap_or("");
                        let req_id = val
                            .get("id")
                            .and_then(Value::as_str)
                            .unwrap_or("pi_ui")
                            .to_string();
                        match method {
                            "confirm" => {
                                ui_out.lock().await.insert(req_id.clone(), "confirm".into());
                                let summary = val
                                    .get("message")
                                    .or_else(|| val.get("title"))
                                    .and_then(Value::as_str)
                                    .unwrap_or("Pi extension requests confirmation")
                                    .to_string();
                                let _ = tx_out
                                    .send(DriverEvent::ApprovalRequested {
                                        vendor_request_id: req_id,
                                        tool: "pi_confirm".into(),
                                        summary,
                                        args: val.clone(),
                                        prompt_kind: Some(InteractivePromptKind::ToolPermission),
                                    })
                                    .await;
                            }
                            "select" => {
                                ui_out.lock().await.insert(req_id.clone(), "select".into());
                                let title = val
                                    .get("title")
                                    .and_then(Value::as_str)
                                    .unwrap_or("Select an option")
                                    .to_string();
                                let options: Vec<InteractiveQuestionOption> = val
                                    .get("options")
                                    .and_then(Value::as_array)
                                    .map(|arr| {
                                        arr.iter()
                                            .filter_map(|o| {
                                                if let Some(s) = o.as_str() {
                                                    return Some(InteractiveQuestionOption {
                                                        label: s.to_string(),
                                                        description: None,
                                                    });
                                                }
                                                let label = o
                                                    .get("label")
                                                    .or_else(|| o.get("value"))
                                                    .and_then(Value::as_str)?
                                                    .to_string();
                                                let description = o
                                                    .get("description")
                                                    .and_then(Value::as_str)
                                                    .map(String::from);
                                                Some(InteractiveQuestionOption {
                                                    label,
                                                    description,
                                                })
                                            })
                                            .collect()
                                    })
                                    .unwrap_or_default();
                                let _ = tx_out
                                    .send(DriverEvent::ApprovalRequested {
                                        vendor_request_id: req_id,
                                        tool: "pi_select".into(),
                                        summary: title.clone(),
                                        args: val.clone(),
                                        prompt_kind: Some(InteractivePromptKind::Questions {
                                            questions: vec![InteractiveQuestion {
                                                id: "value".into(),
                                                header: Some("Selection".into()),
                                                prompt: title,
                                                options,
                                                multi_select: false,
                                                allow_other: false,
                                            }],
                                        }),
                                    })
                                    .await;
                            }
                            "input" | "editor" => {
                                ui_out
                                    .lock()
                                    .await
                                    .insert(req_id.clone(), method.to_string());
                                let title = val
                                    .get("title")
                                    .and_then(Value::as_str)
                                    .unwrap_or("Input required")
                                    .to_string();
                                let mut prop = json!({
                                    "type": "string",
                                    "title": title,
                                });
                                if let Some(ph) = val.get("placeholder").and_then(Value::as_str) {
                                    prop["description"] = Value::String(ph.to_string());
                                }
                                if let Some(pf) = val.get("prefill").and_then(Value::as_str) {
                                    prop["default"] = Value::String(pf.to_string());
                                }
                                if method == "editor" {
                                    prop["format"] = Value::String("textarea".into());
                                }
                                let schema = json!({
                                    "type": "object",
                                    "properties": { "value": prop },
                                    "required": ["value"],
                                });
                                let _ = tx_out
                                    .send(DriverEvent::ApprovalRequested {
                                        vendor_request_id: req_id,
                                        tool: format!("pi_{method}"),
                                        summary: title.clone(),
                                        args: val.clone(),
                                        prompt_kind: Some(InteractivePromptKind::Form {
                                            title: Some(title),
                                            schema,
                                        }),
                                    })
                                    .await;
                            }
                            "notify" | "setStatus" => {
                                let category = val
                                    .get("notifyType")
                                    .and_then(Value::as_str)
                                    .unwrap_or("info")
                                    .to_string();
                                let body = val
                                    .get("message")
                                    .or_else(|| val.get("statusText"))
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .trim()
                                    .to_string();
                                if !body.is_empty() {
                                    let _ = tx_out
                                        .send(DriverEvent::SystemNotice {
                                            category,
                                            title: None,
                                            body,
                                        })
                                        .await;
                                }
                            }
                            _ => {
                                // Safely cancel unknown blocking UI requests that carry an id so Pi doesn't hang.
                                if val.get("id").is_some() {
                                    let cancel = json!({
                                        "type": "extension_ui_response",
                                        "id": req_id,
                                        "cancelled": true,
                                    });
                                    if let Ok(mut out) = serde_json::to_string(&cancel) {
                                        out.push('\n');
                                        let mut s = stdin_out.lock().await;
                                        let _ = s.write_all(out.as_bytes()).await;
                                        let _ = s.flush().await;
                                    }
                                }
                            }
                        }
                    }
                    "compaction_start" | "auto_compaction_start" => {
                        saw_compaction_event = true;
                        let trigger = if val.get("type").and_then(Value::as_str)
                            == Some("auto_compaction_start")
                        {
                            "auto"
                        } else {
                            "manual"
                        };
                        let _ = tx_out
                            .send(DriverEvent::CompactionEvent {
                                phase: CompactionPhase::Started,
                                trigger: Some(trigger.into()),
                                tokens_before: val.get("tokensBefore").and_then(Value::as_u64),
                                tokens_after: None,
                                summary: val
                                    .get("reason")
                                    .and_then(Value::as_str)
                                    .map(String::from),
                            })
                            .await;
                    }
                    "compaction_end" | "auto_compaction_end" => {
                        saw_compaction_event = true;
                        let trigger = if val.get("type").and_then(Value::as_str)
                            == Some("auto_compaction_end")
                        {
                            "auto"
                        } else {
                            "manual"
                        };
                        let aborted = val
                            .get("aborted")
                            .and_then(Value::as_bool)
                            .unwrap_or(false);
                        let err_msg = val
                            .get("errorMessage")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(String::from);
                        let phase = if aborted || err_msg.is_some() {
                            CompactionPhase::Failed
                        } else {
                            CompactionPhase::Completed
                        };
                        let res = val.get("result");
                        let _ = tx_out
                            .send(DriverEvent::CompactionEvent {
                                phase,
                                trigger: Some(trigger.into()),
                                tokens_before: res
                                    .and_then(|r| r.get("tokensBefore"))
                                    .and_then(Value::as_u64),
                                tokens_after: res
                                    .and_then(|r| r.get("tokensAfter"))
                                    .and_then(Value::as_u64),
                                summary: err_msg.or_else(|| {
                                    res.and_then(|r| r.get("summary"))
                                        .and_then(Value::as_str)
                                        .map(String::from)
                                }),
                            })
                            .await;
                    }
                    "auto_retry_start" => {
                        let attempt = val.get("attempt").and_then(Value::as_u64).unwrap_or(1);
                        let max = val.get("maxAttempts").and_then(Value::as_u64).unwrap_or(3);
                        let err = val
                            .get("errorMessage")
                            .and_then(Value::as_str)
                            .unwrap_or("rate limited");
                        let _ = tx_out
                            .send(DriverEvent::RateLimitNotice {
                                status: "retrying".into(),
                                message: Some(format!("Retrying ({attempt}/{max}): {err}")),
                                resets_at_ms: None,
                                utilization: None,
                            })
                            .await;
                    }
                    "auto_retry_end" => {
                        if val.get("success").and_then(Value::as_bool) == Some(false) {
                            let err = val
                                .get("finalError")
                                .and_then(Value::as_str)
                                .unwrap_or("auto-retry exhausted");
                            let _ = tx_out
                                .send(DriverEvent::RateLimitNotice {
                                    status: "rejected".into(),
                                    message: Some(err.to_string()),
                                    resets_at_ms: None,
                                    utilization: None,
                                })
                                .await;
                        }
                    }
                    "agent_end" => {
                        if !has_usage {
                            if let Some(msgs) = val.get("messages").and_then(Value::as_array) {
                                for m in msgs {
                                    if let Some(sr) = m.get("stopReason").and_then(Value::as_str) {
                                        last_stop_reason = Some(sr.to_string());
                                    }
                                    if let Some(u) =
                                        parse_pi_usage(m.get("usage"), last_context_window)
                                    {
                                        accumulate_pi_usage(&mut acc_usage, &u);
                                        has_usage = true;
                                    }
                                }
                            }
                        }
                        let stop_reason = last_stop_reason
                            .take()
                            .map(|s| if s == "stop" { "end_turn".into() } else { s })
                            .unwrap_or_else(|| "end_turn".into());
                        let usage = if has_usage {
                            Some(std::mem::take(&mut acc_usage))
                        } else {
                            None
                        };
                        has_usage = false;
                        let _ = tx_out
                            .send(DriverEvent::TurnCompleted {
                                turn_id: active_turn.clone(),
                                usage,
                                stop_reason,
                                raw: Some(val.clone()),
                            })
                            .await;
                        active_turn = new_turn_id();

                        // Refresh exact context usage/window after the turn completes.
                        if let Ok(mut out) =
                            serde_json::to_string(&json!({ "type": "get_session_stats" }))
                        {
                            out.push('\n');
                            if let Ok(mut s) = stdin_out.try_lock() {
                                let _ = s.write_all(out.as_bytes()).await;
                                let _ = s.flush().await;
                            }
                        }
                    }
                    _ => {}
                }
            }

            let (err_opt, reason) =
                crate::process::reap_child_exit(&child_arc, &stderr_tail, "pi").await;
            if let Some(message) = err_opt
                && !intentional_shutdown.load(Ordering::Acquire)
            {
                let _ = tx_out.send(DriverEvent::Error { message }).await;
            }
            let _ = tx_out.send(DriverEvent::Exited { reason }).await;
        });

        Ok((Box::new(handle), event_rx))
    }

    async fn export_native_state(
        &self,
        native_id: &str,
        workspace_path: &Path,
    ) -> Result<Option<Vec<u8>>> {
        let direct = PathBuf::from(native_id);
        let found = if direct.is_file() {
            Some(direct)
        } else {
            let sessions_dir = self.effective_agent_dir().join("sessions");
            find_file_recursive(&sessions_dir, &|p| {
                p.file_name()
                    .and_then(|n| n.to_str())
                    .map(|n| n.ends_with(".jsonl") && n.contains(native_id))
                    .unwrap_or(false)
            })
        };

        let Some(path) = found else {
            return Ok(None);
        };
        let filename = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("session.jsonl")
            .to_string();
        let jsonl = std::fs::read_to_string(&path)
            .with_context(|| format!("reading Pi session file {}", path.display()))?;
        let env = Tier1StateEnvelope {
            version: 1,
            driver: "pi".into(),
            native_id: native_id.to_string(),
            filename,
            old_workspace: normalize_path_str(workspace_path),
            jsonl,
        };
        Ok(Some(env.encode()?))
    }

    async fn import_native_state(
        &self,
        data: &[u8],
        old_workspace: &Path,
        new_workspace: &Path,
    ) -> Result<String> {
        let env = Tier1StateEnvelope::decode(data)?;
        if env.driver != "pi" {
            bail!("expected pi Tier-1 state envelope, got '{}'", env.driver);
        }
        let safe_name = crate::process::validate_safe_filename(&env.filename)?;
        let remapped = remap_workspace_in_jsonl(&env.jsonl, old_workspace, new_workspace);
        let target_dir = self
            .effective_agent_dir()
            .join("sessions")
            .join(encode_pi_session_dir(new_workspace));
        std::fs::create_dir_all(&target_dir)?;
        let target_file = target_dir.join(safe_name);
        std::fs::write(&target_file, remapped)
            .with_context(|| format!("writing remapped Pi session {}", target_file.display()))?;
        Ok(target_file.display().to_string())
    }
}

fn parse_pi_usage(val: Option<&Value>, context_window: Option<u64>) -> Option<TokenUsage> {
    let u = val?;
    if !u.is_object() {
        return None;
    }
    let input_tokens = u
        .get("input")
        .or_else(|| u.get("input_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let output_tokens = u
        .get("output")
        .or_else(|| u.get("output_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let cache_read_tokens = u
        .get("cacheRead")
        .or_else(|| u.get("cache_read_tokens"))
        .and_then(Value::as_u64)
        .filter(|&v| v > 0);
    let cache_creation_tokens = u
        .get("cacheWrite")
        .or_else(|| u.get("cache_creation_tokens"))
        .and_then(Value::as_u64)
        .filter(|&v| v > 0);
    let cost_usd = u
        .pointer("/cost/total")
        .or_else(|| u.get("cost_usd"))
        .and_then(Value::as_f64);
    let total_tokens = u
        .get("totalTokens")
        .and_then(Value::as_u64)
        .or_else(|| {
            let sum = input_tokens
                + cache_read_tokens.unwrap_or(0)
                + cache_creation_tokens.unwrap_or(0);
            (sum > 0).then_some(sum)
        });
    if input_tokens == 0
        && output_tokens == 0
        && cache_read_tokens.is_none()
        && cache_creation_tokens.is_none()
        && cost_usd.is_none()
    {
        return None;
    }
    Some(TokenUsage {
        input_tokens,
        output_tokens,
        cache_read_tokens,
        cache_creation_tokens,
        reasoning_tokens: None,
        context_tokens: total_tokens,
        context_window,
        cost_usd,
    })
}

fn accumulate_pi_usage(acc: &mut TokenUsage, add: &TokenUsage) {
    acc.input_tokens = acc.input_tokens.saturating_add(add.input_tokens);
    acc.output_tokens = acc.output_tokens.saturating_add(add.output_tokens);
    if let Some(cr) = add.cache_read_tokens {
        acc.cache_read_tokens = Some(acc.cache_read_tokens.unwrap_or(0).saturating_add(cr));
    }
    if let Some(cc) = add.cache_creation_tokens {
        acc.cache_creation_tokens = Some(acc.cache_creation_tokens.unwrap_or(0).saturating_add(cc));
    }
    if let Some(ct) = add.context_tokens {
        acc.context_tokens = Some(ct);
    }
    if let Some(cw) = add.context_window {
        acc.context_window = Some(cw);
    }
    if let Some(c) = add.cost_usd {
        acc.cost_usd = Some(acc.cost_usd.unwrap_or(0.0) + c);
    }
}

fn extract_pi_partial_output(partial: Option<&Value>) -> Option<String> {
    let p = partial?;
    if let Some(s) = p.as_str() {
        return (!s.is_empty()).then(|| s.to_string());
    }
    if let Some(arr) = p.get("content").and_then(Value::as_array) {
        let mut parts = Vec::new();
        for item in arr {
            if let Some(t) = item.get("text").and_then(Value::as_str) {
                if !t.is_empty() {
                    parts.push(t);
                }
            }
        }
        if !parts.is_empty() {
            return Some(parts.join("\n"));
        }
    }
    if let Some(t) = p.get("text").and_then(Value::as_str) {
        if !t.is_empty() {
            return Some(t.to_string());
        }
    }
    None
}
