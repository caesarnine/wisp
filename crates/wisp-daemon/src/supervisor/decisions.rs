//! Human decisions belong to the machine that produced the report. They are
//! separate from tool approvals, the agent's report and a browser's read state.
use super::collaboration::compact;
use super::*;
use serde::{Deserialize, Serialize};
use wisp_proto::assignments::{Assignment, MAX_ACTIVE, Phase};
use wisp_proto::collaboration::AgentOp;
use wisp_proto::work::DecisionAction;

#[derive(Default, Serialize, Deserialize)]
struct Decision {
    #[serde(default)]
    actor: String,
    revision: u64,
    version: u64,
    at_ms: i64,
    resolved: bool,
    delivery: Option<String>,
    prompt_seq: Option<u64>,
    message: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum DecisionStatus {
    Open,
    Resolved,
    Unconfirmed,
}

fn owner(job: &Assignment) -> &str {
    &job.worker.as_ref().unwrap_or(&job.requester).node
}

#[derive(Default, Serialize, Deserialize)]
struct Acknowledgment {
    revision: u64,
    acknowledged: bool,
    at_ms: i64,
    actor: String,
}

fn turn_key(s: &SessionSummary, interrupted: &HashMap<String, u64>) -> Option<String> {
    if s.state == SessionState::Failed
        || (s.state == SessionState::Cold && interrupted.get(&s.session_id) == Some(&s.last_seq))
    {
        Some(format!(
            "turn:{}:{}:{}",
            s.session_id, s.generation, s.last_seq
        ))
    } else {
        None
    }
}
fn execution_key(s: &SessionSummary, run: &Value) -> Option<String> {
    if run["generation"].as_u64()? != s.generation
        || !matches!(
            run["state"].as_str(),
            Some("setup_failed" | "needs_input" | "interrupted" | "review")
        )
    {
        return None;
    }
    Some(format!(
        "execution:{}:{}:{}",
        s.session_id,
        s.generation,
        run["revision"].as_u64()?
    ))
}
fn issue_key(issue: &Value) -> String {
    format!(
        "check:{}:{}:{}",
        issue["checkout_id"].as_str().unwrap_or_default(),
        issue["id"].as_str().unwrap_or_default(),
        issue["occurrence"].as_str().unwrap_or_default()
    )
}

impl Supervisor {
    pub(super) fn failure_receipts(
        &self,
        sessions: &[SessionSummary],
        interrupted: &HashMap<String, u64>,
        issues: &[Value],
        executions: &std::collections::BTreeMap<String, Value>,
    ) -> Result<Value> {
        let mut state = json!({});
        let mut add = |id: &str, key: String| -> Result<()> {
            let mut v = json!(
                self.store
                    .work_value::<Acknowledgment>(&format!("ack:{key}"))?
                    .unwrap_or_default()
            );
            v["key"] = json!(key);
            state[id] = v;
            Ok(())
        };
        for s in sessions {
            if let Some(key) = turn_key(s, interrupted) {
                add(&s.session_id, key)?;
            }
            if let Some(key) = executions
                .get(&s.session_id)
                .and_then(|run| execution_key(s, run))
            {
                add(&format!("execution:{}", s.session_id), key)?;
            }
        }
        for issue in issues {
            if let Some(id) = issue["id"].as_str() {
                add(id, issue_key(issue))?;
            }
        }
        Ok(state)
    }

    pub(super) fn acknowledge_failure(
        &self,
        actor: &str,
        sid: &str,
        checkout: Option<&str>,
        key: &str,
        expected: u64,
        acknowledged: bool,
    ) -> Result<Value> {
        let access = self.access(actor)?;
        if !access.manage
            || !access.workspace
            || (actor != self.node_id
                && !self
                    .store
                    .get_peer_role(actor)?
                    .is_some_and(|r| r.can_mutate()))
        {
            bail!("Workspace and management access are required to acknowledge failures.");
        }
        let s = self.local_work_session(sid)?;
        if let Some(id) = checkout {
            let ws = self.checkout(id)?;
            if ws.thread_id != s.thread_id || ws.detached {
                bail!("This workspace changed.");
            }
            let mut current = vec![];
            self.check_issues(id, &mut current)?;
            self.ci_issues(id, &mut current)?;
            if !current.iter().any(|v| issue_key(v) == key) {
                bail!("This check changed. Review the latest result.");
            }
        } else if key.starts_with("execution:") {
            if self
                .execution(sid)?
                .and_then(|run| execution_key(&s, &run.public()))
                .as_deref()
                != Some(key)
            {
                bail!("This execution changed. Check the latest result.");
            }
        } else if turn_key(&s, &self.store.interrupted_turns()?).as_deref() != Some(key) {
            bail!("This turn changed. Review the latest result.");
        }
        let next = self
            .store
            .edit_work(&format!("ack:{key}"), |ack: &mut Acknowledgment| {
                if ack.revision != expected {
                    bail!("Another device updated this item.");
                }
                ack.revision += 1;
                ack.acknowledged = acknowledged;
                ack.at_ms = now_ms();
                ack.actor = actor.to_string();
                Ok(())
            })?;
        self.invalidate_work(sid);
        Ok(json!(next))
    }

