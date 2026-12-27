//! Agent-facing queries run at the data owner. Never forward an MCP token,
//! read a raw timeline, or wake the session being inspected.
use super::*;
use wisp_proto::collaboration::AgentOp;
use wisp_proto::work::{Projects, Task};

pub(super) fn required<'a>(args: &'a Value, key: &str, max: usize) -> Result<&'a str> {
    let value = args[key].as_str().map(str::trim).unwrap_or_default();
    if value.is_empty() || value.len() > max || value.contains('\0') {
        bail!("{key} requires 1–{max} bytes of text");
    }
    Ok(value)
}

pub(super) fn identifier<'a>(args: &'a Value, key: &str) -> Result<&'a str> {
    let id = required(args, key, 128)?;
    if !is_safe_id(id) {
        bail!("Invalid {key}");
    }
    Ok(id)
}

pub(super) fn compact(text: &str, n: usize) -> String {
    let mut chars = text.chars();
    let mut result: String = chars.by_ref().take(n).collect();
    if chars.next().is_some() {
        result.push('…');
    }
    result
}

impl Supervisor {
    pub(super) fn session_host(&self, sid: &str) -> Result<String> {
        Ok(match self.route_owner(sid)? {
            SessionOwner::Local => self.node_id.clone(),
            SessionOwner::Remote(id) => id,
        })
    }

    pub(super) async fn agent_on(self: &Arc<Self>, node: &str, action: AgentOp) -> Result<Value> {
        if node == self.node_id {
            if !action.allowed(&self.access(node)?) {
                bail!("This host does not allow that agent operation.")
            }
            // Local lookups can nest inside a briefing, a decision or a
            // provider turn. Keep the full dispatch future off their stacks.
            return Box::pin(self.agent_local(node, action)).await;
        }
        if !self
            .store
            .get_peer_role(node)?
            .is_some_and(|p| p.hosts_sessions())
        {
            bail!("No paired Wisp host for that operation");
        }
        let req = RpcRequest::Agent {
            action: Box::new(action),
        };
        match self.call_remote(node, req).await? {
            RpcResponse::Work { result } => Ok(result),
            _ => bail!("Unsupported agent operation on this host"),
        }
    }

