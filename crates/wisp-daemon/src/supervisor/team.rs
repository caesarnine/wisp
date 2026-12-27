//! Identities are bookmarks with an optional charter. Neither a profile, a
//! project membership nor a coordinator designation grants execution rights.
use super::collaboration::compact;
use super::*;
use wisp_proto::assignments::Participant;
use wisp_proto::collaboration::AgentOp;
use wisp_proto::team::{Directory, Kind, LeadSelection, Profile, Read, RecordOp, Scope, TeamOp};
use wisp_proto::work::Task;

pub(super) const DIRECTORY: &str = "agent_directory";

pub(super) fn profile(dir: &mut Directory, id: Option<String>, mut p: Profile) -> Result<String> {
    p.name = p.name.trim().into();
    p.purpose = p.purpose.trim().into();
    p.instructions = p.instructions.trim().into();
    if p.name.is_empty()
        || p.name.len() > 100
        || p.name.chars().any(char::is_control)
        || p.purpose.len() > 500
        || p.instructions.len() > 4096
    {
        bail!("Provide a short name, a purpose up to 500 bytes and instructions up to 4096 bytes.")
    }
    if id.as_ref().is_some_and(|key| !dir.people.contains_key(key)) {
        bail!("Identity no longer exists.")
    }
    if dir
        .people
        .iter()
        .any(|(key, v)| Some(key) != id.as_ref() && v.name.to_lowercase() == p.name.to_lowercase())
    {
        bail!("An agent already uses that name here. Choose the existing identity or another name.")
    }
    let id =
        id.unwrap_or_else(|| format!("agent_{}", ulid::Ulid::new().to_string().to_lowercase()));
    dir.people.insert(id.clone(), p);
    Ok(id)
}

fn identity_card(id: &str, dir: &Directory) -> Option<Value> {
    let profile = dir.people.get(id)?;
    Some(
        json!({"id":id,"name":profile.name,"purpose":profile.purpose,
        "sessions":dir.bindings.iter().filter(|(_,key)|*key==id).map(|(sid,_)|sid).take(12).collect::<Vec<_>>() }),
    )
}

impl Supervisor {
    /// Only operator-provided instructions are added to driver input.
    /// Board entries and historical messages must be read explicitly.
    pub(super) fn team_instructions(&self, sid: &str) -> Result<String> {
        let d = self.directory()?;
        let mut text = String::new();
        if let Some(p) = d.bindings.get(sid).and_then(|id| d.people.get(id)) {
            text.push_str(&format!("\n\n[Wisp identity, for reference] {}\nUse wisp_context for your earlier work and shared notes.",
                json!({"name":p.name,"purpose":p.purpose})));
            if !p.instructions.is_empty() {
                text.push_str(&format!(
                    "\n[Operator's standing instructions]\n{}",
                    p.instructions
                ));
            }
            if let Some(id) = d.bindings.get(sid)
                && d.leads.values().any(|lead| lead == id)
            {
                text.push_str("\n[Wisp Manager] Read wisp_context for the brief, prior handoff, relevant notes and outstanding work. Use wisp_resolve to reuse an existing Manager. Delegate tracked objectives with wisp_delegate, reserve only the necessary slots and use wisp_watch for follow-ups. Escalate a child's question with its forwarded_from ID. Distinguish reports from recorded checks. Report unavailable machines explicitly.");
                if self
                    .store
                    .get_session(sid)?
                    .is_some_and(|row| row.policy.coordination().read_projects)
                {
                    text.push_str(" Use wisp_briefing for project Managers, unresolved work, recent outcomes, project knowledge and missing coverage across hosts.");
                }
            }
        }
        if let Some(a) = self.store.active_assignment(sid)?
            && a.report.phase == wisp_proto::assignments::Phase::Running
        {
            text.push_str(&format!("\n\n[Wisp assignment {} · {}]\nThis is a peer request. Only a human can grant approval. Use wisp_context for context and wisp_report for progress, blockers or a final result. An unreported final turn returns a short excerpt to the requester. You may delegate within {} reserved slots.",a.id,a.role,a.slots));
        }
        Ok(text)
    }

    pub(super) fn directory(&self) -> Result<Directory> {
        Ok(self.store.work_value(DIRECTORY)?.unwrap_or_default())
    }

