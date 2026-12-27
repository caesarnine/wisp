//! Delegation deliberately uses the normal message path, including its
//! delivery receipts, hop limits, sender identity and inbox policy. Only
//! the initial reservation can create a session and it cannot start a turn.
use super::collaboration::{compact, identifier, required};
use super::*;
use wisp_proto::assignments::{
    Assignment, AssignmentSignal, Evidence, MAX_ACTIVE, Participant, Phase, Report, WorkerSpec,
};
use wisp_proto::collaboration::AgentOp;
use wisp_proto::work::Task;

fn digest(value: impl serde::Serialize) -> Result<String> {
    Ok(blake3::hash(&serde_json::to_vec(&value)?)
        .to_hex()
        .to_string())
}

fn public(a: &Assignment) -> Value {
    let mut value = json!(a);
    value.as_object_mut().unwrap().remove("fingerprint");
    value
}

fn update(a: &Assignment, phase: Phase, summary: &str) -> Report {
    let mut next = a.clone();
    next.update(phase, compact(summary, 2000));
    next.report
}

fn validate(a: &Assignment) -> Result<()> {
    if !a.id.starts_with("asn_")
        || !is_safe_id(&a.id)
        || a.limits.as_ref().is_some_and(|l| {
            !l.valid()
                || !l.permits(&a.destination)
                || (l.depth == 0 && a.slots > 0)
                || l.workers <= a.slots
        })
        || a.worker.is_some()
        || !is_safe_id(&a.requester.session_id)
        || !is_safe_id(&a.requester.thread_id)
        || a.role.trim().is_empty()
        || a.role.len() > 160
        || a.role.chars().any(char::is_control)
        || a.objective.trim().is_empty()
        || a.objective.len() > 16000
        || a.acceptance.len() > 4000
        || a.ancestors.len() + usize::from(a.slots) >= usize::from(MAX_ACTIVE)
        || a.parent_id.is_some() == a.ancestors.is_empty()
        || a.ancestors
            .iter()
            .any(|id| !is_safe_id(id) || id == &a.requester.session_id)
        || a.report.phase != Phase::Preparing
        || a.report.version != 0
        || a.report.turn != 0
        || a.report.forwarded_from.is_some()
        || !a.report.choices.is_empty()
        || !a.report.evidence.is_empty()
        || !a.report.summary.is_empty()
    {
        bail!("Check the role, objective, acceptance criteria and available delegation slots.")
    }
    Ok(())
}

impl Supervisor {
    pub(super) async fn delegate(
        self: &Arc<Self>,
        caller: &wisp_store::SessionRow,
        args: &Value,
    ) -> Result<Value> {
        self.delegate_impl(caller, args, None).await
    }

    pub(super) fn direct_receipt(
        &self,
        sid: &str,
        request: &wisp_proto::team::Direction,
    ) -> Result<Value> {
        if !is_safe_id(&request.request_id) {
            bail!("Invalid request ID.");
        }
        let id = format!("asn_{}", digest((sid, &request.request_id))?);
        let Some(job) = self.store.assignment(&id)? else {
            return Ok(Value::Null);
        };
        if job.fingerprint != digest(("operator", request))? {
            bail!(
                "This draft was already assigned with different instructions. Review the requester’s work."
            );
        }
        Ok(public(&job))
    }

    pub(super) async fn direct(
        self: &Arc<Self>,
        caller: &wisp_store::SessionRow,
        request: wisp_proto::team::Direction,
    ) -> Result<Value> {
        if !is_safe_id(&request.node)
            || request.session.is_some() != request.generation.is_some()
            || (request.session.is_none()
                && (request.driver.is_none() == request.environment.is_none()
                    || request.address.is_some()))
            || (request.environment.is_some()
                && (request.session.is_some()
                    || request.model.is_some()
                    || request.permission_mode.is_some()
                    || request.effort.is_some()))
            || (request.session.is_some()
                && (request.effort.is_some() || request.permission_mode.is_some()))
        {
            bail!("Review the agent and its machine before assigning work.");
        }
        let args = json!({
            "request_id":request.request_id,"role":request.role,"objective":request.objective,
            "acceptance":request.acceptance,"slots":request.slots,"driver":request.driver,
            "model":request.model,"checkout_id":request.checkout_id,"environment":request.environment,
            "target_session":request.session,
            "node":request.session.is_none().then_some(&request.node)
        });
        self.delegate_impl(caller, &args, Some(&request)).await
    }