    pub(super) async fn agent_local(
        self: &Arc<Self>,
        actor: &str,
        action: AgentOp,
    ) -> Result<Value> {
        match action {
            AgentOp::CommandStatus {
                origin,
                session_id,
                run_id,
            } => {
                self.check_origin(actor, &origin)?;
                self.observe_command(&origin.thread_id, &session_id, &run_id)
                    .await
            }
            AgentOp::Observe {
                origin,
                checkout_id,
                revision,
            } => {
                self.check_origin(actor, &origin)?;
                self.observe(&origin.thread_id, &checkout_id, revision)
                    .await
            }
            AgentOp::Checks {
                origin,
                checkout_id,
                run_id,
                limit,
            } => {
                self.check_origin(actor, &origin)?;
                self.recorded_checks(
                    &origin.thread_id,
                    checkout_id.as_deref(),
                    run_id.as_deref(),
                    limit,
                )
                .await
            }
            AgentOp::Briefing {
                origin,
                since_ms,
                limit,
                query,
                project_id,
            } => self.host_briefing(
                actor,
                origin,
                since_ms,
                limit,
                &query,
                project_id.as_deref(),
            ),
            AgentOp::Brief { origin } => self.shared_brief(actor, origin),
            AgentOp::ProjectMember { origin, project_id } => {
                self.confirm_project(actor, &origin, &project_id)
            }
            AgentOp::ProjectBoard {
                origin,
                project_id,
                home,
                source_seq,
                operation,
            } => {
                self.project_records(
                    actor,
                    origin,
                    &project_id,
                    &home,
                    source_seq,
                    operation.map(|op| *op),
                )
                .await
            }
            AgentOp::AssignmentBoard {
                origin,
                assignment_id,
                source_seq,
                operation,
            } => self.assignment_notes(
                actor,
                Some(origin),
                None,
                &assignment_id,
                source_seq,
                operation.map(|o| *o),
            ),
            AgentOp::Records {
                origin,
                source_seq,
                scope,
                operation,
            } => self.agent_records_local(actor, origin, source_seq, scope, *operation),
            AgentOp::Prepare { assignment, spec } => {
                Box::pin(self.prepare_assignment(actor, *assignment, *spec)).await
            }
            AgentOp::Inspect { requester, id } => {
                Ok(json!(self.inspect_worker(actor, &requester, &id)?))
            }
            AgentOp::DecisionStatus {
                id,
                requester,
                version,
                remaining,
            } => {
                let job = self.inspect_worker(actor, &requester, &id)?;
                if job.report.version != version {
                    bail!("This report changed.");
                }
                let state = self.decision_status(job, remaining).await?;
                Ok(json!(state))
            }
            AgentOp::Progress { id, worker, report } => {
                self.accept_progress(actor, &worker, &id, report)
            }
            AgentOp::Stop {
                requester,
                id,
                turn,
            } => self.stop_worker(actor, &requester, &id, turn).await,
            AgentOp::Resolve { target, thread } => self.resolve_local(&target, &thread),
            AgentOp::Directory {
                query,
                driver,
                state,
                thread,
                before,
                limit,
            } => {
                let store = self.store.clone();
                let mut sessions = self.list_local_sessions()?;
                let registry = self.drivers.clone();
                let may_delegate = self.access(actor)?.spawn;
                let node = self.node_id.clone();
                let name = self.node_name.clone();
                tokio::task::spawn_blocking(move || {
                    if query.len() > 256 {
                        bail!("Use up to 256 bytes of search text")
                    }
                    let query = query.trim().to_lowercase();
                    let drivers = registry.descriptors();
                    let projects: Projects = store.work_value("project_catalog")?.unwrap_or_default();
                    let dir: wisp_proto::team::Directory =
                        store.work_value(super::team::DIRECTORY)?.unwrap_or_default();
                    let restricted: HashSet<_> = store.restricted_inboxes()?.into_iter().collect();
                    let mut items = Vec::new();
                    let limit = limit.clamp(1, 25);
                    sessions.sort_by(|a, b| {
                        (b.updated_at_ms, &b.session_id).cmp(&(a.updated_at_ms, &a.session_id))
                    });
                    let mut cursor = None;
                    let mut tasks = HashMap::new();
                    for s in sessions {
                        if thread.as_ref().is_some_and(|t| t != &s.thread_id)
                            || driver.as_ref().is_some_and(|d| d != &s.driver)
                            || state.as_ref().is_some_and(|st| st != s.state.as_str())
                            || before.as_ref().is_some_and(|(t, id)| (s.updated_at_ms, &s.session_id) >= (*t, id)) {
                            continue
                        }
                        let task: &Task = match tasks.entry(s.thread_id.clone()) {
                            std::collections::hash_map::Entry::Occupied(e) => e.into_mut(),
                            std::collections::hash_map::Entry::Vacant(e) =>
                                e.insert(store.work_value(&format!("task:{}",s.thread_id))?.unwrap_or_default())
                        };
                        let project = projects.items.iter().find(|p| Some(&p.id) == task.project_id.as_ref())
                            .map(|p| p.name.as_str()).unwrap_or(&task.project);
                        let summary = s.last_summary.as_deref().unwrap_or_default();
                        let identity = dir.bindings.get(&s.session_id);
                        let profile = identity.and_then(|id| dir.people.get(id));
                        let roles: Vec<_> = dir.leads.iter().filter(|(_,id)| Some(*id) == identity)
                            .map(|(key,_)| key).collect();
                        let purpose = profile.map(|p| p.purpose.as_str()).unwrap_or_default();
                        let alias = profile.map(|p| p.name.as_str()).unwrap_or_default();
                        let job = store.active_assignment(&s.session_id)?;
                        let role = job.as_ref().map(|j| j.role.as_str()).unwrap_or_default();
                        let matches = |value:&str| value.to_lowercase().contains(&query);
                        if !query.is_empty() && ![
                            alias, purpose, role, identity.map(String::as_str).unwrap_or(""),
                            &s.title, &s.driver, &s.session_id, &s.thread_id, &name, project,
                            &task.title, summary, &task.objective, &task.decisions, &task.summary, &s.workspace_path
                        ].into_iter().any(matches) && !roles.iter().any(|key| matches(key)) {
                            continue
                        }
                        if items.len() == limit {
                            return Ok(json!({"items":items,"before":cursor}))
                        }
                        cursor = Some((s.updated_at_ms,s.session_id.clone()));
                        let open = !restricted.contains(&s.session_id);
                        let archived = s.archived_at_ms.is_some() || task.archived;
                        let driver = drivers.iter().find(|d| d.name == s.driver);
                        let ready = driver.is_some_and(|d| d.health == DriverHealth::Ready);
                        let available = open && !archived && job.is_none() && s.pending_approvals == 0
                            && (s.state == SessionState::Idle || s.state == SessionState::Cold && ready);
                        let accepts_slots = available && may_delegate
                            && store.get_session(&s.session_id)?.is_some_and(|row| row.policy.may_start_workers());
                        let current = job.map(|j| json!({
                            "id":j.id, "role":j.role, "phase":j.report.phase, "turn":j.report.turn,
                            "requester":j.requester.session_id, "node":j.requester.node
                        }));
                        items.push(json!({
                            "session_id":s.session_id, "thread_id":s.thread_id, "parent":s.parent_session_id,
                            "identity_id":identity, "name":alias, "purpose":purpose, "lead_for":roles,
                            "default_inbox":identity.is_some_and(|id|dir.inboxes.get(id)==Some(&s.session_id)),
                            "title":compact(&s.title,130), "task":compact(&task.title,130), "project":compact(project,100),
                            "driver":s.driver, "host":name, "node":node, "state":s.state, "archived":archived,
                            "driver_health":driver.map(|d| d.health.as_str()),
                            "supports_steer":open && registry.get(&s.driver).is_some_and(|d| d.supports_agent_steer()),
                            "accepts_slots":accepts_slots,
                            "updated_at_ms":s.updated_at_ms, "last_report":compact(summary,220),
                            "inbox":if open {"open"} else {"replies_only"}, "assignment":current,
                            "available":available, "pending_decisions":s.pending_approvals
                        }));
                    }
                    Ok(json!({"items":items}))
                }).await?
            }
            AgentOp::Search {
                query,
                thread,
                before,
                limit,
            } => {
                let store = self.store.clone();
                tokio::task::spawn_blocking(move || {
                    store.search_visible(&query, before, thread.as_deref(), limit)
                })
                .await?
            }
            AgentOp::History {
                session,
                thread,
                before,
                limit,
            } => {
                let store = self.store.clone();
                tokio::task::spawn_blocking(move || {
                    store.visible_history(&session, thread.as_deref(), before, limit)
                })
                .await?
            }
            AgentOp::Withdraw {
                sender,
                recipient,
                msg_id,
            } => {
                self.store
                    .withdraw_inbox(actor, &sender, &recipient, &msg_id)?;
                Ok(json!({"msg_id":msg_id, "receipt":"withdrawn"}))
            }
            AgentOp::Receipt {
                sender,
                recipient,
                msg_id,
            } => {
                let status = self
                    .store
                    .inbox_receipt(actor, &sender, &recipient, &msg_id)?;
                Ok(json!({"receipt":status}))
            }
        }
    }

