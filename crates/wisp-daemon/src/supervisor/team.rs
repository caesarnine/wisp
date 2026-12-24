//! Identities are bookmarks with an optional charter. Neither a profile, a
//! project membership nor a coordinator designation grants execution rights.
use super::collaboration::compact;
use super::*;
use wisp_proto::assignments::Participant;
use wisp_proto::collaboration::AgentOp;
use wisp_proto::team::{Directory, Kind, Profile, Read, RecordOp, Scope, TeamOp};
use wisp_proto::work::Task;

pub(super) const DIRECTORY: &str = "agent_directory";

fn profile(dir: &mut Directory, id: Option<String>, mut p: Profile) -> Result<String> {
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

    pub(super) fn board_key(&self, thread: &str, sid: &str, scope: Scope) -> Result<String> {
        Ok(match scope {
            Scope::Task => format!("task:{thread}"),
            Scope::Project => {
                let id = self
                    .store
                    .work_value::<Task>(&format!("task:{thread}"))?
                    .and_then(|t| t.project_id)
                    .context("This task is not filed under a project on this host.")?;
                if !self.projects()?.items.iter().any(|p| p.id == id) {
                    bail!("Project is no longer available.")
                }
                format!("project:{id}")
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
            json!({"watches":watches,"directory":dir,"assignments":assignments,"scopes":scopes,"node":self.node_id}),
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
        match cmd {
            TeamOp::Snapshot => {}
            TeamOp::Bind { expected, .. }
            | TeamOp::Inbox { expected, .. }
            | TeamOp::Lead { expected, .. } => self.edit_directory(&s, expected, cmd)?,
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
        self.snapshot(actor, &s)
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
        let scope = match args.get("scope") {
            Some(v) => serde_json::from_value(v.clone())?,
            None => Scope::Task,
        };
        if scope == Scope::Personal && !caller.policy.can_spawn {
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
        let home = if matches!(scope, Scope::Task | Scope::Project) {
            self.task_home(&s)?
        } else {
            self.node_id.clone()
        };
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
        let brief=task.map(|t|json!({"title":compact(&t.title,120),"project":t.project,"project_id":t.project_id,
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
            self.agent_on(&home, AgentOp::Brief { origin }).await
        };
        match tokio::time::timeout(Duration::from_secs(3), shared).await {
            Ok(Ok(brief)) => {
                result["task"] = brief["task"].clone();
                result["task_home"] = brief["node"].clone();
                result["task_notes"] = brief["task_notes"].clone();
                result["project_notes"] = brief["project_notes"].clone();
            }
            Ok(Err(e)) => result["brief_unavailable"] = json!(compact(&e.to_string(), 240)),
            Err(_) => result["brief_unavailable"] = json!("Original host did not respond."),
        }
        if caller.policy.can_spawn {
            result["personal"] = self.catch_up(&author, "personal")?;
        }
        let dir = self.directory()?;
        if let Some(id) = dir.bindings.get(&s.session_id) {
            let mut card = identity_card(id, &dir).context("Unknown agent identity")?;
            card["instructions"] = json!(dir.people[id].instructions);
            card["notes"] = self.catch_up(&author, &format!("agent:{id}"))?;
            result["identity"] = card;
        }
        let workspaces=self.checkouts(&self.list_local_sessions()?)?.into_values()
            .filter(|w|w.thread_id==s.thread_id && !w.detached)
            .map(|w|json!({"checkout_id":w.id,"path":w.path,"current":w.path==s.workspace_path,"isolated":w.isolated}))
            .take(24).collect::<Vec<_>>();
        result["workspaces"] = json!(workspaces);
        result["can_run_commands"] =
            json!(caller.policy.can_spawn && self.access(&self.node_id)?.commands);
        Ok(())
    }
}
