//! Conditional follow-ups. Only the owner's daemon can schedule a turn. A
//! watch stores data, never a closure, a model-supplied status or a grant.
use super::collaboration::compact;
use super::*;
use wisp_proto::assignments::{Participant, Phase};
use wisp_proto::collaboration::AgentOp;
use wisp_proto::watches::{Condition, Watch, WatchRequest, WatchState};
use wisp_proto::work::Task;

mod evaluate;

/// Hints carry no evidence and cannot authorize a turn. Filter before
/// touching SQLite, contacting another host or reading a checkout.
#[derive(Clone)]
pub(super) enum Hint {
    Permissions,
    Session(String),
    Watch(String),
    Result {
        node: String,
        thread: String,
        run: String,
    },
}
impl Hint {
    fn relevant(&self, w: &Watch) -> bool {
        match self {
            Self::Permissions => true,
            Self::Watch(id) => id == &w.id,
            Self::Session(sid) => sid == &w.owner.session_id,
            Self::Result { node, thread, run }
                if node == &w.node && thread == &w.owner.thread_id =>
            {
                match &w.request.condition {
                    Condition::Command { run_id, .. } => run_id == run,
                    Condition::Checks {
                        run_id, run_ids, ..
                    } => {
                        run_id.as_ref().is_none_or(|id| id == run)
                            && run_ids.as_ref().is_none_or(|ids| ids.contains(run))
                    }
                    _ => false,
                }
            }
            Self::Result { .. } => false,
        }
    }
}

fn public(w: &Watch) -> Value {
    let mut result = json!(w);
    for field in ["actor", "seen"] {
        result.as_object_mut().unwrap().remove(field);
    }
    if let Condition::Checks {
        run_ids: Some(_), ..
    } = &w.request.condition
    {
        result["received"] = json!(w.seen.len());
    }
    result
}

fn validate(r: &WatchRequest) -> Result<()> {
    if !is_safe_id(&r.request_id)
        || r.purpose.trim().is_empty()
        || r.purpose.len() > 2000
        || r.purpose.contains('\0')
    {
        bail!("Choose a unique request_id and a short purpose (up to 2000 bytes).")
    }
    if r.timeout_seconds == 0 || r.timeout_seconds > 7 * 86400 || !(1..=12).contains(&r.max_wakes) {
        bail!("Choose a deadline within seven days and 1–12 wake-ups.")
    }
    if r.max_wakes > 1
        && !matches!(
            r.condition,
            Condition::Checks {
                run_id: None,
                run_ids: None,
                ..
            } | Condition::Revision { .. }
        )
    {
        bail!("Only new checks and revision changes can repeat.")
    }
    match &r.condition {
        Condition::Assignments { assignment_ids }
            if assignment_ids.is_empty()
                || assignment_ids.len() > 4
                || assignment_ids
                    .iter()
                    .any(|id| !is_safe_id(id) || !id.starts_with("asn_")) =>
        {
            bail!("Choose one to four assigned jobs.")
        }
        Condition::Reply { msg_id } if !is_safe_id(msg_id) || !msg_id.starts_with("msg_") => {
            bail!("Choose a question you sent.")
        }
        Condition::Checks {
            run_ids: Some(ids),
            run_id,
            failures_only,
            ..
        } => {
            if run_id.is_some()
                || *failures_only
                || ids.is_empty()
                || ids.len() > 4
                || ids
                    .iter()
                    .enumerate()
                    .any(|(i, id)| !is_safe_id(id) || ids[..i].contains(id))
            {
                bail!("Choose one to four distinct run_ids without run_id or failures_only.")
            }
        }
        Condition::Checks {
            run_id: Some(run_id),
            ..
        } if !is_safe_id(run_id) => bail!("Invalid check ID."),
        Condition::Command { run_id, .. } if !is_safe_id(run_id) || !run_id.starts_with("run_") => {
            bail!("Choose a Wisp command.")
        }
        _ => {}
    }
    Ok(())
}

impl Supervisor {
    fn describe_watch(&self, w: &Watch) -> Result<Value> {
        let mut value = public(w);
        if w.state.active()
            && matches!(
                w.request.condition,
                Condition::Assignments { .. } | Condition::Reply { .. }
            )
        {
            value["received"] = json!(self.store.collected_replies(&w.id)?);
        }
        Ok(value)
    }

    pub(super) fn watch_list(&self, sid: &str, context: bool) -> Result<Value> {
        Ok(Value::Array(
            self.store
                .session_watches(sid)?
                .iter()
                .filter(|w| !context || w.state.active())
                .map(|w| self.describe_watch(w))
                .collect::<Result<_>>()?,
        ))
    }