    /// A coordinator can check its own report without reading the nested
    /// worker's conversation, the operator's answer or any delivery errors.
    /// Every hop is an authenticated lookup by that child's actual requester.
    pub(super) async fn decision_status(
        self: &Arc<Self>,
        mut job: Assignment,
        mut remaining: u8,
    ) -> Result<DecisionStatus> {
        loop {
            if !(1..=MAX_ACTIVE).contains(&remaining)
                || !matches!(
                    job.report.phase,
                    Phase::Blocked | Phase::Failed | Phase::Unknown
                )
            {
                bail!("No decision is available for this report.");
            }
            let node = owner(&job);
            if node != self.node_id {
                if job.requester.node != self.node_id {
                    bail!("This host did not request the assignment.");
                }
                let action = AgentOp::DecisionStatus {
                    id: job.id.clone(),
                    requester: job.requester.session_id.clone(),
                    version: job.report.version,
                    remaining,
                };
                let state = Box::pin(self.agent_on(node, action)).await?;
                return Ok(serde_json::from_value(state)?);
            }
            if let Some(id) = job.report.forwarded_from.as_deref() {
                let child = self
                    .store
                    .assignment(id)?
                    .filter(|child| {
                        job.report.phase == Phase::Blocked
                            && child.report.phase == Phase::Blocked
                            && child.parent_id.as_deref() == Some(job.id.as_str())
                            && job.worker.as_ref() == Some(&child.requester)
                    })
                    .context("Missing or unrelated child report.")?;
                remaining -= 1;
                job = child;
                continue;
            }
            let decision = self
                .store
                .work_value::<Decision>(&format!("decision:{}", job.id))?
                .filter(|d| d.version == job.report.version)
                .unwrap_or_default();
            return Ok(if decision.resolved {
                DecisionStatus::Resolved
            } else if matches!(
                decision.delivery.as_deref(),
                Some("sending" | "unconfirmed")
            ) {
                DecisionStatus::Unconfirmed
            } else {
                DecisionStatus::Open
            });
        }
    }

    pub(super) fn assignments_page(&self, actor: &str, after: Option<String>) -> Result<Value> {
        if !self.access(actor)?.workspace {
            bail!("Workspace access is required to see reports.");
        }
        if after.as_ref().is_some_and(|s| !is_safe_id(s)) {
            bail!("Invalid assignments cursor.");
        }
        let revision = self.store.assignment_revision()?;
        let mut rows = self
            .store
            .assignment_page(after.as_deref().unwrap_or(""), 49)?;
        let more = rows.len() > 48;
        rows.truncate(48);
        let mut decisions = json!({});
        for job in &mut rows {
            job.fingerprint.clear();
            job.objective = compact(&job.objective, 750);
            job.acceptance = compact(&job.acceptance, 500);
            if owner(job) == self.node_id
                && let Some(decision) = self
                    .store
                    .work_value::<Decision>(&format!("decision:{}", job.id))?
                && decision.version == job.report.version
            {
                decisions[&job.id] = json!(decision);
            }
        }
        let next = rows.last().filter(|_| more).map(|job| &job.id);
        Ok(json!({"revision":revision,"next":next,"assignments":rows,"decisions":decisions}))
    }

