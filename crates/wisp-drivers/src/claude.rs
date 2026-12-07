use crate::teleport::{
    Tier1StateEnvelope, encode_claude_project_dir, find_file_recursive, home_dir,
    normalize_path_str, remap_workspace_in_jsonl,
};
use crate::{
    AgentDriver, DriverCapabilities, DriverDiagnostic, DriverEvent, DriverHandle,
    DriverModelCatalog, DriverStartContext, binary_in_path, resolve_binary_path, run_probe_cmd,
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
use tokio::sync::{Mutex, mpsc};
use wisp_proto::{
    ApprovalDecision, DeltaChannel, DriverHealth, ModelOption, PromptMode, TokenUsage, new_turn_id,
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
        let mut efforts = vec![
            "low".to_string(),
            "medium".to_string(),
            "high".to_string(),
            "max".to_string(),
        ];

        // Inspect ~/.claude/settings.json for any user-configured default model or effortLevel
        let settings_path = self.effective_config_dir().join("settings.json");
        let settings_json: Option<Value> = std::fs::read_to_string(&settings_path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok());
        let configured_model = settings_json
            .as_ref()
            .and_then(|v| v.get("model"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);
        let configured_effort = settings_json
            .as_ref()
            .and_then(|v| v.get("effortLevel"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);
        if let Some(ref ce) = configured_effort {
            if !efforts.iter().any(|e| e == ce) {
                efforts.push(ce.clone());
            }
        }

        let haiku_efforts = vec!["low".to_string(), "medium".to_string(), "high".to_string()];
        let mut models = vec![
            ModelOption {
                id: "sonnet".into(),
                label: "Claude Sonnet".into(),
                description: Some("Balanced everyday coding".into()),
                effort_levels: efforts.clone(),
                default_effort: configured_effort.clone().or_else(|| Some("medium".into())),
                is_default: configured_model.as_deref() == Some("sonnet"),
            },
            ModelOption {
                id: "opus".into(),
                label: "Claude Opus".into(),
                description: Some("Deep reasoning & complex refactors".into()),
                effort_levels: efforts.clone(),
                default_effort: configured_effort.clone().or_else(|| Some("high".into())),
                is_default: configured_model.as_deref() == Some("opus"),
            },
            ModelOption {
                id: "haiku".into(),
                label: "Claude Haiku".into(),
                description: Some("Fast & lightweight tasks".into()),
                effort_levels: haiku_efforts,
                default_effort: Some("low".into()),
                is_default: configured_model.as_deref() == Some("haiku"),
            },
            ModelOption {
                id: "sonnet[1m]".into(),
                label: "Claude Sonnet (1M)".into(),
                description: Some("Extended 1M context window".into()),
                effort_levels: efforts.clone(),
                default_effort: configured_effort.clone().or_else(|| Some("medium".into())),
                is_default: configured_model.as_deref() == Some("sonnet[1m]"),
            },
            ModelOption {
                id: "opus[1m]".into(),
                label: "Claude Opus (1M)".into(),
                description: Some("Opus with 1M context window".into()),
                effort_levels: efforts.clone(),
                default_effort: configured_effort.clone().or_else(|| Some("high".into())),
                is_default: configured_model.as_deref() == Some("opus[1m]"),
            },
            ModelOption {
                id: "opusplan".into(),
                label: "Opus Plan → Sonnet".into(),
                description: Some("Opus for planning, Sonnet for coding".into()),
                effort_levels: efforts.clone(),
                default_effort: configured_effort.clone().or_else(|| Some("high".into())),
                is_default: configured_model.as_deref() == Some("opusplan"),
            },
        ];

        if let Some(cm) = configured_model {
            if !models.iter().any(|m| m.id == cm) {
                models.insert(
                    0,
                    ModelOption {
                        id: cm.clone(),
                        label: cm,
                        description: Some("Configured in Claude settings".into()),
                        effort_levels: efforts.clone(),
                        default_effort: configured_effort,
                        is_default: true,
                    },
                );
            }
        }

        DriverModelCatalog {
            models,
            effort_levels: efforts,
            permission_modes: claude_permission_modes(),
            supports_custom_model: true,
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
    input: Value,
    permission_suggestions: Option<Vec<Value>>,
}

struct ClaudeHandle {
    stdin: Arc<Mutex<ChildStdin>>,
    child: Arc<Mutex<Child>>,
    pending_permissions: Arc<Mutex<HashMap<String, PendingClaudePermission>>>,
    active_model: Arc<Mutex<Option<String>>>,
    active_effort: Arc<Mutex<Option<String>>>,
    active_permission_mode: Arc<Mutex<Option<String>>>,
}

#[async_trait]
impl DriverHandle for ClaudeHandle {
    async fn send_turn(
        &self,
        prompt: &str,
        _mode: PromptMode,
        _attachments: &[PathBuf],
    ) -> Result<()> {
        let frame = json!({
            "type": "user",
            "message": {
                "role": "user",
                "content": [{ "type": "text", "text": prompt }],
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
        let new_model = model.map(String::from);
        let new_effort = effort.map(String::from);
        let new_perm = permission_mode.map(String::from);

        let model_changed = {
            let mut m = self.active_model.lock().await;
            let changed = *m != new_model;
            *m = new_model.clone();
            changed
        };
        let effort_changed = {
            let mut e = self.active_effort.lock().await;
            let changed = *e != new_effort;
            *e = new_effort;
            changed
        };
        let perm_changed = {
            let mut p = self.active_permission_mode.lock().await;
            let changed = *p != new_perm;
            *p = new_perm;
            changed
        };

        if !model_changed && !effort_changed && !perm_changed {
            return Ok(true);
        }

        if model_changed {
            let frame = json!({
                "type": "control_request",
                "request_id": format!("mdl_{}", ulid::Ulid::new()),
                "request": {
                    "subtype": "set_model",
                    "model": new_model,
                }
            });
            let mut line = serde_json::to_string(&frame)?;
            line.push('\n');
            let mut stdin = self.stdin.lock().await;
            stdin
                .write_all(line.as_bytes())
                .await
                .context("writing set_model control_request to claude stdin")?;
            stdin.flush().await?;
        }

        // Effort level (`--effort`) and review mode (`--permission-mode`) are applied cleanly on
        // startup; if either changed, ask supervisor to recycle an idle process (preserving full
        // conversation history via `--resume`).
        Ok(!(effort_changed || perm_changed))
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
        let _ = stdin.write_all(line.as_bytes()).await;
        let _ = stdin.flush().await;
        Ok(())
    }

    async fn shutdown(&self) -> Result<()> {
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
        }
    }

    fn is_available(&self) -> bool {
        binary_in_path(&self.resolved_binary())
    }

    fn refresh_catalog(&self) -> Option<DriverModelCatalog> {
        Some(self.build_catalog())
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
        let bin = self.resolved_binary();
        let mut cmd = Command::new(&bin);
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
        let tail_out = Arc::clone(&stderr_tail);
        let emitted_out = Arc::clone(&emitted_error);
        tokio::spawn(async move {
            let mut reader = BufReader::new(stdout).lines();
            let mut active_turn = new_turn_id();
            let mut saw_stream_deltas = false;
            let mut saw_thinking_deltas = false;
            let mut bound_session_id: Option<String> = None;

            while let Ok(Some(line)) = reader.next_line().await {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
                    continue;
                };
                parse_claude_frame(
                    &val,
                    &mut active_turn,
                    &mut saw_stream_deltas,
                    &mut saw_thinking_deltas,
                    &mut bound_session_id,
                    &perms_out,
                    &emitted_out,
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
                    if !emitted_out.load(Ordering::Relaxed) {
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
                stdin: Arc::new(Mutex::new(stdin)),
                child,
                pending_permissions,
                active_model: Arc::new(Mutex::new(ctx.model)),
                active_effort: Arc::new(Mutex::new(ctx.effort)),
                active_permission_mode: Arc::new(Mutex::new(ctx.permission_mode)),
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

#[allow(clippy::too_many_arguments)]
async fn parse_claude_frame(
    val: &Value,
    active_turn: &mut String,
    saw_stream_deltas: &mut bool,
    saw_thinking_deltas: &mut bool,
    bound_session_id: &mut Option<String>,
    pending_permissions: &Arc<Mutex<HashMap<String, PendingClaudePermission>>>,
    emitted_error: &Arc<AtomicBool>,
    tx: &mpsc::Sender<DriverEvent>,
) {
    let kind = val.get("type").and_then(Value::as_str).unwrap_or("");
    match kind {
        "system" => {
            if let Some(sid) = val.get("session_id").and_then(Value::as_str) {
                if bound_session_id.as_deref() != Some(sid) {
                    *bound_session_id = Some(sid.to_string());
                    let _ = tx
                        .send(DriverEvent::NativeSessionBound {
                            native_id: sid.to_string(),
                        })
                        .await;
                }
            }
        }
        "stream_event" => {
            if let Some(ev) = val.get("event") {
                match ev.get("type").and_then(Value::as_str).unwrap_or("") {
                    "message_start" => {
                        *saw_stream_deltas = false;
                        *saw_thinking_deltas = false;
                    }
                    "content_block_delta" => {
                        if let Some(delta) = ev.get("delta") {
                            let dt = delta.get("type").and_then(Value::as_str).unwrap_or("");
                            if dt == "text_delta" {
                                if let Some(text) = delta.get("text").and_then(Value::as_str) {
                                    *saw_stream_deltas = true;
                                    let _ = tx
                                        .send(DriverEvent::MessageDelta {
                                            turn_id: active_turn.clone(),
                                            channel: DeltaChannel::Assistant,
                                            text: text.to_string(),
                                            raw: None,
                                        })
                                        .await;
                                }
                            } else if dt == "thinking_delta" {
                                if let Some(text) = delta.get("thinking").and_then(Value::as_str) {
                                    *saw_thinking_deltas = true;
                                    let _ = tx
                                        .send(DriverEvent::MessageDelta {
                                            turn_id: active_turn.clone(),
                                            channel: DeltaChannel::Reasoning,
                                            text: text.to_string(),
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
            if let Some(content) = val
                .get("message")
                .and_then(|m| m.get("content"))
                .and_then(Value::as_array)
            {
                for block in content {
                    match block.get("type").and_then(Value::as_str).unwrap_or("") {
                        "text" if !*saw_stream_deltas => {
                            if let Some(text) = block.get("text").and_then(Value::as_str) {
                                let _ = tx
                                    .send(DriverEvent::MessageDelta {
                                        turn_id: active_turn.clone(),
                                        channel: DeltaChannel::Assistant,
                                        text: text.to_string(),
                                        raw: Some(val.clone()),
                                    })
                                    .await;
                            }
                        }
                        "thinking" if !*saw_thinking_deltas => {
                            if let Some(text) = block.get("thinking").and_then(Value::as_str) {
                                let _ = tx
                                    .send(DriverEvent::MessageDelta {
                                        turn_id: active_turn.clone(),
                                        channel: DeltaChannel::Reasoning,
                                        text: text.to_string(),
                                        raw: None,
                                    })
                                    .await;
                            }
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
                            let _ = tx
                                .send(DriverEvent::ToolCallStarted {
                                    call_id,
                                    name,
                                    input,
                                    raw: Some(block.clone()),
                                })
                                .await;
                        }
                        _ => {}
                    }
                }
            }
        }
        "user" => {
            if let Some(content) = val
                .get("message")
                .and_then(|m| m.get("content"))
                .and_then(Value::as_array)
            {
                for block in content {
                    if block.get("type").and_then(Value::as_str) == Some("tool_result") {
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
                                raw: Some(block.clone()),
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
                            input: args.clone(),
                            permission_suggestions,
                        },
                    );

                    let _ = tx
                        .send(DriverEvent::ApprovalRequested {
                            vendor_request_id: req_id,
                            summary: format!("Claude Code requests permission to run `{tool}`"),
                            tool,
                            args,
                        })
                        .await;
                }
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
                    cost_usd: val.get("total_cost_usd").and_then(Value::as_f64),
                }
            });
            let stop_reason = val
                .get("stop_reason")
                .and_then(Value::as_str)
                .or_else(|| val.get("subtype").and_then(Value::as_str))
                .unwrap_or("end_turn")
                .to_string();
            let _ = tx
                .send(DriverEvent::TurnCompleted {
                    turn_id: active_turn.clone(),
                    usage,
                    stop_reason,
                    raw: Some(val.clone()),
                })
                .await;
            *active_turn = new_turn_id();
            *saw_stream_deltas = false;
            *saw_thinking_deltas = false;
        }
        _ => {}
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
