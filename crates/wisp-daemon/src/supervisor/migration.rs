use super::*;

impl Supervisor {
    /// Migrate either a locally-owned session or ask a remote owner peer to migrate it to `target_node_query`.
    pub async fn move_session_routed(
        self: &Arc<Self>,
        session_id: &str,
        target_node_query: &str,
        target_workspace_hint: Option<String>,
    ) -> Result<MigrationAck> {
        match self.route_owner(session_id)? {
            SessionOwner::Local => {
                self.move_session(session_id, target_node_query, target_workspace_hint)
                    .await
            }
            SessionOwner::Remote(owner_peer) => {
                let target_id = match self.resolve_peer_query(target_node_query).await? {
                    Some(peer) => peer.endpoint_id,
                    None => self.node_id.clone(),
                };
                if target_id == owner_peer {
                    bail!("session is already hosted on that node");
                }
                match self
                    .call_remote(
                        &owner_peer,
                        RpcRequest::RequestMove {
                            session_id: session_id.to_string(),
                            target_node: target_id,
                            target_workspace_hint,
                        },
                    )
                    .await?
                {
                    RpcResponse::Migrated { ack } => Ok(ack),
                    other => bail!("unexpected remote RequestMove response: {other:?}"),
                }
            }
        }
    }

    /// Hand off all active/cold local sessions on this node to a paired remote node (e.g., before closing a laptop).
    pub async fn drain_local_sessions(
        self: &Arc<Self>,
        target_node_query: &str,
        target_workspace_hint: Option<String>,
    ) -> Result<DrainReport> {
        let Some(target_peer) = self.resolve_peer_query(target_node_query).await? else {
            bail!("target node resolves to this same local node");
        };

        let candidates: Vec<SessionSummary> = self
            .store
            .list_sessions()?
            .into_iter()
            .filter(|s| s.state != SessionState::Moved)
            .collect();

        let mut moved = Vec::new();
        let mut failed = Vec::new();
        for s in candidates {
            match self
                .move_session(
                    &s.session_id,
                    &target_peer.endpoint_id,
                    target_workspace_hint.clone(),
                )
                .await
            {
                Ok(ack) => moved.push(ack),
                Err(err) => failed.push(DrainFailure {
                    session_id: s.session_id,
                    title: s.title,
                    error: err.to_string(),
                }),
            }
        }

        Ok(DrainReport {
            from_node: self.node_id.clone(),
            from_node_name: self.node_name.clone(),
            target_node: target_peer.endpoint_id,
            target_node_name: target_peer.label,
            moved,
            failed,
        })
    }

    pub async fn move_session(
        self: &Arc<Self>,
        session_id: &str,
        target_node_query: &str,
        target_workspace_hint: Option<String>,
    ) -> Result<MigrationAck> {
        let Some(target_peer) = self.resolve_peer_query(target_node_query).await? else {
            bail!("target node resolves to this same local node");
        };

        let lock = self.session_wake_lock(session_id).await;
        let _wake_guard = lock.lock().await;

        if let Some(handle) = self.actors.write().await.remove(session_id) {
            let _ = handle.shutdown().await;
        }
        self.cleanup_mcp_session(session_id).await;
        let _ = self.store.set_state(
            session_id,
            SessionState::Migrating,
            Some(format!("migrating_to_{}", target_peer.label)),
        );

        let (row, events, pending_inbox) = self.store.export_session_for_migration(session_id)?;
        let ws_path = PathBuf::from(&row.summary.workspace_path);
        let workspace_delta = if ws_path.exists() {
            self.pack_local_workspace(&ws_path).await.ok()
        } else {
            None
        };

        // Tier-1 native state export (lossless driver transcript/session teleport over `/wisp/blob/1`)
        let native_state = if let Some(ref native_id) = row.summary.native_session_id {
            if let Some(driver) = self.drivers.get(&row.summary.driver) {
                match driver.export_native_state(native_id, &ws_path).await {
                    Ok(Some(bytes)) => match self.blobs.put_bytes(&bytes) {
                        Ok(meta) => Some(NativeStateRef {
                            source_node: self.node_id.clone(),
                            driver: row.summary.driver.clone(),
                            native_id: native_id.clone(),
                            old_workspace: row.summary.workspace_path.clone(),
                            blob_hash: meta.hash,
                            bytes: meta.bytes,
                        }),
                        Err(err) => {
                            warn!(session_id, ?err, "failed storing Tier-1 native state blob");
                            None
                        }
                    },
                    Ok(None) => None,
                    Err(err) => {
                        warn!(session_id, ?err, "Tier-1 native export failed; falling back to Tier-2");
                        None
                    }
                }
            } else {
                None
            }
        } else {
            None
        };

        let bundle = MigrationBundle {
            from_node: self.node_id.clone(),
            from_node_name: self.node_name.clone(),
            session: self.tag_local(row.summary.clone()),
            policy: row.policy,
            events,
            pending_inbox,
            target_workspace_hint,
            workspace_delta,
            native_state,
        };

        let resp = match self
            .call_remote(&target_peer.endpoint_id, RpcRequest::MigrateSession { bundle })
            .await
        {
            Ok(r) => r,
            Err(err) => {
                let _ = self.store.set_state(
                    session_id,
                    SessionState::Cold,
                    Some("migration_aborted".into()),
                );
                return Err(err);
            }
        };

        let ack = match resp {
            RpcResponse::Migrated { ack } => ack,
            other => {
                let _ = self.store.set_state(
                    session_id,
                    SessionState::Cold,
                    Some("migration_aborted".into()),
                );
                bail!("unexpected MigrateSession response: {other:?}");
            }
        };

        let mut moved_summary = self.store.tombstone_moved_session(
            session_id,
            &ack.target_node,
            ack.new_generation,
        )?;
        moved_summary.state = SessionState::Cold;
        moved_summary.owner_node = ack.target_node.clone();
        moved_summary.owner_name = ack.target_node_name.clone();
        moved_summary.last_seq = ack.last_seq;
        moved_summary.moved_to_endpoint = None;
        self.emit_summary_only(moved_summary, false);

        drop(_wake_guard);
        self.wake_locks.lock().await.remove(session_id);

        Ok(ack)
    }

