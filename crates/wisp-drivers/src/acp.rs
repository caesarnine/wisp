use crate::teleport::home_dir;
use crate::{
    AgentDriver, DriverCapabilities, DriverDiagnostic, DriverEvent, DriverHandle,
    DriverModelCatalog, DriverStartContext, binary_in_path, encode_image_attachment,
    normalize_tool_kind, resolve_binary_path, run_probe_cmd,
};
use anyhow::{Context, Result, anyhow, bail};
use async_trait::async_trait;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{Mutex, mpsc, oneshot};
use wisp_proto::{
    ApprovalDecision, CompactionPhase, DeltaChannel, DriverHealth, HarnessCommand,
    InteractivePromptKind, PlanItem, PlanItemStatus, PromptMode, TokenUsage, ToolDeltaStream,
    new_turn_id,
};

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

/// Launch options allowing specialized ACP-backed drivers (such as `AntigravityDriver`) to share
/// the hardened ACP JSON-RPC transport while supplying driver-specific flags, env, and `_meta`.
pub(crate) struct AcpLaunchConfig {
    pub driver_label: String,
    pub binary: String,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
    pub session_meta: Option<Value>,
    pub mode_mapper: fn(&str) -> Option<&'static str>,
    pub bypass_requires_recycle: bool,
}

pub(crate) fn map_generic_acp_mode(mode: &str) -> Option<&'static str> {
    match mode.trim().to_ascii_lowercase().as_str() {
        "ask" | "manual" | "default" => Some("default"),
        "accept_edits" | "acceptedits" | "accept-edits" => Some("accept-edits"),
        "auto" => Some("auto"),
        "plan" => Some("plan"),
        "bypass" | "full_access" => Some("bypass"),
        _ => None,
    }
}

#[derive(Debug, Clone)]
struct AcpPermissionOption {
    option_id: String,
    kind: String,
}

#[derive(Debug, Clone)]
enum AcpPendingKind {
    Permission { options: Vec<AcpPermissionOption> },
    Elicitation,
}

struct AcpPendingRequest {
    jsonrpc_id: Value,
    kind: AcpPendingKind,
}

type RpcWaiterMap = Arc<Mutex<HashMap<i64, oneshot::Sender<Result<Value, (i64, String)>>>>>;

struct AcpHandle {
    stdin: Arc<Mutex<ChildStdin>>,
    child: Arc<Mutex<Child>>,
    next_id: Arc<AtomicI64>,
    session_id: Arc<Mutex<Option<String>>>,
    active_turn_id: Arc<Mutex<Option<String>>>,
    prompt_rpc_ids: Arc<Mutex<HashSet<i64>>>,
    compact_prompt_rpc_ids: Arc<Mutex<HashMap<i64, Option<u64>>>>,
    pending_requests: Arc<Mutex<HashMap<String, AcpPendingRequest>>>,
    rpc_waiters: RpcWaiterMap,
    available_modes: Arc<Mutex<Vec<String>>>,
    active_permission_mode: Arc<Mutex<Option<String>>>,
    last_usage: Arc<Mutex<Option<TokenUsage>>>,
    tx: mpsc::Sender<DriverEvent>,
    intentional_shutdown: Arc<AtomicBool>,
    supports_images: Arc<AtomicBool>,
    mode_mapper: fn(&str) -> Option<&'static str>,
    bypass_requires_recycle: bool,
}

impl AcpHandle {
    async fn write_json(&self, val: &Value) -> Result<()> {
        write_json_to(&self.stdin, val).await
    }

    fn alloc_id(&self) -> i64 {
        self.next_id.fetch_add(1, Ordering::Relaxed)
    }

    async fn call_rpc(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, (i64, String)> {
        let id = self.alloc_id();
        let (tx, rx) = oneshot::channel();
        self.rpc_waiters.lock().await.insert(id, tx);
        let frame = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        if let Err(err) = self.write_json(&frame).await {
            self.rpc_waiters.lock().await.remove(&id);
            return Err((-32000, format!("writing ACP {method}: {err}")));
        }
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err((-32000, format!("ACP closed while awaiting {method}"))),
            Err(_) => {
                self.rpc_waiters.lock().await.remove(&id);
                Err((-32000, format!("timed out awaiting ACP {method}")))
            }
        }
    }

    async fn apply_mode_if_supported(&self, sid: &str, mode: &str) -> Result<()> {
        let Some(mapped) = (self.mode_mapper)(mode) else {
            return Ok(());
        };
        let avail = self.available_modes.lock().await.clone();
        let chosen = if avail.is_empty() || avail.iter().any(|m| m == mapped) {
            mapped.to_string()
        } else if mapped == "auto" && avail.iter().any(|m| m == "accept-edits") {
            tracing::warn!(
                requested = mapped,
                fallback = "accept-edits",
                "ACP agent did not advertise `auto` mode; falling back to `accept-edits`"
            );
            "accept-edits".to_string()
        } else if avail.iter().any(|m| m == "default") {
            tracing::warn!(
                requested = mapped,
                fallback = "default",
                "ACP agent did not advertise requested mode; falling back to `default`"
            );
            "default".to_string()
        } else {
            return Ok(());
        };

        let id = self.alloc_id();
        let frame = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "session/set_mode",
            "params": {
                "sessionId": sid,
                "modeId": chosen,
            }
        });
        self.write_json(&frame).await
    }
}

