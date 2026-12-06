use anyhow::{Context, Result, anyhow};
use clap::{Parser, Subcommand};
use futures_util::{SinkExt, StreamExt};
use std::io::{IsTerminal, Write};
use std::net::SocketAddr;
use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use wisp_daemon::DaemonConfig;
use wisp_drivers::DriverRegistry;
use wisp_net::NetMode;
use wisp_proto::{
    ApprovalDecision, DrainReport, DriverHealth, EventKind, EventRecord, MigrationAck, NodeInfo,
    PeerInfo, PendingLanPairRequest, PortTunnelInfo, PromptMode, SessionSummary,
    WorkspaceCommitResult, WorkspaceDiffStatus, WorkspacePullResult, WsClientMessage,
    WsServerMessage,
};

#[derive(Parser)]
#[command(
    name = "wisp",
    version,
    about = "Run Claude Code, Codex, and Pi across your laptop, servers, and phone"
)]
struct Cli {
    /// Base URL of a running wisp daemon.
    #[arg(
        long,
        env = "WISP_DAEMON_URL",
        default_value = "http://127.0.0.1:7420",
        global = true
    )]
    daemon: String,

    #[command(subcommand)]
    command: Option<Commands>,
}

#[derive(Subcommand)]
enum ServiceAction {
    /// Install & start wisp as a background user service (macOS LaunchAgent / Linux systemd).
    Install {
        #[arg(long, default_value = "127.0.0.1:7420")]
        bind: SocketAddr,
        /// Bind 0.0.0.0 so phones/tablets on Wi-Fi or Tailscale can pair immediately.
        #[arg(long)]
        remote: bool,
        #[arg(long)]
        node_name: Option<String>,
        #[arg(long)]
        local_only: bool,
    },
    /// Stop and remove the background user service.
    Uninstall,
    /// Show whether the background user service and daemon are running.
    Status,
}

