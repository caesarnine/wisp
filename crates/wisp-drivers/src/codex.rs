use crate::teleport::{
    Tier1StateEnvelope, find_file_recursive, home_dir, normalize_path_str,
    remap_workspace_in_jsonl,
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
use std::sync::atomic::{AtomicU64, Ordering};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{Mutex, mpsc};
use wisp_proto::{ApprovalDecision, DeltaChannel, PromptMode, new_turn_id};

/// Subprocess adapter driving OpenAI Codex via `codex app-server --listen stdio://` JSON-RPC 2.0.
pub struct CodexDriver {
    pub binary: String,
    /// Optional override for `CODEX_HOME` (defaults to env `CODEX_HOME` or `~/.codex`).
    pub config_dir: Option<PathBuf>,
}

impl Default for CodexDriver {
    fn default() -> Self {
        Self {
            binary: std::env::var("WISP_CODEX_BIN").unwrap_or_else(|_| "codex".into()),
            config_dir: None,
        }
    }
}

impl CodexDriver {
    fn effective_codex_home(&self) -> PathBuf {
        if let Some(ref dir) = self.config_dir {
            return dir.clone();
        }
        std::env::var("CODEX_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|_| home_dir().join(".codex"))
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

    async fn send_notification(&self, method: &str) -> Result<()> {
        let msg = json!({
            "jsonrpc": "2.0",
            "method": method,
        });
        self.write_json(&msg).await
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
            description: "OpenAI Codex CLI via `codex app-server` JSON-RPC 2.0 (thread/resume + Tier-1 teleport)",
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
            .args(["app-server", "--listen", "stdio://"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        if let Some(ref cfg_dir) = self.config_dir {
            let _ = std::fs::create_dir_all(cfg_dir);
            cmd.env("CODEX_HOME", cfg_dir);
        }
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
        let stderr = child.stderr.take();

        let (event_tx, event_rx) = mpsc::channel(256);
        let thread_id = Arc::new(Mutex::new(ctx.native_session_id.clone()));

        if let Some(stderr) = stderr {
            tokio::spawn(async move {
                let mut reader = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = reader.next_line().await {
                    let trimmed = line.trim();
                    if !trimmed.is_empty() {
                        tracing::debug!(driver = "codex", stderr = trimmed, "codex stderr");
                    }
                }
            });
        }

        let handle = CodexHandle {
            stdin: Arc::new(Mutex::new(stdin)),
            child: Arc::new(Mutex::new(child)),
            thread_id: thread_id.clone(),
            next_id: AtomicU64::new(1),
        };

        // JSON-RPC handshake required by `codex app-server`: initialize -> initialized -> thread/start|resume
        handle
            .send_rpc(
                "initialize",
                json!({
                    "clientInfo": { "name": "wisp", "version": env!("CARGO_PKG_VERSION") }
                }),
            )
            .await?;
        handle.send_notification("initialized").await?;

        let cwd_str = ctx.workspace_path.display().to_string();
        if let Some(native_id) = &ctx.native_session_id {
            handle
                .send_rpc(
                    "thread/resume",
                    json!({ "threadId": native_id, "cwd": cwd_str }),
                )
                .await?;
        } else {
            handle
                .send_rpc("thread/start", json!({ "cwd": cwd_str }))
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

    async fn export_native_state(
        &self,
        native_id: &str,
        workspace_path: &Path,
    ) -> Result<Option<Vec<u8>>> {
        let sessions_dir = self.effective_codex_home().join("sessions");
        let suffix = format!("{native_id}.jsonl");
        let Some(path) = find_file_recursive(&sessions_dir, &|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .map(|n| n.ends_with(&suffix))
                .unwrap_or(false)
        }) else {
            return Ok(None);
        };
        let filename = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(&suffix)
            .to_string();
        let jsonl = std::fs::read_to_string(&path)
            .with_context(|| format!("reading Codex rollout {}", path.display()))?;
        let env = Tier1StateEnvelope {
            version: 1,
            driver: "codex".into(),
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
        if env.driver != "codex" {
            bail!("expected codex Tier-1 state envelope, got '{}'", env.driver);
        }
        let remapped = remap_workspace_in_jsonl(&env.jsonl, old_workspace, new_workspace);
        let target_dir = self
            .effective_codex_home()
            .join("sessions")
            .join("teleported");
        std::fs::create_dir_all(&target_dir)?;
        let target_file = target_dir.join(&env.filename);
        std::fs::write(&target_file, remapped)
            .with_context(|| format!("writing remapped Codex rollout {}", target_file.display()))?;
        Ok(env.native_id)
    }
}
