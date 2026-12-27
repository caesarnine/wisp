pub mod auth;
pub mod http;
pub mod network;
pub mod pty;
pub mod supervisor;

use anyhow::Result;
use auth::RemoteAuth;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpListener;
use tracing::info;
use wisp_drivers::DriverRegistry;
use wisp_net::{NetMode, NetNode, load_or_generate_secret_key};
use wisp_proto::DriverHealth;
use wisp_store::Store;
use wisp_workspace::BlobStore;

pub use supervisor::Supervisor;

#[derive(Debug, Clone)]
pub struct DaemonConfig {
    pub bind_addr: SocketAddr,
    pub db_path: PathBuf,
    pub key_path: PathBuf,
    pub data_dir: PathBuf,
    pub node_name: String,
    pub net_mode: NetMode,
    /// Optional static bearer token for remote/mobile clients (otherwise persisted in `<data_dir>/remote_auth.secret`).
    pub auth_token: Option<String>,
    /// Optional external HTTPS/Tailscale/LAN URL advertised in mobile QR pairing links.
    pub public_url: Option<String>,
    /// Require bearer/cookie authentication even on local loopback connections.
    pub require_auth_always: bool,
}

impl DaemonConfig {
    pub fn default_with_bind(bind_addr: SocketAddr) -> Self {
        let home = std::env::var("HOME").unwrap_or_else(|_| ".".into());
        let dir = PathBuf::from(home).join(".wisp");
        let db_path = dir.join("wisp.db");
        let key_path = dir.join("wisp.key");
        let node_name = std::env::var("HOSTNAME")
            .or_else(|_| std::env::var("USER"))
            .unwrap_or_else(|_| "local-node".into());
        Self {
            bind_addr,
            db_path,
            key_path,
            data_dir: dir,
            node_name,
            net_mode: NetMode::N0,
            auth_token: None,
            public_url: None,
            require_auth_always: false,
        }
    }

    pub fn derive_key_path_from_db(db_path: &PathBuf) -> PathBuf {
        let mut p = db_path.clone();
        p.set_extension("key");
        p
    }

    pub fn derive_data_dir_from_db(db_path: &PathBuf) -> PathBuf {
        let stem = db_path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("wisp");
        let parent = db_path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| std::path::Path::new("."));
        parent.join(format!("{stem}_data"))
    }
}

struct BootedDaemon {
    local_addr: SocketAddr,
    listener: TcpListener,
    supervisor: Arc<Supervisor>,
    remote_auth: Arc<RemoteAuth>,
    app: axum::Router,
}

async fn boot_daemon(config: &DaemonConfig, drivers: Arc<DriverRegistry>) -> Result<BootedDaemon> {
    enrich_unix_login_path();
    let secret_key = load_or_generate_secret_key(&config.key_path)?;
    let endpoint_id = secret_key.public().to_string();

    let store = Arc::new(Store::open(&config.db_path)?);
    let blobs = Arc::new(BlobStore::open(config.data_dir.join("blobs"))?);
    let supervisor = Supervisor::new_with_data_dir(
        endpoint_id,
        config.node_name.clone(),
        store,
        drivers,
        blobs.clone(),
        config.data_dir.clone(),
    )?;

    let net = NetNode::start(
        secret_key,
        config.net_mode.clone(),
        Arc::new(supervisor::SupervisorRpc(supervisor.clone())),
        blobs,
    )
    .await?;
    if config.net_mode != NetMode::LocalOnly {
        net.wait_online(Duration::from_secs(3)).await;
    }
    supervisor.attach_net(net).await;

    let listener = TcpListener::bind(config.bind_addr).await?;
    let local_addr = listener.local_addr()?;
    let remote_auth = Arc::new(RemoteAuth::load_or_create(
        &config.data_dir,
        local_addr,
        config.auth_token.clone(),
        config.public_url.clone(),
        config.require_auth_always,
    )?);
    supervisor.set_remote_auth(remote_auth.clone()).await;
    supervisor.set_local_http_url(format!("http://{local_addr}"));
    supervisor.set_http_port(local_addr.port());
    if matches!(config.net_mode, NetMode::N0 | NetMode::CustomRelay(_)) {
        supervisor.start_lan_discovery();
    }

    let app = http::build_router(supervisor.clone());
    supervisor.recover_executions()?;
    supervisor.recover_assignments()?;
    supervisor.resume_watches()?;
    let host = supervisor.clone();
    tokio::spawn(async move { host.discover_models().await });

    info!(
        addr = %local_addr,
        endpoint_id = %supervisor.node_id,
        db = %config.db_path.display(),
        "wisp daemon listening"
    );

    Ok(BootedDaemon {
        local_addr,
        listener,
        supervisor,
        remote_auth,
        app,
    })
}

