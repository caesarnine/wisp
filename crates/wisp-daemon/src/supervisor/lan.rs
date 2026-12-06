use super::*;

pub(crate) const MAX_LAN_PEERS: usize = 64;
pub(crate) const MAX_PENDING_LAN_PAIRS: usize = 32;

pub(crate) fn addr_json_matches_endpoint(addr_json: &str, expected_id: &str) -> bool {
    serde_json::from_str::<Value>(addr_json)
        .ok()
        .and_then(|v| v.get("id").and_then(Value::as_str).map(String::from))
        .map(|id| id == expected_id)
        .unwrap_or(false)
}

impl Supervisor {
    /// Start background UDP multicast LAN discovery so nearby Wisp machines appear automatically.
    pub fn start_lan_discovery(self: &Arc<Self>) {
        let sup_snap = Arc::clone(self);
        let snapshot: crate::network::LocalBeaconSnapshot = Arc::new(move || {
            let net = sup_snap.net.try_read().ok()?.clone()?;
            let addr_json = net.addr_json().ok()?;
            let port = sup_snap.http_port();
            let drivers_ready: Vec<String> = sup_snap
                .drivers
                .descriptors()
                .into_iter()
                .filter(|d| d.name != "mock" && d.health == DriverHealth::Ready)
                .map(|d| d.name)
                .collect();
            Some((
                sup_snap.node_id.clone(),
                sup_snap.node_name.clone(),
                addr_json,
                port,
                drivers_ready,
            ))
        });

        let sup_rx = Arc::clone(self);
        let on_discovered: crate::network::LanBeaconCallback = Arc::new(move |mut peer| {
            // Verify the announced EndpointAddr actually belongs to the claimed EndpointId.
            if !addr_json_matches_endpoint(&peer.addr_json, &peer.endpoint_id) {
                return;
            }
            let sup = Arc::clone(&sup_rx);
            tokio::spawn(async move {
                peer.already_paired = sup
                    .store
                    .is_peer_authorized(&peer.endpoint_id)
                    .unwrap_or(false);
                let is_new_or_changed = {
                    let cutoff = now_ms() - 15_000;
                    let mut map = sup.lan_peers.write().await;
                    map.retain(|_, p| p.last_seen_ms >= cutoff);
                    if !map.contains_key(&peer.endpoint_id) && map.len() >= MAX_LAN_PEERS {
                        return;
                    }
                    let changed = map
                        .get(&peer.endpoint_id)
                        .map(|old| {
                            old.node_name != peer.node_name
                                || old.already_paired != peer.already_paired
                                || old.lan_ip != peer.lan_ip
                        })
                        .unwrap_or(true);
                    map.insert(peer.endpoint_id.clone(), peer.clone());
                    changed
                };
                if is_new_or_changed {
                    let _ = sup.bus.send(WsServerMessage::LanPeerDiscovered { peer });
                }
            });
        });

        spawn_lan_discovery(snapshot, on_discovered, self.subscribe_shutdown());
    }

    pub async fn register_lan_peer(&self, peer: DiscoveredLanPeer) {
        if peer.endpoint_id == self.node_id
            || !addr_json_matches_endpoint(&peer.addr_json, &peer.endpoint_id)
        {
            return;
        }
        let mut map = self.lan_peers.write().await;
        if !map.contains_key(&peer.endpoint_id) && map.len() >= MAX_LAN_PEERS {
            return;
        }
        map.insert(peer.endpoint_id.clone(), peer);
    }

    pub async fn list_lan_peers(&self) -> Vec<DiscoveredLanPeer> {
        let cutoff = now_ms() - 15_000;
        let snapshot: Vec<DiscoveredLanPeer> = {
            let mut map = self.lan_peers.write().await;
            map.retain(|_, p| p.last_seen_ms >= cutoff);
            map.values().cloned().collect()
        };
        let mut out: Vec<DiscoveredLanPeer> = snapshot
            .into_iter()
            .map(|mut p| {
                p.already_paired = self
                    .store
                    .is_peer_authorized(&p.endpoint_id)
                    .unwrap_or(false);
                p
            })
            .collect();
        out.sort_by(|a, b| a.node_name.cmp(&b.node_name));
        out
    }

    pub async fn list_pending_lan_pairs(&self) -> Vec<PendingLanPairRequest> {
        let now = now_ms();
        let mut map = self.pending_lan_pairs.lock().await;
        map.retain(|_, v| v.request.expires_at_ms > now);
        let mut out: Vec<PendingLanPairRequest> =
            map.values().map(|v| v.request.clone()).collect();
        out.sort_by(|a, b| b.created_at_ms.cmp(&a.created_at_ms));
        out
    }

