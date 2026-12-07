use crate::teleport::{
    Tier1StateEnvelope, encode_pi_session_dir, find_file_recursive, home_dir, normalize_path_str,
    remap_workspace_in_jsonl,
};
use crate::{
    AgentDriver, DriverCapabilities, DriverDiagnostic, DriverEvent, DriverHandle,
    DriverModelCatalog, DriverStartContext, binary_in_path, resolve_binary_path, run_probe_cmd,
};
use anyhow::{Context, Result, anyhow, bail};
use async_trait::async_trait;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{Mutex, mpsc};
use wisp_proto::{
    ApprovalDecision, DeltaChannel, DriverHealth, ModelOption, PromptMode, new_turn_id,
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

        let curated = [
            (
                "anthropic/claude-sonnet-4-6",
                "Claude Sonnet 4.6 (anthropic)",
                "Balanced coding model",
                "medium",
            ),
            (
                "anthropic/claude-opus-4-6",
                "Claude Opus 4.6 (anthropic)",
                "Deep reasoning",
                "high",
            ),
            (
                "anthropic/claude-haiku-4-5",
                "Claude Haiku 4.5 (anthropic)",
                "Fast & lightweight",
                "low",
            ),
            (
                "openai/gpt-5.4",
                "GPT-5.4 (openai)",
                "OpenAI flagship",
                "medium",
            ),
            (
                "openai-codex/gpt-5.3-codex",
                "GPT-5.3 Codex (openai-codex)",
                "Agentic coding",
                "medium",
            ),
            (
                "google/gemini-2.5-pro",
                "Gemini 2.5 Pro (google)",
                "Google Gemini Pro",
                "medium",
            ),
            (
                "google/gemini-2.5-flash",
                "Gemini 2.5 Flash (google)",
                "Fast multimodal",
                "low",
            ),
        ];

        for (id, label, desc, def_eff) in curated {
            if !models.iter().any(|m| m.id == id) {
                models.push(ModelOption {
                    id: id.into(),
                    label: label.into(),
                    description: Some(desc.into()),
                    effort_levels: thinking_levels.clone(),
                    default_effort: default_thinking.clone().or_else(|| Some(def_eff.into())),
                    is_default: default_full.as_deref() == Some(id),
                });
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
        }
    }
}

struct PiHandle {
    stdin: Arc<Mutex<ChildStdin>>,
    child: Arc<Mutex<Child>>,
    active_model: Arc<Mutex<Option<String>>>,
    active_effort: Arc<Mutex<Option<String>>>,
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

#[async_trait]
impl DriverHandle for PiHandle {
    async fn send_turn(
        &self,
        prompt: &str,
        mode: PromptMode,
        _attachments: &[PathBuf],
    ) -> Result<()> {
        let cmd_type = match mode {
            PromptMode::Steer => "steer",
            PromptMode::FollowUp => "prompt",
        };
        let frame = json!({
            "type": cmd_type,
            "message": prompt,
        });
        self.write_json(&frame).await
    }

    async fn resolve_approval(
        &self,
        vendor_request_id: &str,
        decision: ApprovalDecision,
    ) -> Result<()> {
        let confirmed = matches!(
            decision,
            ApprovalDecision::AllowOnce | ApprovalDecision::AllowSession
        );
        let frame = json!({
            "type": "extension_ui_response",
            "id": vendor_request_id,
            "confirmed": confirmed,
        });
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

    async fn interrupt(&self) -> Result<()> {
        self.write_json(&json!({ "type": "abort" })).await
    }

    async fn shutdown(&self) -> Result<()> {
        let mut child = self.child.lock().await;
        let _ = child.kill().await;
        Ok(())
    }
}

#[async_trait]
impl AgentDriver for PiDriver {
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
        }
    }

    fn is_available(&self) -> bool {
        binary_in_path(&self.resolved_binary())
    }

    fn refresh_catalog(&self) -> Option<DriverModelCatalog> {
        Some(self.build_catalog())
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
        let handle = PiHandle {
            stdin: Arc::new(Mutex::new(stdin)),
            child: Arc::clone(&child_arc),
            active_model: Arc::new(Mutex::new(ctx.model)),
            active_effort: Arc::new(Mutex::new(ctx.effort)),
        };

        // Query initial state immediately so Pi reports its `sessionFile` / `sessionId`
        // for durable NativeSessionBound tracking and Tier-1 teleport.
        let _ = handle.write_json(&json!({ "type": "get_state" })).await;

        let (event_tx, event_rx) = mpsc::channel(256);

        let tx_out = event_tx.clone();
        tokio::spawn(async move {
            let mut reader = BufReader::new(stdout).lines();
            let mut active_turn = new_turn_id();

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
                        if val.get("command").and_then(Value::as_str) == Some("get_state")
                            && val.get("success").and_then(Value::as_bool) == Some(true)
                        {
                            if let Some(data) = val.get("data") {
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
                                            raw: None,
                                        })
                                        .await;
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
                        let input = val.get("args").cloned().unwrap_or(Value::Null);
                        let _ = tx_out
                            .send(DriverEvent::ToolCallStarted {
                                call_id,
                                name,
                                input,
                                raw: Some(val.clone()),
                            })
                            .await;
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
                                raw: Some(val.clone()),
                            })
                            .await;
                    }
                    "extension_ui_request" => {
                        if val.get("method").and_then(Value::as_str) == Some("confirm") {
                            let req_id = val
                                .get("id")
                                .and_then(Value::as_str)
                                .unwrap_or("pi_confirm")
                                .to_string();
                            let summary = val
                                .get("message")
                                .and_then(Value::as_str)
                                .unwrap_or("Pi extension requests confirmation")
                                .to_string();
                            let _ = tx_out
                                .send(DriverEvent::ApprovalRequested {
                                    vendor_request_id: req_id,
                                    tool: "pi_confirm".into(),
                                    summary,
                                    args: val.clone(),
                                })
                                .await;
                        }
                    }
                    "agent_end" | "turn_end" => {
                        let _ = tx_out
                            .send(DriverEvent::TurnCompleted {
                                turn_id: active_turn.clone(),
                                usage: None,
                                stop_reason: "end_turn".into(),
                                raw: Some(val.clone()),
                            })
                            .await;
                        active_turn = new_turn_id();
                    }
                    _ => {}
                }
            }

            let (err_opt, reason) =
                crate::process::reap_child_exit(&child_arc, &stderr_tail, "pi").await;
            if let Some(message) = err_opt {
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