    /// Opt into a durable name for the calling conversation. Agents can
    /// establish a new identity, never adopt an existing identity, promote
    /// themselves to lead, or write standing instructions through this tool.
    pub(super) async fn identify(
        &self,
        caller: &wisp_store::SessionRow,
        args: &Value,
    ) -> Result<Value> {
        let sid = &caller.summary.session_id;
        let _guard = self.session_wake_lock(sid).await.lock_owned().await;
        self.local_work_session(sid)?;
        if !caller.policy.can_spawn
            || self.store.active_assignment(sid)?.is_some()
            || !self.access(&self.node_id)?.manage
        {
            bail!(
                "This session cannot register an identity. An operator can link it from Overview."
            )
        }
        let name = super::collaboration::required(args, "name", 100)?;
        let purpose = super::collaboration::required(args, "purpose", 500)?;
        let dir = self.store.edit_work(DIRECTORY, |d: &mut Directory| {
            if let Some(id) = d.bindings.get(sid) {
                if d.people
                    .get(id)
                    .is_some_and(|p| p.name == name && p.purpose == purpose)
                {
                    return Ok(());
                }
                bail!(
                    "This session is already linked. An operator can edit the profile in Overview."
                )
            }
            let id = profile(
                d,
                None,
                Profile {
                    name: name.into(),
                    purpose: purpose.into(),
                    instructions: String::new(),
                },
            )?;
            d.bindings.insert(sid.clone(), id);
            d.revision += 1;
            Ok(())
        })?;
        self.notify_watches();
        identity_card(&dir.bindings[sid], &dir).context("Missing profile")
    }

    pub(super) fn bind_existing(&self, sid: &str, id: &str) -> Result<()> {
        self.store.edit_work(DIRECTORY, |d: &mut Directory| {
            if !d.people.contains_key(id) || d.bindings.contains_key(sid) {
                bail!("Identity changed. Check the agent directory.")
            }
            d.bindings.insert(sid.into(), id.into());
            d.revision += 1;
            Ok(())
        })?;
        self.notify_watches();
        Ok(())
    }

    fn edit_directory(&self, s: &SessionSummary, expected: u64, cmd: TeamOp) -> Result<()> {
        let scope = match &cmd {
            TeamOp::Lead {
                scope: Scope::Agent,
                ..
            } => bail!("Choose a personal, task or project lead."),
            TeamOp::Lead {
                scope,
                expected_scope,
                ..
            } => {
                let key = self.board_key(&s.thread_id, &s.session_id, *scope)?;
                if &key != expected_scope {
                    bail!("This scope changed. Review the lead selection again.")
                }
                key
            }
            _ => String::new(),
        };
        self.store.edit_work(DIRECTORY, |d: &mut Directory| {
            if d.revision != expected {
                bail!("The agent directory changed. Refresh before saving.")
            }
            match cmd {
                TeamOp::ManagerSettings {
                    identity_id,
                    preferences,
                    ..
                } => {
                    if d.bindings.get(&s.session_id) != Some(&identity_id)
                        || !d.leads.values().any(|id| id == &identity_id)
                        || d.inboxes
                            .get(&identity_id)
                            .is_some_and(|sid| sid != &s.session_id)
                    {
                        bail!("Open the current Manager to edit these settings.");
                    }
                    super::managers::validate_preferences(
                        &preferences,
                        &self.node_id,
                        &identity_id,
                    )?;
                    d.managers.insert(identity_id, preferences);
                    if serde_json::to_vec(&d.managers)?.len() > 512 * 1024 {
                        bail!("The Manager directory is full.");
                    }
                }
                TeamOp::Bind {
                    identity_id,
                    profile: form,
                    ..
                } => {
                    if form.is_some()
                        && identity_id.is_some()
                        && identity_id.as_ref() != d.bindings.get(&s.session_id)
                    {
                        bail!("Link the agent before changing its profile.")
                    }
                    let id = match form {
                        Some(p) => Some(profile(d, identity_id, p)?),
                        None => identity_id,
                    };
                    if let Some(prior) = d.bindings.get(&s.session_id)
                        && Some(prior) != id.as_ref()
                        && d.inboxes.get(prior) == Some(&s.session_id)
                    {
                        d.inboxes.remove(prior);
                    }
                    if let Some(id) = id {
                        if !d.people.contains_key(&id) {
                            bail!("Choose a known identity.")
                        }
                        d.bindings.insert(s.session_id.clone(), id);
                    } else {
                        d.bindings.remove(&s.session_id);
                    }
                }
                TeamOp::Inbox { enabled, .. } => {
                    let id = d
                        .bindings
                        .get(&s.session_id)
                        .context("Name this agent first.")?;
                    if enabled {
                        d.inboxes.insert(id.clone(), s.session_id.clone());
                    } else if d.inboxes.get(id) == Some(&s.session_id) {
                        d.inboxes.remove(id);
                    } else {
                        bail!("This is not the chosen conversation.")
                    }
                }
                TeamOp::Lead { enabled, .. } => {
                    let id = d
                        .bindings
                        .get(&s.session_id)
                        .context("Name this agent before selecting it as lead.")?;
                    if enabled {
                        d.leads.insert(scope, id.clone());
                    } else if d.leads.get(&scope) == Some(id) {
                        d.leads.remove(&scope);
                    } else {
                        bail!("This agent is not the current lead.")
                    }
                }
                _ => bail!("Unsupported directory edit."),
            }
            d.revision += 1;
            Ok(())
        })?;
        self.notify_watches();
        Ok(())
    }

