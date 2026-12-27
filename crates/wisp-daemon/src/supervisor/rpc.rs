use super::*;
use crate::supervisor::lan::{MAX_PENDING_LAN_PAIRS, addr_json_matches_endpoint};

pub struct SupervisorRpc(pub Arc<Supervisor>);

#[async_trait]
impl RpcHandler for SupervisorRpc {
    async fn check_loopback_port(&self, port: u16) -> Result<()> {
        self.0.check_loopback_port(port).await
    }

    async fn peer_access(&self, id: &str) -> wisp_proto::work::PeerAccess {
        self.0
            .access(id)
            .unwrap_or_else(|_| wisp_proto::work::PeerAccess {
                workspace: false,
                terminal: false,
                tunnel: false,
                ..Default::default()
            })
    }

    async fn authorize_subscriber(&self, remote_id: &str) -> bool {
        self.0.store.is_peer_authorized(remote_id).unwrap_or(false)
    }

    async fn authorize_peer_role(&self, remote_id: &str) -> Option<PeerRole> {
        self.0.store.get_peer_role(remote_id).ok().flatten()
    }

    async fn on_subscriber_connected(&self, remote_id: &str) {
        self.0.mark_client_subscriber_connected(remote_id).await;
    }

    async fn on_subscriber_disconnected(&self, remote_id: &str) {
        self.0.mark_client_subscriber_disconnected(remote_id).await;
    }

    fn subscribe_local_bus(&self) -> broadcast::Receiver<WsServerMessage> {
        self.0.local_origin_bus.subscribe()
    }

    async fn open_local_pty(
        &self,
        actor: &str,
        req: &wisp_proto::wire::PtyOpenRequest,
    ) -> Result<(mpsc::Sender<PtyFrame>, mpsc::Receiver<PtyFrame>)> {
        self.0.attach_terminal(actor, req).await
    }

    async fn open_local_setup_pty(
        &self,
        remote_id: &str,
        driver: &str,
        action: &str,
        cols: u16,
        rows: u16,
    ) -> Result<(mpsc::Sender<PtyFrame>, mpsc::Receiver<PtyFrame>)> {
        self.0
            .open_local_setup_pty_for_peer(remote_id, driver, action, cols, rows)
            .await
    }

    async fn handle_rpc(&self, remote_id: String, req: RpcRequest) -> RpcResponse {
        match self.dispatch_rpc(remote_id, req).await {
            Ok(resp) => resp,
            Err(err) => RpcResponse::Error {
                message: err.to_string(),
            },
        }
    }
}