    pub(super) fn automation_index(&self) -> Result<Value> {
        Ok(Value::Array(
            self.store
                .recent_watches()?
                .iter()
                .map(|w| {
                    json!({"id":w.id, "owner":w.owner.session_id, "state": w.state,
              "purpose":compact(&w.request.purpose, 150), "wakes":w.wakes,
              "created":w.created_at_ms, "expires":w.expires_at_ms})
                })
                .collect(),
        ))
    }

    pub(super) fn task_watch_list(&self, thread: &str) -> Result<Value> {
        Ok(Value::Array(
            self.store
                .task_watches(thread)?
                .iter()
                .map(|w| self.describe_watch(w))
                .collect::<Result<_>>()?,
        ))
    }

    fn watch_access(&self, w: &Watch) -> Result<SessionSummary> {
        let s = self
            .store
            .get_session(&w.owner.session_id)?
            .context("Conversation unavailable.")?;
        let access = self.access(&w.actor)?;
        if !access.manage
            || !access.prompt
            || !access.workspace
            || (w.actor != self.node_id
                && !self
                    .store
                    .get_peer_role(&w.actor)?
                    .is_some_and(|p| p.can_mutate()))
            || (w.agent_created
                && (s.policy.max_thread_turns == 0 || w.parent_id.is_none() && !s.policy.can_spawn))
        {
            bail!("The follow-up owner no longer has permission.")
        }
        if let Some(parent_id) = &w.parent_id {
            let valid = self
                .store
                .active_assignment(&w.owner.session_id)?
                .is_some_and(|p| {
                    p.id == *parent_id
                        && p.slots > 0
                        && matches!(
                            p.report.phase,
                            Phase::Running | Phase::Waiting | Phase::NeedsApproval
                        )
                });
            if !valid {
                bail!("The assignment for this follow-up ended.")
            }
        }
        let s = s.summary;
        if w.owner.node != self.node_id
            || s.generation != w.owner.generation
            || s.thread_id != w.owner.thread_id
            || matches!(s.state, SessionState::Moved | SessionState::Migrating)
            || self.directory()?.bindings.get(&s.session_id) != w.identity_id.as_ref()
        {
            bail!("The agent's identity or host changed.")
        }
        if s.archived_at_ms.is_some()
            || self
                .store
                .work_value::<Task>(&format!("task:{}", s.thread_id))?
                .is_some_and(|t| t.archived)
        {
            bail!("The conversation was archived.")
        }
        Ok(s)
    }

