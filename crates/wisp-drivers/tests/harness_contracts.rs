use anyhow::Result;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::time::Duration;
use wisp_drivers::claude::ClaudeCodeDriver;
use wisp_drivers::codex::CodexDriver;
use wisp_drivers::pi::PiDriver;
use wisp_drivers::{AgentDriver, DriverEvent, DriverStartContext, McpInjectionContext};
use wisp_proto::{ApprovalDecision, DeltaChannel, PromptMode};

struct TempGuard(PathBuf);

impl TempGuard {
    fn new(prefix: &str) -> Result<Self> {
        let dir = std::env::temp_dir().join(format!(
            "wisp_drv_{prefix}_{}",
            ulid::Ulid::new().to_string().to_lowercase()
        ));
        std::fs::create_dir_all(&dir)?;
        Ok(Self(dir))
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn write_executable_script(dir: &Path, name: &str, body: &str) -> Result<PathBuf> {
    let p = dir.join(name);
    std::fs::write(&p, body)?;
    let mut perms = std::fs::metadata(&p)?.permissions();
    perms.set_mode(0o755);
    std::fs::set_permissions(&p, perms)?;
    Ok(p)
}

#[tokio::test]
async fn real_pi_binary_rpc_get_state_binds_native_session() -> Result<()> {
    let driver = PiDriver::default();
    if !driver.is_available() {
        eprintln!("skipping real_pi test: `pi` binary not on PATH");
        return Ok(());
    }
    let tmp = TempGuard::new("real_pi")?;
    let isolated_pi = PiDriver {
        binary: driver.binary,
        config_dir: Some(tmp.path().join("pi_agent")),
    };
    let (handle, mut rx) = isolated_pi
        .start(DriverStartContext {
            session_id: "ses_real_pi".into(),
            workspace_path: tmp.path().to_path_buf(),
            native_session_id: None,
            handoff_context: None,
            mcp: None,
        })
        .await?;

    let bound = tokio::time::timeout(Duration::from_secs(8), async {
        while let Some(ev) = rx.recv().await {
            if let DriverEvent::NativeSessionBound { native_id } = ev {
                return Some(native_id);
            }
        }
        None
    })
    .await?
    .expect("real `pi --mode rpc` should respond to get_state with sessionFile");

    assert!(
        bound.ends_with(".jsonl"),
        "expected Pi native_id to be a .jsonl sessionFile, got: {bound}"
    );
    let _ = handle.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn real_codex_binary_app_server_starts_thread_with_mcp_injection() -> Result<()> {
    let driver = CodexDriver::default();
    if !driver.is_available() {
        eprintln!("skipping real_codex test: `codex` binary not on PATH");
        return Ok(());
    }
    let tmp = TempGuard::new("real_codex")?;
    let isolated_codex = CodexDriver {
        binary: driver.binary,
        config_dir: Some(tmp.path().join("codex_home")),
    };
    let (handle, mut rx) = isolated_codex
        .start(DriverStartContext {
            session_id: "ses_real_codex".into(),
            workspace_path: tmp.path().to_path_buf(),
            native_session_id: None,
            handoff_context: None,
            mcp: Some(McpInjectionContext {
                wisp_binary: "wisp".into(),
                daemon_url: "http://127.0.0.1:7420".into(),
                session_id: "ses_real_codex".into(),
                token: "mcp_test_tok".into(),
                config_file_path: tmp.path().join("mcp.json"),
            }),
        })
        .await?;

    let bound = tokio::time::timeout(Duration::from_secs(10), async {
        while let Some(ev) = rx.recv().await {
            if let DriverEvent::NativeSessionBound { native_id } = ev {
                return Some(native_id);
            }
        }
        None
    })
    .await?
    .expect("real `codex app-server` should emit NativeSessionBound thread ID");

    assert!(
        bound.len() >= 16,
        "expected Codex thread UUID, got: {bound}"
    );
    let _ = handle.shutdown().await;
    Ok(())
}

#[test]
fn real_claude_binary_available_and_version_check() -> Result<()> {
    let driver = ClaudeCodeDriver::default();
    if !driver.is_available() {
        eprintln!("skipping real_claude check: `claude` binary not on PATH");
        return Ok(());
    }
    let out = std::process::Command::new(&driver.binary)
        .arg("--version")
        .output()?;
    assert!(
        out.status.success(),
        "real `claude --version` failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(
        stdout.to_lowercase().contains("claude"),
        "unexpected claude --version output: {stdout}"
    );
    Ok(())
}

#[tokio::test]
async fn claude_codex_and_pi_protocol_contracts_and_tier1_teleport() -> Result<()> {
    let tmp = TempGuard::new("contracts")?;
    let ws_a = tmp.path().join("ws_node_a");
    let ws_b = tmp.path().join("ws_node_b");
    std::fs::create_dir_all(&ws_a)?;
    std::fs::create_dir_all(&ws_b)?;

    // ── 1. Claude Code contract + Tier-1 export/import ──────────────────────
    let claude_cfg_a = tmp.path().join("claude_a");
    let claude_cfg_b = tmp.path().join("claude_b");
    let claude_shim = write_executable_script(
        tmp.path(),
        "fake-claude",
        r#"#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
const readline = require("readline");

const args = process.argv.slice(2);
const hasPermHost = args.includes("--permission-prompts") && args.includes("host");
const hasMcp = args.includes("--mcp-config");
const resumeIdx = args.indexOf("--resume");
const sessionId = resumeIdx >= 0 ? args[resumeIdx + 1] : "11111111-2222-3333-4444-555555555555";

const cwd = process.cwd();
const encoded = cwd.replace(/[^a-zA-Z0-9-]/g, "-");
const cfgDir = process.env.CLAUDE_CONFIG_DIR;
const projDir = path.join(cfgDir, "projects", encoded);
fs.mkdirSync(projDir, { recursive: true });
const sessionFile = path.join(projDir, `${sessionId}.jsonl`);

console.log(JSON.stringify({ type: "system", subtype: "init", session_id: sessionId, hasPermHost, hasMcp }));

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "user") {
    const text = msg.message.content[0].text;
    // Append real JSONL line referencing cwd
    fs.appendFileSync(sessionFile, JSON.stringify({ type: "user", cwd, sessionId, text }) + "\n");
    if (text.includes("need_approval")) {
      console.log(JSON.stringify({
        type: "control_request",
        request_id: "req_bash_1",
        request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "echo deploy" } }
      }));
      return;
    }
    const prior = fs.readFileSync(sessionFile, "utf8");
    console.log(JSON.stringify({
      type: "stream_event",
      event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "checking state" } }
    }));
    console.log(JSON.stringify({
      type: "stream_event",
      event: { type: "content_block_delta", delta: { type: "text_delta", text: `CLAUDE_OK:${sessionId}:lines=${prior.trim().split("\n").length}:cwd=${cwd}` } }
    }));
    console.log(JSON.stringify({ type: "result", subtype: "success", usage: { input_tokens: 10, output_tokens: 20 } }));
  } else if (msg.type === "control_response") {
    const behavior = msg.response.response.behavior;
    console.log(JSON.stringify({
      type: "stream_event",
      event: { type: "content_block_delta", delta: { type: "text_delta", text: `APPROVED:${behavior}` } }
    }));
    console.log(JSON.stringify({ type: "result", subtype: "success" }));
  }
});
"#,
    )?;

    let claude_a = ClaudeCodeDriver {
        binary: claude_shim.display().to_string(),
        config_dir: Some(claude_cfg_a.clone()),
    };
    let (h_a, mut rx_a) = claude_a
        .start(DriverStartContext {
            session_id: "ses_c1".into(),
            workspace_path: ws_a.clone(),
            native_session_id: None,
            handoff_context: None,
            mcp: Some(McpInjectionContext {
                wisp_binary: "wisp".into(),
                daemon_url: "http://127.0.0.1:7420".into(),
                session_id: "ses_c1".into(),
                token: "tok1".into(),
                config_file_path: tmp.path().join("c_mcp.json"),
            }),
        })
        .await?;

    let mut native_id = String::new();
    h_a.send_turn("need_approval", PromptMode::FollowUp, &[]).await?;
    let mut approval_req = None;
    let mut got_approved_text = String::new();
    while let Some(ev) = tokio::time::timeout(Duration::from_secs(5), rx_a.recv()).await? {
        match ev {
            DriverEvent::NativeSessionBound { native_id: nid } => native_id = nid,
            DriverEvent::ApprovalRequested { vendor_request_id, tool, .. } => {
                assert_eq!(tool, "Bash");
                approval_req = Some(vendor_request_id.clone());
                h_a.resolve_approval(&vendor_request_id, ApprovalDecision::AllowOnce).await?;
            }
            DriverEvent::MessageDelta { channel: DeltaChannel::Assistant, text, .. } => {
                got_approved_text.push_str(&text);
            }
            DriverEvent::TurnCompleted { .. } => break,
            _ => {}
        }
    }
    assert_eq!(native_id, "11111111-2222-3333-4444-555555555555");
    assert!(approval_req.is_some());
    assert!(got_approved_text.contains("APPROVED:allow"));
    h_a.shutdown().await?;

    // Tier-1 export from node A -> import on node B with workspace path remapping!
    let exported = claude_a
        .export_native_state(&native_id, &ws_a)
        .await?
        .expect("Claude Tier-1 export should produce bytes");
    let claude_b = ClaudeCodeDriver {
        binary: claude_shim.display().to_string(),
        config_dir: Some(claude_cfg_b.clone()),
    };
    let restored_id = claude_b.import_native_state(&exported, &ws_a, &ws_b).await?;
    assert_eq!(restored_id, native_id);

    // Verify remapped JSONL on node B contains ws_b and NOT ws_a, and resumes cleanly!
    let (h_b, mut rx_b) = claude_b
        .start(DriverStartContext {
            session_id: "ses_c1".into(),
            workspace_path: ws_b.clone(),
            native_session_id: Some(restored_id),
            handoff_context: None,
            mcp: None,
        })
        .await?;
    h_b.send_turn("continue after teleport", PromptMode::FollowUp, &[]).await?;
    let mut resumed_out = String::new();
    let mut saw_reasoning = false;
    while let Some(ev) = tokio::time::timeout(Duration::from_secs(5), rx_b.recv()).await? {
        match ev {
            DriverEvent::MessageDelta { channel: DeltaChannel::Reasoning, .. } => saw_reasoning = true,
            DriverEvent::MessageDelta { channel: DeltaChannel::Assistant, text, .. } => resumed_out.push_str(&text),
            DriverEvent::TurnCompleted { .. } => break,
            _ => {}
        }
    }
    assert!(saw_reasoning);
    assert!(
        resumed_out.contains("lines=2"),
        "expected resumed Claude session to have both prior + new JSONL entries, got: {resumed_out}"
    );
    h_b.shutdown().await?;

    // ── 2. Codex Tier-1 export/import & path remap ──────────────────────────
    let codex_cfg_a = tmp.path().join("codex_a");
    let codex_cfg_b = tmp.path().join("codex_b");
    let codex_sess_dir = codex_cfg_a.join("sessions/2026/12/06");
    std::fs::create_dir_all(&codex_sess_dir)?;
    let codex_tid = "01a24a07-326e-7d23-a002-5113d0d841a8";
    let codex_rollout = codex_sess_dir.join(format!("rollout-2026-12-06T06-25-15-{codex_tid}.jsonl"));
    std::fs::write(
        &codex_rollout,
        format!(
            "{{\"type\":\"session_meta\",\"payload\":{{\"id\":\"{codex_tid}\",\"cwd\":\"{}\"}}}}\n",
            ws_a.display()
        ),
    )?;
    let codex_a = CodexDriver {
        binary: "codex".into(),
        config_dir: Some(codex_cfg_a),
    };
    let codex_b = CodexDriver {
        binary: "codex".into(),
        config_dir: Some(codex_cfg_b.clone()),
    };
    let codex_blob = codex_a
        .export_native_state(codex_tid, &ws_a)
        .await?
        .expect("Codex Tier-1 export should find rollout file");
    let codex_restored = codex_b.import_native_state(&codex_blob, &ws_a, &ws_b).await?;
    assert_eq!(codex_restored, codex_tid);
    let remapped_codex = std::fs::read_to_string(
        codex_cfg_b
            .join("sessions/teleported")
            .join(format!("rollout-2026-12-06T06-25-15-{codex_tid}.jsonl")),
    )?;
    assert!(remapped_codex.contains(&ws_b.display().to_string()));
    assert!(!remapped_codex.contains(&ws_a.display().to_string()));

    // ── 3. Pi Tier-1 export/import & path remap ─────────────────────────────
    let pi_cfg_a = tmp.path().join("pi_a");
    let pi_cfg_b = tmp.path().join("pi_b");
    let pi_sess_dir = pi_cfg_a.join("sessions").join(wisp_drivers::teleport::encode_pi_session_dir(&ws_a));
    std::fs::create_dir_all(&pi_sess_dir)?;
    let pi_file = pi_sess_dir.join("2026-12-06T06-24-41Z_pi123.jsonl");
    std::fs::write(
        &pi_file,
        format!(
            "{{\"type\":\"session\",\"version\":3,\"id\":\"pi123\",\"cwd\":\"{}\"}}\n",
            ws_a.display()
        ),
    )?;
    let pi_a = PiDriver {
        binary: "pi".into(),
        config_dir: Some(pi_cfg_a),
    };
    let pi_b = PiDriver {
        binary: "pi".into(),
        config_dir: Some(pi_cfg_b),
    };
    let pi_blob = pi_a
        .export_native_state(&pi_file.display().to_string(), &ws_a)
        .await?
        .expect("Pi Tier-1 export should read sessionFile");
    let pi_restored_path = pi_b.import_native_state(&pi_blob, &ws_a, &ws_b).await?;
    let remapped_pi = std::fs::read_to_string(&pi_restored_path)?;
    assert!(remapped_pi.contains(&ws_b.display().to_string()));
    assert!(!remapped_pi.contains(&ws_a.display().to_string()));

    Ok(())
}

