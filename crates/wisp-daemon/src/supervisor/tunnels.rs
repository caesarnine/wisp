use super::*;
use std::sync::atomic::{AtomicI64, AtomicU64};
use tokio::task::JoinSet;

/// Connection metadata only. Never inspect the TCP payload.
#[derive(Default)]
pub(super) struct ForwardActivity {
    pub connections: AtomicU64,
    pub last_connected_ms: AtomicI64,
    pub last_failed_ms: AtomicI64,
}

#[derive(Clone)]
pub(super) enum ForwardTarget {
    Loopback(u16),
    Port(PeerInfo, u16),
    Service(PeerInfo, String),
}

impl ForwardTarget {
    async fn forward(
        &self,
        sup: &Supervisor,
        mut inbound: TcpStream,
        activity: &ForwardActivity,
    ) -> Result<()> {
        if let Self::Loopback(port) = self {
            sup.check_loopback_port(*port).await?;
            let mut outbound = TcpStream::connect(("127.0.0.1", *port)).await?;
            let _ = tokio::io::copy_bidirectional(&mut inbound, &mut outbound).await;
            return Ok(());
        }
        let net = sup
            .net
            .read()
            .await
            .clone()
            .context("Iroh networking unavailable")?;
        let connect = async {
            match self {
                Self::Loopback(_) => unreachable!(),
                Self::Port(peer, port) => {
                    net.open_tunnel_stream(&peer.endpoint_id, peer.addr_json.as_deref(), *port)
                        .await
                }
                Self::Service(peer, name) => {
                    net.open_service_stream(&peer.endpoint_id, peer.addr_json.as_deref(), name)
                        .await
                }
            }
        };
        let (mut send, mut recv) = tokio::time::timeout(Duration::from_secs(12), connect).await??;
        activity.connections.fetch_add(1, Ordering::Relaxed);
        activity
            .last_connected_ms
            .store(now_ms(), Ordering::Relaxed);
        let (mut tcp_r, mut tcp_w) = inbound.into_split();
        let tcp_to_quic = async {
            let _ = tokio::io::copy(&mut tcp_r, &mut send).await;
            let _ = send.finish();
        };
        let quic_to_tcp = async {
            let _ = tokio::io::copy(&mut recv, &mut tcp_w).await;
            let _ = tcp_w.shutdown().await;
        };
        tokio::join!(tcp_to_quic, quic_to_tcp);
        Ok(())
    }
}

impl Supervisor {
    // ── Remote Port Tunnels & Previews (`/wisp/tunnel/1`) ────────────────────

    pub fn expose_session_port(
        &self,
        session_id: &str,
        port: u16,
        label: Option<String>,
    ) -> Result<EventRecord> {
        let (ev, sum) = self.store.append_event(
            session_id,
            EventKind::PortExposed {
                port,
                label,
                protocol: "http".into(),
            },
            None,
        )?;
        self.emit_local(ev.clone(), sum);
        Ok(ev)
    }

    pub async fn list_tunnels(&self) -> Vec<PortTunnelInfo> {
        let mut out: Vec<PortTunnelInfo> = self
            .tunnels
            .read()
            .await
            .values()
            .map(|t| t.info.clone())
            .collect();
        out.sort_by(|a, b| b.created_at_ms.cmp(&a.created_at_ms));
        out
    }

    pub async fn close_tunnel(&self, tunnel_id: &str) -> Result<bool> {
        if let Some(active) = self.tunnels.write().await.remove(tunnel_id) {
            active.task.abort();
            let _ = active.task.await;
            return Ok(true);
        }
        Ok(false)
    }

