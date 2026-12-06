use crate::{
    AgentDriver, DriverCapabilities, DriverEvent, DriverHandle, DriverStartContext, binary_in_path,
};
use anyhow::{Context, Result, anyhow};
use async_trait::async_trait;
use serde_json::{Value, json};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{Mutex, mpsc};
use wisp_proto::{ApprovalDecision, DeltaChannel, PromptMode, new_turn_id};

/// Subprocess adapter driving OpenAI Codex via `codex app-server --listen stdio://` JSON-RPC 2.0.
pub struct CodexDriver {
    pub binary: String,
}

impl Default for CodexDriver {
    fn default() -> Self {
        Self {
            binary: std::env::var("WISP_CODEX_BIN").unwrap_or_else(|_| "codex".into()),
        }
    }
}

struct CodexHandle {
    stdin: Arc<Mutex<ChildStdin>>,
    child: Arc<Mutex<Child>>,
    thread_id: Arc<Mutex<Option<String>>>,
    next_id: AtomicU64,
}

impl CodexHandle {
    async fn send_rpc(&self, method: &str, params: Value) -> Result<u64> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let msg = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        self.write_json(&msg).await?;
        Ok(id)
    }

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
impl DriverHandle for CodexHandle {
    async fn send_turn(
        &self,
        prompt: &str,
        mode: PromptMode,
        _attachments: &[PathBuf],
    ) -> Result<()> {
        let thread_id = self.thread_id.lock().await.clone();
        let method = match mode {
            PromptMode::Steer => "turn/steer",
            PromptMode::FollowUp => "turn/start",
        };
        let mut params = json!({
            "input": [{ "type": "text", "text": prompt }],
        });
        if let Some(tid) = thread_id {
            params["threadId"] = Value::String(tid);
        }
        self.send_rpc(method, params).await?;
        Ok(())
    }

    async fn resolve_approval(
        &self,
        vendor_request_id: &str,
        decision: ApprovalDecision,
    ) -> Result<()> {
        let decision_str = match decision {
            ApprovalDecision::AllowOnce => "accept",
            ApprovalDecision::AllowSession => "acceptForSession",
            ApprovalDecision::Deny { .. } => "decline",
        };
        let parsed_id: Value = vendor_request_id
            .parse::<u64>()
            .map(Value::from)
            .unwrap_or_else(|_| Value::String(vendor_request_id.to_string()));
        let resp = json!({
            "jsonrpc": "2.0",
            "id": parsed_id,
            "result": { "decision": decision_str },
        });
        self.write_json(&resp).await
    }

    async fn interrupt(&self) -> Result<()> {
        let thread_id = self.thread_id.lock().await.clone();
        let mut params = json!({});
        if let Some(tid) = thread_id {
            params["threadId"] = Value::String(tid);
        }
        let _ = self.send_rpc("turn/interrupt", params).await;
        Ok(())
    }

    async fn shutdown(&self) -> Result<()> {
        let mut child = self.child.lock().await;
        let _ = child.kill().await;
        Ok(())
    }
}