    async fn delegate_impl(
        self: &Arc<Self>,
        caller: &wisp_store::SessionRow,
        args: &Value,
        operator: Option<&wisp_proto::team::Direction>,
    ) -> Result<Value> {
        let source = self.tag_local(caller.summary.clone());
        let sid = &source.session_id;
        let request = identifier(args, "request_id")?;
        let id = format!("asn_{}", digest((sid, request))?);
        let fingerprint = match operator {
            Some(form) => digest(("operator", form))?,
            None => digest(args)?,
        };
        if let Some(a) = self.store.assignment(&id)? {
            if a.fingerprint != fingerprint {
                bail!("request_id already used for different work")
            }
            return Ok(public(&a));
        }
        let parent = self.store.active_assignment(sid)?;
        if operator.is_some_and(|form| form.parent_id.as_ref() != parent.as_ref().map(|a| &a.id)) {
            bail!(
                "The requester's active assignment changed. Review its current delegation allowance."
            );
        }
        if parent.is_none() && !caller.policy.can_spawn {
            bail!("This session cannot delegate.")
        }
        if !caller.policy.can_spawn && !args["identity_id"].is_null() {
            bail!("Reserved worker slots cannot assume another agent’s identity.")
        }
        let slots: u8 = serde_json::from_value::<Option<u8>>(args["slots"].clone())?.unwrap_or(0);
        let ancestors = parent
            .as_ref()
            .map(Assignment::child_ancestors)
            .unwrap_or_default();
        let objective = required(args, "objective", 16000)?.to_owned();
        let role = args["role"]
            .as_str()
            .unwrap_or("Collaborator")
            .trim()
            .to_owned();
        let acceptance = args["acceptance"].as_str().unwrap_or("").trim().to_owned();
        let (destination, spec) = if !args["target_session"].is_null() || !args["target"].is_null()
        {
            if [
                "driver",
                "environment",
                "effort",
                "checkout_id",
                "identity_id",
                "model",
                "new_task",
                "attach_workspace",
                "required_capabilities",
            ]
            .iter()
            .any(|k| !args[k].is_null())
            {
                bail!(
                    "For an existing agent, supply target_session and the assignment without launch options."
                )
            }
            let (target, address) = if !args["target"].is_null() {
                let (s, a) = self.named_recipient(caller, args).await?;
                (s, Some(a))
            } else {
                if !args["node"].is_null() {
                    bail!("Use node with a named target only.")
                }
                let session = identifier(args, "target_session")?;
                (
                    self.list_sessions()?
                        .into_iter()
                        .find(|s| s.session_id == session)
                        .context("Unknown target. Check wisp_agents.")?,
                    operator.and_then(|form| form.address.clone()),
                )
            };
            if operator.is_some_and(|form| {
                form.generation != Some(target.generation) || target.owner_node != form.node
            }) {
                bail!("The recipient moved. Review the agent before assigning.");
            }
            let session = target.session_id.as_str();
            if session == sid || ancestors.iter().any(|id| id == session) {
                bail!("Choose a different agent outside this delegation chain.")
            }
            (
                target.owner_node,
                WorkerSpec::Existing {
                    session: session.into(),
                    generation: target.generation,
                    address,
                },
            )
        } else if !args["environment"].is_null() {
            if [
                "driver",
                "model",
                "effort",
                "checkout_id",
                "attach_workspace",
                "new_task",
                "identity_id",
                "required_capabilities",
                "permission_mode",
            ]
            .iter()
            .any(|k| !args[k].is_null())
            {
                bail!("Use the environment's saved launch configuration without overrides.");
            }
            let reference: wisp_proto::environments::EnvironmentRef =
                serde_json::from_value(args["environment"].clone())?;
            if !is_safe_id(&reference.id) || reference.revision == 0 {
                bail!("Select a saved environment revision.");
            }
            let node = required(args, "node", 256)?;
            let host = self
                .resolve_peer_query(node)
                .await?
                .map(|p| p.endpoint_id)
                .unwrap_or_else(|| self.node_id.clone());
            (
                host,
                WorkerSpec::Environment {
                    environment: reference,
                    operator: operator.is_some(),
                    coordination: caller.policy.coordination,
                    replies_only: caller.policy.replies_only,
                    max_hops: caller.policy.max_hops,
                    max_thread_turns: caller.policy.max_thread_turns,
                },
            )
        } else {
            let driver = args["driver"]
                .as_str()
                .unwrap_or(&source.driver)
                .to_string();
            let host = match self.choose_worker_host(&driver, args).await?.as_deref() {
                Some(node) => self
                    .resolve_peer_query(node)
                    .await?
                    .map(|p| p.endpoint_id)
                    .unwrap_or_else(|| self.node_id.clone()),
                None => self.node_id.clone(),
            };
            let changes = if args["attach_workspace"].as_bool() == Some(true) {
                if self.is_scratch(&source.workspace_path) {
                    bail!("No checkout to attach.")
                }
                Some(
                    self.pack_local_workspace(Path::new(&source.workspace_path))
                        .await?,
                )
            } else {
                None
            };
            (
                host,
                WorkerSpec::Start {
                    driver,
                    model: serde_json::from_value(args["model"].clone())?,
                    effort: operator
                        .and_then(|form| form.effort.clone())
                        .or_else(|| args["effort"].as_str().map(str::to_owned)),
                    permission_mode: operator.and_then(|form| form.permission_mode.clone()),
                    coordination: caller
                        .policy
                        .coordination
                        .map(|c| wisp_proto::Coordination {
                            read_projects: false,
                            ..c
                        }),
                    checkout_id: serde_json::from_value(args["checkout_id"].clone())?,
                    changes,
                    new_task: args["new_task"].as_bool().unwrap_or(false),
                    identity_id: serde_json::from_value(args["identity_id"].clone())?,
                    replies_only: caller.policy.replies_only,
                    max_hops: caller.policy.max_hops,
                    max_thread_turns: caller.policy.max_thread_turns,
                },
            )
        };
        if operator.is_some_and(|form| form.node != destination) {
            bail!("The destination changed. Review the host before assigning.");
        }
        let limits = self.store.delegation_limits(sid)?;
        if !limits.permits(&destination) {
            bail!("The Manager does not allow assignments to this machine.");
        }
        let recipe = match &spec {
            WorkerSpec::Environment { environment, .. } => Some(environment),
            _ => None,
        };
        if !matches!(&spec, WorkerSpec::Existing { .. })
            && !limits.permits_launch(&destination, recipe)
        {
            bail!("Select an allowed environment for this Manager’s new workers.");
        }
        if slots > 0 && limits.depth < 2 {
            bail!("No further delegation depth for this Manager.");
        }
        if limits.depth == 0 || limits.workers == 0 {
            bail!("Delegation is disabled for this Manager.");
        }
        let now = now_ms();
        let a = Assignment {
            limits: limits.child(),
            environment: match &spec {
                WorkerSpec::Environment { environment, .. } => Some(environment.clone()),
                _ => None,
            },
            id,
            fingerprint,
            requester: Participant::from(&source),
            destination: destination.clone(),
            task_home: self.task_home(&source)?,
            worker: None,
            parent_id: parent.map(|p| p.id),
            ancestors,
            role,
            objective,
            acceptance,
            slots,
            created_at_ms: now,
            report: Report {
                phase: Phase::Preparing,
                forwarded_from: None,
                choices: vec![],
                version: 0,
                turn: 0,
                updated_at_ms: now,
                summary: String::new(),
                evidence: vec![],
            },
        };
        validate(&a)?;
        if destination != self.node_id {
            let info = self
                .work_on(&destination, wisp_proto::work::WorkOp::Describe)
                .await
                .context("Could not confirm destination support. No work sent.")?;
            if a.limits.is_some() && info["delegation_version"] != 1 {
                bail!(
                    "Update this machine to enforce the Manager’s delegation limits. No work sent."
                );
            }
            if a.environment.is_some() && info["environment_version"].as_u64().unwrap_or(0) < 1 {
                bail!("Update the worker host for saved environments. No work sent.");
            }
            let restricted_worker = matches!(
                &spec,
                WorkerSpec::Start {
                    coordination: Some(_),
                    ..
                }
            );
            if (operator.is_some() || !args["effort"].is_null() || restricted_worker)
                && info["worker_options"] != true
            {
                bail!("Update the destination to use explicit assignment settings.");
            }
            if info["agent_protocol"].as_u64().unwrap_or(0) < 1 {
                bail!(
                    "Update Wisp on that host for tracked assignments. No work sent. Use wisp_send for a question."
                )
            }
        }
        {
            let _guard = self.session_wake_lock(sid).await.lock_owned().await;
            let current = self.store.get_session(sid)?.context("Unknown requester")?;
            let access = current.policy.coordination();
            if current.summary.archived_at_ms.is_some()
                || self
                    .store
                    .work_value::<Task>(&format!("task:{}", current.summary.thread_id))?
                    .is_some_and(|t| t.archived)
            {
                bail!("Restore the requester before assigning work.");
            }
            if access != caller.policy.coordination() {
                bail!("Permissions changed. Review the assignment before sending.");
            }
            if !match &spec {
                WorkerSpec::Existing { .. } => access.assign,
                WorkerSpec::Start { .. } | WorkerSpec::Environment { .. } => access.spawn,
            } || (slots > 0 && !access.spawn)
            {
                bail!("This requester's Wisp permissions do not allow this assignment.");
            }
            if let Some(prior) = self.store.reserve_assignment(&a)? {
                return Ok(public(&prior));
            }
        }
        // The client can disconnect while the receiver prepares a checkout.
        // Finish this one reservation, including its durable receipt, even if
        // the MCP bridge has gone away.
        let sup = self.clone();
        tokio::spawn(async move { sup.dispatch_reserved(a, spec).await }).await?
    }