    pub(super) async fn discover(
        self: &Arc<Self>,
        caller: &wisp_store::SessionRow,
        tool: &str,
        args: &Value,
    ) -> Result<Value> {
        let sid = &caller.summary.session_id;
        let limit = args["limit"].as_u64().unwrap_or(8).clamp(1, 20) as usize;
        let restricted = !caller.policy.coordination().read_projects;
        let thread = match args["scope"].as_str() {
            Some("task") => Some(caller.summary.thread_id.clone()),
            None if restricted && tool != "wisp_agents" => Some(caller.summary.thread_id.clone()),
            Some("all") if restricted && tool != "wisp_agents" => {
                bail!("Conversation access is limited to this task.")
            }
            None | Some("all") => None,
            _ => bail!("Choose task or all"),
        };
        if tool == "wisp_history" {
            let session = identifier(args, "session_id")?.to_owned();
            let host = self.session_host(&session)?;
            let before = serde_json::from_value(args["before"].clone())?;
            let mut result = self
                .agent_on(
                    &host,
                    AgentOp::History {
                        session,
                        thread,
                        before,
                        limit,
                    },
                )
                .await?;
            result["node"] = json!(host);
            return Ok(result);
        }
        if tool == "wisp_context" {
            return self.agent_context(caller).await;
        }
        let query = if tool == "wisp_search" {
            required(args, "query", 256)?
        } else {
            args["query"].as_str().unwrap_or("").trim()
        }
        .to_owned();
        let action = if tool == "wisp_briefing" {
            if restricted {
                bail!("The operator must allow reading across projects for a fleet briefing.");
            }
            let since_ms = serde_json::from_value::<Option<i64>>(args["since_ms"].clone())?
                .unwrap_or_else(|| now_ms().saturating_sub(86_400_000));
            AgentOp::Briefing {
                origin: wisp_proto::assignments::Participant::from(
                    &self.tag_local(caller.summary.clone()),
                ),
                since_ms,
                limit: limit as u32,
                query,
                project_id: serde_json::from_value(args["project_id"].clone())?,
            }
        } else if tool == "wisp_agents" {
            AgentOp::Directory {
                query,
                driver: serde_json::from_value(args["driver"].clone())?,
                state: serde_json::from_value(args["state"].clone())?,
                thread,
                before: serde_json::from_value(args["before"].clone())?,
                limit,
            }
        } else {
            AgentOp::Search {
                query,
                thread,
                before: serde_json::from_value(args["before"].clone())?,
                limit,
            }
        };
        let selected = if let Some(node) = args["node"].as_str() {
            Some(
                self.resolve_peer_query(node)
                    .await?
                    .map(|p| p.endpoint_id)
                    .unwrap_or_else(|| self.node_id.clone()),
            )
        } else {
            None
        };
        if selected.is_none() && !args["before"].is_null() {
            bail!("Give the cursor's node to page through its results.")
        }
        let peers = self.list_peers().await?;
        let hosts = futures_util::future::join_all(
            peers
                .iter()
                .filter(|p| {
                    p.role.hosts_sessions() && selected.as_ref().is_none_or(|n| n == &p.endpoint_id)
                })
                .map(|peer| {
                    let action = action.clone();
                    let explicit = selected.is_some();
                    async move {
                        let mut page = if !peer.online && !explicit {
                            json!({"unavailable":"offline"})
                        } else {
                            match tokio::time::timeout(
                                Duration::from_secs(4),
                                self.agent_on(&peer.endpoint_id, action),
                            )
                            .await
                            {
                                Ok(Ok(data)) => data,
                                Ok(Err(e)) => json!({"unavailable":compact(&e.to_string(),200)}),
                                Err(_) => json!({"unavailable":"timeout or older peer"}),
                            }
                        };
                        page["node"] = json!(peer.endpoint_id);
                        page["host"] = json!(peer.label);
                        page
                    }
                }),
        )
        .await;
        Ok(
            json!({"caller":sid,"hosts":hosts,"partial":hosts.iter().any(|p|p.get("unavailable").is_some() || p["truncated"]==true)}),
        )
    }