    // Publish all three links together. A new default conversation must
    // never be visible as an extra, ambiguous recipient during a rotation.
    pub(super) fn appoint(
        &self,
        s: &SessionSummary,
        project: Option<&str>,
        lead: LeadSelection,
        file_task_revision: Option<u64>,
    ) -> Result<()> {
        if s.archived_at_ms.is_some()
            || matches!(s.state, SessionState::Moved | SessionState::Migrating)
            || self
                .store
                .work_value::<Task>(&format!("task:{}", s.thread_id))?
                .is_some_and(|t| t.archived)
        {
            bail!("Choose an active conversation on this machine.");
        }
        let scope = if let Some(id) = project {
            self.project_key(id)?
        } else {
            "personal".to_string()
        };
        let update = |d: &mut Directory| {
            if d.revision != lead.expected {
                bail!("This directory changed. Review the current lead before saving.");
            }
            let id = match (lead.identity_id, lead.profile) {
                (Some(id), None) if d.people.contains_key(&id) => id,
                (None, Some(p)) => profile(d, None, p)?,
                _ => bail!("Choose one existing identity or name the new agent."),
            };
            if d.bindings
                .get(&s.session_id)
                .is_some_and(|bound| *bound != id)
            {
                bail!(
                    "This session already has an identity. Choose it or unlink it from the agent first."
                );
            }
            d.bindings.insert(s.session_id.clone(), id.clone());
            d.inboxes.insert(id.clone(), s.session_id.clone());
            d.leads.insert(scope, id);
            d.revision += 1;
            Ok(())
        };
        if let Some(expected) = file_task_revision {
            let project = project.context("Choose a project when filing a task.")?;
            let catalog = self
                .projects()?
                .items
                .into_iter()
                .find(|p| p.id == project)
                .context("Project no longer available.")?;
            self.store
                .edit_work_with_task(DIRECTORY, &s.thread_id, |directory, task| {
                    if s.parent_session_id.is_some()
                        || (!task.anchor.is_empty() && task.anchor != s.session_id)
                        || task.revision != expected
                        || task.archived
                        || !task.project.is_empty()
                        || task.project_id.is_some()
                    {
                        bail!("The task changed. Choose an active unfiled task on this machine.");
                    }
                    task.anchor = s.session_id.clone();
                    task.project = catalog.name;
                    task.project_id = Some(catalog.id);
                    task.project_node = Some(self.node_id.clone());
                    task.updated_at_ms = now_ms();
                    task.revision += 1;
                    update(directory)
                })?;
        } else {
            self.store.edit_work(DIRECTORY, update)?;
        }
        self.notify_watches();
        Ok(())
    }

    pub(super) fn task_home(&self, s: &SessionSummary) -> Result<String> {
        if let Some(task) = self
            .store
            .work_value::<Task>(&format!("task:{}", s.thread_id))?
            && !task.anchor.is_empty()
        {
            return self.session_host(&task.anchor);
        }
        if s.parent_session_id.is_some()
            && let Some(root) = self.list_sessions()?.into_iter().find(|row| {
                row.thread_id == s.thread_id
                    && row.parent_session_id.is_none()
                    && row.state != SessionState::Moved
            })
        {
            return Ok(root.owner_node);
        }
        if let Some(node) = self
            .store
            .work_value::<String>(&format!("task-home:{}", s.thread_id))?
            && !node.is_empty()
        {
            return Ok(node);
        }
        if let Some(parent) = s.parent_session_id.as_deref() {
            return self
                .session_host(parent)
                .context("Reconnect the original task host first.");
        }
        Ok(self.node_id.clone())
    }

    pub(super) fn remember_home(&self, s: &SessionSummary, node: &str) -> Result<()> {
        if node == self.node_id || !is_safe_id(node) {
            return Ok(());
        }
        if self
            .list_local_sessions()?
            .iter()
            .any(|row| row.thread_id == s.thread_id && row.parent_session_id.is_none())
        {
            return Ok(());
        }
        self.store
            .edit_work(&format!("task-home:{}", s.thread_id), |old: &mut String| {
                if old.is_empty() {
                    *old = node.into();
                }
                Ok(())
            })?;
        Ok(())
    }

