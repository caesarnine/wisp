use crate::teleport::home_dir;
use crate::{
    AgentDriver, DriverCapabilities, DriverDiagnostic, DriverEvent, DriverHandle,
    DriverModelCatalog, DriverStartContext, binary_in_path, resolve_binary_path, run_probe_cmd,
};
use anyhow::{Context, Result, bail};
use async_trait::async_trait;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicI64, Ordering};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{Mutex, mpsc};
use wisp_proto::{ApprovalDecision, DeltaChannel, DriverHealth, PromptMode, new_turn_id};

/// Generic Agent Client Protocol (ACP) JSON-RPC 2.0 driver over stdio.
///
/// Works with any ACP-compliant coding agent (OpenCode `opencode acp`, `claude-code-acp`,
/// `codex-acp`, Zed ACP adapters, Kiro, or a custom binary configured via `WISP_ACP_CMD`).
pub struct AcpDriver {
    pub command: Option<String>,
    pub args: Vec<String>,
}

impl Default for AcpDriver {
    fn default() -> Self {
        Self {
            command: None,
            args: Vec::new(),
        }
    }
}

impl AcpDriver {
    pub fn with_command(command: impl Into<String>, args: Vec<String>) -> Self {
        Self {
            command: Some(command.into()),
            args,
        }
    }

    /// Resolve the ACP executable + args from explicit config, `WISP_ACP_CMD`, or known ACP CLIs on PATH.
    fn resolve_launch(&self) -> Option<(String, Vec<String>)> {
        if let Some(ref cmd) = self.command {
            if binary_in_path(cmd) {
                return Some((cmd.clone(), self.args.clone()));
            }
            return None;
        }
        if let Ok(raw) = std::env::var("WISP_ACP_CMD") {
            let parts: Vec<String> = raw.split_whitespace().map(String::from).collect();
            if let Some((first, rest)) = parts.split_first() {
                if binary_in_path(first) {
                    return Some((first.clone(), rest.to_vec()));
                }
            }
        }
        for (bin, args) in [
            ("opencode", vec!["acp".to_string()]),
            ("claude-code-acp", Vec::new()),
            ("codex-acp", Vec::new()),
            ("gemini-acp", Vec::new()),
        ] {
            if binary_in_path(bin) {
                return Some((bin.to_string(), args));
            }
        }
        // Check official native OpenCode install paths (~/.opencode/bin/opencode, ~/.local/bin/opencode)
        for cand in [
            home_dir().join(".opencode/bin/opencode"),
            home_dir().join(".local/bin/opencode"),
        ] {
            if cand.is_file() {
                return Some((cand.display().to_string(), vec!["acp".to_string()]));
            }
        }
        None
    }
}

#[derive(Debug, Clone)]
struct AcpPermissionOption {
    option_id: String,
    kind: String,
}

struct AcpPendingPermission {
    jsonrpc_id: Value,
    options: Vec<AcpPermissionOption>,
}

struct AcpHandle {
    stdin: Arc<Mutex<ChildStdin>>,
    child: Arc<Mutex<Child>>,
    next_id: Arc<AtomicI64>,
    session_id: Arc<Mutex<Option<String>>>,
    active_turn_id: Arc<Mutex<Option<String>>>,
    prompt_rpc_ids: Arc<Mutex<HashSet<i64>>>,
    pending_permissions: Arc<Mutex<HashMap<String, AcpPendingPermission>>>,
}

impl AcpHandle {
    async fn write_json(&self, val: &Value) -> Result<()> {
        let mut line = serde_json::to_string(val)?;
        line.push('\n');
        let mut stdin = self.stdin.lock().await;
        stdin.write_all(line.as_bytes()).await?;
        stdin.flush().await?;
        Ok(())
    }

    fn alloc_id(&self) -> i64 {
        self.next_id.fetch_add(1, Ordering::Relaxed)
    }
}