    pub(super) async fn withdraw_message(
        self: &Arc<Self>,
        sender: &str,
        id: &str,
    ) -> Result<Value> {
        if !id.starts_with("msg_agent_") {
            bail!("Use a msg_id from your own wisp_send. Use wisp_stop for an assignment.")
        }
        let (state, host, target) = self.store.outgoing_receipt(sender, id)?;
        if state == "withdrawn" {
            return self.message_status(sender, id).await;
        }
        if state != "acked" {
            bail!(
                "Check wisp_status first. Only a message accepted by the other inbox can be withdrawn."
            )
        }
        let action = AgentOp::Withdraw {
            sender: sender.into(),
            recipient: target,
            msg_id: id.into(),
        };
        let result = self.agent_on(&host, action).await.map_err(|err| {
            if host == self.node_id || err.is::<super::mesh::PeerRejected>() {
                err
            } else {
                err.context("Withdrawal unconfirmed. Check wisp_status before acting again.")
            }
        })?;
        if result["msg_id"] != id || result["receipt"] != "withdrawn" {
            bail!("Withdrawal was not confirmed. Check wisp_status.")
        }
        self.store.confirm_withdrawal(sender, id)?;
        self.message_status(sender, id).await
    }

    pub(super) async fn message_status(self: &Arc<Self>, sender: &str, id: &str) -> Result<Value> {
        let (state, host, target) = self.store.outgoing_receipt(sender, id)?;
        let mut value = json!({"msg_id":id,"target_session":target,"node":host,"status":state});
        if state == "withdrawn" {
            value["driver"] = json!("withdrawn");
        } else if state == "failed" {
            value["error"] = json!(
                self.store
                    .work_value::<String>(&format!("outbox-error:{id}"))?
            );
        } else if state == "acked" || state == "unknown" {
            let check = self.agent_on(
                &host,
                AgentOp::Receipt {
                    sender: sender.into(),
                    recipient: target,
                    msg_id: id.into(),
                },
            );
            value["driver"] = match tokio::time::timeout(Duration::from_secs(2), check).await {
                Ok(Ok(r)) if !r["receipt"].is_null() => r["receipt"].clone(),
                _ => json!("unknown"),
            };
            // A response to a successful withdrawal may have been lost.
            if value["driver"] == "withdrawn" && state == "acked" && id.starts_with("msg_agent_") {
                self.store.confirm_withdrawal(sender, id)?;
                value["status"] = json!("withdrawn");
            }
        }
        Ok(value)
    }

