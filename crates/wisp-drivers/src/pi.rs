use crate::teleport::{
    Tier1StateEnvelope, encode_pi_session_dir, find_file_recursive, home_dir, normalize_path_str,
    remap_workspace_in_jsonl,
};
use crate::{
    AgentDriver, DriverCapabilities, DriverDiagnostic, DriverEvent, DriverHandle,
    DriverStartContext, binary_in_path, resolve_binary_path, run_probe_cmd,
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
use wisp_proto::{ApprovalDecision, DeltaChannel, DriverHealth, PromptMode, new_turn_id};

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
}

struct PiHandle {
    stdin: Arc<Mutex<ChildStdin>>,
    child: Arc<Mutex<Child>>,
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
        binary_in_path(&self.binary)
    }

    fn diagnose(&self) -> DriverDiagnostic {
        let install_cmd = Some("npm install -g @mariozechner/pi-coding-agent".to_string());
        let login_cmd = Some("pi".to_string());
        let Some(path) = resolve_binary_path(&self.binary) else {
            return DriverDiagnostic {
                available: false,
                health: DriverHealth::NotInstalled,
                version: None,
                binary_path: None,
                status_detail: Some("Pi CLI not found on PATH".into()),
                install_command: install_cmd,
                login_command: login_cmd,
            };
        };
        let path_str = path.display().to_string();
        let ver_out = run_probe_cmd(&path_str, &["--version"], 2000);
        let version = ver_out
            .as_ref()
            .filter(|o| o.status.success())
            .and_then(|o| {
                String::from_utf8_lossy(&o.stdout)
                    .lines()
                    .next()
                    .map(|s| s.trim().to_string())
            })
            .filter(|s| !s.is_empty());
        let ok = ver_out.as_ref().map(|o| o.status.success()).unwrap_or(false);
        if !ok {
            return DriverDiagnostic {
                available: false,
                health: DriverHealth::Broken,
                version: None,
                binary_path: Some(path_str),
                status_detail: Some("`pi --version` failed".into()),
                install_command: install_cmd,
                login_command: login_cmd,
            };
        }
        let has_auth = self.effective_agent_dir().join("auth.json").is_file()
            || ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "OPENROUTER_API_KEY"]
                .iter()
                .any(|k| std::env::var(k).map(|v| !v.trim().is_empty()).unwrap_or(false));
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
            login_command: login_cmd,
        }
    }

    async fn start(
        &self,
        ctx: DriverStartContext,
    ) -> Result<(Box<dyn DriverHandle>, mpsc::Receiver<DriverEvent>)> {
        let mut cmd = Command::new(&self.binary);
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
