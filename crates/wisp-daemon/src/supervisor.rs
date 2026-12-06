use anyhow::{Result, anyhow, bail};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::sync::{Mutex, RwLock, broadcast, mpsc};
use tracing::{error, info, warn};
use wisp_drivers::{DriverEvent, DriverHandle, DriverRegistry, DriverStartContext};
use wisp_proto::{
    ActorRef, AgentEnvelope, ApprovalDecision, DeliveryPriority, EndpointId, EventKind,
    EventRecord, NodeInfo, PendingApproval, PromptMode, SessionId, SessionPolicy, SessionState,
    SessionSummary, TargetRef, ThreadId, WorkspaceSpec, WsServerMessage, new_approval_id,
    new_message_id, now_ms,
};
use wisp_store::{ApprovalResolveOutcome, Store};

/// Durable Actor Supervisor for a single wisp node.
/// Owns SQLite persistence, live driver processes, inbox draining, and live subscriber fan-out.
pub struct Supervisor {
    pub node_id: EndpointId,
    pub node_name: String,
    store: Arc<Store>,
    drivers: Arc<DriverRegistry>,
    actors: RwLock<HashMap<SessionId, Arc<Box<dyn DriverHandle>>>>,
    /// Per-session wake lock preventing duplicate concurrent spawns during cold-wake.
    wake_locks: Mutex<HashMap<SessionId, Arc<Mutex<()>>>>,
    bus: broadcast::Sender<WsServerMessage>,
}

impl Supervisor {
    pub fn new(
        node_id: EndpointId,
        node_name: String,
        store: Arc<Store>,
        drivers: Arc<DriverRegistry>,
    ) -> Result<Arc<Self>> {
        let (bus, _) = broadcast::channel(2048);
        let reconciled = store.reconcile_after_restart()?;
        if !reconciled.is_empty() {
            info!(
                count = reconciled.len(),
                "reconciled stale sessions from prior daemon run to cold"
            );
        }
        Ok(Arc::new(Self {
            node_id,
            node_name,
            store,
            drivers,
            actors: RwLock::new(HashMap::new()),
            wake_locks: Mutex::new(HashMap::new()),
            bus,
        }))
    }

    pub fn subscribe_bus(&self) -> broadcast::Receiver<WsServerMessage> {
        self.bus.subscribe()
    }

    pub fn node_info(&self) -> NodeInfo {
        NodeInfo {
            node_id: self.node_id.clone(),
            node_name: self.node_name.clone(),
            version: env!("CARGO_PKG_VERSION").to_string(),
            drivers: self.drivers.descriptors(),
        }
    }

    pub fn list_sessions(&self) -> Result<Vec<SessionSummary>> {
        self.store.list_sessions()
    }

    pub fn list_events_after(&self, session_id: &str, after_seq: u64) -> Result<Vec<EventRecord>> {
        self.store.list_events_after(session_id, after_seq)
    }

    pub fn list_pending_approvals(&self, session_id: Option<&str>) -> Result<Vec<PendingApproval>> {
        self.store.list_pending_approvals(session_id)
    }

    fn emit(&self, event: EventRecord, summary: SessionSummary) {
        let _ = self.bus.send(WsServerMessage::Event { event });
        let _ = self.bus.send(WsServerMessage::SessionUpdated { session: summary });
    }

