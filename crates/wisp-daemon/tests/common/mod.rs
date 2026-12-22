use anyhow::Result;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use wisp_daemon::{DaemonConfig, Supervisor, start_daemon_with_drivers};
use wisp_drivers::DriverRegistry;
use wisp_net::NetMode;

pub struct TempDirGuard(PathBuf);

impl TempDirGuard {
    pub fn new(prefix: &str) -> Result<Self> {
        let dir = std::env::temp_dir().join(format!(
            "wisp_test_{prefix}_{}",
            ulid::Ulid::new().to_string().to_lowercase()
        ));
        std::fs::create_dir_all(&dir)?;
        Ok(Self(dir))
    }

    pub fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

pub async fn spawn_test_node(
    name: &str,
    root: &Path,
    auth_token: Option<String>,
    require_auth_always: bool,
) -> Result<(String, Arc<Supervisor>)> {
    spawn_node_with_registry(
        name,
        root,
        auth_token,
        require_auth_always,
        DriverRegistry::default(),
    )
    .await
}

pub async fn spawn_node_with_registry(
    name: &str,
    root: &Path,
    auth_token: Option<String>,
    require_auth_always: bool,
    drivers: DriverRegistry,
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
    let (addr, sup) = start_daemon_with_drivers(cfg, Arc::new(drivers)).await?;
    Ok((format!("http://{addr}"), sup))
}
