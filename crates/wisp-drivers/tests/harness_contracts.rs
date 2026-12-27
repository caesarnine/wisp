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

// Opt in to compare the actual Wisp adapters with the independent audit
// probe. Run in a subprocess with a clean environment so neither side gets
// an agent's profile, project configuration, subscriptions or API keys.
#[test]
#[ignore = "requires Node and WISP_TEST_CLAUDE or WISP_TEST_CODEX"]
fn installed_catalog_parity() -> Result<()> {
    use std::process::Command;
    let mode = std::env::var("WISP_PROBE_MODE").ok();
    let Some(mode) = mode else {
        let mut ran = 0;
        for (key, mode) in [
            ("WISP_TEST_CLAUDE", "claude"),
            ("WISP_TEST_CLAUDE", "claude-limited"),
            ("WISP_TEST_CODEX", "codex"),
            ("WISP_TEST_EXTRA_CODEX", "codex"),
        ] {
            let Some(binary) = std::env::var_os(key) else {
                continue;
            };
            let home = TempGuard::new("inventory")?;
            let status = Command::new(std::env::current_exe()?)
                .args([
                    "--exact",
                    "installed_catalog_parity",
                    "--ignored",
                    "--nocapture",
                ])
                .env_clear()
                .env("HOME", home.path())
                .env("PATH", std::env::var_os("PATH").unwrap_or_default())
                .env("WISP_PROBE_MODE", mode)
                .env("WISP_PROBE_BINARY", binary)
                .env("TERM", "dumb")
                .current_dir(home.path())
                .status()?;
            assert!(status.success(), "{key} {mode} discovery");
            ran += 1;
        }
        assert!(ran > 0, "Provide at least one absolute CLI path");
        return Ok(());
    };

    let binary = std::env::var("WISP_PROBE_BINARY")?;
    assert!(Path::new(&binary).is_absolute());
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let baseline = Command::new("node")
        .arg(root.join("../../docs/evidence/agent-workflows/probe-models.cjs"))
        .args([&mode, &binary])
        .output()?;
    assert!(baseline.status.success(), "The independent probe failed");
    let reference: serde_json::Value = serde_json::from_slice(&baseline.stdout)?;
    let home = TempGuard::new("config")?;
    let config_dir = Some(home.path().to_owned());
    let driver: Box<dyn AgentDriver> = if mode == "codex" {
        Box::new(CodexDriver { binary, config_dir })
    } else {
        if mode == "claude-limited" {
            std::fs::write(
                home.path().join("settings.json"),
                r#"{"availableModels":["sonnet","haiku"]}"#,
            )?;
        }
        Box::new(ClaudeCodeDriver { binary, config_dir })
    };
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let catalog = runtime
        .block_on(driver.discover_catalog())
        .expect("No live list");
    let rows = reference["models"].as_array().unwrap();
    let mut expected = rows
        .iter()
        .filter_map(|r| r["id"].as_str())
        .filter(|id| mode == "codex" || *id != "default")
        .collect::<Vec<_>>();
    expected.sort_unstable();
    expected.dedup();
    let mut actual = catalog
        .models
        .iter()
        .map(|m| m.id.as_str())
        .collect::<Vec<_>>();
    actual.sort_unstable();
    assert_eq!(actual, expected);
    for model in &catalog.models {
        let raw = rows.iter().find(|r| r["id"] == model.id).unwrap();
        if mode == "codex" {
            assert_eq!(
                model.is_default,
                raw["default"].as_bool().unwrap_or_default()
            );
        }
        // Claude can declare supportsEffort=false even with an enum on the row.
        if mode == "codex" || !model.effort_levels.is_empty() {
            let declared = raw["effort"].as_array().cloned().unwrap_or_default();
            assert_eq!(
                serde_json::json!(model.effort_levels),
                serde_json::json!(declared),
                "{}",
                model.id
            );
        }
    }
    println!(
        "{} ({mode}): {} IDs, default {:?}",
        reference["version"],
        actual.len(),
        catalog.models.iter().find(|m| m.is_default).map(|m| &m.id)
    );
    Ok(())
}