    pub(super) async fn create_watch(
        self: &Arc<Self>,
        actor: &str,
        s: &SessionSummary,
        agent_created: bool,
        request: WatchRequest,
    ) -> Result<Value> {
        validate(&request)?;
        let sid = &s.session_id;
        let id = format!(
            "watch_{}",
            blake3::hash(&serde_json::to_vec(&(
                sid,
                s.generation,
                actor,
                agent_created,
                &request.request_id
            ))?)
            .to_hex()
        );
        let previous = |prior: Watch| -> Result<Value> {
            if prior.request != request {
                bail!("This request_id was already used for a different follow-up.")
            }
            Ok(public(&prior))
        };
        if let Some(old) = self.store.watch(&id)? {
            return previous(old);
        }
        let node = if let Condition::Command {
            session_id: Some(target),
            ..
        } = &request.condition
        {
            self.list_sessions()?
                .into_iter()
                .find(|row| {
                    row.session_id == *target
                        && row.thread_id == s.thread_id
                        && !matches!(row.state, SessionState::Moved | SessionState::Migrating)
                })
                .context("Choose a command from the same task.")?
                .owner_node
        } else {
            match request.condition.checkout().and_then(|(_, host)| host) {
                Some(name) => self
                    .resolve_peer_query(name)
                    .await?
                    .map(|p| p.endpoint_id)
                    .unwrap_or_else(|| self.node_id.clone()),
                None => self.node_id.clone(),
            }
        };
        if !agent_created && node != self.node_id {
            bail!("Choose a workspace on the agent's host.")
        }
        let parent_id = match self.store.active_assignment(sid)? {
            Some(a)
                if matches!(request.condition, Condition::Assignments { .. })
                    && a.slots > 0
                    && matches!(a.report.phase, Phase::Running | Phase::Waiting) =>
            {
                Some(a.id)
            }
            Some(_) => {
                bail!("An assigned worker may only group reports from its own delegated work.")
            }
            None => None,
        };
        let now = now_ms();
        let mut w = Watch {
            parent_id,
            id,
            owner: Participant::from(&self.tag_local(s.clone())),
            node,
            identity_id: self.directory()?.bindings.get(sid).cloned(),
            expires_at_ms: now + i64::from(request.timeout_seconds) * 1000,
            created_at_ms: now,
            request: request.clone(),
            actor: actor.to_owned(),
            agent_created,
            state: WatchState::Watching,
            wakes: 0,
            last_reason: String::new(),
            last_at_ms: None,
            last_seq: None,
            problem: None,
            revision: None,
            seen: vec![],
        };
        self.watch_access(&w)?;
        if let Condition::Command { run_id, session_id } = &request.condition {
            self.sample_command(&w, session_id.as_deref().unwrap_or(sid), run_id)
                .await?;
        }
        // Establish a verified baseline before arming. Never interpret a
        // historical check as a new completion.
        if let Some((id, _)) = request.condition.checkout() {
            if !is_safe_id(id) {
                bail!("Invalid checkout ID.")
            }
            let baseline = self.sample(&w).await?;
            match &request.condition {
                Condition::Revision { .. } => {
                    w.revision = Some(
                        baseline["revision"]
                            .as_str()
                            .context("Cannot verify the current revision.")?
                            .into(),
                    )
                }
                Condition::Checks {
                    run_id, run_ids, ..
                } => {
                    let rows = baseline["items"]
                        .as_array()
                        .context("Check history unavailable.")?;
                    if run_id.is_none() && run_ids.is_none() {
                        w.seen = finished_ids(rows);
                    } else {
                        for run in run_id.iter().chain(run_ids.iter().flatten()) {
                            if !rows.iter().any(|r| r["id"] == *run) {
                                bail!("Choose a recorded check in this checkout.")
                            }
                        }
                    }
                }
                _ => {}
            }
        }
        let _guard = self.session_wake_lock(sid).await.lock_owned().await;
        if let Some(old) = self.store.watch(&w.id)? {
            return previous(old);
        }
        self.watch_access(&w)?;
        if self.store.active_assignment(sid)?.map(|a| a.id) != w.parent_id {
            bail!("The current assignment changed. Refresh before scheduling.")
        }
        self.store.insert_watch(&w)?;
        self.observe_watch(&w);
        Ok(public(&w))
    }

    pub(super) async fn cancel_watch(
        self: &Arc<Self>,
        sid: &str,
        id: &str,
        agent: bool,
    ) -> Result<Value> {
        let _guard = self.session_wake_lock(sid).await.lock_owned().await;
        let w = self
            .store
            .watch(id)?
            .filter(|w| w.owner.session_id == sid)
            .context("No such follow-up in this conversation.")?;
        if agent && !w.agent_created {
            bail!("Only an operator can cancel an operator's follow-up.")
        }
        if w.state != WatchState::Watching {
            return Ok(public(&w));
        }
        let mut next = w.clone();
        next.state = WatchState::Cancelled;
        next.problem = None;
        self.store.save_watch(&w, &next)?;
        if w.parent_id.is_some() {
            self.resume_results();
        }
        let _ = self.followups.send(Hint::Watch(w.id.clone()));
        Ok(public(&next))
    }

    pub(super) fn notify_watches(&self) {
        let _ = self.followups.send(Hint::Permissions);
    }

    pub(super) fn notify_result(&self, node: &str, thread: &str, run: &str) {
        if self.followups.receiver_count() > 0 {
            let _ = self.followups.send(Hint::Result {
                node: node.into(),
                thread: thread.into(),
                run: run.into(),
            });
        }
    }

    pub(crate) fn resume_watches(self: &Arc<Self>) -> Result<()> {
        for w in self.store.active_watches()? {
            self.observe_watch(&w);
        }
        Ok(())
    }