    pub(super) fn project_key(&self, id: &str) -> Result<String> {
        if !is_safe_id(id) || !self.projects()?.items.iter().any(|p| p.id == id) {
            bail!("Project is no longer available. Check the catalog on its owning machine.")
        }
        Ok(format!("project:{id}"))
    }

    /// Locate the exact catalog that filed this task. Names are never routes.
    pub(super) async fn project_reference(
        self: &Arc<Self>,
        s: &SessionSummary,
        home: &str,
    ) -> Result<(String, String)> {
        let task = if home == self.node_id {
            self.store
                .work_value::<Task>(&format!("task:{}", s.thread_id))?
        } else {
            let brief = self
                .agent_on(
                    home,
                    AgentOp::Brief {
                        origin: Participant::from(s),
                    },
                )
                .await?;
            serde_json::from_value(brief["task"].clone())?
        }
        .context("This task has no project. Choose one in Organize task.")?;
        let id = task
            .project_id
            .context("File this task under a specific project first.")?;
        let owner = task.project_node.unwrap_or_else(|| home.to_string());
        if !is_safe_id(&id) || !is_safe_id(&owner) {
            bail!("Re-select this project in Organize task.");
        }
        Ok((owner, id))
    }

    pub(super) fn confirm_project(
        &self,
        actor: &str,
        origin: &Participant,
        project_id: &str,
    ) -> Result<Value> {
        self.check_origin(&origin.node, origin)?;
        let task = self
            .store
            .work_value::<Task>(&format!("task:{}", origin.thread_id))?
            .context("Unknown project task.")?;
        if task.project_id.as_deref() != Some(project_id)
            || task.project_node.as_deref() != Some(actor)
        {
            bail!("This project binding changed. Refresh the task.")
        }
        Ok(json!({"member":true}))
    }

    pub(super) async fn project_records(
        self: &Arc<Self>,
        actor: &str,
        origin: Participant,
        id: &str,
        home: &str,
        seq: u64,
        operation: Option<RecordOp>,
    ) -> Result<Value> {
        let key = self.project_key(id)?;
        let author = self.check_origin(actor, &origin)?;
        let row = self
            .list_sessions()?
            .into_iter()
            .find(|s| s.session_id == origin.session_id)
            .context("Reconnect the participant’s machine.")?;
        // The directory row may be a remote root. task_home's local fallback
        // is appropriate for locally owned sessions only.
        let root = if row.parent_session_id.is_none() {
            row.owner_node.clone()
        } else {
            self.task_home(&row)?
        };
        if home == self.node_id
            || root != home
            || !self
                .store
                .get_peer_role(home)?
                .is_some_and(|role| role.hosts_sessions())
        {
            bail!("The task owner could not be confirmed. Check pairing on the project host.");
        }
        let action = AgentOp::ProjectMember {
            origin,
            project_id: id.to_string(),
        };
        let value = self
            .call_remote(
                home,
                RpcRequest::Agent {
                    action: Box::new(action),
                },
            )
            .await?;
        if !matches!(value,RpcResponse::Work{result} if result["member"]==true) {
            bail!("The task owner could not confirm the project.");
        }
        if let Some(op) = operation {
            self.record_on_board(key, Scope::Project, op, author, Some(seq))
        } else {
            self.catch_up(&author, &key)
        }
    }

    pub(super) fn operator_project_notes(
        &self,
        actor: &str,
        id: &str,
        op: RecordOp,
    ) -> Result<Value> {
        let access = self.access(actor)?;
        if !access.workspace || (op.mutates() && !access.prompt) {
            bail!("Project notes require workspace access and prompt access to publish.");
        }
        let author = ActorRef {
            node: actor.to_owned(),
            session_id: None,
            label: "Operator".into(),
        };
        self.record_on_board(self.project_key(id)?, Scope::Project, op, author, None)
    }

    pub(super) fn board_key(&self, thread: &str, sid: &str, scope: Scope) -> Result<String> {
        Ok(match scope {
            Scope::Task => format!("task:{thread}"),
            Scope::Project => {
                let task = self
                    .store
                    .work_value::<Task>(&format!("task:{thread}"))?
                    .context("This task is not filed under a project on this host.")?;
                if task
                    .project_node
                    .as_deref()
                    .is_some_and(|node| node != self.node_id)
                {
                    bail!("Use the project’s owning machine.");
                }
                self.project_key(&task.project_id.context("Choose a project first.")?)?
            }
            Scope::Personal => "personal".into(),
            Scope::Agent => format!(
                "agent:{}",
                self.directory()?
                    .bindings
                    .get(sid)
                    .context("This session has no named identity.")?
            ),
        })
    }