#[test]
fn codex_suggestions_are_only_for_an_unconfigured_openai_host() -> Result<()> {
    let tmp = TempGuard::new("codex_catalog")?;
    let driver = CodexDriver {
        config_dir: Some(tmp.path().to_owned()),
        binary: tmp.path().join("codex").display().to_string(),
    };
    assert!(driver.refresh_catalog().unwrap().models.is_empty());
    write_executable_script(tmp.path(), "codex", "#!/bin/sh\nexit 1\n")?;
    let fresh = driver.refresh_catalog().unwrap();
    assert_eq!(fresh.source, "fallback");
    assert!(fresh.models.iter().any(|m| m.id == "gpt-6.3-astra"));
    assert!(
        fresh
            .models
            .iter()
            .all(|m| !m.is_default && m.effort_levels.is_empty())
    );
    std::fs::write(
        tmp.path().join("models_cache.json"),
        r#"{"models":[{"slug":"internal","hidden":true}]}"#,
    )?;
    let restricted = driver.refresh_catalog().unwrap();
    assert_eq!(restricted.source, "cached");
    assert!(restricted.models.is_empty());
    std::fs::write(
        tmp.path().join("config.toml"),
        "model_provider = 'company'\nmodel = 'internal-default'\n",
    )?;
    let custom = driver.refresh_catalog().unwrap();
    assert_eq!(custom.source, "configured");
    assert_eq!(custom.models.len(), 1);
    assert_eq!(custom.models[0].id, "internal-default");
    Ok(())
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
    // Some Pi versions refuse to enter RPC mode without a configured
    // model. This get_state test must not depend on personal credentials
    // or send a prompt. The inert local provider has no backing service.
    std::fs::create_dir_all(tmp.path().join("pi_agent"))?;
    std::fs::write(
        tmp.path().join("pi_agent/models.json"),
        r#"{
        "providers":{"wisp-test":{"baseUrl":"http://127.0.0.1:1/v1",
        "api":"openai-completions","apiKey":"fixture",
        "models":[{"id":"wisp-fixture","name":"Wisp fixture"}]}}
    }"#,
    )?;
    let isolated_pi = PiDriver {
        binary: driver.binary,
        config_dir: Some(tmp.path().join("pi_agent")),
    };
    let (handle, mut rx) = isolated_pi
        .start(DriverStartContext {
            variables: Default::default(),
            session_id: "ses_real_pi".into(),
            workspace_path: tmp.path().to_path_buf(),
            native_session_id: None,
            model: None,
            effort: None,
            permission_mode: None,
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
            variables: Default::default(),
            session_id: "ses_real_codex".into(),
            workspace_path: tmp.path().to_path_buf(),
            native_session_id: None,
            model: None,
            effort: None,
            permission_mode: None,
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
const permIdx = args.indexOf("--permission-prompt-tool");
const hasPermStdio = permIdx >= 0 && args[permIdx + 1] === "stdio";
const hasMcp = args.includes("--mcp-config");
if (!hasPermStdio) {
  console.error("error: missing --permission-prompt-tool stdio");
  process.exit(1);
}
const resumeIdx = args.indexOf("--resume");
const sessionId = resumeIdx >= 0 ? args[resumeIdx + 1] : "11111111-2222-3333-4444-555555555555";

const cwd = process.cwd();
const encoded = cwd.replace(/[^a-zA-Z0-9-]/g, "-");
const cfgDir = process.env.CLAUDE_CONFIG_DIR;
const projDir = path.join(cfgDir, "projects", encoded);
fs.mkdirSync(projDir, { recursive: true });
const sessionFile = path.join(projDir, `${sessionId}.jsonl`);

console.log(JSON.stringify({ type: "system", subtype: "init", session_id: sessionId, hasPermStdio, hasMcp }));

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
        request: {
          subtype: "can_use_tool",
          tool_name: "Bash",
          input: { command: "echo deploy" },
          permission_suggestions: [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: "echo deploy" }], behavior: "allow", destination: "localSettings" }]
        }
      }));
      return;
    }
    if (text.includes("need_deny")) {
      console.log(JSON.stringify({
        type: "control_request",
        request_id: "req_bash_2",
        request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "rm -rf /tmp/x" } }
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
    const r = msg.response.response;
    const behavior = r.behavior;
    if (behavior === "allow") {
      // Match real Claude Code Zod validation: updatedInput must be a record matching tool input
      if (!r.updatedInput || typeof r.updatedInput !== "object" || r.updatedInput.command !== "echo deploy") {
        console.error("ZodError: missing or invalid updatedInput");
        process.exit(2);
      }
      const hasSessionScope = Array.isArray(r.updatedPermissions) && r.updatedPermissions[0]?.destination === "session";
      console.log(JSON.stringify({
        type: "stream_event",
        event: { type: "content_block_delta", delta: { type: "text_delta", text: `APPROVED:${behavior}:cmd=${r.updatedInput.command}:sessionScope=${hasSessionScope}` } }
      }));
    } else if (behavior === "deny") {
      // Match real Claude Code Zod validation: deny message must be a non-empty string
      if (typeof r.message !== "string" || !r.message.length) {
        console.error("ZodError: deny message must be string");
        process.exit(2);
      }
      console.log(JSON.stringify({
        type: "stream_event",
        event: { type: "content_block_delta", delta: { type: "text_delta", text: `DENIED:${r.message}` } }
      }));
    }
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
            variables: Default::default(),
            session_id: "ses_c1".into(),
            workspace_path: ws_a.clone(),
            native_session_id: None,
            model: None,
            effort: None,
            permission_mode: None,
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
                h_a.resolve_approval(&vendor_request_id, ApprovalDecision::AllowSession).await?;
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
    assert!(
        got_approved_text.contains("APPROVED:allow:cmd=echo deploy:sessionScope=true"),
        "expected Zod-compliant AllowSession response, got: {got_approved_text}"
    );

    // Also verify Deny with reason=None sends a valid non-null string message
    h_a.send_turn("need_deny", PromptMode::FollowUp, &[]).await?;
    let mut got_denied_text = String::new();
    while let Some(ev) = tokio::time::timeout(Duration::from_secs(5), rx_a.recv()).await? {
        match ev {
            DriverEvent::ApprovalRequested { vendor_request_id, .. } => {
                h_a.resolve_approval(&vendor_request_id, ApprovalDecision::Deny { reason: None }).await?;
            }
            DriverEvent::MessageDelta { channel: DeltaChannel::Assistant, text, .. } => {
                got_denied_text.push_str(&text);
            }
            DriverEvent::TurnCompleted { .. } => break,
            _ => {}
        }
    }
    assert!(
        got_denied_text.contains("DENIED:Denied by operator"),
        "expected non-empty default deny message, got: {got_denied_text}"
    );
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
            variables: Default::default(),
            session_id: "ses_c1".into(),
            workspace_path: ws_b.clone(),
            native_session_id: Some(restored_id),
            model: None,
            effort: None,
            permission_mode: None,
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
        resumed_out.contains("lines=3"),
        "expected resumed Claude session to have all prior + new JSONL entries, got: {resumed_out}"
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
            variables: Default::default(),
            session_id: "ses_acp_1".into(),
            workspace_path: ws.clone(),
            native_session_id: None,
            model: None,
            effort: None,
            permission_mode: None,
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

#[tokio::test]
async fn codex_app_server_strict_handshake_turn_approval_steer_interrupt_and_crash_error() -> Result<()> {
    let tmp = TempGuard::new("codex_strict")?;
    let ws = tmp.path().join("repo");
    std::fs::create_dir_all(&ws)?;

    // 1. Strict fake `codex app-server` enforcing handshake ordering, threadId, expectedTurnId, and turnId
    let codex_shim = write_executable_script(
        tmp.path(),
        "fake-codex",
        r#"#!/usr/bin/env node
const readline = require("readline");
const rl = readline.createInterface({ input: process.stdin });

let initialized = false;
let initDone = false;
let activeThreadId = null;
let activeTurnId = null;

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    initialized = true;
    // Delay slightly to prove CodexDriver::start() truly awaits initialize -> thread/start!
    setTimeout(() => {
      send({ id: msg.id, result: { userAgent: "fake-codex/1.0" } });
    }, 30);
    return;
  }
  if (msg.method === "initialized") {
    if (!initialized) {
      console.error("initialized sent before initialize");
      process.exit(1);
    }
    initDone = true;
    return;
  }
  if (msg.method === "thread/start") {
    if (!initDone) {
      send({ id: msg.id, error: { code: -32600, message: "Not initialized" } });
      return;
    }
    activeThreadId = "01a24c00-0000-7000-8000-000000000001";
    setTimeout(() => {
      send({ id: msg.id, result: { thread: { id: activeThreadId } } });
      send({ method: "thread/started", params: { thread: { id: activeThreadId } } });
    }, 30);
    return;
  }
  if (msg.method === "turn/start") {
    if (!msg.params || !msg.params.threadId) {
      send({ id: msg.id, error: { code: -32600, message: "Invalid request: missing field `threadId`" } });
      return;
    }
    activeTurnId = "turn_v7_001";
    send({ id: msg.id, result: { turn: { id: activeTurnId, status: "inProgress", items: [] } } });
    send({ method: "turn/started", params: { threadId: activeThreadId, turn: { id: activeTurnId, status: "inProgress", items: [] } } });

    const text = msg.params.input[0].text;
    if (text.includes("run_cmd")) {
      send({
        method: "item/started",
        params: { threadId: activeThreadId, turnId: activeTurnId, item: { type: "commandExecution", id: "exec_1", command: "echo ok", cwd: process.cwd(), status: "inProgress" } }
      });
      send({
        id: 77,
        method: "item/commandExecution/requestApproval",
        params: { threadId: activeThreadId, turnId: activeTurnId, itemId: "exec_1", command: "echo ok", cwd: process.cwd() }
      });
    } else if (text.includes("hang_for_steer")) {
      send({ method: "item/agentMessage/delta", params: { threadId: activeThreadId, turnId: activeTurnId, itemId: "msg_s", delta: "Working..." } });
    }
    return;
  }
  if (msg.method === "turn/steer") {
    if (!msg.params.threadId || msg.params.expectedTurnId !== activeTurnId) {
      send({ id: msg.id, error: { code: -32600, message: "missing or mismatched expectedTurnId" } });
      return;
    }
    send({ id: msg.id, result: { turnId: activeTurnId } });
    send({ method: "item/agentMessage/delta", params: { threadId: activeThreadId, turnId: activeTurnId, itemId: "msg_s", delta: " STEERED:" + msg.params.input[0].text } });
    return;
  }
  if (msg.method === "turn/interrupt") {
    if (!msg.params.threadId || msg.params.turnId !== activeTurnId) {
      send({ id: msg.id, error: { code: -32600, message: "missing turnId" } });
      return;
    }
    send({ id: msg.id, result: {} });
    send({ method: "turn/completed", params: { threadId: activeThreadId, turn: { id: activeTurnId, status: "interrupted", items: [] } } });
    activeTurnId = null;
    return;
  }
  if (msg.id === 77 && msg.result) {
    const decision = msg.result.decision;
    send({
      method: "item/completed",
      params: { threadId: activeThreadId, turnId: activeTurnId, item: { type: "commandExecution", id: "exec_1", command: "echo ok", status: "completed", exitCode: 0, aggregatedOutput: "ok\n" } }
    });
    send({ method: "item/agentMessage/delta", params: { threadId: activeThreadId, turnId: activeTurnId, itemId: "msg_1", delta: `CODEX_DECISION:${decision}` } });
    send({ method: "thread/tokenUsage/updated", params: { threadId: activeThreadId, turnId: activeTurnId, tokenUsage: { last: { inputTokens: 120, outputTokens: 15, cachedInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 135 }, total: { inputTokens: 120, outputTokens: 15, cachedInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 135 } } } });
    send({ method: "turn/completed", params: { threadId: activeThreadId, turn: { id: activeTurnId, status: "completed", items: [] } } });
    activeTurnId = null;
  }
});
"#,
    )?;

    let driver = CodexDriver {
        binary: codex_shim.display().to_string(),
        config_dir: Some(tmp.path().join("codex_home")),
    };
    let (handle, mut rx) = driver
        .start(DriverStartContext {
            variables: Default::default(),
            session_id: "ses_codex_strict".into(),
            workspace_path: ws.clone(),
            native_session_id: None,
            model: None,
            effort: None,
            permission_mode: None,
            handoff_context: None,
            mcp: None,
        })
        .await?;

    // Immediately call send_turn WITHOUT sleeping — must already have threadId from synchronous handshake!
    handle.send_turn("run_cmd", PromptMode::FollowUp, &[]).await?;

    let mut bound_id = None;
    let mut saw_tool_start = false;
    let mut saw_tool_out = false;
    let mut assistant = String::new();
    let mut usage_tokens = None;

    while let Some(ev) = tokio::time::timeout(Duration::from_secs(5), rx.recv()).await? {
        match ev {
            DriverEvent::NativeSessionBound { native_id } => bound_id = Some(native_id),
            DriverEvent::ToolCallStarted { name, .. } if name == "commandExecution" => {
                saw_tool_start = true;
            }
            DriverEvent::ApprovalRequested {
                vendor_request_id,
                tool,
                ..
            } => {
                assert_eq!(tool, "commandExecution");
                handle
                    .resolve_approval(&vendor_request_id, ApprovalDecision::AllowOnce)
                    .await?;
            }
            DriverEvent::ToolCallOutput { output, is_error, .. } => {
                assert!(!is_error);
                assert_eq!(output["stdout"], "ok\n");
                saw_tool_out = true;
            }
            DriverEvent::MessageDelta {
                channel: DeltaChannel::Assistant,
                text,
                ..
            } => assistant.push_str(&text),
            DriverEvent::TurnCompleted { usage, stop_reason, .. } => {
                assert_eq!(stop_reason, "end_turn");
                usage_tokens = usage.map(|u| (u.input_tokens, u.output_tokens));
                break;
            }
            DriverEvent::Error { message } => panic!("unexpected error: {message}"),
            _ => {}
        }
    }
    assert_eq!(bound_id.as_deref(), Some("01a24c00-0000-7000-8000-000000000001"));
    assert!(saw_tool_start && saw_tool_out);
    assert_eq!(assistant, "CODEX_DECISION:accept");
    assert_eq!(usage_tokens, Some((120, 15)));

    // 2. Test mid-turn steer (with expectedTurnId) + interrupt (with turnId)
    handle.send_turn("hang_for_steer", PromptMode::FollowUp, &[]).await?;
    handle.send_turn("pivot now", PromptMode::Steer, &[]).await?;
    handle.interrupt().await?;

    let mut steered_text = String::new();
    let mut stop_reason = String::new();
    while let Some(ev) = tokio::time::timeout(Duration::from_secs(5), rx.recv()).await? {
        match ev {
            DriverEvent::MessageDelta {
                channel: DeltaChannel::Assistant,
                text,
                ..
            } => steered_text.push_str(&text),
            DriverEvent::TurnCompleted { stop_reason: sr, .. } => {
                stop_reason = sr;
                break;
            }
            DriverEvent::Error { message } => panic!("unexpected steer/interrupt error: {message}"),
            _ => {}
        }
    }
    assert!(steered_text.contains("STEERED:pivot now"), "got: {steered_text}");
    assert_eq!(stop_reason, "interrupted");
    handle.shutdown().await?;

    // 3. Test crashing codex binary surfaces clear stderr error instead of hanging silently
    let broken_shim = write_executable_script(
        tmp.path(),
        "broken-codex",
        "#!/bin/sh\necho 'Error: spawn vendor/codex ENOENT' >&2\nexit 1\n",
    )?;
    let broken_driver = CodexDriver {
        binary: broken_shim.display().to_string(),
        config_dir: None,
    };
    let err = match broken_driver
        .start(DriverStartContext {
            variables: Default::default(),
            session_id: "ses_broken".into(),
            workspace_path: ws.clone(),
            native_session_id: None,
            model: None,
            effort: None,
            permission_mode: None,
            handoff_context: None,
            mcp: None,
        })
        .await
    {
        Ok(_) => panic!("broken codex binary must fail start()"),
        Err(e) => e.to_string(),
    };
    assert!(
        err.contains("ENOENT"),
        "expected startup error to include captured stderr, got: {err}"
    );

    Ok(())
}

