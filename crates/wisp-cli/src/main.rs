use anyhow::{Context, Result};
use clap::{Parser, Subcommand};
use futures_util::{SinkExt, StreamExt};
use std::net::SocketAddr;
use std::path::PathBuf;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use wisp_daemon::DaemonConfig;
use wisp_net::NetMode;
use wisp_proto::{
    ApprovalDecision, DrainReport, EventKind, EventRecord, MigrationAck, PeerInfo, PortTunnelInfo,
    PromptMode, SessionSummary, WorkspaceCommitResult, WorkspaceDiffStatus, WorkspacePullResult,
    WsClientMessage, WsServerMessage,
};

#[derive(Parser)]
#[command(
    name = "wisp",
    version,
    about = "Event-sourced, peer-to-peer durable agent harness over Iroh"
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
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    /// Run the wisp actor supervisor daemon (Iroh P2P + HTTP/WS + embedded Web UI).
    Daemon {
        #[arg(long, default_value = "127.0.0.1:7420")]
        bind: SocketAddr,
        #[arg(long)]
        db: Option<PathBuf>,
        #[arg(long)]
        key: Option<PathBuf>,
        #[arg(long)]
        node_name: Option<String>,
        /// Disable global n0 relays/DNS lookup (LAN / direct UDP only).
        #[arg(long)]
        local_only: bool,
        /// Optional static bearer token for remote/mobile clients.
        #[arg(long, env = "WISP_AUTH_TOKEN")]
        auth_token: Option<String>,
        /// Optional external HTTPS/Tailscale URL advertised in mobile QR pairing links.
        #[arg(long, env = "WISP_PUBLIC_URL")]
        public_url: Option<String>,
        /// Require authentication even on loopback connections.
        #[arg(long)]
        require_auth: bool,
    },
    /// Launch the interactive ratatui terminal UI.
    Tui,
    /// Start the daemon and serve the embedded Web UI.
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
    /// List this node and all paired Iroh peers.
    Peers,
    /// Generate a one-time Iroh pairing ticket (`wisp1_...`) to onboard another machine.
    Pair {
        #[arg(long, default_value_t = 300)]
        ttl: u64,
    },
    /// Join another wisp node over Iroh using its pairing ticket.
    Join { ticket: String },
    /// Spawn a new durable agent session on the local node or any paired remote node.
    Spawn {
        /// Target node name or Iroh EndpointId prefix (defaults to local node).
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
        /// Isolate this session in its own fresh git worktree & branch.
        #[arg(long)]
        worktree: bool,
        /// Optional git branch name when `--worktree` is set.
        #[arg(long)]
        branch: Option<String>,
    },
    /// List sessions across this node and all paired peers.
    Ls,
    /// Inspect live uncommitted git changes & unified diff for any local or remote session.
    Diff { session_id: String },
    /// Stage and commit changes in a session's workspace (local or remote over Iroh).
    Commit {
        session_id: String,
        #[arg(long, short)]
        message: String,
    },
    /// Pull uncommitted changes from a remote (or worktree) session back into a local repo checkout.
    Pull {
        session_id: String,
        /// Local target git repository path (defaults to current working directory).
        #[arg(long)]
        to: Option<String>,
    },
    /// Send a prompt (follow-up or mid-turn steer) to any local or remote session.
    Send {
        session_id: String,
        prompt: String,
        #[arg(long)]
        steer: bool,
    },
    /// Send a durable inter-agent envelope from one session to another (works across Iroh nodes).
    Msg {
        from_session: String,
        to_session: String,
        body: String,
        /// Pack and transfer the sender's uncommitted git diff & untracked files over Iroh.
        #[arg(long)]
        attach_workspace: bool,
    },
    /// Publish a workspace file into the BLAKE3 blob store as a shareable session artifact.
    Share {
        session_id: String,
        path: String,
    },
    /// Run the per-session stdio MCP JSON-RPC 2.0 bridge (auto-invoked by native agent CLIs).
    McpBridge {
        #[arg(long, env = "WISP_SESSION_ID")]
        session: String,
        #[arg(long, env = "WISP_MCP_TOKEN")]
        token: String,
    },
    /// Resolve a pending approval atomically on any local or remote session.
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
    /// Fork a session's event log (optionally switching drivers).
    Fork {
        session_id: String,
        #[arg(long)]
        driver: Option<String>,
        #[arg(long)]
        title: Option<String>,
    },
    /// Move (live-migrate) a session from this node to a paired peer over Iroh.
    Move {
        session_id: String,
        /// Target node name or Iroh EndpointId prefix.
        #[arg(long)]
        to: String,
        /// Optional workspace path on the destination machine.
        #[arg(long)]
        workspace: Option<String>,
    },
    /// Hand off ALL local sessions to a paired remote node (e.g., before closing your laptop).
    Drain {
        /// Destination node name or Iroh EndpointId prefix.
        to: String,
        /// Optional destination workspace path hint applied to moved sessions.
        #[arg(long)]
        workspace: Option<String>,
    },
    /// Hibernate a warm session process to cold state.
    Hibernate { session_id: String },
    /// Open an authenticated P2P port tunnel over Iroh `/wisp/tunnel/1` to a loopback port on a remote node.
    Forward {
        /// Target node name or Iroh EndpointId prefix (omit for local node).
        node: String,
        /// Loopback port listening on the target node (e.g., 3000, 5173).
        remote_port: u16,
        /// Optional local port on this machine (0 or omit for automatic free port).
        #[arg(long)]
        local_port: Option<u16>,
        /// Optional label for the tunnel.
        #[arg(long)]
        label: Option<String>,
    },
    /// List active P2P port tunnels (or close one with `--close <tunnel_id>`).
    Tunnels {
        /// Optional tunnel_id to close.
        #[arg(long)]
        close: Option<String>,
    },
    /// Replay (and optionally follow live) a session's durable event log.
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

    match cli.command {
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
        Commands::Pair { ttl } => {
            let resp: serde_json::Value = http
                .post(format!("{base}/api/pair"))
                .json(&serde_json::json!({ "ttl_secs": ttl }))
                .send()
                .await
                .context("failed to reach wisp daemon")?
                .error_for_status()?
                .json()
                .await?;
            let ticket = resp["ticket"].as_str().unwrap_or("");
            println!("Run this on the node you want to pair (valid {ttl}s):\n");
            println!("  wisp join {ticket}\n");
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
            println!(
                "Paired with '{}' ({}) over Iroh!",
                peer.label, peer.endpoint_id
            );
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
            let tier = if ack.tier1_teleported {
                "Tier-1 native teleport"
            } else {
                "Tier-2 checkpoint"
            };
            println!(
                "Moved {} -> '{}' (gen {}, seq {}, {})",
                ack.session_id, ack.target_node_name, ack.new_generation, ack.last_seq, tier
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
                    "No local sessions on '{}' to hand off.",
                    report.from_node_name
                );
            } else {
                for ack in &report.moved {
                    let tier = if ack.tier1_teleported {
                        "Tier-1 lossless"
                    } else {
                        "Tier-2 replay"
                    };
                    println!(
                        "  ✓ {} -> @{} (gen {}, seq {}, {})",
                        ack.session_id, ack.target_node_name, ack.new_generation, ack.last_seq, tier
                    );
                }
                for f in &report.failed {
                    eprintln!("  ✗ {} ({}): {}", f.session_id, f.title, f.error);
                }
                if report.failed.is_empty() {
                    println!(
                        "Handed off {} session(s) from @{} -> @{}. Safe to close your laptop.",
                        report.moved.len(),
                        report.from_node_name,
                        report.target_node_name
                    );
                } else {
                    println!(
                        "Handed off {} session(s), {} failed.",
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
            use std::io::Write;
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