#[async_trait]
impl DriverHandle for AcpHandle {
    async fn send_turn(
        &self,
        prompt: &str,
        _mode: PromptMode,
        _attachments: &[PathBuf],
    ) -> Result<()> {
        // Wait briefly for startup session/new response if still initializing
        let mut sid = self.session_id.lock().await.clone();
        for _ in 0..40 {
            if sid.is_some() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
            sid = self.session_id.lock().await.clone();
        }
        let session_id = sid.unwrap_or_else(|| "default".to_string());

        let turn_id = new_turn_id();
        *self.active_turn_id.lock().await = Some(turn_id);

        let id = self.alloc_id();
        self.prompt_rpc_ids.lock().await.insert(id);
        let frame = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "session/prompt",
            "params": {
                "sessionId": session_id,
                "prompt": [
                    {
                        "type": "text",
                        "text": prompt,
                    }
                ]
            }
        });
        self.write_json(&frame).await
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

        let (rpc_id, options) = match pending {
            Some(p) => (p.jsonrpc_id, p.options),
            None => (
                vendor_request_id
                    .parse::<i64>()
                    .map(Value::from)
                    .unwrap_or_else(|_| Value::String(vendor_request_id.to_string())),
                Vec::new(),
            ),
        };

        let outcome = match decision {
            ApprovalDecision::AllowOnce => {
                let picked = options
                    .iter()
                    .find(|o| o.kind == "allow_once")
                    .or_else(|| options.iter().find(|o| o.kind.starts_with("allow")))
                    .map(|o| o.option_id.clone())
                    .unwrap_or_else(|| "allow_once".into());
                json!({ "outcome": "selected", "optionId": picked })
            }
            ApprovalDecision::AllowSession => {
                let picked = options
                    .iter()
                    .find(|o| o.kind == "allow_always")
                    .or_else(|| options.iter().find(|o| o.kind.starts_with("allow")))
                    .map(|o| o.option_id.clone())
                    .unwrap_or_else(|| "allow_always".into());
                json!({ "outcome": "selected", "optionId": picked })
            }
            ApprovalDecision::Deny { .. } => {
                if let Some(opt) = options.iter().find(|o| o.kind.starts_with("reject")) {
                    json!({ "outcome": "selected", "optionId": opt.option_id })
                } else {
                    json!({ "outcome": "cancelled" })
                }
            }
        };

        let frame = json!({
            "jsonrpc": "2.0",
            "id": rpc_id,
            "result": {
                "outcome": outcome
            }
        });
        self.write_json(&frame).await
    }

    async fn update_config(
        &self,
        model: Option<&str>,
        effort: Option<&str>,
        _permission_mode: Option<&str>,
    ) -> Result<bool> {
        let Some(sid) = self.session_id.lock().await.clone() else {
            return Ok(false);
        };
        if let Some(m) = model {
            let id = self.alloc_id();
            let frame = json!({
                "jsonrpc": "2.0",
                "id": id,
                "method": "session/set_config_option",
                "params": {
                    "sessionId": sid,
                    "configId": "model",
                    "value": m,
                }
            });
            self.write_json(&frame).await?;
        }
        if let Some(e) = effort {
            let id = self.alloc_id();
            let frame = json!({
                "jsonrpc": "2.0",
                "id": id,
                "method": "session/set_config_option",
                "params": {
                    "sessionId": sid,
                    "configId": "thought_level",
                    "value": e,
                }
            });
            self.write_json(&frame).await?;
        }
        Ok(model.is_some() || effort.is_some())
    }

    async fn interrupt(&self) -> Result<()> {
        let sid = self
            .session_id
            .lock()
            .await
            .clone()
            .unwrap_or_else(|| "default".into());
        self.write_json(&json!({
            "jsonrpc": "2.0",
            "method": "session/cancel",
            "params": { "sessionId": sid }
        }))
        .await
    }

    async fn shutdown(&self) -> Result<()> {
        let mut child = self.child.lock().await;
        let _ = child.kill().await;
        Ok(())
    }
}