    /// Initiate zero-copy-paste LAN pairing with a discovered peer; returns a 6-digit SAS code.
    pub async fn propose_lan_pair(
        self: &Arc<Self>,
        target_endpoint_id: &str,
    ) -> Result<PendingLanPairRequest> {
        let discovered = self
            .lan_peers
            .read()
            .await
            .get(target_endpoint_id)
            .cloned()
            .ok_or_else(|| {
                anyhow!("LAN peer '{target_endpoint_id}' not found (expired or offline)")
            })?;
        if discovered.endpoint_id == self.node_id {
            bail!("cannot pair a node with itself");
        }
        if !addr_json_matches_endpoint(&discovered.addr_json, &discovered.endpoint_id) {
            bail!("discovered LAN peer address does not match its EndpointId");
        }
        let net = self
            .net
            .read()
            .await
            .clone()
            .ok_or_else(|| anyhow!("iroh networking not enabled"))?;

        let request_id = format!("lpr_{}", ulid::Ulid::new().to_string().to_lowercase());
        let map_key = format!("out:{request_id}");
        let nonce = format!("n_{}", ulid::Ulid::new().to_string().to_lowercase());
        let sas_code = derive_sas_code(&self.node_id, &discovered.endpoint_id, &nonce);
        let now = now_ms();
        let req = PendingLanPairRequest {
            request_id: request_id.clone(),
            remote_endpoint_id: discovered.endpoint_id.clone(),
            remote_name: discovered.node_name.clone(),
            sas_code: sas_code.clone(),
            direction: "outgoing".into(),
            created_at_ms: now,
            expires_at_ms: now + 5 * 60 * 1000,
        };

        {
            let mut map = self.pending_lan_pairs.lock().await;
            map.retain(|_, v| v.request.expires_at_ms > now);
            if map.len() >= MAX_PENDING_LAN_PAIRS {
                bail!("too many pending LAN pairing requests");
            }
            map.insert(
                map_key.clone(),
                StoredLanPair {
                    request: req.clone(),
                    nonce: nonce.clone(),
                    remote_addr_json: discovered.addr_json.clone(),
                    remote_drivers: Vec::new(),
                },
            );
        }

        let resp = net
            .call_addr(
                &discovered.addr_json,
                RpcRequest::LanPairPropose {
                    request_id: request_id.clone(),
                    nonce,
                    node_name: self.node_name.clone(),
                    addr_json: net.addr_json()?,
                    drivers: self.drivers.descriptors(),
                },
            )
            .await;

        match resp {
            Ok(RpcResponse::Ok) => Ok(req),
            Ok(RpcResponse::Error { message }) => {
                self.pending_lan_pairs.lock().await.remove(&map_key);
                bail!("LAN pair proposal rejected: {message}")
            }
            Err(err) => {
                self.pending_lan_pairs.lock().await.remove(&map_key);
                Err(err)
            }
            other => {
                self.pending_lan_pairs.lock().await.remove(&map_key);
                bail!("unexpected LAN pair proposal response: {other:?}")
            }
        }
    }

    /// Approve an incoming LAN pairing request (matching by `request_id` or 6-digit SAS code).
    pub async fn approve_lan_pair(self: &Arc<Self>, id_or_code: &str) -> Result<PeerInfo> {
        let raw = id_or_code.trim();
        let needle = raw.replace([' ', '-'], "");
        let stored = {
            let mut map = self.pending_lan_pairs.lock().await;
            let now = now_ms();
            map.retain(|_, v| v.request.expires_at_ms > now);
            let key = map
                .iter()
                .find(|(_, v)| {
                    v.request.direction == "incoming"
                        && (v.request.request_id == raw
                            || v.request.sas_code.replace([' ', '-'], "") == needle)
                })
                .map(|(k, _)| k.clone())
                .ok_or_else(|| anyhow!("no incoming LAN pairing request matching '{id_or_code}'"))?;
            map.remove(&key).unwrap()
        };

        let net = self
            .net
            .read()
            .await
            .clone()
            .ok_or_else(|| anyhow!("iroh networking not enabled"))?;

        // Call back the initiator to complete mutual authorization
        let resp = net
            .call_addr(
                &stored.remote_addr_json,
                RpcRequest::LanPairApprove {
                    request_id: stored.request.request_id.clone(),
                    nonce: stored.nonce,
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
                    label: node_name.clone(),
                    role,
                    is_local: false,
                    online: true,
                    addr_json: Some(addr_json),
                    drivers: if drivers.is_empty() {
                        stored.remote_drivers
                    } else {
                        drivers
                    },
                    last_seen_ms: Some(now_ms()),
                };
                self.store.upsert_peer(&peer)?;
                self.online_peers.write().await.insert(node_id.clone());
                let _ = self.bus.send(WsServerMessage::PeerUpdated {
                    peer: peer.clone(),
                });
                let _ = self.bus.send(WsServerMessage::LanPairResolved {
                    request_id: stored.request.request_id,
                    approved: true,
                    peer_label: Some(node_name),
                });
                self.ensure_peer_watcher(node_id).await;
                Ok(peer)
            }
            RpcResponse::Error { message } => bail!("initiator rejected LAN approval: {message}"),
            other => bail!("unexpected LanPairApprove response: {other:?}"),
        }
    }

    pub async fn decline_lan_pair(&self, request_id: &str) -> bool {
        let removed = {
            let mut map = self.pending_lan_pairs.lock().await;
            let key = map
                .iter()
                .find(|(_, v)| v.request.request_id == request_id)
                .map(|(k, _)| k.clone());
            key.and_then(|k| map.remove(&k)).is_some()
        };
        if removed {
            let _ = self.bus.send(WsServerMessage::LanPairResolved {
                request_id: request_id.to_string(),
                approved: false,
                peer_label: None,
            });
        }
        removed
    }
}