    async fn dispatch_reserved(self: &Arc<Self>, a: Assignment, spec: WorkerSpec) -> Result<Value> {
        let result = self.start_assignment(&a, spec).await;
        if let Err(err) = result {
            let current = self
                .store
                .assignment(&a.id)?
                .context("Missing assignment reservation")?;
            let phase = if a.destination == self.node_id || err.is::<super::mesh::PeerRejected>() {
                Phase::Failed
            } else {
                Phase::Unknown
            };
            if current.report.phase.active()
                && matches!(current.report.phase, Phase::Queued | Phase::Preparing)
            {
                let _ = self.store.update_assignment(
                    &current,
                    update(&current, phase, &err.to_string()),
                    false,
                );
            }
        }
        Ok(public(
            &self
                .store
                .assignment(&a.id)?
                .context("Missing assignment receipt")?,
        ))
    }

    async fn start_assignment(self: &Arc<Self>, a: &Assignment, spec: WorkerSpec) -> Result<()> {
        let address = match &spec {
            WorkerSpec::Existing { address, .. } => address.clone(),
            _ => None,
        };
        let prepared = self
            .agent_on(
                &a.destination,
                AgentOp::Prepare {
                    assignment: Box::new(a.clone()),
                    spec: Box::new(spec),
                },
            )
            .await?;
        let session: SessionSummary = serde_json::from_value(prepared["worker"].clone())?;
        if session.owner_node != a.destination || session.session_id == a.requester.session_id {
            bail!("The worker changed owner during preparation.")
        }
        if a.destination != self.node_id {
            self.emit_summary_only(session.clone(), false);
        }
        let assigned = self
            .store
            .bind_worker(a.clone(), Participant::from(&session), false)?;
        if let Some(reason) = prepared["setup_error"].as_str() {
            if assigned.report.phase.active() {
                self.store.update_assignment(
                    &assigned,
                    update(&assigned, Phase::Failed, reason),
                    false,
                )?;
            }
            return Ok(());
        }
        if assigned.report.phase != Phase::Queued || self.store.outgoing_message(&a.id)?.is_some() {
            return Ok(());
        }
        self.assignment_message(&assigned, a.message(), None, address)
            .await?;
        Ok(())
    }