#[async_trait]
impl AgentDriver for AcpDriver {
    fn name(&self) -> &'static str {
        "acp"
    }

    fn capabilities(&self) -> DriverCapabilities {
        DriverCapabilities {
            description: "Generic Agent Client Protocol (ACP) stdio agent (OpenCode, Zed ACP, claude-code-acp, or WISP_ACP_CMD)",
            structured_events: true,
            approvals: true,
            mid_turn_steer: false,
            native_teleport: false,
        }
    }

    fn is_available(&self) -> bool {
        self.resolve_launch().is_some()
    }

    fn diagnose(&self) -> DriverDiagnostic {
        let install_cmd = Some("curl -fsSL https://opencode.ai/v2/install | bash".to_string());
        let upgrade_cmd = Some("opencode upgrade || curl -fsSL https://opencode.ai/v2/install | bash".to_string());
        let catalog = DriverModelCatalog {
            models: Vec::new(),
            effort_levels: vec!["low".into(), "medium".into(), "high".into()],
            permission_modes: Vec::new(),
            supports_custom_model: true,
        };
        if let Some((bin, args)) = self.resolve_launch() {
            let resolved = resolve_binary_path(&bin)
                .map(|p| p.display().to_string())
                .unwrap_or(bin.clone());
            let is_opencode = bin == "opencode" || bin.ends_with("/opencode");
            let version = if is_opencode {
                run_probe_cmd(&resolved, &["--version"], 2500)
                    .filter(|o| o.status.success())
                    .and_then(|o| crate::extract_probe_version(&o))
            } else {
                None
            };
            let detail = if args.is_empty() {
                format!("Using `{bin}`")
            } else {
                format!("Using `{bin} {}`", args.join(" "))
            };
            DriverDiagnostic {
                available: true,
                health: DriverHealth::Ready,
                version,
                binary_path: Some(resolved),
                status_detail: Some(detail),
                install_command: install_cmd,
                upgrade_command: upgrade_cmd,
                login_command: None,
                catalog,
            }
        } else {
            DriverDiagnostic {
                available: false,
                health: DriverHealth::NotInstalled,
                version: None,
                binary_path: None,
                status_detail: Some(
                    "No ACP CLI found (install `opencode` or set `WISP_ACP_CMD`)".into(),
                ),
                install_command: install_cmd,
                upgrade_command: upgrade_cmd,
                login_command: None,
                catalog,
            }
        }
    }

    async fn start(
        &self,
        ctx: DriverStartContext,
    ) -> Result<(Box<dyn DriverHandle>, mpsc::Receiver<DriverEvent>)> {
        let Some((bin, args)) = self.resolve_launch() else {
            bail!(
                "no ACP agent binary found on PATH (install `opencode` / `claude-code-acp` or set WISP_ACP_CMD)"
            );
        };

        let mut cmd = Command::new(&bin);
        cmd.args(&args)
            .current_dir(&ctx.workspace_path)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        let mut child = cmd
            .spawn()
            .with_context(|| format!("spawning ACP agent '{bin}'"))?;
        let stdin = child.stdin.take().context("acp stdin missing")?;
        let stdout = child.stdout.take().context("acp stdout missing")?;
        let stderr = child.stderr.take();

        let stdin = Arc::new(Mutex::new(stdin));
        let child = Arc::new(Mutex::new(child));
        let next_id = Arc::new(AtomicI64::new(10));
        let session_id = Arc::new(Mutex::new(ctx.native_session_id.clone()));
        let active_turn_id = Arc::new(Mutex::new(None::<String>));
        let prompt_rpc_ids = Arc::new(Mutex::new(HashSet::<i64>::new()));
        let pending_permissions = Arc::new(Mutex::new(HashMap::<String, AcpPendingPermission>::new()));

        let (tx, rx) = mpsc::channel(256);

        // Build ACP-compliant MCP servers list if Wisp MCP bridge is active
        let mcp_servers = if let Some(ref mcp) = ctx.mcp {
            json!([{
                "name": "wisp",
                "command": mcp.wisp_binary,
                "args": [
                    "mcp-bridge",
                    "--daemon",
                    mcp.daemon_url,
                    "--session",
                    mcp.session_id
                ],
                "env": [
                    { "name": "WISP_DAEMON_URL", "value": mcp.daemon_url },
                    { "name": "WISP_SESSION_ID", "value": mcp.session_id },
                    { "name": "WISP_MCP_TOKEN", "value": mcp.token },
                ]
            }])
        } else {
            json!([])
        };

        // 1. Send ACP `initialize` (id=1)
        {
            let mut s = stdin.lock().await;
            let init = json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {
                    "protocolVersion": 1,
                    "clientCapabilities": {},
                    "clientInfo": {
                        "name": "wisp",
                        "version": env!("CARGO_PKG_VERSION"),
                    }
                }
            });
            let mut line = serde_json::to_string(&init)?;
            line.push('\n');
            s.write_all(line.as_bytes()).await?;

            // 2. Immediately open or load the ACP session (id=2)
            let cwd_str = ctx.workspace_path.display().to_string();
            let open_req = if let Some(ref existing_id) = ctx.native_session_id {
                json!({
                    "jsonrpc": "2.0",
                    "id": 2,
                    "method": "session/load",
                    "params": {
                        "sessionId": existing_id,
                        "cwd": cwd_str,
                        "mcpServers": mcp_servers,
                    }
                })
            } else {
                json!({
                    "jsonrpc": "2.0",
                    "id": 2,
                    "method": "session/new",
                    "params": {
                        "cwd": cwd_str,
                        "mcpServers": mcp_servers,
                    }
                })
            };
            let mut line2 = serde_json::to_string(&open_req)?;
            line2.push('\n');
            s.write_all(line2.as_bytes()).await?;
            s.flush().await?;
        }

        // Drain stderr so child never blocks on pipe buffer
        if let Some(err_stream) = stderr {
            tokio::spawn(async move {
                let mut err_lines = BufReader::new(err_stream).lines();
                while let Ok(Some(_)) = err_lines.next_line().await {}
            });
        }

        // Parse ACP JSON-RPC stdout frames
        let sid_ref = Arc::clone(&session_id);
        let turn_ref = Arc::clone(&active_turn_id);
        let prompt_ids_ref = Arc::clone(&prompt_rpc_ids);
        let perm_ref = Arc::clone(&pending_permissions);
        let stdin_cfg = Arc::clone(&stdin);
        let init_model = ctx.model.clone();
        let init_effort = ctx.effort.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
                    continue;
                };

                // JSON-RPC Notification or Server->Client Request
                if let Some(method) = val.get("method").and_then(Value::as_str) {
                    match method {
                        "session/update" => {
                            let update = val
                                .pointer("/params/update")
                                .or_else(|| val.get("params"))
                                .unwrap_or(&Value::Null);
                            let kind = update
                                .get("sessionUpdate")
                                .and_then(Value::as_str)
                                .unwrap_or("");
                            let turn_id = turn_ref
                                .lock()
                                .await
                                .clone()
                                .unwrap_or_else(|| "acp_turn".into());

                            match kind {
                                "agent_message_chunk" => {
                                    if let Some(text) = extract_acp_text(update) {
                                        let _ = tx
                                            .send(DriverEvent::MessageDelta {
                                                turn_id,
                                                channel: DeltaChannel::Assistant,
                                                text,
                                                raw: Some(val),
                                            })
                                            .await;
                                    }
                                }
                                "agent_thought_chunk" => {
                                    if let Some(text) = extract_acp_text(update) {
                                        let _ = tx
                                            .send(DriverEvent::MessageDelta {
                                                turn_id,
                                                channel: DeltaChannel::Reasoning,
                                                text,
                                                raw: Some(val),
                                            })
                                            .await;
                                    }
                                }
                                "tool_call" => {
                                    let call_id = update
                                        .get("toolCallId")
                                        .and_then(Value::as_str)
                                        .unwrap_or("acp_call")
                                        .to_string();
                                    let name = update
                                        .get("title")
                                        .or_else(|| update.get("kind"))
                                        .and_then(Value::as_str)
                                        .unwrap_or("tool")
                                        .to_string();
                                    let input = update
                                        .get("rawInput")
                                        .cloned()
                                        .unwrap_or_else(|| json!({}));
                                    let _ = tx
                                        .send(DriverEvent::ToolCallStarted {
                                            call_id,
                                            name,
                                            input,
                                            raw: Some(val),
                                        })
                                        .await;
                                }
                                "tool_call_update" => {
                                    let status = update
                                        .get("status")
                                        .and_then(Value::as_str)
                                        .unwrap_or("");
                                    if status == "completed" || status == "failed" {
                                        let call_id = update
                                            .get("toolCallId")
                                            .and_then(Value::as_str)
                                            .unwrap_or("acp_call")
                                            .to_string();
                                        let output = update
                                            .get("rawOutput")
                                            .or_else(|| update.get("content"))
                                            .cloned()
                                            .unwrap_or_else(|| json!({ "status": status }));
                                        let _ = tx
                                            .send(DriverEvent::ToolCallOutput {
                                                call_id,
                                                output,
                                                is_error: status == "failed",
                                                raw: Some(val),
                                            })
                                            .await;
                                    }
                                }
                                _ => {}
                            }
                        }
                        "session/request_permission" => {
                            let rpc_id = val.get("id").cloned().unwrap_or(json!(0));
                            let req_key = match &rpc_id {
                                Value::String(s) => s.clone(),
                                other => other.to_string(),
                            };
                            let params = val.get("params").unwrap_or(&Value::Null);
                            let tool_call = params.get("toolCall").unwrap_or(&Value::Null);
                            let tool = tool_call
                                .get("kind")
                                .or_else(|| tool_call.get("title"))
                                .and_then(Value::as_str)
                                .unwrap_or("tool")
                                .to_string();
                            let summary = tool_call
                                .get("title")
                                .and_then(Value::as_str)
                                .unwrap_or("Approve ACP tool execution")
                                .to_string();
                            let args = tool_call
                                .get("rawInput")
                                .cloned()
                                .unwrap_or_else(|| tool_call.clone());

                            let mut parsed_opts = Vec::new();
                            if let Some(arr) = params.get("options").and_then(Value::as_array) {
                                for o in arr {
                                    if let Some(oid) = o.get("optionId").and_then(Value::as_str) {
                                        parsed_opts.push(AcpPermissionOption {
                                            option_id: oid.to_string(),
                                            kind: o
                                                .get("kind")
                                                .and_then(Value::as_str)
                                                .unwrap_or("allow_once")
                                                .to_string(),
                                        });
                                    }
                                }
                            }
                            perm_ref.lock().await.insert(
                                req_key.clone(),
                                AcpPendingPermission {
                                    jsonrpc_id: rpc_id,
                                    options: parsed_opts,
                                },
                            );

                            let _ = tx
                                .send(DriverEvent::ApprovalRequested {
                                    vendor_request_id: req_key,
                                    tool,
                                    summary,
                                    args,
                                })
                                .await;
                        }
                        _ => {}
                    }
                    continue;
                }

                // JSON-RPC Responses (`id` + `result` or `error`)
                if let Some(id_val) = val.get("id") {
                    if let Some(err) = val.get("error") {
                        let msg = err
                            .get("message")
                            .and_then(Value::as_str)
                            .unwrap_or("ACP error")
                            .to_string();
                        let _ = tx.send(DriverEvent::Error { message: msg }).await;
                        continue;
                    }
                    if let Some(result) = val.get("result") {
                        // id=2 is session/new or session/load
                        if id_val.as_i64() == Some(2) {
                            if let Some(sid) = result.get("sessionId").and_then(Value::as_str) {
                                *sid_ref.lock().await = Some(sid.to_string());
                                let _ = tx
                                    .send(DriverEvent::NativeSessionBound {
                                        native_id: sid.to_string(),
                                    })
                                    .await;
                                // Apply initial model / effort via ACP session/set_config_option (ids 3 & 4)
                                if init_model.is_some() || init_effort.is_some() {
                                    let mut s = stdin_cfg.lock().await;
                                    if let Some(ref m) = init_model {
                                        let req = json!({
                                            "jsonrpc": "2.0",
                                            "id": 3,
                                            "method": "session/set_config_option",
                                            "params": {
                                                "sessionId": sid,
                                                "configId": "model",
                                                "value": m,
                                            }
                                        });
                                        if let Ok(mut line) = serde_json::to_string(&req) {
                                            line.push('\n');
                                            let _ = s.write_all(line.as_bytes()).await;
                                        }
                                    }
                                    if let Some(ref e) = init_effort {
                                        let req = json!({
                                            "jsonrpc": "2.0",
                                            "id": 4,
                                            "method": "session/set_config_option",
                                            "params": {
                                                "sessionId": sid,
                                                "configId": "thought_level",
                                                "value": e,
                                            }
                                        });
                                        if let Ok(mut line) = serde_json::to_string(&req) {
                                            line.push('\n');
                                            let _ = s.write_all(line.as_bytes()).await;
                                        }
                                    }
                                    let _ = s.flush().await;
                                }
                            }
                        } else if let Some(id_num) = id_val.as_i64() {
                            if prompt_ids_ref.lock().await.remove(&id_num) {
                                // Response to session/prompt -> turn completed!
                                let stop_reason = result
                                    .get("stopReason")
                                    .and_then(Value::as_str)
                                    .unwrap_or("end_turn")
                                    .to_string();
                                let turn_id = turn_ref
                                    .lock()
                                    .await
                                    .take()
                                    .unwrap_or_else(|| "acp_turn".into());
                                let _ = tx
                                    .send(DriverEvent::TurnCompleted {
                                        turn_id,
                                        usage: None,
                                        stop_reason,
                                        raw: Some(val),
                                    })
                                    .await;
                            }
                        }
                    }
                }
            }
            let _ = tx
                .send(DriverEvent::Exited {
                    reason: "acp process stdout closed".into(),
                })
                .await;
        });

        Ok((
            Box::new(AcpHandle {
                stdin,
                child,
                next_id,
                session_id,
                active_turn_id,
                prompt_rpc_ids,
                pending_permissions,
            }),
            rx,
        ))
    }
}

fn extract_acp_text(update: &Value) -> Option<String> {
    if let Some(t) = update.pointer("/content/text").and_then(Value::as_str) {
        return Some(t.to_string());
    }
    if let Some(t) = update.get("text").and_then(Value::as_str) {
        return Some(t.to_string());
    }
    None
}