#[derive(Subcommand)]
enum Commands {
    /// Start (or attach to) wisp and open the web UI in your browser (default when running `wisp`).
    Up {
        #[arg(long, default_value = "127.0.0.1:7420")]
        bind: SocketAddr,
        /// Allow phones/tablets on Wi-Fi or Tailscale to connect immediately.
        #[arg(long)]
        remote: bool,
        /// Do not automatically open the web UI in your browser.
        #[arg(long)]
        no_open: bool,
        #[arg(long)]
        db: Option<PathBuf>,
        #[arg(long)]
        key: Option<PathBuf>,
        #[arg(long)]
        node_name: Option<String>,
        /// Local network only (disable relay/WAN lookup).
        #[arg(long)]
        local_only: bool,
        /// Optional static access token for remote/mobile clients.
        #[arg(long, env = "WISP_AUTH_TOKEN")]
        auth_token: Option<String>,
        /// Optional external HTTPS/Tailscale URL used in mobile QR links.
        #[arg(long, env = "WISP_PUBLIC_URL")]
        public_url: Option<String>,
        /// Require authentication even on localhost.
        #[arg(long)]
        require_auth: bool,
    },
    /// Check installed coding agents (Claude, Codex, Pi, ACP), sign-in state, and phone reachability.
    Doctor,
    /// Install, repair, or sign in to a coding agent (`claude`, `codex`, `pi`, `acp`).
    Setup {
        /// Agent name (`claude`, `codex`, `pi`, `acp`). Omit for interactive menu.
        driver: Option<String>,
        /// Explicit action (`install` or `login`). Auto-selected when omitted.
        #[arg(long)]
        action: Option<String>,
    },
    /// Connect a remote server over SSH (installs wisp if needed, starts it, and pairs).
    AddNode {
        /// SSH destination (e.g., `ubuntu@gpu-box` or `my-server`).
        target: String,
        /// Optional name for the remote machine.
        #[arg(long)]
        node_name: Option<String>,
        /// Local port to use for the remote wisp daemon.
        #[arg(long, default_value_t = 7420)]
        port: u16,
    },
    /// Run wisp as a background service (`install`, `uninstall`, `status`).
    Service {
        #[command(subcommand)]
        action: ServiceAction,
    },
    /// Run the wisp background daemon in the foreground.
    Daemon {
        #[arg(long, default_value = "127.0.0.1:7420")]
        bind: SocketAddr,
        #[arg(long)]
        db: Option<PathBuf>,
        #[arg(long)]
        key: Option<PathBuf>,
        #[arg(long)]
        node_name: Option<String>,
        /// Local network only (disable relay/WAN lookup).
        #[arg(long)]
        local_only: bool,
        /// Optional static access token for remote/mobile clients.
        #[arg(long, env = "WISP_AUTH_TOKEN")]
        auth_token: Option<String>,
        /// Optional external HTTPS/Tailscale URL used in mobile QR links.
        #[arg(long, env = "WISP_PUBLIC_URL")]
        public_url: Option<String>,
        /// Require authentication even on localhost.
        #[arg(long)]
        require_auth: bool,
    },
    /// Open the terminal UI.
    Tui,
    /// Start wisp and serve the web UI (alias for `daemon`).
    Ui {
        #[arg(long, default_value = "127.0.0.1:7420")]
        bind: SocketAddr,
        #[arg(long)]
        db: Option<PathBuf>,
        #[arg(long)]
        local_only: bool,
        #[arg(long, env = "WISP_AUTH_TOKEN")]
        auth_token: Option<String>,
        #[arg(long, env = "WISP_PUBLIC_URL")]
        public_url: Option<String>,
        #[arg(long)]
        require_auth: bool,
    },
    /// List this machine and all connected machines.
    Peers,
    /// Print a pairing invite or approve a pending LAN code (`--approve <code>`).
    Pair {
        #[arg(long, default_value_t = 300)]
        ttl: u64,
        /// Approve an incoming LAN pairing request by its 6-digit code.
        #[arg(long)]
        approve: Option<String>,
    },
    /// Pair with another machine using its invite code.
    Join { ticket: String },
    /// Start a new coding session on this machine or a connected server.
    Spawn {
        /// Target machine name (defaults to this machine).
        #[arg(long)]
        node: Option<String>,
        #[arg(long, default_value = "mock")]
        driver: String,
        #[arg(long, default_value = ".")]
        workspace: String,
        #[arg(long)]
        title: Option<String>,
        #[arg(long, short)]
        prompt: Option<String>,
        /// Run in its own fresh git worktree & branch.
        #[arg(long)]
        worktree: bool,
        /// Optional git branch name when `--worktree` is set.
        #[arg(long)]
        branch: Option<String>,
    },
    /// List sessions across all connected machines.
    Ls,
    /// Show uncommitted git changes for a session.
    Diff { session_id: String },
    /// Commit changes in a session's workspace.
    Commit {
        session_id: String,
        #[arg(long, short)]
        message: String,
    },
    /// Pull uncommitted changes from a remote or worktree session into a local repo.
    Pull {
        session_id: String,
        /// Local target git repository path (defaults to current working directory).
        #[arg(long)]
        to: Option<String>,
    },
    /// Send a prompt to a session.
    Send {
        session_id: String,
        prompt: String,
        #[arg(long)]
        steer: bool,
    },
    /// Send a message from one session to another.
    Msg {
        from_session: String,
        to_session: String,
        body: String,
        /// Include uncommitted git changes from the sender's workspace.
        #[arg(long)]
        attach_workspace: bool,
    },
    /// Share a file from a session's workspace.
    Share {
        session_id: String,
        path: String,
    },
    /// Internal stdio MCP bridge auto-invoked by agent CLIs.
    #[command(hide = true)]
    McpBridge {
        #[arg(long, env = "WISP_SESSION_ID")]
        session: String,
        #[arg(long, env = "WISP_MCP_TOKEN")]
        token: String,
    },
    /// Approve or deny a pending tool call.
    Approve {
        session_id: String,
        approval_id: String,
        #[arg(long)]
        session: bool,
        #[arg(long)]
        deny: bool,
        #[arg(long)]
        reason: Option<String>,
    },
    /// Fork a session into a new conversation (optionally switching agents).
    Fork {
        session_id: String,
        #[arg(long)]
        driver: Option<String>,
        #[arg(long)]
        title: Option<String>,
    },
    /// Move a session to another connected machine.
    Move {
        session_id: String,
        /// Destination machine name.
        #[arg(long)]
        to: String,
        /// Optional destination folder path.
        #[arg(long)]
        workspace: Option<String>,
    },
    /// Move all local sessions to a remote server (e.g., before closing your laptop).
    Drain {
        /// Destination server name.
        to: String,
        /// Optional destination folder hint.
        #[arg(long)]
        workspace: Option<String>,
    },
    /// Pause a running session (resumes automatically on the next prompt).
    Hibernate { session_id: String },
    /// Forward a web server port from a connected machine to localhost.
    Forward {
        /// Target machine name.
        node: String,
        /// Port listening on the target machine (e.g., 3000, 5173).
        remote_port: u16,
        /// Optional local port on this machine (auto-selected if omitted).
        #[arg(long)]
        local_port: Option<u16>,
        /// Optional label for the preview.
        #[arg(long)]
        label: Option<String>,
    },
    /// List active port forwards (or close one with `--close <id>`).
    Tunnels {
        /// Optional tunnel ID to close.
        #[arg(long)]
        close: Option<String>,
    },
    /// Print (or follow live) a session's event history.
    Logs {
        session_id: String,
        #[arg(long, default_value_t = 0)]
        after_seq: u64,
        #[arg(long, short)]
        follow: bool,
    },
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("wisp=info,warn")),
        )
        .with_writer(std::io::stderr)
        .init();

    let cli = Cli::parse();
    let base = cli.daemon.trim_end_matches('/').to_string();
    let http = reqwest::Client::new();

    let command = cli.command.unwrap_or_else(|| Commands::Up {
        bind: "127.0.0.1:7420".parse().expect("valid default bind"),
        remote: false,
        no_open: false,
        db: None,
        key: None,
        node_name: None,
        local_only: false,
        auth_token: std::env::var("WISP_AUTH_TOKEN").ok(),
        public_url: std::env::var("WISP_PUBLIC_URL").ok(),
        require_auth: false,
    });

    match command {
        Commands::Up {
            mut bind,
            remote,
            no_open,
            db,
            key,
            node_name,
            local_only,
            auth_token,
            public_url,
            require_auth,
        } => {
            if remote && bind.ip().is_loopback() {
                bind = SocketAddr::from(([0, 0, 0, 0], bind.port()));
            }
            let local_ui_url = format!("http://127.0.0.1:{}/", bind.port());
            let info_url = format!("http://127.0.0.1:{}/api/info", bind.port());

            if let Ok(resp) = http
                .get(&info_url)
                .timeout(Duration::from_millis(800))
                .send()
                .await
            {
                if resp.status().is_success() {
                    if let Ok(info) = resp.json::<NodeInfo>().await {
                        println!(
                            "wisp is already running as @{} ({})",
                            info.node_name,
                            &info.node_id[..info.node_id.len().min(12)]
                        );
                    }
                    println!("Web UI: {local_ui_url}");
                    if !no_open {
                        open_in_browser(&local_ui_url);
                    }
                    return Ok(());
                }
            }

            let mut cfg = DaemonConfig::default_with_bind(bind);
            if let Some(p) = db {
                cfg.key_path = DaemonConfig::derive_key_path_from_db(&p);
                cfg.data_dir = DaemonConfig::derive_data_dir_from_db(&p);
                cfg.db_path = p;
            }
            if let Some(k) = key {
                cfg.key_path = k;
            }
            if let Some(n) = node_name {
                cfg.node_name = n;
            }
            if local_only {
                cfg.net_mode = NetMode::LocalOnly;
            }
            cfg.auth_token = auth_token;
            cfg.public_url = public_url;
            cfg.require_auth_always = require_auth;

            if !no_open {
                let wait_url = info_url.clone();
                let open_url = local_ui_url.clone();
                tokio::spawn(async move {
                    let probe = reqwest::Client::new();
                    for _ in 0..40 {
                        tokio::time::sleep(Duration::from_millis(200)).await;
                        if let Ok(r) = probe
                            .get(&wait_url)
                            .timeout(Duration::from_millis(400))
                            .send()
                            .await
                        {
                            if r.status().is_success() {
                                open_in_browser(&open_url);
                                break;
                            }
                        }
                    }
                });
            }

            eprintln!("Starting wisp · Web UI at {local_ui_url}");
            wisp_daemon::run_daemon_blocking(cfg).await?;
        }
        Commands::Doctor => {
            run_doctor(&http, &base).await?;
        }
        Commands::Setup { driver, action } => {
            run_setup(driver, action).await?;
        }
        Commands::AddNode {
            target,
            node_name,
            port,
        } => {
            run_add_node(&http, &base, &target, node_name.as_deref(), port).await?;
        }
        Commands::Service { action } => {
            run_service_cmd(&http, &base, action).await?;
        }
        Commands::Daemon {
            bind,
            db,
            key,
            node_name,
            local_only,
            auth_token,
            public_url,
            require_auth,
        } => {
            let mut cfg = DaemonConfig::default_with_bind(bind);
            if let Some(p) = db {
                cfg.key_path = DaemonConfig::derive_key_path_from_db(&p);
                cfg.data_dir = DaemonConfig::derive_data_dir_from_db(&p);
                cfg.db_path = p;
            }
            if let Some(k) = key {
                cfg.key_path = k;
            }
            if let Some(n) = node_name {
                cfg.node_name = n;
            }
            if local_only {
                cfg.net_mode = NetMode::LocalOnly;
            }
            cfg.auth_token = auth_token;
            cfg.public_url = public_url;
            cfg.require_auth_always = require_auth;
            wisp_daemon::run_daemon_blocking(cfg).await?;
        }
        Commands::Ui {
            bind,
            db,
            local_only,
            auth_token,
            public_url,
            require_auth,
        } => {
            let mut cfg = DaemonConfig::default_with_bind(bind);
            if let Some(p) = db {
                cfg.key_path = DaemonConfig::derive_key_path_from_db(&p);
                cfg.data_dir = DaemonConfig::derive_data_dir_from_db(&p);
                cfg.db_path = p;
            }
            if local_only {
                cfg.net_mode = NetMode::LocalOnly;
            }
            cfg.auth_token = auth_token;
            cfg.public_url = public_url;
            cfg.require_auth_always = require_auth;
            wisp_daemon::run_daemon_blocking(cfg).await?;
        }
        Commands::Tui => {
            wisp_tui::run_tui(base).await?;
        }
        Commands::Peers => {
            let peers: Vec<PeerInfo> = http
                .get(format!("{base}/api/peers"))
                .send()
                .await
                .context("failed to reach wisp daemon")?
                .error_for_status()?
                .json()
                .await?;
            println!(
                "{:<16} {:<8} {:<8} {:<16} {}",
                "NODE", "STATUS", "ROLE", "ENDPOINT ID", "DRIVERS"
            );
            for p in peers {
                let status = if p.is_local {
                    "local"
                } else if p.online {
                    "online"
                } else {
                    "offline"
                };
                let short_id = &p.endpoint_id[..p.endpoint_id.len().min(14)];
                let drv: Vec<&str> = p
                    .drivers
                    .iter()
                    .filter(|d| d.available)
                    .map(|d| d.name.as_str())
                    .collect();
                println!(
                    "{:<16} {:<8} {:<8} {:<16} {}",
                    p.label,
                    status,
                    p.role.as_str(),
                    short_id,
                    drv.join(", ")
                );
            }
        }
        Commands::Pair { ttl, approve } => {
            if let Some(code_or_id) = approve {
                let lan: serde_json::Value = http
                    .get(format!("{base}/api/lan/peers"))
                    .send()
                    .await
                    .context("failed to reach wisp daemon")?
                    .error_for_status()?
                    .json()
                    .await?;
                let pending: Vec<PendingLanPairRequest> = serde_json::from_value(
                    lan.get("pending_requests")
                        .cloned()
                        .unwrap_or_else(|| serde_json::json!([])),
                )
                .unwrap_or_default();
                let needle = code_or_id.replace([' ', '-'], "");
                let hit = pending
                    .iter()
                    .find(|r| {
                        r.direction == "incoming"
                            && (r.request_id == code_or_id
                                || r.sas_code.replace([' ', '-'], "") == needle)
                    })
                    .ok_or_else(|| {
                        anyhow!(
                            "no pending incoming LAN pairing request matching '{code_or_id}'"
                        )
                    })?;
                let peer: PeerInfo = http
                    .post(format!("{base}/api/lan/pair/{}/approve", hit.request_id))
                    .send()
                    .await
                    .context("failed approving LAN pair request")?
                    .error_for_status()?
                    .json()
                    .await?;
                println!("Paired with @{}!", peer.label);
                return Ok(());
            }

            let resp: serde_json::Value = http
                .post(format!("{base}/api/pair"))
                .json(&serde_json::json!({ "ttl_secs": ttl }))
                .send()
                .await
                .context("failed to reach wisp daemon")?
                .error_for_status()?
                .json()
                .await?;
            let join_cmd = resp["join_command"]
                .as_str()
                .map(String::from)
                .unwrap_or_else(|| format!("wisp join {}", resp["ticket"].as_str().unwrap_or("")));
            let boot_cmd = resp["bootstrap_command"].as_str().unwrap_or("");
            println!("On a machine that already has wisp (valid {ttl}s):\n");
            println!("  {join_cmd}\n");
            if !boot_cmd.is_empty() {
                println!("On a fresh Linux/macOS server (installs + starts + joins in one shot):\n");
                println!("  {boot_cmd}\n");
            }
            println!("Tip: If you have SSH access, run `wisp add-node user@server` from here instead.");
        }
        Commands::Join { ticket } => {
            let peer: PeerInfo = http
                .post(format!("{base}/api/join"))
                .json(&serde_json::json!({ "ticket": ticket }))
                .send()
                .await
                .context("failed to reach wisp daemon")?
                .error_for_status()?
                .json()
                .await?;
            println!("Paired with @{}!", peer.label);
        }
        Commands::Spawn {
            node,
            driver,
            workspace,
            title,
            prompt,
            worktree,
            branch,
        } => {
            let body = serde_json::json!({
                "node_id": node,
                "title": title,
                "driver": driver,
                "workspace": { "path": workspace },
                "initial_prompt": prompt,
                "isolate_worktree": worktree,
                "branch": branch,
            });
            let resp: SessionSummary = http
                .post(format!("{base}/api/sessions"))
                .json(&body)
                .send()
                .await
                .context("failed to reach wisp daemon")?
                .error_for_status()?
                .json()
                .await?;
            println!(
                "Spawned {} on '{}' ({}) · state={} · workspace={}",
                resp.session_id,
                resp.owner_name,
                resp.driver,
                resp.state.as_str(),
                resp.workspace_path
            );
        }
        Commands::Diff { session_id } => {
            let status: WorkspaceDiffStatus = http
                .get(format!("{base}/api/sessions/{session_id}/diff"))
                .send()
                .await
                .context("failed to reach wisp daemon")?
                .error_for_status()?
                .json()
                .await?;
            if !status.is_git {
                println!("Workspace {} is not a git repository.", status.workspace_path);
            } else {
                println!(
                    "Workspace: {} (branch: {}, HEAD: {})",
                    status.workspace_path,
                    status.branch.as_deref().unwrap_or("detached"),
                    status.head_commit.as_deref().unwrap_or("?")
                );
                if status.files.is_empty() {
                    println!("Clean working tree.");
                } else {
                    for f in &status.files {
                        println!(
                            "  {:>9}  +{} -{}  {}",
                            f.status, f.insertions, f.deletions, f.path
                        );
                    }
                    if !status.diff.is_empty() {
                        println!("\n{}", status.diff);
                    }
                }
            }
        }
        Commands::Commit {
            session_id,
            message,
        } => {
            let res: WorkspaceCommitResult = http
                .post(format!("{base}/api/sessions/{session_id}/commit"))
                .json(&serde_json::json!({ "message": message }))
                .send()
                .await
                .context("failed to reach wisp daemon")?
                .error_for_status()?
                .json()
                .await?;
            println!(
                "Committed {} on {} — {}",
                res.commit_hash,
                res.branch.as_deref().unwrap_or("HEAD"),
                res.summary
            );
        }
        Commands::Pull { session_id, to } => {
            let res: WorkspacePullResult = http
                .post(format!("{base}/api/sessions/{session_id}/pull-back"))
                .json(&serde_json::json!({ "target_path": to }))
                .send()
                .await
                .context("failed to reach wisp daemon")?
                .error_for_status()?
                .json()
                .await?;
            println!(
                "Pulled {} file change(s) ({} B patch) into {} ({})",
                res.files_changed,
                res.patch_bytes,
                res.applied_to,
                res.branch.as_deref().unwrap_or("HEAD")
            );
        }
        Commands::Ls => {
            let sessions: Vec<SessionSummary> = http
                .get(format!("{base}/api/sessions"))
                .send()
                .await
                .context("failed to reach wisp daemon")?
                .error_for_status()?
                .json()
                .await?;
            if sessions.is_empty() {
                println!("No sessions yet. Run `wisp spawn --driver mock`.");
            } else {
                println!(
                    "{:<32} {:<14} {:<8} {:<16} {:<4} {:<5} {:<4} {}",
                    "SESSION ID", "NODE", "DRIVER", "STATE", "GEN", "SEQ", "APR", "TITLE"
                );
                for s in sessions {
                    println!(
                        "{:<32} {:<14} {:<8} {:<16} {:<4} {:<5} {:<4} {}",
                        s.session_id,
                        if s.owner_name.is_empty() {
                            "local"
                        } else {
                            &s.owner_name
                        },
                        s.driver,
                        s.state.as_str(),
                        s.generation,
                        s.last_seq,
                        s.pending_approvals,
                        s.title
                    );
                }
            }
        }
        Commands::Send {
            session_id,
            prompt,
            steer,
        } => {
            let mode = if steer {
                PromptMode::Steer
            } else {
                PromptMode::FollowUp
            };
            let ev: EventRecord = http
                .post(format!("{base}/api/sessions/{session_id}/prompt"))
                .json(&serde_json::json!({
                    "text": prompt,
                    "mode": mode,
                    "source": "cli",
                }))
                .send()
                .await?
                .error_for_status()?
                .json()
                .await?;
            println!("Accepted prompt at seq #{}", ev.seq);
        }
        Commands::Msg {
            from_session,
            to_session,
            body,
            attach_workspace,
        } => {
            let resp = http
                .post(format!("{base}/api/envelopes"))
                .json(&serde_json::json!({
                    "from_session_id": from_session,
                    "to_session_id": to_session,
                    "body": body,
                    "attach_workspace": attach_workspace,
                }))
                .send()
                .await?
                .error_for_status()?
                .json::<serde_json::Value>()
                .await?;
            let msg_id = resp.get("msg_id").and_then(|v| v.as_str()).unwrap_or("?");
            if let Some(delta) = resp.get("workspace_ref").filter(|v| !v.is_null()) {
                let blob = delta
                    .get("blob_hash")
                    .and_then(|v| v.as_str())
                    .unwrap_or("?");
                let bytes = delta.get("bytes").and_then(|v| v.as_u64()).unwrap_or(0);
                println!(
                    "Dispatched envelope {} -> {} (workspace delta blake3:{} · {} bytes)",
                    msg_id,
                    to_session,
                    &blob[..blob.len().min(12)],
                    bytes
                );
            } else {
                println!("Dispatched envelope {} -> {}", msg_id, to_session);
            }
        }
        Commands::Share { session_id, path } => {
            let att: serde_json::Value = http
                .post(format!("{base}/api/sessions/{session_id}/artifacts"))
                .json(&serde_json::json!({ "path": path }))
                .send()
                .await?
                .error_for_status()?
                .json()
                .await?;
            println!(
                "Published artifact '{}' ({} bytes) · blake3:{}",
                att.get("name").and_then(|v| v.as_str()).unwrap_or("?"),
                att.get("bytes").and_then(|v| v.as_u64()).unwrap_or(0),
                att.get("blob_hash").and_then(|v| v.as_str()).unwrap_or("?")
            );
        }
        Commands::McpBridge { session, token } => {
            wisp_mcp::run_stdio_bridge(wisp_mcp::McpBridgeConfig {
                daemon_url: base,
                session_id: session,
                token,
            })
            .await?;
        }
        Commands::Approve {
            session_id,
            approval_id,
            session,
            deny,
            reason,
        } => {
            let decision = if deny {
                ApprovalDecision::Deny { reason }
            } else if session {
                ApprovalDecision::AllowSession
            } else {
                ApprovalDecision::AllowOnce
            };
            let ev: EventRecord = http
                .post(format!(
                    "{base}/api/sessions/{session_id}/approvals/{approval_id}"
                ))
                .json(&serde_json::json!({
                    "decision": decision,
                    "resolved_by": "cli",
                }))
                .send()
                .await?
                .error_for_status()?
                .json()
                .await?;
            println!("Resolved approval at seq #{}", ev.seq);
        }
        Commands::Fork {
            session_id,
            driver,
            title,
        } => {
            let forked: SessionSummary = http
                .post(format!("{base}/api/sessions/{session_id}/fork"))
                .json(&serde_json::json!({
                    "override_driver": driver,
                    "title": title,
                }))
                .send()
                .await?
                .error_for_status()?
                .json()
                .await?;
            println!(
                "Forked {} -> {} (node={}, driver={}, seq={})",
                session_id, forked.session_id, forked.owner_name, forked.driver, forked.last_seq
            );
        }
        Commands::Move {
            session_id,
            to,
            workspace,
        } => {
            let ack: MigrationAck = http
                .post(format!("{base}/api/sessions/{session_id}/move"))
                .json(&serde_json::json!({
                    "target_node": to,
                    "workspace_hint": workspace,
                }))
                .send()
                .await?
                .error_for_status()?
                .json()
                .await?;
            let mode = if ack.tier1_teleported {
                "full context"
            } else {
                "transcript"
            };
            println!(
                "Moved {} -> @{} ({mode})",
                ack.session_id, ack.target_node_name
            );
        }
        Commands::Drain { to, workspace } => {
            let report: DrainReport = http
                .post(format!("{base}/api/drain"))
                .json(&serde_json::json!({
                    "target_node": to,
                    "workspace_hint": workspace,
                }))
                .send()
                .await?
                .error_for_status()?
                .json()
                .await?;
            if report.moved.is_empty() && report.failed.is_empty() {
                println!(
                    "No local sessions on @{} to move.",
                    report.from_node_name
                );
            } else {
                for ack in &report.moved {
                    let mode = if ack.tier1_teleported {
                        "full context"
                    } else {
                        "transcript"
                    };
                    println!("  ✓ {} -> @{} ({mode})", ack.session_id, ack.target_node_name);
                }
                for f in &report.failed {
                    eprintln!("  ✗ {} ({}): {}", f.session_id, f.title, f.error);
                }
                if report.failed.is_empty() {
                    println!(
                        "Moved {} session(s) from @{} -> @{}. Safe to close your laptop.",
                        report.moved.len(),
                        report.from_node_name,
                        report.target_node_name
                    );
                } else {
                    println!(
                        "Moved {} session(s), {} failed.",
                        report.moved.len(),
                        report.failed.len()
                    );
                }
            }
        }
        Commands::Hibernate { session_id } => {
            let sum: SessionSummary = http
                .post(format!("{base}/api/sessions/{session_id}/hibernate"))
                .send()
                .await?
                .error_for_status()?
                .json()
                .await?;
            println!("Session {} is now {}", sum.session_id, sum.state.as_str());
        }
        Commands::Forward {
            node,
            remote_port,
            local_port,
            label,
        } => {
            let info: PortTunnelInfo = http
                .post(format!("{base}/api/tunnels"))
                .json(&serde_json::json!({
                    "node": node,
                    "remote_port": remote_port,
                    "local_port": local_port,
                    "label": label,
                }))
                .send()
                .await?
                .error_for_status()?
                .json()
                .await?;
            println!(
                "Tunnel {} active: {} -> @{}:{} (Web preview: {}{})",
                info.tunnel_id,
                info.local_url,
                info.node_name,
                info.remote_port,
                base,
                info.preview_path
            );
        }
        Commands::Tunnels { close } => {
            if let Some(id) = close {
                http.delete(format!("{base}/api/tunnels/{id}"))
                    .send()
                    .await?
                    .error_for_status()?;
                println!("Closed tunnel {id}");
            } else {
                let list: Vec<PortTunnelInfo> = http
                    .get(format!("{base}/api/tunnels"))
                    .send()
                    .await?
                    .error_for_status()?
                    .json()
                    .await?;
                if list.is_empty() {
                    println!("No active port tunnels. Run `wisp forward <node> <port>`.");
                } else {
                    println!(
                        "{:<32} {:<14} {:<10} {:<26} {}",
                        "TUNNEL ID", "NODE", "REMOTE", "LOCAL URL", "WEB PREVIEW"
                    );
                    for t in list {
                        println!(
                            "{:<32} {:<14} {:<10} {:<26} {}{}",
                            t.tunnel_id,
                            t.node_name,
                            t.remote_port,
                            t.local_url,
                            base,
                            t.preview_path
                        );
                    }
                }
            }
        }
        Commands::Logs {
            session_id,
            after_seq,
            follow,
        } => {
            if !follow {
                let events: Vec<EventRecord> = http
                    .get(format!(
                        "{base}/api/sessions/{session_id}/events?after_seq={after_seq}"
                    ))
                    .send()
                    .await?
                    .error_for_status()?
                    .json()
                    .await?;
                for ev in events {
                    print_event(&ev);
                }
            } else {
                let ws_url = base
                    .replacen("http://", "ws://", 1)
                    .replacen("https://", "wss://", 1)
                    + "/ws";
                let (stream, _) = tokio_tungstenite::connect_async(&ws_url).await?;
                let (mut write, mut read) = stream.split();
                let sub = serde_json::to_string(&WsClientMessage::SubscribeSession {
                    session_id,
                    after_seq,
                })?;
                write.send(WsMessage::Text(sub.into())).await?;
                while let Some(Ok(WsMessage::Text(txt))) = read.next().await {
                    if let Ok(WsServerMessage::Event { event }) = serde_json::from_str(&txt) {
                        print_event(&event);
                    }
                }
            }
        }
    }

    Ok(())
}

