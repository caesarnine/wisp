use super::*;
use tokio::io::AsyncReadExt;
use wisp_proto::work::{MachineProfile, Observation, PeerAccess, Review, Task, WorkOp};

impl Supervisor {
    pub fn access(&self, peer: &str) -> Result<PeerAccess> {
        Ok(self
            .store
            .work_value(&format!("access:{peer}"))?
            .unwrap_or_default())
    }

    // This API is local to the accepting daemon. No peer can edit its own grants via RPC.
    pub async fn save_access(&self, peer: &str, access: PeerAccess) -> Result<()> {
        if peer != self.node_id && self.store.get_peer(peer)?.is_none() {
            bail!("unknown peer")
        }
        let old = self.access(peer)?;
        self.store
            .edit_work(&format!("access:{peer}"), |p: &mut PeerAccess| {
                *p = access;
                Ok(())
            })?;
        self.notify_watches();
        // RPCs consult policy on each request. Only existing streaming connections
        // need invalidating, and only when their permission is withdrawn.
        if old.terminal && !access.terminal {
            self.terminals.forget_peer(peer, false);
        } else if old.commands && !access.commands {
            self.terminals.forget_peer(peer, true);
        }
        if (old.workspace && !access.workspace)
            || (old.tunnel && !access.tunnel)
            || (old.terminal && !access.terminal)
        {
            if let Some(net) = self.net.read().await.clone() {
                net.disconnect_peer(peer).await;
            }
        }
        Ok(())
    }

    pub(super) fn local_work_session(&self, id: &str) -> Result<SessionSummary> {
        let row = self
            .store
            .get_session(id)?
            .context("session not found on this machine")?;
        if matches!(
            row.summary.state,
            SessionState::Moved | SessionState::Migrating
        ) {
            bail!("session moved or handoff in progress")
        }
        Ok(row.summary)
    }

    pub fn machine_profile(&self) -> Result<MachineProfile> {
        Ok(self.store.work_value("machine")?.unwrap_or_default())
    }

    pub(super) fn learn(&self, session: &SessionSummary, text: &str) -> Result<Observation> {
        if text.trim().is_empty() || text.len() > 1000 {
            bail!("observation must be 1–1000 bytes");
        }
        let note = Observation {
            text: text.trim().into(),
            session_id: session.session_id.clone(),
            driver: session.driver.clone(),
            at_ms: now_ms(),
        };
        self.store.edit_work("machine", |p: &mut MachineProfile| {
            p.notes.insert(0, note.clone());
            p.notes.truncate(30);
            p.revision += 1;
            Ok(())
        })?;
        Ok(note)
    }

    pub async fn work_on(self: &Arc<Self>, node: &str, action: WorkOp) -> Result<Value> {
        if let Some(peer) = self.resolve_peer_query(node).await? {
            return match self
                .call_remote(&peer.endpoint_id, RpcRequest::Work { action })
                .await?
            {
                RpcResponse::Work { result } => Ok(result),
                _ => bail!("unexpected work response"),
            };
        }
        self.work_local(&self.node_id, action).await
    }

