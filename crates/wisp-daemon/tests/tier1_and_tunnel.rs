use anyhow::Result;
use axum::routing::get;
use axum::{Json, Router};
use axum::response::Html;
use serde_json::{Value, json};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpListener;
use wisp_daemon::{DaemonConfig, Supervisor, start_daemon_with_drivers};
use wisp_drivers::DriverRegistry;
use wisp_drivers::claude::ClaudeCodeDriver;
use wisp_mcp::{McpBridgeConfig, serve_mcp_io};
use wisp_net::NetMode;
use wisp_proto::{
    EventKind, PeerRole, PortTunnelInfo, PromptMode, SessionPolicy, SessionState, WorkspaceSpec,
};

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(prefix: &str) -> Result<Self> {
        let dir = std::env::temp_dir().join(format!(
            "wisp_t1_{prefix}_{}",
            ulid::Ulid::new().to_string().to_lowercase()
        ));
        std::fs::create_dir_all(&dir)?;
        Ok(Self(dir))
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn run_git(dir: &Path, args: &[&str]) -> Result<()> {
    let out = Command::new("git").args(args).current_dir(dir).output()?;
    anyhow::ensure!(
        out.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&out.stderr)
    );
    Ok(())
}

async fn wait_until<F>(mut check: F, timeout_ms: u64) -> bool
where
    F: FnMut() -> bool,
{
    let deadline = tokio::time::Instant::now() + Duration::from_millis(timeout_ms);
    while tokio::time::Instant::now() < deadline {
        if check() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(35)).await;
    }
    check()
}

async fn spawn_custom_node(
    name: &str,
    root: &Path,
    drivers: DriverRegistry,
) -> Result<(String, Arc<Supervisor>)> {
    let node_dir = root.join(name);
    std::fs::create_dir_all(&node_dir)?;
    let cfg = DaemonConfig {
        bind_addr: "127.0.0.1:0".parse()?,
        db_path: node_dir.join(format!("{name}.db")),
        key_path: node_dir.join(format!("{name}.key")),
        data_dir: node_dir.join("data"),
        node_name: name.into(),
        net_mode: NetMode::LocalOnly,
        auth_token: None,
        public_url: None,
        require_auth_always: false,
    };
    let (addr, sup) = start_daemon_with_drivers(cfg, Arc::new(drivers)).await?;
    Ok((format!("http://{addr}"), sup))
}

