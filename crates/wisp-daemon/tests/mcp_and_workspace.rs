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
    run_git(&laptop_repo, &["config", "--local", "commit.gpgsign", "false"])?;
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
    // Initialization advertises static tool definitions only.
    assert!(init_resps[0]["result"].get("instructions").is_none());
    let bootstrap = serde_json::to_string(&init_resps[..2])?;
    for private_value in ["server-1", "Laptop Coder", coder.session_id.as_str()] {
        assert!(!bootstrap.contains(private_value));
    }
    let tools = init_resps[1]["result"]["tools"]
        .as_array()
        .expect("tools array");
    let tool_names: Vec<&str> = tools.iter().filter_map(|t| t["name"].as_str()).collect();
    for required in [
        "wisp_list_peers",
        "wisp_list_sessions",
        "wisp_spawn",
        "wisp_send",
        "wisp_reply",
        "wisp_share_artifact",
        "wisp_thread_status",
    ] {
        assert!(tool_names.contains(&required), "missing MCP tool {required}");
    }
    assert!(!tool_names.contains(&"wisp_set_status"));
    assert!(init_resps[2]["result"]["structuredContent"].get("sessions").is_none());
    let directory = init_resps[2]["result"]["content"][0]["text"].as_str().unwrap();
    assert!(directory.len() < 4096, "two machines should fit in 4 KiB");
    assert!(!directory.contains("models") && !directory.contains("addr_json"));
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

