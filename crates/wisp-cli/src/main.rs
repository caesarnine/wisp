mod client;
mod commands;
mod onboarding;
mod service;
mod work;

use anyhow::Result;
use clap::{Args, Parser, Subcommand};
use client::DaemonClient;
use service::ServiceAction;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::time::Duration;
use wisp_daemon::DaemonConfig;
use wisp_net::NetMode;

#[derive(Parser)]
#[command(
    name = "wisp",
    version,
    about = "Run Claude Code, Codex, Antigravity, and Pi across your laptop, servers, and phone"
)]
struct Cli {
    /// Base URL of a running wisp server.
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

#[derive(Args, Clone)]
struct DaemonArgs {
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
    /// Optional self-hosted Iroh relay URL (overrides default n0 public relays).
    #[arg(long, env = "WISP_RELAY_URL")]
    relay_url: Option<String>,
    /// Use only this self-hosted relay and explicit addresses. Disables public and LAN discovery.
    #[arg(long, env = "WISP_PRIVATE_RELAY_URL", conflicts_with_all=["relay_url","local_only"])]
    private_relay_url: Option<String>,
    /// Optional static access token for remote/mobile clients.
    #[arg(long, env = "WISP_AUTH_TOKEN")]
    auth_token: Option<String>,
    /// Optional external HTTPS/Tailscale URL used in mobile QR links.
    #[arg(long, env = "WISP_PUBLIC_URL")]
    public_url: Option<String>,
    /// Require authentication even on localhost.
    #[arg(long)]
    require_auth: bool,
}

impl Default for DaemonArgs {
    fn default() -> Self {
        Self {
            bind: "127.0.0.1:7420".parse().expect("valid default bind"),
            db: None,
            key: None,
            node_name: None,
            local_only: false,
            relay_url: std::env::var("WISP_RELAY_URL").ok(),
            private_relay_url: std::env::var("WISP_PRIVATE_RELAY_URL").ok(),
            auth_token: std::env::var("WISP_AUTH_TOKEN").ok(),
            public_url: std::env::var("WISP_PUBLIC_URL").ok(),
            require_auth: false,
        }
    }
}

impl DaemonArgs {
    fn into_config(self, remote: bool) -> DaemonConfig {
        let mut bind = self.bind;
        if remote && bind.ip().is_loopback() {
            bind = SocketAddr::from(([0, 0, 0, 0], bind.port()));
        }
        let mut cfg = DaemonConfig::default_with_bind(bind);
        if let Some(p) = self.db {
            cfg.key_path = DaemonConfig::derive_key_path_from_db(&p);
            cfg.data_dir = DaemonConfig::derive_data_dir_from_db(&p);
            cfg.db_path = p;
        }
        if let Some(k) = self.key {
            cfg.key_path = k;
        }
        if let Some(n) = self.node_name {
            cfg.node_name = n;
        }
        if self.local_only {
            cfg.net_mode = NetMode::LocalOnly;
        } else if let Some(url) = self.private_relay_url {
            cfg.net_mode = NetMode::PrivateRelay(url);
        } else if let Some(url) = self.relay_url.filter(|s| !s.trim().is_empty()) {
            cfg.net_mode = NetMode::CustomRelay(url);
        }
        cfg.auth_token = self.auth_token;
        cfg.public_url = self.public_url;
        cfg.require_auth_always = self.require_auth;
        cfg
    }
}

#[derive(Subcommand)]
enum Commands {
    /// Start (or attach to) wisp and open the web UI in your browser (default when running `wisp`).
    Up {
        #[command(flatten)]
        daemon: DaemonArgs,
        /// Allow phones/tablets on Wi-Fi or Tailscale to connect immediately.
        #[arg(long)]
        remote: bool,
        /// Do not automatically open the web UI in your browser.
        #[arg(long)]
        no_open: bool,
    },
    /// Check installed coding agents (Claude, Codex, Antigravity, Pi, ACP), sign-in state, and phone reachability.
    Doctor,
    /// Show coding agent health and versions across all connected machines.
    Agents {
        /// Check latest published versions from upstream registries.
        #[arg(long)]
        check_updates: bool,
        /// Re-probe coding agents on all online machines before printing.
        #[arg(long)]
        refresh: bool,
    },
    /// Upgrade one or all coding agents locally, on a remote machine, or across the whole fleet.
    Upgrade {
        /// Agent to upgrade (`claude`, `codex`, `antigravity`, `pi`, `acp`, or `all`).
        #[arg(default_value = "all")]
        driver: String,
        /// Target machine name, `local`, or `all` to upgrade every online machine.
        #[arg(long)]
        node: Option<String>,
    },
    /// Install, upgrade, repair, or sign in to a coding agent (`claude`, `codex`, `antigravity`, `pi`, `acp`).
    Setup {
        /// Agent name (`claude`, `codex`, `antigravity`, `pi`, `acp`). Omit for interactive menu.
        driver: Option<String>,
        /// Explicit action (`install`, `upgrade`, or `login`). Auto-selected when omitted.
        #[arg(long)]
        action: Option<String>,
        /// Optional remote machine name to run setup on (over Iroh P2P, no SSH needed).
        #[arg(long)]
        node: Option<String>,
    },
    /// Connect a remote server over SSH (installs wisp if needed, starts it, and pairs).
    AddNode {
        /// SSH destination (e.g., `ubuntu@gpu-box` or `my-server`).
        target: String,
        /// Optional name for the remote machine.
        #[arg(long)]
        node_name: Option<String>,
        /// Local port to use for the remote wisp server.
        #[arg(long, default_value_t = 7420)]
        port: u16,
    },
    /// Run wisp as a background service (`install`, `uninstall`, `status`).
    Service {
        #[command(subcommand)]
        action: ServiceAction,
    },
    /// Run wisp in the foreground without opening a browser.
    #[command(alias = "ui")]
    Daemon {
        #[command(flatten)]
        daemon: DaemonArgs,
    },
    /// Open the terminal UI.
    Tui {
        /// Start in Vim-style Normal/Browse mode instead of Type-First mode.
        #[arg(long)]
        vim: bool,
    },
    /// List this machine and all connected machines/clients (or `--revoke <id>` to disconnect one).
    Peers {
        /// Revoke a paired peer or browser client by EndpointId or name.
        #[arg(long)]
        revoke: Option<String>,
    },
    /// Inspect a machine profile or update its description and capabilities.
    Profile {
        #[arg(long, default_value = "local")]
        node: String,
        #[arg(long)]
        description: Option<String>,
        /// Replace all capability labels with a comma-separated list.
        #[arg(long)]
        capabilities: Option<String>,
    },
    /// Show or restrict a caller's permissions on this daemon. Use an ID from wisp peers or local.
    Access {
        caller: String,
        /// Comma-separated operations to allow within the paired role.
        #[arg(long, value_delimiter = ',')]
        allow: Vec<String>,
        /// Comma-separated operations to disable.
        #[arg(long, value_delimiter = ',')]
        deny: Vec<String>,
    },
    /// Print a pairing invite (`--web` for browser Iroh link) or approve a pending LAN code (`--approve <code>`).
    Pair {
        #[arg(long, default_value_t = 300)]
        ttl: u64,
        /// Approve an incoming LAN pairing request by its 6-digit code.
        #[arg(long)]
        approve: Option<String>,
        /// Print a single-use browser link and a QR code when the terminal can fit it.
        #[arg(long)]
        web: bool,
        /// Peer role to grant (`owner`, `client`, or `viewer`). Defaults to `client` with `--web`, `owner` otherwise.
        #[arg(long)]
        role: Option<String>,
        /// Override the hosted static web app URL when using `--web`.
        #[arg(long)]
        web_app_url: Option<String>,
    },
    /// Pair with another machine using its invite code.
    Join { ticket: String },
    /// Start a new coding session on this machine or a connected server.
    Spawn {
        /// Target machine name (defaults to this machine).
        #[arg(long)]
        node: Option<String>,
        /// Coding agent to use (`claude`, `codex`, `antigravity`, `pi`, `acp`, `mock`). Auto-selects best ready agent when omitted.
        #[arg(long)]
        driver: Option<String>,
        /// Optional model alias or ID for the agent (e.g., `opus`, `sonnet`, `gpt-5.4`, `gemini-4-neon`).
        #[arg(long)]
        model: Option<String>,
        /// Optional reasoning/thinking effort level (e.g., `low`, `medium`, `high`, `max`, `xhigh`).
        #[arg(long)]
        effort: Option<String>,
        /// Optional review/permission mode (`ask`, `accept_edits`, `auto`, `bypass`, `plan`).
        #[arg(long, alias = "permission-mode")]
        mode: Option<String>,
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
    /// Rename an existing session.
    Rename { session_id: String, title: String },
    /// Update a session's model, effort, and/or review mode (`default` resets to harness default).
    Config {
        session_id: String,
        #[arg(long)]
        model: Option<String>,
        #[arg(long)]
        effort: Option<String>,
        /// Review/permission mode (`ask`, `accept_edits`, `auto`, `bypass`, `plan`, or `default`).
        #[arg(long, alias = "permission-mode")]
        mode: Option<String>,
    },
    /// Delete a session and its local event history.
    Rm { session_id: String },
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
    /// Trigger manual context compaction on a session.
    Compact {
        session_id: String,
        /// Optional focus instructions for what to preserve during compaction.
        instructions: Option<String>,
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
    /// Fork a session into a new conversation (optionally switching agents, model, effort, or review mode).
    Fork {
        session_id: String,
        #[arg(long)]
        driver: Option<String>,
        #[arg(long)]
        model: Option<String>,
        #[arg(long)]
        effort: Option<String>,
        #[arg(long, alias = "permission-mode")]
        mode: Option<String>,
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
    #[command(alias = "pause")]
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
        /// Optional port forward ID to close.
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
    let client = DaemonClient::new(cli.daemon, None);

    let command = cli.command.unwrap_or_else(|| Commands::Up {
        daemon: DaemonArgs::default(),
        remote: false,
        no_open: false,
    });

    match command {
        Commands::Up {
            daemon,
            remote,
            no_open,
        } => {
            let port = daemon.bind.port();
            let local_base = format!("http://127.0.0.1:{port}");
            let local_ui_url = format!("{local_base}/");
            let probe_client = DaemonClient::new(local_base.clone(), daemon.auth_token.clone());

            if let Some(info) = probe_client.probe_info(None).await {
                println!(
                    "wisp is already running as @{} ({})",
                    info.node_name,
                    &info.node_id[..info.node_id.len().min(12)]
                );
                println!("Web UI: {local_ui_url}");
                if !no_open {
                    onboarding::open_local_ui(&probe_client, &local_ui_url).await;
                }
                return Ok(());
            }

            let cfg = daemon.into_config(remote);

            if !no_open {
                let open_url = local_ui_url.clone();
                let wait_client = probe_client.clone();
                tokio::spawn(async move {
                    for _ in 0..40 {
                        tokio::time::sleep(Duration::from_millis(200)).await;
                        if wait_client.probe_info(None).await.is_some() {
                            onboarding::open_local_ui(&wait_client, &open_url).await;
                            break;
                        }
                    }
                });
            }

            eprintln!("Starting wisp · Web UI at {local_ui_url}");
            wisp_daemon::run_daemon_blocking(cfg).await?;
        }
        Commands::Doctor => onboarding::run_doctor(&client).await?,
        Commands::Agents {
            check_updates,
            refresh,
        } => onboarding::run_agents(&client, check_updates, refresh).await?,
        Commands::Upgrade { driver, node } => {
            onboarding::run_upgrade(&client, &driver, node.as_deref()).await?
        }
        Commands::Setup {
            driver,
            action,
            node,
        } => onboarding::run_setup(&client, driver, action, node.as_deref()).await?,
        Commands::AddNode {
            target,
            node_name,
            port,
        } => onboarding::run_add_node(&client, &target, node_name.as_deref(), port).await?,
        Commands::Service { action } => service::run_service_cmd(&client, action).await?,
        Commands::Daemon { daemon } => {
            wisp_daemon::run_daemon_blocking(daemon.into_config(false)).await?;
        }
        Commands::Tui { vim } => {
            wisp_tui::run_tui_with_opts(client.base, vim).await?;
        }
        Commands::Profile {
            node,
            description,
            capabilities,
        } => work::profile(&client, node, description, capabilities).await?,
        Commands::Access {
            caller,
            allow,
            deny,
        } => work::access(&client, caller, allow, deny).await?,
        Commands::Peers { revoke } => commands::cmd_peers(&client, revoke).await?,
        Commands::Pair {
            ttl,
            approve,
            web,
            role,
            web_app_url,
        } => commands::cmd_pair(&client, ttl, approve, web, role, web_app_url).await?,
        Commands::Join { ticket } => commands::cmd_join(&client, ticket).await?,
        Commands::Spawn {
            node,
            driver,
            model,
            effort,
            mode,
            workspace,
            title,
            prompt,
            worktree,
            branch,
        } => {
            commands::cmd_spawn(
                &client, node, driver, model, effort, mode, workspace, title, prompt, worktree,
                branch,
            )
            .await?
        }
        Commands::Ls => commands::cmd_ls(&client).await?,
        Commands::Rename { session_id, title } => {
            commands::cmd_rename(&client, session_id, title).await?
        }
        Commands::Config {
            session_id,
            model,
            effort,
            mode,
        } => commands::cmd_config(&client, session_id, model, effort, mode).await?,
        Commands::Rm { session_id } => commands::cmd_rm(&client, session_id).await?,
        Commands::Diff { session_id } => commands::cmd_diff(&client, session_id).await?,
        Commands::Commit {
            session_id,
            message,
        } => commands::cmd_commit(&client, session_id, message).await?,
        Commands::Pull { session_id, to } => commands::cmd_pull(&client, session_id, to).await?,
        Commands::Send {
            session_id,
            prompt,
            steer,
        } => commands::cmd_send(&client, session_id, prompt, steer).await?,
        Commands::Compact {
            session_id,
            instructions,
        } => commands::cmd_compact(&client, session_id, instructions).await?,
        Commands::Msg {
            from_session,
            to_session,
            body,
            attach_workspace,
        } => {
            commands::cmd_msg(&client, from_session, to_session, body, attach_workspace).await?
        }
        Commands::Share { session_id, path } => {
            commands::cmd_share(&client, session_id, path).await?
        }
        Commands::McpBridge { session, token } => {
            wisp_mcp::run_stdio_bridge(wisp_mcp::McpBridgeConfig {
                daemon_url: client.base,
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
            commands::cmd_approve(&client, session_id, approval_id, session, deny, reason).await?
        }
        Commands::Fork {
            session_id,
            driver,
            model,
            effort,
            mode,
            title,
        } => commands::cmd_fork(&client, session_id, driver, model, effort, mode, title).await?,
        Commands::Move {
            session_id,
            to,
            workspace,
        } => commands::cmd_move(&client, session_id, to, workspace).await?,
        Commands::Drain { to, workspace } => {
            commands::cmd_drain(&client, to, workspace).await?
        }
        Commands::Hibernate { session_id } => commands::cmd_hibernate(&client, session_id).await?,
        Commands::Forward {
            node,
            remote_port,
            local_port,
            label,
        } => commands::cmd_forward(&client, node, remote_port, local_port, label).await?,
        Commands::Tunnels { close } => commands::cmd_tunnels(&client, close).await?,
        Commands::Logs {
            session_id,
            after_seq,
            follow,
        } => commands::cmd_logs(&client, session_id, after_seq, follow).await?,
    }

    Ok(())
}