#[tokio::test]
async fn tier1_native_teleport_and_remote_port_tunnel_preview_over_iroh() -> Result<()> {
    let tmp = TempDirGuard::new("teleport_tunnel")?;

    // Build a protocol-faithful Claude Code stream-json shim that persists JSONL into CLAUDE_CONFIG_DIR
    let shim_path = tmp.path().join("claude-shim");
    std::fs::write(
        &shim_path,
        r#"#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
const readline = require("readline");

const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("2.0.0 (Claude Code)"); process.exit(0); }
if (args[0] === "auth") { console.log(JSON.stringify({loggedIn:true})); process.exit(0); }
const resumeIdx = args.indexOf("--resume");
const resumed = resumeIdx >= 0;
const sessionId = resumed ? args[resumeIdx + 1] : "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

const cwd = process.cwd();
const encoded = cwd.replace(/[^a-zA-Z0-9-]/g, "-");
const projDir = path.join(process.env.CLAUDE_CONFIG_DIR, "projects", encoded);
fs.mkdirSync(projDir, { recursive: true });
const sessionFile = path.join(projDir, `${sessionId}.jsonl`);

console.log(JSON.stringify({ type: "system", subtype: "init", session_id: sessionId }));

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "user") {
    const text = msg.message.content[0].text;
    let prior = "";
    if (fs.existsSync(sessionFile)) {
      prior = fs.readFileSync(sessionFile, "utf8");
    }
    fs.appendFileSync(sessionFile, JSON.stringify({ type: "turn", cwd, sessionId, text }) + "\n");
    const reply = resumed
      ? `TIER1_RESUMED:${sessionId}:had_alpha=${prior.includes("alpha_secret_42")}:cwd_remapped=${prior.includes(cwd)}`
      : `TURN1_RECORDED:${sessionId}:${text}`;
    console.log(JSON.stringify({
      type: "stream_event",
      event: { type: "content_block_delta", delta: { type: "text_delta", text: reply } }
    }));
    console.log(JSON.stringify({ type: "result", subtype: "success" }));
  }
});
"#,
    )?;
    let mut perms = std::fs::metadata(&shim_path)?.permissions();
    perms.set_mode(0o755);
    std::fs::set_permissions(&shim_path, perms)?;

    let laptop_claude_cfg = tmp.path().join("laptop_claude_home");
    let server_claude_cfg = tmp.path().join("server_claude_home");

    let mut laptop_drivers = DriverRegistry::default();
    laptop_drivers.register(Arc::new(ClaudeCodeDriver {
        binary: shim_path.display().to_string(),
        config_dir: Some(laptop_claude_cfg.clone()),
    }));
    let mut server_drivers = DriverRegistry::default();
    server_drivers.register(Arc::new(ClaudeCodeDriver {
        binary: shim_path.display().to_string(),
        config_dir: Some(server_claude_cfg.clone()),
    }));

    let (laptop_url, laptop) = spawn_custom_node("laptop", tmp.path(), laptop_drivers).await?;
    let (server_url, server) = spawn_custom_node("server-1", tmp.path(), server_drivers).await?;
    let (_intruder_url, intruder) =
        spawn_custom_node("intruder", tmp.path(), DriverRegistry::default()).await?;

    // Pair server-1 with laptop over real Iroh QUIC
    let (ticket, _) = laptop.create_pairing_ticket(PeerRole::Server, 300).await?;
    server.join_pairing_ticket(&ticket).await?;

    let both_online = {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(4);
        let mut ok = false;
        while tokio::time::Instant::now() < deadline {
            let lp = laptop.list_peers().await?;
            let sp = server.list_peers().await?;
            if lp.iter().any(|p| p.label == "server-1" && p.online)
                && sp.iter().any(|p| p.label == "laptop" && p.online)
            {
                ok = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        ok
    };
    assert!(both_online, "laptop and server-1 should be online");

    // ── PART 1: Tier-1 Native State Teleport (`wisp move`) ──────────────────
    let laptop_repo = tmp.path().join("laptop_repo");
    std::fs::create_dir_all(&laptop_repo)?;
    run_git(&laptop_repo, &["init", "-q"])?;
    run_git(&laptop_repo, &["config", "--local", "commit.gpgsign", "false"])?;
    run_git(&laptop_repo, &["config", "user.email", "dev@wisp.local"])?;
    run_git(&laptop_repo, &["config", "user.name", "Wisp Dev"])?;
    std::fs::write(laptop_repo.join("index.html"), "<h1>v1</h1>\n")?;
    run_git(&laptop_repo, &["add", "."])?;
    run_git(&laptop_repo, &["commit", "-q", "-m", "init"])?;

    let server_repo = tmp.path().join("server_repo");
    run_git(
        tmp.path(),
        &[
            "clone",
            "-q",
            laptop_repo.to_str().unwrap(),
            server_repo.to_str().unwrap(),
        ],
    )?;

    // Spawn claude session on laptop and complete turn 1 so native JSONL exists
    let ses = laptop
        .spawn_session(
            Some("Tier-1 Teleport Session".into()),
            None,
            "claude".into(),
            WorkspaceSpec {
                path: laptop_repo.display().to_string(),
                repo_url: None,
            },
            Some("remember alpha_secret_42".into()),
            SessionPolicy::default(),
        )
        .await?;

    let turn1_done = wait_until(
        || {
            laptop
                .list_local_sessions()
                .unwrap_or_default()
                .iter()
                .any(|s| {
                    s.session_id == ses.session_id
                        && s.state == SessionState::Idle
                        && s.native_session_id.is_some()
                })
        },
        5000,
    )
    .await;
    assert!(turn1_done, "turn 1 should bind native_session_id and reach Idle");

    // Live-migrate session laptop -> server-1 with Tier-1 native state teleport!
    let ack = laptop
        .move_session(
            &ses.session_id,
            "server-1",
            Some(server_repo.display().to_string()),
        )
        .await?;
    assert_eq!(ack.new_generation, 2);
    assert!(
        ack.tier1_teleported,
        "MigrationAck must report tier1_teleported=true"
    );

    // Send turn 2 on server-1 (routed from laptop!) and verify Claude resumed its native JSONL with remapped cwd!
    laptop
        .send_prompt_routed(
            &ses.session_id,
            "what do you remember?".into(),
            PromptMode::FollowUp,
            "operator".into(),
        )
        .await?;

    let turn2_resumed = wait_until(
        || {
            server
                .list_events_after(&ses.session_id, 0)
                .unwrap_or_default()
                .iter()
                .any(|e| {
                    matches!(
                        &e.kind,
                        EventKind::MessageDelta { text, .. }
                        if text.contains("TIER1_RESUMED:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee:had_alpha=true:cwd_remapped=true")
                    )
                })
        },
        5000,
    )
    .await;
    assert!(
        turn2_resumed,
        "server-1 Claude driver must resume teleported native JSONL with remapped cwd"
    );

    // ── PART 2: Remote Server Web Preview & P2P Port Tunnel (`/wisp/tunnel/1`) ──
    // Start a real loopback-only web app simulating a Vite/Next dev server running on server-1
    let preview_app = Router::new()
        .route(
            "/",
            get(|| async {
                Html("<!doctype html><html><head><title>Server-1 App</title></head><body><h1>Hello from remote server-1</h1></body></html>")
            }),
        )
        .route("/api/ping", get(|| async { Json(json!({ "ok": true, "host": "server-1" })) }));
    let preview_listener = TcpListener::bind("127.0.0.1:0").await?;
    let remote_web_port = preview_listener.local_addr()?.port();
    tokio::spawn(async move {
        let _ = axum::serve(preview_listener, preview_app).await;
    });

    // Test MCP `wisp_expose_port` on server-1 emits PortExposed event
    let server_mcp_token = server.issue_mcp_token(&ses.session_id).await;
    let mcp_req = format!(
        "{}\n",
        json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": "wisp_expose_port",
                "arguments": { "port": remote_web_port, "label": "Vite Staging" }
            }
        })
    );
    let mut mcp_out = Vec::new();
    serve_mcp_io(
        McpBridgeConfig {
            daemon_url: server_url.clone(),
            session_id: ses.session_id.clone(),
            token: server_mcp_token,
        },
        tokio::io::BufReader::new(std::io::Cursor::new(mcp_req.into_bytes())),
        &mut mcp_out,
    )
    .await?;
    let mcp_resp: Value = serde_json::from_slice(&mcp_out)?;
    assert_eq!(mcp_resp["result"]["isError"], json!(false));
    assert!(
        server
            .list_events_after(&ses.session_id, 0)?
            .iter()
            .any(|e| matches!(&e.kind, EventKind::PortExposed { port, .. } if *port == remote_web_port)),
        "wisp_expose_port must emit PortExposed event"
    );

    // Open P2P port tunnel on laptop -> server-1 via HTTP POST /api/tunnels
    let http = reqwest::Client::new();
    let tunnel: PortTunnelInfo = http
        .post(format!("{laptop_url}/api/tunnels"))
        .json(&json!({
            "node": "server-1",
            "remote_port": remote_web_port,
            "label": "Vite Staging"
        }))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert_eq!(tunnel.remote_port, remote_web_port);
    assert_eq!(tunnel.node_name, "server-1");

    // 1. Fetch directly through raw TCP local port forward (`http://127.0.0.1:<local_port>/`) over Iroh `/wisp/tunnel/1`!
    let direct_html = http
        .get(&tunnel.local_url)
        .send()
        .await?
        .error_for_status()?
        .text()
        .await?;
    assert!(
        direct_html.contains("Hello from remote server-1"),
        "raw TCP tunnel should serve remote web app, got: {direct_html}"
    );

    // 2. Fetch through same-origin Web UI preview proxy (`/preview/{node}/{port}/` + subpath `/api/ping`)!
    let proxied_html = http
        .get(format!("{laptop_url}{}", tunnel.preview_path))
        .send()
        .await?
        .error_for_status()?
        .text()
        .await?;
    assert!(proxied_html.contains("Hello from remote server-1"));
    assert!(
        proxied_html.contains(&format!("<base href=\"{}\">", tunnel.preview_path)),
        "preview proxy should inject <base href> into HTML, got: {proxied_html}"
    );

    let proxied_api: Value = http
        .get(format!("{laptop_url}{}api/ping", tunnel.preview_path))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert_eq!(proxied_api["ok"], json!(true));
    assert_eq!(proxied_api["host"], json!("server-1"));

    // 3. Unauthorized peer MUST be rejected on `/wisp/tunnel/1`!
    let server_addr_json = server.net_node().await.unwrap().addr_json()?;
    let intruder_net = intruder.net_node().await.unwrap();
    let unauth_tunnel = intruder_net
        .open_tunnel_stream(&server.node_id, Some(&server_addr_json), remote_web_port)
        .await;
    assert!(
        unauth_tunnel.is_err(),
        "unauthorized peer must be rejected on /wisp/tunnel/1"
    );

    // 4. Close tunnel via DELETE /api/tunnels/{id}
    http.delete(format!("{laptop_url}/api/tunnels/{}", tunnel.tunnel_id))
        .send()
        .await?
        .error_for_status()?;
    let remaining: Vec<PortTunnelInfo> = http
        .get(format!("{laptop_url}/api/tunnels"))
        .send()
        .await?
        .json()
        .await?;
    assert!(remaining.is_empty());

    Ok(())
}
