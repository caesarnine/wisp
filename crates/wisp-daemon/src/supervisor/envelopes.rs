use super::*;

/// What the sender saw before a transfer. Compare these again at the
/// boundary, whether the route came from a shared draft or tool lookup.
pub(super) struct DeliveryGuard<'a> {
    pub(super) target_node: &'a str,
    pub(super) target_generation: u64,
    pub(super) generation: u64,
    pub(super) draft_version: Option<u64>,
    pub(super) revision: Option<&'a str>,
    pub(super) address: Option<&'a wisp_proto::team::Address>,
}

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
        self.dispatch_message(
            from_session_id,
            to_session_id,
            body,
            opts,
            new_message_id(),
            None,
        )
        .await
    }

    pub(super) async fn contact(
        self: &Arc<Self>,
        actor: &str,
        sid: &str,
        request: &str,
        message: Option<wisp_proto::work::Contact>,
    ) -> Result<Value> {
        if !is_safe_id(request) || !is_safe_id(sid) {
            bail!("Invalid question ID")
        }
        // An addressed draft is shared across paired clients. The same
        // version must have one receipt even if a phone and a desktop submit
        // it together. Independent questions remain private to each sender.
        let shared = request.starts_with("address_");
        if let Some(m) = &message {
            match m.draft_version {
                Some(v) if request != format!("address_{sid}_{}_{v}", m.generation) => {
                    bail!("The addressed draft has changed. Review it before sending.")
                }
                None if shared => bail!("Addressed messages require a draft version."),
                _ => {}
            }
        }
        let sender = if shared { None } else { Some(actor) };
        let id = format!(
            "msg_{}",
            blake3::hash(&serde_json::to_vec(&(sender, sid, request))?).to_hex()
        );
        let lock = self.session_wake_lock(&format!("contact:{sid}")).await;
        let _guard = lock.lock().await;
        let receipt = || -> Result<Option<Value>> {
            Ok(self.store.outgoing_message(&id)?.map(|(status, env)| {
                let error = self
                    .store
                    .work_value::<String>(&format!("outbox-error:{}", env.msg_id))
                    .ok()
                    .flatten();
                json!({"msg_id":env.msg_id,"status":status,"message":error})
            }))
        };
        if let Some(result) = receipt()? {
            return Ok(result);
        }
        let Some(m) = message else {
            return Ok(json!({"status":"unknown"}));
        };
        let source = self.local_work_session(sid)?;
        if let Some(version) = m.draft_version {
            let draft = self
                .store
                .work_value::<wisp_proto::work::Draft>(&format!("draft:{sid}"))?
                .unwrap_or_default();
            if draft.version != version
                || !matches!(draft.address,Some(wisp_proto::work::DraftAddress::Session{session,node,from_agent:true,generation,patch,address})
                if session==m.target_session && node==m.target_node && generation==m.target_generation && patch==m.attach_workspace && address==m.address)
            {
                bail!(
                    "The draft or its addressee changed. Check the latest version before sending."
                )
            }
        }
        if source.generation != m.generation
            || m.target_session == sid
            || m.body.trim().is_empty()
            || m.body.len() > 256 * 1024
        {
            bail!("Check the sender, recipient and message before sending")
        }
        let dest = self
            .list_sessions()?
            .into_iter()
            .find(|s| s.session_id == m.target_session)
            .context("Unknown destination. Pair the two hosts first.")?;
        if dest.owner_node != m.target_node
            || dest.generation != m.target_generation
            || matches!(dest.state, SessionState::Moved | SessionState::Migrating)
        {
            bail!("The destination has changed. Check its current machine.")
        }
        if m.attach_workspace && m.revision.is_none() {
            bail!("Review the current changes before attaching them")
        }
        let opts = EnvelopeOptions {
            correlation_id: None,
            attach_workspace: m.attach_workspace,
            priority: if m.interrupt {
                DeliveryPriority::Interrupt
            } else {
                DeliveryPriority::Normal
            },
        };
        let result = self
            .dispatch_message(
                sid,
                &m.target_session,
                m.body.clone(),
                opts,
                id.clone(),
                Some(DeliveryGuard {
                    target_node: &m.target_node,
                    target_generation: m.target_generation,
                    generation: m.generation,
                    draft_version: m.draft_version,
                    revision: m.revision.as_deref(),
                    address: m.address.as_ref(),
                }),
            )
            .await;
        // Consume the submitted route on the host. A phone can close before
        // the UI receives our response. Leave any newer concurrent edit alone.
        if result.is_ok() && m.draft_version.is_some() {
            let source_lock = self.session_wake_lock(sid).await;
            let _source_guard = source_lock.lock().await;
            if self
                .local_work_session(sid)
                .is_ok_and(|s| s.generation == m.generation)
            {
                self.clear_acknowledged_draft(sid, m.draft_version)?;
            }
        }
        if let Some(record) = receipt()? {
            return Ok(record);
        }
        if let Err(error) = result {
            return Ok(json!({"status":"failed","message":error.to_string()}));
        }
        Ok(json!({"status":"unknown"}))
    }

    pub(super) async fn dispatch_message(
        self: &Arc<Self>,
        from_session_id: &str,
        to_session_id: &str,
        body: String,
        opts: EnvelopeOptions,
        id: String,
        reviewed: Option<DeliveryGuard<'_>>,
    ) -> Result<AgentEnvelope> {
        let source = self.local_work_session(from_session_id)?;
        if body.trim().is_empty() || body.len() > 256 * 1024 || from_session_id == to_session_id {
            bail!("Choose another agent and a message up to 256 KiB.")
        }
        let from_label = format!("{}@{} ({})", source.title, self.node_name, source.driver);
        if opts.priority == DeliveryPriority::Interrupt && opts.attach_workspace {
            bail!("A live steer can only contain text. Send changes as a follow-up.")
        }
        let thread_id = source.thread_id;
        let workspace_ref = if opts.attach_workspace {
            let (delta, preview) = self.preview_attachment(from_session_id).await?;
            if reviewed
                .as_ref()
                .and_then(|m| m.revision)
                .is_some_and(|stamp| stamp != delta.blob_hash)
            {
                bail!("The patch changed. Review it again before sending.")
            }
            self.store
                .edit_work(&format!("shared:{id}"), |v: &mut Value| {
                    *v = preview;
                    Ok(())
                })?;
            Some(delta)
        } else {
            None
        };

        let target_owner = self.route_owner(to_session_id)?;
        let target_endpoint = match &target_owner {
            SessionOwner::Local => self.node_id.clone(),
            SessionOwner::Remote(peer_id) => peer_id.clone(),
        };

        // A reply is tied to an existing message and cannot be retargeted.
        if opts.correlation_id.is_none()
            && !self
                .store
                .delegation_limits(from_session_id)?
                .permits(&target_endpoint)
        {
            bail!("The Manager does not allow messages to that machine.");
        }
        if let Some(m) = &reviewed {
            if target_endpoint != m.target_node
                || !self.list_sessions()?.iter().any(|s| {
                    s.session_id == to_session_id
                        && s.owner_node == m.target_node
                        && s.generation == m.target_generation
                        && !matches!(s.state, SessionState::Moved | SessionState::Migrating)
                })
            {
                bail!("The destination changed. Review the current host before sharing.")
            }
        }
        let hop_count = match &opts.correlation_id {
            Some(id) => {
                self.store
                    .reply_hops(from_session_id, id, &target_endpoint, to_session_id)?
            }
            None => 1,
        };
        let envelope = AgentEnvelope {
            msg_id: id,
            assignment: None,
            address: reviewed.as_ref().and_then(|m| m.address.cloned()),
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
            hop_count,
            expires_at_ms: now_ms() + 24 * 60 * 60 * 1000,
        };

        // Packing a patch may take seconds. Re-check the source under the
        // same lock used to save drafts, then release it before any delivery.
        let (sent_ev, sent_sum) = {
            let lock;
            let _guard;
            if let Some(m) = reviewed {
                lock = self.session_wake_lock(from_session_id).await;
                _guard = lock.lock().await;
                if self.local_work_session(from_session_id)?.generation != m.generation {
                    bail!("The sender moved. Confirm its current machine.")
                }
                if let Some(version) = m.draft_version {
                    let current = self.store.work_value::<wisp_proto::work::Draft>(&format!(
                        "draft:{from_session_id}"
                    ))?;
                    if current.is_none_or(|draft| draft.version != version) {
                        bail!("The draft changed. Check the latest version before sharing.")
                    }
                }
            }
            self.store
                .post_message(&target_endpoint, from_session_id, &envelope)?
        };
        self.emit_local(sent_ev, sent_sum);
        self.send_posted(target_owner, envelope).await
    }

    pub(super) async fn send_posted(
        self: &Arc<Self>,
        target_owner: SessionOwner,
        envelope: AgentEnvelope,
    ) -> Result<AgentEnvelope> {
        match target_owner {
            SessionOwner::Local => {
                if let Err(err) = self.deliver_envelope(envelope.clone()).await {
                    self.store.fail_outbox(&envelope.msg_id, &err.to_string())?;
                    return Err(err);
                }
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
                    Err(err) if err.is::<super::mesh::PeerRejected>() => {
                        self.store.fail_outbox(&envelope.msg_id, &err.to_string())?;
                        return Err(err);
                    }
                    Err(err) if envelope.priority == DeliveryPriority::Interrupt => {
                        warn!(?err, "uncertain live steer outcome; will not retry");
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
        // A lost ACK can be retried after a move, expiry or the last
        // permitted turn. Never charge another turn or wake an agent twice.
        if self.store.has_received(&envelope)? {
            return Ok(());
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
        if let Some(a) = &envelope.address {
            self.check_address(&target.summary, a)?;
        }
        if target.summary.state == SessionState::Migrating {
            bail!("handoff in progress");
        }
        if target.summary.state == SessionState::Moved {
            bail!("The destination moved. Confirm the new machine before sharing.");
        }
        if envelope.body.trim().is_empty() || envelope.body.len() > 256 * 1024 {
            bail!("Message content is empty or exceeds 256 KiB.");
        }
        let steer = envelope.priority == DeliveryPriority::Interrupt;
        if steer && !target.policy.replies_only {
            if target.summary.state != SessionState::Running
                || !self.actors.read().await.contains_key(&target_session)
            {
                bail!("No running turn to steer. Send a normal follow-up instead.");
            }
            if envelope.workspace_ref.is_some()
                || !envelope.attachments.is_empty()
                || !self
                    .drivers
                    .get(&target.summary.driver)
                    .is_some_and(|d| d.supports_agent_steer())
            {
                bail!(
                    "Live agent steering requires text and a dedicated steer operation. Send a normal follow-up instead."
                );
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

        let Some((recv_ev, recv_sum)) = self.store.receive_message(&target_session, &envelope)?
        else {
            return Ok(());
        };
        self.emit_local(recv_ev, recv_sum);

        if steer {
            if let Err(err) = self
                .dispatch_inbox_prompt(&target_session, envelope, String::new())
                .await
            {
                warn!(?err, "driver steer outcome uncertain; check the receipt");
            }
            return Ok(());
        }

        drop(receiving);
        if matches!(
            target.summary.state,
            SessionState::Cold | SessionState::Idle
        ) {
            if let Err(err) = self.drain_inbox(&target_session).await {
                // Acknowledged at the durable inbox. Delivery to the driver has
                // its own receipt and is never repeated because the turn failed.
                warn!(?err, "cannot start inbox turn");
            }
        }
        Ok(())
    }

    pub(super) async fn drain_inbox(self: &Arc<Self>, session_id: &str) -> Result<()> {
        let _sending = self.session_wake_lock(session_id).await.lock_owned().await;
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

        if self.execution_busy(session_id)? {
            return Ok(());
        }
        // Atomically claim the next pending inbox entry ('pending' -> 'delivering')
        // so concurrent TurnCompleted + DeliverEnvelope callers cannot double-deliver.
        let envelope = loop {
            let Some(envelope) = self.store.claim_next_pending_inbox(session_id)? else {
                return Ok(());
            };
            if envelope.address.is_some()
                || envelope.msg_id.starts_with("asn_")
                || envelope.assignment.is_some()
            {
                let stale = envelope
                    .address
                    .as_ref()
                    .is_some_and(|a| self.check_address(&row.summary, a).is_err());
                let peer = &envelope.from.node;
                let permitted = if peer == &self.node_id {
                    true
                } else {
                    let access = self.access(peer)?;
                    self.store
                        .get_peer_role(peer)?
                        .is_some_and(|p| p.hosts_sessions())
                        && access.prompt
                        && access.workspace
                };
                if stale || !permitted || envelope.expires_at_ms < now_ms() {
                    self.store
                        .mark_inbox_status(&envelope.msg_id, "cancelled")?;
                    if let Some(a) = self.store.assignment(&envelope.msg_id)?
                        && a.report.phase == wisp_proto::assignments::Phase::Queued
                    {
                        let mut failed = a.clone();
                        failed.update(
                        wisp_proto::assignments::Phase::Failed,
                        "Delivery expired, the address changed or the sender no longer has access.".into(),
                    );
                        self.store.update_assignment(&a, failed.report, true)?;
                        self.resume_results();
                    }
                    // A cancelled message must not strand later valid mail.
                    continue;
                }
            }
            break envelope;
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
                    if let Err(err) = self
                        .record_attachment(&row.summary, &envelope.msg_id, delta, &mat)
                        .await
                    {
                        self.save_evidence(&envelope.msg_id, json!({"error":err.to_string()}))?;
                    }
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
                    self.save_evidence(&envelope.msg_id, json!({"error":err.to_string()}))?;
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

        self.dispatch_inbox_prompt(session_id, envelope, ws_block)
            .await
    }

    // Called under the target's wake lock. Once we cross into a driver, a
    // process exit can leave us uncertain, so restart must not replay it.
    async fn dispatch_inbox_prompt(
        self: &Arc<Self>,
        session_id: &str,
        envelope: AgentEnvelope,
        ws_block: String,
    ) -> Result<()> {
        let assignment = self.store.begin_message(session_id, &envelope)?;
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
            .send_from_locked(session_id, prompt, mode, envelope.from, vec![])
            .await
        {
            Ok(_) => {
                let _ = self.store.mark_inbox_status(&envelope.msg_id, "delivered");
                if let Some(id) = assignment
                    && let Some(a) = self.store.assignment(&id)?
                {
                    self.share_progress(&a);
                }
                Ok(())
            }
            Err(err) => {
                // A driver transport error is not proof of non-execution.
                if let Some(id) = assignment {
                    self.turn_ended(
                        session_id,
                        Some(&id),
                        wisp_proto::assignments::Phase::Unknown,
                        "Driver acceptance is uncertain. Check the session before retrying.",
                    );
                }
                let _ = self.store.edit_work(
                    &format!("inbox-error:{}", envelope.msg_id),
                    |message: &mut String| {
                        *message = err.to_string().chars().take(512).collect();
                        Ok(())
                    },
                );
                Err(err)
            }
        }
    }
}