/// Ensure common user CLI install directories (Homebrew, `~/.local/bin`, Cargo, nvm, bun) are
/// present on `PATH` when `wisp` is started from a non-interactive service manager (LaunchAgent,
/// systemd, or Desktop GUI wrapper) where shell rc files weren't sourced.
fn enrich_unix_login_path() {
    #[cfg(unix)]
    {
        use std::sync::Once;
        static ONCE: Once = Once::new();
        ONCE.call_once(|| {
            let cur_path = std::env::var("PATH").unwrap_or_default();
            let home = std::env::var("HOME").unwrap_or_default();
            let mut entries: Vec<String> = cur_path
                .split(':')
                .filter(|s| !s.is_empty())
                .map(String::from)
                .collect();
            let mut push_if_exists = |dir: PathBuf| {
                if dir.is_dir() {
                    let s = dir.display().to_string();
                    if !entries.iter().any(|e| e == &s) {
                        entries.push(s);
                    }
                }
            };
            if !home.is_empty() {
                let h = PathBuf::from(&home);
                push_if_exists(h.join(".local/bin"));
                push_if_exists(h.join(".cargo/bin"));
                push_if_exists(h.join(".bun/bin"));
                push_if_exists(h.join(".npm-global/bin"));
                push_if_exists(h.join("bin"));
                push_if_exists(h.join(".nvm/current/bin"));
            }
            for sys in [
                "/opt/homebrew/bin",
                "/opt/homebrew/sbin",
                "/usr/local/bin",
                "/opt/nvm/current/bin",
            ] {
                push_if_exists(PathBuf::from(sys));
            }
            let joined = entries.join(":");
            if joined != cur_path {
                // SAFETY: called once during daemon startup before spawning driver subprocesses.
                unsafe {
                    std::env::set_var("PATH", joined);
                }
            }
        });
    }
}

pub async fn start_daemon(config: DaemonConfig) -> Result<(SocketAddr, Arc<Supervisor>)> {
    enrich_unix_login_path();
    start_daemon_with_drivers(config, Arc::new(DriverRegistry::default())).await
}

pub async fn start_daemon_with_drivers(
    config: DaemonConfig,
    drivers: Arc<DriverRegistry>,
) -> Result<(SocketAddr, Arc<Supervisor>)> {
    let booted = boot_daemon(&config, drivers).await?;
    let local_addr = booted.local_addr;
    let supervisor = booted.supervisor;
    let mut shutdown_rx = supervisor.subscribe_shutdown();

    tokio::spawn(async move {
        let server = axum::serve(
            booted.listener,
            booted
                .app
                .into_make_service_with_connect_info::<SocketAddr>(),
        )
        .with_graceful_shutdown(async move {
            let _ = shutdown_rx.wait_for(|&v| v).await;
        });
        if let Err(err) = server.await {
            tracing::error!(?err, "axum server terminated with error");
        }
    });

    Ok((local_addr, supervisor))
}

pub async fn run_daemon_blocking(config: DaemonConfig) -> Result<()> {
    enrich_unix_login_path();
    let drivers = Arc::new(DriverRegistry::default());
    let booted = boot_daemon(&config, drivers).await?;
    let local_addr = booted.local_addr;
    let ui_url = if local_addr.ip().is_unspecified() {
        format!("http://127.0.0.1:{}/", local_addr.port())
    } else {
        format!("http://{local_addr}/")
    };

    let ready_agents: Vec<String> = booted
        .supervisor
        .drivers
        .descriptors()
        .into_iter()
        .filter(|d| d.name != "mock" && d.health == DriverHealth::Ready)
        .map(|d| d.name)
        .collect();

    println!("wisp is running (@{})", booted.supervisor.node_name);
    println!("  Web UI : {ui_url}");
    if ready_agents.is_empty() {
        println!("  Agents : none ready yet (run `wisp setup` or open Agents in the web UI)");
    } else {
        println!("  Agents : {} ready", ready_agents.join(", "));
    }
    if booted.remote_auth.is_non_loopback_bind()
        || booted.remote_auth.public_url.is_some()
        || booted.remote_auth.require_auth_always
    {
        println!(
            "  Remote : enabled (token in {}/remote_auth.secret)",
            config.data_dir.display()
        );
    }
    println!("  Tip    : run `wisp service install` to keep sessions alive in the background.");

    let sup_shutdown = booted.supervisor.clone();
    axum::serve(
        booted.listener,
        booted
            .app
            .into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(async move {
        wait_for_shutdown_signal().await;
        sup_shutdown.shutdown().await;
    })
    .await?;
    Ok(())
}

async fn wait_for_shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sig) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sig.recv().await;
        } else {
            std::future::pending::<()>().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {}
        _ = terminate => {}
    }
}
