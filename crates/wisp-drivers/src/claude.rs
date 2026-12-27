use crate::teleport::{
    Tier1StateEnvelope, encode_claude_project_dir, find_file_recursive, home_dir,
    normalize_path_str, remap_workspace_in_jsonl,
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
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{Mutex, mpsc, oneshot};
use wisp_proto::{
    ApprovalDecision, CompactionPhase, DeltaChannel, DriverHealth, HarnessCommand,
    InteractivePromptKind, InteractiveQuestion, InteractiveQuestionOption, ModelOption, PlanItem,
    PlanItemStatus, PromptMode, TokenUsage, ToolDeltaStream, new_turn_id,
};

/// Subprocess adapter driving Claude Code via bidirectional NDJSON (`stream-json`).
pub struct ClaudeCodeDriver {
    pub binary: String,
    /// Optional override for Claude config dir (defaults to `CLAUDE_CONFIG_DIR` or `~/.claude`).
    pub config_dir: Option<PathBuf>,
}

impl Default for ClaudeCodeDriver {
    fn default() -> Self {
        let binary = if let Ok(explicit) = std::env::var("WISP_CLAUDE_BIN") {
            explicit
        } else if binary_in_path("claude") {
            "claude".into()
        } else {
            let local_bin = home_dir().join(".local/bin/claude");
            if local_bin.is_file() {
                local_bin.display().to_string()
            } else {
                "claude".into()
            }
        };
        Self {
            binary,
            config_dir: None,
        }
    }
}

impl ClaudeCodeDriver {
    fn effective_config_dir(&self) -> PathBuf {
        if let Some(ref dir) = self.config_dir {
            return dir.clone();
        }
        std::env::var("CLAUDE_CONFIG_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|_| home_dir().join(".claude"))
    }

    fn resolved_binary(&self) -> String {
        if binary_in_path(&self.binary) {
            return self.binary.clone();
        }
        if self.binary == "claude" {
            let local_bin = home_dir().join(".local/bin/claude");
            if local_bin.is_file() {
                return local_bin.display().to_string();
            }
        }
        self.binary.clone()
    }

    fn build_catalog(&self) -> DriverModelCatalog {
        self.catalog(None)
    }

    fn catalog(&self, rows: Option<&[Value]>) -> DriverModelCatalog {
        let settings: Value = std::fs::read(self.effective_config_dir().join("settings.json"))
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        let configured = settings["model"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let effort = settings["effortLevel"].as_str().map(str::trim);
        let allowed = settings["availableModels"].as_array();
        let permitted = |id: &str| {
            allowed.is_none_or(|items| {
                items.iter().any(|item| {
                    let Some(alias) = item.as_str() else {
                        return false;
                    };
                    alias == id
                        || (matches!(alias, "opus" | "sonnet" | "haiku" | "fable")
                            && id.starts_with(&format!("claude-{alias}-")))
                })
            })
        };
        let mut models = Vec::<ModelOption>::new();
        let mut default_levels = Vec::<String>::new();
        let mut add =
            |id: &str, label: String, description: Option<String>, levels: Vec<String>| {
                if id.is_empty() || !permitted(id) || models.iter().any(|m| m.id == id) {
                    return;
                }
                let default_effort = effort
                    .filter(|e| levels.iter().any(|l| l == e))
                    .map(str::to_owned);
                models.push(ModelOption {
                    id: id.to_owned(),
                    label,
                    description,
                    effort_levels: levels,
                    default_effort,
                    is_default: configured == Some(id),
                });
            };
        if let Some(rows) = rows {
            for row in rows {
                let Some(id) = row["value"].as_str().map(str::trim) else {
                    continue;
                };
                let levels = if row["supportsEffort"] == false {
                    Vec::new()
                } else {
                    row["supportedEffortLevels"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect()
                };
                if id == "default" {
                    default_levels = levels;
                    continue;
                }
                let name = row["displayName"].as_str().unwrap_or(id);
                let label = if matches!(name, "Opus" | "Sonnet" | "Haiku" | "Fable") {
                    format!("Claude {name}")
                } else {
                    name.to_owned()
                };
                add(
                    id,
                    label,
                    row["description"].as_str().map(str::to_owned),
                    levels,
                );
            }
        } else {
            // Stable aliases follow the provider's current model versions. Avoid
            // presenting context-window and planning shortcuts as other models.
            default_levels = ["low", "medium", "high", "xhigh", "max"]
                .map(String::from)
                .to_vec();
            for (id, label) in [
                ("opus", "Claude Opus"),
                ("sonnet", "Claude Sonnet"),
                ("fable", "Claude Fable"),
                ("haiku", "Claude Haiku"),
            ] {
                add(id, label.into(), None, Vec::new());
            }
            for value in allowed.into_iter().flatten().filter_map(Value::as_str) {
                add(
                    value,
                    value.into(),
                    Some("Allowed by Claude settings".into()),
                    Vec::new(),
                );
            }
        }
        if rows.is_none()
            && let Some(id) = configured.filter(|id| *id != "default")
        {
            add(
                id,
                id.into(),
                Some("Configured in Claude settings".into()),
                Vec::new(),
            );
        }
        DriverModelCatalog {
            models,
            effort_levels: default_levels,
            permission_modes: claude_permission_modes(),
            supports_custom_model: allowed.is_none(),
            source: if rows.is_some() { "cli" } else { "fallback" },
            checked_at_ms: None,
        }
    }
}

fn claude_permission_modes() -> Vec<String> {
    vec![
        "ask".to_string(),
        "accept_edits".to_string(),
        "auto".to_string(),
        "bypass".to_string(),
        "plan".to_string(),
    ]
}

/// Map a unified Wisp `permission_mode` to Claude Code CLI `(mode_arg, needs_allow_dangerously_flag)`.
fn map_claude_permission_mode(mode: &str) -> (&str, bool) {
    match mode.trim().to_ascii_lowercase().as_str() {
        "ask" | "manual" => ("manual", false),
        "accept_edits" | "acceptedits" => ("acceptEdits", false),
        "auto" => ("auto", false),
        "bypass" | "full_access" | "bypasspermissions" | "no_restrictions" => {
            ("bypassPermissions", true)
        }
        "plan" => ("plan", false),
        "dont_ask" | "dontask" => ("dontAsk", false),
        _ => (mode.trim(), false),
    }
}

struct PendingClaudePermission {
    tool_name: String,
    input: Value,
    permission_suggestions: Option<Vec<Value>>,
}

type ModelReplies = Arc<Mutex<HashMap<String, (String, oneshot::Sender<Result<()>>)>>>;

struct ClaudeHandle {
    model_replies: ModelReplies,
    stdin: Arc<Mutex<ChildStdin>>,
    child: Arc<Mutex<Child>>,
    pending_permissions: Arc<Mutex<HashMap<String, PendingClaudePermission>>>,
    active_model: Arc<Mutex<Option<String>>>,
    active_effort: Arc<Mutex<Option<String>>>,
    active_permission_mode: Arc<Mutex<Option<String>>>,
    pending_manual_compact: Arc<AtomicBool>,
    intentional_shutdown: Arc<AtomicBool>,
}

#[async_trait]
impl DriverHandle for ClaudeHandle {
    async fn send_turn(
        &self,
        prompt: &str,
        _mode: PromptMode,
        attachments: &[PathBuf],
    ) -> Result<()> {
        let mut content = Vec::new();
        for path in attachments {
            if let Some((mime, b64)) = encode_image_attachment(path) {
                content.push(json!({
                    "type": "image",
                    "source": {
                        "type": "base64",
                        "media_type": mime,
                        "data": b64,
                    }
                }));
            }
        }
        content.push(json!({ "type": "text", "text": prompt }));
        let frame = json!({
            "type": "user",
            "message": {
                "role": "user",
                "content": content,
            }
        });
        let mut line = serde_json::to_string(&frame)?;
        line.push('\n');
        let mut stdin = self.stdin.lock().await;
        stdin
            .write_all(line.as_bytes())
            .await
            .context("writing user prompt frame to claude stdin")?;
        stdin.flush().await?;
        Ok(())
    }

    async fn resolve_approval(
        &self,
        vendor_request_id: &str,
        decision: ApprovalDecision,
    ) -> Result<()> {
        let pending = self
            .pending_permissions
            .lock()
            .await
            .remove(vendor_request_id);

        let response_body = match decision {
            ApprovalDecision::AllowOnce => {
                let updated_input = pending
                    .map(|p| p.input)
                    .filter(|v| v.is_object())
                    .unwrap_or_else(|| json!({}));
                json!({
                    "behavior": "allow",
                    "updatedInput": updated_input,
                })
            }
            ApprovalDecision::AllowSession => {
                let (updated_input, suggestions) = match pending {
                    Some(p) => (
                        if p.input.is_object() {
                            p.input
                        } else {
                            json!({})
                        },
                        p.permission_suggestions,
                    ),
                    None => (json!({}), None),
                };
                let mut body = json!({
                    "behavior": "allow",
                    "updatedInput": updated_input,
                });
                if let Some(suggestions) = suggestions {
                    if !suggestions.is_empty() {
                        let session_scoped: Vec<Value> = suggestions
                            .into_iter()
                            .map(|mut s| {
                                if let Some(obj) = s.as_object_mut() {
                                    obj.insert(
                                        "destination".into(),
                                        Value::String("session".into()),
                                    );
                                }
                                s
                            })
                            .collect();
                        body["updatedPermissions"] = Value::Array(session_scoped);
                    }
                }
                body
            }
            ApprovalDecision::Submit {
                answers,
                persist_session,
            } => {
                let (tool_name, mut updated_input, suggestions) = match pending {
                    Some(p) => (
                        p.tool_name,
                        if p.input.is_object() {
                            p.input
                        } else {
                            json!({})
                        },
                        p.permission_suggestions,
                    ),
                    None => (String::new(), json!({}), None),
                };
                if tool_name == "AskUserQuestion" {
                    if let Some(obj) = updated_input.as_object_mut() {
                        obj.insert("answers".into(), answers);
                    }
                } else if let (Some(dst), Some(src)) =
                    (updated_input.as_object_mut(), answers.as_object())
                {
                    for (k, v) in src {
                        dst.insert(k.clone(), v.clone());
                    }
                }
                let mut body = json!({
                    "behavior": "allow",
                    "updatedInput": updated_input,
                });
                if persist_session {
                    if let Some(suggestions) = suggestions {
                        if !suggestions.is_empty() {
                            let session_scoped: Vec<Value> = suggestions
                                .into_iter()
                                .map(|mut s| {
                                    if let Some(obj) = s.as_object_mut() {
                                        obj.insert(
                                            "destination".into(),
                                            Value::String("session".into()),
                                        );
                                    }
                                    s
                                })
                                .collect();
                            body["updatedPermissions"] = Value::Array(session_scoped);
                        }
                    }
                }
                body
            }
            ApprovalDecision::Deny { reason } => {
                let message = reason
                    .filter(|r| !r.trim().is_empty())
                    .unwrap_or_else(|| "Denied by operator".into());
                json!({
                    "behavior": "deny",
                    "message": message,
                })
            }
        };

        let frame = json!({
            "type": "control_response",
            "response": {
                "subtype": "success",
                "request_id": vendor_request_id,
                "response": response_body,
            }
        });
        let mut line = serde_json::to_string(&frame)?;
        line.push('\n');
        let mut stdin = self.stdin.lock().await;
        stdin.write_all(line.as_bytes()).await?;
        stdin.flush().await?;
        Ok(())
    }

    async fn update_config(
        &self,
        model: Option<&str>,
        effort: Option<&str>,
        permission_mode: Option<&str>,
    ) -> Result<bool> {
        // A new --effort or --permission-mode must apply at startup. Never
        // mutate the old process while changing multiple settings together.
        if self.active_effort.lock().await.as_deref() != effort
            || self.active_permission_mode.lock().await.as_deref() != permission_mode
        {
            return Ok(false);
        }
        let mut active = self.active_model.lock().await;
        if active.as_deref() == model {
            return Ok(true);
        }
        let Some(model) = model else {
            return Ok(false);
        };
        let id = format!("mdl_{}", ulid::Ulid::new());
        let frame = json!({
            "type":"control_request", "request_id": id,
            "request":{"subtype":"set_model","model":model}
        });
        let (sender, reply) = oneshot::channel();
        self.model_replies
            .lock()
            .await
            .insert(id.clone(), (model.to_owned(), sender));
        let response = tokio::time::timeout(Duration::from_secs(3), async {
            let mut stdin = self.stdin.lock().await;
            stdin.write_all(format!("{frame}\n").as_bytes()).await?;
            stdin.flush().await?;
            drop(stdin);
            reply.await.context("Claude closed during model change")?
        })
        .await;
        self.model_replies.lock().await.remove(&id);
        response.context(
            "Claude did not confirm the model change. The previous model is still selected.",
        )??;
        *active = Some(model.into());
        Ok(true)
    }

    async fn compact(&self, instructions: Option<&str>) -> Result<()> {
        self.pending_manual_compact.store(true, Ordering::Relaxed);
        let cmd = match instructions.map(str::trim).filter(|s| !s.is_empty()) {
            Some(inst) => format!("/compact {inst}"),
            None => "/compact".to_string(),
        };
        if let Err(err) = self.send_turn(&cmd, PromptMode::FollowUp, &[]).await {
            self.pending_manual_compact.store(false, Ordering::Relaxed);
            return Err(err);
        }
        Ok(())
    }

    async fn interrupt(&self) -> Result<()> {
        let frame = json!({
            "type": "control_request",
            "request_id": format!("int_{}", ulid::Ulid::new()),
            "request": { "subtype": "interrupt" }
        });
        let mut line = serde_json::to_string(&frame)?;
        line.push('\n');
        let mut stdin = self.stdin.lock().await;
        stdin.write_all(line.as_bytes()).await?;
        stdin.flush().await?;
        Ok(())
    }

    async fn shutdown(&self) -> Result<()> {
        self.intentional_shutdown.store(true, Ordering::Relaxed);
        let mut child = self.child.lock().await;
        let _ = child.kill().await;
        Ok(())
    }
}

#[async_trait]
impl AgentDriver for ClaudeCodeDriver {
    fn name(&self) -> &'static str {
        "claude"
    }

    fn capabilities(&self) -> DriverCapabilities {
        DriverCapabilities {
            description: "Claude Code CLI via headless bidirectional stream-json (--resume + Tier-1 teleport)",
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
        // Safe mode retains account and model policies, without project hooks,
        // third-party tools, installed plugins, or extra MCP servers at startup.
        let mut cmd = Command::new(self.resolved_binary());
        cmd.args([
            "--safe-mode",
            "--setting-sources",
            "user",
            "--no-session-persistence",
            "--strict-mcp-config",
            "-p",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--verbose",
        ])
        .env("CLAUDE_CONFIG_DIR", self.effective_config_dir())
        .env("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1")
        .env("DISABLE_AUTOUPDATER", "1");
        let rows = crate::catalog::query(cmd, crate::catalog::Request::Claude).await?;
        let rows = rows.as_array()?;
        Some(self.catalog(Some(rows)))
    }

    fn diagnose(&self) -> DriverDiagnostic {
        let install_cmd = Some("curl -fsSL https://claude.ai/install.sh | bash".to_string());
        let upgrade_cmd = Some("claude update || curl -fsSL https://claude.ai/install.sh | bash".to_string());
        let login_cmd = Some("claude auth login".to_string());
        let catalog = self.build_catalog();
        let bin = self.resolved_binary();
        let Some(path) = resolve_binary_path(&bin) else {
            return DriverDiagnostic {
                available: false,
                health: DriverHealth::NotInstalled,
                version: None,
                binary_path: None,
                status_detail: Some("Claude Code CLI not found on PATH or ~/.local/bin".into()),
                install_command: install_cmd,
                upgrade_command: upgrade_cmd,
                login_command: login_cmd,
                catalog,
            };
        };
        let path_str = path.display().to_string();
        let Some(ver_out) = run_probe_cmd(&path_str, &["--version"], 2000) else {
            return DriverDiagnostic {
                available: false,
                health: DriverHealth::Broken,
                version: None,
                binary_path: Some(path_str),
                status_detail: Some("`claude --version` timed out or could not execute".into()),
                install_command: install_cmd,
                upgrade_command: upgrade_cmd,
                login_command: login_cmd,
                catalog,
            };
        };
        if !ver_out.status.success() {
            let err = String::from_utf8_lossy(&ver_out.stderr).trim().to_string();
            return DriverDiagnostic {
                available: false,
                health: DriverHealth::Broken,
                version: None,
                binary_path: Some(path_str),
                status_detail: Some(if err.is_empty() {
                    "`claude --version` exited with error".into()
                } else {
                    err.lines().next().unwrap_or(&err).to_string()
                }),
                install_command: install_cmd,
                upgrade_command: upgrade_cmd,
                login_command: login_cmd,
                catalog,
            };
        }
        let version = crate::extract_probe_version(&ver_out);

        // Fast env/file auth check, corroborated with `claude auth status`
        let has_env_auth = [
            "ANTHROPIC_API_KEY",
            "ANTHROPIC_AUTH_TOKEN",
            "CLAUDE_CODE_USE_BEDROCK",
            "CLAUDE_CODE_USE_VERTEX",
            "CLAUDE_CODE_USE_FOUNDRY",
        ]
        .iter()
        .any(|k| std::env::var(k).map(|v| !v.trim().is_empty()).unwrap_or(false));

        let (logged_in, detail) = if let Some(auth_out) =
            run_probe_cmd(&path_str, &["auth", "status"], 2000)
        {
            let text = String::from_utf8_lossy(&auth_out.stdout);
            if let Ok(v) = serde_json::from_str::<Value>(text.trim()) {
                let ok = v.get("loggedIn").and_then(Value::as_bool).unwrap_or(false);
                let provider = v
                    .get("apiProvider")
                    .and_then(Value::as_str)
                    .or_else(|| v.get("authMethod").and_then(Value::as_str));
                if ok {
                    (
                        true,
                        provider
                            .map(|p| format!("Authenticated ({p})"))
                            .unwrap_or_else(|| "Authenticated".into()),
                    )
                } else if has_env_auth {
                    (true, "Authenticated via environment variables".into())
                } else {
                    (false, "Installed, but not signed in yet".into())
                }
            } else if has_env_auth || self.effective_config_dir().join(".credentials.json").is_file() {
                (true, "Credentials detected".into())
            } else {
                (true, "CLI ready".into())
            }
        } else if has_env_auth
            || self.effective_config_dir().join(".credentials.json").is_file()
            || home_dir().join(".claude.json").is_file()
        {
            (true, "Credentials detected".into())
        } else {
            (false, "Installed — sign in with `claude auth login`".into())
        };

        DriverDiagnostic {
            available: true,
            health: if logged_in {
                DriverHealth::Ready
            } else {
                DriverHealth::NeedsAuth
            },
            version,
            binary_path: Some(path_str),
            status_detail: Some(detail),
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
        self.start_with_workspaces(ctx, Vec::new()).await
    }

    async fn start_with_workspaces(
        &self,
        ctx: DriverStartContext,
        additional: Vec<PathBuf>,
    ) -> Result<(Box<dyn DriverHandle>, mpsc::Receiver<DriverEvent>)> {
        let bin = self.resolved_binary();
        let mut cmd = Command::new(&bin);
        cmd.envs(&ctx.variables);
        cmd.current_dir(&ctx.workspace_path)
            .args([
                "-p",
                "--input-format",
                "stream-json",
                "--output-format",
                "stream-json",
                "--verbose",
                "--include-partial-messages",
                "--permission-prompt-tool",
                "stdio",
            ])
            .env_remove("CLAUDECODE")
            .env_remove("CLAUDE_CODE_ENTRYPOINT")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        if let Some(ref cfg_dir) = self.config_dir {
            cmd.env("CLAUDE_CONFIG_DIR", cfg_dir);
        }
        if !additional.is_empty() {
            cmd.arg("--add-dir").args(&additional);
        }
        if let Some(native_id) = &ctx.native_session_id {
            cmd.args(["--resume", native_id]);
        }
        if let Some(model) = ctx.model.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            cmd.args(["--model", model]);
        }
        if let Some(effort) = ctx.effort.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            cmd.args(["--effort", effort]);
        }
        if let Some(perm_mode) = ctx
            .permission_mode
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let (cli_mode, allow_dangerous) = map_claude_permission_mode(perm_mode);
            if allow_dangerous {
                cmd.arg("--allow-dangerously-skip-permissions");
            }
            cmd.args(["--permission-mode", cli_mode]);
        }
        if let Some(mcp) = &ctx.mcp {
            cmd.args(["--mcp-config", &mcp.config_file_path.to_string_lossy()]);
            cmd.env("WISP_SESSION_ID", &mcp.session_id)
                .env("WISP_DAEMON_URL", &mcp.daemon_url)
                .env("WISP_MCP_TOKEN", &mcp.token);
        }

        let mut child = cmd.spawn().with_context(|| {
            format!(
                "spawning Claude Code CLI '{}' (is `claude` installed on PATH?)",
                self.binary
            )
        })?;

        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| anyhow!("failed to open claude stdin"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| anyhow!("failed to open claude stdout"))?;
        let stderr = child.stderr.take();

        let (event_tx, event_rx) = mpsc::channel(256);
        let child = Arc::new(Mutex::new(child));
        let pending_permissions = Arc::new(Mutex::new(HashMap::new()));
        let stderr_tail: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let emitted_error = Arc::new(AtomicBool::new(false));
        let pending_manual_compact = Arc::new(AtomicBool::new(false));
        let intentional_shutdown = Arc::new(AtomicBool::new(false));

        if let Some(stderr) = stderr {
            let err_tx = event_tx.clone();
            let tail_ref = Arc::clone(&stderr_tail);
            let emitted_ref = Arc::clone(&emitted_error);
            tokio::spawn(async move {
                let mut reader = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = reader.next_line().await {
                    let trimmed = line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    {
                        let mut tail = tail_ref.lock().await;
                        if tail.len() >= 20 {
                            tail.remove(0);
                        }
                        tail.push(trimmed.to_string());
                    }
                    if looks_like_error_line(trimmed) {
                        tracing::warn!(driver = "claude", stderr = trimmed, "claude stderr");
                        emitted_ref.store(true, Ordering::Relaxed);
                        let _ = err_tx
                            .send(DriverEvent::Error {
                                message: format!("claude stderr: {trimmed}"),
                            })
                            .await;
                    } else {
                        tracing::debug!(driver = "claude", stderr = trimmed, "claude stderr");
                    }
                }
            });
        }

        let tx_out = event_tx.clone();
        let child_out = Arc::clone(&child);
        let perms_out = Arc::clone(&pending_permissions);
        let model_replies: ModelReplies = Default::default();
        let replies_out = Arc::clone(&model_replies);
        let tail_out = Arc::clone(&stderr_tail);
        let emitted_out = Arc::clone(&emitted_error);
        let compact_flag_out = Arc::clone(&pending_manual_compact);
        let shutdown_out = Arc::clone(&intentional_shutdown);
        tokio::spawn(async move {
            let mut reader = BufReader::new(stdout).lines();
            let mut state = ClaudeParseState::new();

            while let Ok(Some(line)) = reader.next_line().await {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
                    continue;
                };
                if val["type"] == "control_response"
                    && let Some(id) = val.pointer("/response/request_id").and_then(Value::as_str)
                    && let Some((requested, waiter)) = replies_out.lock().await.remove(id)
                {
                    let result = if val["response"]["subtype"] == "success" {
                        Ok(())
                    } else {
                        Err(anyhow!(
                            "Claude rejected the model change: {}",
                            val["response"]["error"]
                                .as_str()
                                .unwrap_or("model unavailable")
                        ))
                    };
                    let accepted = result.is_ok();
                    if waiter.send(result).is_ok() && accepted {
                        let reported = val
                            .pointer("/response/response/model")
                            .and_then(Value::as_str);
                        let _ = tx_out.try_send(DriverEvent::SystemNotice {
                            category: "model".into(),
                            title: Some(
                                if reported.is_some() {
                                    "Claude reported"
                                } else {
                                    "Claude accepted"
                                }
                                .into(),
                            ),
                            body: reported.unwrap_or(&requested).into(),
                        });
                    }
                    continue;
                }
                parse_claude_frame(
                    &val,
                    &mut state,
                    &perms_out,
                    &emitted_out,
                    &compact_flag_out,
                    &tx_out,
                )
                .await;
            }

            let exit_status = tokio::time::timeout(Duration::from_millis(300), async {
                let mut c = child_out.lock().await;
                c.wait().await.ok()
            })
            .await
            .ok()
            .flatten();

            let reason = match exit_status {
                Some(status) if !status.success() => {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    let code_desc = status
                        .code()
                        .map(|c| format!("exit code {c}"))
                        .unwrap_or_else(|| format!("status {status}"));
                    if !emitted_out.load(Ordering::Relaxed)
                        && !shutdown_out.load(Ordering::Relaxed)
                    {
                        let tail = tail_out.lock().await;
                        let msg = if tail.is_empty() {
                            format!("claude exited unexpectedly ({code_desc})")
                        } else {
                            format!("claude exited ({code_desc}): {}", tail.join(" | "))
                        };
                        let _ = tx_out.send(DriverEvent::Error { message: msg }).await;
                    }
                    format!("stdout_closed ({code_desc})")
                }
                _ => "stdout_closed".into(),
            };

            let _ = tx_out.send(DriverEvent::Exited { reason }).await;
        });

        Ok((
            Box::new(ClaudeHandle {
                model_replies,
                stdin: Arc::new(Mutex::new(stdin)),
                child,
                pending_permissions,
                active_model: Arc::new(Mutex::new(ctx.model)),
                active_effort: Arc::new(Mutex::new(ctx.effort)),
                active_permission_mode: Arc::new(Mutex::new(ctx.permission_mode)),
                pending_manual_compact,
                intentional_shutdown,
            }),
            event_rx,
        ))
    }

    async fn export_native_state(
        &self,
        native_id: &str,
        workspace_path: &Path,
    ) -> Result<Option<Vec<u8>>> {
        let projects_dir = self.effective_config_dir().join("projects");
        let expected_file = format!("{native_id}.jsonl");
        let primary = projects_dir
            .join(encode_claude_project_dir(workspace_path))
            .join(&expected_file);

        let found = if primary.is_file() {
            Some(primary)
        } else {
            find_file_recursive(&projects_dir, &|p| {
                p.file_name().and_then(|n| n.to_str()) == Some(expected_file.as_str())
            })
        };

        let Some(path) = found else {
            return Ok(None);
        };
        let jsonl = std::fs::read_to_string(&path)
            .with_context(|| format!("reading Claude native session {}", path.display()))?;
        let env = Tier1StateEnvelope {
            version: 1,
            driver: "claude".into(),
            native_id: native_id.to_string(),
            filename: expected_file,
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
        if env.driver != "claude" {
            bail!("expected claude Tier-1 state envelope, got '{}'", env.driver);
        }
        let safe_id = crate::process::validate_safe_filename(&env.native_id)?;
        let remapped = remap_workspace_in_jsonl(&env.jsonl, old_workspace, new_workspace);
        let target_dir = self
            .effective_config_dir()
            .join("projects")
            .join(encode_claude_project_dir(new_workspace));
        std::fs::create_dir_all(&target_dir)?;
        let target_file = target_dir.join(format!("{safe_id}.jsonl"));
        std::fs::write(&target_file, remapped)
            .with_context(|| format!("writing remapped Claude session {}", target_file.display()))?;
        Ok(safe_id.to_string())
    }
}

struct ClaudeParseState {
    active_turn: String,
    saw_stream_deltas: bool,
    saw_thinking_deltas: bool,
    bound_session_id: Option<String>,
    known_context_window: Option<u64>,
    last_context_tokens: Option<u64>,
    task_items: Vec<PlanItem>,
    next_task_seq: u64,
}

impl ClaudeParseState {
    fn new() -> Self {
        Self {
            active_turn: new_turn_id(),
            saw_stream_deltas: false,
            saw_thinking_deltas: false,
            bound_session_id: None,
            known_context_window: None,
            last_context_tokens: None,
            task_items: Vec::new(),
            next_task_seq: 1,
        }
    }
}

async fn parse_claude_frame(
    val: &Value,
    state: &mut ClaudeParseState,
    pending_permissions: &Arc<Mutex<HashMap<String, PendingClaudePermission>>>,
    emitted_error: &Arc<AtomicBool>,
    pending_manual_compact: &Arc<AtomicBool>,
    tx: &mpsc::Sender<DriverEvent>,
) {
    let kind = val.get("type").and_then(Value::as_str).unwrap_or("");
    let parent_call_id = val
        .get("parent_tool_use_id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(String::from);

    match kind {
        "system" => {
            if let Some(sid) = val.get("session_id").and_then(Value::as_str) {
                if state.bound_session_id.as_deref() != Some(sid) {
                    state.bound_session_id = Some(sid.to_string());
                    let _ = tx
                        .send(DriverEvent::NativeSessionBound {
                            native_id: sid.to_string(),
                        })
                        .await;
                }
            }
            let subtype = val.get("subtype").and_then(Value::as_str).unwrap_or("");
            match subtype {
                "init" => {
                    if let Some(model) = val.get("model").and_then(Value::as_str) {
                        let _ = tx
                            .send(DriverEvent::SystemNotice {
                                category: "model".into(),
                                title: Some("Claude reported".into()),
                                body: model.into(),
                            })
                            .await;
                        if state.known_context_window.is_none() {
                            state.known_context_window = Some(infer_claude_context_window(model));
                        }
                    }
                    let mut cmds = Vec::new();
                    for key in ["slash_commands", "skills"] {
                        if let Some(arr) = val.get(key).and_then(Value::as_array) {
                            for item in arr {
                                let name = item
                                    .as_str()
                                    .or_else(|| item.get("name").and_then(Value::as_str))
                                    .map(|s| s.trim().trim_start_matches('/'))
                                    .filter(|s| !s.is_empty());
                                if let Some(n) = name {
                                    if !cmds.iter().any(|c: &HarnessCommand| c.name == n) {
                                        cmds.push(HarnessCommand {
                                            name: n.to_string(),
                                            description: item
                                                .get("description")
                                                .and_then(Value::as_str)
                                                .map(String::from),
                                            argument_hint: item
                                                .get("argument_hint")
                                                .or_else(|| item.get("argumentHint"))
                                                .and_then(Value::as_str)
                                                .map(String::from),
                                        });
                                    }
                                }
                            }
                        }
                    }
                    if !cmds.is_empty() {
                        let _ = tx.send(DriverEvent::CommandsUpdated { commands: cmds }).await;
                    }
                }
                "status" => {
                    if val.get("status").and_then(Value::as_str) == Some("compacting") {
                        let trigger = if pending_manual_compact.load(Ordering::Relaxed) {
                            "manual"
                        } else {
                            "auto"
                        };
                        let _ = tx
                            .send(DriverEvent::CompactionEvent {
                                phase: CompactionPhase::Started,
                                trigger: Some(trigger.into()),
                                tokens_before: state.last_context_tokens,
                                tokens_after: None,
                                summary: None,
                            })
                            .await;
                    }
                }
                "compact_boundary" => {
                    let was_manual = pending_manual_compact.swap(false, Ordering::Relaxed);
                    let meta = val.get("compact_metadata").unwrap_or(&Value::Null);
                    let trigger = meta
                        .get("trigger")
                        .and_then(Value::as_str)
                        .map(String::from)
                        .or_else(|| Some(if was_manual { "manual" } else { "auto" }.into()));
                    let tokens_before = meta
                        .get("pre_tokens")
                        .or_else(|| meta.get("tokens_before"))
                        .and_then(Value::as_u64)
                        .or(state.last_context_tokens);
                    let tokens_after = meta
                        .get("post_tokens")
                        .or_else(|| meta.get("tokens_after"))
                        .and_then(Value::as_u64);
                    let summary = meta
                        .get("summary")
                        .or_else(|| val.get("summary"))
                        .and_then(Value::as_str)
                        .map(String::from);
                    if let Some(after) = tokens_after {
                        state.last_context_tokens = Some(after);
                    }
                    let _ = tx
                        .send(DriverEvent::CompactionEvent {
                            phase: CompactionPhase::Completed,
                            trigger,
                            tokens_before,
                            tokens_after,
                            summary,
                        })
                        .await;
                    if let Some(after) = tokens_after {
                        let _ = tx
                            .send(DriverEvent::ContextUsageUpdated {
                                usage: TokenUsage {
                                    input_tokens: 0,
                                    output_tokens: 0,
                                    cache_read_tokens: None,
                                    cache_creation_tokens: None,
                                    reasoning_tokens: None,
                                    context_tokens: Some(after),
                                    context_window: state.known_context_window,
                                    cost_usd: None,
                                },
                            })
                            .await;
                    }
                }
                "hook_response" => {
                    let out = val
                        .get("stdout")
                        .or_else(|| val.get("stderr"))
                        .or_else(|| val.get("output"))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty());
                    if let Some(body) = out {
                        let title = val
                            .get("hook_name")
                            .or_else(|| val.get("hook_event"))
                            .and_then(Value::as_str)
                            .map(String::from);
                        let _ = tx
                            .send(DriverEvent::SystemNotice {
                                category: "hook".into(),
                                title,
                                body: body.to_string(),
                            })
                            .await;
                    }
                }
                "task_notification" => {
                    let summary = val
                        .get("summary")
                        .or_else(|| val.get("result"))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty());
                    if let Some(body) = summary {
                        let _ = tx
                            .send(DriverEvent::SystemNotice {
                                category: "task".into(),
                                title: val
                                    .get("status")
                                    .and_then(Value::as_str)
                                    .map(|s| format!("Background task {s}")),
                                body: body.to_string(),
                            })
                            .await;
                    }
                }
                _ => {}
            }
        }
        "stream_event" => {
            if let Some(ev) = val.get("event") {
                match ev.get("type").and_then(Value::as_str).unwrap_or("") {
                    "message_start" => {
                        state.saw_stream_deltas = false;
                        state.saw_thinking_deltas = false;
                        if let Some(model) = ev.pointer("/message/model").and_then(Value::as_str) {
                            if state.known_context_window.is_none() {
                                state.known_context_window =
                                    Some(infer_claude_context_window(model));
                            }
                        }
                    }
                    "content_block_delta" => {
                        if let Some(delta) = ev.get("delta") {
                            let dt = delta.get("type").and_then(Value::as_str).unwrap_or("");
                            if dt == "text_delta" {
                                if let Some(text) = delta.get("text").and_then(Value::as_str) {
                                    state.saw_stream_deltas = true;
                                    let _ = tx
                                        .send(DriverEvent::MessageDelta {
                                            turn_id: state.active_turn.clone(),
                                            channel: DeltaChannel::Assistant,
                                            text: text.to_string(),
                                            parent_call_id: parent_call_id.clone(),
                                            raw: None,
                                        })
                                        .await;
                                }
                            } else if dt == "thinking_delta" {
                                if let Some(text) = delta.get("thinking").and_then(Value::as_str) {
                                    state.saw_thinking_deltas = true;
                                    let _ = tx
                                        .send(DriverEvent::MessageDelta {
                                            turn_id: state.active_turn.clone(),
                                            channel: DeltaChannel::Reasoning,
                                            text: text.to_string(),
                                            parent_call_id: parent_call_id.clone(),
                                            raw: None,
                                        })
                                        .await;
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
        "assistant" => {
            if let Some(msg) = val.get("message") {
                if let Some(model) = msg.get("model").and_then(Value::as_str) {
                    if state.known_context_window.is_none() {
                        state.known_context_window = Some(infer_claude_context_window(model));
                    }
                }
                // Per-message usage reflects actual live context window occupancy (only top-level turn).
                if parent_call_id.is_none() {
                    if let Some(u) = msg.get("usage") {
                        let base_in = u.get("input_tokens").and_then(Value::as_u64).unwrap_or(0);
                        let cache_create = u
                            .get("cache_creation_input_tokens")
                            .and_then(Value::as_u64)
                            .unwrap_or(0);
                        let cache_read = u
                            .get("cache_read_input_tokens")
                            .and_then(Value::as_u64)
                            .unwrap_or(0);
                        let ctx_tokens = base_in + cache_create + cache_read;
                        if ctx_tokens > 0 {
                            state.last_context_tokens = Some(ctx_tokens);
                            let usage = TokenUsage {
                                input_tokens: base_in,
                                output_tokens: u
                                    .get("output_tokens")
                                    .and_then(Value::as_u64)
                                    .unwrap_or(0),
                                cache_read_tokens: (cache_read > 0).then_some(cache_read),
                                cache_creation_tokens: (cache_create > 0).then_some(cache_create),
                                reasoning_tokens: None,
                                context_tokens: Some(ctx_tokens),
                                context_window: state.known_context_window,
                                cost_usd: None,
                            };
                            let _ = tx.send(DriverEvent::ContextUsageUpdated { usage }).await;
                        }
                    }
                }
                if let Some(content) = msg.get("content").and_then(Value::as_array) {
                    for block in content {
                        match block.get("type").and_then(Value::as_str).unwrap_or("") {
                            "text" if !state.saw_stream_deltas || parent_call_id.is_some() => {
                                if let Some(text) = block.get("text").and_then(Value::as_str) {
                                    let _ = tx
                                        .send(DriverEvent::MessageDelta {
                                            turn_id: state.active_turn.clone(),
                                            channel: DeltaChannel::Assistant,
                                            text: text.to_string(),
                                            parent_call_id: parent_call_id.clone(),
                                            raw: Some(val.clone()),
                                        })
                                        .await;
                                }
                            }
                            "thinking"
                                if !state.saw_thinking_deltas || parent_call_id.is_some() =>
                            {
                                if let Some(text) = block.get("thinking").and_then(Value::as_str) {
                                    let _ = tx
                                        .send(DriverEvent::MessageDelta {
                                            turn_id: state.active_turn.clone(),
                                            channel: DeltaChannel::Reasoning,
                                            text: text.to_string(),
                                            parent_call_id: parent_call_id.clone(),
                                            raw: None,
                                        })
                                        .await;
                                }
                            }
                            "redacted_thinking" => {
                                let _ = tx
                                    .send(DriverEvent::MessageDelta {
                                        turn_id: state.active_turn.clone(),
                                        channel: DeltaChannel::Reasoning,
                                        text: "[Redacted thinking]\n".into(),
                                        parent_call_id: parent_call_id.clone(),
                                        raw: None,
                                    })
                                    .await;
                            }
                            "tool_use" => {
                                let call_id = block
                                    .get("id")
                                    .and_then(Value::as_str)
                                    .unwrap_or("tool")
                                    .to_string();
                                let name = block
                                    .get("name")
                                    .and_then(Value::as_str)
                                    .unwrap_or("unknown")
                                    .to_string();
                                let input = block.get("input").cloned().unwrap_or(Value::Null);

                                // Emit structured PlanUpdated for Claude TodoWrite / TaskCreate / TaskUpdate
                                if parent_call_id.is_none() {
                                    if let Some(items) =
                                        extract_claude_plan_update(&name, &input, state)
                                    {
                                        let _ = tx
                                            .send(DriverEvent::PlanUpdated {
                                                explanation: None,
                                                items,
                                            })
                                            .await;
                                    }
                                }

                                let tool_kind = normalize_tool_kind(&name).map(String::from);
                                let _ = tx
                                    .send(DriverEvent::ToolCallStarted {
                                        call_id,
                                        name,
                                        input,
                                        parent_call_id: parent_call_id.clone(),
                                        tool_kind,
                                        raw: Some(block.clone()),
                                    })
                                    .await;
                            }
                            _ => {}
                        }
                    }
                }
            }
        }
        "user" => {
            if let Some(content) = val.pointer("/message/content") {
                if let Some(arr) = content.as_array() {
                    for block in arr {
                        match block.get("type").and_then(Value::as_str).unwrap_or("") {
                            "tool_result" => {
                                let call_id = block
                                    .get("tool_use_id")
                                    .and_then(Value::as_str)
                                    .unwrap_or("tool")
                                    .to_string();
                                let output = block.get("content").cloned().unwrap_or(Value::Null);
                                let is_error = block
                                    .get("is_error")
                                    .and_then(Value::as_bool)
                                    .unwrap_or(false);
                                let _ = tx
                                    .send(DriverEvent::ToolCallOutput {
                                        call_id,
                                        output,
                                        is_error,
                                        parent_call_id: parent_call_id.clone(),
                                        raw: Some(block.clone()),
                                    })
                                    .await;
                            }
                            "text" => {
                                if let Some(t) = block.get("text").and_then(Value::as_str) {
                                    if let Some(stdout) = extract_tag_content(t, "local-command-stdout") {
                                        let _ = tx
                                            .send(DriverEvent::SystemNotice {
                                                category: "command_output".into(),
                                                title: Some("Command output".into()),
                                                body: stdout,
                                            })
                                            .await;
                                    }
                                }
                            }
                            _ => {}
                        }
                    }
                } else if let Some(t) = content.as_str() {
                    if let Some(stdout) = extract_tag_content(t, "local-command-stdout") {
                        let _ = tx
                            .send(DriverEvent::SystemNotice {
                                category: "command_output".into(),
                                title: Some("Command output".into()),
                                body: stdout,
                            })
                            .await;
                    }
                }
            }
        }
        "control_request" => {
            let req_id = val
                .get("request_id")
                .and_then(Value::as_str)
                .unwrap_or("req")
                .to_string();
            if let Some(req) = val.get("request") {
                if req.get("subtype").and_then(Value::as_str) == Some("can_use_tool") {
                    let tool = req
                        .get("tool_name")
                        .and_then(Value::as_str)
                        .unwrap_or("tool")
                        .to_string();
                    let args = req
                        .get("input")
                        .cloned()
                        .filter(|v| v.is_object())
                        .unwrap_or_else(|| json!({}));
                    let permission_suggestions = req
                        .get("permission_suggestions")
                        .and_then(Value::as_array)
                        .cloned();

                    pending_permissions.lock().await.insert(
                        req_id.clone(),
                        PendingClaudePermission {
                            tool_name: tool.clone(),
                            input: args.clone(),
                            permission_suggestions,
                        },
                    );

                    let (prompt_kind, summary) = build_claude_prompt_kind(&tool, &args, req);
                    let _ = tx
                        .send(DriverEvent::ApprovalRequested {
                            vendor_request_id: req_id,
                            summary,
                            tool,
                            args,
                            prompt_kind: Some(prompt_kind),
                        })
                        .await;
                }
            }
        }
        "tool_progress" => {
            let call_id = val
                .get("tool_use_id")
                .or_else(|| val.get("call_id"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            if !call_id.is_empty() {
                let chunk = val
                    .get("content")
                    .or_else(|| val.get("output"))
                    .or_else(|| val.get("message"))
                    .and_then(Value::as_str)
                    .map(String::from)
                    .or_else(|| {
                        val.get("elapsed_time_seconds")
                            .and_then(Value::as_f64)
                            .map(|s| format!("Running… ({s:.1}s)"))
                    });
                if let Some(c) = chunk {
                    let _ = tx
                        .send(DriverEvent::ToolCallDelta {
                            call_id,
                            stream: ToolDeltaStream::Progress,
                            chunk: c,
                            replace: true,
                        })
                        .await;
                }
            }
        }
        "rate_limit_event" => {
            let info = val.get("rate_limit_info").unwrap_or(val);
            let status = info
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("warning")
                .to_string();
            if status != "allowed" {
                let resets_at_ms = info
                    .get("resetsAt")
                    .or_else(|| info.get("resets_at"))
                    .and_then(Value::as_i64)
                    .map(|v| if v < 10_000_000_000 { v * 1000 } else { v });
                let utilization = info.get("utilization").and_then(Value::as_f64);
                let message = info
                    .get("message")
                    .and_then(Value::as_str)
                    .map(String::from)
                    .or_else(|| {
                        let kind_lbl = info
                            .get("rateLimitType")
                            .and_then(Value::as_str)
                            .unwrap_or("usage");
                        Some(format!("Claude rate limit ({kind_lbl}): {status}"))
                    });
                let _ = tx
                    .send(DriverEvent::RateLimitNotice {
                        status,
                        message,
                        resets_at_ms,
                        utilization,
                    })
                    .await;
            }
        }
        "result" => {
            let is_error = val.get("is_error").and_then(Value::as_bool).unwrap_or(false);
            if is_error {
                let err_msg = val
                    .get("result")
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                    .map(String::from)
                    .or_else(|| {
                        val.get("errors").and_then(Value::as_array).map(|arr| {
                            arr.iter()
                                .filter_map(Value::as_str)
                                .collect::<Vec<_>>()
                                .join("; ")
                        })
                    })
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| "Claude Code returned an error result".into());
                emitted_error.store(true, Ordering::Relaxed);
                let _ = tx
                    .send(DriverEvent::Error {
                        message: err_msg,
                    })
                    .await;
            }
            if let Some(mu) = val.get("modelUsage").and_then(Value::as_object) {
                let max_win = mu
                    .values()
                    .filter_map(|v| v.get("contextWindow").and_then(Value::as_u64))
                    .max();
                if max_win.is_some() {
                    state.known_context_window = max_win;
                }
            }
            let usage = val.get("usage").map(|u| {
                let base_in = u.get("input_tokens").and_then(Value::as_u64).unwrap_or(0);
                let cache_create = u
                    .get("cache_creation_input_tokens")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                let cache_read = u
                    .get("cache_read_input_tokens")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                TokenUsage {
                    input_tokens: base_in + cache_create + cache_read,
                    output_tokens: u.get("output_tokens").and_then(Value::as_u64).unwrap_or(0),
                    cache_read_tokens: (cache_read > 0).then_some(cache_read),
                    cache_creation_tokens: (cache_create > 0).then_some(cache_create),
                    reasoning_tokens: None,
                    context_tokens: state.last_context_tokens,
                    context_window: state.known_context_window,
                    cost_usd: val.get("total_cost_usd").and_then(Value::as_f64),
                }
            });
            let stop_reason = if is_error {
                "failed"
            } else {
                val.get("stop_reason")
                    .and_then(Value::as_str)
                    .or_else(|| val.get("subtype").and_then(Value::as_str))
                    .unwrap_or("end_turn")
            }
            .to_string();
            let _ = tx
                .send(DriverEvent::TurnCompleted {
                    turn_id: state.active_turn.clone(),
                    usage,
                    stop_reason,
                    raw: Some(val.clone()),
                })
                .await;
            state.active_turn = new_turn_id();
            state.saw_stream_deltas = false;
            state.saw_thinking_deltas = false;
        }
        _ => {}
    }
}

fn infer_claude_context_window(model: &str) -> u64 {
    let lower = model.to_ascii_lowercase();
    if lower.contains("[1m]") || lower.contains("1m") {
        1_000_000
    } else {
        200_000
    }
}

fn parse_plan_status(raw: &str) -> PlanItemStatus {
    match raw.trim().to_ascii_lowercase().as_str() {
        "in_progress" | "inprogress" | "active" => PlanItemStatus::InProgress,
        "completed" | "done" => PlanItemStatus::Completed,
        "cancelled" | "canceled" | "deleted" => PlanItemStatus::Cancelled,
        _ => PlanItemStatus::Pending,
    }
}

fn extract_claude_plan_update(
    tool_name: &str,
    input: &Value,
    state: &mut ClaudeParseState,
) -> Option<Vec<PlanItem>> {
    match tool_name {
        "TodoWrite" => {
            let arr = input.get("todos")?.as_array()?;
            let items: Vec<PlanItem> = arr
                .iter()
                .filter_map(|t| {
                    let content = t.get("content").and_then(Value::as_str)?.trim().to_string();
                    if content.is_empty() {
                        return None;
                    }
                    let status = t
                        .get("status")
                        .and_then(Value::as_str)
                        .map(parse_plan_status)
                        .unwrap_or(PlanItemStatus::Pending);
                    Some(PlanItem {
                        id: t.get("id").and_then(Value::as_str).map(String::from),
                        content,
                        status,
                        priority: t.get("priority").and_then(Value::as_str).map(String::from),
                        active_form: t
                            .get("activeForm")
                            .and_then(Value::as_str)
                            .map(String::from),
                    })
                })
                .collect();
            state.task_items = items.clone();
            Some(items)
        }
        "TaskCreate" => {
            let content = input
                .get("subject")
                .or_else(|| input.get("description"))
                .and_then(Value::as_str)?
                .trim()
                .to_string();
            if content.is_empty() {
                return None;
            }
            let id = state.next_task_seq.to_string();
            state.next_task_seq += 1;
            state.task_items.push(PlanItem {
                id: Some(id),
                content,
                status: PlanItemStatus::Pending,
                priority: None,
                active_form: input
                    .get("activeForm")
                    .and_then(Value::as_str)
                    .map(String::from),
            });
            Some(state.task_items.clone())
        }
        "TaskUpdate" => {
            let task_id = input
                .get("taskId")
                .and_then(|v| {
                    v.as_str()
                        .map(String::from)
                        .or_else(|| v.as_u64().map(|n| n.to_string()))
                })?;
            if let Some(item) = state
                .task_items
                .iter_mut()
                .find(|i| i.id.as_deref() == Some(task_id.as_str()))
            {
                if let Some(st) = input.get("status").and_then(Value::as_str) {
                    item.status = parse_plan_status(st);
                }
                if let Some(subj) = input.get("subject").and_then(Value::as_str) {
                    if !subj.trim().is_empty() {
                        item.content = subj.trim().to_string();
                    }
                }
                if let Some(af) = input.get("activeForm").and_then(Value::as_str) {
                    item.active_form = Some(af.to_string());
                }
                return Some(state.task_items.clone());
            }
            None
        }
        _ => None,
    }
}

fn build_claude_prompt_kind(
    tool: &str,
    args: &Value,
    req: &Value,
) -> (InteractivePromptKind, String) {
    if tool == "AskUserQuestion" {
        let mut questions = Vec::new();
        if let Some(arr) = args.get("questions").and_then(Value::as_array) {
            for (idx, q) in arr.iter().enumerate() {
                let prompt = q
                    .get("question")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_string();
                if prompt.is_empty() {
                    continue;
                }
                let options = q
                    .get("options")
                    .and_then(Value::as_array)
                    .map(|opts| {
                        opts.iter()
                            .filter_map(|o| {
                                let label = o.get("label").and_then(Value::as_str)?.trim().to_string();
                                Some(InteractiveQuestionOption {
                                    label,
                                    description: o
                                        .get("description")
                                        .and_then(Value::as_str)
                                        .map(String::from),
                                })
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                questions.push(InteractiveQuestion {
                    id: prompt.clone(),
                    header: q
                        .get("header")
                        .and_then(Value::as_str)
                        .map(String::from)
                        .or_else(|| Some(format!("Question {}", idx + 1))),
                    prompt,
                    options,
                    multi_select: q
                        .get("multiSelect")
                        .and_then(Value::as_bool)
                        .unwrap_or(false),
                    allow_other: true,
                });
            }
        }
        let summary = questions
            .first()
            .map(|q| q.prompt.clone())
            .unwrap_or_else(|| "Claude Code has a question for you".into());
        return (InteractivePromptKind::Questions { questions }, summary);
    }

    if tool == "ExitPlanMode" {
        let plan_markdown = args
            .get("plan")
            .and_then(Value::as_str)
            .unwrap_or("Claude Code finished planning and is ready to implement.")
            .to_string();
        let allowed_prompts = args
            .get("allowedPrompts")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        return (
            InteractivePromptKind::PlanReview {
                plan_markdown,
                allowed_prompts,
            },
            "Review plan and approve implementation".into(),
        );
    }

    let summary = req
        .get("decision_reason")
        .or_else(|| req.get("description"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| format!("Claude Code requests permission to run `{tool}`"));
    (InteractivePromptKind::ToolPermission, summary)
}

fn extract_tag_content(text: &str, tag: &str) -> Option<String> {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let start = text.find(&open)? + open.len();
    let end = text[start..].find(&close)? + start;
    let body = text[start..end].trim();
    if body.is_empty() {
        None
    } else {
        Some(body.to_string())
    }
}

fn looks_like_error_line(line: &str) -> bool {
    let lower = line.to_ascii_lowercase();
    lower.contains("error")
        || lower.contains("failed")
        || lower.contains("unauthorized")
        || lower.contains("invalid")
        || lower.contains("enoent")
        || lower.contains("fatal")
        || lower.contains("panic")
        || lower.contains("exception")
}