#[async_trait]
impl AgentDriver for CodexDriver {
    fn name(&self) -> &'static str {
        "codex"
    }

    fn capabilities(&self) -> DriverCapabilities {
        DriverCapabilities {
            description: "OpenAI Codex CLI via `codex app-server` JSON-RPC 2.0 (thread/resume + turn/steer)",
            structured_events: true,
            approvals: true,
            mid_turn_steer: true,
            native_teleport: false,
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
            .args(["app-server", "--listen", "stdio://"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        if let Some(mcp) = &ctx.mcp {
            let cmd_toml = serde_json::to_string(&mcp.wisp_binary)?;
            let args_toml = serde_json::to_string(&vec![
                "mcp-bridge",
                "--daemon",
                &mcp.daemon_url,
                "--session",
                &mcp.session_id,
            ])?;
            let token_toml = serde_json::to_string(&mcp.token)?;
            cmd.args([
                "-c",
                &format!("mcp_servers.wisp.command={cmd_toml}"),
                "-c",
                &format!("mcp_servers.wisp.args={args_toml}"),
                "-c",
                &format!("mcp_servers.wisp.env.WISP_MCP_TOKEN={token_toml}"),
            ]);
            cmd.env("WISP_SESSION_ID", &mcp.session_id)
                .env("WISP_DAEMON_URL", &mcp.daemon_url)
                .env("WISP_MCP_TOKEN", &mcp.token);
        }

        let mut child = cmd
            .spawn()
            .with_context(|| {
                format!(
                    "spawning Codex app-server '{}' (is `codex` installed on PATH?)",
                    self.binary
                )
            })?;

        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| anyhow!("failed to open codex stdin"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| anyhow!("failed to open codex stdout"))?;

        let (event_tx, event_rx) = mpsc::channel(256);
        let thread_id = Arc::new(Mutex::new(ctx.native_session_id.clone()));

        let handle = CodexHandle {
            stdin: Arc::new(Mutex::new(stdin)),
            child: Arc::new(Mutex::new(child)),
            thread_id: thread_id.clone(),
            next_id: AtomicU64::new(1),
        };

        // Initialize JSON-RPC session and open/resume the workspace thread.
        handle
            .send_rpc(
                "initialize",
                json!({
                    "clientInfo": { "name": "wisp", "version": env!("CARGO_PKG_VERSION") }
                }),
            )
            .await?;

        if let Some(native_id) = &ctx.native_session_id {
            handle
                .send_rpc("thread/resume", json!({ "threadId": native_id }))
                .await?;
        } else {
            handle
                .send_rpc(
                    "thread/start",
                    json!({ "cwd": ctx.workspace_path.display().to_string() }),
                )
                .await?;
        }

        let tx_out = event_tx.clone();
        let tid_ref = thread_id.clone();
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

                // Capture threadId returned from thread/start or thread/resume
                if let Some(tid) = val
                    .get("result")
                    .and_then(|r| r.get("thread"))
                    .and_then(|t| t.get("id"))
                    .and_then(Value::as_str)
                {
                    *tid_ref.lock().await = Some(tid.to_string());
                    let _ = tx_out
                        .send(DriverEvent::NativeSessionBound {
                            native_id: tid.to_string(),
                        })
                        .await;
                    continue;
                }

                let method = val.get("method").and_then(Value::as_str).unwrap_or("");
                let params = val.get("params").cloned().unwrap_or(Value::Null);

                // Server-initiated approval request (has both `id` and `method`)
                if let Some(req_id) = val.get("id") {
                    if method.contains("Approval") || method.contains("approval") {
                        let tool = method.to_string();
                        let summary = params
                            .get("reason")
                            .and_then(Value::as_str)
                            .unwrap_or("Codex requests approval")
                            .to_string();
                        let _ = tx_out
                            .send(DriverEvent::ApprovalRequested {
                                vendor_request_id: req_id.to_string().trim_matches('"').to_string(),
                                tool,
                                summary,
                                args: params,
                            })
                            .await;
                        continue;
                    }
                }

                match method {
                    "item/agentMessage/delta" => {
                        if let Some(delta) = params.get("delta").and_then(Value::as_str) {
                            let _ = tx_out
                                .send(DriverEvent::MessageDelta {
                                    turn_id: active_turn.clone(),
                                    channel: DeltaChannel::Assistant,
                                    text: delta.to_string(),
                                    raw: None,
                                })
                                .await;
                        }
                    }
                    "item/reasoning/textDelta" | "item/reasoning/summaryTextDelta" => {
                        if let Some(delta) = params.get("delta").and_then(Value::as_str) {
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
                    "item/started" => {
                        if let Some(item) = params.get("item") {
                            let kind = item.get("type").and_then(Value::as_str).unwrap_or("");
                            if kind == "commandExecution" || kind == "mcpToolCall" {
                                let call_id = item
                                    .get("id")
                                    .and_then(Value::as_str)
                                    .unwrap_or("call")
                                    .to_string();
                                let _ = tx_out
                                    .send(DriverEvent::ToolCallStarted {
                                        call_id,
                                        name: kind.to_string(),
                                        input: item.clone(),
                                        raw: Some(val.clone()),
                                    })
                                    .await;
                            }
                        }
                    }
                    "item/completed" => {
                        if let Some(item) = params.get("item") {
                            let kind = item.get("type").and_then(Value::as_str).unwrap_or("");
                            if kind == "commandExecution" || kind == "mcpToolCall" {
                                let call_id = item
                                    .get("id")
                                    .and_then(Value::as_str)
                                    .unwrap_or("call")
                                    .to_string();
                                let _ = tx_out
                                    .send(DriverEvent::ToolCallOutput {
                                        call_id,
                                        output: item.clone(),
                                        is_error: item.get("status").and_then(Value::as_str)
                                            == Some("failed"),
                                        raw: Some(val.clone()),
                                    })
                                    .await;
                            }
                        }
                    }
                    "turn/completed" => {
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

        Ok((Box::new(handle), event_rx))
    }
}
