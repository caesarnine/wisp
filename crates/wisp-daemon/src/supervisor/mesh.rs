use super::*;

// An authenticated peer answered. Its rejection must not turn into a
// background delivery later if the recipient broadens their inbox policy.
#[derive(Debug)]
pub(super) struct PeerRejected(String);
impl std::fmt::Display for PeerRejected {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for PeerRejected {}

impl Supervisor {
    // ── Peers & Pairing ──────────────────────────────────────────────────────

    pub async fn list_peers(&self) -> Result<Vec<PeerInfo>> {
        let addr_json = match self.net.read().await.as_ref() {
            Some(n) => n.addr_json().ok(),
            None => None,
        };
        let mut out = vec![PeerInfo {
            endpoint_id: self.node_id.clone(),
            label: self.node_name.clone(),
            role: PeerRole::Owner,
            is_local: true,
            online: true,
            addr_json,
            drivers: self.drivers.descriptors(),
            last_seen_ms: Some(now_ms()),
        }];

        let online: HashSet<EndpointId> = self.online_peers.read().await.clone();
        for mut p in self.store.list_peers()? {
            p.online = online.contains(&p.endpoint_id);
            out.push(p);
        }
        Ok(out)
    }

    pub async fn create_pairing_ticket(
        &self,
        role: PeerRole,
        ttl_secs: u64,
    ) -> Result<(String, PairingTicket)> {
        let net = self
            .net
            .read()
            .await
            .clone()
            .ok_or_else(|| anyhow!("iroh networking is not enabled on this supervisor"))?;
        // 256-bit cryptographically random pairing secret (base64url)
        let secret_bytes = iroh::SecretKey::generate().to_bytes();
        let token = format!("tok_{}", URL_SAFE_NO_PAD.encode(secret_bytes));
        let expires_at_ms = now_ms() + (ttl_secs as i64) * 1000;
        self.pairing_tokens
            .lock()
            .await
            .insert(token.clone(), (role, expires_at_ms));

        let ticket = PairingTicket {
            endpoint_id: self.node_id.clone(),
            node_name: self.node_name.clone(),
            addr_json: net.addr_json()?,
            token,
            role,
            expires_at_ms,
        };
        let encoded = ticket.encode()?;
        Ok((encoded, ticket))
    }

    /// Revoke a paired peer (daemon, browser client, or viewer), immediately severing any live
    /// inbound Iroh QUIC connections and broadcasting `PeerRemoved`.
    pub async fn revoke_peer(&self, endpoint_id: &str) -> Result<bool> {
        let target = endpoint_id.trim();
        if target.is_empty() || target == self.node_id {
            bail!("cannot revoke local node");
        }
        let resolved_id = match self.store.find_peer_by_name_or_id(target)? {
            Some(p) => p.endpoint_id,
            None => target.to_string(),
        };
        let deleted = self.store.delete_peer(&resolved_id)?;
        self.terminals.forget_peer(&resolved_id, false);
        self.online_peers.write().await.remove(&resolved_id);
        self.client_subscribers.lock().await.remove(&resolved_id);
        if let Some(net) = self.net.read().await.clone() {
            net.disconnect_peer(&resolved_id).await;
        }
        if deleted {
            let msg = WsServerMessage::PeerRemoved {
                endpoint_id: resolved_id,
            };
            let _ = self.bus.send(msg.clone());
            let _ = self.local_origin_bus.send(msg);
        }
        Ok(deleted)
    }

    pub(super) async fn mark_client_subscriber_connected(&self, endpoint_id: &str) {
        if self
            .store
            .get_peer_role(endpoint_id)
            .ok()
            .flatten()
            .is_some_and(|r| r.hosts_sessions())
        {
            return;
        }
        let mut counts = self.client_subscribers.lock().await;
        let entry = counts.entry(endpoint_id.to_string()).or_insert(0);
        *entry += 1;
        let became_online = *entry == 1;
        drop(counts);

        if became_online {
            self.online_peers
                .write()
                .await
                .insert(endpoint_id.to_string());
            if let Ok(Some(mut peer)) = self.store.get_peer(endpoint_id) {
                peer.online = true;
                peer.last_seen_ms = Some(now_ms());
                let _ = self.store.upsert_peer(&peer);
                let _ = self.bus.send(WsServerMessage::PeerUpdated { peer });
            }
        }
    }