    async fn session_wake_lock(&self, session_id: &str) -> Arc<Mutex<()>> {
        let mut map = self.wake_locks.lock().await;
        map.entry(session_id.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }

    pub async fn spawn_session(
        self: &Arc<Self>,
        title: Option<String>,
        thread_id: Option<ThreadId>,
        driver_name: String,
        workspace: WorkspaceSpec,
        initial_prompt: Option<String>,
        policy: SessionPolicy,
    ) -> Result<SessionSummary> {
        if self.drivers.get(&driver_name).is_none() {
            bail!("unknown driver '{driver_name}'");
        }
        let resolved_ws = resolve_workspace_path(&workspace.path);
        let ws = WorkspaceSpec {
            path: resolved_ws.display().to_string(),
            repo_url: workspace.repo_url,
        };
        let title = title
            .filter(|t| !t.trim().is_empty())
            .unwrap_or_else(|| format!("{driver_name} session"));

        let (summary, created_ev) =
            self.store
                .create_session(title, thread_id, driver_name, ws, policy, None)?;
        self.emit(created_ev, summary.clone());

        if let Some(prompt) = initial_prompt.filter(|p| !p.trim().is_empty()) {
            let sid = summary.session_id.clone();
            let sup = Arc::clone(self);
            tokio::spawn(async move {
                if let Err(err) = sup
                    .send_prompt(&sid, prompt, PromptMode::FollowUp, "operator".into())
                    .await
                {
                    warn!(session_id = %sid, ?err, "initial prompt failed");
                }
            });
        }

        Ok(summary)
    }

    /// Ensure an actor has a warm driver handle, cold-waking it from SQLite if needed.
    async fn ensure_warm(self: &Arc<Self>, session_id: &str) -> Result<Arc<Box<dyn DriverHandle>>> {
        if let Some(handle) = self.actors.read().await.get(session_id).cloned() {
            return Ok(handle);
        }

        let lock = self.session_wake_lock(session_id).await;
        let _guard = lock.lock().await;

        if let Some(handle) = self.actors.read().await.get(session_id).cloned() {
            return Ok(handle);
        }

        let row = self
            .store
            .get_session(session_id)?
            .ok_or_else(|| anyhow!("session {session_id} not found"))?;
        if row.summary.state == SessionState::Moved {
            bail!(
                "session {session_id} moved to {:?}",
                row.summary.moved_to_endpoint
            );
        }

        let driver = self
            .drivers
            .get(&row.summary.driver)
            .ok_or_else(|| anyhow!("driver '{}' not registered", row.summary.driver))?;

        let handoff_context = if row.summary.native_session_id.is_none() && row.summary.last_seq > 1
        {
            Some(self.build_tier2_checkpoint(session_id)?)
        } else {
            None
        };

        let ctx = DriverStartContext {
            session_id: session_id.to_string(),
            workspace_path: PathBuf::from(&row.summary.workspace_path),
            native_session_id: row.summary.native_session_id.clone(),
            handoff_context,
        };

        let (handle, rx) = match driver.start(ctx).await {
            Ok(pair) => pair,
            Err(err) => {
                let (ev, sum) = self.store.append_event(
                    session_id,
                    EventKind::Error {
                        message: format!("failed to start driver '{}': {err}", row.summary.driver),
                    },
                    None,
                )?;
                self.emit(ev, sum);
                return Err(err);
            }
        };

        let handle = Arc::new(handle);
        self.actors
            .write()
            .await
            .insert(session_id.to_string(), handle.clone());

        self.spawn_driver_pump(session_id.to_string(), row.summary.driver.clone(), rx);
        Ok(handle)
    }

    fn spawn_driver_pump(
        self: &Arc<Self>,
        session_id: SessionId,
        driver_name: String,
        mut rx: mpsc::Receiver<DriverEvent>,
    ) {
        let sup = Arc::clone(self);
        tokio::spawn(async move {
            while let Some(ev) = rx.recv().await {
                match ev {
                    DriverEvent::NativeSessionBound { native_id } => {
                        if let Ok((rec, sum)) =
                            sup.store
                                .bind_native_session(&session_id, driver_name.clone(), native_id)
                        {
                            sup.emit(rec, sum);
                        }
                    }
                    DriverEvent::MessageDelta {
                        turn_id,
                        channel,
                        text,
                        raw,
                    } => {
                        if let Ok((rec, sum)) = sup.store.append_event(
                            &session_id,
                            EventKind::MessageDelta {
                                turn_id,
                                channel,
                                text,
                            },
                            raw,
                        ) {
                            sup.emit(rec, sum);
                        }
                    }
                    DriverEvent::ToolCallStarted {
                        call_id,
                        name,
                        input,
                        raw,
                    } => {
                        if let Ok((rec, sum)) = sup.store.append_event(
                            &session_id,
                            EventKind::ToolCallStarted {
                                call_id,
                                name,
                                input,
                            },
                            raw,
                        ) {
                            sup.emit(rec, sum);
                        }
                    }
                    DriverEvent::ToolCallOutput {
                        call_id,
                        output,
                        is_error,
                        raw,
                    } => {
                        if let Ok((rec, sum)) = sup.store.append_event(
                            &session_id,
                            EventKind::ToolCallOutput {
                                call_id,
                                output,
                                is_error,
                            },
                            raw,
                        ) {
                            sup.emit(rec, sum);
                        }
                    }
                    DriverEvent::ApprovalRequested {
                        vendor_request_id,
                        tool,
                        summary,
                        args,
                    } => {
                        let approval_id = new_approval_id();
                        if let Ok((_pending, rec, sum)) = sup.store.record_approval_request(
                            &session_id,
                            approval_id,
                            vendor_request_id,
                            tool,
                            summary,
                            args,
                        ) {
                            sup.emit(rec, sum);
                        }
                    }
                    DriverEvent::TurnCompleted {
                        turn_id,
                        usage,
                        stop_reason,
                        raw,
                    } => {
                        if let Ok((rec, sum)) = sup.store.append_event(
                            &session_id,
                            EventKind::TurnCompleted {
                                turn_id,
                                usage,
                                stop_reason,
                            },
                            raw,
                        ) {
                            sup.emit(rec, sum);
                        }
                        if let Ok((rec, sum)) =
                            sup.store.set_state(&session_id, SessionState::Idle, None)
                        {
                            sup.emit(rec, sum);
                        }
                        // Drain any queued inbox messages now that the turn boundary finished.
                        let sup_drain = Arc::clone(&sup);
                        let sid_drain = session_id.clone();
                        tokio::spawn(async move {
                            if let Err(err) = sup_drain.drain_inbox(&sid_drain).await {
                                warn!(session_id = %sid_drain, ?err, "inbox drain failed");
                            }
                        });
                    }
                    DriverEvent::OutboundAgentMessage {
                        target_session,
                        body,
                    } => {
                        if let Err(err) = sup
                            .send_inter_agent_message(&session_id, &target_session, body)
                            .await
                        {
                            if let Ok((rec, sum)) = sup.store.append_event(
                                &session_id,
                                EventKind::Error {
                                    message: format!("failed to send envelope: {err}"),
                                },
                                None,
                            ) {
                                sup.emit(rec, sum);
                            }
                        }
                    }
                    DriverEvent::Error { message } => {
                        if let Ok((rec, sum)) =
                            sup.store
                                .append_event(&session_id, EventKind::Error { message }, None)
                        {
                            sup.emit(rec, sum);
                        }
                    }
                    DriverEvent::Exited { reason } => {
                        sup.actors.write().await.remove(&session_id);
                        if let Ok(Some(row)) = sup.store.get_session(&session_id) {
                            if row.summary.state != SessionState::Cold
                                && row.summary.state != SessionState::Moved
                            {
                                if let Ok((rec, sum)) = sup.store.set_state(
                                    &session_id,
                                    SessionState::Cold,
                                    Some(format!("driver_exited: {reason}")),
                                ) {
                                    sup.emit(rec, sum);
                                }
                            }
                        }
                        break;
                    }
                }
            }
        });
    }

    pub async fn send_prompt(
        self: &Arc<Self>,
        session_id: &str,
        text: String,
        mode: PromptMode,
        source_label: String,
    ) -> Result<EventRecord> {
        let row = self
            .store
            .get_session(session_id)?
            .ok_or_else(|| anyhow!("session {session_id} not found"))?;
        if row.summary.state == SessionState::Moved {
            bail!("session {session_id} has moved to another node");
        }

        let handle = self.ensure_warm(session_id).await?;

        let (prompt_ev, sum) = self.store.append_event(
            session_id,
            EventKind::PromptAccepted {
                source: ActorRef {
                    node: self.node_id.clone(),
                    session_id: None,
                    label: source_label,
                },
                text: text.clone(),
                mode,
                attachments: vec![],
            },
            None,
        )?;
        self.emit(prompt_ev.clone(), sum);

        if row.summary.state != SessionState::Running {
            let (st_ev, st_sum) = self
                .store
                .set_state(session_id, SessionState::Running, None)?;
            self.emit(st_ev, st_sum);
        }

        // If this session was forked without a native session yet, prepend the condensed checkpoint.
        let effective_prompt =
            if row.summary.native_session_id.is_none() && row.summary.last_seq > 1 {
                let cp = self.build_tier2_checkpoint(session_id)?;
                if cp.is_empty() {
                    text
                } else {
                    format!("[Context checkpoint from prior events]\n{cp}\n\n[User prompt]\n{text}")
                }
            } else {
                text
            };

        if let Err(err) = handle.send_turn(&effective_prompt, mode, &[]).await {
            error!(session_id, ?err, "driver send_turn failed");
            let (err_ev, err_sum) = self.store.append_event(
                session_id,
                EventKind::Error {
                    message: format!("driver rejected turn: {err}"),
                },
                None,
            )?;
            self.emit(err_ev, err_sum);
            return Err(err);
        }

        Ok(prompt_ev)
    }

    pub async fn send_inter_agent_message(
        self: &Arc<Self>,
        from_session_id: &str,
        to_session_id: &str,
        body: String,
    ) -> Result<AgentEnvelope> {
        let from_row = self
            .store
            .get_session(from_session_id)?
            .ok_or_else(|| anyhow!("sender session {from_session_id} not found"))?;
        let to_row = self
            .store
            .get_session(to_session_id)?
            .ok_or_else(|| anyhow!("recipient session {to_session_id} not found"))?;

        let envelope = AgentEnvelope {
            msg_id: new_message_id(),
            thread_id: from_row.summary.thread_id.clone(),
            correlation_id: None,
            from: ActorRef {
                node: self.node_id.clone(),
                session_id: Some(from_session_id.to_string()),
                label: format!("{} ({})", from_row.summary.title, from_row.summary.driver),
            },
            to: TargetRef::Session {
                session_id: to_row.summary.session_id.clone(),
            },
            priority: DeliveryPriority::Normal,
            body,
            workspace_ref: None,
            attachments: vec![],
            hop_count: 1,
            expires_at_ms: now_ms() + 15 * 60 * 1000,
        };

        // "Save the key, then act": persist outbox + EnvelopeSent before delivering.
        self.store
            .record_outbox(&self.node_id, Some(to_session_id), &envelope)?;
        let (sent_ev, sent_sum) = self.store.append_event(
            from_session_id,
            EventKind::EnvelopeSent {
                envelope: envelope.clone(),
            },
            None,
        )?;
        self.emit(sent_ev, sent_sum);

        self.deliver_envelope(envelope.clone()).await?;
        self.store.mark_outbox_acked(&envelope.msg_id)?;
        Ok(envelope)
    }

    /// Persist an incoming `AgentEnvelope` into the target session's inbox and wake it if idle/cold.
    pub async fn deliver_envelope(self: &Arc<Self>, envelope: AgentEnvelope) -> Result<()> {
        let target_session = match &envelope.to {
            TargetRef::Session { session_id } => session_id.clone(),
            TargetRef::Role { .. } => {
                bail!("role-based target routing requires Phase 2 gossip directory")
            }
        };

        let target = self
            .store
            .get_session(&target_session)?
            .ok_or_else(|| anyhow!("target session {target_session} not found"))?;

        // Enforce thread hop & turn budget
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
            self.emit(ev, sum);
            bail!("thread budget reached for {}", envelope.thread_id);
        }

        // Persist & dedupe by msg_id before waking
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
        self.emit(recv_ev, recv_sum);

        if matches!(target.summary.state, SessionState::Cold | SessionState::Idle) {
            self.drain_inbox(&target_session).await?;
        }
        Ok(())
    }

