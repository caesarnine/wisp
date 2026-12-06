pub mod http;
pub mod supervisor;

use anyhow::Result;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::net::TcpListener;
use tracing::info;
use wisp_drivers::DriverRegistry;
use wisp_store::Store;

pub use supervisor::Supervisor;

#[derive(Debug, Clone)]
pub struct DaemonConfig {
    pub bind_addr: SocketAddr,
    pub db_path: PathBuf,
    pub node_name: String,
    pub node_id: String,
}

impl DaemonConfig {
    pub fn default_with_bind(bind_addr: SocketAddr) -> Self {
        let home = std::env::var("HOME").unwrap_or_else(|_| ".".into());
        let db_path = PathBuf::from(home).join(".wisp").join("wisp.db");
        let node_name = std::env::var("HOSTNAME")
            .or_else(|_| std::env::var("USER"))
            .unwrap_or_else(|_| "local-node".into());
        let node_id = format!("nd_{}", ulid::Ulid::new().to_string().to_lowercase());
        Self {
            bind_addr,
            db_path,
            node_name,
            node_id,
        }
    }
}

pub async fn start_daemon(config: DaemonConfig) -> Result<(SocketAddr, Arc<Supervisor>)> {
    let store = Arc::new(Store::open(&config.db_path)?);
    let drivers = Arc::new(DriverRegistry::default());
    let supervisor = Supervisor::new(
        config.node_id,
        config.node_name,
        store,
        drivers,
    )?;

    let app = http::build_router(supervisor.clone());
    let listener = TcpListener::bind(config.bind_addr).await?;
    let local_addr = listener.local_addr()?;

    info!(addr = %local_addr, db = %config.db_path.display(), "wisp daemon listening");

    tokio::spawn(async move {
        if let Err(err) = axum::serve(listener, app).await {
            tracing::error!(?err, "axum server terminated with error");
        }
    });

    Ok((local_addr, supervisor))
}

pub async fn run_daemon_blocking(config: DaemonConfig) -> Result<()> {
    let store = Arc::new(Store::open(&config.db_path)?);
    let drivers = Arc::new(DriverRegistry::default());
    let supervisor = Supervisor::new(
        config.node_id,
        config.node_name,
        store,
        drivers,
    )?;

    let app = http::build_router(supervisor);
    let listener = TcpListener::bind(config.bind_addr).await?;
    let local_addr = listener.local_addr()?;

    info!(addr = %local_addr, db = %config.db_path.display(), "wisp daemon listening");
    println!("wisp daemon listening on http://{local_addr}");
    println!("Web UI available at      http://{local_addr}/");

    axum::serve(listener, app).await?;
    Ok(())
}