    pub(super) async fn decide_report(
        self: &Arc<Self>,
        actor: &str,
        id: String,
        version: u64,
        expected: u64,
        action: DecisionAction,
    ) -> Result<Value> {
        if !is_safe_id(&id) {
            bail!("Invalid report ID.");
        }
        let supervisor = Arc::clone(self);
        let actor = actor.to_owned();
        // A client disconnect must not interrupt a claimed reply between
        // submission and persisting its receipt.
        tokio::spawn(async move {
            let key = format!("decision:{id}");
            let _guard = supervisor.session_wake_lock(&key).await.lock_owned().await;
            let access = supervisor.access(&actor)?;
            if !access.manage || !access.workspace || (actor != supervisor.node_id &&
                !supervisor.store.get_peer_role(&actor)?.is_some_and(|r| r.can_mutate())) {
                bail!("Workspace and management access are required to resolve reports.");
            }
            let job = supervisor.store.assignment(&id)?.context("Report not found.")?;
            if owner(&job) != supervisor.node_id || job.report.version != version ||
                !matches!(job.report.phase, Phase::Blocked | Phase::Failed | Phase::Unknown | Phase::Completed) {
                bail!("This report changed. Check the latest version on the reporting machine.");
            }
            let reply = if let DecisionAction::Reply { text } = &action {
                if job.report.phase == Phase::Completed {
                    bail!("This is a review. Open the worker to request another change.");
                }
                if !access.prompt || text.trim().is_empty() || text.len() > 32000 {
                    bail!("Replying requires prompt access and a message of up to 32 KiB.");
                }
                let worker = job.worker.as_ref().context("This assignment has no worker.")?;
                let sid = &worker.session_id;
                let lock = supervisor.session_wake_lock(sid).await.lock_owned().await;
                let s = supervisor.local_work_session(sid)?;
                if s.generation != worker.generation || s.thread_id != worker.thread_id || s.archived_at_ms.is_some() ||
                    supervisor.store.work_value::<wisp_proto::work::Task>(&format!("task:{}",s.thread_id))?.is_some_and(|t|t.archived) ||
                    matches!(s.state, SessionState::Migrating | SessionState::Moved) {
                    bail!("The reporting conversation changed. Open it to check the recipient.");
                }
                if supervisor.execution_busy(sid)? || s.pending_approvals > 0 || matches!(s.state, SessionState::Running | SessionState::WaitingApproval)
                    || supervisor.has_queued_prompts(sid)? || supervisor.store.active_assignment(sid)?.is_some() {
                    bail!("The worker is busy. Wait for its turn or open the conversation to follow up.");
                }
                Some((sid, text.trim(), lock))
            } else { None };
            let mut decision = supervisor.store.edit_work(&key, |d: &mut Decision| {
                if d.version != version { *d = Decision {version, ..Default::default()}; }
                if d.revision != expected {
                    bail!("Another device updated this decision. Refresh to check the outcome.");
                }
                if reply.is_some() && (d.resolved || d.delivery.as_deref() == Some("sending")) {
                    bail!("A reply may already have been delivered. Check the conversation first.");
                }
                d.actor = actor.clone();
                d.revision += 1;
                d.at_ms = now_ms();
                d.resolved = matches!(action, DecisionAction::Resolve);
                if reply.is_some() {
                    d.delivery = Some("sending".into());
                    d.prompt_seq = None;
                    d.message = None;
                } else if d.delivery.as_deref() == Some("sending") {
                    d.delivery = Some("unconfirmed".into());
                }
                Ok(())
            })?;
            if let Some((sid, text, _lock)) = reply {
                // Only user-entered text becomes an instruction. Never inject
                // a report as a human prompt or grant a tool permission.
                let sent = supervisor.send_as_locked(sid, text.to_owned(), PromptMode::FollowUp, &actor,
                    "operator".into(), Vec::new()).await;
                decision = supervisor.store.edit_work(&key, |d: &mut Decision| {
                    ensure_revision(d, decision.revision)?;
                    d.revision += 1;
                    d.at_ms = now_ms();
                    match sent {
                        Ok(event) => {
                            d.prompt_seq = Some(event.seq);
                            d.delivery = Some("accepted".into());
                            d.resolved = true;
                        }
                        Err(err) => {
                            d.delivery = Some("failed".into());
                            d.message = Some(format!("{err:#}"));
                        }
                    }
                    Ok(())
                })?;
            }
            supervisor.invalidate_work(&job.worker.as_ref().unwrap_or(&job.requester).session_id);
            Ok(json!(decision))
        }).await?
    }
}

fn ensure_revision(value: &Decision, revision: u64) -> Result<()> {
    if value.revision != revision {
        bail!("This decision was updated. Check the worker's conversation.");
    }
    Ok(())
}