    async fn drain_inbox(self: &Arc<Self>, session_id: &str) -> Result<()> {
        let Some(envelope) = self.store.next_pending_inbox(session_id)? else {
            return Ok(());
        };
        let row = self
            .store
            .get_session(session_id)?
            .ok_or_else(|| anyhow!("session {session_id} not found"))?;
        if matches!(
            row.summary.state,
            SessionState::Running | SessionState::WaitingApproval | SessionState::Moved
        ) {
            return Ok(());
        }

        self.store.mark_inbox_status(&envelope.msg_id, "delivered")?;
        let prompt = format!(
            "[Message from {} (msg_id: {})]\n{}",
            envelope.from.label, envelope.msg_id, envelope.body
        );
        let mode = match envelope.priority {
            DeliveryPriority::Interrupt => PromptMode::Steer,
            DeliveryPriority::Normal => PromptMode::FollowUp,
        };
        self.send_prompt(session_id, prompt, mode, envelope.from.label)
            .await?;
        Ok(())
    }

    pub async fn resolve_approval(
        self: &Arc<Self>,
        session_id: &str,
        approval_id: &str,
        decision: ApprovalDecision,
        resolved_by: EndpointId,
    ) -> Result<EventRecord> {
        let outcome = self.store.resolve_approval_atomic(
            session_id,
            approval_id,
            decision.clone(),
            resolved_by,
        )?;
        let resolved = match outcome {
            ApprovalResolveOutcome::Resolved(r) => r,
            ApprovalResolveOutcome::AlreadyResolved => {
                bail!("approval {approval_id} was already resolved by another client")
            }
            ApprovalResolveOutcome::NotFound => {
                bail!("approval {approval_id} not found on session {session_id}")
            }
        };

        self.emit(resolved.event.clone(), resolved.summary);

        if let Some(handle) = self.actors.read().await.get(session_id).cloned() {
            let (st_ev, st_sum) = self
                .store
                .set_state(session_id, SessionState::Running, Some("approval_resolved".into()))?;
            self.emit(st_ev, st_sum);
            handle
                .resolve_approval(&resolved.vendor_request_id, decision)
                .await?;
        } else {
            // Driver timed out / daemon restarted while waiting: durable state preserved!
            let (note_ev, note_sum) = self.store.append_event(
                session_id,
                EventKind::MigrationNote {
                    text: "Approval resolved while process was cold; next prompt will resume with updated policy.".into(),
                },
                None,
            )?;
            self.emit(note_ev, note_sum);
            let (st_ev, st_sum) = self.store.set_state(session_id, SessionState::Cold, None)?;
            self.emit(st_ev, st_sum);
        }

        Ok(resolved.event)
    }