fn print_event(ev: &EventRecord) {
    match &ev.kind {
        EventKind::MessageDelta { text, .. } => {
            print!("{text}");
            let _ = std::io::stdout().flush();
        }
        EventKind::TurnCompleted { stop_reason, .. } => {
            println!("\n[#{} turn_completed: {stop_reason}]", ev.seq);
        }
        other => {
            println!(
                "[#{} {}] {}",
                ev.seq,
                other.event_type(),
                serde_json::to_string(other).unwrap_or_default()
            );
        }
    }
}

fn open_in_browser(url: &str) {
    #[cfg(target_os = "macos")]
    let _ = std::process::Command::new("open")
        .arg(url)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn();
    #[cfg(target_os = "linux")]
    let _ = std::process::Command::new("xdg-open")
        .arg(url)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn();
    #[cfg(target_os = "windows")]
    let _ = std::process::Command::new("cmd")
        .args(["/C", "start", "", url])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn();
}

async fn run_doctor(http: &reqwest::Client, base: &str) -> Result<()> {
    println!("wisp doctor\n");

    // 1. Daemon reachability
    match http
        .get(format!("{base}/api/info"))
        .timeout(Duration::from_millis(800))
        .send()
        .await
    {
        Ok(r) if r.status().is_success() => {
            if let Ok(info) = r.json::<NodeInfo>().await {
                println!(
                    "  ✓ daemon   running as @{} ({}) at {base}",
                    info.node_name,
                    &info.node_id[..info.node_id.len().min(12)]
                );
            } else {
                println!("  ✓ daemon   running at {base}");
            }
        }
        _ => {
            println!("  – daemon   not running at {base}  (run `wisp` to start)");
        }
    }

    // 2. Local coding agents
    println!("\nCoding Agents:");
    let drivers = tokio::task::spawn_blocking(|| DriverRegistry::default().refresh_diagnostics())
        .await
        .context("driver diagnostics failed")?;

    let mut action_hints: Vec<String> = Vec::new();
    for d in &drivers {
        if d.name == "mock" {
            continue;
        }
        let (icon, label) = match d.health {
            DriverHealth::Ready => ("✓", "ready"),
            DriverHealth::NeedsAuth => ("!", "sign in needed"),
            DriverHealth::Broken => ("✗", "broken"),
            DriverHealth::NotInstalled => ("–", "not installed"),
        };
        let ver = d.version.as_deref().unwrap_or("-");
        println!("  {icon} {:<8} {:<15} {:<16}", d.name, label, ver);
        if let Some(detail) = &d.status_detail {
            println!("             {detail}");
        }
        if let Some(path) = &d.binary_path {
            println!("             bin: {path}");
        }
        match d.health {
            DriverHealth::NotInstalled | DriverHealth::Broken => {
                if d.install_command.is_some() {
                    action_hints.push(format!("wisp setup {}", d.name));
                }
            }
            DriverHealth::NeedsAuth => {
                if d.login_command.is_some() {
                    action_hints.push(format!("wisp setup {}", d.name));
                }
            }
            DriverHealth::Ready => {}
        }
    }

    // 3. Detected LAN / Tailscale URLs for Phone QR pairing
    let port = base
        .rsplit(':')
        .next()
        .and_then(|p| p.split('/').next())
        .and_then(|p| p.parse::<u16>().ok())
        .unwrap_or(7420);
    let origins =
        tokio::task::spawn_blocking(move || wisp_daemon::network::detect_reachable_origins(port, None))
            .await
            .unwrap_or_default();
    println!("\nPhone / LAN Reachability:");
    let non_loopback: Vec<_> = origins.iter().filter(|o| o.kind != "loopback").collect();
    if non_loopback.is_empty() {
        println!("  – No LAN or Tailscale IPv4 address detected.");
    } else {
        for o in non_loopback {
            let star = if o.recommended { " (recommended)" } else { "" };
            println!("  ✓ {:<18} {}{}", o.label, o.url, star);
        }
    }

    if !action_hints.is_empty() {
        println!("\nQuick fixes:");
        for h in action_hints {
            println!("  {h}");
        }
    }
    Ok(())
}

