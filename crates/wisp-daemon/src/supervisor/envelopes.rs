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
        self.deliver_envelope_from(&self.node_id, envelope).await
    }

    // A lead waiting for its worker cannot see a result sitting in the
    // follow-up queue until it ends its turn. Only steer a verified, direct
    // child's text report. Forwarded messages, workspaces and approvals
    // keep their ordinary delivery semantics.
    fn live_worker_report(
        &self,
        peer: &str,
        lead: &SessionSummary,
        message: &AgentEnvelope,
    ) -> Result<bool> {
        let Some(sender) = message.from.session_id.as_deref() else {
            return Ok(false);
        };
        if lead.state != SessionState::Running
            || lead.archived_at_ms.is_some()
            || lead.parent_session_id.is_some()
            || lead.pending_approvals != 0
            || message.from.node != peer
            || message.thread_id != lead.thread_id
            || message.workspace_ref.is_some()
            || !message.attachments.is_empty()
            || !self.is_lead(&lead.session_id)?
            || !self
                .drivers
                .get(&lead.driver)
                .is_some_and(|d| d.capabilities().mid_turn_steer)
        {
            return Ok(false);
        }
        Ok(self.list_sessions()?.iter().any(|worker| {
            worker.session_id == sender
                && worker.owner_node == peer
                && worker.thread_id == lead.thread_id
                && worker.parent_session_id.as_deref() == Some(&lead.session_id)
                && worker.archived_at_ms.is_none()
                && worker.state != SessionState::Moved
        }))
    }

    pub(super) async fn deliver_envelope_from(
        self: &Arc<Self>,
        peer: &str,
        envelope: AgentEnvelope,
    ) -> Result<()> {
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

        let live = self.live_worker_report(peer, &target.summary, &envelope)?;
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

        // Keep the wake lock through dispatch. The atomic claim also checks
        // for an approval or turn completion raised by the driver meanwhile.
        if live
            && self
                .store
                .claim_pending_report(&target_session, &envelope.msg_id)?
        {
            return self
                .deliver_claimed_locked(&target.summary, envelope, PromptMode::Steer, String::new())
                .await;
        }
        drop(receiving);
        // Re-read the current state in case the turn ended during enqueue.
        self.drain_inbox(&target_session).await
    }

    pub(super) async fn drain_inbox(self: &Arc<Self>, session_id: &str) -> Result<()> {
        let read_session = || {
            self.store
                .get_session(session_id)?
                .map(|row| row.summary)
                .ok_or_else(|| anyhow!("session {session_id} not found"))
        };
        let ready = |s: &SessionSummary| {
            s.pending_approvals == 0 && matches!(s.state, SessionState::Cold | SessionState::Idle)
        };
        let session = read_session()?;
        if !ready(&session) {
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
            let hint = PathBuf::from(&session.workspace_path);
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
                    warn!(
                        session_id,
                        ?err,
                        "failed materializing attached workspace delta"
                    );
                    ws_block =
                        format!("\n[Warning: failed to fetch attached workspace blob: {err}]");
                }
            }
        }

        let mode = match envelope.priority {
            DeliveryPriority::Interrupt => PromptMode::Steer,
            DeliveryPriority::Normal => PromptMode::FollowUp,
        };
        let lock = self.session_wake_lock(session_id).await;
        let _sending = lock.lock().await;
        let session = read_session()?;
        if !ready(&session) {
            // The session became busy while we were preparing the message.
            self.store.mark_inbox_status(&envelope.msg_id, "pending")?;
            return Ok(());
        }
        self.deliver_claimed_locked(&session, envelope, mode, ws_block)
            .await
    }

    async fn deliver_claimed_locked(
        self: &Arc<Self>,
        session: &SessionSummary,
        envelope: AgentEnvelope,
        mode: PromptMode,
        ws_block: String,
    ) -> Result<()> {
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
        match self
            .send_prompt_locked(session, prompt, mode, envelope.from, Vec::new())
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

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn direct_report_joins_a_running_lead_once() -> Result<()> {
        let store = Arc::new(Store::open_in_memory()?);
        let sup = Supervisor::new(
            "test-node".into(),
            "Laptop".into(),
            store.clone(),
            Arc::new(DriverRegistry::default()),
        )?;
        let project = WorkspaceSpec {
            path: ".".into(),
            repo_url: None,
        };
        let (lead, _) = store.create_session(
            "Lead".into(),
            None,
            "mock".into(),
            project.clone(),
            SessionPolicy::default(),
            None,
        )?;
        let sid = &lead.session_id;
        sup.set_lead(Some(sid.clone()))?;
        let (worker, _) = store.create_session_with_parent(
            "Worker".into(),
            Some(lead.thread_id.clone()),
            "mock".into(),
            None,
            None,
            None,
            project,
            SessionPolicy::default(),
            None,
            Some(sid.clone()),
        )?;
        let (_, running) = store.set_state(sid, SessionState::Running, None)?;
        let report = AgentEnvelope {
            msg_id: new_message_id(),
            thread_id: lead.thread_id,
            correlation_id: None,
            from: ActorRef {
                node: sup.node_id.clone(),
                session_id: Some(worker.session_id),
                label: "Worker".into(),
            },
            to: TargetRef::Session {
                session_id: sid.clone(),
            },
            priority: DeliveryPriority::Normal,
            body: "Confirmed the fare.".into(),
            workspace_ref: None,
            attachments: vec![],
            hop_count: 1,
            expires_at_ms: now_ms() + 60_000,
        };
        let live =
            |s: &SessionSummary, e: &AgentEnvelope| sup.live_worker_report(&sup.node_id, s, e);
        assert!(live(&running, &report)?);
        assert!(!sup.live_worker_report("another-peer", &running, &report)?);
        let mut waiting = running.clone();
        waiting.state = SessionState::WaitingApproval;
        assert!(!live(&waiting, &report)?);
        let mut other = report.clone();
        other.from.session_id = Some(sid.clone());
        assert!(!live(&running, &other)?);
        other = report.clone();
        other.workspace_ref = Some(serde_json::from_value(json!({"blob_hash":"not-fetched"}))?);
        assert!(!live(&running, &other)?);
        sup.deliver_envelope(report.clone()).await?;
        sup.deliver_envelope(report.clone()).await?;
        assert!(store.next_pending_inbox(sid)?.is_none());
        let events = sup.list_events_after(sid, 0)?;
        let accepted: Vec<_> = events
            .iter()
            .filter_map(|e| match &e.kind {
                EventKind::PromptAccepted {
                    source, mode, text, ..
                } => Some((source, mode, text)),
                _ => None,
            })
            .collect();
        assert_eq!(accepted.len(), 1);
        assert_eq!(accepted[0].0.session_id, report.from.session_id);
        assert!(matches!(accepted[0].1, PromptMode::Steer));
        assert!(accepted[0].2.ends_with(&report.body));
        sup.shutdown().await;
        Ok(())
    }
}