    pub async fn interrupt(self: &Arc<Self>, session_id: &str) -> Result<()> {
        if let Some(handle) = self.actors.read().await.get(session_id).cloned() {
            handle.interrupt().await?;
        }
        Ok(())
    }

    pub async fn hibernate(self: &Arc<Self>, session_id: &str) -> Result<SessionSummary> {
        if let Some(handle) = self.actors.write().await.remove(session_id) {
            let _ = handle.shutdown().await;
        }
        let (ev, sum) = self.store.set_state(
            session_id,
            SessionState::Cold,
            Some("hibernated_by_operator".into()),
        )?;
        self.emit(ev, sum.clone());
        Ok(sum)
    }

    pub async fn fork_session(
        self: &Arc<Self>,
        source_session_id: &str,
        at_seq: Option<u64>,
        override_driver: Option<String>,
        title: Option<String>,
    ) -> Result<SessionSummary> {
        if let Some(ref d) = override_driver {
            if self.drivers.get(d).is_none() {
                bail!("unknown driver '{d}'");
            }
        }
        let (summary, events) =
            self.store
                .fork_session(source_session_id, at_seq, override_driver, title)?;
        for ev in events {
            let _ = self.bus.send(WsServerMessage::Event { event: ev });
        }
        let _ = self.bus.send(WsServerMessage::SessionUpdated {
            session: summary.clone(),
        });
        Ok(summary)
    }