impl SupervisorRpc {
    async fn dispatch_rpc(&self, remote_id: String, req: RpcRequest) -> Result<RpcResponse> {
        let sup = &self.0;

        // Pre-pairing endpoints (allowed before the remote EndpointId is in `peers`)
        match req {
            RpcRequest::Pair {
                token,
                node_name,
                addr_json,
                drivers,
            } => {
                // Sliding-window rate limit against brute-force pairing probes (max 5 failed attempts / 60s).
                let now = now_ms();
                {
                    let mut attempts = sup.failed_pair_attempts.lock().await;
                    attempts.retain(|&ts| now - ts < 60_000);
                    if attempts.len() >= 5 {
                        bail!("too many failed pairing attempts; retry in 60 seconds");
                    }
                }
                let Some((role, expires_at)) = sup.pairing_tokens.lock().await.remove(&token)
                else {
                    sup.failed_pair_attempts.lock().await.push(now);
                    bail!("invalid or already used pairing token");
                };
                if now > expires_at {
                    sup.failed_pair_attempts.lock().await.push(now);
                    bail!("pairing token expired");
                }
                let clean_addr = if addr_json.trim().is_empty() {
                    None
                } else {
                    Some(addr_json)
                };
                let peer = PeerInfo {
                    endpoint_id: remote_id.clone(),
                    label: node_name,
                    role,
                    is_local: false,
                    online: false,
                    addr_json: clean_addr,
                    drivers,
                    last_seen_ms: Some(now),
                };
                sup.store.upsert_peer(&peer)?;
                let _ = sup
                    .bus
                    .send(WsServerMessage::PeerUpdated { peer: peer.clone() });
                // Only actively poll & subscribe to daemon peers that host sessions.
                if peer.role.hosts_sessions() {
                    sup.ensure_peer_watcher(remote_id).await;
                }

                let our_addr = sup
                    .net
                    .read()
                    .await
                    .as_ref()
                    .and_then(|n| n.addr_json().ok())
                    .unwrap_or_default();
                return Ok(RpcResponse::Paired {
                    node_id: sup.node_id.clone(),
                    node_name: sup.node_name.clone(),
                    role: PeerRole::Owner,
                    addr_json: our_addr,
                    drivers: sup.drivers.descriptors(),
                });
            }
            RpcRequest::LanPairPropose {
                request_id,
                nonce,
                node_name,
                addr_json,
                drivers,
            } => {
                if !is_safe_id(&request_id) || nonce.is_empty() || nonce.len() > 128 {
                    bail!("invalid LAN pairing request parameters");
                }
                if !addr_json_matches_endpoint(&addr_json, &remote_id) {
                    bail!("LAN pair address does not match sender EndpointId");
                }
                let sas_code = derive_sas_code(&sup.node_id, &remote_id, &nonce);
                let now = now_ms();
                let pending_req = PendingLanPairRequest {
                    request_id: request_id.clone(),
                    remote_endpoint_id: remote_id.clone(),
                    remote_name: node_name.clone(),
                    sas_code: sas_code.clone(),
                    direction: "incoming".into(),
                    created_at_ms: now,
                    expires_at_ms: now + 5 * 60 * 1000,
                };
                let map_key = format!("in:{remote_id}:{request_id}");
                {
                    let mut map = sup.pending_lan_pairs.lock().await;
                    map.retain(|_, v| v.request.expires_at_ms > now);
                    if !map.contains_key(&map_key) && map.len() >= MAX_PENDING_LAN_PAIRS {
                        bail!("too many pending LAN pairing requests");
                    }
                    map.insert(
                        map_key,
                        StoredLanPair {
                            request: pending_req.clone(),
                            nonce,
                            remote_addr_json: addr_json,
                            remote_drivers: drivers,
                        },
                    );
                }
                info!(
                    from = %node_name,
                    sas_code = %sas_code,
                    "incoming LAN pairing request — approve in Web UI or run `wisp pair --approve {}`",
                    sas_code.replace(' ', "")
                );
                let _ = sup.bus.send(WsServerMessage::LanPairRequested {
                    request: pending_req,
                });
                return Ok(RpcResponse::Ok);
            }
            RpcRequest::LanPairApprove {
                request_id,
                nonce,
                node_name,
                addr_json,
                drivers,
            } => {
                let map_key = format!("out:{request_id}");
                let matched = {
                    let mut map = sup.pending_lan_pairs.lock().await;
                    let now = now_ms();
                    map.retain(|_, v| v.request.expires_at_ms > now);
                    let ok = map
                        .get(&map_key)
                        .map(|s| {
                            s.request.direction == "outgoing"
                                && s.request.remote_endpoint_id == remote_id
                                && s.nonce == nonce
                        })
                        .unwrap_or(false);
                    if ok { map.remove(&map_key) } else { None }
                };
                if matched.is_none() {
                    bail!("no matching outgoing LAN pairing request (expired or invalid nonce)");
                }
                let peer = PeerInfo {
                    endpoint_id: remote_id.clone(),
                    label: node_name.clone(),
                    role: PeerRole::Owner,
                    is_local: false,
                    online: false,
                    addr_json: Some(addr_json),
                    drivers,
                    last_seen_ms: Some(now_ms()),
                };
                sup.store.upsert_peer(&peer)?;
                let _ = sup.bus.send(WsServerMessage::PeerUpdated { peer });
                let _ = sup.bus.send(WsServerMessage::LanPairResolved {
                    request_id,
                    approved: true,
                    peer_label: Some(node_name),
                });
                sup.ensure_peer_watcher(remote_id).await;

                let our_addr = sup
                    .net
                    .read()
                    .await
                    .as_ref()
                    .and_then(|n| n.addr_json().ok())
                    .unwrap_or_default();
                return Ok(RpcResponse::Paired {
                    node_id: sup.node_id.clone(),
                    node_name: sup.node_name.clone(),
                    role: PeerRole::Owner,
                    addr_json: our_addr,
                    drivers: sup.drivers.descriptors(),
                });
            }
            other => {
                // All remaining RPCs require the remote peer to be in our authorized peer table.
                let Some(role) = sup.store.get_peer_role(&remote_id)? else {
                    bail!(
                        "unauthorized peer '{remote_id}' (pair first via `wisp pair` / `wisp join`)"
                    );
                };
                if other.is_mutating() && !role.can_mutate() {
                    bail!(
                        "peer '{remote_id}' has read-only viewer role and cannot perform mutating operations"
                    );
                }
                if !sup.access(&remote_id)?.permits(&other) {
                    bail!("operation denied by the destination machine's policy");
                }

                match other {
                    RpcRequest::SpawnSession {
                        ref policy,
                        ref parent_session_id,
                        ref initial_prompt,
                        ..
                    } if policy.opening_message.as_ref().is_some_and(|m| {
                        !role.hosts_sessions()
                            || m.node != remote_id
                            || parent_session_id.as_ref() != Some(&m.sender)
                            || initial_prompt.is_some()
                    }) =>
                    {
                        bail!("A restricted opening message must come from the parent host.")
                    }
                    RpcRequest::Agent { action } => {
                        if !role.hosts_sessions() {
                            bail!("Only a paired Wisp daemon can invoke agent operations.");
                        }
                        Ok(RpcResponse::Work {
                            result: sup.agent_local(&remote_id, *action).await?,
                        })
                    }
                    RpcRequest::Work { action } => Ok(RpcResponse::Work {
                        result: sup.work_local(&remote_id, action).await?,
                    }),
                    RpcRequest::NodeStatus => Ok(RpcResponse::NodeStatus {
                        info: sup.node_info(),
                        sessions: sup.list_local_sessions()?,
                    }),
                    RpcRequest::ListSessions => Ok(RpcResponse::Sessions {
                        sessions: sup.list_local_sessions()?,
                    }),
                    RpcRequest::ListEvents {
                        session_id,
                        after_seq,
                    } => Ok(RpcResponse::Events {
                        events: sup.list_events_after(&session_id, after_seq)?,
                    }),
                    RpcRequest::ListApprovals { session_id } => Ok(RpcResponse::Approvals {
                        approvals: sup.list_pending_approvals(Some(&session_id))?,
                    }),
                    RpcRequest::SpawnSession {
                        title,
                        thread_id,
                        driver,
                        model,
                        effort,
                        permission_mode,
                        workspace,
                        initial_prompt,
                        policy,
                        workspace_delta,
                        isolate_worktree,
                        branch,
                        parent_session_id,
                    } => Ok(RpcResponse::Session {
                        session: sup
                            .spawn_session_with_opts_and_parent(
                                title,
                                thread_id,
                                driver,
                                model,
                                effort,
                                permission_mode,
                                workspace,
                                initial_prompt,
                                policy,
                                workspace_delta,
                                isolate_worktree,
                                branch,
                                parent_session_id,
                                None,
                            )
                            .await?,
                    }),
                    RpcRequest::SendPrompt {
                        session_id,
                        text,
                        mode,
                        source,
                        attachments,
                    } => {
                        let _guard = sup.session_wake_lock(&session_id).await.lock_owned().await;
                        Ok(RpcResponse::Event {
                            event: sup
                                .send_as_locked(
                                    &session_id,
                                    text,
                                    mode,
                                    &remote_id,
                                    source,
                                    attachments,
                                )
                                .await?,
                        })
                    }
                    RpcRequest::CompactSession {
                        session_id,
                        instructions,
                    } => {
                        sup.compact_session(&session_id, instructions).await?;
                        Ok(RpcResponse::Ok)
                    }
                    RpcRequest::ResolveApproval {
                        session_id,
                        approval_id,
                        decision,
                        resolved_by,
                    } => Ok(RpcResponse::Event {
                        event: sup
                            .resolve_approval(&session_id, &approval_id, decision, resolved_by)
                            .await?,
                    }),
                    RpcRequest::Interrupt { session_id } => {
                        sup.interrupt(&session_id).await?;
                        Ok(RpcResponse::Ok)
                    }
                    RpcRequest::Hibernate { session_id } => Ok(RpcResponse::Session {
                        session: sup.hibernate(&session_id).await?,
                    }),
                    RpcRequest::RenameSession { session_id, title } => Ok(RpcResponse::Session {
                        session: sup.rename_session(&session_id, &title)?,
                    }),
                    RpcRequest::UpdateSessionConfig {
                        session_id,
                        model,
                        effort,
                        permission_mode,
                    } => Ok(RpcResponse::Session {
                        session: sup
                            .update_session_config(&session_id, model, effort, permission_mode)
                            .await?,
                    }),
                    RpcRequest::DeleteSession { session_id } => {
                        sup.delete_session(&session_id).await?;
                        Ok(RpcResponse::Ok)
                    }
                    RpcRequest::ArchiveSession {
                        session_id,
                        archived,
                    } => Ok(RpcResponse::Session {
                        session: sup.archive_session(&session_id, archived)?,
                    }),
                    RpcRequest::ForkSession {
                        source_session_id,
                        at_seq,
                        override_driver,
                        title,
                        model,
                        effort,
                        permission_mode,
                    } => Ok(RpcResponse::Session {
                        session: sup
                            .fork_session_with_config(
                                &source_session_id,
                                at_seq,
                                override_driver,
                                title,
                                model,
                                effort,
                                permission_mode,
                            )
                            .await?,
                    }),
                    RpcRequest::DeliverEnvelope { envelope } => {
                        if (envelope.assignment.is_some() || envelope.msg_id.starts_with("asn_"))
                            && !role.hosts_sessions()
                        {
                            bail!("Assignments must come from a paired Wisp daemon.")
                        }
                        if envelope.from.node != remote_id
                            || envelope
                                .workspace_ref
                                .as_ref()
                                .is_some_and(|delta| delta.source_node != remote_id)
                        {
                            bail!(
                                "The message and its attachment must come from the authenticated machine."
                            );
                        }
                        sup.deliver_envelope(envelope).await?;
                        Ok(RpcResponse::Ok)
                    }
                    RpcRequest::SendInterAgentMessage {
                        from_session_id,
                        to_session_id,
                        body,
                        attach_workspace,
                        priority,
                    } => {
                        sup.local_work_session(&from_session_id)?;
                        sup.send_inter_agent_message_opts(
                            &from_session_id,
                            &to_session_id,
                            body,
                            EnvelopeOptions {
                                correlation_id: None,
                                attach_workspace,
                                priority,
                            },
                        )
                        .await?;
                        Ok(RpcResponse::Ok)
                    }
                    RpcRequest::PublishArtifact { session_id, path } => Ok(RpcResponse::Blob {
                        attachment: sup.publish_artifact(&session_id, &path).await?,
                    }),
                    RpcRequest::UploadBlob {
                        name,
                        mime,
                        data_base64,
                    } => Ok(RpcResponse::Blob {
                        attachment: sup.upload_blob_base64(&name, &mime, &data_base64).await?,
                    }),
                    RpcRequest::MigrateSession { bundle } => {
                        if bundle.from_node != remote_id {
                            bail!("invalid handoff sender");
                        }
                        Ok(RpcResponse::Migrated {
                            ack: sup.accept_migrated_session(bundle).await?,
                        })
                    }
                    RpcRequest::RequestMove {
                        session_id,
                        target_node,
                        target_workspace_hint,
                    } => Ok(RpcResponse::Migrated {
                        ack: sup
                            .move_session(&session_id, &target_node, target_workspace_hint)
                            .await?,
                    }),
                    RpcRequest::DrainSessions {
                        target_node,
                        workspace_hint,
                    } => Ok(RpcResponse::DrainReport {
                        report: sup
                            .drain_local_sessions(&target_node, workspace_hint)
                            .await?,
                    }),
                    RpcRequest::WorkspaceDiff { session_id, scope } => {
                        Ok(RpcResponse::WorkspaceDiff {
                            status: sup.workspace_diff_local(&session_id, scope).await?,
                        })
                    }
                    RpcRequest::WorkspaceCommit {
                        session_id,
                        message,
                        paths,
                    } => Ok(RpcResponse::WorkspaceCommit {
                        result: sup
                            .workspace_commit_local(&session_id, message, paths)
                            .await?,
                    }),
                    RpcRequest::WorkspaceRevert { session_id, path } => {
                        sup.workspace_revert_local(&session_id, path).await?;
                        Ok(RpcResponse::Ok)
                    }
                    RpcRequest::WorkspacePush { session_id } => Ok(RpcResponse::WorkspacePush {
                        result: sup.workspace_push_local(&session_id).await?,
                    }),
                    RpcRequest::WorkspacePr {
                        session_id,
                        title,
                        body,
                        draft,
                    } => Ok(RpcResponse::WorkspacePr {
                        result: sup
                            .workspace_pr_local(&session_id, title, body, draft)
                            .await?,
                    }),
                    RpcRequest::WorkspaceFiles { session_id, query } => {
                        Ok(RpcResponse::WorkspaceFiles {
                            result: sup.workspace_files_local(&session_id, query).await?,
                        })
                    }
                    RpcRequest::ExportWorkspaceDelta { session_id } => {
                        Ok(RpcResponse::WorkspaceDelta {
                            delta: sup.export_session_workspace_delta(&session_id).await?,
                        })
                    }
                    RpcRequest::ListPeers => Ok(RpcResponse::Peers {
                        peers: sup.list_peers().await?,
                    }),
                    RpcRequest::RevokePeer { endpoint_id } => {
                        sup.revoke_peer(&endpoint_id).await?;
                        Ok(RpcResponse::Ok)
                    }
                    RpcRequest::GetSettings => Ok(RpcResponse::Settings {
                        settings: sup.settings(),
                    }),
                    RpcRequest::UpdateSettings { settings } => Ok(RpcResponse::Settings {
                        settings: sup.update_settings(settings)?,
                    }),
                    RpcRequest::CheckDriverUpdates { force } => Ok(RpcResponse::DriverUpdates {
                        updates: sup.check_driver_updates(force).await,
                    }),
                    RpcRequest::RefreshDrivers => Ok(RpcResponse::Drivers {
                        drivers: sup.refresh_drivers().await,
                    }),
                    RpcRequest::Subscribe
                    | RpcRequest::Pair { .. }
                    | RpcRequest::LanPairPropose { .. }
                    | RpcRequest::LanPairApprove { .. } => Ok(RpcResponse::Ok),
                }
            }
        }
    }
}