    pub(super) async fn prepare_assignment(
        self: &Arc<Self>,
        actor: &str,
        a: Assignment,
        spec: WorkerSpec,
    ) -> Result<Value> {
        validate(&a)?;
        if a.requester.node != actor || a.destination != self.node_id {
            bail!("Invalid delegation route.")
        }
        let _id_lock = self
            .session_wake_lock(&format!("assignment:{}", a.id))
            .await
            .lock_owned()
            .await;
        if let Some(existing) = self.store.assignment(&a.id)? {
            if existing.requester != a.requester || existing.fingerprint != a.fingerprint {
                bail!("Conflicting reservation.")
            }
            if let Some(w) = existing.worker {
                let worker = self.tag_local(self.local_work_session(&w.session_id)?);
                if worker.generation != w.generation {
                    bail!("Agent moved after reservation.")
                }
                return Ok(json!({"worker":worker}));
            }
            if existing != a || actor != self.node_id {
                bail!("Reservation is no longer available.")
            }
        }
        let mut address = None;
        let mut configured = None;
        if !matches!(&spec, WorkerSpec::Existing { .. })
            && a.limits
                .as_ref()
                .is_some_and(|l| !l.permits_launch(&self.node_id, a.environment.as_ref()))
        {
            bail!("The selected environment is outside this assignment’s limits.")
        }
        if a.environment.as_ref()
            != match &spec {
                WorkerSpec::Environment { environment, .. } => Some(environment),
                _ => None,
            }
        {
            bail!("The assignment environment changed.");
        }
        let session = match spec {
            WorkerSpec::Environment {
                environment,
                operator,
                coordination,
                replies_only,
                max_hops,
                max_thread_turns,
            } => {
                let env = self
                    .resolve_environment(actor, &environment, !operator)
                    .await?;
                let defaults = SessionPolicy::default();
                let policy = SessionPolicy {
                    environment: Some(environment),
                    can_spawn: false,
                    coordination: coordination.map(|c| wisp_proto::Coordination {
                        read_projects: false,
                        ..c
                    }),
                    replies_only,
                    opening_message: replies_only.then(|| wisp_proto::OpeningMessage {
                        node: actor.into(),
                        sender: a.requester.session_id.clone(),
                        msg_id: a.id.clone(),
                        body: a.message(),
                    }),
                    max_hops: max_hops.min(defaults.max_hops),
                    max_thread_turns: max_thread_turns.min(defaults.max_thread_turns),
                    ..defaults
                };
                let primary = env.folders.first();
                let workspace = WorkspaceSpec {
                    path: primary.map(|f| f.path.clone()).unwrap_or_default(),
                    repo_url: None,
                };
                let worker = self
                    .spawn_session_with_opts_and_parent(
                        Some(a.role.clone()),
                        None,
                        env.driver.clone(),
                        env.model.clone(),
                        env.effort.clone(),
                        env.permission_mode.clone(),
                        workspace,
                        None,
                        policy,
                        None,
                        primary.is_some_and(|p| p.isolated),
                        None,
                        None,
                        None,
                    )
                    .await?;
                self.store.edit_work(
                    &format!("task:{}", worker.thread_id),
                    |task: &mut Task| {
                        *task = Task {
                            title: a.role.clone(),
                            objective: a.objective.clone(),
                            revision: 1,
                            anchor: worker.session_id.clone(),
                            updated_at_ms: now_ms(),
                            ..Task::default()
                        };
                        Ok(())
                    },
                )?;
                configured = Some(env);
                worker
            }
            WorkerSpec::Existing {
                session,
                generation,
                address: guard,
            } => {
                address = guard;
                if session == a.requester.session_id || a.ancestors.contains(&session) {
                    bail!("Choose a different agent.")
                }
                if a.slots > 0
                    && !self
                        .store
                        .get_session(&session)?
                        .is_some_and(|row| row.policy.may_start_workers())
                {
                    bail!("Choose a coordinator with permission to spawn or set slots to zero.")
                }
                let s = self.tag_local(self.local_work_session(&session)?);
                if s.generation != generation || s.archived_at_ms.is_some() {
                    bail!("Refresh the target or restore it from the archive first.")
                }
                if s.state == SessionState::Cold
                    && !self
                        .drivers
                        .descriptors()
                        .iter()
                        .any(|d| d.name == s.driver && d.health == DriverHealth::Ready)
                {
                    bail!("The agent's driver is not ready. Check wisp_agents before retrying.")
                }
                s
            }
            WorkerSpec::Start {
                driver,
                model,
                effort,
                permission_mode,
                coordination,
                checkout_id,
                changes,
                new_task,
                identity_id,
                replies_only,
                max_hops,
                max_thread_turns,
            } => {
                if !self
                    .drivers
                    .descriptors()
                    .iter()
                    .any(|d| d.name == driver && d.health == DriverHealth::Ready)
                {
                    bail!("The requested driver is not ready here. Check wisp_list_peers.")
                }
                if let Some(id) = &identity_id {
                    if !self.access(actor)?.manage || !self.directory()?.people.contains_key(id) {
                        bail!("Choose an accessible identity registered on this host.")
                    }
                }
                if changes
                    .as_ref()
                    .is_some_and(|delta| delta.source_node != actor)
                {
                    bail!("The patch must come from the requesting host.")
                }
                let checkout = checkout_id
                    .as_deref()
                    .map(|id| self.checkout(id))
                    .transpose()?;
                if checkout
                    .as_ref()
                    .is_some_and(|ws| ws.thread_id != a.requester.thread_id)
                {
                    bail!("Choose an attached checkout in the requesting task.")
                }
                let isolate = checkout.is_some() && changes.is_none();
                let workspace = WorkspaceSpec {
                    path: checkout.map(|ws| ws.path).unwrap_or_default(),
                    repo_url: None,
                };
                let defaults = SessionPolicy::default();
                let policy = SessionPolicy {
                    can_spawn: false,
                    coordination: coordination.map(|c| wisp_proto::Coordination {
                        read_projects: false,
                        ..c
                    }),
                    replies_only,
                    opening_message: replies_only.then(|| wisp_proto::OpeningMessage {
                        node: actor.into(),
                        sender: a.requester.session_id.clone(),
                        msg_id: a.id.clone(),
                        body: a.message(),
                    }),
                    max_hops: max_hops.min(defaults.max_hops),
                    max_thread_turns: max_thread_turns.min(defaults.max_thread_turns),
                    ..defaults
                };
                let worker = self
                    .spawn_session_with_opts_and_parent(
                        Some(a.role.clone()),
                        (!new_task).then(|| a.requester.thread_id.clone()),
                        driver,
                        model,
                        effort,
                        permission_mode,
                        workspace,
                        None,
                        policy,
                        changes,
                        isolate,
                        None,
                        (!new_task).then(|| a.requester.session_id.clone()),
                        None,
                    )
                    .await?;
                if let Some(id) = identity_id {
                    self.bind_existing(&worker.session_id, &id)?;
                }
                if !new_task && actor != self.node_id {
                    self.remember_home(&worker, &a.task_home)?;
                }
                if new_task {
                    self.store.edit_work(
                        &format!("task:{}", worker.thread_id),
                        |task: &mut Task| {
                            *task = Task {
                                title: a.role.clone(),
                                objective: a.objective.clone(),
                                revision: 1,
                                anchor: worker.session_id.clone(),
                                updated_at_ms: now_ms(),
                                ..Task::default()
                            };
                            Ok(())
                        },
                    )?;
                }
                worker
            }
        };
        let _lock = self
            .session_wake_lock(&session.session_id)
            .await
            .lock_owned()
            .await;
        if let Some(a) = &address {
            self.check_address(&session, a)?;
        }
        let bound = self
            .store
            .bind_worker(a, Participant::from(&session), true)?;
        drop(_lock);
        if let Some(env) = configured {
            let result = async {
                let mut ids = vec![];
                for folder in env.folders.iter().skip(1) {
                    let attached = self
                        .attach_checkout(
                            session.thread_id.clone(),
                            folder.path.clone(),
                            folder.isolated,
                            None,
                            None,
                        )
                        .await?;
                    ids.push(
                        attached["id"]
                            .as_str()
                            .context("No checkout receipt.")?
                            .to_owned(),
                    );
                }
                if env.share_writes {
                    self.set_agent_workspaces(
                        &session.session_id,
                        session.generation,
                        0,
                        ids.clone(),
                        true,
                    )
                    .await?;
                }
                self.configure_session(actor, &session, env, ids).await
            }
            .await;
            if let Err(err) = result {
                self.store.update_assignment(
                    &bound,
                    update(&bound, Phase::Failed, &err.to_string()),
                    false,
                )?;
                return Ok(json!({"worker":session,"setup_error":err.to_string()}));
            }
        }
        Ok(json!({"worker":session}))
    }