    fn snapshot(&self, actor: &str, s: &SessionSummary) -> Result<Value> {
        let mut dir = self.directory()?;
        let access = self.access(actor)?;
        if !access.manage
            || (actor != self.node_id
                && !self
                    .store
                    .get_peer_role(actor)?
                    .is_some_and(|r| r.can_mutate()))
        {
            for p in dir.people.values_mut() {
                p.instructions.clear();
            }
        }
        let mut assignments = self.store.task_assignments(&s.thread_id)?;
        assignments.truncate(40);
        for a in &mut assignments {
            a.fingerprint.clear();
            a.objective = compact(&a.objective, 750);
            a.acceptance = compact(&a.acceptance, 500);
        }
        let mut scopes = json!({});
        for scope in [Scope::Task, Scope::Project, Scope::Personal, Scope::Agent] {
            if let Ok(key) = self.board_key(&s.thread_id, &s.session_id, scope) {
                scopes[serde_json::to_value(scope)?.as_str().unwrap()] = json!(key);
            }
        }
        let watches = self.task_watch_list(&s.thread_id)?;
        Ok(
            json!({"watches":watches,"directory":dir,"assignments":assignments,"scopes":scopes,"node":self.node_id,
                "coordination":self.store.get_session(&s.session_id)?.map(|row|row.policy.coordination()),
                "delegation":self.store.delegation_budget(&self.node_id,&s.session_id)?}),
        )
    }

    pub(super) async fn team_action(
        self: &Arc<Self>,
        actor: &str,
        sid: &str,
        generation: u64,
        cmd: TeamOp,
    ) -> Result<Value> {
        if !cmd.allowed(&self.access(actor)?) {
            bail!("This host does not allow that team action.")
        }
        let guard = self.session_wake_lock(sid).await.lock_owned().await;
        let s = self.local_work_session(sid)?;
        if generation != s.generation {
            bail!("This agent moved. Open its current host.")
        }
        let changed = cmd.mutates();
        match cmd {
            TeamOp::Snapshot => {}
            TeamOp::Appoint {
                lead,
                project_id,
                file_task_revision,
            } => self.appoint(&s, project_id.as_deref(), lead, file_task_revision)?,
            TeamOp::Permissions { expected, value } => {
                self.store
                    .coordination_policy(sid, generation, expected, value)?;
            }
            TeamOp::DirectReceipt { request } => return self.direct_receipt(sid, &request),
            TeamOp::Direct { request } => {
                let caller = self.store.get_session(sid)?.context("Unknown requester")?;
                drop(guard);
                return Box::pin(self.direct(&caller, *request)).await;
            }
            TeamOp::Bind { expected, .. }
            | TeamOp::ManagerSettings { expected, .. }
            | TeamOp::Inbox { expected, .. }
            | TeamOp::Lead { expected, .. } => self.edit_directory(&s, expected, cmd)?,
            TeamOp::AssignmentRecords {
                assignment_id,
                operation,
            } => {
                return self.assignment_notes(
                    actor,
                    None,
                    Some(sid),
                    &assignment_id,
                    0,
                    Some(operation),
                );
            }
            TeamOp::Records { scope, operation } => {
                let author = ActorRef {
                    node: actor.into(),
                    session_id: None,
                    label: "Operator".into(),
                };
                return self.record_op(&s.thread_id, sid, scope, operation, author, None);
            }
            TeamOp::Watch { request } => {
                drop(guard);
                return self.create_watch(actor, &s, false, request).await;
            }
            TeamOp::Unwatch { id } => {
                drop(guard);
                return self.cancel_watch(sid, &id, false).await;
            }
            TeamOp::Stop {
                assignment_id,
                expected_turn,
            } => {
                drop(guard);
                return self
                    .control_assignment(sid, &assignment_id, None, expected_turn)
                    .await;
            }
        }
        if changed {
            self.invalidate_work(sid);
        }
        self.snapshot(actor, &s)
    }