    pub(super) async fn work_local(self: &Arc<Self>, actor: &str, action: WorkOp) -> Result<Value> {
        match action {
            WorkOp::Environments { command } => self.environment_action(actor, command).await,
            WorkOp::Execution {
                session_id,
                generation,
                expected,
                action,
            } => {
                self.execution_action(actor, &session_id, generation, expected, action)
                    .await
            }
            WorkOp::Team {
                session_id,
                generation,
                command,
            } => {
                self.team_action(actor, &session_id, generation, *command)
                    .await
            }
            WorkOp::Discussion {
                checkout_id,
                command,
            } => self.discussion(actor, None, &checkout_id, command).await,
            WorkOp::ReviewAgent {
                checkout_id,
                session_id,
                command,
            } => {
                self.peer_review(actor, &checkout_id, &session_id, command)
                    .await
            }
            WorkOp::Exchange { session_id, msg_id } => {
                self.inspect_exchange(actor, &session_id, &msg_id).await
            }
            WorkOp::AttachmentPreview { session_id } => {
                Ok(self.preview_attachment(&session_id).await?.1)
            }
            WorkOp::InboxPolicy {
                session_id,
                generation,
                expected,
                replies_only,
            } => {
                let lock = self.session_wake_lock(&session_id).await;
                let _guard = lock.lock().await;
                self.store
                    .inbox_policy(&session_id, generation, expected, replies_only)?;
                Ok(json!({"replies_only":replies_only}))
            }
            WorkOp::Contact {
                session_id,
                request_id,
                message,
            } => self.contact(actor, &session_id, &request_id, message).await,
            WorkOp::SearchMessages { query, before } => {
                let store = self.store.clone();
                tokio::task::spawn_blocking(move || store.search_messages(&query, before)).await?
            }
            WorkOp::ProjectNotes {
                project_id,
                operation,
            } => self.operator_project_notes(actor, &project_id, *operation),
            WorkOp::Assignments { after } => self.assignments_page(actor, after),
            WorkOp::Acknowledge {
                session_id,
                checkout_id,
                key,
                expected,
                acknowledged,
            } => self.acknowledge_failure(
                actor,
                &session_id,
                checkout_id.as_deref(),
                &key,
                expected,
                acknowledged,
            ),
            WorkOp::Decision {
                assignment_id,
                version,
                expected,
                action,
            } => {
                self.decide_report(actor, assignment_id, version, expected, action)
                    .await
            }
            WorkOp::Launch { request_id, plan } => {
                if plan
                    .as_ref()
                    .is_some_and(|p| p.manager.is_some() || p.environment.is_some())
                {
                    bail!("Use the configured launch operation for Managers.");
                }
                self.launch(actor, &request_id, plan, false).await
            }
            WorkOp::LaunchConfigured { request_id, plan } => {
                self.launch(actor, &request_id, plan, false).await
            }
            WorkOp::LaunchWorker { request_id, plan } => {
                self.launch(actor, &request_id, plan, true).await
            }
            WorkOp::AgentWorkspaces {
                session_id,
                generation,
                expected,
                checkout_ids,
                share_writes,
            } => {
                self.set_agent_workspaces(
                    &session_id,
                    generation,
                    expected,
                    checkout_ids,
                    share_writes,
                )
                .await
            }
            WorkOp::Handoff { command } => self.handoff(actor, command).await,
            WorkOp::MoveStatus {
                session_id,
                target,
                generation,
            } => {
                let lock = self.session_wake_lock(&session_id).await;
                let Ok(_guard) = lock.try_lock() else {
                    return Ok(json!({"status":"running"}));
                };
                let row = self
                    .store
                    .get_session(&session_id)?
                    .context("Source session no longer available")?;
                let status = match row.summary {
                    s if s.state == SessionState::Moved
                        && s.generation == generation.saturating_add(1)
                        && s.moved_to_endpoint.as_deref() == Some(&target) =>
                    {
                        "complete"
                    }
                    s if s.generation != generation => "unknown",
                    s if s.state == SessionState::Migrating => "pending",
                    _ => "original",
                };
                Ok(json!({"status":status}))
            }
            WorkOp::MoveConfirmed {
                session_id,
                target,
                workspace,
                confirmation,
            } => {
                // Keep the durable move running if the browser goes away.
                let sup = Arc::clone(self);
                let ack = tokio::spawn(async move {
                    sup.move_session_checked(&session_id, &target, workspace, Some(&confirmation))
                        .await
                })
                .await??;
                Ok(json!(ack))
            }
            WorkOp::Draft { id, scope, value } => self.sync_draft(&id, scope, value).await,
            WorkOp::Prompt {
                session_id,
                command,
            } => self.prompt_action(actor, &session_id, command).await,
            WorkOp::Check {
                checkout_id,
                command,
            } => self.check(actor, &checkout_id, command).await,
            WorkOp::Git {
                checkout_id,
                command,
            } => self.git(&checkout_id, command).await,
            WorkOp::File {
                checkout_id,
                command,
            } => {
                let checkout = self.checkout(&checkout_id)?;
                let lock = self
                    .session_wake_lock(&format!("files:{}", checkout.path))
                    .await;
                let _guard = lock.lock().await;
                tokio::task::spawn_blocking(move || {
                    super::files::operate(Path::new(&checkout.path), command)
                })
                .await?
            }
            WorkOp::Terminal { command } => self.terminal_command(actor, command).await,
            WorkOp::SaveProjects { projects } => self.save_projects(projects),
            WorkOp::Folders { path, hidden } => {
                tokio::task::spawn_blocking(move || super::checkouts::browse(path, hidden)).await?
            }
            WorkOp::Attach {
                thread_id,
                path,
                isolated,
                branch,
                base,
            } => {
                self.attach_checkout(thread_id, path, isolated, branch, base)
                    .await
            }
            WorkOp::Detach { checkout_id } => {
                let lock = self.session_wake_lock("workspace-links").await;
                let _guard = lock.lock().await;
                self.detach_checkout(&checkout_id)
            }
            WorkOp::Describe => Ok(json!({
                "agent_protocol":1,"worker_options":true,"delegation_version":1, "environment_version":1, "environments":self.environment_summaries(actor,true)?,
                "node": self.node_name, "endpoint_id": self.node_id, "profile": self.machine_profile()?,
                "restricted_inboxes":self.store.restricted_inboxes()?,
                "can_message":self.access(actor)?.prompt && (actor==self.node_id || self.store.get_peer_role(actor)?.is_some_and(|r|r.can_mutate())),
                "os": std::env::consts::OS, "arch": std::env::consts::ARCH,
                "can_run":self.access(actor)?.commands && (actor==self.node_id || self.store.get_peer_role(actor)?.is_some_and(|r|r.can_mutate()))
            })),
            WorkOp::RunStatus { session_id, run_id } => {
                self.local_work_session(&session_id)?;
                if !run_id.starts_with("run_") {
                    bail!("invalid command ID");
                }
                if let Some(output) = self.store.command_result(&session_id, &run_id)? {
                    return Ok(json!({"state":"finished","output":output}));
                }
                if self
                    .runs
                    .lock()
                    .await
                    .get(&run_id)
                    .is_some_and(|(sid, _)| sid == &session_id)
                {
                    return Ok(json!({"state":"running"}));
                }
                bail!("command not found in this session");
            }
            WorkOp::Overview => {
                let mut tasks = HashMap::new();
                let mut reviews = HashMap::new();
                let sessions = self.list_local_sessions()?;
                let access = self.access(actor)?;
                let read_only = actor != self.node_id
                    && !self
                        .store
                        .get_peer_role(actor)?
                        .is_some_and(|r| r.can_mutate());
                let checkouts = self.checkouts(&sessions)?;
                let agent_workspaces = self.agent_workspaces(&sessions)?;
                let mut agent_names = HashMap::new();
                let mut addresses = json!(null);
                if access.workspace {
                    let dir = self.directory()?;
                    addresses = json!({"bindings":dir.bindings,"leads":dir.leads,"inboxes":dir.inboxes,"revision":dir.revision,
                        "managers":dir.managers,
                        "purposes":dir.people.iter().map(|(id,p)|(id.clone(),p.purpose.clone())).collect::<HashMap<_,_>>(),
                        "names":dir.people.iter().map(|(id,p)|(id.clone(),p.name.clone())).collect::<HashMap<_,_>>()});
                    for session in &sessions {
                        if let Some(id) = dir.bindings.get(&session.session_id)
                            && let Some(p) = dir.people.get(id)
                        {
                            agent_names.insert(session.session_id.clone(), p.name.clone());
                        }
                    }
                }
                let mut issues = Vec::new();
                if access.workspace {
                    for w in checkouts.values().filter(|w| !w.detached) {
                        self.check_issues(&w.id, &mut issues)?;
                        self.ci_issues(&w.id, &mut issues)?;
                    }
                }
                let interrupted = self.store.interrupted_turns()?;
                let executions = if access.workspace {
                    self.execution_summaries(&sessions)?
                } else {
                    Default::default()
                };
                let acknowledgments = if access.workspace {
                    self.failure_receipts(&sessions, &interrupted, &issues, &executions)?
                } else {
                    json!({})
                };
                let keys: HashMap<_, _> = checkouts
                    .iter()
                    .map(|(id, ws)| (id, self.source_key(&ws.source)))
                    .collect();
                let destinations = if access.workspace && !read_only {
                    self.store
                        .work_value::<HashMap<String, String>>("destinations")?
                        .unwrap_or_default()
                } else {
                    HashMap::new()
                };
                let scratch: Vec<_> = sessions
                    .iter()
                    .filter(|s| self.is_scratch(&s.workspace_path))
                    .map(|s| &s.session_id)
                    .collect();
                for s in &sessions {
                    if let Some(task) = self
                        .store
                        .work_value::<Task>(&format!("task:{}", s.thread_id))?
                    {
                        if task.anchor == s.session_id {
                            tasks.insert(&s.thread_id, task);
                        }
                    }
                    if let Some(list) = self
                        .store
                        .work_value::<Vec<Review>>(&format!("reviews:{}", s.session_id))?
                    {
                        if !list.is_empty() {
                            reviews.insert(&s.session_id, list);
                        }
                    }
                }
                let runs: HashMap<_, _> = self
                    .runs
                    .lock()
                    .await
                    .iter()
                    .map(|(k, (v, _))| (k.clone(), v.clone()))
                    .collect();
                let automations = if access.workspace {
                    self.automation_index()?
                } else {
                    json!(null)
                };
                let current_turn = self.restart_after_turn.lock().await.clone();
                let environments = self.environment_summaries(actor, false)?;
                Ok(
                    json!({"automations":automations,"current_turn":current_turn, "environment_version":1, "lifecycle_version":1, "environments":environments, "executions":executions, "tasks":tasks,"reviews":reviews,"profile":self.machine_profile()?,
                    "suggestions":self.store.workspace_suggestions()?,
                    "issues":issues,"acknowledgments":acknowledgments,"interrupted":interrupted,
                    "can_capture":!read_only && access.workspace && access.commands && access.tunnel && super::preview::browser().is_some(),
                    "can_terminal":self.can_terminal(actor),
                    "terminals":if self.can_terminal(actor) { self.terminals.list(None, None) } else { vec![] },
                    "work_version":14,"delegation_version":1,"agent_protocol":1,"host_version":env!("CARGO_PKG_VERSION"),
                    "default_permission_mode":self.settings().default_permission_mode,
                    "assignment_revision":if access.workspace { Some(self.store.assignment_revision()?) } else { None },"agent_names":agent_names,"addresses":addresses,
                    "restricted_inboxes":self.store.restricted_inboxes()?,"agent_workspaces":agent_workspaces,"source_keys":keys,"destinations":destinations,"access":access,"read_only":read_only,
                    "checkouts":checkouts,"scratch":scratch,"projects":self.projects()?,
                    "launch_path":super::checkouts::launch_path(),
                    "os":std::env::consts::OS,"arch":std::env::consts::ARCH,
                    "node_id":self.node_id,"name":self.node_name,"runs":runs,
                    "can_run":self.access(actor)?.commands && (actor==self.node_id || self.store.get_peer_role(actor)?.is_some_and(|r|r.can_mutate()))}),
                )
            }
            WorkOp::SaveTask {
                session_id,
                mut task,
            } => {
                let lock = self.session_wake_lock(&session_id).await;
                let _guard = lock.lock().await;
                let row = self.local_work_session(&session_id)?;
                if serde_json::to_vec(&task)?.len() > 32768 {
                    bail!("task notes exceed 32 KiB");
                }
                task.title = task.title.trim().to_owned();
                task.project = task.project.trim().to_owned();
                if task.project.is_empty() {
                    task.project_id = None;
                    task.project_node = None;
                }
                task.anchor = session_id.clone();
                let saved = self.store.edit_work(
                    &format!("task:{}", row.thread_id),
                    |prev: &mut Task| {
                        // A missing parent can be remote or temporarily offline.
                        // Its absence never promotes a child to task owner.
                        if (!prev.anchor.is_empty() && prev.anchor != session_id)
                            || (prev.anchor.is_empty() && row.parent_session_id.is_some())
                        {
                            bail!("Reconnect the original task owner to edit this brief.");
                        }
                        if prev.revision != task.revision {
                            bail!("task changed on another client. Reload before saving.");
                        }
                        if task.project_id.is_none() && task.project == prev.project {
                            task.project_id = prev.project_id.clone();
                        }
                        if task.project_id == prev.project_id && task.project_node.is_none() {
                            task.project_node = prev.project_node.clone();
                        }
                        if task.project_id.as_ref().is_some_and(|id| !is_safe_id(id))
                            || task
                                .project_node
                                .as_ref()
                                .is_some_and(|n| !is_safe_id(n) || task.project_id.is_none())
                        {
                            bail!("Choose a project from an available machine.");
                        }
                        task.revision += 1;
                        task.updated_at_ms = now_ms();
                        *prev = task;
                        Ok(())
                    },
                )?;
                if saved.archived {
                    self.notify_watches();
                }
                Ok(json!(saved))
            }
            WorkOp::SaveProfile { mut profile } => {
                profile.display_name = profile.display_name.trim().to_owned();
                profile.group = profile.group.trim().to_owned();
                if [&profile.group, &profile.display_name]
                    .iter()
                    .any(|s| s.len() > 100 || s.chars().any(char::is_control))
                {
                    bail!("Use a short single-line machine name and group (up to 100 bytes each).");
                }
                profile.capabilities = profile
                    .capabilities
                    .into_iter()
                    .map(|s| s.trim().to_owned())
                    .collect();
                profile.capabilities.sort();
                profile.capabilities.dedup();
                if profile
                    .capabilities
                    .iter()
                    .any(|s| s.is_empty() || s.len() > 96 || s.contains([',', '\n', '\r']))
                {
                    bail!(
                        "use nonempty capability labels up to 96 bytes without commas or newlines"
                    );
                }
                if profile.capabilities.len() > 40
                    || profile.description.len() > 2048
                    || serde_json::to_vec(&profile)?.len() > 65536
                {
                    bail!("profile is too large");
                }
                // The operator may remove observations but cannot forge provenance.
                let saved = self
                    .store
                    .edit_work("machine", |old: &mut MachineProfile| {
                        if old.revision != profile.revision {
                            bail!("machine profile changed, reload before saving");
                        }
                        old.notes.retain(|n| {
                            profile
                                .notes
                                .iter()
                                .any(|a| a.at_ms == n.at_ms && a.session_id == n.session_id)
                        });
                        profile.notes = std::mem::take(&mut old.notes);
                        profile.revision += 1;
                        *old = profile;
                        Ok(())
                    })?;
                Ok(json!(saved))
            }
            WorkOp::Artifacts { thread_id } => Ok(json!(self.store.task_artifacts(&thread_id)?)),
            WorkOp::Revision { session_id } => {
                let s = self.local_work_session(&session_id)?;
                let rev = self
                    .pack_local_workspace(Path::new(&s.workspace_path))
                    .await?;
                Ok(json!(rev))
            }
            WorkOp::Review {
                session_id,
                revision,
                result,
                notes,
            } => {
                if !matches!(
                    result.as_str(),
                    "reviewed" | "changes_requested" | "verified" | "failed"
                ) || notes.len() > 4000
                {
                    bail!("invalid review");
                }
                let lock = self.session_wake_lock(&session_id).await;
                let _guard = lock.lock().await;
                let s = self.local_work_session(&session_id)?;
                let current = self
                    .pack_local_workspace(Path::new(&s.workspace_path))
                    .await?;
                if revision != current.revision {
                    bail!("workspace changed since inspection, refresh before recording a result");
                }
                let entry = Review {
                    session_id: session_id.clone(),
                    revision,
                    result,
                    notes,
                    actor: actor.into(),
                    at_ms: now_ms(),
                };
                self.store
                    .edit_work(&format!("reviews:{session_id}"), |r: &mut Vec<Review>| {
                        r.insert(0, entry.clone());
                        r.truncate(30);
                        Ok(())
                    })?;
                Ok(json!(entry))
            }
            WorkOp::Run { session_id, argv } => {
                if !self.access(actor)?.commands {
                    bail!("one-off commands are disabled on this machine");
                }
                self.start_run(&session_id, actor, argv).await
            }
            WorkOp::Cancel { run_id } => {
                let mut runs = self.runs.lock().await;
                let (_, tx) = runs.get_mut(&run_id).context("command already finished")?;
                if let Some(tx) = tx.take() {
                    let _ = tx.send(());
                }
                Ok(json!({"cancelled":run_id}))
            }
            WorkOp::Preflight {
                session_id,
                target,
                workspace,
            } => self.preflight(&session_id, &target, workspace).await,
            WorkOp::CheckTarget {
                driver,
                workspace,
                delta,
            } => self.check_target(&driver, &workspace, &delta),
            WorkOp::Receipt {
                session_id,
                generation,
            } => Ok(json!(self.store.work_value::<MigrationAck>(&format!(
                "receipt:{session_id}:{generation}"
            ))?)),
        }
    }

