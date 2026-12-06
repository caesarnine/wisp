use anyhow::{Context, Result};
use clap::{Parser, Subcommand};
use futures_util::{SinkExt, StreamExt};
use std::net::SocketAddr;
use std::path::PathBuf;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use wisp_daemon::DaemonConfig;
use wisp_proto::{
    ApprovalDecision, EventKind, EventRecord, PromptMode, SessionSummary, WsClientMessage,
    WsServerMessage,
};

#[derive(Parser)]
#[command(
    name = "wisp",
    version,
    about = "Event-sourced, peer-to-peer durable agent harness"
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
    /// Run the wisp actor supervisor daemon (HTTP + WebSocket + embedded Web UI).
    Daemon {
        #[arg(long, default_value = "127.0.0.1:7420")]
        bind: SocketAddr,
        #[arg(long)]
        db: Option<PathBuf>,
        #[arg(long)]
        node_name: Option<String>,
    },
    /// Launch the interactive ratatui terminal UI.
    Tui,
    /// Start an embedded daemon if needed and print the Web UI URL.
    Ui {
        #[arg(long, default_value = "127.0.0.1:7420")]
        bind: SocketAddr,
        #[arg(long)]
        db: Option<PathBuf>,
    },
    /// Spawn a new durable agent session.
    Spawn {
        #[arg(long, default_value = "mock")]
        driver: String,
        #[arg(long, default_value = ".")]
        workspace: String,
        #[arg(long)]
        title: Option<String>,
        #[arg(long, short)]
        prompt: Option<String>,
    },
    /// List sessions on the daemon.
    Ls,
    /// Send a prompt (follow-up or mid-turn steer) to a session.
    Send {
        session_id: String,
        prompt: String,
        #[arg(long)]
        steer: bool,
    },
    /// Send a durable inter-agent envelope from one session to another (auto-wakes target).
    Msg {
        from_session: String,
        to_session: String,
        body: String,
    },
    /// Resolve a pending approval atomically.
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
    /// Hibernate a warm session process to cold state.
    Hibernate { session_id: String },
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
            node_name,
        } => {
            let mut cfg = DaemonConfig::default_with_bind(bind);
            if let Some(p) = db {
                cfg.db_path = p;
            }
            if let Some(n) = node_name {
                cfg.node_name = n;
            }
            wisp_daemon::run_daemon_blocking(cfg).await?;
        }
        Commands::Ui { bind, db } => {
            let mut cfg = DaemonConfig::default_with_bind(bind);
            if let Some(p) = db {
                cfg.db_path = p;
            }
            wisp_daemon::run_daemon_blocking(cfg).await?;
        }
        Commands::Tui => {
            wisp_tui::run_tui(base).await?;
        }
        Commands::Spawn {
            driver,
            workspace,
            title,
            prompt,
        } => {
            let body = serde_json::json!({
                "title": title,
                "driver": driver,
                "workspace": { "path": workspace },
                "initial_prompt": prompt,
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
                "Spawned {} ({}) · state={} · workspace={}",
                resp.session_id,
                resp.driver,
                resp.state.as_str(),
                resp.workspace_path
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
                    "{:<32} {:<8} {:<16} {:<5} {:<4} {}",
                    "SESSION ID", "DRIVER", "STATE", "SEQ", "APR", "TITLE"
                );
                for s in sessions {
                    println!(
                        "{:<32} {:<8} {:<16} {:<5} {:<4} {}",
                        s.session_id,
                        s.driver,
                        s.state.as_str(),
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
        } => {
            let resp = http
                .post(format!("{base}/api/envelopes"))
                .json(&serde_json::json!({
                    "from_session_id": from_session,
                    "to_session_id": to_session,
                    "body": body,
                }))
                .send()
                .await?
                .error_for_status()?
                .json::<serde_json::Value>()
                .await?;
            println!(
                "Dispatched envelope {} -> {}",
                resp.get("msg_id").and_then(|v| v.as_str()).unwrap_or("?"),
                to_session
            );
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
                "Forked {} -> {} (driver={}, seq={})",
                session_id, forked.session_id, forked.driver, forked.last_seq
            );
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