    /// Open (or reuse) a local loopback TCP forwarder (`127.0.0.1:<local_port>`) that tunnels
    /// traffic to `127.0.0.1:<remote_port>` on the specified local or paired remote Iroh node.
    pub async fn open_port_tunnel(
        self: &Arc<Self>,
        target_node_query: Option<&str>,
        remote_port: u16,
        desired_local_port: Option<u16>,
        label: Option<String>,
    ) -> Result<PortTunnelInfo> {
        if remote_port == 0 {
            bail!("remote_port must be 1..=65535");
        }

        let target_peer = match target_node_query.map(str::trim).filter(|s| !s.is_empty()) {
            Some(q) => self.resolve_peer_query(q).await?,
            None => None,
        };

        let (target_node_id, target_node_name, target) = match target_peer {
            Some(peer) => (
                peer.endpoint_id.clone(),
                peer.label.clone(),
                ForwardTarget::Port(peer, remote_port),
            ),
            None => {
                self.check_loopback_port(remote_port).await?;
                (
                    self.node_id.clone(),
                    self.node_name.clone(),
                    ForwardTarget::Loopback(remote_port),
                )
            }
        };

        // Serialize check-and-open so concurrent /preview/ requests never bind duplicate listeners.
        let _open_guard = self.tunnel_open_lock.lock().await;

        // Reuse an existing tunnel for the same (node, remote_port) if no conflicting local port was requested.
        {
            let guard = self.tunnels.read().await;
            if let Some(existing) = guard.values().find(|t| {
                t.info.node_id == target_node_id
                    && t.info.remote_port == remote_port
                    && desired_local_port
                        .map(|p| p == 0 || p == t.info.local_port)
                        .unwrap_or(true)
            }) {
                return Ok(existing.info.clone());
            }
        }

        let bind_port = desired_local_port.unwrap_or(0);
        let listener = TcpListener::bind(("127.0.0.1", bind_port))
            .await
            .with_context(|| format!("binding local tunnel port 127.0.0.1:{bind_port}"))?;
        let local_port = listener.local_addr()?.port();
        self.portals.check_listener_port(local_port)?;
        let tunnel_id = format!("tun_{}", ulid::Ulid::new().to_string().to_lowercase());
        let info = PortTunnelInfo {
            tunnel_id: tunnel_id.clone(),
            node_id: target_node_id.clone(),
            node_name: target_node_name.clone(),
            remote_port,
            local_port,
            local_url: format!("http://127.0.0.1:{local_port}/"),
            preview_path: format!("/preview/{target_node_id}/{remote_port}/"),
            label,
            created_at_ms: now_ms(),
        };

        let task = self.spawn_forwarder(listener, target, Arc::default());

        self.tunnels.write().await.insert(
            tunnel_id,
            ActiveTunnel {
                info: info.clone(),
                task,
            },
        );
        Ok(info)
    }

    /// A listener owns its streams. Cancelling the listener drops the JoinSet
    /// and closes existing clients, including long-lived database pools.
    pub(super) fn spawn_forwarder(
        self: &Arc<Self>,
        listener: TcpListener,
        target: ForwardTarget,
        activity: Arc<ForwardActivity>,
    ) -> JoinHandle<()> {
        let sup = Arc::downgrade(self);
        let mut shutdown = self.subscribe_shutdown();
        tokio::spawn(async move {
            let mut streams = JoinSet::new();
            loop {
                let inbound = tokio::select! {
                    _ = shutdown.changed() => break,
                    Some(_) = streams.join_next(), if !streams.is_empty() => continue,
                    res = listener.accept(), if streams.len() < 256 => match res {
                        Ok((stream, _)) => stream,
                        Err(_) => break,
                    }
                };
                let Some(sup) = sup.upgrade() else { break };
                let target = target.clone();
                let activity = activity.clone();
                streams.spawn(async move {
                    if let Err(err) = target.forward(&sup, inbound, &activity).await {
                        activity.last_failed_ms.store(now_ms(), Ordering::Relaxed);
                        debug!(?err, "tunnel connection failed");
                    }
                });
            }
        })
    }

    // ── Interactive Session PTY (Local + Remote over `/wisp/pty/1`, Pillar 3) ─

    pub async fn open_local_pty(
        &self,
        session_id: &str,
        cols: u16,
        rows: u16,
    ) -> Result<(mpsc::Sender<PtyFrame>, mpsc::Receiver<PtyFrame>)> {
        self.attach_terminal(&self.node_id, session_id, None, cols, rows, false)
            .await
    }

    pub async fn open_session_pty(
        self: &Arc<Self>,
        session_id: &str,
        cols: u16,
        rows: u16,
    ) -> Result<(mpsc::Sender<PtyFrame>, mpsc::Receiver<PtyFrame>)> {
        self.attach_session_pty(session_id, None, cols, rows, false)
            .await
    }

    pub async fn attach_session_pty(
        self: &Arc<Self>,
        session_id: &str,
        terminal_id: Option<String>,
        cols: u16,
        rows: u16,
        take_control: bool,
    ) -> Result<(mpsc::Sender<PtyFrame>, mpsc::Receiver<PtyFrame>)> {
        match self.route_owner(session_id)? {
            SessionOwner::Local => {
                self.attach_terminal(
                    &self.node_id,
                    session_id,
                    terminal_id.as_deref(),
                    cols,
                    rows,
                    take_control,
                )
                .await
            }
            SessionOwner::Remote(peer_id) => {
                let net = self
                    .net
                    .read()
                    .await
                    .clone()
                    .ok_or_else(|| anyhow!("iroh networking not enabled for remote PTY"))?;
                let peer = self
                    .store
                    .get_peer(&peer_id)?
                    .ok_or_else(|| anyhow!("peer '{peer_id}' not found"))?;
                net.open_remote_pty_req(
                    &peer.endpoint_id,
                    peer.addr_json.as_deref(),
                    wisp_proto::wire::PtyOpenRequest {
                        session_id: session_id.into(),
                        terminal_id,
                        take_control,
                        cols,
                        rows,
                        setup_driver: None,
                        setup_action: None,
                    },
                )
                .await
            }
        }
    }
}