    pub(super) async fn accept_migrated_session(
        self: &Arc<Self>,
        bundle: MigrationBundle,
    ) -> Result<MigrationAck> {
        if !is_safe_id(&bundle.session.session_id) {
            bail!("invalid session_id '{}' in migration bundle", bundle.session.session_id);
        }
        let base_hint = match &bundle.target_workspace_hint {
            Some(hint) if !hint.trim().is_empty() => Some(resolve_workspace_path(hint)),
            _ => {
                let orig = PathBuf::from(&bundle.session.workspace_path);
                if orig.exists() { Some(orig) } else { None }
            }
        };

        let resolved_ws = if let Some(ref delta) = bundle.workspace_delta {
            let subdir = format!(
                "mig_{}_g{}",
                bundle.session.session_id,
                bundle.session.generation + 1
            );
            match self
                .materialize_incoming_delta(delta, &subdir, base_hint.as_deref())
                .await
            {
                Ok(mat) => mat.path,
                Err(err) => {
                    warn!(?err, "workspace delta transfer failed during migration; falling back to path");
                    base_hint
                        .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")))
                }
            }
        } else {
            base_hint
                .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")))
        };

        let resolved_ws_str = resolved_ws.display().to_string();

        // Attempt Tier-1 native state teleport (fetch blob over `/wisp/blob/1` & remap paths)
        let mut imported_native_id: Option<String> = None;
        let mut tier1_note: Option<String> = None;
        if let Some(ref ns) = bundle.native_state {
            if let Some(driver) = self.drivers.get(&ns.driver) {
                match self.read_blob_bytes(&ns.blob_hash, Some(&ns.source_node)).await {
                    Ok(bytes) => {
                        match driver
                            .import_native_state(&bytes, Path::new(&ns.old_workspace), &resolved_ws)
                            .await
                        {
                            Ok(new_native_id) => {
                                info!(
                                    session_id = %bundle.session.session_id,
                                    driver = %ns.driver,
                                    native_id = %new_native_id,
                                    "Tier-1 native state teleported over Iroh"
                                );
                                tier1_note = Some(format!(
                                    "Tier-1 native state teleported ({} · blake3:{} · native session restored).",
                                    ns.driver,
                                    &ns.blob_hash[..ns.blob_hash.len().min(12)]
                                ));
                                imported_native_id = Some(new_native_id);
                            }
                            Err(err) => {
                                warn!(?err, "Tier-1 import failed; using Tier-2 checkpoint fallback");
                                tier1_note = Some(format!(
                                    "Tier-1 import fell back to Tier-2 checkpoint ({err})."
                                ));
                            }
                        }
                    }
                    Err(err) => {
                        warn!(?err, "fetching Tier-1 native state blob failed; using Tier-2 fallback");
                    }
                }
            }
        }

        let (ack, summary, emitted) = self.store.import_migrated_session(
            &bundle,
            &self.node_id,
            &self.node_name,
            &resolved_ws_str,
            imported_native_id.as_deref(),
            tier1_note.as_deref(),
        )?;
        let _ = self.store.upsert_directory_summary(&summary);
        for ev in emitted {
            let msg = WsServerMessage::Event { event: ev };
            let _ = self.bus.send(msg.clone());
            let _ = self.local_origin_bus.send(msg);
        }
        let sum_msg = WsServerMessage::SessionUpdated {
            session: summary.clone(),
        };
        let _ = self.bus.send(sum_msg.clone());
        let _ = self.local_origin_bus.send(sum_msg);

        let sup_drain = Arc::clone(self);
        let sid = summary.session_id.clone();
        tokio::spawn(async move {
            let _ = sup_drain.drain_inbox(&sid).await;
        });

        Ok(ack)
    }

}