fn run_shell_interactive(label: &str, shell_cmd: &str) -> Result<bool> {
    println!("\n==> {label}");
    println!("    $ {shell_cmd}\n");
    let status = std::process::Command::new("sh")
        .args(["-c", shell_cmd])
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .status()
        .with_context(|| format!("failed launching `{shell_cmd}`"))?;
    Ok(status.success())
}

async fn run_setup(driver: Option<String>, action: Option<String>) -> Result<()> {
    let drivers = tokio::task::spawn_blocking(|| DriverRegistry::default().refresh_diagnostics())
        .await
        .context("driver diagnostics failed")?;

    let target_driver = match driver {
        Some(d) => d.trim().to_lowercase(),
        None => {
            println!("Select a coding agent to install, repair, or sign in to:\n");
            let choices: Vec<_> = drivers.iter().filter(|d| d.name != "mock").collect();
            for (idx, d) in choices.iter().enumerate() {
                let status = match d.health {
                    DriverHealth::Ready => "ready",
                    DriverHealth::NeedsAuth => "sign in needed",
                    DriverHealth::Broken => "broken",
                    DriverHealth::NotInstalled => "not installed",
                };
                println!(
                    "  [{}] {:<8} ({}) — {}",
                    idx + 1,
                    d.name,
                    status,
                    d.status_detail.as_deref().unwrap_or(&d.description)
                );
            }
            if !std::io::stdin().is_terminal() {
                println!("\nPass an agent name directly, e.g.: `wisp setup claude` or `wisp setup codex`");
                return Ok(());
            }
            print!("\nEnter number or name (q to cancel): ");
            let _ = std::io::stdout().flush();
            let mut line = String::new();
            std::io::stdin().read_line(&mut line)?;
            let trimmed = line.trim().to_lowercase();
            if trimmed.is_empty() || trimmed == "q" || trimmed == "quit" {
                return Ok(());
            }
            if let Ok(n) = trimmed.parse::<usize>() {
                if n >= 1 && n <= choices.len() {
                    choices[n - 1].name.clone()
                } else {
                    return Err(anyhow!("invalid choice '{trimmed}'"));
                }
            } else {
                trimmed
            }
        }
    };

    if let Some(explicit_action) = action {
        let (label, cmd) = wisp_drivers::setup_command_for(&target_driver, &explicit_action)
            .ok_or_else(|| {
                anyhow!("unsupported setup action '{target_driver}/{explicit_action}' (use --action install or --action login)")
            })?;
        let ok = run_shell_interactive(label, cmd)?;
        if !ok {
            return Err(anyhow!("{label} exited with a non-zero status"));
        }
    } else {
        let diag = drivers
            .iter()
            .find(|d| d.name == target_driver)
            .ok_or_else(|| anyhow!("unknown agent '{target_driver}' (try: claude, codex, pi, acp)"))?;

        match diag.health {
            DriverHealth::Ready => {
                println!(
                    "✓ {} is already installed and ready ({}).",
                    diag.name,
                    diag.version.as_deref().unwrap_or("ok")
                );
                println!(
                    "  Pass `--action install` to reinstall or `--action login` to re-authenticate."
                );
                return Ok(());
            }
            DriverHealth::NotInstalled | DriverHealth::Broken => {
                let (label, cmd) = wisp_drivers::setup_command_for(&target_driver, "install")
                    .ok_or_else(|| anyhow!("no automatic installer registered for '{target_driver}'"))?;
                let ok = run_shell_interactive(label, cmd)?;
                if !ok {
                    return Err(anyhow!("{label} failed"));
                }
                // Re-probe and run login if still needed
                let fresh = tokio::task::spawn_blocking(|| {
                    DriverRegistry::default().refresh_diagnostics()
                })
                .await?;
                if let Some(updated) = fresh.iter().find(|d| d.name == target_driver) {
                    if updated.health == DriverHealth::NeedsAuth {
                        if let Some((login_label, login_cmd)) =
                            wisp_drivers::setup_command_for(&target_driver, "login")
                        {
                            let _ = run_shell_interactive(login_label, login_cmd)?;
                        }
                    }
                }
            }
            DriverHealth::NeedsAuth => {
                let (label, cmd) = wisp_drivers::setup_command_for(&target_driver, "login")
                    .ok_or_else(|| anyhow!("no login command registered for '{target_driver}'"))?;
                let ok = run_shell_interactive(label, cmd)?;
                if !ok {
                    return Err(anyhow!("{label} failed"));
                }
            }
        }
    }

    // Final verification probe
    let verified =
        tokio::task::spawn_blocking(|| DriverRegistry::default().refresh_diagnostics()).await?;
    if let Some(d) = verified.iter().find(|d| d.name == target_driver) {
        let status = match d.health {
            DriverHealth::Ready => "✓ ready",
            DriverHealth::NeedsAuth => "! sign in still needed",
            DriverHealth::Broken => "✗ still broken",
            DriverHealth::NotInstalled => "– not found on PATH yet (open a new shell or update PATH)",
        };
        println!("\nStatus for {}: {status}", d.name);
        if let Some(detail) = &d.status_detail {
            println!("  {detail}");
        }
    }
    Ok(())
}