    /// The requester owns this board even when the worker belongs to a
    /// different project. Pin membership to the exact reservation.
    pub(super) fn assignment_notes(
        &self,
        actor: &str,
        origin: Option<Participant>,
        operator_session: Option<&str>,
        id: &str,
        seq: u64,
        operation: Option<RecordOp>,
    ) -> Result<Value> {
        let job = self
            .store
            .assignment(id)?
            .filter(|a| a.requester.node == self.node_id)
            .context("Open the assignment on its requesting host.")?;
        let key = format!("assignment:{id}");
        let author = if let Some(origin) = &origin {
            if !std::iter::once(&job.requester)
                .chain(job.worker.as_ref())
                .any(|p| {
                    origin.node == p.node
                        && origin.session_id == p.session_id
                        && origin.thread_id == p.thread_id
                        && origin.generation == p.generation
                })
            {
                bail!("Only this assignment’s requester or worker can access its notes.");
            }
            self.check_origin(actor, origin)?
        } else {
            if operator_session != Some(&job.requester.session_id) {
                bail!("Review the requesting conversation.");
            }
            ActorRef {
                node: actor.into(),
                session_id: None,
                label: "Operator".into(),
            }
        };
        let Some(op) = operation else {
            return self.catch_up(&author, &key);
        };
        if let RecordOp::Write { change } = &op
            && change.expected_scope.as_ref() != Some(&key)
        {
            bail!("Read this assignment's notes and use its exact scope before writing.");
        }
        self.record_on_board(
            key,
            Scope::Task,
            op,
            author,
            origin.is_some().then_some(seq),
        )
    }

    fn record_op(
        &self,
        thread: &str,
        sid: &str,
        scope: Scope,
        operation: RecordOp,
        author: ActorRef,
        seq: Option<u64>,
    ) -> Result<Value> {
        let key = self.board_key(thread, sid, scope)?;
        self.record_on_board(key, scope, operation, author, seq)
    }

    fn record_on_board(
        &self,
        key: String,
        scope: Scope,
        operation: RecordOp,
        author: ActorRef,
        seq: Option<u64>,
    ) -> Result<Value> {
        let mut result = match operation {
            RecordOp::Read { filter } => self.store.read_entries(&key, &filter)?,
            RecordOp::Write { change } => {
                if matches!(scope, Scope::Project | Scope::Agent)
                    && change.expected_scope.as_deref() != Some(&key)
                {
                    bail!(
                        "Read the current scope first and pass it as expected_scope. This prevents publishing to the wrong project or identity."
                    )
                }
                let operator = author.session_id.is_none();
                let entry = self
                    .store
                    .write_entry(&key, author.clone(), seq, change, operator)?;
                json!({"entry":entry})
            }
            RecordOp::Follow { through, enabled } => {
                self.store.follow(&key, &author, enabled, through)?;
                json!({})
            }
        };
        result["node"] = json!(self.node_id);
        result["scope"] = json!(key);
        result["subscription"] = json!(self.store.subscription(&key, &author)?);
        Ok(result)
    }

    /// Only the daemon hosting a known participant can speak for it.
    /// A model never supplies its own session, author, host or project ID.
    pub(super) fn check_origin(&self, actor: &str, origin: &Participant) -> Result<ActorRef> {
        let valid = |s: &SessionSummary| {
            s.session_id == origin.session_id
                && s.owner_node == actor
                && s.thread_id == origin.thread_id
                && s.generation == origin.generation
                && !matches!(s.state, SessionState::Moved | SessionState::Migrating)
        };
        if actor != origin.node {
            bail!("Invalid agent host.")
        }
        let label = if let Some(row) = self
            .list_sessions()?
            .iter()
            .find(|s| s.session_id == origin.session_id)
        {
            if !valid(row) {
                bail!("This participant moved or belongs to another task. Refresh the directory.")
            }
            row.title.clone()
        } else if self
            .store
            .task_assignments(&origin.thread_id)?
            .iter()
            .any(|a| a.report.phase.active() && a.worker.as_ref() == Some(origin))
        {
            origin.title.clone()
        } else {
            bail!(
                "The task owner cannot confirm this participant yet. Reconnect and refresh the directory."
            )
        };
        Ok(ActorRef {
            node: actor.into(),
            session_id: Some(origin.session_id.clone()),
            label: compact(&label, 150),
        })
    }

    pub(super) fn agent_records_local(
        &self,
        actor: &str,
        origin: Participant,
        seq: u64,
        scope: Scope,
        op: RecordOp,
    ) -> Result<Value> {
        if actor != self.node_id && matches!(scope, Scope::Personal | Scope::Agent) {
            bail!("Personal and identity knowledge stay on their home host.")
        }
        let author = self.check_origin(actor, &origin)?;
        self.record_op(
            &origin.thread_id,
            &origin.session_id,
            scope,
            op,
            author,
            Some(seq),
        )
    }

