//! Compare-and-swap drafts and durable follow-ups. Only a successful turn
//! advances the queue. Opening or reconnecting a client never submits work.
use super::*;
use serde::{Deserialize, Serialize};
use wisp_proto::work::{Draft, DraftScope, PromptAction};

#[derive(Serialize, Deserialize, Clone)]
struct QueuedPrompt {
    id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    address: Option<wisp_proto::team::Address>,
    actor: String,
    text: String,
    mode: PromptMode,
    attachments: Vec<BlobAttachment>,
    at_ms: i64,
}

#[derive(Serialize, Deserialize, Clone)]
struct Receipt {
    id: String,
    status: String,
    seq: Option<u64>,
    message: Option<String>,
}

#[derive(Default, Serialize, Deserialize, Clone)]
struct Queue {
    pending: Vec<QueuedPrompt>,
    receipts: Vec<Receipt>,
}

impl Queue {
    fn record(&mut self, id: &str, status: &str, seq: Option<u64>, message: Option<String>) {
        self.receipts.retain(|r| r.id != id);
        self.receipts.insert(
            0,
            Receipt {
                id: id.to_owned(),
                status: status.to_owned(),
                seq,
                message,
            },
        );
        self.receipts.truncate(128);
    }
}

impl Supervisor {
    pub(super) async fn sync_draft(
        &self,
        id: &str,
        scope: DraftScope,
        value: Option<Draft>,
    ) -> Result<Value> {
        if !is_safe_id(id) {
            bail!("Invalid draft target");
        }
        let lock = self.session_wake_lock(id).await;
        let _guard = lock.lock().await;
        let key = if scope == DraftScope::Agent {
            self.local_work_session(id)?;
            format!("draft:{id}")
        } else {
            self.checkout(id)?;
            format!("review:{id}:{scope:?}")
        };
        let Some(mut next) = value else {
            return Ok(json!(
                self.store.work_value::<Draft>(&key)?.unwrap_or_default()
            ));
        };
        if serde_json::to_vec(&next)?.len() > 512 * 1024 || next.attachments.len() > 12 {
            bail!("Draft too large. Use up to 12 attachments and 512 KiB of notes.");
        }
        for file in &next.attachments {
            self.validate_attachment(file)?;
        }
        let draft = self.store.edit_work(&key, |current: &mut Draft| {
            if current.version != next.version {
                bail!("Draft changed on another device. Compare the drafts before saving.");
            }
            next.version += 1;
            *current = next;
            Ok(())
        })?;
        Ok(json!(draft))
    }

    fn queue(&self, sid: &str) -> Result<Queue> {
        Ok(self
            .store
            .work_value(&format!("queue:{sid}"))?
            .unwrap_or_default())
    }

    pub(super) fn has_queued_prompts(&self, sid: &str) -> Result<bool> {
        Ok(!self.queue(sid)?.pending.is_empty())
    }

    // All queue changes are serialized by the same per-session lock as direct
    // prompts and migration. Persist the claim before touching the driver. On a
    // crash a 'sending' receipt stays uncertain and is never auto-replayed.
    fn persist_queue(&self, sid: &str, queue: &Queue) -> Result<()> {
        self.store
            .edit_work(&format!("queue:{sid}"), |old: &mut Queue| {
                *old = queue.clone();
                Ok(())
            })?;
        Ok(())
    }

    fn may_prompt(&self, actor: &str) -> Result<bool> {
        Ok(actor == self.node_id
            || (self.access(actor)?.prompt
                && self
                    .store
                    .get_peer_role(actor)?
                    .is_some_and(|r| r.can_mutate())))
    }

    async fn deliver(
        self: &Arc<Self>,
        sid: &str,
        queue: &mut Queue,
        item: QueuedPrompt,
    ) -> Result<()> {
        let id = item.id;
        if !self.may_prompt(&item.actor)? {
            queue.record(
                &id,
                "canceled",
                None,
                Some("Prompt access was revoked before delivery".into()),
            );
            self.persist_queue(sid, queue)?;
            return Ok(());
        }
        if let Some(pin) = &item.address
            && let Err(error) = self.check_address(&self.local_work_session(sid)?, pin)
        {
            queue.record(&id, "canceled", None, Some(error.to_string()));
            return self.persist_queue(sid, queue);
        }
        queue.record(&id, "sending", None, None);
        self.persist_queue(sid, queue)?;
        let result = self
            .send_as_locked(
                sid,
                item.text,
                item.mode,
                &item.actor,
                "operator".into(),
                item.attachments,
            )
            .await;
        match result {
            Ok(event) => queue.record(&id, "accepted", Some(event.seq), None),
            Err(err) => queue.record(&id, "failed", None, Some(format!("{err:#}"))),
        }
        self.persist_queue(sid, queue)
    }