#[tokio::test]
async fn import_native_state_rejects_path_traversal() -> Result<()> {
    let tmp = TempGuard::new("traversal")?;
    let ws = tmp.path().join("ws");
    std::fs::create_dir_all(&ws)?;

    let bad_env = serde_json::json!({
        "format": "claude_jsonl_v1",
        "native_id": "../../evil_id",
        "filename": "../../evil.jsonl",
        "old_workspace": "/old",
        "content": "{}\n"
    });
    let bytes = serde_json::to_vec(&bad_env)?;

    let claude = ClaudeCodeDriver {
        binary: "claude".into(),
        config_dir: Some(tmp.path().join("claude_cfg")),
    };
    assert!(claude.import_native_state(&bytes, Path::new("/old"), &ws).await.is_err());

    let codex = CodexDriver {
        binary: "codex".into(),
        config_dir: Some(tmp.path().join("codex_cfg")),
    };
    assert!(codex.import_native_state(&bytes, Path::new("/old"), &ws).await.is_err());

    let pi = PiDriver {
        binary: "pi".into(),
        config_dir: Some(tmp.path().join("pi_cfg")),
    };
    assert!(pi.import_native_state(&bytes, Path::new("/old"), &ws).await.is_err());

    Ok(())
}

#[tokio::test]
async fn pi_reports_unexpected_exit_but_not_requested_shutdown() -> Result<()> {
    let tmp = TempGuard::new("pi_exit")?;
    for intentional in [true, false] {
        let behavior = if intentional {
            "exec cat >/dev/null"
        } else {
            "exit 23"
        };
        let shim = write_executable_script(
            tmp.path(),
            if intentional {
                "idle-pi"
            } else {
                "crashing-pi"
            },
            &format!("#!/bin/sh\nread -r message\n{behavior}\n"),
        )?;
        let driver = PiDriver {
            binary: shim.display().to_string(),
            config_dir: Some(tmp.path().join("pi_cfg")),
        };
        let (handle, mut rx) = driver
            .start(DriverStartContext {
                variables: Default::default(),
                session_id: "ses_pi_exit".into(),
                workspace_path: tmp.path().to_owned(),
                native_session_id: None,
                model: None,
                effort: None,
                permission_mode: None,
                handoff_context: None,
                mcp: None,
            })
            .await?;
        if intentional {
            handle.shutdown().await?;
        }
        let mut errors = Vec::new();
        loop {
            match tokio::time::timeout(Duration::from_secs(5), rx.recv()).await? {
                Some(DriverEvent::Error { message }) => errors.push(message),
                Some(DriverEvent::Exited { .. }) => break,
                Some(_) => {}
                None => panic!("driver closed without a final exit event"),
            }
        }
        if intentional {
            assert!(
                errors.is_empty(),
                "operator shutdown reported as a failure: {errors:?}"
            );
        } else {
            assert_eq!(errors.len(), 1);
            assert!(errors[0].contains("status 23"));
        }
    }
    Ok(())
}