    pub(super) async fn mark_client_subscriber_disconnected(&self, endpoint_id: &str) {
        let mut counts = self.client_subscribers.lock().await;
        let became_offline = if let Some(c) = counts.get_mut(endpoint_id) {
            *c = c.saturating_sub(1);
            if *c == 0 {
                counts.remove(endpoint_id);
                true
            } else {
                false
            }
        } else {
            false
        };
        drop(counts);

        if became_offline {
            if let Ok(Some(mut peer)) = self.store.get_peer(endpoint_id) {
                if !peer.role.hosts_sessions() {
                    self.online_peers.write().await.remove(endpoint_id);
                    peer.online = false;
                    peer.last_seen_ms = Some(now_ms());
                    let _ = self.store.upsert_peer(&peer);
                    let _ = self.bus.send(WsServerMessage::PeerUpdated { peer });
                }
            }
        }
    }

    pub async fn join_pairing_ticket(self: &Arc<Self>, raw_ticket: &str) -> Result<PeerInfo> {
        let ticket = PairingTicket::decode(raw_ticket).map_err(|e| anyhow!(e))?;
        if ticket.endpoint_id == self.node_id {
            bail!("cannot pair a node with itself");
        }
        if now_ms() > ticket.expires_at_ms {
            bail!("pairing ticket has expired");
        }
        let net = self
            .net
            .read()
            .await
            .clone()
            .ok_or_else(|| anyhow!("iroh networking is not enabled on this supervisor"))?;

        let resp = net
            .call_addr(
                &ticket.addr_json,
                RpcRequest::Pair {
                    token: ticket.token,
                    node_name: self.node_name.clone(),
                    addr_json: net.addr_json()?,
                    drivers: self.drivers.descriptors(),
                },
            )
            .await?;

        match resp {
            RpcResponse::Paired {
                node_id,
                node_name,
                role,
                addr_json,
                drivers,
            } => {
                let peer = PeerInfo {
                    endpoint_id: node_id.clone(),
                    label: node_name,
                    role,
                    is_local: false,
                    online: false,
                    addr_json: Some(addr_json),
                    drivers,
                    last_seen_ms: Some(now_ms()),
                };
                self.store.upsert_peer(&peer)?;
                let _ = self
                    .bus
                    .send(WsServerMessage::PeerUpdated { peer: peer.clone() });
                if peer.role.hosts_sessions() {
                    self.ensure_peer_watcher(node_id).await;
                }
                Ok(peer)
            }
            RpcResponse::Error { message } => bail!("pairing rejected: {message}"),
            other => bail!("unexpected pair response: {other:?}"),
        }
    }

    pub(super) async fn resolve_peer_query(&self, query: &str) -> Result<Option<PeerInfo>> {
        let query = query.trim();
        if query.is_empty() {
            bail!("empty machine name");
        }
        if query.eq_ignore_ascii_case("local") || query == self.node_id {
            return Ok(None);
        }
        let peers = self.store.list_peers()?;
        if let Some(p) = peers.iter().find(|p| p.endpoint_id == query) {
            return Ok(Some(p.clone()));
        }
        let local = query.eq_ignore_ascii_case(&self.node_name) || self.node_id.starts_with(query);
        let mut found = peers
            .into_iter()
            .filter(|p| p.label.eq_ignore_ascii_case(query) || p.endpoint_id.starts_with(query));
        let first = found.next();
        if found.next().is_some() || (local && first.is_some()) {
            bail!("ambiguous node '{query}', use its full ID");
        }
        if local {
            return Ok(None);
        }
        first
            .map(Some)
            .ok_or_else(|| anyhow!("unknown node/peer '{query}'"))
    }