async fn write_json_to(stdin: &Arc<Mutex<ChildStdin>>, val: &Value) -> Result<()> {
    let mut line = serde_json::to_string(val)?;
    line.push('\n');
    let mut s = stdin.lock().await;
    s.write_all(line.as_bytes()).await?;
    s.flush().await?;
    Ok(())
}

#[async_trait]
impl DriverHandle for AcpHandle {
    async fn send_turn(
        &self,
        prompt: &str,
        _mode: PromptMode,
        attachments: &[PathBuf],
    ) -> Result<()> {
        let sid = self
            .session_id
            .lock()
            .await
            .clone()
            .ok_or_else(|| anyhow!("ACP session is not initialized"))?;

        let turn_id = new_turn_id();
        *self.active_turn_id.lock().await = Some(turn_id);

        let mut blocks = Vec::new();
        let allow_images = self.supports_images.load(Ordering::Relaxed);
        for path in attachments {
            if allow_images {
                if let Some((mime, b64)) = encode_image_attachment(path) {
                    blocks.push(json!({
                        "type": "image",
                        "data": b64,
                        "mimeType": mime,
                    }));
                }
            }
        }
        blocks.push(json!({
            "type": "text",
            "text": prompt,
        }));

        let id = self.alloc_id();
        self.prompt_rpc_ids.lock().await.insert(id);
        let frame = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "session/prompt",
            "params": {
                "sessionId": sid,
                "prompt": blocks,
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
            .pending_requests
            .lock()
            .await
            .remove(vendor_request_id);

        let (rpc_id, kind) = match pending {
            Some(p) => (p.jsonrpc_id, p.kind),
            None => (
                vendor_request_id
                    .parse::<i64>()
                    .map(Value::from)
                    .unwrap_or_else(|_| Value::String(vendor_request_id.to_string())),
                AcpPendingKind::Permission {
                    options: Vec::new(),
                },
            ),
        };

        let result_body = match kind {
            AcpPendingKind::Elicitation => match decision {
                ApprovalDecision::Submit { answers, .. } => json!({
                    "action": "accept",
                    "content": answers,
                }),
                ApprovalDecision::AllowOnce | ApprovalDecision::AllowSession => json!({
                    "action": "accept",
                    "content": {},
                }),
                ApprovalDecision::Deny { .. } => json!({
                    "action": "decline",
                }),
            },
            AcpPendingKind::Permission { options } => {
                let outcome = match decision {
                    ApprovalDecision::AllowOnce | ApprovalDecision::Submit { .. } => {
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
                json!({ "outcome": outcome })
            }
        };

        let frame = json!({
            "jsonrpc": "2.0",
            "id": rpc_id,
            "result": result_body,
        });
        self.write_json(&frame).await
    }

    async fn update_config(
        &self,
        model: Option<&str>,
        effort: Option<&str>,
        permission_mode: Option<&str>,
    ) -> Result<bool> {
        let Some(sid) = self.session_id.lock().await.clone() else {
            return Ok(false);
        };

        let prev_perm = {
            let mut p = self.active_permission_mode.lock().await;
            let prev = p.clone();
            *p = permission_mode.map(String::from);
            prev
        };

        if self.bypass_requires_recycle {
            let was_bypass = prev_perm
                .as_deref()
                .map(|m| m.eq_ignore_ascii_case("bypass") || m.eq_ignore_ascii_case("full_access"))
                .unwrap_or(false);
            let now_bypass = permission_mode
                .map(|m| m.eq_ignore_ascii_case("bypass") || m.eq_ignore_ascii_case("full_access"))
                .unwrap_or(false);
            if was_bypass != now_bypass {
                return Ok(false);
            }
        }

        if let Some(m) = model.map(str::trim).filter(|s| !s.is_empty()) {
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
        let is_orchestrator = model
            .map(|m| m.to_ascii_lowercase().contains("orchestrator"))
            .unwrap_or(false);
        if !is_orchestrator {
            if let Some(e) = effort.map(str::trim).filter(|s| !s.is_empty()) {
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
        }
        if let Some(pm) = permission_mode.map(str::trim).filter(|s| !s.is_empty()) {
            self.apply_mode_if_supported(&sid, pm).await?;
        }
        Ok(model.is_some() || effort.is_some() || permission_mode.is_some())
    }

    async fn compact(&self, instructions: Option<&str>) -> Result<()> {
        let sid = self
            .session_id
            .lock()
            .await
            .clone()
            .ok_or_else(|| anyhow!("ACP session is not initialized"))?;
        let clean_inst = instructions.map(str::trim).filter(|s| !s.is_empty());
        let mut params = json!({ "sessionId": sid });
        if let Some(inst) = clean_inst {
            params["instructions"] = Value::String(inst.to_string());
        }
        match self
            .call_rpc("session/compact", params, Duration::from_secs(30))
            .await
        {
            Ok(_) => Ok(()),
            Err((-32601, _)) => {
                // Agent (e.g. `agy acp`) does not implement `session/compact` RPC directly,
                // instead handling `/compact` as a slash command via `session/prompt`.
                let tokens_before = self
                    .last_usage
                    .lock()
                    .await
                    .as_ref()
                    .and_then(|u| u.context_tokens);
                let _ = self
                    .tx
                    .send(DriverEvent::CompactionEvent {
                        phase: CompactionPhase::Started,
                        trigger: Some("manual".into()),
                        tokens_before,
                        tokens_after: None,
                        summary: None,
                    })
                    .await;
                let prompt_text = match clean_inst {
                    Some(inst) => format!("/compact {inst}"),
                    None => "/compact".to_string(),
                };
                let turn_id = new_turn_id();
                *self.active_turn_id.lock().await = Some(turn_id);
                let id = self.alloc_id();
                self.prompt_rpc_ids.lock().await.insert(id);
                self.compact_prompt_rpc_ids
                    .lock()
                    .await
                    .insert(id, tokens_before);
                let frame = json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "method": "session/prompt",
                    "params": {
                        "sessionId": sid,
                        "prompt": [{ "type": "text", "text": prompt_text }],
                    }
                });
                self.write_json(&frame).await
            }
            Err((_, msg)) => Err(anyhow!("ACP compaction failed: {msg}")),
        }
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
        self.intentional_shutdown.store(true, Ordering::Relaxed);
        let mut child = self.child.lock().await;
        let _ = child.kill().await;
        Ok(())
    }
}

pub(crate) async fn start_acp_session(
    cfg: AcpLaunchConfig,
    ctx: DriverStartContext,
) -> Result<(Box<dyn DriverHandle>, mpsc::Receiver<DriverEvent>)> {
    let mut cmd = Command::new(&cfg.binary);
    cmd.args(&cfg.args)
        .current_dir(&ctx.workspace_path)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    for (k, v) in &cfg.env {
        cmd.env(k, v);
    }

    let mut child = cmd
        .spawn()
        .with_context(|| format!("spawning {} agent '{}'", cfg.driver_label, cfg.binary))?;
    let stdin = child.stdin.take().context("acp stdin missing")?;
    let stdout = child.stdout.take().context("acp stdout missing")?;
    let stderr = child.stderr.take();

    let stderr_tail = stderr
        .map(|s| crate::process::spawn_stderr_tail(s, 16))
        .unwrap_or_else(|| Arc::new(Mutex::new(Vec::new())));

    let stdin = Arc::new(Mutex::new(stdin));
    let child_arc = Arc::new(Mutex::new(child));
    let next_id = Arc::new(AtomicI64::new(10));
    let session_id = Arc::new(Mutex::new(ctx.native_session_id.clone()));
    let active_turn_id = Arc::new(Mutex::new(None::<String>));
    let prompt_rpc_ids = Arc::new(Mutex::new(HashSet::<i64>::new()));
    let compact_prompt_rpc_ids = Arc::new(Mutex::new(HashMap::<i64, Option<u64>>::new()));
    let pending_requests = Arc::new(Mutex::new(HashMap::<String, AcpPendingRequest>::new()));
    let rpc_waiters: RpcWaiterMap = Arc::new(Mutex::new(HashMap::new()));
    let available_modes = Arc::new(Mutex::new(Vec::<String>::new()));
    let last_usage_shared = Arc::new(Mutex::new(None::<TokenUsage>));
    let intentional_shutdown = Arc::new(AtomicBool::new(false));
    let suppress_replay = Arc::new(AtomicBool::new(false));
    let supports_images = Arc::new(AtomicBool::new(true));

    let (tx, rx) = mpsc::channel(256);

    // Spawn stdout JSON-RPC reader BEFORE handshake so synchronous `call_rpc` works cleanly.
    let turn_ref = Arc::clone(&active_turn_id);
    let prompt_ids_ref = Arc::clone(&prompt_rpc_ids);
    let compact_ids_ref = Arc::clone(&compact_prompt_rpc_ids);
    let req_ref = Arc::clone(&pending_requests);
    let waiters_ref = Arc::clone(&rpc_waiters);
    let usage_ref = Arc::clone(&last_usage_shared);
    let shutdown_ref = Arc::clone(&intentional_shutdown);
    let suppress_ref = Arc::clone(&suppress_replay);
    let child_reap = Arc::clone(&child_arc);
    let tx_out = tx.clone();
    let driver_label = cfg.driver_label.clone();

    tokio::spawn(async move {
        let mut lines = BufReader::new(stdout).lines();
        let mut last_commands_sig: Option<String> = None;

        while let Ok(Some(line)) = lines.next_line().await {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
                continue;
            };

            // 1. JSON-RPC Notification or Server->Client Request
            if let Some(method) = val.get("method").and_then(Value::as_str) {
                match method {
                    "session/update" => {
                        if suppress_ref.load(Ordering::Relaxed) {
                            continue;
                        }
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
                                    let _ = tx_out
                                        .send(DriverEvent::MessageDelta {
                                            turn_id,
                                            channel: DeltaChannel::Assistant,
                                            text,
                                            parent_call_id: None,
                                            raw: Some(val),
                                        })
                                        .await;
                                }
                            }
                            "agent_thought_chunk" => {
                                if let Some(text) = extract_acp_text(update) {
                                    let _ = tx_out
                                        .send(DriverEvent::MessageDelta {
                                            turn_id,
                                            channel: DeltaChannel::Reasoning,
                                            text,
                                            parent_call_id: None,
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
                                let raw_kind = update.get("kind").and_then(Value::as_str);
                                let name = update
                                    .get("title")
                                    .or_else(|| update.get("kind"))
                                    .and_then(Value::as_str)
                                    .unwrap_or("tool")
                                    .to_string();
                                let tool_kind = raw_kind
                                    .and_then(normalize_acp_kind)
                                    .or_else(|| normalize_tool_kind(&name))
                                    .map(String::from);
                                let mut input = update
                                    .get("rawInput")
                                    .cloned()
                                    .unwrap_or_else(|| json!({}));
                                if let Some(locs) = update.get("locations") {
                                    if let Some(obj) = input.as_object_mut() {
                                        if !obj.contains_key("file_path") && !obj.contains_key("path") {
                                            if let Some(p) = locs
                                                .as_array()
                                                .and_then(|a| a.first())
                                                .and_then(|l| l.get("path"))
                                                .and_then(Value::as_str)
                                            {
                                                obj.insert("path".into(), Value::String(p.into()));
                                            }
                                        }
                                    }
                                }
                                if let Some(plan_items) =
                                    extract_acp_tool_plan_items(update, &input)
                                {
                                    let _ = tx_out
                                        .send(DriverEvent::PlanUpdated {
                                            explanation: None,
                                            items: plan_items,
                                        })
                                        .await;
                                }
                                let _ = tx_out
                                    .send(DriverEvent::ToolCallStarted {
                                        call_id,
                                        name,
                                        input,
                                        parent_call_id: None,
                                        tool_kind,
                                        raw: Some(val),
                                    })
                                    .await;
                            }
                            "tool_call_update" => {
                                let call_id = update
                                    .get("toolCallId")
                                    .and_then(Value::as_str)
                                    .unwrap_or("acp_call")
                                    .to_string();
                                let status = update
                                    .get("status")
                                    .and_then(Value::as_str)
                                    .unwrap_or("");
                                if status == "completed" || status == "failed" {
                                    let output = normalize_acp_tool_output(update, status);
                                    let _ = tx_out
                                        .send(DriverEvent::ToolCallOutput {
                                            call_id,
                                            output,
                                            is_error: status == "failed",
                                            parent_call_id: None,
                                            raw: Some(val),
                                        })
                                        .await;
                                } else if let Some(chunk) = extract_acp_tool_delta(update) {
                                    let _ = tx_out
                                        .send(DriverEvent::ToolCallDelta {
                                            call_id,
                                            stream: ToolDeltaStream::Output,
                                            chunk,
                                            replace: false,
                                        })
                                        .await;
                                }
                            }
                            "plan" => {
                                let items = parse_acp_plan_entries(update);
                                let _ = tx_out
                                    .send(DriverEvent::PlanUpdated {
                                        explanation: update
                                            .get("explanation")
                                            .and_then(Value::as_str)
                                            .map(String::from),
                                        items,
                                    })
                                    .await;
                            }
                            "usage_update" => {
                                if let Some(usage) = parse_acp_usage(update) {
                                    *usage_ref.lock().await = Some(usage.clone());
                                    let _ = tx_out
                                        .send(DriverEvent::ContextUsageUpdated { usage })
                                        .await;
                                }
                            }
                            "available_commands_update" => {
                                let commands = parse_acp_commands(update);
                                if !commands.is_empty() {
                                    let sig = serde_json::to_string(&commands).ok();
                                    if sig.is_none() || sig != last_commands_sig {
                                        last_commands_sig = sig;
                                        let _ = tx_out
                                            .send(DriverEvent::CommandsUpdated { commands })
                                            .await;
                                    }
                                }
                            }
                            "compaction_update" => {
                                let status_str = update
                                    .get("status")
                                    .or_else(|| update.get("phase"))
                                    .and_then(Value::as_str)
                                    .unwrap_or("completed");
                                let phase = match status_str {
                                    "started" | "in_progress" | "compacting" => {
                                        CompactionPhase::Started
                                    }
                                    "failed" | "error" => CompactionPhase::Failed,
                                    _ => CompactionPhase::Completed,
                                };
                                let _ = tx_out
                                    .send(DriverEvent::CompactionEvent {
                                        phase,
                                        trigger: update
                                            .get("trigger")
                                            .and_then(Value::as_str)
                                            .map(String::from),
                                        tokens_before: update
                                            .get("tokensBefore")
                                            .or_else(|| update.get("preTokens"))
                                            .and_then(Value::as_u64),
                                        tokens_after: update
                                            .get("tokensAfter")
                                            .or_else(|| update.get("postTokens"))
                                            .and_then(Value::as_u64),
                                        summary: update
                                            .get("summary")
                                            .and_then(Value::as_str)
                                            .map(String::from),
                                    })
                                    .await;
                            }
                            "notice" => {
                                let body = update
                                    .get("message")
                                    .or_else(|| update.get("text"))
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .trim()
                                    .to_string();
                                if !body.is_empty() {
                                    let level = update
                                        .get("level")
                                        .or_else(|| update.get("severity"))
                                        .and_then(Value::as_str)
                                        .unwrap_or("info");
                                    if body.to_ascii_lowercase().contains("rate limit")
                                        || level == "rate_limit"
                                    {
                                        let _ = tx_out
                                            .send(DriverEvent::RateLimitNotice {
                                                status: level.to_string(),
                                                message: Some(body),
                                                resets_at_ms: None,
                                                utilization: None,
                                            })
                                            .await;
                                    } else {
                                        let _ = tx_out
                                            .send(DriverEvent::SystemNotice {
                                                category: level.to_string(),
                                                title: update
                                                    .get("title")
                                                    .and_then(Value::as_str)
                                                    .map(String::from),
                                                body,
                                            })
                                            .await;
                                    }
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
                        req_ref.lock().await.insert(
                            req_key.clone(),
                            AcpPendingRequest {
                                jsonrpc_id: rpc_id,
                                kind: AcpPendingKind::Permission {
                                    options: parsed_opts,
                                },
                            },
                        );

                        let _ = tx_out
                            .send(DriverEvent::ApprovalRequested {
                                vendor_request_id: req_key,
                                tool,
                                summary,
                                args,
                                prompt_kind: Some(InteractivePromptKind::ToolPermission),
                            })
                            .await;
                    }
                    "elicitation/create" => {
                        let rpc_id = val.get("id").cloned().unwrap_or(json!(0));
                        let req_key = match &rpc_id {
                            Value::String(s) => s.clone(),
                            other => other.to_string(),
                        };
                        let params = val.get("params").unwrap_or(&Value::Null);
                        let summary = params
                            .get("message")
                            .and_then(Value::as_str)
                            .unwrap_or("Agent requests structured input")
                            .to_string();
                        let schema = params
                            .get("requestedSchema")
                            .cloned()
                            .unwrap_or_else(|| json!({ "type": "object", "properties": {} }));
                        let title = params
                            .get("title")
                            .and_then(Value::as_str)
                            .map(String::from);

                        req_ref.lock().await.insert(
                            req_key.clone(),
                            AcpPendingRequest {
                                jsonrpc_id: rpc_id,
                                kind: AcpPendingKind::Elicitation,
                            },
                        );
                        let _ = tx_out
                            .send(DriverEvent::ApprovalRequested {
                                vendor_request_id: req_key,
                                tool: "elicitation".into(),
                                summary,
                                args: params.clone(),
                                prompt_kind: Some(InteractivePromptKind::Form { title, schema }),
                            })
                            .await;
                    }
                    _ => {}
                }
                continue;
            }

            // 2. JSON-RPC Responses (`id` + `result` or `error`)
            if let Some(id_num) = val.get("id").and_then(Value::as_i64) {
                if let Some(waiter) = waiters_ref.lock().await.remove(&id_num) {
                    if let Some(err) = val.get("error") {
                        let code = err.get("code").and_then(Value::as_i64).unwrap_or(-32000);
                        let msg = err
                            .get("message")
                            .and_then(Value::as_str)
                            .unwrap_or("ACP error")
                            .to_string();
                        let _ = waiter.send(Err((code, msg)));
                    } else {
                        let _ = waiter.send(Ok(val.get("result").cloned().unwrap_or(Value::Null)));
                    }
                    continue;
                }

                if let Some(err) = val.get("error") {
                    let msg = err
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("ACP error")
                        .to_string();
                    let _ = tx_out.send(DriverEvent::Error { message: msg }).await;
                    if prompt_ids_ref.lock().await.remove(&id_num) {
                        if let Some(tokens_before) = compact_ids_ref.lock().await.remove(&id_num) {
                            let _ = tx_out
                                .send(DriverEvent::CompactionEvent {
                                    phase: CompactionPhase::Failed,
                                    trigger: Some("manual".into()),
                                    tokens_before,
                                    tokens_after: None,
                                    summary: None,
                                })
                                .await;
                        }
                        let turn_id = turn_ref
                            .lock()
                            .await
                            .take()
                            .unwrap_or_else(|| "acp_turn".into());
                        let last_u = usage_ref.lock().await.clone();
                        let _ = tx_out
                            .send(DriverEvent::TurnCompleted {
                                turn_id,
                                usage: last_u,
                                stop_reason: "error".into(),
                                raw: Some(val),
                            })
                            .await;
                    }
                    continue;
                }

                if let Some(result) = val.get("result") {
                    if prompt_ids_ref.lock().await.remove(&id_num) {
                        let stop_reason = result
                            .get("stopReason")
                            .and_then(Value::as_str)
                            .unwrap_or("end_turn")
                            .to_string();
                        let prev_ctx = usage_ref.lock().await.clone();
                        let had_live_ctx = prev_ctx
                            .as_ref()
                            .map(|u| u.context_window.is_some())
                            .unwrap_or(false);
                        let usage = match (result.get("usage").and_then(parse_acp_usage), prev_ctx)
                        {
                            (Some(mut turn_u), Some(live)) => {
                                // `usage_update` carries exact live context window occupancy (`used`/`size`),
                                // while `session/prompt` result carries cumulative multi-step turn tokens.
                                if live.context_window.is_some() {
                                    if turn_u.context_window.is_none() {
                                        turn_u.context_window = live.context_window;
                                    }
                                    if live.context_tokens.is_some() {
                                        turn_u.context_tokens = live.context_tokens;
                                    }
                                }
                                Some(turn_u)
                            }
                            (Some(turn_u), None) => Some(turn_u),
                            (None, Some(live)) => Some(live),
                            (None, None) => None,
                        };
                        if let Some(ref u) = usage {
                            *usage_ref.lock().await = Some(u.clone());
                            if !had_live_ctx {
                                let _ = tx_out
                                    .send(DriverEvent::ContextUsageUpdated { usage: u.clone() })
                                    .await;
                            }
                        }
                        if let Some(tokens_before) = compact_ids_ref.lock().await.remove(&id_num) {
                            let tokens_after = usage.as_ref().and_then(|u| u.context_tokens);
                            let _ = tx_out
                                .send(DriverEvent::CompactionEvent {
                                    phase: CompactionPhase::Completed,
                                    trigger: Some("manual".into()),
                                    tokens_before,
                                    tokens_after,
                                    summary: None,
                                })
                                .await;
                        }
                        let turn_id = turn_ref
                            .lock()
                            .await
                            .take()
                            .unwrap_or_else(|| "acp_turn".into());
                        let _ = tx_out
                            .send(DriverEvent::TurnCompleted {
                                turn_id,
                                usage,
                                stop_reason,
                                raw: Some(val),
                            })
                            .await;
                    }
                }
            }
        }

        // Fail any pending RPC waiters on stdout EOF
        {
            let mut waiters = waiters_ref.lock().await;
            for (_, w) in waiters.drain() {
                let _ = w.send(Err((-32000, format!("{driver_label} closed stdout"))));
            }
        }

        let (err_opt, reason) =
            crate::process::reap_child_exit(&child_reap, &stderr_tail, &driver_label).await;
        if !shutdown_ref.load(Ordering::Relaxed) {
            if let Some(message) = err_opt {
                let _ = tx_out.send(DriverEvent::Error { message }).await;
            }
        }
        let _ = tx_out.send(DriverEvent::Exited { reason }).await;
    });

    let handle = AcpHandle {
        stdin,
        child: child_arc,
        next_id,
        session_id,
        active_turn_id,
        prompt_rpc_ids,
        compact_prompt_rpc_ids,
        pending_requests,
        rpc_waiters,
        available_modes,
        active_permission_mode: Arc::new(Mutex::new(ctx.permission_mode.clone())),
        last_usage: last_usage_shared,
        tx: tx.clone(),
        intentional_shutdown,
        supports_images,
        mode_mapper: cfg.mode_mapper,
        bypass_requires_recycle: cfg.bypass_requires_recycle,
    };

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

    // 1. Synchronous `initialize` handshake
    let init_res = handle
        .call_rpc(
            "initialize",
            json!({
                "protocolVersion": 1,
                "clientCapabilities": {},
                "clientInfo": {
                    "name": "wisp",
                    "version": env!("CARGO_PKG_VERSION"),
                }
            }),
            Duration::from_secs(12),
        )
        .await
        .map_err(|(code, msg)| {
            if code == -32000 && msg.to_ascii_lowercase().contains("auth") {
                anyhow!("{} authentication required: {msg}", cfg.driver_label)
            } else {
                anyhow!("{} initialize failed ({code}): {msg}", cfg.driver_label)
            }
        })?;

    let supports_resume = init_res
        .pointer("/agentCapabilities/sessionCapabilities/resume")
        .map(|v| !v.is_null() && v.as_bool() != Some(false))
        .unwrap_or(false);
    let agent_supports_images = init_res
        .pointer("/agentCapabilities/promptCapabilities/image")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    handle
        .supports_images
        .store(agent_supports_images, Ordering::Relaxed);

    // 2. Open or cleanly resume the ACP session (preferring `session/resume` to avoid replay duplication)
    let cwd_str = ctx.workspace_path.display().to_string();
    let mut new_params = json!({
        "cwd": cwd_str,
        "mcpServers": mcp_servers,
    });
    if let Some(ref meta) = cfg.session_meta {
        new_params["_meta"] = meta.clone();
    }

    let open_res = if let Some(ref existing_id) = ctx.native_session_id {
        let mut resume_params = new_params.clone();
        resume_params["sessionId"] = Value::String(existing_id.clone());

        let resume_attempt = if supports_resume {
            handle
                .call_rpc("session/resume", resume_params.clone(), Duration::from_secs(12))
                .await
        } else {
            suppress_replay.store(true, Ordering::Relaxed);
            let res = handle
                .call_rpc("session/load", resume_params, Duration::from_secs(15))
                .await;
            suppress_replay.store(false, Ordering::Relaxed);
            res
        };

        match resume_attempt {
            Ok(v) => v,
            Err((code, msg)) => {
                // -32002 (session not found) or unsupported resume -> fall back gracefully to session/new
                tracing::warn!(
                    driver = %cfg.driver_label,
                    code,
                    %msg,
                    "ACP session resume failed; opening fresh session"
                );
                handle
                    .call_rpc("session/new", new_params, Duration::from_secs(12))
                    .await
                    .map_err(|(c, m)| anyhow!("{} session/new failed ({c}): {m}", cfg.driver_label))?
            }
        }
    } else {
        handle
            .call_rpc("session/new", new_params, Duration::from_secs(12))
            .await
            .map_err(|(c, m)| anyhow!("{} session/new failed ({c}): {m}", cfg.driver_label))?
    };

    let bound_sid = open_res
        .get("sessionId")
        .and_then(Value::as_str)
        .map(String::from)
        .or_else(|| ctx.native_session_id.clone())
        .unwrap_or_else(|| "default".to_string());

    *handle.session_id.lock().await = Some(bound_sid.clone());
    let _ = tx
        .send(DriverEvent::NativeSessionBound {
            native_id: bound_sid.clone(),
        })
        .await;

    // Record advertised modeIds so we downgrade gracefully if e.g. `auto` is absent on Linux containers
    if let Some(arr) = open_res
        .pointer("/modes/availableModes")
        .and_then(Value::as_array)
    {
        let ids: Vec<String> = arr
            .iter()
            .filter_map(|m| {
                m.get("id")
                    .or_else(|| m.get("modeId"))
                    .and_then(Value::as_str)
                    .map(String::from)
            })
            .collect();
        *handle.available_modes.lock().await = ids;
    }

    // Apply initial model / effort / permission mode cleanly
    if let Some(ref m) = ctx.model.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let id = handle.alloc_id();
        let _ = handle
            .write_json(&json!({
                "jsonrpc": "2.0",
                "id": id,
                "method": "session/set_config_option",
                "params": {
                    "sessionId": bound_sid,
                    "configId": "model",
                    "value": m,
                }
            }))
            .await;
    }
    if let Some(ref e) = ctx.effort.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let id = handle.alloc_id();
        let _ = handle
            .write_json(&json!({
                "jsonrpc": "2.0",
                "id": id,
                "method": "session/set_config_option",
                "params": {
                    "sessionId": bound_sid,
                    "configId": "thought_level",
                    "value": e,
                }
            }))
            .await;
    }
    if let Some(pm) = ctx
        .permission_mode
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let _ = handle.apply_mode_if_supported(&bound_sid, pm).await;
    }

    Ok((Box::new(handle), rx))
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
            supports_compaction: true,
            supports_images: true,
        }
    }