#[tokio::test]
async fn pi_driver_drains_large_stderr_without_deadlocking() -> Result<()> {
    let tmp = TempGuard::new("pi_stderr")?;
    let ws = tmp.path().join("ws");
    std::fs::create_dir_all(&ws)?;

    // Write >128KB to stderr (exceeding OS 64KB pipe buffer) before responding to stdin prompt
    let shim = write_executable_script(
        tmp.path(),
        "noisy-pi",
        r#"#!/bin/sh
python3 -c '
import sys, json
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    # Flood >128KB onto stderr to verify bounded drain prevents pipe deadlock
    sys.stderr.write(("x" * 1023 + "\n") * 140)
    sys.stderr.flush()
    print(json.dumps({"type": "message_update", "assistantMessageEvent": {"type": "text_delta", "delta": "stderr-drained-ok"}}), flush=True)
    print(json.dumps({"type": "agent_end"}), flush=True)
    break
'
"#,
    )?;

    let driver = PiDriver {
        binary: shim.display().to_string(),
        config_dir: Some(tmp.path().join("pi_cfg")),
    };
    let (handle, mut rx) = driver
        .start(DriverStartContext {
            variables: Default::default(),
            session_id: "ses_pi_stderr".into(),
            workspace_path: ws,
            native_session_id: None,
            model: None,
            effort: None,
            permission_mode: None,
            handoff_context: None,
            mcp: None,
        })
        .await?;

    handle.send_turn("hello", PromptMode::FollowUp, &[]).await?;

    let mut got_text = String::new();
    let mut completed = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while tokio::time::Instant::now() < deadline {
        let Some(ev) = tokio::time::timeout(Duration::from_secs(2), rx.recv()).await? else {
            break;
        };
        match ev {
            DriverEvent::MessageDelta { text, .. } => got_text.push_str(&text),
            DriverEvent::TurnCompleted { .. } => {
                completed = true;
                break;
            }
            _ => {}
        }
    }
    assert!(completed, "PiDriver deadlocked on large stderr output");
    assert!(got_text.contains("stderr-drained-ok"), "got: {got_text}");
    handle.shutdown().await?;
    Ok(())
}