    pub(super) async fn call_remote(&self, peer_id: &str, req: RpcRequest) -> Result<RpcResponse> {
        let net = self
            .net
            .read()
            .await
            .clone()
            .ok_or_else(|| anyhow!("iroh networking not enabled"))?;
        let peer = self
            .store
            .get_peer(peer_id)?
            .ok_or_else(|| anyhow!("peer {peer_id} not paired"))?;
        let resp = net
            .call_peer(&peer.endpoint_id, peer.addr_json.as_deref(), req)
            .await?;
        if let RpcResponse::Error { message } = resp {
            return Err(
                PeerRejected(format!("remote peer {} error: {message}", peer.label)).into(),
            );
        }
        Ok(resp)
    }

    pub(super) fn route_owner(&self, session_id: &str) -> Result<SessionOwner> {
        if let Some(local) = self.store.get_session(session_id)? {
            if local.summary.state != SessionState::Moved {
                return Ok(SessionOwner::Local);
            }
            if let Some((dir_owner, dir_gen)) = self.store.get_directory_owner(session_id)? {
                if dir_gen >= local.summary.generation && dir_owner != self.node_id {
                    return Ok(SessionOwner::Remote(dir_owner));
                }
            }
            if let Some(moved_to) = local.summary.moved_to_endpoint {
                if moved_to != self.node_id {
                    return Ok(SessionOwner::Remote(moved_to));
                }
            }
        }
        if let Some((owner, _gen)) = self.store.get_directory_owner(session_id)? {
            if owner == self.node_id {
                return Ok(SessionOwner::Local);
            }
            return Ok(SessionOwner::Remote(owner));
        }
        bail!("session {session_id} not found locally or in fleet directory")
    }

    // ── Background Peer Watcher & Outbox Retries ─────────────────────────────

    pub(super) async fn ensure_peer_watcher(self: &Arc<Self>, peer_id: EndpointId) {
        {
            let mut watched = self.watched_peers.lock().await;
            if !watched.insert(peer_id.clone()) {
                return;
            }
        }
        let sup = Arc::clone(self);
        tokio::spawn(async move {
            let mut shutdown = sup.subscribe_shutdown();
            let mut retry_secs = 3;
            loop {
                if *shutdown.borrow() {
                    break;
                }
                let Some(net) = sup.net.read().await.clone() else {
                    break;
                };
                let Ok(Some(mut peer)) = sup.store.get_peer(&peer_id) else {
                    sup.watched_peers.lock().await.remove(&peer_id);
                    break;
                };

                // Subscribe first so that updates racing the snapshot are buffered on the stream.
                let connect = async {
                    let stream = net
                        .open_subscription(&peer_id, peer.addr_json.as_deref())
                        .await?;
                    let status = net
                        .call_peer(&peer_id, peer.addr_json.as_deref(), RpcRequest::NodeStatus)
                        .await?;
                    Ok::<_, anyhow::Error>((stream, status))
                };
                let connected = tokio::select! {
                    _ = shutdown.changed() => break,
                    res = tokio::time::timeout(Duration::from_secs(15), connect) => res,
                };
                match connected {
                    Ok(Ok((mut stream, RpcResponse::NodeStatus { info, sessions }))) => {
                        if !sup.store.is_peer_authorized(&peer_id).unwrap_or(false) {
                            break;
                        }
                        retry_secs = 3;
                        peer.label = info.node_name;
                        peer.drivers = info.drivers;
                        peer.last_seen_ms = Some(now_ms());
                        peer.online = true;
                        let _ = sup.store.upsert_peer(&peer);
                        sup.online_peers.write().await.insert(peer_id.clone());
                        let _ = sup
                            .bus
                            .send(WsServerMessage::PeerUpdated { peer: peer.clone() });
                        for s in sessions {
                            if s.state != SessionState::Moved && s.owner_node == peer_id {
                                let _ = sup.store.upsert_directory_summary(&s);
                                let _ = sup.bus.send(WsServerMessage::SessionUpdated {
                                    session: s,
                                    work_changed: false,
                                });
                            }
                        }

                        loop {
                            let msg = tokio::select! {
                                _ = shutdown.changed() => break,
                                result = stream.next_message() => match result {
                                    Ok(msg) => msg,
                                    Err(_) => break,
                                },
                            };
                            match &msg {
                                WsServerMessage::SessionUpdated { session, .. } => {
                                    if session.owner_node != peer_id {
                                        continue;
                                    }
                                    if session.state != SessionState::Moved {
                                        let _ = sup.store.upsert_directory_summary(session);
                                    }
                                    let _ = sup.bus.send(msg);
                                }
                                WsServerMessage::SessionDeleted { session_id } => {
                                    if sup
                                        .store
                                        .forget_remote(session_id, &peer_id)
                                        .unwrap_or(false)
                                    {
                                        let _ = sup.bus.send(msg);
                                    }
                                }
                                WsServerMessage::DriversUpdated { drivers } => {
                                    if let Ok(Some(mut p)) = sup.store.get_peer(&peer_id) {
                                        p.drivers = drivers.clone();
                                        p.online = true;
                                        p.last_seen_ms = Some(now_ms());
                                        let _ = sup.store.upsert_peer(&p);
                                        let _ =
                                            sup.bus.send(WsServerMessage::PeerUpdated { peer: p });
                                    }
                                }
                                WsServerMessage::Event { event } => {
                                    if let EventKind::ToolCallOutput { call_id, .. } = &event.kind
                                        && call_id.starts_with("run_")
                                        && is_safe_id(call_id)
                                    {
                                        // A peer event is only a hint. Read the authenticated
                                        // receipt on that host before acting on a result.
                                        sup.notify_result(&peer_id, &event.thread_id, call_id);
                                    }
                                    let _ = sup.bus.send(msg);
                                }
                                _ => {}
                            }
                        }
                    }
                    _ => {
                        debug!(peer = %peer_id, "peer currently unreachable; will retry");
                    }
                }

                sup.online_peers.write().await.remove(&peer_id);
                if !sup.store.is_peer_authorized(&peer_id).unwrap_or(false) {
                    break;
                }
                peer.online = false;
                let _ = sup.bus.send(WsServerMessage::PeerUpdated { peer });
                tokio::select! {
                    _ = shutdown.changed() => break,
                    _ = tokio::time::sleep(Duration::from_secs(retry_secs)) => {}
                }
                retry_secs = (retry_secs * 2).min(30);
            }
            sup.watched_peers.lock().await.remove(&peer_id);
        });
    }