    /// Issue a normal message pinned to both participants, even when we
    /// haven't yet received the other host's directory broadcast.
    async fn assignment_message(
        self: &Arc<Self>,
        a: &Assignment,
        body: String,
        signal: Option<AssignmentSignal>,
        address: Option<wisp_proto::team::Address>,
    ) -> Result<String> {
        let worker = a.worker.as_ref().context("No worker was assigned.")?;
        let result = matches!(signal, Some(AssignmentSignal::Result { .. }));
        let steer = matches!(signal, Some(AssignmentSignal::Steer { .. }));
        let (from, to) = if result {
            (worker, &a.requester)
        } else {
            (&a.requester, worker)
        };
        let source = self.local_work_session(&from.session_id)?;
        if from.node != self.node_id || source.generation != from.generation {
            bail!("The sender moved.")
        }
        let (id, correlation_id, hop_count) = if result {
            let id = format!("res_{}", a.id);
            if self.store.outgoing_message(&id)?.is_some() {
                self.store.result_posted(&a.id)?;
                return Ok(id);
            }
            let hops = self
                .store
                .reply_hops(&from.session_id, &a.id, &to.node, &to.session_id)?;
            (id, Some(a.id.clone()), hops)
        } else if steer {
            (new_message_id(), None, 1)
        } else {
            (a.id.clone(), None, 1 + u32::try_from(a.ancestors.len())?)
        };
        let env = AgentEnvelope {
            msg_id: id.clone(),
            assignment: signal,
            address,
            thread_id: from.thread_id.clone(),
            correlation_id,
            from: ActorRef {
                node: self.node_id.clone(),
                session_id: Some(from.session_id.clone()),
                label: format!("{}@{} ({})", source.title, self.node_name, source.driver),
            },
            to: TargetRef::Session {
                session_id: to.session_id.clone(),
            },
            priority: if steer {
                DeliveryPriority::Interrupt
            } else {
                DeliveryPriority::Normal
            },
            body,
            workspace_ref: None,
            attachments: vec![],
            hop_count,
            expires_at_ms: now_ms() + 86_400_000,
        };
        let (ev, s) = self.store.post_message(&to.node, &from.session_id, &env)?;
        self.emit_local(ev, s);
        if result {
            self.store.result_posted(&a.id)?;
        }
        let route = if to.node == self.node_id {
            SessionOwner::Local
        } else {
            SessionOwner::Remote(to.node.clone())
        };
        self.send_posted(route, env).await?;
        Ok(id)
    }

    fn announce_result(self: &Arc<Self>, a: Assignment) {
        self.invalidate_work(&a.worker.as_ref().unwrap_or(&a.requester).session_id);
        let sup = self.clone();
        tokio::spawn(async move {
            let _lock = sup
                .session_wake_lock(&format!("result:{}", a.id))
                .await
                .lock_owned()
                .await;
            let outcome = match a.report.phase {
                Phase::Returned => "Turn ended",
                Phase::Completed => "Reported done",
                Phase::Failed => "Failed",
                Phase::Stopped => "Stopped",
                Phase::Blocked => "Blocked",
                _ => "Outcome unknown",
            };
            let mut body = format!("{} · {outcome}\n{}", a.role, a.report.summary);
            for check in &a.report.evidence {
                let status = check
                    .exit_code
                    .map(|n| format!("exit {n}"))
                    .unwrap_or_else(|| "exit unknown".to_owned());
                body.push_str(&format!("\n{} · {status}", check.run_id));
            }
            let signal = AssignmentSignal::Result {
                report: a.report.clone(),
            };
            if let Err(e) = sup.assignment_message(&a, body, Some(signal), None).await {
                warn!(id=%a.id,?e,"assignment result delivery failed");
            }
        });
    }