    pub(super) async fn start_next_prompt(self: &Arc<Self>, sid: &str) -> Result<()> {
        let lock = self.session_wake_lock(sid).await;
        let _guard = lock.lock().await;
        if !matches!(
            self.local_work_session(sid)?.state,
            SessionState::Idle | SessionState::Cold
        ) || self.execution_busy(sid)?
        {
            return Ok(());
        }
        let mut queue = self.queue(sid)?;
        while !queue.pending.is_empty() {
            let item = queue.pending.remove(0);
            self.deliver(sid, &mut queue, item).await?;
            // Only a pre-dispatch cancellation can advance safely.
            if !queue
                .receipts
                .first()
                .is_some_and(|r| r.status == "canceled")
            {
                break;
            }
        }
        Ok(())
    }

    pub(super) fn clear_acknowledged_draft(&self, sid: &str, version: Option<u64>) -> Result<()> {
        if let Some(version) = version {
            self.store
                .edit_work(&format!("draft:{sid}"), |d: &mut Draft| {
                    if d.version == version {
                        *d = Draft {
                            version: version + 1,
                            ..Draft::default()
                        };
                    }
                    Ok(())
                })?;
        }
        Ok(())
    }

    pub(super) async fn prompt_action(
        self: &Arc<Self>,
        actor: &str,
        sid: &str,
        command: PromptAction,
    ) -> Result<Value> {
        if !is_safe_id(sid) || !self.may_prompt(actor)? {
            bail!("Prompt access unavailable");
        }
        let lock = self.session_wake_lock(sid).await;
        let _guard = lock.lock().await;
        let session = self.local_work_session(sid)?;
        let busy = self.execution_busy(sid)?
            || matches!(
                session.state,
                SessionState::Running | SessionState::WaitingApproval
            );
        let mut queue = self.queue(sid)?;
        let can_steer = || -> Result<()> {
            if session.state != SessionState::Running
                || !self
                    .drivers
                    .get(&session.driver)
                    .is_some_and(|d| d.capabilities().mid_turn_steer)
            {
                bail!("No active turn can be steered. Send a follow-up instead.");
            }
            Ok(())
        };
        let mut clear_version = None;
        let item = match command {
            PromptAction::List => return Ok(json!(queue)),
            PromptAction::Submit {
                id,
                address,
                text,
                mode,
                attachments,
                draft_version,
            } => {
                if !is_safe_id(&id)
                    || (text.trim().is_empty() && attachments.is_empty())
                    || text.len() > 256 * 1024
                    || attachments.len() > 12
                {
                    bail!("Enter a prompt of up to 256 KiB with up to 12 attachments.");
                }
                if queue.pending.iter().any(|p| p.id == id)
                    || queue.receipts.iter().any(|r| r.id == id)
                {
                    return Ok(json!(queue));
                }
                if let Some(version) = draft_version {
                    let draft = self
                        .store
                        .work_value::<Draft>(&format!("draft:{sid}"))?
                        .unwrap_or_default();
                    if draft.version != version {
                        bail!("Draft changed on another device. Review it before sending.");
                    }
                    clear_version = Some(version);
                }
                for file in &attachments {
                    self.validate_attachment(file)?;
                }
                if mode == PromptMode::Steer {
                    can_steer()?;
                }
                if let Some(pin) = &address {
                    self.check_address(&session, pin)?;
                }
                let item = QueuedPrompt {
                    id,
                    address,
                    text,
                    attachments,
                    mode,
                    actor: actor.to_owned(),
                    at_ms: now_ms(),
                };
                if mode == PromptMode::FollowUp && (busy || !queue.pending.is_empty()) {
                    queue.pending.push(item);
                    if queue.pending.len() > 32 || serde_json::to_vec(&queue)?.len() > 1024 * 1024 {
                        bail!("Queue full. Cancel or finish another follow-up before adding more.");
                    }
                    self.persist_queue(sid, &queue)?;
                    self.clear_acknowledged_draft(sid, clear_version)?;
                    return Ok(json!(queue));
                }
                item
            }
            PromptAction::Steer { ref id }
            | PromptAction::Resume { ref id }
            | PromptAction::Cancel { ref id } => {
                let Some(pos) = queue.pending.iter().position(|p| &p.id == id) else {
                    // Another device or the previous turn already claimed it.
                    return Ok(json!(queue));
                };
                let mut item = queue.pending.remove(pos);
                match command {
                    PromptAction::Cancel { .. } => {
                        queue.record(id, "canceled", None, None);
                        self.persist_queue(sid, &queue)?;
                        return Ok(json!(queue));
                    }
                    PromptAction::Steer { .. } => {
                        can_steer()?;
                        item.mode = PromptMode::Steer;
                    }
                    _ if busy => bail!("Wait for the active turn or cancel this follow-up"),
                    _ => {}
                }
                item
            }
        };
        let id = item.id.clone();
        self.deliver(sid, &mut queue, item).await?;
        if queue
            .receipts
            .iter()
            .any(|r| r.id == id && r.status == "accepted")
        {
            self.clear_acknowledged_draft(sid, clear_version)?;
        }
        Ok(json!(queue))
    }
}