    pub(super) fn spawn_outbox_retry_loop(self: &Arc<Self>) {
        let sup = Arc::clone(self);
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(2));
            let mut shutdown = sup.subscribe_shutdown();
            loop {
                tokio::select! {
                    _ = shutdown.changed() => break,
                    _ = interval.tick() => {}
                }
                let now = now_ms();
                if sup.local_http_url().is_some() {
                    sup.resume_results();
                    if let Err(err) = sup.store.expire_reservations(now) {
                        warn!(?err, "could not reconcile queued assignments");
                    }
                }
                let Ok(due) = sup.store.list_due_outbox(now) else {
                    continue;
                };
                for item in due {
                    if now > item.expires_at_ms {
                        let _ = sup.store.mark_outbox_expired(&item.msg_id);
                        continue;
                    }
                    if item.target_endpoint == sup.node_id {
                        match sup.deliver_envelope(item.envelope).await {
                            Ok(()) => {
                                let _ = sup.store.mark_outbox_acked(&item.msg_id);
                            }
                            Err(err) => {
                                let _ = sup.store.fail_outbox(&item.msg_id, &err.to_string());
                            }
                        }
                        continue;
                    }
                    match sup
                        .call_remote(
                            &item.target_endpoint,
                            RpcRequest::DeliverEnvelope {
                                envelope: item.envelope,
                            },
                        )
                        .await
                    {
                        Ok(RpcResponse::Ok) => {
                            let _ = sup.store.mark_outbox_acked(&item.msg_id);
                        }
                        Err(err) if err.is::<PeerRejected>() => {
                            let _ = sup.store.fail_outbox(&item.msg_id, &err.to_string());
                        }
                        _ => {
                            let next_attempts = item.attempts + 1;
                            let backoff_ms = (2000i64 * (1i64 << next_attempts.min(5))).min(60_000);
                            let _ = sup.store.schedule_outbox_retry(
                                &item.msg_id,
                                next_attempts,
                                now + backoff_ms,
                            );
                        }
                    }
                }
            }
        });
    }
}