#[tokio::test]
async fn claude_codex_pi_pass_model_and_effort_startup_and_live_updates() -> Result<()> {
    let tmp = TempGuard::new("model_effort_contracts")?;
    let extra = tmp.path().join("billing api");
    std::fs::create_dir_all(&extra)?;
    let ws = tmp.path().join("ws");
    std::fs::create_dir_all(&ws)?;

    // 1. Claude shim: records argv + stdin frames to a file
    let claude_log = tmp.path().join("claude_log.txt");
    let claude_shim = write_executable_script(
        tmp.path(),
        "fake-claude-model",
        &format!(
            r#"#!/bin/sh
python3 -u -c '
import sys, json
log_path = {:?}
with open(log_path, "a") as f:
    f.write("ARGV:" + " ".join(sys.argv[1:]) + "\n")
print(json.dumps({{"type": "system", "session_id": "claude_sid_1"}}), flush=True)
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    with open(log_path, "a") as f:
        f.write("STDIN:" + line + "\n")
    msg = json.loads(line)
    if msg.get("type") == "control_request":
        ok = msg["request"]["model"] != "rejected"
        print(json.dumps({{"type":"control_response","response":{{"request_id":msg["request_id"],"subtype":"success" if ok else "error","error":"model disabled"}}}}), flush=True)
    if msg.get("type") == "user":
        print(json.dumps({{"type": "assistant", "message": {{"content": [{{"type": "text", "text": "ok"}}]}}}}, flush=True))
        print(json.dumps({{"type": "result", "stop_reason": "end_turn"}}), flush=True)
' "$@"
"#,
            claude_log.display().to_string()
        ),
    )?;

    let claude = ClaudeCodeDriver {
        binary: claude_shim.display().to_string(),
        config_dir: Some(tmp.path().join("claude_cfg")),
    };
    let (h_c, mut rx_c) = claude
        .start_with_workspaces(
            DriverStartContext {
                variables: Default::default(),
                session_id: "ses_cm".into(),
                workspace_path: ws.clone(),
                native_session_id: None,
                model: Some("opus".into()),
                effort: Some("high".into()),
                permission_mode: Some("bypass".into()),
                handoff_context: None,
                mcp: None,
            },
            vec![extra.clone()],
        )
        .await?;
    // Wait for shim to emit initial system frame so python3 is fully started
    let _ = tokio::time::timeout(Duration::from_secs(3), rx_c.recv()).await?;
    // Live model switch (effort & permission_mode unchanged) should apply in-place (Ok(true))
    assert!(
        h_c.update_config(Some("sonnet"), Some("high"), Some("bypass"))
            .await?
    );
    let rejected = h_c
        .update_config(Some("rejected"), Some("high"), Some("bypass"))
        .await
        .unwrap_err();
    assert!(rejected.to_string().contains("model disabled"));
    // Changing effort should return Ok(false) so supervisor recycles idle process
    assert!(
        !h_c.update_config(Some("sonnet"), Some("max"), Some("bypass"))
            .await?
    );
    // Changing permission_mode should also return Ok(false) so supervisor recycles idle process
    assert!(
        !h_c.update_config(Some("sonnet"), Some("max"), Some("auto"))
            .await?
    );
    let mut c_raw = String::new();
    for _ in 0..30 {
        c_raw = std::fs::read_to_string(&claude_log).unwrap_or_default();
        if c_raw.contains("set_model") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    h_c.shutdown().await?;

    assert!(c_raw.contains(&format!("--add-dir {}", extra.display())));
    assert!(
        c_raw.contains("--model opus"),
        "claude argv missing --model: {c_raw}"
    );
    assert!(
        c_raw.contains("--effort high"),
        "claude argv missing --effort: {c_raw}"
    );
    assert!(
        c_raw.contains("--allow-dangerously-skip-permissions")
            && c_raw.contains("--permission-mode bypassPermissions"),
        "claude argv missing bypass permission flags: {c_raw}"
    );
    assert!(
        c_raw.contains(r#""subtype":"set_model""#) && c_raw.contains(r#""model":"sonnet""#),
        "claude stdin missing set_model control_request: {c_raw}"
    );

    // 2. Codex shim + models_cache.json discovery + thread/start & turn/start overrides
    let codex_home = tmp.path().join("codex_home");
    std::fs::create_dir_all(&codex_home)?;
    std::fs::write(
        codex_home.join("models_cache.json"),
        r#"{
            "models": [
                {
                    "slug": "gpt-5.4",
                    "display_name": "GPT-5.4",
                    "description": "Flagship coding",
                    "default_reasoning_level": "medium",
                    "supported_reasoning_levels": [
                        {"effort": "low"}, {"effort": "medium"}, {"effort": "high"}, {"effort": "xhigh"}
                    ]
                },
                {
                    "slug": "hidden-model",
                    "visibility": "hide"
                }
            ]
        }"#,
    )?;
    let codex_log = tmp.path().join("codex_log.txt");
    let codex_shim = write_executable_script(
        tmp.path(),
        "fake-codex-model",
        &format!(
            r#"#!/bin/sh
python3 -u -c '
import sys, json
log_path = {:?}
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    with open(log_path, "a") as f:
        f.write(line + "\n")
    msg = json.loads(line)
    m = msg.get("method")
    rid = msg.get("id")
    if m == "initialize":
        print(json.dumps({{"jsonrpc": "2.0", "id": rid, "result": {{}}}}), flush=True)
    elif m == "thread/start":
        print(json.dumps({{"jsonrpc": "2.0", "id": rid, "result": {{"thread": {{"id": "thr_codex_1"}}}}}}), flush=True)
    elif m == "turn/start":
        print(json.dumps({{"jsonrpc": "2.0", "id": rid, "result": {{"turn": {{"id": "trn_1"}}}}}}), flush=True)
        print(json.dumps({{"jsonrpc": "2.0", "method": "turn/completed", "params": {{"turn": {{"status": "completed"}}}}}}), flush=True)
'
"#,
            codex_log.display().to_string()
        ),
    )?;
    let codex = CodexDriver {
        binary: codex_shim.display().to_string(),
        config_dir: Some(codex_home),
    };
    let diag = codex.diagnose();
    assert_eq!(diag.catalog.models.len(), 1);
    assert_eq!(diag.catalog.models[0].id, "gpt-5.4");
    assert_eq!(
        diag.catalog.models[0].effort_levels,
        vec!["low", "medium", "high", "xhigh"]
    );

    let (h_x, _rx_x) = codex
        .start_with_workspaces(
            DriverStartContext {
                variables: Default::default(),
                session_id: "ses_xm".into(),
                workspace_path: ws.clone(),
                native_session_id: None,
                model: Some("gpt-5.4".into()),
                effort: Some("high".into()),
                permission_mode: Some("auto".into()),
                handoff_context: None,
                mcp: None,
            },
            vec![extra.clone()],
        )
        .await?;
    h_x.send_turn("coordinate", PromptMode::FollowUp, &[])
        .await?;
    h_x.update_config(Some("gpt-5.4"), Some("high"), Some("plan"))
        .await?;
    h_x.send_turn("plan", PromptMode::FollowUp, &[]).await?;
    // Updating to explicit permission_mode ("bypass") applies live on next turn/start (Ok(true))
    assert!(
        h_x.update_config(Some("gpt-5.3-codex"), Some("xhigh"), Some("bypass"))
            .await?
    );
    h_x.send_turn("ping", PromptMode::FollowUp, &[]).await?;
    // Clearing permission_mode back to None returns Ok(false) so idle process recycles to defaults
    assert!(
        !h_x.update_config(Some("gpt-5.3-codex"), Some("xhigh"), None)
            .await?
    );
    h_x.shutdown().await?;

    let x_raw = std::fs::read_to_string(&codex_log)?;
    let turns: Vec<_> = x_raw
        .lines()
        .filter(|line| line.contains(r#""method":"turn/start""#))
        .collect();
    assert_eq!(turns.len(), 3);
    assert!(turns[0].contains(&format!(r#""writableRoots":["{}"]"#, extra.display())));
    assert!(turns[1].contains("readOnly"));
    assert!(!turns[1].contains("writableRoots"));
    assert!(!turns[2].contains("writableRoots"));
    assert!(
        x_raw.contains(r#""method":"thread/start""#)
            && x_raw.contains(r#""model":"gpt-5.4""#)
            && x_raw.contains(r#""model_reasoning_effort":"high""#)
            && x_raw.contains(r#""approvalPolicy":"on-request""#)
            && x_raw.contains(r#""approvalsReviewer":"auto_review""#)
            && x_raw.contains(r#""sandbox":"workspace-write""#),
        "codex thread/start missing initial model/effort/review-mode: {x_raw}"
    );
    assert!(
        x_raw.contains(r#""method":"turn/start""#)
            && x_raw.contains(r#""model":"gpt-5.3-codex""#)
            && x_raw.contains(r#""effort":"xhigh""#)
            && x_raw.contains(r#""approvalPolicy":"never""#)
            && x_raw.contains(r#""approvalsReviewer":"user""#)
            && x_raw.contains(r#""type":"dangerFullAccess""#),
        "codex turn/start missing updated model/effort/review-mode: {x_raw}"
    );

    // 3. Pi shim: records argv + set_model + set_thinking_level RPC commands
    let pi_log = tmp.path().join("pi_log.txt");
    let pi_shim = write_executable_script(
        tmp.path(),
        "fake-pi-model",
        &format!(
            r#"#!/bin/sh
python3 -u -c '
import sys, json
log_path = {:?}
with open(log_path, "a") as f:
    f.write("ARGV:" + " ".join(sys.argv[1:]) + "\n")
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    with open(log_path, "a") as f:
        f.write("STDIN:" + line + "\n")
' "$@"
"#,
            pi_log.display().to_string()
        ),
    )?;
    let pi = PiDriver {
        binary: pi_shim.display().to_string(),
        config_dir: Some(tmp.path().join("pi_cfg")),
    };
    let (h_p, _rx_p) = pi
        .start(DriverStartContext {
            variables: Default::default(),
            session_id: "ses_pm".into(),
            workspace_path: ws,
            native_session_id: None,
            model: Some("anthropic/claude-sonnet-4-6".into()),
            effort: Some("medium".into()),
            permission_mode: None,
            handoff_context: None,
            mcp: None,
        })
        .await?;
    assert!(
        h_p.update_config(Some("openai/gpt-5.4"), Some("high"), None)
            .await?
    );
    let mut p_raw = String::new();
    for _ in 0..40 {
        p_raw = std::fs::read_to_string(&pi_log).unwrap_or_default();
        if p_raw.contains("set_thinking_level") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    h_p.shutdown().await?;

    assert!(
        p_raw.contains("--model anthropic/claude-sonnet-4-6")
            && p_raw.contains("--thinking medium"),
        "pi argv missing --model/--thinking: {p_raw}"
    );
    assert!(
        p_raw.contains(r#""type":"set_model""#)
            && p_raw.contains(r#""provider":"openai""#)
            && p_raw.contains(r#""modelId":"gpt-5.4""#),
        "pi stdin missing set_model: {p_raw}"
    );
    assert!(
        p_raw.contains(r#""type":"set_thinking_level""#)
            && p_raw.contains(r#""level":"high""#),
        "pi stdin missing set_thinking_level: {p_raw}"
    );
    Ok(())
}

#[tokio::test]
async fn codex_mcp_elicitation_and_user_input_approvals_roundtrip() -> Result<()> {
    let tmp = TempGuard::new("codex_elicit")?;
    let ws = tmp.path().join("repo");
    std::fs::create_dir_all(&ws)?;

    let codex_shim = write_executable_script(
        tmp.path(),
        "fake-codex-elicit",
        r#"#!/usr/bin/env node
const readline = require("readline");
const rl = readline.createInterface({ input: process.stdin });

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { userAgent: "fake-codex/0.174" } });
    return;
  }
  if (msg.method === "initialized") return;
  if (msg.method === "thread/start") {
    send({ id: msg.id, result: { thread: { id: "thr_elicit_1" } } });
    return;
  }
  if (msg.method === "turn/start") {
    const text = msg.params.input[0].text;
    send({ id: msg.id, result: { turn: { id: "trn_1" } } });
    send({ method: "turn/started", params: { threadId: "thr_elicit_1", turn: { id: "trn_1" } } });
    if (text === "mcp_allow_session") {
      send({
        id: 101,
        method: "mcpServer/elicitation/request",
        params: {
          threadId: "thr_elicit_1",
          turnId: "trn_1",
          serverName: "wisp",
          mode: "form",
          message: "Allow the wisp MCP server to run tool \"wisp_list_peers\"?",
          requestedSchema: { type: "object", properties: {} },
          _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "wisp_list_peers" }
        }
      });
    } else if (text === "mcp_deny") {
      send({
        id: 102,
        method: "mcpServer/elicitation/request",
        params: {
          threadId: "thr_elicit_1",
          turnId: "trn_1",
          serverName: "wisp",
          mode: "form",
          message: "Allow the wisp MCP server to run tool \"wisp_spawn\"?",
          requestedSchema: { type: "object", properties: {} },
          _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "wisp_spawn" }
        }
      });
    } else if (text === "user_input") {
      send({
        id: 103,
        method: "item/tool/requestUserInput",
        params: {
          threadId: "thr_elicit_1",
          turnId: "trn_1",
          itemId: "item_q1",
          questions: [{
            id: "q_confirm",
            header: "Network Access",
            question: "Allow outbound request to api.example.com?",
            options: [
              { label: "Allow once", description: "Allow this request only" },
              { label: "Always allow for session", description: "Allow for the rest of this session" },
              { label: "Decline", description: "Block this request" }
            ]
          }]
        }
      });
    }
    return;
  }
  if (msg.id === 101 && msg.result) {
    const r = msg.result;
    const ok = r.action === "accept" && r.content && typeof r.content === "object" && r._meta && r._meta.persist === "session";
    send({ method: "item/agentMessage/delta", params: { itemId: "m1", delta: `ELICIT_101:${ok}` } });
    send({ method: "turn/completed", params: { turn: { id: "trn_1", status: "completed" } } });
  } else if (msg.id === 102 && msg.result) {
    const r = msg.result;
    const ok = r.action === "decline" && r.content === null;
    send({ method: "item/agentMessage/delta", params: { itemId: "m2", delta: `ELICIT_102:${ok}` } });
    send({ method: "turn/completed", params: { turn: { id: "trn_1", status: "completed" } } });
  } else if (msg.id === 103 && msg.result) {
    const picked = msg.result.answers?.q_confirm?.answers?.[0] || "";
    send({ method: "item/agentMessage/delta", params: { itemId: "m3", delta: `USER_INPUT_103:${picked}` } });
    send({ method: "turn/completed", params: { turn: { id: "trn_1", status: "completed" } } });
  }
});
"#,
    )?;

    let driver = CodexDriver {
        binary: codex_shim.display().to_string(),
        config_dir: Some(tmp.path().join("codex_home")),
    };
    let (handle, mut rx) = driver
        .start(DriverStartContext {
            variables: Default::default(),
            session_id: "ses_elicit".into(),
            workspace_path: ws,
            native_session_id: None,
            model: None,
            effort: None,
            permission_mode: None,
            handoff_context: None,
            mcp: None,
        })
        .await?;

    // 1. MCP elicitation AllowSession
    handle.send_turn("mcp_allow_session", PromptMode::FollowUp, &[]).await?;
    let mut out1 = String::new();
    while let Some(ev) = tokio::time::timeout(Duration::from_secs(5), rx.recv()).await? {
        match ev {
            DriverEvent::ApprovalRequested {
                vendor_request_id,
                tool,
                summary,
                ..
            } => {
                assert_eq!(tool, "wisp/wisp_list_peers");
                assert!(summary.contains("wisp_list_peers"), "got summary: {summary}");
                handle
                    .resolve_approval(&vendor_request_id, ApprovalDecision::AllowSession)
                    .await?;
            }
            DriverEvent::MessageDelta { channel: DeltaChannel::Assistant, text, .. } => {
                out1.push_str(&text);
            }
            DriverEvent::TurnCompleted { .. } => break,
            DriverEvent::Error { message } => panic!("unexpected error: {message}"),
            _ => {}
        }
    }
    assert_eq!(out1, "ELICIT_101:true");

    // 2. MCP elicitation Deny
    handle.send_turn("mcp_deny", PromptMode::FollowUp, &[]).await?;
    let mut out2 = String::new();
    while let Some(ev) = tokio::time::timeout(Duration::from_secs(5), rx.recv()).await? {
        match ev {
            DriverEvent::ApprovalRequested {
                vendor_request_id,
                tool,
                ..
            } => {
                assert_eq!(tool, "wisp/wisp_spawn");
                handle
                    .resolve_approval(&vendor_request_id, ApprovalDecision::Deny { reason: None })
                    .await?;
            }
            DriverEvent::MessageDelta { channel: DeltaChannel::Assistant, text, .. } => {
                out2.push_str(&text);
            }
            DriverEvent::TurnCompleted { .. } => break,
            DriverEvent::Error { message } => panic!("unexpected error: {message}"),
            _ => {}
        }
    }
    assert_eq!(out2, "ELICIT_102:true");

    // 3. item/tool/requestUserInput AllowSession picks the session-scoped option label
    handle.send_turn("user_input", PromptMode::FollowUp, &[]).await?;
    let mut out3 = String::new();
    while let Some(ev) = tokio::time::timeout(Duration::from_secs(5), rx.recv()).await? {
        match ev {
            DriverEvent::ApprovalRequested {
                vendor_request_id,
                tool,
                summary,
                ..
            } => {
                assert_eq!(tool, "Network Access");
                assert!(summary.contains("api.example.com"), "got summary: {summary}");
                handle
                    .resolve_approval(&vendor_request_id, ApprovalDecision::AllowSession)
                    .await?;
            }
            DriverEvent::MessageDelta { channel: DeltaChannel::Assistant, text, .. } => {
                out3.push_str(&text);
            }
            DriverEvent::TurnCompleted { .. } => break,
            DriverEvent::Error { message } => panic!("unexpected error: {message}"),
            _ => {}
        }
    }
    assert_eq!(out3, "USER_INPUT_103:Always allow for session");

    handle.shutdown().await?;
    Ok(())
}

#[tokio::test]
async fn antigravity_acp_driver_lifecycle_resume_plan_usage_and_compaction() -> Result<()> {
    let tmp = TempGuard::new("antigravity_acp")?;
    let ws = tmp.path().join("repo");
    std::fs::create_dir_all(&ws)?;

    let agy_shim = write_executable_script(
        tmp.path(),
        "fake-agy",
        r#"#!/usr/bin/env node
const readline = require("readline");
const args = process.argv.slice(2);

if (args.includes("--version")) {
  console.log("Antigravity CLI 1.5.26");
  process.exit(0);
}
if (args[0] === "models") {
  console.log("Available models:\n  gemini-pro-orchestrator  (default)\n  gemini-4-neon-low\n  gemini-4-neon-high\n  gemini-4-neon-xhigh\n  claude-sonnet-4-6");
  process.exit(0);
}
if (args[0] !== "acp") {
  console.error("expected acp subcommand");
  process.exit(1);
}

const rl = readline.createInterface({ input: process.stdin });
let sawEagerMcp = false;
let activeMode = "default";
const validSessions = new Set(["agy_ses_live_1"]);

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } }
      }
    });
  } else if (msg.method === "session/new") {
    sawEagerMcp = Array.isArray(msg.params?._meta?.antigravity?.eagerMcpServers)
      && msg.params._meta.antigravity.eagerMcpServers.includes("wisp");
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: "agy_ses_live_1" }
    });
  } else if (msg.method === "session/resume") {
    const sid = msg.params?.sessionId;
    if (!validSessions.has(sid)) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32002, message: "session not found" } });
    } else {
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid } });
    }
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [
      { id: msg.params.configId, currentValue: msg.params.value }
    ] } });
  } else if (msg.method === "session/set_mode") {
    activeMode = msg.params?.modeId || "default";
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/prompt") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        update: {
          sessionUpdate: "plan",
          entries: [
            { content: "Inspect repository", status: "completed", priority: "high" },
            { content: "Implement fix", status: "in_progress", priority: "medium" }
          ]
        }
      }
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        update: {
          sessionUpdate: "usage_update",
          used: 42000,
          size: 1000000
        }
      }
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        update: {
          sessionUpdate: "compaction_update",
          status: "completed",
          tokensBefore: 80000,
          tokensAfter: 20000,
          summary: "Compacted earlier reasoning"
        }
      }
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `AGY_OK:eager=${sawEagerMcp}:mode=${activeMode}` }
        }
      }
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        stopReason: "end_turn",
        usage: { inputTokens: 1500, outputTokens: 250, cachedReadTokens: 800 }
      }
    });
  }
});
"#,
    )?;

    let driver = wisp_drivers::antigravity::AntigravityDriver {
        binary: agy_shim.display().to_string(),
        config_dir: Some(tmp.path().join("agy_cfg")),
    };
    let diag = driver.diagnose();
    assert_eq!(diag.health, wisp_proto::DriverHealth::Ready);
    assert_eq!(diag.version.as_deref(), Some("1.5.26"));
    let neon = diag
        .catalog
        .models
        .iter()
        .find(|m| m.id == "gemini-4-neon")
        .expect("should de-combine gemini-4-neon-* slugs");
    assert!(neon.effort_levels.contains(&"xhigh".to_string()));

    let (handle, mut rx) = driver
        .start(DriverStartContext {
            variables: Default::default(),
            session_id: "ses_agy_1".into(),
            workspace_path: ws.clone(),
            native_session_id: None,
            model: Some("gemini-4-neon".into()),
            effort: Some("high".into()),
            permission_mode: Some("plan".into()),
            handoff_context: None,
            mcp: Some(McpInjectionContext {
                wisp_binary: "wisp".into(),
                daemon_url: "http://127.0.0.1:7420".into(),
                session_id: "ses_agy_1".into(),
                token: "tok_agy".into(),
                config_file_path: tmp.path().join("agy_mcp.json"),
            }),
        })
        .await?;

    handle.send_turn("test antigravity", PromptMode::FollowUp, &[]).await?;

    let mut reported_model = None;
    let mut bound_id = None;
    let mut saw_plan = false;
    let mut saw_ctx_usage = false;
    let mut saw_compaction = false;
    let mut assistant = String::new();
    let mut final_usage = None;

    while let Some(ev) = tokio::time::timeout(Duration::from_secs(5), rx.recv()).await? {
        match ev {
            DriverEvent::NativeSessionBound { native_id } => bound_id = Some(native_id),
            DriverEvent::SystemNotice { category, body, .. } if category == "model" => {
                reported_model = Some(body)
            }
            DriverEvent::PlanUpdated { items, .. } => {
                assert_eq!(items.len(), 2);
                saw_plan = true;
            }
            DriverEvent::ContextUsageUpdated { usage } => {
                if usage.context_tokens == Some(42_000) && usage.context_window == Some(1_000_000) {
                    saw_ctx_usage = true;
                }
            }
            DriverEvent::CompactionEvent {
                phase: wisp_proto::CompactionPhase::Completed,
                tokens_before: Some(80_000),
                tokens_after: Some(20_000),
                ..
            } => saw_compaction = true,
            DriverEvent::MessageDelta {
                channel: DeltaChannel::Assistant,
                text,
                ..
            } => assistant.push_str(&text),
            DriverEvent::TurnCompleted { usage, .. } => {
                final_usage = usage;
                break;
            }
            DriverEvent::Error { message } => panic!("unexpected antigravity error: {message}"),
            _ => {}
        }
    }

    assert_eq!(bound_id.as_deref(), Some("agy_ses_live_1"));
    assert_eq!(reported_model.as_deref(), Some("gemini-4-neon"));
    assert!(saw_plan, "should receive ACP plan update");
    assert!(saw_ctx_usage, "should receive ACP usage_update");
    assert!(saw_compaction, "should receive ACP compaction_update");
    assert!(
        assistant.contains("AGY_OK:eager=true:mode=plan"),
        "got: {assistant}"
    );
    let u = final_usage.expect("PromptResponse.usage should populate TurnCompleted usage");
    assert_eq!(u.input_tokens, 1500);
    assert_eq!(u.output_tokens, 250);
    assert_eq!(u.cache_read_tokens, Some(800));
    handle.shutdown().await?;

    // Verify stale native_session_id triggers -32002 fallback to session/new cleanly!
    let (h2, mut rx2) = driver
        .start(DriverStartContext {
            variables: Default::default(),
            session_id: "ses_agy_stale".into(),
            workspace_path: ws,
            native_session_id: Some("stale_missing_id".into()),
            model: None,
            effort: None,
            permission_mode: None,
            handoff_context: None,
            mcp: None,
        })
        .await?;
    let bound2 = tokio::time::timeout(Duration::from_secs(3), rx2.recv())
        .await?
        .expect("should bind fresh session after -32002 fallback");
    assert!(matches!(bound2, DriverEvent::NativeSessionBound { ref native_id } if native_id == "agy_ses_live_1"));
    h2.shutdown().await?;
    Ok(())
}

