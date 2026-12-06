use super::*;

impl Supervisor {
    /// Re-run live health & auth diagnostics on all drivers and broadcast the refreshed descriptors.
    pub async fn refresh_drivers(&self) -> Vec<DriverDescriptor> {
        let drivers = Arc::clone(&self.drivers);
        let refreshed = tokio::task::spawn_blocking(move || drivers.refresh_diagnostics())
            .await
            .unwrap_or_else(|_| self.drivers.descriptors());
        let _ = self.bus.send(WsServerMessage::DriversUpdated {
            drivers: refreshed.clone(),
        });
        if let Ok(peers) = self.list_peers().await {
            if let Some(local) = peers.into_iter().find(|p| p.is_local) {
                let _ = self.bus.send(WsServerMessage::PeerUpdated { peer: local });
            }
        }
        refreshed
    }

    /// Detect reachable non-loopback HTTP/HTTPS origins (Public URL, Tailscale, Wi-Fi/LAN) for QR pairing.
    pub async fn detect_reachable_origins(&self) -> Vec<ReachableOrigin> {
        let port = self.http_port();
        let pub_url = self.remote_auth().await.and_then(|a| a.public_url.clone());
        tokio::task::spawn_blocking(move || detect_reachable_origins(port, pub_url.as_deref()))
            .await
            .unwrap_or_default()
    }

    /// Return current Remote & Phone access auth status.
    /// Only runs origin detection / leaks LAN hostnames when `authenticated == true`.
    pub async fn remote_auth_status(&self, authenticated: bool) -> RemoteAuthStatus {
        let origins = if authenticated {
            self.detect_reachable_origins().await
        } else {
            Vec::new()
        };
        if let Some(auth) = self.remote_auth().await {
            let mut status = auth.status_with_origins(authenticated, origins);
            if !authenticated {
                status.paired_clients.clear();
            }
            status
        } else {
            RemoteAuthStatus {
                remote_access_enabled: false,
                require_auth_always: false,
                authenticated: true,
                bind_addr: "127.0.0.1:7420".into(),
                public_url: None,
                lan_listener_active: false,
                detected_origins: origins,
                paired_clients: Vec::new(),
            }
        }
    }

    pub fn emit_client_paired(&self, client: PairedClientInfo) {
        let _ = self.bus.send(WsServerMessage::ClientPaired { client });
    }

    /// Hot-bind authenticated HTTP/WS listeners on non-loopback LAN/Tailscale IPv4 interfaces
    /// without restarting the daemon or interrupting existing localhost WebSockets.
    pub async fn enable_remote_http_listeners(self: &Arc<Self>) -> Result<RemoteAuthStatus> {
        let Some(auth) = self.remote_auth().await else {
            bail!("remote auth not initialized");
        };
        if auth.is_non_loopback_bind() || auth.is_lan_listener_active() {
            return Ok(self.remote_auth_status(true).await);
        }
        let port = self.http_port();
        let ips = tokio::task::spawn_blocking(non_loopback_bind_ips)
            .await
            .unwrap_or_default();
        if ips.is_empty() {
            bail!("no active Wi-Fi/LAN or Tailscale IPv4 interface detected on this machine");
        }

        // Bind listeners outside the mutex so we never hold a lock across `.await` syscalls.
        let mut bound_listeners: Vec<(std::net::SocketAddr, TcpListener)> = Vec::new();
        let mut last_err: Option<anyhow::Error> = None;
        for ip in ips {
            let bind_addr = std::net::SocketAddr::new(ip, port);
            match TcpListener::bind(bind_addr).await {
                Ok(listener) => bound_listeners.push((bind_addr, listener)),
                Err(err) => {
                    warn!(addr = %bind_addr, ?err, "failed hot-binding interface");
                    last_err = Some(err.into());
                }
            }
        }

        if bound_listeners.is_empty() {
            if let Some(err) = last_err {
                return Err(err).context("binding LAN/Tailscale interface for phone access");
            }
            bail!("could not bind any LAN/Tailscale interface on port {port}");
        }

        let mut tasks = self.extra_http_listeners.lock().await;
        if auth.is_lan_listener_active() {
            // Another concurrent caller already bound the interfaces.
            drop(bound_listeners);
            drop(tasks);
            return Ok(self.remote_auth_status(true).await);
        }

        for (bind_addr, listener) in bound_listeners {
            let app = crate::http::build_router(Arc::clone(self));
            let mut shutdown_rx = self.subscribe_shutdown();
            info!(addr = %bind_addr, "hot-bound remote LAN/Tailscale listener for phone access");
            let handle = tokio::spawn(async move {
                let server = axum::serve(
                    listener,
                    app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
                )
                .with_graceful_shutdown(async move {
                    let _ = shutdown_rx.wait_for(|&v| v).await;
                });
                if let Err(err) = server.await {
                    warn!(?err, "hot-bound remote listener stopped");
                }
            });
            tasks.push(handle);
        }
        auth.set_lan_listener_active(true);
        drop(tasks);
        Ok(self.remote_auth_status(true).await)
    }

    pub async fn disable_remote_http_listeners(&self) -> Result<RemoteAuthStatus> {
        let mut tasks = self.extra_http_listeners.lock().await;
        for handle in tasks.drain(..) {
            handle.abort();
        }
        if let Some(auth) = self.remote_auth().await {
            auth.set_lan_listener_active(false);
        }
        Ok(self.remote_auth_status(true).await)
    }
}