#[tokio::test]
async fn distributed_task_capabilities_review_and_handoff() -> Result<()> {
    use wisp_proto::work::{MachineProfile, PeerAccess, Task, WorkOp};

    let tmp = TempDirGuard::new("task")?;
    let (_, laptop) = spawn_http_node("laptop", tmp.path()).await?;
    let (_, cluster) = spawn_http_node("cluster", tmp.path()).await?;
    let (ticket, _) = laptop.create_pairing_ticket(PeerRole::Server, 300).await?;
    cluster.join_pairing_ticket(&ticket).await?;
    tokio::time::timeout(Duration::from_secs(10), async {
        while !laptop
            .list_peers()
            .await
            .unwrap()
            .iter()
            .any(|p| p.online && !p.is_local)
        {
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    })
    .await?;

    let repo = tmp.path().join("source");
    std::fs::create_dir_all(&repo)?;
    run_git(&repo, &["init", "-q"])?;
    run_git(&repo, &["config", "user.name", "Test"])?;
    run_git(&repo, &["config", "user.email", "test@example.com"])?;
    std::fs::write(repo.join("lib.txt"), "before")?;
    run_git(&repo, &["add", "."])?;
    run_git(
        &repo,
        &["-c", "commit.gpgsign=false", "commit", "-qm", "base"],
    )?;
    let checkout = tmp.path().join("checkout");
    run_git(tmp.path(), &["clone", "-q", "source", "checkout"])?;
    let hint = checkout.display().to_string();
    let root = laptop
        .spawn_session(
            Some("Investigate".into()),
            None,
            "mock".into(),
            WorkspaceSpec {
                path: repo.display().to_string(),
                repo_url: None,
            },
            None,
            SessionPolicy::default(),
        )
        .await?;
    let sid = &root.session_id;
    let token = laptop.issue_mcp_token(sid).await;
    let local = |op| laptop.work_on("local", op);
    let remote = |op| laptop.work_on("cluster", op);
    let task = WorkOp::SaveTask {
        session_id: sid.clone(),
        task: Task {
            title: "Investigate".into(),
            project: "checkout".into(),
            decisions: "Use staging".into(),
            ..Default::default()
        },
    };
    assert_eq!(local(task.clone()).await?["revision"], 1);
    assert!(
        local(task).await.is_err(),
        "stale edits must not overwrite a task"
    );
    let profile = WorkOp::SaveProfile {
        profile: MachineProfile {
            capabilities: vec!["staging-read".into()],
            ..Default::default()
        },
    };
    remote(profile.clone()).await?;
    let machines = laptop
        .execute_mcp_tool(sid, &token, "wisp_list_peers", json!({}))
        .await?;
    assert!(machines.get("sessions").is_none());
    assert!(machines["profiles"].as_array().unwrap().iter().any(|p|
        p["endpoint_id"] == cluster.node_id
            && p["profile"]["capabilities"] == json!(["staging-read"])
            && p.get("agents").is_none()
    ));
    let request = json!({
        "driver":"mock", "required_capabilities":["staging-read"],
        "workspace":hint, "prompt":"Check the checkout"
    });
    assert!(
        laptop
            .execute_mcp_tool(
                sid,
                &token,
                "wisp_spawn",
                json!({"driver":"mock","required_capabilities":["missing"]})
            )
            .await
            .is_err()
    );
    let child = laptop
        .execute_mcp_tool(sid, &token, "wisp_spawn", request.clone())
        .await?;
    assert_eq!(child["owner_node"], cluster.node_id);
    assert_eq!(child["thread_id"], root.thread_id);
    local(profile).await?;
    assert!(
        laptop
            .execute_mcp_tool(sid, &token, "wisp_spawn", request)
            .await
            .is_err(),
        "ambiguous matches must not dispatch"
    );
    let cid = child["session_id"].as_str().unwrap();
    // Neither the saved task decision nor the machine profile is a prompt.
    assert!(
        wait_until(
            || cluster.list_events_after(cid, 0).unwrap().iter().any(|ev|
                matches!(&ev.kind, EventKind::PromptAccepted { text, .. } if text == "Check the checkout")
            ),
            5000
        )
        .await
    );
    let child_token = cluster.issue_mcp_token(cid).await;
    cluster
        .execute_mcp_tool(
            cid,
            &child_token,
            "wisp_update_knowledge",
            json!({"text":"Test fixture available"}),
        )
        .await?;
    let observed = remote(WorkOp::Describe).await?;
    assert_eq!(observed["profile"]["notes"][0]["session_id"], cid);
    assert_eq!(observed["profile"]["capabilities"], json!(["staging-read"]));

    let brief = laptop.execute_mcp_tool(sid, &token, "wisp_list_peers", json!({"node":"cluster"})).await?;
    assert_eq!(brief["peers"].as_array().unwrap().len(), 1);
    assert_eq!(brief["profiles"].as_array().unwrap().len(), 1);
    assert!(brief["profiles"][0]["profile"].get("notes").is_none());
    assert!(brief["peers"][0]["drivers"].as_array().unwrap().iter().any(|d|
        d["name"] == "mock" && d["health"] == "ready" && d.get("models").is_none()
    ));
    let details = laptop.execute_mcp_tool(sid, &token, "wisp_list_peers", json!({"node":"cluster","details":true})).await?;
    assert_eq!(details["profiles"][0]["profile"]["notes"][0]["text"], "Test fixture available");
    assert!(details["peers"][0]["drivers"].as_array().unwrap().iter().any(|d|
        d["name"] == "mock" && d["models"].is_array()
    ));
    assert!(laptop.execute_mcp_tool(sid, &token, "wisp_list_peers", json!({"node":"missing"})).await.is_err());

    let run = WorkOp::Run {
        session_id: cid.into(),
        argv: vec!["echo".into(), "test".into()],
    };
    assert!(
        remote(run.clone()).await.is_err(),
        "commands must start disabled"
    );
    cluster
        .save_access(
            &laptop.node_id,
            PeerAccess {
                commands: true,
                ..Default::default()
            },
        )
        .await?;
    let cmd = remote(run).await?;
    let rid = cmd["run_id"].as_str().unwrap().to_owned();
    assert!(
        wait_until(
            || cluster.list_events_after(cid, 0).unwrap().iter().any(
                |ev| matches!(&ev.kind,EventKind::ToolCallOutput{call_id,..} if call_id==&rid)
            ),
            3000
        )
        .await
    );
    let output = laptop
        .execute_mcp_tool(
            sid,
            &token,
            "wisp_run",
            json!({"session_id":cid,"run_id":rid}),
        )
        .await?;
    assert_eq!(output["output"]["stdout"], "test\n");
    let sleep = remote(WorkOp::Run {
        session_id: cid.into(),
        argv: vec!["sleep".into(), "30".into()],
    })
    .await?;
    let run_id = sleep["run_id"].as_str().unwrap().to_owned();
    remote(WorkOp::Cancel {
        run_id: run_id.clone(),
    })
    .await?;
    assert!(wait_until(||cluster.list_events_after(cid,0).unwrap().iter().any(|ev|
        matches!(&ev.kind,EventKind::ToolCallOutput{call_id,output,..} if call_id==&run_id && output["cancelled_or_timed_out"]==true)), 3000).await);

    let capture = WorkOp::Revision {
        session_id: sid.clone(),
    };
    let before = local(capture.clone()).await?;
    std::fs::write(repo.join("lib.txt"), "after")?;
    std::fs::write(repo.join("notes.txt"), "new")?;
    let review = |snapshot: &Value| WorkOp::Review {
        session_id: sid.clone(),
        revision: snapshot["revision"].as_str().unwrap().into(),
        result: "verified".into(),
        notes: "smoke".into(),
    };
    assert!(
        local(review(&before)).await.is_err(),
        "changed files invalidate validation"
    );
    let current = local(capture.clone()).await?;
    local(review(&current)).await?;
    let published = laptop.publish_artifact(sid, "notes.txt").await?;
    let err = laptop
        .move_session(sid, "cluster", Some(tmp.path().display().to_string()))
        .await
        .unwrap_err();
    assert!(err.to_string().contains("Git checkout"), "{err}");
    assert_eq!(laptop.list_local_sessions()?[0].generation, 1);
    let ack = laptop.move_session(sid, "cluster", Some(hint)).await?;
    assert_eq!(ack.new_generation, 2);
    assert_eq!(remote(capture).await?["revision"], current["revision"]);
    assert_eq!(
        cluster.read_blob_bytes(&published.blob_hash, None).await?,
        b"new"
    );
    let overview = remote(WorkOp::Overview).await?;
    assert_eq!(
        overview["tasks"][&root.thread_id]["decisions"],
        "Use staging"
    );
    assert_eq!(overview["reviews"][sid][0]["revision"], current["revision"]);
    let receipt = remote(WorkOp::Receipt {
        session_id: sid.clone(),
        generation: 2,
    })
    .await?;
    assert_eq!(receipt["workspace"], ack.workspace);
    assert!(laptop.list_local_sessions()?.is_empty());
    cluster.revoke_peer(&laptop.node_id).await?;
    assert!(!cluster.access(&laptop.node_id)?.commands);
    cluster.shutdown().await;
    laptop.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn on_demand_discovery_and_automations_on_two_daemons() -> Result<()> {
    use wisp_proto::work::WorkOp;
    let tmp = TempDirGuard::new("automations")?;
    let (_, host) = spawn_http_node("owner", tmp.path()).await?;
    let (_, worker) = spawn_http_node("gpu", tmp.path()).await?;
    let (invite, _) = host.create_pairing_ticket(PeerRole::Server, 300).await?;
    worker.join_pairing_ticket(&invite).await?;
    let spawn = |s: &Arc<Supervisor>| {
        let s = s.clone();
        let path = tmp.path().display().to_string();
        async move {
            s.spawn_session(
                None,
                None,
                "mock".into(),
                WorkspaceSpec {
                    path,
                    repo_url: None,
                },
                None,
                SessionPolicy::default(),
            )
            .await
        }
    };
    let a = spawn(&host).await?.session_id;
    let b = spawn(&worker).await?.session_id;
    let token = host.issue_mcp_token(&a).await;
    let mcp = |name: &'static str, args| host.execute_mcp_tool(&a, &token, name, args);
    let run = |request: Value| {
        host.work_on(
            "local",
            WorkOp::Control {
                request: serde_json::from_value(request).unwrap(),
            },
        )
    };
    // Scheduling on the other daemon validates the caller against its own
    // directory. Each side receives the other's updates independently.
    assert!(
        wait_until(
            || {
                host.list_sessions()
                    .unwrap()
                    .iter()
                    .any(|s| s.session_id == b)
                    && worker
                        .list_sessions()
                        .unwrap()
                        .iter()
                        .any(|s| s.session_id == a)
            },
            10000
        )
        .await
    );
    let before = worker.list_events_after(&b, 0)?;
    let lookup = mcp("wisp_list_sessions", json!({"node":"gpu","query":"MoCk"})).await?;
    assert_eq!(lookup["sessions"].as_array().unwrap().len(), 1);
    assert_eq!(lookup["sessions"][0]["session_id"], b);
    assert!(lookup["sessions"][0].get("last_summary").is_none());
    assert!(lookup.get("profiles").is_none());
    assert_eq!(worker.list_events_after(&b, 0)?.len(), before.len());
    let first = mcp("wisp_list_sessions", json!({"limit":1})).await?;
    assert_eq!(first["next_offset"], 1);
    let second = mcp(
        "wisp_list_sessions",
        json!({"limit":1,"offset":first["next_offset"]}),
    )
    .await?;
    assert_ne!(
        first["sessions"][0]["session_id"],
        second["sessions"][0]["session_id"]
    );
    assert!(second["next_offset"].is_null());
    assert!(
        mcp("wisp_list_sessions", json!({"limit":101}))
            .await
            .is_err()
    );
    assert!(
        mcp(
            "wisp_send",
            json!({"target_session":"@gpu","message":"hello"})
        )
        .await
        .is_err()
    );
    assert!(
        run(json!({"kind":"schedule","target":"@gpu","message":"no","after":"1m"}))
            .await
            .is_err()
    );
    assert!(
        serde_json::from_value::<wisp_proto::control::Control>(
            json!({"kind":"bind","name":"gpu","session_id":b})
        )
        .is_err()
    );
    assert!(
        mcp(
            "wisp_schedule",
            json!({"target":b,"after":"10s","message":"not allowed"})
        )
        .await
        .is_err()
    );
    let timer = mcp("wisp_schedule", json!({"after":"1h","message":"later"})).await?;
    let listed = mcp("wisp_list_automations", json!({})).await?;
    assert_eq!(timer["id"], listed["rules"][0]["id"]);
    mcp("wisp_cancel", json!({"id":timer["id"]})).await?;
    let remote_timer = mcp(
        "wisp_schedule",
        json!({"node":"gpu","after":"1h","message":"remote reminder"}),
    )
    .await?;
    let remote_rules = mcp("wisp_list_automations", json!({"node":"gpu"})).await?;
    assert_eq!(remote_rules["rules"][0]["id"], remote_timer["id"]);
    mcp("wisp_cancel", json!({"node":"gpu","id":remote_timer["id"]})).await?;
    let receipt = mcp(
        "wisp_send",
        json!({"target_session":lookup["sessions"][0]["session_id"],"message":"hello"}),
    )
    .await?;
    assert_eq!(receipt["status"], "dispatched");
    let sub = run(
        json!({"kind":"subscribe","target":b,"message":"Check the baseline","topic":"ml/*","filter":{"run":5},"once":true}),
    )
    .await?;
    let publish = || mcp("wisp_publish", json!({"topic":"ml/done","data":{"run":5}}));
    assert!(mcp("wisp_cancel", json!({"id":sub["id"]})).await.is_err());
    assert!(
        mcp(
            "wisp_publish",
            json!({"topic":"wisp/session/idle","data":{}})
        )
        .await
        .is_err()
    );
    run(json!({"kind":"pause","id":sub["id"],"paused":true})).await?;
    assert_eq!(publish().await?["queued"], 0);
    run(json!({"kind":"pause","id":sub["id"],"paused":false})).await?;
    assert_eq!(
        mcp("wisp_publish", json!({"topic":"ml/done","data":{"run":6}})).await?["queued"],
        0
    );
    assert_eq!(publish().await?["queued"], 1);
    assert_eq!(publish().await?["queued"], 0);
    let received = |s: &Supervisor, id: &str, expected: &str| {
        s.list_events_after(id,0).unwrap().iter()
        .filter(|e|matches!(&e.kind,EventKind::EnvelopeReceived{envelope} if envelope.body.contains(expected))).count()
    };
    assert!(wait_until(|| received(&worker, &b, "Check the baseline") == 1, 15000).await);
    assert_eq!(received(&worker, &b, "hello"), 1);
    run(json!({"kind":"schedule","target":a,"after":"2s","message":"new context"})).await?;
    host.rename_session(&a, "Renamed conversation")?;
    assert!(wait_until(|| received(&host, &a, "new context") == 1, 10000).await);
    assert_eq!(received(&worker, &b, "new context"), 0);
    assert!(wait_until(||host.list_events_after(&a,0).unwrap().iter().any(|e|matches!(&e.kind,EventKind::PromptAccepted{text,..} if text.contains("new context"))),6000).await);
    let list = run(json!({"kind":"list"})).await?;
    assert_eq!(list["rules"], json!([]));
    assert!(list.get("agents").is_none());
    assert_eq!(list["history"][0]["status"], "delivered");
    worker.shutdown().await;
    host.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn automation_survives_daemon_restart_and_suppresses_self_wakes() -> Result<()> {
    let tmp = TempDirGuard::new("restart")?;
    let (_, first) = spawn_http_node("scheduler", tmp.path()).await?;
    let sid = first
        .spawn_session(
            None,
            None,
            "mock".into(),
            WorkspaceSpec {
                path: tmp.path().display().to_string(),
                repo_url: None,
            },
            None,
            SessionPolicy::default(),
        )
        .await?
        .session_id;
    let token = first.issue_mcp_token(&sid).await;
    first
        .execute_mcp_tool(
            &sid,
            &token,
            "wisp_schedule",
            json!({"after":"2s","message":"restart reminder"}),
        )
        .await?;
    first
        .execute_mcp_tool(
            &sid,
            &token,
            "wisp_subscribe",
            json!({"topic":"wisp/session/idle","once":true}),
        )
        .await?;
    first.shutdown().await;
    drop(first);
    tokio::time::sleep(Duration::from_millis(2100)).await;
    let (_, second) = spawn_http_node("scheduler", tmp.path()).await?;
    let received = |s: &Supervisor| {
        s.list_events_after(&sid, 0)
            .unwrap()
            .iter()
            .filter(|e| matches!(&e.kind, EventKind::EnvelopeReceived { .. }))
            .count()
    };
    assert!(wait_until(|| received(&second) == 1, 5000).await);
    assert!(
        wait_until(
            || second
                .list_events_after(&sid, 0)
                .unwrap()
                .iter()
                .any(|e| matches!(e.kind, EventKind::TurnCompleted { .. })),
            5000
        )
        .await
    );
    let token = second.issue_mcp_token(&sid).await;
    let list = second
        .execute_mcp_tool(&sid, &token, "wisp_list_automations", json!({}))
        .await?;
    assert_eq!(list["rules"].as_array().unwrap().len(), 1);
    assert_eq!(list["rules"][0]["topic"], "wisp/session/idle");
    assert_eq!(list["pending"], json!([]));
    second.shutdown().await;
    drop(second);
    let (_, third) = spawn_http_node("scheduler", tmp.path()).await?;
    tokio::time::sleep(Duration::from_millis(1300)).await;
    assert_eq!(received(&third), 1);
    third.shutdown().await;
    Ok(())
}
