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
        // RPCs consult policy on each request. Only existing streaming connections
        // need invalidating, and only when their permission is withdrawn.
        if (old.tunnel && !access.tunnel) || (old.manage && !access.manage) {
            self.portals.forget_peer(peer);
        }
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
            WorkOp::SetLead { session_id } => self.set_lead(session_id),
            WorkOp::Portal { command } => self.portal_command(actor, None, command).await,
            WorkOp::AgentPreview {
                lead_id,
                session_id,
                command,
            } => {
                if lead_id == session_id {
                    bail!("choose a delegated session")
                }
                let agent = portals::Presenter {
                    lead: &lead_id,
                    session: &session_id,
                };
                self.portal_command(actor, Some(agent), command).await
            }
            WorkOp::Terminal { command } => self.terminal_command(actor, command).await,
            WorkOp::Describe => Ok(json!({
                "node": self.node_name, "endpoint_id": self.node_id, "profile": self.machine_profile()?,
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
                for s in self.list_local_sessions()? {
                    if let Some(task) = self
                        .store
                        .work_value::<Task>(&format!("task:{}", s.thread_id))?
                    {
                        if task.anchor == s.session_id {
                            tasks.insert(s.thread_id, task);
                        }
                    }
                    if let Some(list) = self
                        .store
                        .work_value::<Vec<Review>>(&format!("reviews:{}", s.session_id))?
                    {
                        if !list.is_empty() {
                            reviews.insert(s.session_id, list);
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
                Ok(
                    json!({"tasks":tasks,"reviews":reviews,"profile":self.machine_profile()?,
                    "os":std::env::consts::OS,"arch":std::env::consts::ARCH,
                    "node_id":self.node_id,"name":self.node_name,"runs":runs,
                    "lead": self.lead()?,
                    "portal_count": self.portals.count(actor),
                    "can_terminal": self.can_terminal(actor),
                    "terminals": if self.can_terminal(actor) { self.terminals.list(None, None) } else { vec![] },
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
                if row.parent_session_id.as_ref().is_some_and(|parent| {
                    self.list_sessions().is_ok_and(|all| {
                        all.iter()
                            .any(|s| &s.session_id == parent && s.thread_id == row.thread_id)
                    })
                }) {
                    bail!("edit task notes through the root session");
                }
                if serde_json::to_vec(&task)?.len() > 32768 {
                    bail!("task notes exceed 32 KiB");
                }
                task.anchor = session_id;
                let saved = self.store.edit_work(
                    &format!("task:{}", row.thread_id),
                    |prev: &mut Task| {
                        if prev.revision != task.revision {
                            bail!("task changed on another client. Reload before saving.");
                        }
                        task.revision += 1;
                        task.updated_at_ms = now_ms();
                        *prev = task;
                        Ok(())
                    },
                )?;
                Ok(json!(saved))
            }
            WorkOp::SaveProfile { mut profile } => {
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
            let output = execute(&mut cmd, rx, &mut stop)
                .await
                .unwrap_or_else(|e| json!({"error":e.to_string()}));
            let is_error = output["exit_code"] != 0;
            if let Ok((ev, sum)) = sup.store.append_event(
                &session_id,
                EventKind::ToolCallOutput {
                    call_id: run_id.clone(),
                    output,
                    is_error,
                    parent_call_id: None,
                },
                None,
            ) {
                sup.emit_local(ev, sum);
            }
            sup.runs.lock().await.remove(&run_id);
        });
        Ok(json!({"run_id":id,"session_id":sid}))
    }
}

async fn capture(
    mut pipe: impl tokio::io::AsyncRead + Unpin,
    output: &mut Vec<u8>,
) -> std::io::Result<()> {
    (&mut pipe).take(65537).read_to_end(output).await?;
    // Drain excess bytes so a verbose child cannot block on a full pipe.
    tokio::io::copy(&mut pipe, &mut tokio::io::sink()).await?;
    Ok(())
}

async fn execute(
    cmd: &mut tokio::process::Command,
    cancel: tokio::sync::oneshot::Receiver<()>,
    stop: &mut watch::Receiver<bool>,
) -> Result<Value> {
    let mut child = cmd.spawn()?;
    let stdout = child.stdout.take().context("stdout unavailable")?;
    let stderr = child.stderr.take().context("stderr unavailable")?;
    let (mut out, mut err) = (vec![], vec![]);
    #[cfg(unix)]
    let pid = child.id();
    let result = tokio::select! {
        r=async {tokio::try_join!(capture(stdout,&mut out),capture(stderr,&mut err),child.wait())}=>Some(r?),
        _=cancel=>None,
        _=stop.changed()=>None,
        _=tokio::time::sleep(Duration::from_secs(300))=>None,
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
    out.truncate(65536);
    err.truncate(65536);
    Ok(
        json!({"exit_code":result.and_then(|(_,_,s)|s.code()),"cancelled_or_timed_out":result.is_none(),
        "stdout":String::from_utf8_lossy(&out),"stderr":String::from_utf8_lossy(&err),"truncated":truncated}),
    )
}
