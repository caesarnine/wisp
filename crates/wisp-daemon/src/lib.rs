pub mod http;
pub mod supervisor;

use anyhow::Result;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpListener;
use tracing::info;
use wisp_drivers::DriverRegistry;
use wisp_net::{NetMode, NetNode, load_or_generate_secret_key};
use wisp_store::Store;

pub use supervisor::Supervisor;

#[derive(Debug, Clone)]
pub struct DaemonConfig {
    pub bind_addr: SocketAddr,
    pub db_path: PathBuf,
    pub key_path: PathBuf,
    pub node_name: String,
    pub net_mode: NetMode,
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
            node_name,
            net_mode: NetMode::N0,
        }
    }

    pub fn derive_key_path_from_db(db_path: &PathBuf) -> PathBuf {
        let mut p = db_path.clone();
        p.set_extension("key");
        p
    }
}

pub async fn start_daemon(config: DaemonConfig) -> Result<(SocketAddr, Arc<Supervisor>)> {
    let secret_key = load_or_generate_secret_key(&config.key_path)?;
    let endpoint_id = secret_key.public().to_string();

    let store = Arc::new(Store::open(&config.db_path)?);
    let drivers = Arc::new(DriverRegistry::default());
    let supervisor = Supervisor::new(endpoint_id, config.node_name.clone(), store, drivers)?;

    let net = NetNode::start(
        secret_key,
        config.net_mode,
        Arc::new(supervisor::SupervisorRpc(supervisor.clone())),
    )
    .await?;
    if config.net_mode == NetMode::N0 {
        net.wait_online(Duration::from_secs(3)).await;
    }
    supervisor.attach_net(net).await;

    let app = http::build_router(supervisor.clone());
    let listener = TcpListener::bind(config.bind_addr).await?;
    let local_addr = listener.local_addr()?;

    info!(
        addr = %local_addr,
        endpoint_id = %supervisor.node_id,
        db = %config.db_path.display(),
        "wisp daemon listening"
    );

    tokio::spawn(async move {
        if let Err(err) = axum::serve(listener, app).await {
            tracing::error!(?err, "axum server terminated with error");
        }
    });

    Ok((local_addr, supervisor))
}

pub async fn run_daemon_blocking(config: DaemonConfig) -> Result<()> {
    let secret_key = load_or_generate_secret_key(&config.key_path)?;
    let endpoint_id = secret_key.public().to_string();

    let store = Arc::new(Store::open(&config.db_path)?);
    let drivers = Arc::new(DriverRegistry::default());
    let supervisor = Supervisor::new(endpoint_id, config.node_name.clone(), store, drivers)?;

    let net = NetNode::start(
        secret_key,
        config.net_mode,
        Arc::new(supervisor::SupervisorRpc(supervisor.clone())),
    )
    .await?;
    if config.net_mode == NetMode::N0 {
        net.wait_online(Duration::from_secs(3)).await;
    }
    supervisor.attach_net(net).await;

    let app = http::build_router(supervisor.clone());
    let listener = TcpListener::bind(config.bind_addr).await?;
    let local_addr = listener.local_addr()?;

    info!(
        addr = %local_addr,
        endpoint_id = %supervisor.node_id,
        db = %config.db_path.display(),
        "wisp daemon listening"
    );
    println!("wisp node '{}' online", supervisor.node_name);
    println!("  Iroh EndpointId : {}", supervisor.node_id);
    println!("  HTTP / Web UI   : http://{local_addr}/");

    axum::serve(listener, app).await?;
    Ok(())
}