#[tokio::test]
async fn acp_driver_jsonrpc_protocol_and_permission_roundtrip() -> Result<()> {
    let tmp = TempGuard::new("acp_contract")?;
    let ws = tmp.path().join("repo");
    std::fs::create_dir_all(&ws)?;

    let acp_shim = write_executable_script(
        tmp.path(),
        "fake_acp.js",
        r#"#!/usr/bin/env node
const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin });
let promptReqId = null;
let sawMcp = false;
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }));
  } else if (msg.method === 'session/new') {
    sawMcp = Array.isArray(msg.params.mcpServers) && msg.params.mcpServers.some(s => s.name === 'wisp');
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp_ses_42' } }));
  } else if (msg.method === 'session/prompt') {
    promptReqId = msg.id;
    console.log(JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Checking repo...' } } }
    }));
    console.log(JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { update: { sessionUpdate: 'tool_call', toolCallId: 'tc_1', title: 'bash', rawInput: { command: 'echo ok' } } }
    }));
    console.log(JSON.stringify({
      jsonrpc: '2.0',
      id: 99,
      method: 'session/request_permission',
      params: {
        toolCall: { toolCallId: 'tc_1', kind: 'bash', title: 'Run echo ok', rawInput: { command: 'echo ok' } },
        options: [
          { optionId: 'opt_allow', kind: 'allow_once', name: 'Allow once' },
          { optionId: 'opt_deny', kind: 'reject_once', name: 'Deny' }
        ]
      }
    }));
  } else if (msg.id === 99 && msg.result && msg.result.outcome) {
    const picked = msg.result.outcome.optionId;
    console.log(JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc_1', status: 'completed', rawOutput: { stdout: 'ok', picked } } }
    }));
    console.log(JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `ACP done (mcp=${sawMcp}, picked=${picked})` } } }
    }));
    console.log(JSON.stringify({ jsonrpc: '2.0', id: promptReqId, result: { stopReason: 'end_turn' } }));
  }
});
"#,
    )?;

    let driver = wisp_drivers::acp::AcpDriver::with_command(acp_shim.display().to_string(), vec![]);
    assert!(driver.is_available());

    let (handle, mut rx) = driver
        .start(DriverStartContext {
            session_id: "ses_acp_1".into(),
            workspace_path: ws.clone(),
            native_session_id: None,
            handoff_context: None,
            mcp: Some(McpInjectionContext {
                wisp_binary: "wisp".into(),
                daemon_url: "http://127.0.0.1:7420".into(),
                session_id: "ses_acp_1".into(),
                token: "tok_acp".into(),
                config_file_path: tmp.path().join("mcp.json"),
            }),
        })
        .await?;

    let ev = tokio::time::timeout(Duration::from_secs(3), rx.recv())
        .await?
        .ok_or_else(|| anyhow::anyhow!("driver channel closed before NativeSessionBound"))?;
    assert!(matches!(ev, DriverEvent::NativeSessionBound { ref native_id } if native_id == "acp_ses_42"));

    handle
        .send_turn("Run check", PromptMode::FollowUp, &[])
        .await?;

    let mut saw_thought = false;
    let mut saw_tool_start = false;
    let mut saw_tool_out = false;
    let mut assistant = String::new();

    for _ in 0..16 {
        let ev = tokio::time::timeout(Duration::from_secs(3), rx.recv())
            .await?
            .ok_or_else(|| anyhow::anyhow!("driver channel closed mid-turn"))?;
        match ev {
            DriverEvent::MessageDelta {
                channel: wisp_proto::DeltaChannel::Reasoning,
                text,
                ..
            } => {
                if text.contains("Checking repo") {
                    saw_thought = true;
                }
            }
            DriverEvent::ToolCallStarted { name, .. } => {
                if name == "bash" {
                    saw_tool_start = true;
                }
            }
            DriverEvent::ApprovalRequested {
                vendor_request_id, ..
            } => {
                handle
                    .resolve_approval(&vendor_request_id, ApprovalDecision::AllowOnce)
                    .await?;
            }
            DriverEvent::ToolCallOutput { is_error, .. } => {
                assert!(!is_error);
                saw_tool_out = true;
            }
            DriverEvent::MessageDelta {
                channel: wisp_proto::DeltaChannel::Assistant,
                text,
                ..
            } => assistant.push_str(&text),
            DriverEvent::TurnCompleted { stop_reason, .. } => {
                assert_eq!(stop_reason, "end_turn");
                break;
            }
            _ => {}
        }
    }

    assert!(saw_thought, "should capture ACP reasoning chunk");
    assert!(saw_tool_start && saw_tool_out, "should capture ACP tool lifecycle");
    assert!(
        assistant.contains("mcp=true") && assistant.contains("picked=opt_allow"),
        "ACP reply should confirm MCP injection & optionId resolution: {assistant}"
    );

    handle.shutdown().await?;
    Ok(())
}