#[tokio::test]
async fn claude_codex_pi_harness_parity_events_and_interactive_prompts() -> Result<()> {
    let tmp = TempGuard::new("parity_all")?;
    let ws = tmp.path().join("repo");
    std::fs::create_dir_all(&ws)?;

    // 1. Claude Code: TodoWrite -> PlanUpdated, AskUserQuestion -> Questions + Submit, compact_boundary, parent_tool_use_id
    let claude_shim = write_executable_script(
        tmp.path(),
        "fake-claude-parity",
        r#"#!/usr/bin/env node
const readline = require("readline");
const rl = readline.createInterface({ input: process.stdin });
console.log(JSON.stringify({
  type: "system",
  subtype: "init",
  session_id: "claude_parity_1",
  slash_commands: ["compact", "review"]
}));
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "user") {
    console.log(JSON.stringify({
      type: "assistant",
      message: {
        usage: { input_tokens: 1000, cache_read_input_tokens: 4000, cache_creation_input_tokens: 500, output_tokens: 80 },
        content: [{
          type: "tool_use",
          id: "tu_todo",
          name: "TodoWrite",
          input: { todos: [{ id: "t1", content: "Audit drivers", status: "completed" }, { id: "t2", content: "Ship parity", status: "in_progress", activeForm: "Shipping parity" }] }
        }]
      }
    }));
    console.log(JSON.stringify({
      type: "assistant",
      parent_tool_use_id: "sub_call_9",
      message: { content: [{ type: "text", text: "Subagent detail" }] }
    }));
    console.log(JSON.stringify({
      type: "system",
      subtype: "compact_boundary",
      compact_metadata: { trigger: "auto", pre_tokens: 165000 }
    }));
    console.log(JSON.stringify({
      type: "control_request",
      request_id: "req_ask_1",
      request: {
        subtype: "can_use_tool",
        tool_name: "AskUserQuestion",
        input: {
          questions: [{
            header: "Database",
            question: "Which engine should we use?",
            multiSelect: false,
            options: [{ label: "SQLite", description: "Embedded" }, { label: "Postgres", description: "Server" }]
          }]
        }
      }
    }));
  } else if (msg.type === "control_response") {
    const ans = msg.response?.response?.updatedInput?.answers || {};
    console.log(JSON.stringify({
      type: "stream_event",
      event: { type: "content_block_delta", delta: { type: "text_delta", text: "PICKED:" + JSON.stringify(ans) } }
    }));
    console.log(JSON.stringify({
      type: "result",
      subtype: "success",
      total_cost_usd: 0.042,
      usage: { input_tokens: 1000, output_tokens: 120, cache_read_input_tokens: 4000 },
      modelUsage: { "claude-sonnet-4-6": { contextWindow: 200000 } }
    }));
  }
});
"#,
    )?;

    let claude = ClaudeCodeDriver {
        binary: claude_shim.display().to_string(),
        config_dir: Some(tmp.path().join("c_cfg")),
    };
    let (hc, mut rxc) = claude
        .start(DriverStartContext {
            variables: Default::default(),
            session_id: "ses_cp".into(),
            workspace_path: ws.clone(),
            native_session_id: None,
            model: None,
            effort: None,
            permission_mode: None,
            handoff_context: None,
            mcp: None,
        })
        .await?;
    hc.send_turn("go", PromptMode::FollowUp, &[]).await?;
    let mut saw_cmds = false;
    let mut saw_plan = false;
    let mut saw_subagent_parent = false;
    let mut saw_compact = false;
    let mut saw_questions = false;
    let mut c_text = String::new();
    let mut c_ctx_win = None;
    while let Some(ev) = tokio::time::timeout(Duration::from_secs(5), rxc.recv())
        .await
        .map_err(|_| anyhow::anyhow!("Timed out waiting for the Claude fixture"))?
    {
        match ev {
            DriverEvent::CommandsUpdated { commands } if commands.len() == 2 => saw_cmds = true,
            DriverEvent::PlanUpdated { items, .. } if items.len() == 2 => saw_plan = true,
            DriverEvent::MessageDelta { parent_call_id: Some(ref p), .. } if p == "sub_call_9" => {
                saw_subagent_parent = true;
            }
            DriverEvent::CompactionEvent {
                phase: wisp_proto::CompactionPhase::Completed,
                tokens_before: Some(165_000),
                ..
            } => saw_compact = true,
            DriverEvent::ApprovalRequested {
                vendor_request_id,
                prompt_kind: Some(wisp_proto::InteractivePromptKind::Questions { questions }),
                ..
            } => {
                assert_eq!(questions.len(), 1);
                saw_questions = true;
                hc.resolve_approval(
                    &vendor_request_id,
                    ApprovalDecision::Submit {
                        answers: serde_json::json!({ "Which engine should we use?": "SQLite" }),
                        persist_session: false,
                    },
                )
                .await?;
            }
            DriverEvent::MessageDelta {
                channel: DeltaChannel::Assistant,
                parent_call_id: None,
                text,
                ..
            } => c_text.push_str(&text),
            DriverEvent::TurnCompleted { usage, .. } => {
                c_ctx_win = usage.and_then(|u| u.context_window);
                break;
            }
            _ => {}
        }
    }
    assert!(saw_cmds && saw_plan && saw_subagent_parent && saw_compact && saw_questions);
    assert!(c_text.contains("SQLite"), "got: {c_text}");
    assert_eq!(c_ctx_win, Some(200_000));
    hc.shutdown().await?;

    // 2. Codex: turn/plan/updated, outputDelta, requestUserInput Submit, thread/tokenUsage/updated context window, thread/compacted, collabAgentToolCall
    let codex_shim = write_executable_script(
        tmp.path(),
        "fake-codex-parity",
        r#"#!/usr/bin/env node
const readline = require("readline");
const rl = readline.createInterface({ input: process.stdin });
function send(o) { process.stdout.write(JSON.stringify(o) + "\n"); }
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") return send({ id: msg.id, result: {} });
  if (msg.method === "initialized") return;
  if (msg.method === "model/list") return send({ id: msg.id, error: { code: -32601, message: "not supported" } });
  if (msg.method === "thread/start") return send({ id: msg.id, result: { thread: { id: "thr_p1" } } });
  if (msg.method === "turn/start") {
    send({ id: msg.id, result: { turn: { id: "trn_p1" } } });
    send({ method: "turn/started", params: { turn: { id: "trn_p1" } } });
    send({ method: "turn/plan/updated", params: { explanation: "Step plan", plan: [{ step: "Run tests", status: "inProgress" }] } });
    send({ method: "item/started", params: { item: { type: "collabAgentToolCall", id: "ca_1", tool: "spawnAgent", prompt: "Inspect UI" } } });
    send({ method: "item/commandExecution/outputDelta", params: { itemId: "cmd_1", delta: "compiling...\n" } });
    send({ method: "thread/compacted", params: { preTokens: 90000, postTokens: 18000 } });
    send({
      id: 55,
      method: "item/tool/requestUserInput",
      params: {
        questions: [{ id: "q_env", header: "Env", question: "Target env?", options: [{ label: "Staging" }, { label: "Prod" }] }]
      }
    });
  } else if (msg.id === 55 && msg.result) {
    const chosen = msg.result.answers?.q_env?.answers?.[0] || "";
    send({ method: "item/agentMessage/delta", params: { itemId: "m1", delta: `CODEX_ANS:${chosen}` } });
    send({
      method: "thread/tokenUsage/updated",
      params: { tokenUsage: { modelContextWindow: 258000, last: { inputTokens: 12000, cachedInputTokens: 3000, outputTokens: 500, totalTokens: 15500 } } }
    });
    send({ method: "turn/completed", params: { turn: { id: "trn_p1", status: "completed" } } });
  }
});
"#,
    )?;
    let codex = CodexDriver {
        binary: codex_shim.display().to_string(),
        config_dir: Some(tmp.path().join("x_cfg")),
    };
    let (hx, mut rxx) = codex
        .start(DriverStartContext {
            variables: Default::default(),
            session_id: "ses_xp".into(),
            workspace_path: ws.clone(),
            native_session_id: None,
            model: None,
            effort: None,
            permission_mode: None,
            handoff_context: None,
            mcp: None,
        })
        .await?;
    hx.send_turn("go", PromptMode::FollowUp, &[]).await?;
    let mut x_plan = false;
    let mut x_delta = false;
    let mut x_subagent = false;
    let mut x_compact = false;
    let mut x_ctx = false;
    let mut x_text = String::new();
    while let Some(ev) = tokio::time::timeout(Duration::from_secs(5), rxx.recv())
        .await
        .map_err(|_| anyhow::anyhow!("Timed out waiting for the Codex fixture"))?
    {
        match ev {
            DriverEvent::PlanUpdated { items, .. } if items.len() == 1 => x_plan = true,
            DriverEvent::ToolCallStarted {
                tool_kind: Some(ref k),
                ..
            } if k == "subagent" => x_subagent = true,
            DriverEvent::ToolCallDelta { chunk, .. } if chunk.contains("compiling") => {
                x_delta = true
            }
            DriverEvent::CompactionEvent {
                phase: wisp_proto::CompactionPhase::Completed,
                ..
            } => x_compact = true,
            DriverEvent::ContextUsageUpdated { usage } if usage.context_window == Some(258_000) => {
                x_ctx = true
            }
            DriverEvent::ApprovalRequested {
                vendor_request_id,
                prompt_kind: Some(wisp_proto::InteractivePromptKind::Questions { .. }),
                ..
            } => {
                hx.resolve_approval(
                    &vendor_request_id,
                    ApprovalDecision::Submit {
                        answers: serde_json::json!({ "q_env": "Prod" }),
                        persist_session: false,
                    },
                )
                .await?;
            }
            DriverEvent::MessageDelta { channel: DeltaChannel::Assistant, text, .. } => x_text.push_str(&text),
            DriverEvent::TurnCompleted { .. } => break,
            _ => {}
        }
    }
    assert!(x_plan && x_delta && x_subagent && x_compact && x_ctx);
    assert_eq!(x_text, "CODEX_ANS:Prod");
    hx.shutdown().await?;

    // 3. Pi: turn_end does NOT trigger premature TurnCompleted, real usage/cost, select UI, tool_execution_update, compaction_end
    let pi_shim = write_executable_script(
        tmp.path(),
        "fake-pi-parity",
        r#"#!/usr/bin/env node
const readline = require("readline");
const rl = readline.createInterface({ input: process.stdin });
function send(o) { process.stdout.write(JSON.stringify(o) + "\n"); }
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "get_state") {
    send({ type: "response", command: "get_state", success: true, data: { sessionId: "pi_p1", model: { contextWindow: 200000 } } });
  } else if (msg.type === "prompt") {
    send({ type: "tool_execution_start", toolCallId: "tc_p1", toolName: "bash", args: { command: "echo hi" } });
    send({ type: "tool_execution_update", toolCallId: "tc_p1", partialResult: { content: [{ type: "text", text: "partial output" }] } });
    send({ type: "tool_execution_end", toolCallId: "tc_p1", result: "done", isError: false });
    send({ type: "turn_end", message: { stopReason: "toolUse", usage: { input: 500, output: 50, cost: { total: 0.01 } } } });
    send({ type: "extension_ui_request", id: "ui_sel_1", method: "select", title: "Pick branch", options: ["main", "dev"] });
  } else if (msg.type === "extension_ui_response" && msg.id === "ui_sel_1") {
    send({ type: "compaction_end", result: { tokensBefore: 50000, tokensAfter: 12000, summary: "Trimmed logs" } });
    send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: `PI_VAL:${msg.value}` } });
    send({ type: "message_end", message: { stopReason: "stop", usage: { input: 600, output: 100, cost: { total: 0.02 } } } });
    send({ type: "agent_end" });
  }
});
"#,
    )?;
    let pi = PiDriver {
        binary: pi_shim.display().to_string(),
        config_dir: Some(tmp.path().join("p_cfg")),
    };
    let (hp, mut rxp) = pi
        .start(DriverStartContext {
            variables: Default::default(),
            session_id: "ses_pp".into(),
            workspace_path: ws,
            native_session_id: None,
            model: None,
            effort: None,
            permission_mode: None,
            handoff_context: None,
            mcp: None,
        })
        .await?;
    hp.send_turn("go", PromptMode::FollowUp, &[]).await?;
    let mut p_delta = false;
    let mut p_compact = false;
    let mut p_text = String::new();
    let mut p_turns = 0u32;
    let mut p_usage = None;
    while let Some(ev) = tokio::time::timeout(Duration::from_secs(5), rxp.recv())
        .await
        .map_err(|_| anyhow::anyhow!("Timed out waiting for the Pi fixture"))?
    {
        match ev {
            DriverEvent::ToolCallDelta {
                chunk,
                replace: true,
                ..
            } if chunk == "partial output" => p_delta = true,
            DriverEvent::CompactionEvent {
                phase: wisp_proto::CompactionPhase::Completed,
                tokens_before: Some(50_000),
                ..
            } => p_compact = true,
            DriverEvent::ApprovalRequested {
                vendor_request_id,
                prompt_kind: Some(wisp_proto::InteractivePromptKind::Questions { .. }),
                ..
            } => {
                hp.resolve_approval(
                    &vendor_request_id,
                    ApprovalDecision::Submit {
                        answers: serde_json::json!({ "value": "dev" }),
                        persist_session: false,
                    },
                )
                .await?;
            }
            DriverEvent::MessageDelta { channel: DeltaChannel::Assistant, text, .. } => p_text.push_str(&text),
            DriverEvent::TurnCompleted { usage, .. } => {
                p_turns += 1;
                p_usage = usage;
                break;
            }
            _ => {}
        }
    }
    assert!(p_delta && p_compact);
    assert_eq!(p_turns, 1, "turn_end must not emit premature TurnCompleted");
    assert_eq!(p_text, "PI_VAL:dev");
    let pu = p_usage.expect("Pi TurnCompleted should carry accumulated usage");
    assert_eq!(pu.input_tokens, 1100);
    assert_eq!(pu.output_tokens, 150);
    hp.shutdown().await?;
    Ok(())
}
