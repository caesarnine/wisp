use super::*;

impl Supervisor {
    pub async fn send_inter_agent_message(
        self: &Arc<Self>,
        from_session_id: &str,
        to_session_id: &str,
        body: String,
    ) -> Result<AgentEnvelope> {
        self.send_inter_agent_message_opts(
            from_session_id,
            to_session_id,
            body,
            EnvelopeOptions::default(),
        )
        .await
    }

    pub async fn send_inter_agent_message_opts(
        self: &Arc<Self>,
        from_session_id: &str,
        to_session_id: &str,
        body: String,
        opts: EnvelopeOptions,
    ) -> Result<AgentEnvelope> {
        let resolved;
        let to_session_id = if to_session_id.starts_with('@') {
            resolved = self.resolve_address(to_session_id).await?;
            resolved.as_str()
        } else {
            to_session_id
        };
        let (thread_id, from_label, from_is_local, from_workspace) =
            if let Some(row) = self.store.get_session(from_session_id)? {
                (
                    row.summary.thread_id.clone(),
                    format!(
                        "{}@{} ({})",
                        row.summary.title, self.node_name, row.summary.driver
                    ),
                    row.summary.state != SessionState::Moved,
                    Some(PathBuf::from(&row.summary.workspace_path)),
                )
            } else {
                let remote = self
                    .list_sessions()?
                    .into_iter()
                    .find(|s| s.session_id == from_session_id)
                    .ok_or_else(|| anyhow!("sender session {from_session_id} not found"))?;
                (
                    remote.thread_id,
                    format!("{}@{} ({})", remote.title, remote.owner_name, remote.driver),
                    false,
                    None,
                )
            };

        let workspace_ref = if opts.attach_workspace {
            let ws = from_workspace.ok_or_else(|| {
                anyhow!("attach_workspace requires sender session to be hosted on this node")
            })?;
            Some(self.pack_local_workspace(&ws).await?)
        } else {
            None
        };

        let target_owner = self.route_owner(to_session_id)?;
        let target_endpoint = match &target_owner {
            SessionOwner::Local => self.node_id.clone(),
            SessionOwner::Remote(peer_id) => peer_id.clone(),
        };

        let envelope = AgentEnvelope {
            msg_id: new_message_id(),
            thread_id,
            correlation_id: opts.correlation_id,
            from: ActorRef {
                node: self.node_id.clone(),
                session_id: Some(from_session_id.to_string()),
                label: from_label,
            },
            to: TargetRef::Session {
                session_id: to_session_id.to_string(),
            },
            priority: opts.priority,
            body,
            workspace_ref,
            attachments: vec![],
            hop_count: 1,
            expires_at_ms: now_ms() + 24 * 60 * 60 * 1000,
        };

        self.store
            .record_outbox(&target_endpoint, Some(to_session_id), &envelope)?;
        if from_is_local {
            let (sent_ev, sent_sum) = self.store.append_event(
                from_session_id,
                EventKind::EnvelopeSent {
                    envelope: envelope.clone(),
                },
                None,
            )?;
            self.emit_local(sent_ev, sent_sum);
        }

        match target_owner {
            SessionOwner::Local => {
                self.deliver_envelope(envelope.clone()).await?;
                self.store.mark_outbox_acked(&envelope.msg_id)?;
            }
            SessionOwner::Remote(peer_id) => {
                match self
                    .call_remote(
                        &peer_id,
                        RpcRequest::DeliverEnvelope {
                            envelope: envelope.clone(),
                        },
                    )
                    .await
                {
                    Ok(RpcResponse::Ok) => {
                        self.store.mark_outbox_acked(&envelope.msg_id)?;
                    }
                    Err(err) => {
                        warn!(
                            peer = %peer_id,
                            msg_id = %envelope.msg_id,
                            ?err,
                            "remote peer offline; envelope queued in durable outbox for retry"
                        );
                    }
                    Ok(other) => {
                        warn!(peer = %peer_id, ?other, "unexpected DeliverEnvelope response");
                    }
                }
            }
        }
        Ok(envelope)
    }