    async fn start_run(
        self: &Arc<Self>,
        sid: &str,
        actor: &str,
        argv: Vec<String>,
    ) -> Result<Value> {
        use std::process::Stdio;
        if argv.is_empty()
            || argv[0].is_empty()
            || argv.len() > 128
            || argv.iter().map(|s| s.len()).sum::<usize>() > 16384
        {
            bail!("expected program and arguments (up to 16 KiB)");
        }
        let lock = self.session_wake_lock(sid).await;
        let _guard = lock.lock().await;
        let session = self.local_work_session(sid)?;
        let id = format!("run_{}", ulid::Ulid::new());
        let mut cmd = tokio::process::Command::new(&argv[0]);
        cmd.args(&argv[1..])
            .current_dir(session.workspace_path)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(unix)]
        cmd.process_group(0);
        let mut runs = self.runs.lock().await;
        if runs.len() >= 8 {
            bail!("this machine is already running eight commands");
        }
        let (ev, sum) = self.store.append_event(
            sid,
            EventKind::ToolCallStarted {
                call_id: id.clone(),
                name: "Wisp command".into(),
                input: json!({"argv":argv,"actor":actor}),
                parent_call_id: None,
                tool_kind: None,
            },
            None,
        )?;
        self.emit_local(ev, sum);
        let (tx, rx) = tokio::sync::oneshot::channel();
        runs.insert(id.clone(), (sid.into(), Some(tx)));
        drop(runs);
        let sup = self.clone();
        let session_id = sid.to_owned();
        let run_id = id.clone();
        tokio::spawn(async move {
            let mut stop = sup.subscribe_shutdown();
            let output = execute(&mut cmd, rx, &mut stop, None, Some(300))
                .await
                .unwrap_or_else(|e| json!({"error":e.to_string()}));
            if let Ok((ev, sum)) = sup.store.finish_command(&session_id, &run_id, output) {
                sup.notify_result(&sup.node_id, &ev.thread_id, &run_id);
                sup.emit_local(ev, sum);
            }
            sup.runs.lock().await.remove(&run_id);
        });
        Ok(json!({"run_id":id,"session_id":sid}))
    }
}