    async fn agent_context(self: &Arc<Self>, caller: &wisp_store::SessionRow) -> Result<Value> {
        let s = &caller.summary;
        let team: Vec<_> = self
            .list_sessions()?
            .into_iter()
            .filter(|v| v.thread_id == s.thread_id)
            .collect();
        let peers:Vec<_>=team.iter().filter(|v|v.session_id!=s.session_id).take(12)
            .map(|v|json!({"session_id":v.session_id,"title":compact(&v.title,120),"state":v.state,"host":v.owner_name,
                "report":v.last_summary.as_deref().map(|t|compact(t,180))})).collect();
        let options = self.store.reply_options(&s.session_id)?;
        let mut context = json!({"session_id":s.session_id,"host":self.node_name,"node":self.node_id,"driver":s.driver,
            "thread_id":s.thread_id,"parent":s.parent_session_id,"team":peers,
            "collaborators":team.len().saturating_sub(1),"reply_options":options.into_iter().take(8).collect::<Vec<_>>(),
            "pending_decisions":s.pending_approvals,
            "delegation":self.store.delegation_budget(&self.node_id,&s.session_id)?,
            "assignments":self.assignments_for(&s.session_id)?["assignments"],
            "coordination":caller.policy.coordination(),
            "can_spawn":caller.policy.may_start_workers() && self.store.active_assignment(&s.session_id)?.is_none(),"replies_only":caller.policy.replies_only,
            "max_hops":caller.policy.max_hops,"turns_used":self.store.count_thread_envelopes(&s.thread_id)?,
            "turn_limit":caller.policy.max_thread_turns});
        let watches = self.watch_list(&s.session_id, true)?;
        let permissions = self.access(&self.node_id)?;
        let mode = if !permissions.prompt
            || !permissions.workspace
            || !permissions.manage
            || caller.policy.max_thread_turns == 0
        {
            "unavailable"
        } else if let Some(job) = self.store.active_assignment(&s.session_id)? {
            if job.slots > 0 {
                "child_reports_only"
            } else {
                "unavailable"
            }
        } else if caller.policy.can_spawn {
            "available"
        } else {
            "unavailable"
        };
        context["follow_up_limits"] = json!({"mode":mode,"remaining":8usize.saturating_sub(watches.as_array().map_or(0,Vec::len)),
            "max_wakes":12,"hourly_turn_limit":12,"max_seconds":604800});
        context["follow_ups"] = watches;
        self.add_context(caller, &mut context).await?;
        Ok(context)
    }
}