    fn build_tier2_checkpoint(&self, session_id: &str) -> Result<String> {
        let events = self.store.list_events_after(session_id, 0)?;
        let mut lines = Vec::new();
        let mut current_assistant = String::new();
        for ev in events {
            match ev.kind {
                EventKind::PromptAccepted { source, text, .. } => {
                    if !current_assistant.is_empty() {
                        lines.push(format!("Assistant: {}", std::mem::take(&mut current_assistant)));
                    }
                    lines.push(format!("{}: {}", source.label, text));
                }
                EventKind::MessageDelta {
                    channel: wisp_proto::DeltaChannel::Assistant,
                    text,
                    ..
                } => {
                    current_assistant.push_str(&text);
                }
                EventKind::TurnCompleted { .. } => {
                    if !current_assistant.is_empty() {
                        lines.push(format!("Assistant: {}", std::mem::take(&mut current_assistant)));
                    }
                }
                _ => {}
            }
        }
        if !current_assistant.is_empty() {
            lines.push(format!("Assistant: {current_assistant}"));
        }
        let tail_start = lines.len().saturating_sub(12);
        Ok(lines[tail_start..].join("\n"))
    }
}

fn resolve_workspace_path(raw: &str) -> PathBuf {
    let p = PathBuf::from(raw);
    if p.is_absolute() {
        p
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(p)
    }
}
