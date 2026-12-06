use anyhow::Result;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::Duration;
use wisp_daemon::{DaemonConfig, Supervisor, start_daemon};
use wisp_mcp::{McpBridgeConfig, serve_mcp_io};
use wisp_net::NetMode;
use wisp_proto::{EventKind, PeerRole, SessionPolicy, SessionState, WorkspaceSpec};

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(prefix: &str) -> Result<Self> {
        let dir = std::env::temp_dir().join(format!(
            "wisp_test_{prefix}_{}",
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

async fn spawn_http_node(
    name: &str,
    root: &Path,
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
    let (addr, sup) = start_daemon(cfg).await?;
    Ok((format!("http://{addr}"), sup))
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

/// Send one or more JSON-RPC 2.0 requests through the real `wisp-mcp` stdio loop
/// against the live daemon HTTP endpoint `/api/mcp/call`.
async fn mcp_exchange(
    daemon_url: &str,
    session_id: &str,
    token: &str,
    requests: Vec<Value>,
) -> Result<Vec<Value>> {
    let mut input = String::new();
    for req in requests {
        input.push_str(&serde_json::to_string(&req)?);
        input.push('\n');
    }
    let reader = tokio::io::BufReader::new(std::io::Cursor::new(input.into_bytes()));
    let mut out_buf: Vec<u8> = Vec::new();
    serve_mcp_io(
        McpBridgeConfig {
            daemon_url: daemon_url.into(),
            session_id: session_id.into(),
            token: token.into(),
        },
        reader,
        &mut out_buf,
    )
    .await?;

    let text = String::from_utf8(out_buf)?;
    let mut responses = Vec::new();
    for line in text.lines() {
        if !line.trim().is_empty() {
            responses.push(serde_json::from_str(line)?);
        }
    }
    Ok(responses)
}

#[tokio::test]
async fn mcp_bridge_workspace_transfer_and_blob_acl_over_iroh() -> Result<()> {
    let tmp = TempDirGuard::new("mcp_ws")?;

    // 1. Start three real HTTP + Iroh nodes: laptop, server-1, and unauthorized intruder
    let (laptop_url, laptop) = spawn_http_node("laptop", tmp.path()).await?;
    let (server_url, server) = spawn_http_node("server-1", tmp.path()).await?;
    let (_intruder_url, intruder) = spawn_http_node("intruder", tmp.path()).await?;

    // 2. Pair server-1 with laptop over Iroh QUIC
    let (ticket, _meta) = laptop.create_pairing_ticket(PeerRole::Server, 300).await?;
    let paired = server.join_pairing_ticket(&ticket).await?;
    assert_eq!(paired.label, "laptop");

    // Wait until both nodes see each other online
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
    assert!(both_online, "laptop and server-1 should be online peers");

    // 3. Create a real git repository on laptop and clone base commit to server-1
    let laptop_repo = tmp.path().join("laptop_repo");
    std::fs::create_dir_all(&laptop_repo)?;
    run_git(&laptop_repo, &["init", "-q"])?;
    run_git(&laptop_repo, &["config", "user.email", "dev@wisp.local"])?;
    run_git(&laptop_repo, &["config", "user.name", "Wisp Dev"])?;
    std::fs::write(laptop_repo.join(".gitignore"), "secret.env\n")?;
    std::fs::write(
        laptop_repo.join("auth.rs"),
        "pub fn verify_token() -> bool {\n    false\n}\n",
    )?;
    run_git(&laptop_repo, &["add", "."])?;
    run_git(&laptop_repo, &["commit", "-q", "-m", "initial commit"])?;

    // Clone base repo onto server-1 so git_worktree materialization exercises full patch + untracked apply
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

    // Make uncommitted edit + untracked checklist + gitignored secret on laptop
    std::fs::write(
        laptop_repo.join("auth.rs"),
        "pub fn verify_token() -> bool {\n    true /* v2_uncommitted_fix */\n}\n",
    )?;
    let checklist_content = "# Review Checklist\n- Verify token expiry check\n";
    std::fs::write(laptop_repo.join("review_checklist.md"), checklist_content)?;
    std::fs::write(laptop_repo.join("secret.env"), "TOP_SECRET=never_transfer")?;

    // 4. Spawn coder session on laptop inside laptop_repo
    let coder = laptop
        .spawn_session(
            Some("Laptop Coder".into()),
            None,
            "mock".into(),
            WorkspaceSpec {
                path: laptop_repo.display().to_string(),
                repo_url: None,
            },
            None,
            SessionPolicy::default(),
        )
        .await?;
    let coder_token = laptop.issue_mcp_token(&coder.session_id).await;

    // 5. Exercise MCP JSON-RPC initialize + tools/list + wisp_list_peers
    let init_resps = mcp_exchange(
        &laptop_url,
        &coder.session_id,
        &coder_token,
        vec![
            json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05"}}),
            json!({"jsonrpc":"2.0","method":"notifications/initialized"}),
            json!({"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}),
            json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"wisp_list_peers","arguments":{}}}),
        ],
    )
    .await?;
    assert_eq!(init_resps.len(), 3, "notifications/initialized must produce no reply");
    let tools = init_resps[1]["result"]["tools"]
        .as_array()
        .expect("tools array");
    let tool_names: Vec<&str> = tools.iter().filter_map(|t| t["name"].as_str()).collect();
    for required in [
        "wisp_list_peers",
        "wisp_spawn",
        "wisp_send",
        "wisp_reply",
        "wisp_share_artifact",
        "wisp_thread_status",
    ] {
        assert!(tool_names.contains(&required), "missing MCP tool {required}");
    }
    let peers_payload = &init_resps[2]["result"]["structuredContent"]["peers"];
    assert!(
        peers_payload
            .as_array()
            .unwrap()
            .iter()
            .any(|p| p["label"] == "server-1"),
        "wisp_list_peers should list paired peer server-1"
    );

    // 6. Exercise wisp_share_artifact + verify authenticated /wisp/blob/1 fetch + intruder ACL block
    let share_resps = mcp_exchange(
        &laptop_url,
        &coder.session_id,
        &coder_token,
        vec![json!({
            "jsonrpc":"2.0",
            "id":10,
            "method":"tools/call",
            "params":{
                "name":"wisp_share_artifact",
                "arguments":{ "path": "review_checklist.md" }
            }
        })],
    )
    .await?;
    assert_eq!(share_resps[0]["result"]["isError"], json!(false));
    let artifact_hash = share_resps[0]["result"]["structuredContent"]["blob_hash"]
        .as_str()
        .expect("blob_hash")
        .to_string();

    // Workspace boundary check: wisp_share_artifact must refuse files outside session workspace
    let escape_resps = mcp_exchange(
        &laptop_url,
        &coder.session_id,
        &coder_token,
        vec![json!({
            "jsonrpc":"2.0",
            "id":11,
            "method":"tools/call",
            "params":{
                "name":"wisp_share_artifact",
                "arguments":{ "path": "/etc/hosts" }
            }
        })],
    )
    .await?;
    assert_eq!(escape_resps[0]["result"]["isError"], json!(true));
    assert!(
        escape_resps[0]["result"]["content"][0]["text"]
            .as_str()
            .unwrap_or("")
            .contains("policy forbids"),
        "expected workspace boundary denial, got {}",
        escape_resps[0]
    );

    // Server-1 fetches the exact BLAKE3 blob over Iroh `/wisp/blob/1`
    let fetched = server
        .read_blob_bytes(&artifact_hash, Some(&laptop.node_id))
        .await?;
    assert_eq!(String::from_utf8(fetched)?, checklist_content);

    // Unauthorized intruder must be REJECTED on `/wisp/blob/1` even with the valid hash!
    let laptop_addr_json = laptop.net_node().await.unwrap().addr_json()?;
    let intruder_net = intruder.net_node().await.unwrap();
    let intruder_attempt = intruder_net
        .fetch_blob(
            &laptop.node_id,
            Some(&laptop_addr_json),
            &artifact_hash,
            &intruder.blob_store(),
        )
        .await;
    assert!(
        intruder_attempt.is_err(),
        "unauthorized peer must be rejected on /wisp/blob/1"
    );

    // 7. Exercise wisp_spawn with attach_workspace=true from laptop -> server-1
    let spawn_resps = mcp_exchange(
        &laptop_url,
        &coder.session_id,
        &coder_token,
        vec![json!({
            "jsonrpc":"2.0",
            "id":20,
            "method":"tools/call",
            "params":{
                "name":"wisp_spawn",
                "arguments":{
                    "node": "server-1",
                    "driver": "mock",
                    "title": "Remote Reviewer",
                    "workspace": server_repo.display().to_string(),
                    "prompt": "Review uncommitted auth.rs changes",
                    "attach_workspace": true
                }
            }
        })],
    )
    .await?;
    assert_eq!(
        spawn_resps[0]["result"]["isError"],
        json!(false),
        "wisp_spawn failed: {}",
        spawn_resps[0]
    );
    let spawned_body = &spawn_resps[0]["result"]["structuredContent"];
    let reviewer_id = spawned_body["session_id"].as_str().unwrap().to_string();
    let reviewer_ws = PathBuf::from(spawned_body["workspace_path"].as_str().unwrap());
    assert_eq!(spawned_body["owner_name"], json!("server-1"));
    assert_eq!(spawned_body["thread_id"], json!(coder.thread_id));
    assert!(spawned_body["workspace_blob"].as_str().is_some());

    // Verify server-1 materialized an isolated git worktree with uncommitted edit & untracked file,
    // while strictly excluding .gitignored `secret.env`!
    assert_ne!(
        reviewer_ws, server_repo,
        "server-1 should materialize delta into an isolated worktree"
    );
    let remote_auth = std::fs::read_to_string(reviewer_ws.join("auth.rs"))?;
    assert!(
        remote_auth.contains("v2_uncommitted_fix"),
        "materialized remote worktree should contain uncommitted diff, got: {remote_auth}"
    );
    assert_eq!(
        std::fs::read_to_string(reviewer_ws.join("review_checklist.md"))?,
        checklist_content
    );
    assert!(
        !reviewer_ws.join("secret.env").exists(),
        ".gitignore'd secret.env must NOT be transferred"
    );

    // Wait for reviewer's initial turn to complete and return to Idle
    let reviewer_idle = wait_until(
        || {
            server
                .list_local_sessions()
                .unwrap_or_default()
                .iter()
                .any(|s| s.session_id == reviewer_id && s.state == SessionState::Idle)
        },
        4000,
    )
    .await;
    assert!(reviewer_idle, "reviewer session should finish initial turn");

    // 8. Policy enforcement: spawned child has `can_spawn = false`, so calling wisp_spawn via MCP must fail
    let reviewer_token = server.issue_mcp_token(&reviewer_id).await;
    let denied_resps = mcp_exchange(
        &server_url,
        &reviewer_id,
        &reviewer_token,
        vec![json!({
            "jsonrpc":"2.0",
            "id":30,
            "method":"tools/call",
            "params":{
                "name":"wisp_spawn",
                "arguments":{ "driver": "mock", "title": "Unauthorized Child" }
            }
        })],
    )
    .await?;
    assert_eq!(denied_resps[0]["result"]["isError"], json!(true));
    assert!(
        denied_resps[0]["result"]["content"][0]["text"]
            .as_str()
            .unwrap_or("")
            .contains("policy forbids"),
        "expected policy denial error, got {}",
        denied_resps[0]
    );

    // 9. Cross-node wisp_send (with updated workspace delta) -> wisp_reply (correlated wake-up)
    std::fs::write(
        laptop_repo.join("auth.rs"),
        "pub fn verify_token() -> bool {\n    true /* v3_second_patch */\n}\n",
    )?;
    let send_resps = mcp_exchange(
        &laptop_url,
        &coder.session_id,
        &coder_token,
        vec![json!({
            "jsonrpc":"2.0",
            "id":40,
            "method":"tools/call",
            "params":{
                "name":"wisp_send",
                "arguments":{
                    "target_session": reviewer_id,
                    "message": "Updated auth.rs with v3 fix, please re-check",
                    "attach_workspace": true
                }
            }
        })],
    )
    .await?;
    assert_eq!(send_resps[0]["result"]["isError"], json!(false));
    let sent_msg_id = send_resps[0]["result"]["structuredContent"]["msg_id"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(send_resps[0]["result"]["structuredContent"]["workspace_blob"].is_string());

    // Wait for server-1 reviewer to materialize the envelope workspace delta & record MigrationNote
    let envelope_materialized = wait_until(
        || {
            server
                .list_events_after(&reviewer_id, 0)
                .unwrap_or_default()
                .iter()
                .any(|e| matches!(&e.kind, EventKind::MigrationNote { text } if text.contains("Workspace delta")))
        },
        4000,
    )
    .await;
    assert!(
        envelope_materialized,
        "server-1 should fetch and materialize envelope workspace delta"
    );

    // Reviewer replies back to laptop coder via wisp_reply with correlation_id
    let reply_resps = mcp_exchange(
        &server_url,
        &reviewer_id,
        &reviewer_token,
        vec![json!({
            "jsonrpc":"2.0",
            "id":50,
            "method":"tools/call",
            "params":{
                "name":"wisp_reply",
                "arguments":{
                    "target_session": coder.session_id,
                    "correlation_id": sent_msg_id,
                    "message": "LGTM: v3_second_patch looks clean!"
                }
            }
        })],
    )
    .await?;
    assert_eq!(reply_resps[0]["result"]["isError"], json!(false));

    // Verify coder on laptop wakes up and receives the correlated reply envelope
    let coder_got_reply = wait_until(
        || {
            laptop
                .list_events_after(&coder.session_id, 0)
                .unwrap_or_default()
                .iter()
                .any(|e| {
                    matches!(
                        &e.kind,
                        EventKind::EnvelopeReceived { envelope }
                        if envelope.correlation_id.as_deref() == Some(sent_msg_id.as_str())
                    )
                })
        },
        4000,
    )
    .await;
    assert!(
        coder_got_reply,
        "laptop coder should wake and receive correlated wisp_reply"
    );

    // Wait for coder to finish processing the reply turn before moving
    let coder_idle = wait_until(
        || {
            laptop
                .list_local_sessions()
                .unwrap_or_default()
                .iter()
                .any(|s| s.session_id == coder.session_id && s.state == SessionState::Idle)
        },
        4000,
    )
    .await;
    assert!(coder_idle, "coder session should return to Idle");

    // 10. Check wisp_thread_status shows both sessions in the thread
    let status_resps = mcp_exchange(
        &laptop_url,
        &coder.session_id,
        &coder_token,
        vec![json!({
            "jsonrpc":"2.0",
            "id":60,
            "method":"tools/call",
            "params":{ "name":"wisp_thread_status", "arguments":{} }
        })],
    )
    .await?;
    assert_eq!(status_resps[0]["result"]["isError"], json!(false));
    let thread_sessions = status_resps[0]["result"]["structuredContent"]["sessions"]
        .as_array()
        .unwrap();
    assert!(
        thread_sessions.len() >= 2,
        "thread status should list both laptop coder and remote server-1 reviewer"
    );

    // 11. Live-migrate coder from laptop -> server-1 and verify latest uncommitted edit transfers over /wisp/blob/1
    std::fs::write(
        laptop_repo.join("auth.rs"),
        "pub fn verify_token() -> bool {\n    true /* v4_migrated_to_server */\n}\n",
    )?;
    let ack = laptop
        .move_session(
            &coder.session_id,
            "server-1",
            Some(server_repo.display().to_string()),
        )
        .await?;
    assert_eq!(ack.new_generation, 2);
    assert_eq!(ack.target_node_name, "server-1");

    let moved_on_server = server
        .list_local_sessions()?
        .into_iter()
        .find(|s| s.session_id == coder.session_id)
        .expect("migrated session should live on server-1");
    let moved_auth = std::fs::read_to_string(Path::new(&moved_on_server.workspace_path).join("auth.rs"))?;
    assert!(
        moved_auth.contains("v4_migrated_to_server"),
        "migrated workspace on server-1 should contain v4 uncommitted edit, got: {moved_auth}"
    );

    Ok(())
}