#[derive(Default, Clone)]
pub(super) struct LiveLog(Arc<std::sync::Mutex<[Vec<u8>; 2]>>);
impl LiveLog {
    pub(super) fn snapshot(&self) -> Value {
        let data = self.0.lock().unwrap();
        json!({"stdout":String::from_utf8_lossy(&data[0]),"stderr":String::from_utf8_lossy(&data[1])})
    }
}

async fn capture(
    mut pipe: impl tokio::io::AsyncRead + Unpin,
    output: &mut Vec<u8>,
    log: Option<&LiveLog>,
    stream: usize,
) -> std::io::Result<()> {
    let mut buf = [0; 8192];
    loop {
        let n = pipe.read(&mut buf).await?;
        if n == 0 {
            break;
        }
        let remaining = 65537usize.saturating_sub(output.len());
        if remaining > 0 {
            output.extend_from_slice(&buf[..n.min(remaining)]);
        }
        if let Some(view) = log {
            let mut guard = view.0.lock().unwrap();
            let tail = &mut guard[stream];
            tail.extend_from_slice(&buf[..n]);
            if tail.len() > 65536 {
                tail.drain(..16384);
            }
        }
    }
    Ok(())
}

pub(super) async fn execute(
    cmd: &mut tokio::process::Command,
    cancel: tokio::sync::oneshot::Receiver<()>,
    stop: &mut watch::Receiver<bool>,
    log: Option<LiveLog>,
    timeout: Option<u64>,
) -> Result<Value> {
    let mut child = cmd.spawn()?;
    let stdout = child.stdout.take().context("stdout unavailable")?;
    let stderr = child.stderr.take().context("stderr unavailable")?;
    let (mut out, mut err) = (vec![], vec![]);
    #[cfg(unix)]
    let pid = child.id();
    let mut reason = None;
    let result = tokio::select! {
        r=async {tokio::try_join!(capture(stdout,&mut out,log.as_ref(),0),capture(stderr,&mut err,log.as_ref(),1),child.wait())}=>Some(r?),
        _=cancel=>{reason=Some("stopped");None},
        _=stop.changed()=>{reason=Some("host stopped");None},
        _=tokio::time::sleep(Duration::from_secs(timeout.unwrap_or(0))), if timeout.is_some()=>{reason=Some("timed out");None},
    };
    if result.is_none() {
        #[cfg(unix)]
        if let Some(id) = pid {
            // The child was placed in its own process group above.
            unsafe {
                libc::kill(-(id as i32), libc::SIGKILL);
            }
        }
        let _ = child.kill().await;
    }
    let truncated = out.len() > 65536 || err.len() > 65536;
    for (i, data) in [&mut out, &mut err].into_iter().enumerate() {
        if data.len() > 65536
            && let Some(view) = &log
        {
            let guard = view.0.lock().unwrap();
            let tail = &guard[i];
            data.truncate(16384);
            data.extend_from_slice(b"\n... output truncated ...\n");
            data.extend_from_slice(&tail[tail.len().saturating_sub(49000)..]);
        }
        data.truncate(65536);
    }
    Ok(
        json!({"exit_code":result.and_then(|(_,_,s)|s.code()),"cancelled_or_timed_out":result.is_none(),"reason":reason,
        "stdout":String::from_utf8_lossy(&out),"stderr":String::from_utf8_lossy(&err),"truncated":truncated}),
    )
}