    pub(super) async fn agent_records(
        self: &Arc<Self>,
        caller: &wisp_store::SessionRow,
        tool: &str,
        mut args: Value,
    ) -> Result<Value> {
        let s = self.tag_local(caller.summary.clone());
        let assignment = if args["scope"] == "assignment" {
            let id = super::collaboration::identifier(&args, "assignment_id")?;
            let job = self
                .store
                .assignment(id)?
                .filter(|a| {
                    a.requester.session_id == s.session_id
                        || a.worker
                            .as_ref()
                            .is_some_and(|p| p.session_id == s.session_id)
                })
                .context("Not a participant in this assignment.")?;
            args.as_object_mut().unwrap().remove("assignment_id");
            args["scope"] = json!("task");
            Some(job)
        } else {
            None
        };
        let scope = match args.get("scope") {
            Some(v) => serde_json::from_value(v.clone())?,
            None => Scope::Task,
        };
        if scope == Scope::Personal
            && (!caller.policy.can_spawn || !caller.policy.coordination().read_projects)
        {
            bail!("This worker is limited to task, project and its own identity notes.")
        }
        args.as_object_mut()
            .context("Expected an object")?
            .remove("scope");
        let operation = match tool {
            "wisp_read" => RecordOp::Read {
                filter: serde_json::from_value(args)?,
            },
            "wisp_follow" => RecordOp::Follow {
                through: serde_json::from_value(args["through"].clone())?,
                enabled: args["enabled"].as_bool().unwrap_or(true),
            },
            "wisp_post" | "wisp_remember" => {
                if tool == "wisp_post" {
                    args["kind"] = json!("post");
                } else if args["kind"].is_null() {
                    args["kind"] = json!("observation");
                }
                let change: wisp_proto::team::Change = serde_json::from_value(args)?;
                if tool == "wisp_remember" && change.kind == Kind::Post {
                    bail!("Use wisp_post for discussion.")
                }
                RecordOp::Write { change }
            }
            _ => bail!("Unknown record action"),
        };
        if let Some(a) = assignment {
            return self
                .agent_on(
                    &a.requester.node,
                    AgentOp::AssignmentBoard {
                        origin: Participant::from(&s),
                        assignment_id: a.id,
                        source_seq: s.last_seq,
                        operation: Some(Box::new(operation)),
                    },
                )
                .await;
        }
        let home = if matches!(scope, Scope::Task | Scope::Project) {
            self.task_home(&s)?
        } else {
            self.node_id.clone()
        };
        if scope == Scope::Project {
            let (owner, project_id) = self.project_reference(&s, &home).await?;
            if owner != home {
                return self
                    .agent_on(
                        &owner,
                        AgentOp::ProjectBoard {
                            origin: Participant::from(&s),
                            home,
                            project_id,
                            source_seq: s.last_seq,
                            operation: Some(Box::new(operation)),
                        },
                    )
                    .await;
            }
        }
        self.agent_on(
            &home,
            AgentOp::Records {
                origin: Participant::from(&s),
                source_seq: s.last_seq,
                scope,
                operation: Box::new(operation),
            },
        )
        .await
    }

    fn catch_up(&self, author: &ActorRef, key: &str) -> Result<Value> {
        let latest = self.store.read_entries(
            key,
            &Read {
                limit: Some(3),
                ..Read::default()
            },
        )?;
        let items=latest["items"].as_array().into_iter().flatten().map(|row|{
            json!({"id":row["id"],"kind":row["kind"],"revision":row["revision"],"author":row["author"],
                "excerpt":compact(row["body"].as_str().unwrap_or(""),240)})
        }).collect::<Vec<_>>();
        let dir = self.directory()?;
        let lead = dir.leads.get(key).and_then(|id| identity_card(id, &dir));
        Ok(
            json!({"scope":key,"lead":lead,"latest":latest["latest"],"recent":items,
            "subscription":self.store.subscription(key,author)?}),
        )
    }

    pub(super) fn shared_brief(&self, actor: &str, origin: Participant) -> Result<Value> {
        let author = self.check_origin(actor, &origin)?;
        let thread = &origin.thread_id;
        let task = self.store.work_value::<Task>(&format!("task:{thread}"))?;
        let brief=task.map(|t|json!({"title":compact(&t.title,120),"project":t.project,"project_id":t.project_id,"project_node":t.project_node,
            "objective":compact(&t.objective,950),"decisions":compact(&t.decisions,800),"summary":compact(&t.summary,500),
            "next":compact(&t.next,500),"revision":t.revision}));
        let task_notes = self.catch_up(&author, &format!("task:{thread}"))?;
        let project = self
            .board_key(thread, &origin.session_id, Scope::Project)
            .ok()
            .map(|key| self.catch_up(&author, &key))
            .transpose()?;
        Ok(
            json!({"task":brief,"task_notes":task_notes,"project_notes":project,"node":self.node_id}),
        )
    }

