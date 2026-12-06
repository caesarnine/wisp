use crate::teleport::{
    Tier1StateEnvelope, encode_claude_project_dir, find_file_recursive, home_dir,
    normalize_path_str, remap_workspace_in_jsonl,
};
use crate::{
    AgentDriver, DriverCapabilities, DriverEvent, DriverHandle, DriverStartContext, binary_in_path,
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
use wisp_proto::{ApprovalDecision, DeltaChannel, PromptMode, TokenUsage, new_turn_id};

/// Subprocess adapter driving Claude Code via bidirectional NDJSON (`stream-json`).
pub struct ClaudeCodeDriver {
    pub binary: String,
    /// Optional override for Claude config dir (defaults to `CLAUDE_CONFIG_DIR` or `~/.claude`).
    pub config_dir: Option<PathBuf>,
}

impl Default for ClaudeCodeDriver {
    fn default() -> Self {
        Self {
            binary: std::env::var("WISP_CLAUDE_BIN").unwrap_or_else(|_| "claude".into()),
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
}

struct ClaudeHandle {
    stdin: Arc<Mutex<ChildStdin>>,
    child: Arc<Mutex<Child>>,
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
        let behavior = match &decision {
            ApprovalDecision::AllowOnce | ApprovalDecision::AllowSession => "allow",
            ApprovalDecision::Deny { .. } => "deny",
        };
        let frame = json!({
            "type": "control_response",
            "response": {
                "subtype": "success",
                "request_id": vendor_request_id,
                "response": {
                    "behavior": behavior,
                    "message": match decision {
                        ApprovalDecision::Deny { reason } => reason,
                        _ => None,
                    }
                }
            }
        });
        let mut line = serde_json::to_string(&frame)?;
        line.push('\n');
        let mut stdin = self.stdin.lock().await;
        stdin.write_all(line.as_bytes()).await?;
        stdin.flush().await?;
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
        binary_in_path(&self.binary)
    }

    async fn start(
        &self,
        ctx: DriverStartContext,
    ) -> Result<(Box<dyn DriverHandle>, mpsc::Receiver<DriverEvent>)> {
        let mut cmd = Command::new(&self.binary);
        cmd.current_dir(&ctx.workspace_path)
            .args([
                "-p",
                "--input-format",
                "stream-json",
                "--output-format",
                "stream-json",
                "--verbose",
                "--include-partial-messages",
                "--permission-prompts",
                "host",
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        if let Some(ref cfg_dir) = self.config_dir {
            cmd.env("CLAUDE_CONFIG_DIR", cfg_dir);
        }
        if let Some(native_id) = &ctx.native_session_id {
            cmd.args(["--resume", native_id]);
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

        if let Some(stderr) = stderr {
            let err_tx = event_tx.clone();
            tokio::spawn(async move {
                let mut reader = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = reader.next_line().await {
                    let trimmed = line.trim();
                    if !trimmed.is_empty() {
                        tracing::debug!(driver = "claude", stderr = trimmed, "claude stderr");
                        if trimmed.to_lowercase().contains("error") {
                            let _ = err_tx
                                .send(DriverEvent::Error {
                                    message: format!("claude stderr: {trimmed}"),
                                })
                                .await;
                        }
                    }
                }
            });
        }

        let tx_out = event_tx.clone();
        tokio::spawn(async move {
            let mut reader = BufReader::new(stdout).lines();
            let mut active_turn = new_turn_id();
            let mut saw_stream_deltas = false;

            while let Ok(Some(line)) = reader.next_line().await {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
                    continue;
                };
                parse_claude_frame(&val, &mut active_turn, &mut saw_stream_deltas, &tx_out).await;
            }
            let _ = tx_out
                .send(DriverEvent::Exited {
                    reason: "stdout_closed".into(),
                })
                .await;
        });

        Ok((
            Box::new(ClaudeHandle {
                stdin: Arc::new(Mutex::new(stdin)),
                child: Arc::new(Mutex::new(child)),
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
        let remapped = remap_workspace_in_jsonl(&env.jsonl, old_workspace, new_workspace);
        let target_dir = self
            .effective_config_dir()
            .join("projects")
            .join(encode_claude_project_dir(new_workspace));
        std::fs::create_dir_all(&target_dir)?;
        let target_file = target_dir.join(format!("{}.jsonl", env.native_id));
        std::fs::write(&target_file, remapped)
            .with_context(|| format!("writing remapped Claude session {}", target_file.display()))?;
        Ok(env.native_id)
    }
}

async fn parse_claude_frame(
    val: &Value,
    active_turn: &mut String,
    saw_stream_deltas: &mut bool,
    tx: &mpsc::Sender<DriverEvent>,
) {
    let kind = val.get("type").and_then(Value::as_str).unwrap_or("");
    match kind {
        "system" => {
            if let Some(sid) = val.get("session_id").and_then(Value::as_str) {
                let _ = tx
                    .send(DriverEvent::NativeSessionBound {
                        native_id: sid.to_string(),
                    })
                    .await;
            }
        }
        "stream_event" => {
            if let Some(ev) = val.get("event") {
                if ev.get("type").and_then(Value::as_str) == Some("content_block_delta") {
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
                    let args = req.get("input").cloned().unwrap_or(Value::Null);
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
            let usage = val.get("usage").map(|u| TokenUsage {
                input_tokens: u.get("input_tokens").and_then(Value::as_u64).unwrap_or(0),
                output_tokens: u.get("output_tokens").and_then(Value::as_u64).unwrap_or(0),
                cost_usd: val.get("total_cost_usd").and_then(Value::as_f64),
            });
            let stop_reason = val
                .get("subtype")
                .and_then(Value::as_str)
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
        }
        _ => {}
    }
}
