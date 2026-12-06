use crate::{
    AgentDriver, DriverCapabilities, DriverEvent, DriverHandle, DriverStartContext, binary_in_path,
};
use anyhow::{Context, Result, anyhow};
use async_trait::async_trait;
use serde_json::{Value, json};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{Mutex, mpsc};
use wisp_proto::{ApprovalDecision, DeltaChannel, PromptMode, new_turn_id};

/// Subprocess adapter driving Pi (`pi.dev`) via `pi --mode rpc` stdio JSON-RPC.
pub struct PiDriver {
    pub binary: String,
}

impl Default for PiDriver {
    fn default() -> Self {
        Self {
            binary: std::env::var("WISP_PI_BIN").unwrap_or_else(|_| "pi".into()),
        }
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
            description: "Pi coding agent (pi.dev) via `pi --mode rpc` (native steer, followUp, extensions)",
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
            .args(["--mode", "rpc"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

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

            let _ = tx_out
                .send(DriverEvent::Exited {
                    reason: "stdout_closed".into(),
                })
                .await;
        });

        Ok((
            Box::new(PiHandle {
                stdin: Arc::new(Mutex::new(stdin)),
                child: Arc::new(Mutex::new(child)),
            }),
            event_rx,
        ))
    }
}
