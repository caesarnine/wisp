use anyhow::Result;
use axum::Router;
use axum::extract::ws::{Message as AxumWsMsg, WebSocketUpgrade};
use axum::response::{Html, IntoResponse};
use axum::routing::get;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::Message as TungMsg;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use wisp_daemon::{DaemonConfig, Supervisor, start_daemon_with_drivers};
use wisp_drivers::DriverRegistry;
use wisp_net::NetMode;
use wisp_proto::{
    MobilePairLink, PeerRole, RemoteAuthStatus, SessionSummary, WorkspaceCommitResult,
    WorkspaceDiffStatus, WorkspacePullResult,
};

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(prefix: &str) -> Result<Self> {
        let dir = std::env::temp_dir().join(format!(
            "wisp_p6_{prefix}_{}",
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

async fn spawn_node(
    name: &str,
    root: &Path,
    auth_token: Option<String>,
    require_auth_always: bool,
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
        auth_token,
        public_url: None,
        require_auth_always,
    };
    let (addr, sup) = start_daemon_with_drivers(cfg, Arc::new(DriverRegistry::default())).await?;
    Ok((format!("http://{addr}"), sup))
}

#[tokio::test]
async fn worktrees_diff_commit_pull_remote_pty_ws_hmr_and_remote_auth() -> Result<()> {
    let tmp = TempDirGuard::new("suite")?;
    let (laptop_url, laptop) = spawn_node("laptop", tmp.path(), None, false).await?;
    let (_server_url, server) = spawn_node("server-1", tmp.path(), None, false).await?;

    // Pair server-1 with laptop over real Iroh QUIC
    let (ticket, _) = laptop.create_pairing_ticket(PeerRole::Server, 300).await?;
    server.join_pairing_ticket(&ticket).await?;

    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    let mut online = false;
    while tokio::time::Instant::now() < deadline {
        let lp = laptop.list_peers().await?;
        let sp = server.list_peers().await?;
        if lp.iter().any(|p| p.label == "server-1" && p.online)
            && sp.iter().any(|p| p.label == "laptop" && p.online)
        {
            online = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
    assert!(online, "laptop and server-1 should become online over Iroh");

    let http = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()?;

    // ── PILLAR 1: Remote Worktree + Live Diff / Pull-Back / Revert / Commit ──
    let server_repo = tmp.path().join("server_repo");
    std::fs::create_dir_all(&server_repo)?;
    run_git(&server_repo, &["init", "-q"])?;
    run_git(&server_repo, &["config", "--local", "commit.gpgsign", "false"])?;
    run_git(&server_repo, &["config", "user.email", "dev@wisp.local"])?;
    run_git(&server_repo, &["config", "user.name", "Wisp Dev"])?;
    std::fs::write(server_repo.join("app.txt"), "line1\nline2\n")?;
    run_git(&server_repo, &["add", "."])?;
    run_git(&server_repo, &["commit", "-q", "-m", "init"])?;

    let laptop_repo = tmp.path().join("laptop_repo");
    run_git(
        tmp.path(),
        &[
            "clone",
            "-q",
            server_repo.to_str().unwrap(),
            laptop_repo.to_str().unwrap(),
        ],
    )?;

    let server_id = server.node_id.clone();
    let created: SessionSummary = http
        .post(format!("{laptop_url}/api/sessions"))
        .json(&json!({
            "node_id": server_id,
            "title": "Remote Worktree Feature",
            "driver": "mock",
            "workspace": { "path": server_repo.display().to_string() },
            "isolate_worktree": true,
            "branch": "wisp/feat-workbench"
        }))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;

    let wt_path = PathBuf::from(&created.workspace_path);
    assert_ne!(
        wt_path, server_repo,
        "isolated worktree path must be distinct from base repo"
    );
    assert!(wt_path.exists(), "remote worktree directory must exist");

    // Simulate agent edits inside the remote worktree on server-1
    std::fs::write(wt_path.join("app.txt"), "line1\nline2_remote_edit\n")?;
    std::fs::write(wt_path.join("scratch.txt"), "temp note\n")?;

    // Inspect remote diff from laptop over Iroh /wisp/rpc/1
    let diff: WorkspaceDiffStatus = http
        .get(format!("{laptop_url}/api/sessions/{}/diff", created.session_id))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert!(diff.is_git);
    assert_eq!(diff.branch.as_deref(), Some("wisp/feat-workbench"));
    assert!(diff.files.iter().any(|f| f.path == "app.txt" && f.status == "modified"));
    assert!(diff.files.iter().any(|f| f.path == "scratch.txt" && f.status == "untracked"));
    assert!(diff.diff.contains("line2_remote_edit"));

    // Pull remote uncommitted changes back into laptop_repo over Iroh /wisp/blob/1!
    let pulled: WorkspacePullResult = http
        .post(format!(
            "{laptop_url}/api/sessions/{}/pull-back",
            created.session_id
        ))
        .json(&json!({ "target_path": laptop_repo.display().to_string() }))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert!(pulled.files_changed >= 2);
    assert_eq!(
        std::fs::read_to_string(laptop_repo.join("app.txt"))?,
        "line1\nline2_remote_edit\n"
    );
    assert_eq!(
        std::fs::read_to_string(laptop_repo.join("scratch.txt"))?,
        "temp note\n"
    );

    // Revert scratch.txt remotely on server-1
    http.post(format!(
        "{laptop_url}/api/sessions/{}/revert",
        created.session_id
    ))
    .json(&json!({ "path": "scratch.txt" }))
    .send()
    .await?
    .error_for_status()?;
    assert!(!wt_path.join("scratch.txt").exists());

    // Commit remaining app.txt edit remotely on server-1
    let committed: WorkspaceCommitResult = http
        .post(format!(
            "{laptop_url}/api/sessions/{}/commit",
            created.session_id
        ))
        .json(&json!({ "message": "Apply remote workbench edit" }))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert!(!committed.commit_hash.is_empty());

    let diff_after: WorkspaceDiffStatus = http
        .get(format!("{laptop_url}/api/sessions/{}/diff", created.session_id))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert!(
        diff_after.files.is_empty(),
        "remote worktree should be clean after commit"
    );

    // ── PILLAR 3: Remote Interactive PTY over Iroh /wisp/pty/1 ──────────────
    let laptop_ws_base = laptop_url.replacen("http://", "ws://", 1);
    let term_url = format!(
        "{laptop_ws_base}/ws/terminal/{}?cols=90&rows=24",
        created.session_id
    );
    let (mut term_ws, _) = tokio_tungstenite::connect_async(&term_url).await?;
    term_ws
        .send(TungMsg::Text(
            json!({ "type": "input", "data": "echo WISP_REMOTE_PTY_OK && pwd\r" })
                .to_string()
                .into(),
        ))
        .await?;

    let mut term_output = String::new();
    let wt_dir_name = wt_path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("worktree")
        .to_string();
    let pty_deadline = tokio::time::Instant::now() + Duration::from_secs(6);
    while tokio::time::Instant::now() < pty_deadline {
        if let Ok(Some(Ok(TungMsg::Text(txt)))) =
            tokio::time::timeout(Duration::from_millis(500), term_ws.next()).await
        {
            if let Ok(val) = serde_json::from_str::<Value>(&txt) {
                if val.get("type").and_then(|v| v.as_str()) == Some("output") {
                    if let Some(chunk) = val.get("data").and_then(|v| v.as_str()) {
                        term_output.push_str(chunk);
                    }
                }
            }
            if term_output.contains("WISP_REMOTE_PTY_OK") && term_output.contains(&wt_dir_name) {
                break;
            }
        }
    }
    assert!(
        term_output.contains("WISP_REMOTE_PTY_OK"),
        "expected remote PTY output to contain marker, got: {term_output:?}"
    );
    assert!(
        term_output.contains(&wt_dir_name),
        "expected remote PTY cwd to be inside remote worktree '{wt_dir_name}', got: {term_output:?}"
    );
    let _ = term_ws.close(None).await;

    // ── PILLAR 4: Live WebSocket / HMR Proxy + Root-Absolute HTML Rewriting ─
    let dev_router = Router::new()
        .route(
            "/",
            get(|| async {
                Html(
                    r#"<!doctype html><html><head><link rel="stylesheet" href="/assets/app.css"></head><body><script src="/src/main.js"></script></body></html>"#,
                )
            }),
        )
        .route(
            "/hmr",
            get(|ws: WebSocketUpgrade| async move {
                ws.protocols(["vite-hmr"])
                    .on_upgrade(|mut sock| async move {
                        while let Some(Ok(AxumWsMsg::Text(t))) = sock.next().await {
                            let reply = format!("HMR_ACK:{t}");
                            if sock.send(AxumWsMsg::Text(reply.into())).await.is_err() {
                                break;
                            }
                        }
                    })
                    .into_response()
            }),
        );
    let dev_listener = TcpListener::bind("127.0.0.1:0").await?;
    let dev_port = dev_listener.local_addr()?.port();
    let dev_task = tokio::spawn(async move {
        let _ = axum::serve(dev_listener, dev_router).await;
    });

    // Verify HTML root-absolute rewriting + <base> + WS shim injection over /preview/server-1/{port}/
    let preview_html = http
        .get(format!("{laptop_url}/preview/server-1/{dev_port}/"))
        .send()
        .await?
        .error_for_status()?
        .text()
        .await?;
    assert!(
        preview_html.contains(&format!("href=\"/preview/{server_id}/{dev_port}/assets/app.css\"")),
        "expected rewritten CSS href in preview HTML: {preview_html}"
    );
    assert!(
        preview_html.contains(&format!("src=\"/preview/{server_id}/{dev_port}/src/main.js\"")),
        "expected rewritten JS src in preview HTML: {preview_html}"
    );
    assert!(
        preview_html.contains(&format!("<base href=\"/preview/{server_id}/{dev_port}/\">")),
        "expected <base href> tag in preview HTML"
    );

    // Verify bi-directional WebSocket/HMR proxying (with subprotocol forwarding) over /wisp/tunnel/1
    let mut hmr_req = format!("{laptop_ws_base}/preview/server-1/{dev_port}/hmr")
        .into_client_request()?;
    hmr_req.headers_mut().insert(
        "sec-websocket-protocol",
        "vite-hmr".parse()?,
    );
    let (mut hmr_ws, hmr_resp) = tokio_tungstenite::connect_async(hmr_req).await?;
    assert_eq!(
        hmr_resp
            .headers()
            .get("sec-websocket-protocol")
            .and_then(|v| v.to_str().ok()),
        Some("vite-hmr"),
        "expected WebSocket subprotocol negotiation over preview proxy"
    );
    hmr_ws
        .send(TungMsg::Text("module-update-42".into()))
        .await?;
    let reply = tokio::time::timeout(Duration::from_secs(4), hmr_ws.next())
        .await?
        .transpose()?;
    match reply {
        Some(TungMsg::Text(t)) => assert_eq!(t.as_str(), "HMR_ACK:module-update-42"),
        other => panic!("expected HMR_ACK text frame, got {other:?}"),
    }
    let _ = hmr_ws.close(None).await;
    dev_task.abort();

    // ── PILLAR 2: Remote Auth Enforcement, Signed Cookie & Single-Use QR ────
    let (gw_url, _gw) = spawn_node(
        "remote-gw",
        tmp.path(),
        Some("wisp_secret_test_token".into()),
        true,
    )
    .await?;

    // Unauthenticated status & protected endpoint rejection
    let status_before: RemoteAuthStatus = http
        .get(format!("{gw_url}/api/auth/status"))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert!(!status_before.authenticated);
    assert!(status_before.require_auth_always);

    let unauth_resp = http.get(format!("{gw_url}/api/info")).send().await?;
    assert_eq!(unauth_resp.status(), reqwest::StatusCode::UNAUTHORIZED);

    // Wrong token fails, valid token issues signed HttpOnly cookie
    let bad_login = http
        .post(format!("{gw_url}/api/auth/login"))
        .json(&json!({ "token": "wrong-token" }))
        .send()
        .await?;
    assert_eq!(bad_login.status(), reqwest::StatusCode::UNAUTHORIZED);

    let good_login = http
        .post(format!("{gw_url}/api/auth/login"))
        .json(&json!({ "token": "wisp_secret_test_token" }))
        .send()
        .await?;
    assert_eq!(good_login.status(), reqwest::StatusCode::OK);
    let cookie_hdr = good_login
        .headers()
        .get(reqwest::header::SET_COOKIE)
        .and_then(|v| v.to_str().ok())
        .expect("login must set wisp_session cookie")
        .to_string();
    let cookie_kv = cookie_hdr.split(';').next().unwrap().to_string();
    assert!(cookie_kv.starts_with("wisp_session="));

    // Cookie authorizes /api/info and mobile QR link minting
    let authed_info = http
        .get(format!("{gw_url}/api/info"))
        .header(reqwest::header::COOKIE, &cookie_kv)
        .send()
        .await?;
    assert_eq!(authed_info.status(), reqwest::StatusCode::OK);

    let pair_link: MobilePairLink = http
        .post(format!("{gw_url}/api/auth/mobile-link"))
        .header(reqwest::header::COOKIE, &cookie_kv)
        .json(&json!({}))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert!(pair_link.qr_svg.starts_with("<svg"));
    assert!(pair_link.pair_url.contains("/pair-client?code="));

    // First scan of single-use mobile QR URL succeeds (307 redirect + signed cookie)
    let first_scan = http.get(&pair_link.pair_url).send().await?;
    assert_eq!(first_scan.status(), reqwest::StatusCode::TEMPORARY_REDIRECT);
    let phone_cookie = first_scan
        .headers()
        .get(reqwest::header::SET_COOKIE)
        .and_then(|v| v.to_str().ok())
        .expect("mobile pairing redirect must set session cookie")
        .split(';')
        .next()
        .unwrap()
        .to_string();

    let phone_info = http
        .get(format!("{gw_url}/api/info"))
        .header(reqwest::header::COOKIE, &phone_cookie)
        .send()
        .await?;
    assert_eq!(phone_info.status(), reqwest::StatusCode::OK);

    // Second scan of the same single-use mobile QR URL is rejected (401)
    let replay_scan = http.get(&pair_link.pair_url).send().await?;
    assert_eq!(replay_scan.status(), reqwest::StatusCode::UNAUTHORIZED);

    Ok(())
}