fn shell_single_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\"'\"'"))
}

async fn run_add_node(
    http: &reqwest::Client,
    base: &str,
    target: &str,
    node_name: Option<&str>,
    port: u16,
) -> Result<()> {
    println!("Creating pairing invite from local daemon ({base})…");
    let resp: serde_json::Value = http
        .post(format!("{base}/api/pair"))
        .json(&serde_json::json!({ "ttl_secs": 300 }))
        .send()
        .await
        .context("failed to reach local wisp daemon — start it with `wisp` first")?
        .error_for_status()?
        .json()
        .await?;
    let ticket = resp["ticket"]
        .as_str()
        .ok_or_else(|| anyhow!("daemon did not return a pairing ticket"))?;

    let before_peers: Vec<PeerInfo> = match http.get(format!("{base}/api/peers")).send().await {
        Ok(r) if r.status().is_success() => r.json().await.unwrap_or_default(),
        _ => Vec::new(),
    };
    let before_ids: std::collections::HashSet<String> =
        before_peers.into_iter().map(|p| p.endpoint_id).collect();

    let node_flag = node_name
        .map(|n| format!(" --node-name {}", shell_single_quote(n)))
        .unwrap_or_default();
    let quoted_ticket = shell_single_quote(ticket);

    let remote_script = format!(
        r#"set -eu
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:/usr/local/bin:/opt/homebrew/bin:$PATH"
if ! command -v wisp >/dev/null 2>&1; then
  echo "[remote] Installing wisp..."
  curl -fsSL https://raw.githubusercontent.com/caesarnine/wisp/main/install.sh | sh
fi
WISP_BIN="$(command -v wisp)"
mkdir -p "$HOME/.wisp"
if ! curl -fsS "http://127.0.0.1:{port}/api/info" >/dev/null 2>&1; then
  echo "[remote] Starting wisp daemon on 127.0.0.1:{port}..."
  nohup "$WISP_BIN" daemon --bind "127.0.0.1:{port}"{node_flag} >"$HOME/.wisp/daemon.log" 2>&1 </dev/null &
  i=0
  while [ "$i" -lt 30 ]; do
    if curl -fsS "http://127.0.0.1:{port}/api/info" >/dev/null 2>&1; then
      break
    fi
    i=$((i + 1))
    sleep 0.5
  done
fi
echo "[remote] Pairing with local machine..."
"$WISP_BIN" --daemon "http://127.0.0.1:{port}" join {quoted_ticket}
"#
    );

    println!("Connecting to {target} over SSH…");
    let mut child = std::process::Command::new("ssh")
        .args([target, "sh", "-s"])
        .stdin(Stdio::piped())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .spawn()
        .with_context(|| format!("failed to launch `ssh {target}`"))?;

    if let Some(mut stdin) = child.stdin.take() {
        stdin.write_all(remote_script.as_bytes())?;
    }
    let status = child.wait()?;
    if !status.success() {
        return Err(anyhow!(
            "SSH onboarding failed on {target} (exit code {:?})",
            status.code()
        ));
    }

    // Confirm peer appears on local daemon
    for _ in 0..10 {
        if let Ok(r) = http.get(format!("{base}/api/peers")).send().await {
            if let Ok(peers) = r.json::<Vec<PeerInfo>>().await {
                if let Some(added) = peers
                    .iter()
                    .find(|p| !p.is_local && !before_ids.contains(&p.endpoint_id))
                {
                    println!(
                        "\n✓ Onboarded @{} ({}) — ready to spawn and hand off agents!",
                        added.label,
                        &added.endpoint_id[..added.endpoint_id.len().min(12)]
                    );
                    return Ok(());
                }
            }
        }
        tokio::time::sleep(Duration::from_millis(300)).await;
    }

    println!("\n✓ Remote node paired! Run `wisp peers` to verify.");
    Ok(())
}