    pub(super) fn resume_results(self: &Arc<Self>) {
        if let Ok(items) = self.store.pending_results() {
            for a in items {
                self.announce_result(a);
            }
        }
    }

    pub(crate) fn recover_assignments(self: &Arc<Self>) -> Result<()> {
        for sid in self.store.pending_assignment_sessions()? {
            let sup = self.clone();
            tokio::spawn(async move {
                if let Err(err) = sup.drain_inbox(&sid).await {
                    warn!(?err, sid, "pending assignment paused during recovery");
                }
            });
        }
        self.resume_results();
        Ok(())
    }

    pub(super) fn turn_ended(
        self: &Arc<Self>,
        sid: &str,
        only: Option<&str>,
        phase: Phase,
        summary: &str,
    ) {
        let result = (|| -> Result<()> {
            let Some(a) = self.store.active_assignment(sid)? else {
                return Ok(());
            };
            if only.is_some_and(|id| id != a.id)
                || !matches!(
                    a.report.phase,
                    Phase::Running | Phase::NeedsApproval | Phase::Stopping
                )
            {
                return Ok(());
            }
            let phase = if self.store.awaiting_children(&a.id)? {
                Phase::Waiting
            } else {
                phase
            };
            let finished =
                self.store
                    .update_assignment(&a, update(&a, phase, summary), !phase.active())?;
            if !phase.active() {
                self.announce_result(finished);
            } else {
                self.share_progress(&finished);
            }
            Ok(())
        })();
        if let Err(err) = result {
            warn!(sid, ?err, "could not record assignment outcome")
        }
    }

    /// Intermediate states update the requester’s copy without consuming
    /// an inbox turn. Only the durable final reply wakes the requester.
    pub(super) fn share_progress(self: &Arc<Self>, a: &Assignment) {
        let Some(worker) = &a.worker else { return };
        self.invalidate_work(&worker.session_id);
        if worker.node != self.node_id || a.requester.node == self.node_id {
            return;
        }
        let op = AgentOp::Progress {
            id: a.id.clone(),
            worker: worker.session_id.clone(),
            report: a.report.clone(),
        };
        let dest = a.requester.node.clone();
        let sup = self.clone();
        tokio::spawn(async move {
            // Best effort. wisp_status reads the authoritative worker if
            // a progress notification was lost or arrived out of order.
            let _ = sup.agent_on(&dest, op).await;
        });
    }

    pub(super) fn accept_progress(
        &self,
        actor: &str,
        worker: &str,
        id: &str,
        report: Report,
    ) -> Result<Value> {
        let a = self.store.assignment(id)?.context("Unknown assignment")?;
        if a.requester.node != self.node_id
            || a.destination != actor
            || a.worker.as_ref().is_none_or(|w| w.session_id != worker)
            || !matches!(
                report.phase,
                Phase::Running | Phase::NeedsApproval | Phase::Waiting | Phase::Stopping
            )
            || report.summary.len() > 8192
            || report.evidence.len() > 12
        {
            bail!("Progress does not match this assignment.")
        }
        if a.report.phase.active() && report.version > a.report.version {
            self.store.update_assignment(&a, report, false)?;
        }
        Ok(json!({"received":true}))
    }

    pub(super) fn approval_progress(self: &Arc<Self>, sid: &str, waiting: bool) {
        let Ok(Some(a)) = self.store.active_assignment(sid) else {
            return;
        };
        let (phase, summary) = match (waiting, a.report.phase) {
            (true, Phase::Running) => (Phase::NeedsApproval, "Waiting for a human decision."),
            (false, Phase::NeedsApproval) => (Phase::Running, "Decision received."),
            _ => return,
        };
        if let Ok(updated) = self
            .store
            .update_assignment(&a, update(&a, phase, summary), false)
        {
            self.share_progress(&updated);
        }
    }

    fn assigned_by(&self, actor: &str, sid: &str, id: &str) -> Result<Assignment> {
        self.store
            .assignment(id)?
            .filter(|a| a.requester.session_id == sid && a.requester.node == actor)
            .context("Only the requester can control this assignment.")
    }

    pub(super) fn inspect_worker(&self, actor: &str, sid: &str, id: &str) -> Result<Assignment> {
        let a = self.assigned_by(actor, sid, id)?;
        if a.destination != self.node_id {
            bail!("This host does not run the worker.")
        }
        Ok(a)
    }

    pub(super) async fn stop_worker(
        self: &Arc<Self>,
        actor: &str,
        sid: &str,
        id: &str,
        turn: u64,
    ) -> Result<Value> {
        let a = self.inspect_worker(actor, sid, id)?;
        let worker = a
            .worker
            .as_ref()
            .context("The worker has not been confirmed yet.")?;
        let target = &worker.session_id;
        let _guard = self.session_wake_lock(target).await.lock_owned().await;
        // The worker may have resumed to process a child result while
        // the request was in flight or waiting for this lock.
        let current = self.inspect_worker(actor, sid, id)?;
        if current.report.turn != turn || current.worker != a.worker {
            bail!("The assigned turn changed. Check its current status before stopping it.")
        }
        let a = current;
        let s = self.local_work_session(target)?;
        if s.generation != worker.generation {
            bail!("This worker moved.")
        }
        let report = match a.report.phase {
            Phase::Queued => {
                let received = self.store.inbox_receipt(actor, sid, target, id)?.is_some();
                let stopped = self.store.update_assignment(
                    &a,
                    update(&a, Phase::Stopped, "Withdrawn before starting."),
                    received,
                )?;
                if received {
                    self.announce_result(stopped.clone());
                }
                stopped
            }
            Phase::Running
                if self.execution(target)?.is_some_and(|r| {
                    r.assignment.as_deref() == Some(id)
                        && matches!(
                            r.state,
                            super::environments::State::Verifying
                                | super::environments::State::Monitoring
                        )
                }) =>
            {
                let run = self.execution(target)?.context("No running check.")?;
                self.stop_execution_locked(&run)?;
                self.store.assignment(id)?.context("Missing assignment")?
            }
            Phase::Running if s.state == SessionState::Running => {
                let handle = self
                    .actors
                    .read()
                    .await
                    .get(target)
                    .cloned()
                    .context("No live driver.")?;
                let stopping = self.store.update_assignment(
                    &a,
                    update(&a, Phase::Stopping, "Stop requested."),
                    false,
                )?;
                if let Err(err) = handle.interrupt().await {
                    self.turn_ended(
                        target,
                        Some(id),
                        Phase::Unknown,
                        "Could not confirm the stop. Inspect the session.",
                    );
                    return Err(err);
                }
                stopping
            }
            _ => bail!(
                "No assigned turn can be stopped. Check its current status and outstanding approvals."
            ),
        };
        Ok(json!(report))
    }