    pub async fn deliver_envelope(self: &Arc<Self>, envelope: AgentEnvelope) -> Result<()> {
        if !is_safe_id(&envelope.msg_id) {
            bail!("invalid envelope msg_id '{}'", envelope.msg_id);
        }
        let target_session = match &envelope.to {
            TargetRef::Session { session_id } => session_id.clone(),
            TargetRef::Role { .. } => bail!("role-based routing not yet implemented"),
        };

        let lock = self.session_wake_lock(&target_session).await;
        let receiving = lock.lock().await;
        let target = self
            .store
            .get_session(&target_session)?
            .ok_or_else(|| anyhow!("target session {target_session} not found"))?;
        if envelope.thread_id.starts_with("wake_") && target.summary.archived_at_ms.is_some() {
            bail!("automations cannot wake archived sessions");
        }
        if target.summary.state == SessionState::Migrating {
            bail!("handoff in progress");
        }
        if target.summary.state == SessionState::Moved {
            if let Some(new_owner) = target.summary.moved_to_endpoint {
                drop(receiving);
                self.call_remote(&new_owner, RpcRequest::DeliverEnvelope { envelope })
                    .await?;
                return Ok(());
            }
        }

        let existing_count = self.store.count_thread_envelopes(&envelope.thread_id)?;
        if envelope.hop_count > target.policy.max_hops
            || existing_count >= target.policy.max_thread_turns
        {
            let (ev, sum) = self.store.append_event(
                &target_session,
                EventKind::ThreadBudgetReached {
                    thread_id: envelope.thread_id.clone(),
                    limit: format!(
                        "hops={}/{}, turns={}/{}",
                        envelope.hop_count,
                        target.policy.max_hops,
                        existing_count,
                        target.policy.max_thread_turns
                    ),
                },
                None,
            )?;
            self.emit_local(ev, sum);
            bail!("thread budget reached for {}", envelope.thread_id);
        }

        let is_new = self.store.enqueue_inbox(&target_session, &envelope)?;
        if !is_new {
            return Ok(());
        }

        let (recv_ev, recv_sum) = self.store.append_event(
            &target_session,
            EventKind::EnvelopeReceived {
                envelope: envelope.clone(),
            },
            None,
        )?;
        self.emit_local(recv_ev, recv_sum);

        drop(receiving);
        if matches!(
            target.summary.state,
            SessionState::Cold | SessionState::Idle
        ) {
            self.drain_inbox(&target_session).await?;
        }
        Ok(())
    }

    pub(super) async fn drain_inbox(self: &Arc<Self>, session_id: &str) -> Result<()> {
        let row = self
            .store
            .get_session(session_id)?
            .ok_or_else(|| anyhow!("session {session_id} not found"))?;
        if matches!(
            row.summary.state,
            SessionState::Running
                | SessionState::Failed
                | SessionState::WaitingApproval
                | SessionState::Moved
                | SessionState::Migrating
        ) {
            return Ok(());
        }

        // Atomically claim the next pending inbox entry ('pending' -> 'delivering')
        // so concurrent TurnCompleted + DeliverEnvelope callers cannot double-deliver.
        let Some(envelope) = self.store.claim_next_pending_inbox(session_id)? else {
            return Ok(());
        };

        // If the sender attached a workspace delta, fetch the BLAKE3 blob over Iroh & materialize it!
        let mut ws_block = String::new();
        if let Some(ref delta) = envelope.workspace_ref {
            let hint = PathBuf::from(&row.summary.workspace_path);
            let hint_opt = if hint.exists() {
                Some(hint.as_path())
            } else {
                None
            };
            let subdir = format!("env_{}", envelope.msg_id);
            match self
                .materialize_incoming_delta(delta, &subdir, hint_opt)
                .await
            {
                Ok(mat) => {
                    let note = format!(
                        "Workspace delta {} materialized at {} ({})",
                        &delta.blob_hash[..delta.blob_hash.len().min(12)],
                        mat.path.display(),
                        mat.mode
                    );
                    if let Ok((ev, sum)) = self.store.append_event(
                        session_id,
                        EventKind::MigrationNote { text: note },
                        None,
                    ) {
                        self.emit_local(ev, sum);
                    }
                    ws_block = format!(
                        "\n[Attached workspace materialized at {} ({}) — {}]",
                        mat.path.display(),
                        mat.mode,
                        mat.summary
                    );
                }
                Err(err) => {
                    warn!(session_id, ?err, "failed materializing attached workspace delta");
                    ws_block = format!("\n[Warning: failed to fetch attached workspace blob: {err}]");
                }
            }
        }

        let corr = envelope
            .correlation_id
            .as_deref()
            .map(|c| format!(", correlation_id: {c}"))
            .unwrap_or_default();
        let sender_sid = envelope
            .from
            .session_id
            .as_deref()
            .map(|s| format!(", from_session: {s}"))
            .unwrap_or_default();
        let prompt = format!(
            "[Message from {} (msg_id: {}{}{})]\n{}{}",
            envelope.from.label, envelope.msg_id, sender_sid, corr, envelope.body, ws_block
        );
        let mode = match envelope.priority {
            DeliveryPriority::Interrupt => PromptMode::Steer,
            DeliveryPriority::Normal => PromptMode::FollowUp,
        };
        match self
            .send_prompt(session_id, prompt, mode, envelope.from.label)
            .await
        {
            Ok(_) => {
                let _ = self.store.mark_inbox_status(&envelope.msg_id, "delivered");
                Ok(())
            }
            Err(err) => {
                let _ = self.store.mark_inbox_status(&envelope.msg_id, "failed");
                Err(err)
            }
        }
    }

}