async fn run_service_cmd(
    http: &reqwest::Client,
    base: &str,
    action: ServiceAction,
) -> Result<()> {
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .ok_or_else(|| anyhow!("HOME environment variable is not set"))?;

    #[cfg(target_os = "macos")]
    {
        let plist_dir = home.join("Library/LaunchAgents");
        let plist_path = plist_dir.join("dev.wisp.daemon.plist");
        let log_dir = home.join(".wisp");
        let log_path = log_dir.join("daemon.log");

        match action {
            ServiceAction::Install {
                mut bind,
                remote,
                node_name,
                local_only,
            } => {
                if remote && bind.ip().is_loopback() {
                    bind = SocketAddr::from(([0, 0, 0, 0], bind.port()));
                }
                let exe = std::env::current_exe().context("failed resolving wisp binary path")?;
                std::fs::create_dir_all(&plist_dir)?;
                std::fs::create_dir_all(&log_dir)?;

                let mut args = vec![
                    exe.display().to_string(),
                    "daemon".to_string(),
                    "--bind".to_string(),
                    bind.to_string(),
                ];
                if let Some(name) = node_name {
                    args.push("--node-name".to_string());
                    args.push(name);
                }
                if local_only {
                    args.push("--local-only".to_string());
                }
                let args_xml: String = args
                    .iter()
                    .map(|a| format!("    <string>{}</string>\n", xml_escape(a)))
                    .collect();
                let env_path = format!(
                    "{}/.local/bin:{}/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
                    home.display(),
                    home.display()
                );

                let plist = format!(
                    r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>dev.wisp.daemon</string>
  <key>ProgramArguments</key>
  <array>
{args_xml}  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>{}</string>
  </dict>
  <key>StandardOutPath</key>
  <string>{}</string>
  <key>StandardErrorPath</key>
  <string>{}</string>
</dict>
</plist>
"#,
                    xml_escape(&env_path),
                    xml_escape(&log_path.display().to_string()),
                    xml_escape(&log_path.display().to_string()),
                );
                std::fs::write(&plist_path, plist)?;
                let _ = std::process::Command::new("launchctl")
                    .args(["unload", "-w", &plist_path.display().to_string()])
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status();
                let st = std::process::Command::new("launchctl")
                    .args(["load", "-w", &plist_path.display().to_string()])
                    .status()
                    .context("failed running launchctl load")?;
                if !st.success() {
                    return Err(anyhow!("launchctl load failed (exit {:?})", st.code()));
                }
                println!("✓ Installed & started LaunchAgent: {}", plist_path.display());
                println!("  Web UI: http://127.0.0.1:{}/", bind.port());
                println!("  Logs:   {}", log_path.display());
            }
            ServiceAction::Uninstall => {
                if plist_path.exists() {
                    let _ = std::process::Command::new("launchctl")
                        .args(["unload", "-w", &plist_path.display().to_string()])
                        .status();
                    std::fs::remove_file(&plist_path)?;
                    println!("✓ Removed LaunchAgent: {}", plist_path.display());
                } else {
                    println!("No LaunchAgent installed at {}", plist_path.display());
                }
            }
            ServiceAction::Status => {
                println!(
                    "LaunchAgent plist: {} ({})",
                    plist_path.display(),
                    if plist_path.exists() {
                        "installed"
                    } else {
                        "not installed"
                    }
                );
                let out = std::process::Command::new("launchctl")
                    .args(["list", "dev.wisp.daemon"])
                    .output();
                match out {
                    Ok(o) if o.status.success() => println!("launchctl:         loaded"),
                    _ => println!("launchctl:         not loaded"),
                }
                check_daemon_http_status(http, base).await;
            }
        }
        return Ok(());
    }

    #[cfg(target_os = "linux")]
    {
        let unit_dir = home.join(".config/systemd/user");
        let unit_path = unit_dir.join("wisp.service");
        match action {
            ServiceAction::Install {
                mut bind,
                remote,
                node_name,
                local_only,
            } => {
                if remote && bind.ip().is_loopback() {
                    bind = SocketAddr::from(([0, 0, 0, 0], bind.port()));
                }
                let exe = std::env::current_exe().context("failed resolving wisp binary path")?;
                std::fs::create_dir_all(&unit_dir)?;

                let mut exec = format!("{} daemon --bind {}", exe.display(), bind);
                if let Some(name) = node_name {
                    exec.push_str(&format!(" --node-name {}", shell_single_quote(&name)));
                }
                if local_only {
                    exec.push_str(" --local-only");
                }
                let unit = format!(
                    r#"[Unit]
Description=Wisp Distributed Agent Harness Daemon
After=network-online.target

[Service]
ExecStart={exec}
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
"#
                );
                std::fs::write(&unit_path, unit)?;
                let _ = std::process::Command::new("systemctl")
                    .args(["--user", "daemon-reload"])
                    .status();
                let st = std::process::Command::new("systemctl")
                    .args(["--user", "enable", "--now", "wisp.service"])
                    .status()
                    .context("failed running systemctl --user enable --now wisp.service")?;
                if !st.success() {
                    return Err(anyhow!("systemctl enable failed (exit {:?})", st.code()));
                }
                println!("✓ Installed & started systemd user service: {}", unit_path.display());
                println!("  Web UI: http://127.0.0.1:{}/", bind.port());
            }
            ServiceAction::Uninstall => {
                let _ = std::process::Command::new("systemctl")
                    .args(["--user", "disable", "--now", "wisp.service"])
                    .status();
                if unit_path.exists() {
                    std::fs::remove_file(&unit_path)?;
                }
                let _ = std::process::Command::new("systemctl")
                    .args(["--user", "daemon-reload"])
                    .status();
                println!("✓ Removed systemd user service: {}", unit_path.display());
            }
            ServiceAction::Status => {
                println!(
                    "systemd unit: {} ({})",
                    unit_path.display(),
                    if unit_path.exists() {
                        "installed"
                    } else {
                        "not installed"
                    }
                );
                let _ = std::process::Command::new("systemctl")
                    .args(["--user", "status", "wisp.service", "--no-pager"])
                    .status();
                check_daemon_http_status(http, base).await;
            }
        }
        return Ok(());
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = (http, base, action, home);
        Err(anyhow!(
            "`wisp service` is supported on macOS (LaunchAgent) and Linux (systemd user unit)."
        ))
    }
}

async fn check_daemon_http_status(http: &reqwest::Client, base: &str) {
    match http
        .get(format!("{base}/api/info"))
        .timeout(Duration::from_millis(800))
        .send()
        .await
    {
        Ok(r) if r.status().is_success() => {
            if let Ok(info) = r.json::<NodeInfo>().await {
                println!(
                    "HTTP API:          online (@{} at {base})",
                    info.node_name
                );
            } else {
                println!("HTTP API:          online ({base})");
            }
        }
        _ => println!("HTTP API:          offline ({base})"),
    }
}

#[cfg(target_os = "macos")]
fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}