    pub(super) async fn control_assignment(
        self: &Arc<Self>,
        sid: &str,
        id: &str,
        message: Option<&str>,
        expected_turn: Option<u64>,
    ) -> Result<Value> {
        let a = self.assigned_by(&self.node_id, sid, id)?;
        if !a.report.phase.active() || a.worker.is_none() {
            bail!("There is no active assignment to direct.")
        }
        let turn = expected_turn.unwrap_or(a.report.turn);
        if turn < a.report.turn {
            bail!("The assigned turn changed. Check wisp_status before acting.")
        }
        if let Some(body) = message {
            if body.trim().is_empty() || body.len() > 8192 {
                bail!("Provide a short steering message.")
            }
            let msg = self
                .assignment_message(
                    &a,
                    body.into(),
                    Some(AssignmentSignal::Steer {
                        id: a.id.clone(),
                        turn,
                    }),
                    None,
                )
                .await?;
            self.message_status(sid, &msg).await
        } else {
            let result = self
                .agent_on(
                    &a.destination,
                    AgentOp::Stop {
                        id: id.into(),
                        requester: sid.into(),
                        turn,
                    },
                )
                .await
                .map_err(|err| {
                    if a.destination == self.node_id || err.is::<super::mesh::PeerRejected>() {
                        err
                    } else {
                        err.context("Stop outcome unknown. Use wisp_status before trying again.")
                    }
                })?;
            let remote: Assignment = serde_json::from_value(result)?;
            Ok(public(&self.merge_status(a, remote)?))
        }
    }

    fn merge_status(&self, local: Assignment, other: Assignment) -> Result<Assignment> {
        if local.id != other.id
            || local.worker != other.worker
            || local.requester != other.requester
            || local.destination != other.destination
            || local.fingerprint != other.fingerprint
        {
            bail!("The destination returned a different assignment.")
        }
        if local.report.version < other.report.version && local.report.phase.active() {
            // A notification may win this race. Always read back the newest result.
            let _ = self.store.update_assignment(&local, other.report, false);
        }
        self.store
            .assignment(&local.id)?
            .context("Unknown assignment")
    }

    pub(super) async fn assignment_status(self: &Arc<Self>, sid: &str, id: &str) -> Result<Value> {
        let mut a = self
            .store
            .assignment(id)?
            .filter(|a| {
                a.requester.session_id == sid
                    || a.worker.as_ref().is_some_and(|w| w.session_id == sid)
            })
            .context("No such assignment for this session.")?;
        let mut unavailable = None;
        if a.destination != self.node_id && a.report.phase.active() && a.worker.is_some() {
            let inspect = self.agent_on(
                &a.destination,
                AgentOp::Inspect {
                    id: id.into(),
                    requester: sid.into(),
                },
            );
            match tokio::time::timeout(Duration::from_secs(4), inspect).await {
                Ok(Ok(row)) => a = self.merge_status(a, serde_json::from_value(row)?)?,
                Ok(Err(err)) => unavailable = Some(compact(&err.to_string(), 180)),
                Err(_) => unavailable = Some("Timed out. Last known state only.".into()),
            }
        }
        let mut data = public(&a);
        if matches!(
            a.report.phase,
            Phase::Blocked | Phase::Failed | Phase::Unknown
        ) {
            data["decision"] = match tokio::time::timeout(
                Duration::from_secs(4),
                self.decision_status(a.clone(), MAX_ACTIVE),
            )
            .await
            {
                Ok(Ok(state)) => json!(state),
                _ => json!("unavailable"),
            };
        }
        if let Some(error) = unavailable {
            data["unavailable"] = json!(error);
        }
        if a.requester.session_id == sid && self.store.outgoing_message(id)?.is_some() {
            data["delivery"] = self.message_status(sid, id).await?;
        }
        Ok(data)
    }

    pub(super) fn assignments_for(&self, sid: &str) -> Result<Value> {
        let assignments=self.store.session_assignments(sid)?.into_iter().take(12).map(|a|{
            json!({"id":a.id,"parent_id":a.parent_id,"role":a.role,"requester":a.requester,
                "worker":a.worker,"slots":a.slots,"phase":a.report.phase,"turn":a.report.turn,"objective":compact(&a.objective,250),
                "acceptance":compact(&a.acceptance,350),"summary":compact(&a.report.summary,300),
                "evidence_count":a.report.evidence.len(),"updated_at_ms":a.report.updated_at_ms,
                "check_decision":matches!(a.report.phase,Phase::Blocked | Phase::Failed | Phase::Unknown)})
        }).collect::<Vec<_>>();
        Ok(json!({"assignments":assignments,"max_active":MAX_ACTIVE}))
    }