    fn observe_watch(self: &Arc<Self>, w: &Watch) {
        let weak = Arc::downgrade(self);
        let mut changed = self.followups.subscribe();
        let mut shutdown = self.subscribe_shutdown();
        let id = w.id.clone();
        tokio::spawn(async move {
            'watch: loop {
                if *shutdown.borrow() {
                    break;
                }
                let Some(sup) = weak.upgrade() else { break };
                let Ok(Some(w)) = sup.store.watch(&id) else {
                    break;
                };
                if w.state != WatchState::Watching {
                    break;
                }
                let probe = matches!(w.request.condition, Condition::Revision { .. })
                    || w.node != sup.node_id;
                if let Err(err) = sup.evaluate_watch(&w).await {
                    let mut next = w.clone();
                    next.problem = Some(compact(&err.to_string(), 320));
                    if w != next {
                        let _ = sup.store.save_watch(&w, &next);
                    }
                }
                drop(sup);
                let remaining = w.expires_at_ms - now_ms();
                let wait = if remaining > 0 {
                    Duration::from_millis(remaining as u64)
                } else {
                    Duration::from_secs(10)
                };
                // Periodic rechecks recover missed changes after a disconnect,
                // process suspension or a failed attempt to persist an error.
                let tick =
                    tokio::time::sleep(wait.min(Duration::from_secs(if probe { 20 } else { 60 })));
                tokio::pin!(tick);
                loop {
                    tokio::select! {
                        _=shutdown.changed()=>break 'watch,
                        hint=changed.recv()=>match hint {
                            Ok(h) if h.relevant(&w)=>break,
                            Ok(_)=>continue,
                            Err(broadcast::error::RecvError::Closed)=>break 'watch,
                            Err(broadcast::error::RecvError::Lagged(_))=>break,
                        },
                        _=&mut tick=>break
                    }
                }
            }
        });
    }

    pub(super) async fn observe_command(
        &self,
        thread: &str,
        sid: &str,
        run: &str,
    ) -> Result<Value> {
        if !is_safe_id(sid)
            || !is_safe_id(run)
            || !run.starts_with("run_")
            || self.local_work_session(sid)?.thread_id != thread
        {
            bail!("Choose a Wisp command from this task.")
        }
        // Completion persists the receipt before removing the live entry.
        let live = self
            .runs
            .lock()
            .await
            .get(run)
            .is_some_and(|(s, _)| s == sid);
        if let Some((exit, at)) = self.store.command_receipt(sid, run)? {
            return Ok(json!({"state":"finished","exit_code":exit,"finished_at_ms":at}));
        }
        if live {
            return Ok(json!({"state":"running"}));
        }
        bail!("Command unavailable. Check its host and session.")
    }

    async fn sample_command(self: &Arc<Self>, w: &Watch, sid: &str, run: &str) -> Result<Value> {
        if w.node == self.node_id && !self.access(&w.actor)?.commands {
            bail!("Command access unavailable.")
        }
        tokio::time::timeout(
            Duration::from_secs(8),
            self.agent_on(
                &w.node,
                AgentOp::CommandStatus {
                    origin: w.owner.clone(),
                    session_id: sid.into(),
                    run_id: run.into(),
                },
            ),
        )
        .await
        .context("Command host did not respond.")?
    }

    // This response never contains the command, files or output. Expensive
    // freshness checks are deferred until a new matching result arrives.
    pub(super) async fn observe(&self, thread: &str, id: &str, revision: bool) -> Result<Value> {
        let checkout = self.checkout(id)?;
        if checkout.thread_id != thread {
            bail!("Choose a checkout attached to this task.")
        }
        if revision {
            let stamp =
                tokio::task::spawn_blocking(move || super::checks::revision(&checkout)).await?;
            if stamp["warning"].as_str().is_some_and(|s| !s.is_empty())
                || !stamp["revision"].is_string()
            {
                bail!("Cannot verify the current revision. Check the checkout.")
            }
            return Ok(json!({"revision":stamp["revision"]}));
        }
        let history = self.check_summary(id).await?;
        let rows = history["items"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|row| row["preview"].is_null())
            .map(|row| json!({"id":row["id"],"status":row["status"],"exit_code":row["exit_code"]}))
            .collect::<Vec<_>>();
        Ok(json!({"items":rows}))
    }

    async fn sample(self: &Arc<Self>, w: &Watch) -> Result<Value> {
        let (checkout_id, _) = w
            .request
            .condition
            .checkout()
            .context("No checkout specified.")?;
        tokio::time::timeout(
            Duration::from_secs(8),
            self.agent_on(
                &w.node,
                AgentOp::Observe {
                    origin: w.owner.clone(),
                    checkout_id: checkout_id.into(),
                    revision: matches!(w.request.condition, Condition::Revision { .. }),
                },
            ),
        )
        .await
        .context("Workspace host did not respond.")?
    }
}

fn finished_ids(rows: &[Value]) -> Vec<String> {
    rows.iter()
        .filter(|r| r["status"] != "running")
        .filter_map(|r| r["id"].as_str().map(str::to_owned))
        .collect()
}
