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

pub async fn start_daemon(config: DaemonConfig) -> Result<(SocketAddr, Arc<Supervisor>)> {
    start_daemon_with_drivers(config, Arc::new(DriverRegistry::default())).await
}

pub async fn start_daemon_with_drivers(
    config: DaemonConfig,
    drivers: Arc<DriverRegistry>,
) -> Result<(SocketAddr, Arc<Supervisor>)> {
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
        config.net_mode,
        Arc::new(supervisor::SupervisorRpc(supervisor.clone())),
        blobs,
    )
    .await?;
    if config.net_mode == NetMode::N0 {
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
    supervisor.set_remote_auth(remote_auth).await;
    supervisor
        .set_local_http_url(format!("http://{local_addr}"))
        .await;
    supervisor.set_http_port(local_addr.port()).await;
    if config.net_mode == NetMode::N0 {
        supervisor.start_lan_discovery();
    }

    let app = http::build_router(supervisor.clone());

    info!(
        addr = %local_addr,
        endpoint_id = %supervisor.node_id,
        db = %config.db_path.display(),
        "wisp daemon listening"
    );

    tokio::spawn(async move {
        if let Err(err) = axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
        {
            tracing::error!(?err, "axum server terminated with error");
        }
    });

    Ok((local_addr, supervisor))
}

pub async fn run_daemon_blocking(config: DaemonConfig) -> Result<()> {
    let secret_key = load_or_generate_secret_key(&config.key_path)?;
    let endpoint_id = secret_key.public().to_string();

    let store = Arc::new(Store::open(&config.db_path)?);
    let blobs = Arc::new(BlobStore::open(config.data_dir.join("blobs"))?);
    let drivers = Arc::new(DriverRegistry::default());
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
        config.net_mode,
        Arc::new(supervisor::SupervisorRpc(supervisor.clone())),
        blobs,
    )
    .await?;
    if config.net_mode == NetMode::N0 {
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
    supervisor
        .set_local_http_url(format!("http://{local_addr}"))
        .await;
    supervisor.set_http_port(local_addr.port()).await;
    if config.net_mode == NetMode::N0 {
        supervisor.start_lan_discovery();
    }

    let app = http::build_router(supervisor.clone());

    info!(
        addr = %local_addr,
        endpoint_id = %supervisor.node_id,
        db = %config.db_path.display(),
        "wisp daemon listening"
    );
    println!("wisp node '{}' online", supervisor.node_name);
    println!("  Iroh EndpointId : {}", supervisor.node_id);
    println!("  HTTP / Web UI   : http://{local_addr}/");
    if remote_auth.is_non_loopback_bind() || remote_auth.public_url.is_some() || remote_auth.require_auth_always {
        println!(
            "  Remote Auth     : enabled (secret in {}/remote_auth.secret)",
            config.data_dir.display()
        );
    }
    println!("  Blobs / Data    : {}", config.data_dir.display());

    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .await?;
    Ok(())
}