    pub(super) async fn add_context(
        self: &Arc<Self>,
        caller: &wisp_store::SessionRow,
        result: &mut Value,
    ) -> Result<()> {
        let s = self.tag_local(caller.summary.clone());
        let origin = Participant::from(&s);
        let author = ActorRef {
            node: self.node_id.clone(),
            session_id: Some(s.session_id.clone()),
            label: s.title.clone(),
        };
        let shared = async {
            let home = self.task_home(&s)?;
            self.agent_on(
                &home,
                AgentOp::Brief {
                    origin: origin.clone(),
                },
            )
            .await
        };
        match tokio::time::timeout(Duration::from_secs(3), shared).await {
            Ok(Ok(brief)) => {
                result["task"] = brief["task"].clone();
                result["task_home"] = brief["node"].clone();
                result["task_notes"] = brief["task_notes"].clone();
                result["project_notes"] = brief["project_notes"].clone();
                if let (Some(owner), Some(id), Some(home)) = (
                    brief["task"]["project_node"].as_str(),
                    brief["task"]["project_id"].as_str(),
                    brief["node"].as_str(),
                ) && owner != home
                {
                    let query = self.agent_on(
                        owner,
                        AgentOp::ProjectBoard {
                            origin: origin.clone(),
                            project_id: id.to_string(),
                            home: home.to_string(),
                            source_seq: s.last_seq,
                            operation: None,
                        },
                    );
                    match tokio::time::timeout(Duration::from_secs(4), query).await {
                        Ok(Ok(notes)) => result["project_notes"] = notes,
                        Ok(Err(err)) => {
                            result["project_unavailable"] = json!(compact(&err.to_string(), 240))
                        }
                        Err(_) => {
                            result["project_unavailable"] = json!("Project host did not respond.")
                        }
                    }
                }
            }
            Ok(Err(e)) => result["brief_unavailable"] = json!(compact(&e.to_string(), 240)),
            Err(_) => result["brief_unavailable"] = json!("Original host did not respond."),
        }
        if let Some(job) = self.store.active_assignment(&s.session_id)? {
            let req = self.agent_on(
                &job.requester.node,
                AgentOp::AssignmentBoard {
                    origin: origin.clone(),
                    assignment_id: job.id,
                    source_seq: s.last_seq,
                    operation: None,
                },
            );
            match tokio::time::timeout(Duration::from_secs(3), req).await {
                Ok(Ok(notes)) => result["assignment_notes"] = notes,
                Ok(Err(err)) => {
                    result["assignment_notes_unavailable"] = json!(compact(&err.to_string(), 160))
                }
                Err(_) => {
                    result["assignment_notes_unavailable"] = json!("Requester did not respond.")
                }
            }
        }
        if caller.policy.can_spawn && caller.policy.coordination().read_projects {
            result["personal"] = self.catch_up(&author, "personal")?;
        }
        let dir = self.directory()?;
        if let Some(id) = dir.bindings.get(&s.session_id) {
            let mut card = identity_card(id, &dir).context("Unknown agent identity")?;
            card["instructions"] = json!(dir.people[id].instructions);
            card["notes"] = self.catch_up(&author, &format!("agent:{id}"))?;
            card["preferences"] = json!(dir.managers.get(id));
            let mut history = vec![];
            for (old, binding) in &dir.bindings {
                if old == &s.session_id || binding != id {
                    continue;
                }
                for job in self.store.session_assignments(old)? {
                    if history.len() >= 12 {
                        break;
                    }
                    if !job.report.phase.active()
                        && !matches!(
                            job.report.phase,
                            wisp_proto::assignments::Phase::Blocked
                                | wisp_proto::assignments::Phase::Failed
                                | wisp_proto::assignments::Phase::Unknown
                        )
                    {
                        continue;
                    }
                    history.push(json!({"id":job.id,"conversation":old,"role":job.role,"phase":job.report.phase,
                        "summary":compact(&job.report.summary,180),"reported_at_ms":job.report.updated_at_ms}));
                }
                if history.len() >= 12 {
                    break;
                }
            }
            card["earlier_assignments"] = json!(history);
            result["identity"] = card;
        }
        let workspaces=self.checkouts(&self.list_local_sessions()?)?.into_values()
            .filter(|w|w.thread_id==s.thread_id && !w.detached)
            .map(|w|json!({"checkout_id":w.id,"path":w.path,"current":w.path==s.workspace_path,"isolated":w.isolated}))
            .take(24).collect::<Vec<_>>();
        result["workspaces"] = json!(workspaces);
        result["can_run_commands"] =
            json!(caller.policy.may_start_workers() && self.access(&self.node_id)?.commands);
        Ok(())
    }
}