    fn is_available(&self) -> bool {
        self.resolve_launch().is_some()
    }

    fn diagnose(&self) -> DriverDiagnostic {
        let install_cmd = Some("curl -fsSL https://opencode.ai/v2/install | bash".to_string());
        let upgrade_cmd =
            Some("opencode upgrade || curl -fsSL https://opencode.ai/v2/install | bash".to_string());
        let catalog = DriverModelCatalog {
            models: Vec::new(),
            effort_levels: vec!["low".into(), "medium".into(), "high".into()],
            permission_modes: vec![
                "auto".into(),
                "accept_edits".into(),
                "ask".into(),
                "plan".into(),
            ],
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
        start_acp_session(
            AcpLaunchConfig {
                driver_label: "acp".into(),
                binary: bin,
                args,
                env: Vec::new(),
                session_meta: None,
                mode_mapper: map_generic_acp_mode,
                bypass_requires_recycle: false,
            },
            ctx,
        )
        .await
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

fn normalize_acp_kind(kind: &str) -> Option<&'static str> {
    match kind.trim().to_ascii_lowercase().as_str() {
        "read" => Some("read"),
        "edit" | "delete" | "move" => Some("edit"),
        "search" => Some("search"),
        "execute" | "bash" | "shell" => Some("execute"),
        "fetch" | "web" => Some("web"),
        "think" => None,
        other => normalize_tool_kind(other),
    }
}

fn extract_acp_tool_delta(update: &Value) -> Option<String> {
    if let Some(arr) = update.get("content").and_then(Value::as_array) {
        let mut out = String::new();
        for item in arr {
            if let Some(t) = item
                .pointer("/content/text")
                .or_else(|| item.get("text"))
                .and_then(Value::as_str)
            {
                if !out.is_empty() {
                    out.push('\n');
                }
                out.push_str(t);
            }
        }
        if !out.is_empty() {
            return Some(out);
        }
    }
    update
        .get("delta")
        .or_else(|| update.get("output"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(String::from)
}

fn normalize_acp_tool_output(update: &Value, status: &str) -> Value {
    let raw_out = update.get("rawOutput").filter(|v| {
        !v.is_null()
            && !v.as_object().map(|m| m.is_empty()).unwrap_or(false)
            && !v.as_str().map(|s| s.trim().is_empty()).unwrap_or(false)
    });
    if let Some(arr) = update.get("content").and_then(Value::as_array) {
        // Convert ACP structured `{ type: "diff", path, oldText, newText }` blocks for rich UI diff rendering.
        let diffs: Vec<Value> = arr
            .iter()
            .filter(|c| c.get("type").and_then(Value::as_str) == Some("diff"))
            .map(|c| {
                json!({
                    "type": "diff",
                    "path": c.get("path").cloned().unwrap_or(Value::Null),
                    "old_string": c.get("oldText").cloned().unwrap_or(Value::Null),
                    "new_string": c.get("newText").cloned().unwrap_or(Value::Null),
                })
            })
            .collect();
        if diffs.len() == 1 {
            return diffs.into_iter().next().unwrap();
        }
        if !diffs.is_empty() {
            return Value::Array(diffs);
        }
        if let Some(ro) = raw_out {
            return ro.clone();
        }
        if !arr.is_empty() {
            return Value::Array(arr.clone());
        }
    }
    if let Some(ro) = raw_out {
        return ro.clone();
    }
    json!({ "status": status })
}

fn extract_acp_tool_plan_items(update: &Value, input: &Value) -> Option<Vec<PlanItem>> {
    let raw_name = update
        .get("name")
        .or_else(|| update.get("title"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let lower = raw_name.to_ascii_lowercase();
    if !(lower.contains("update_steps") || lower == "todowrite" || lower == "update_plan") {
        return None;
    }
    let arr = input
        .get("steps")
        .or_else(|| input.get("todos"))
        .or_else(|| input.get("plan"))
        .and_then(Value::as_array)?;
    let items: Vec<PlanItem> = arr
        .iter()
        .enumerate()
        .filter_map(|(idx, e)| {
            let content = e
                .get("title")
                .or_else(|| e.get("content"))
                .or_else(|| e.get("step"))
                .and_then(Value::as_str)?
                .trim()
                .to_string();
            if content.is_empty() {
                return None;
            }
            let status = match e
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("pending")
                .to_ascii_lowercase()
                .as_str()
            {
                "in_progress" | "inprogress" | "running" => PlanItemStatus::InProgress,
                "completed" | "done" => PlanItemStatus::Completed,
                "cancelled" | "canceled" | "skipped" => PlanItemStatus::Cancelled,
                _ => PlanItemStatus::Pending,
            };
            Some(PlanItem {
                id: e
                    .get("id")
                    .and_then(Value::as_str)
                    .map(String::from)
                    .or_else(|| Some((idx + 1).to_string())),
                content,
                status,
                priority: e.get("priority").and_then(Value::as_str).map(String::from),
                active_form: None,
            })
        })
        .collect();
    if items.is_empty() { None } else { Some(items) }
}

fn parse_acp_plan_entries(update: &Value) -> Vec<PlanItem> {
    let Some(arr) = update.get("entries").and_then(Value::as_array) else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(|e| {
            let content = e.get("content").and_then(Value::as_str)?.trim().to_string();
            if content.is_empty() {
                return None;
            }
            let status = match e
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("pending")
                .to_ascii_lowercase()
                .as_str()
            {
                "in_progress" | "inprogress" | "running" => PlanItemStatus::InProgress,
                "completed" | "done" => PlanItemStatus::Completed,
                "cancelled" | "canceled" => PlanItemStatus::Cancelled,
                _ => PlanItemStatus::Pending,
            };
            Some(PlanItem {
                id: e.get("id").and_then(Value::as_str).map(String::from),
                content,
                status,
                priority: e.get("priority").and_then(Value::as_str).map(String::from),
                active_form: None,
            })
        })
        .collect()
}

fn parse_acp_usage(val: &Value) -> Option<TokenUsage> {
    let input = val
        .get("inputTokens")
        .or_else(|| val.get("input_tokens"))
        .and_then(Value::as_u64);
    let output = val
        .get("outputTokens")
        .or_else(|| val.get("output_tokens"))
        .and_then(Value::as_u64);
    let cache_read = val
        .get("cachedReadTokens")
        .or_else(|| val.get("cache_read_tokens"))
        .and_then(Value::as_u64);
    let cache_write = val
        .get("cachedWriteTokens")
        .or_else(|| val.get("cache_creation_tokens"))
        .and_then(Value::as_u64);
    let reasoning = val
        .get("thoughtTokens")
        .or_else(|| val.get("reasoningTokens"))
        .and_then(Value::as_u64);
    let context_tokens = val
        .get("used")
        .or_else(|| val.get("contextTokens"))
        .and_then(Value::as_u64)
        .or_else(|| input.map(|i| i + cache_read.unwrap_or(0) + cache_write.unwrap_or(0)));
    let context_window = val
        .get("size")
        .or_else(|| val.get("contextWindow"))
        .and_then(Value::as_u64);
    let cost_usd = val
        .pointer("/cost/amount")
        .or_else(|| val.get("costUsd"))
        .or_else(|| val.get("cost_usd"))
        .and_then(Value::as_f64);

    if input.is_none()
        && output.is_none()
        && context_tokens.is_none()
        && context_window.is_none()
        && cost_usd.is_none()
    {
        return None;
    }

    Some(TokenUsage {
        input_tokens: input.unwrap_or(0),
        output_tokens: output.unwrap_or(0),
        cache_read_tokens: cache_read,
        cache_creation_tokens: cache_write,
        reasoning_tokens: reasoning,
        context_tokens,
        context_window,
        cost_usd,
    })
}

fn parse_acp_commands(update: &Value) -> Vec<HarnessCommand> {
    let Some(arr) = update
        .get("availableCommands")
        .or_else(|| update.get("commands"))
        .and_then(Value::as_array)
    else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(|c| {
            let name = c.get("name").and_then(Value::as_str)?.trim();
            if name.is_empty() {
                return None;
            }
            Some(HarnessCommand {
                name: name.trim_start_matches('/').to_string(),
                description: c
                    .get("description")
                    .and_then(Value::as_str)
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty()),
                argument_hint: c
                    .pointer("/input/hint")
                    .or_else(|| c.get("argumentHint"))
                    .and_then(Value::as_str)
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty()),
            })
        })
        .collect()
}