    pub(super) fn report_execution(
        self: &Arc<Self>,
        run: &super::environments::Execution,
        phase: Phase,
        reason: &str,
    ) {
        let Some(id) = &run.assignment else { return };
        let result = (|| -> Result<()> {
            let Some(a) = self.store.active_assignment(&run.session)? else {
                return Ok(());
            };
            if a.id != *id || a.report.phase != Phase::Running {
                return Ok(());
            }
            // A host verifies the configured commands. It does not infer
            // fulfillment of a natural-language criterion from exit zero.
            let phase = if phase == Phase::Completed
                && run.pending.is_none()
                && !a.acceptance.trim().is_empty()
            {
                Phase::Returned
            } else {
                phase
            };
            let message = if matches!(phase, Phase::Completed | Phase::Returned) {
                let summary = run
                    .pending
                    .as_ref()
                    .map(|p| &p.summary)
                    .unwrap_or(&run.summary);
                format!("{reason} {summary}")
            } else {
                reason.into()
            };
            let mut report = update(&a, phase, &message);
            report.evidence = run.verified.clone();
            for e in run.pending.iter().flat_map(|p| p.evidence.iter()) {
                if report.evidence.len() < 12
                    && !report.evidence.iter().any(|v| v.run_id == e.run_id)
                {
                    report.evidence.push(e.clone());
                }
            }
            let current = self.store.update_assignment(&a, report, !phase.active())?;
            if phase.active() {
                self.share_progress(&current);
            } else {
                self.announce_result(current);
            }
            self.invalidate_work(&run.session);
            Ok(())
        })();
        if let Err(err) = result {
            warn!(id, ?err, "could not release verified result");
        }
    }

    pub(super) async fn report_assignment(
        self: &Arc<Self>,
        sid: &str,
        args: &Value,
    ) -> Result<Value> {
        let summary = required(args, "summary", 8000)?;
        let phase = match args["status"].as_str() {
            Some("progress") => Phase::Running,
            Some("completed") => Phase::Completed,
            Some("blocked") => Phase::Blocked,
            Some("failed") => Phase::Failed,
            _ => bail!("Choose progress, completed, blocked or failed."),
        };
        let _lock = self.session_wake_lock(sid).await.lock_owned().await;
        let s = self.local_work_session(sid)?;
        let a = self
            .store
            .active_assignment(sid)?
            .context("No active assignment for this worker.")?;
        if a.report.phase != Phase::Running
            || s.state != SessionState::Running
            || (!args["assignment_id"].is_null() && args["assignment_id"] != a.id)
        {
            bail!("Check the current assignment with wisp_context.")
        }
        if !phase.active() && self.store.awaiting_children(&a.id)? {
            bail!("Wait for child results before reporting the final outcome.")
        }
        let mut report = update(&a, phase, summary);
        if !args["choices"].is_null() {
            let choices: Vec<String> = serde_json::from_value(args["choices"].clone())?;
            if phase != Phase::Blocked
                || !args["forwarded_from"].is_null()
                || choices.len() > 4
                || choices.iter().any(|c| {
                    c.trim().is_empty() || c.len() > 120 || c.chars().any(char::is_control)
                })
            {
                bail!(
                    "Only the original blocked worker may suggest up to four short text answers."
                );
            }
            report.choices = choices;
        }
        if !args["forwarded_from"].is_null() {
            let child = self
                .store
                .assignment(identifier(args, "forwarded_from")?)?
                .context("Unknown child assignment.")?;
            if phase != Phase::Blocked
                || child.report.phase != Phase::Blocked
                || child.parent_id.as_ref() != Some(&a.id)
                || child.requester.session_id != sid
                || child.requester.node != self.node_id
            {
                bail!("Only an immediate child's blocked report can be passed up.");
            }
            report.forwarded_from = Some(child.id);
        }
        if !args["evidence"].is_null() {
            let refs = args["evidence"]
                .as_array()
                .context("Expected a list of recorded results.")?;
            if refs.len() > 12 {
                bail!("Choose at most 12 recorded results.")
            }
            report.evidence.clear();
            for item in refs {
                let run = identifier(item, "run_id")?;
                let reference = if !item["checkout_id"].is_null() {
                    let checkout = self.checkout(identifier(item, "checkout_id")?)?;
                    if checkout.thread_id != s.thread_id {
                        bail!("Select a checkout from this task.")
                    }
                    let data = self.check_summary(&checkout.id).await?;
                    let row = data["items"]
                        .as_array()
                        .and_then(|runs| {
                            runs.iter()
                                .find(|v| v["id"] == run && v["finished_at_ms"].is_i64())
                        })
                        .context("No finished check with that ID in this checkout.")?;
                    super::checks::recorded_evidence(row)?
                } else {
                    if !run.starts_with("run_") {
                        bail!("Expected a Wisp command run ID.")
                    }
                    let (exit_code, finished) = self
                        .store
                        .command_receipt(sid, run)?
                        .context("No recorded command result in this session.")?;
                    Evidence {
                        node: self.node_id.clone(),
                        run_id: run.into(),
                        session_id: sid.into(),
                        checkout_id: None,
                        exit_code,
                        revision: None,
                        inputs: vec![],
                        finished_at_ms: Some(finished),
                    }
                };
                report.evidence.push(reference);
            }
        }
        if phase == Phase::Completed && self.defer_completion(sid, &a.id, &report)? {
            let mut receipt = public(&a);
            receipt["checks_pending"] = json!(true);
            return Ok(receipt);
        }
        let current = self.store.update_assignment(&a, report, !phase.active())?;
        if !phase.active() {
            self.announce_result(current.clone());
        } else {
            self.share_progress(&current);
        }
        Ok(public(&current))
    }
}
