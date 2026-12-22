use super::*;
use wisp_proto::wire::PtyOpenRequest;

impl Supervisor {
    // ── Remote Port Tunnels & Previews (`/wisp/tunnel/1`) ────────────────────

    pub(super) async fn check_loopback_port(&self, port: u16) -> Result<()> {
        if port == 0
            || port == self.http_port()
            || self
                .tunnels
                .read()
                .await
                .values()
                .any(|t| t.info.local_port == port)
        {
            bail!("This port is reserved by Wisp");
        }
        Ok(())
    }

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

        let (target_node_id, target_node_name, peer_addr_json, is_remote) = match target_peer {
            Some(peer) => (peer.endpoint_id, peer.label, peer.addr_json, true),
            None => (self.node_id.clone(), self.node_name.clone(), None, false),
        };

        if !is_remote {
            self.check_loopback_port(remote_port).await?;
        }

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

        let sup = Arc::clone(self);
        let tid_log = tunnel_id.clone();
        let mut shutdown = self.subscribe_shutdown();
        let task = tokio::spawn(async move {
            loop {
                let inbound = tokio::select! {
                    _ = shutdown.changed() => break,
                    res = listener.accept() => match res {
                        Ok((stream, _)) => stream,
                        Err(_) => break,
                    }
                };
                let sup_conn = Arc::clone(&sup);
                let target_id = target_node_id.clone();
                let addr_json = peer_addr_json.clone();
                let tid = tid_log.clone();
                tokio::spawn(async move {
                    if !is_remote {
                        let Ok(outbound) = TcpStream::connect(("127.0.0.1", remote_port)).await
                        else {
                            return;
                        };
                        let (mut r1, mut w1) = inbound.into_split();
                        let (mut r2, mut w2) = outbound.into_split();
                        let c1 = async {
                            let _ = tokio::io::copy(&mut r1, &mut w2).await;
                            let _ = w2.shutdown().await;
                        };
                        let c2 = async {
                            let _ = tokio::io::copy(&mut r2, &mut w1).await;
                            let _ = w1.shutdown().await;
                        };
                        tokio::join!(c1, c2);
                        return;
                    }

                    let Some(net) = sup_conn.net.read().await.clone() else {
                        return;
                    };
                    match net
                        .open_tunnel_stream(&target_id, addr_json.as_deref(), remote_port)
                        .await
                    {
                        Ok((mut send, mut recv)) => {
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
                        }
                        Err(err) => {
                            debug!(tunnel = %tid, remote_port, ?err, "iroh tunnel stream failed");
                        }
                    }
                });
            }
        });

        self.tunnels
            .write()
            .await
            .insert(tunnel_id, ActiveTunnel { info: info.clone(), task });
        Ok(info)
    }

    // ── Interactive Session PTY (Local + Remote over `/wisp/pty/1`, Pillar 3) ─

    pub async fn open_local_pty(
        &self,
        session_id: &str,
        cols: u16,
        rows: u16,
    ) -> Result<(mpsc::Sender<PtyFrame>, mpsc::Receiver<PtyFrame>)> {
        self.attach_terminal(
            &self.node_id,
            &PtyOpenRequest {
                session_id: session_id.into(),
                cols,
                rows,
                ..Default::default()
            },
        )
        .await
    }

    pub async fn open_session_pty(
        self: &Arc<Self>,
        session_id: &str,
        cols: u16,
        rows: u16,
    ) -> Result<(mpsc::Sender<PtyFrame>, mpsc::Receiver<PtyFrame>)> {
        self.attach_session_pty(
            PtyOpenRequest {
                session_id: session_id.into(),
                cols,
                rows,
                ..Default::default()
            },
            None,
        )
        .await
    }

    pub async fn attach_session_pty(
        self: &Arc<Self>,
        request: PtyOpenRequest,
        node_id: Option<String>,
    ) -> Result<(mpsc::Sender<PtyFrame>, mpsc::Receiver<PtyFrame>)> {
        let owner = if request.session_id.starts_with("ws_") {
            match node_id {
                Some(node) if node != self.node_id => SessionOwner::Remote(node),
                _ => SessionOwner::Local,
            }
        } else {
            self.route_owner(&request.session_id)?
        };
        match owner {
            SessionOwner::Local => self.attach_terminal(&self.node_id, &request).await,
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
                net.open_remote_pty_req(&peer.endpoint_id, peer.addr_json.as_deref(), request)
                    .await
            }
        }
    }
}
