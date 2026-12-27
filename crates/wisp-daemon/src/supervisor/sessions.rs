use super::*;

impl Supervisor {
    // ── Local & Routed Session Operations ────────────────────────────────────

    pub fn list_local_sessions(&self) -> Result<Vec<SessionSummary>> {
        Ok(self
            .store
            .list_sessions()?
            .into_iter()
            .filter(|s| s.state != SessionState::Moved)
            .map(|s| self.tag_local(s))
            .collect())
    }

    pub fn list_sessions(&self) -> Result<Vec<SessionSummary>> {
        let mut by_id: HashMap<SessionId, SessionSummary> = HashMap::new();
        for s in self.list_local_sessions()? {
            by_id.insert(s.session_id.clone(), s);
        }
        for remote in self.store.list_remote_directory_summaries(&self.node_id)? {
            match by_id.get(&remote.session_id) {
                Some(_) => {}
                _ => {
                    by_id.insert(remote.session_id.clone(), remote);
                }
            }
        }
        let mut all: Vec<SessionSummary> = by_id.into_values().collect();
        all.sort_by(|a, b| b.updated_at_ms.cmp(&a.updated_at_ms));
        Ok(all)
    }

    pub fn list_events_after(&self, session_id: &str, after_seq: u64) -> Result<Vec<EventRecord>> {
        self.store.list_events_after(session_id, after_seq)
    }

    pub async fn list_events_routed(
        &self,
        session_id: &str,
        after_seq: u64,
    ) -> Result<Vec<EventRecord>> {
        match self.route_owner(session_id)? {
            SessionOwner::Local => self.store.list_events_after(session_id, after_seq),
            SessionOwner::Remote(peer_id) => {
                match self
                    .call_remote(
                        &peer_id,
                        RpcRequest::ListEvents {
                            session_id: session_id.to_string(),
                            after_seq,
                        },
                    )
                    .await?
                {
                    RpcResponse::Events { events } => Ok(events),
                    other => bail!("unexpected ListEvents response: {other:?}"),
                }
            }
        }
    }

    pub fn list_pending_approvals(&self, session_id: Option<&str>) -> Result<Vec<PendingApproval>> {
        self.store.list_pending_approvals(session_id)
    }

    pub async fn list_approvals_routed(&self, session_id: &str) -> Result<Vec<PendingApproval>> {
        match self.route_owner(session_id)? {
            SessionOwner::Local => self.store.list_pending_approvals(Some(session_id)),
            SessionOwner::Remote(peer_id) => {
                match self
                    .call_remote(
                        &peer_id,
                        RpcRequest::ListApprovals {
                            session_id: session_id.to_string(),
                        },
                    )
                    .await?
                {
                    RpcResponse::Approvals { approvals } => Ok(approvals),
                    other => bail!("unexpected ListApprovals response: {other:?}"),
                }
            }
        }
    }

    pub async fn spawn_session_on(
        self: &Arc<Self>,
        target_node: Option<String>,
        title: Option<String>,
        thread_id: Option<ThreadId>,
        driver_name: String,
        workspace: WorkspaceSpec,
        initial_prompt: Option<String>,
        policy: SessionPolicy,
    ) -> Result<SessionSummary> {
        self.spawn_session_on_with_delta(
            target_node,
            title,
            thread_id,
            driver_name,
            workspace,
            initial_prompt,
            policy,
            None,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn spawn_session_on_with_delta(
        self: &Arc<Self>,
        target_node: Option<String>,
        title: Option<String>,
        thread_id: Option<ThreadId>,
        driver_name: String,
        workspace: WorkspaceSpec,
        initial_prompt: Option<String>,
        policy: SessionPolicy,
        workspace_delta: Option<WorkspaceDeltaRef>,
    ) -> Result<SessionSummary> {
        self.spawn_session_on_opts(
            target_node,
            title,
            thread_id,
            driver_name,
            None,
            None,
            None,
            workspace,
            initial_prompt,
            policy,
            workspace_delta,
            false,
            None,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn spawn_session_on_opts(
        self: &Arc<Self>,
        target_node: Option<String>,
        title: Option<String>,
        thread_id: Option<ThreadId>,
        driver_name: String,
        model: Option<String>,
        effort: Option<String>,
        permission_mode: Option<String>,
        workspace: WorkspaceSpec,
        initial_prompt: Option<String>,
        policy: SessionPolicy,
        workspace_delta: Option<WorkspaceDeltaRef>,
        isolate_worktree: bool,
        branch: Option<String>,
    ) -> Result<SessionSummary> {
        self.spawn_session_on_opts_with_parent(
            target_node,
            title,
            thread_id,
            driver_name,
            model,
            effort,
            permission_mode,
            workspace,
            initial_prompt,
            policy,
            workspace_delta,
            isolate_worktree,
            branch,
            None,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn spawn_session_on_opts_with_parent(
        self: &Arc<Self>,
        target_node: Option<String>,
        title: Option<String>,
        thread_id: Option<ThreadId>,
        driver_name: String,
        model: Option<String>,
        effort: Option<String>,
        permission_mode: Option<String>,
        workspace: WorkspaceSpec,
        initial_prompt: Option<String>,
        policy: SessionPolicy,
        workspace_delta: Option<WorkspaceDeltaRef>,
        isolate_worktree: bool,
        branch: Option<String>,
        parent_session_id: Option<SessionId>,
    ) -> Result<SessionSummary> {
        if let Some(q) = target_node.filter(|s| !s.trim().is_empty()) {
            if let Some(peer) = self.resolve_peer_query(&q).await? {
                match self
                    .call_remote(
                        &peer.endpoint_id,
                        RpcRequest::SpawnSession {
                            title,
                            thread_id,
                            driver: driver_name,
                            model,
                            effort,
                            permission_mode,
                            workspace,
                            initial_prompt,
                            policy,
                            workspace_delta,
                            isolate_worktree,
                            branch,
                            parent_session_id,
                        },
                    )
                    .await?
                {
                    RpcResponse::Session { session } => {
                        self.emit_summary_only(session.clone(), false);
                        return Ok(session);
                    }
                    other => bail!("unexpected remote SpawnSession response: {other:?}"),
                }
            }
        }
        self.spawn_session_with_opts_and_parent(
            title,
            thread_id,
            driver_name,
            model,
            effort,
            permission_mode,
            workspace,
            initial_prompt,
            policy,
            workspace_delta,
            isolate_worktree,
            branch,
            parent_session_id,
            None,
        )
        .await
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
        self.spawn_session_with_opts(
            title,
            thread_id,
            driver_name,
            None,
            None,
            None,
            workspace,
            initial_prompt,
            policy,
            None,
            false,
            None,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn spawn_session_with_delta(
        self: &Arc<Self>,
        title: Option<String>,
        thread_id: Option<ThreadId>,
        driver_name: String,
        workspace: WorkspaceSpec,
        initial_prompt: Option<String>,
        policy: SessionPolicy,
        workspace_delta: Option<WorkspaceDeltaRef>,
    ) -> Result<SessionSummary> {
        self.spawn_session_with_opts(
            title,
            thread_id,
            driver_name,
            None,
            None,
            None,
            workspace,
            initial_prompt,
            policy,
            workspace_delta,
            false,
            None,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn spawn_session_with_opts(
        self: &Arc<Self>,
        title: Option<String>,
        thread_id: Option<ThreadId>,
        driver_name: String,
        model: Option<String>,
        effort: Option<String>,
        permission_mode: Option<String>,
        workspace: WorkspaceSpec,
        initial_prompt: Option<String>,
        policy: SessionPolicy,
        workspace_delta: Option<WorkspaceDeltaRef>,
        isolate_worktree: bool,
        branch: Option<String>,
    ) -> Result<SessionSummary> {
        self.spawn_session_with_opts_and_parent(
            title,
            thread_id,
            driver_name,
            model,
            effort,
            permission_mode,
            workspace,
            initial_prompt,
            policy,
            workspace_delta,
            isolate_worktree,
            branch,
            None,
            None,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn spawn_session_with_opts_and_parent(
        self: &Arc<Self>,
        title: Option<String>,
        thread_id: Option<ThreadId>,
        driver_name: String,
        model: Option<String>,
        effort: Option<String>,
        permission_mode: Option<String>,
        workspace: WorkspaceSpec,
        initial_prompt: Option<String>,
        policy: SessionPolicy,
        workspace_delta: Option<WorkspaceDeltaRef>,
        isolate_worktree: bool,
        branch: Option<String>,
        parent_session_id: Option<SessionId>,
        start: Option<wisp_proto::work::WorktreeBase>,
    ) -> Result<SessionSummary> {
        if start.is_some() && (!isolate_worktree || workspace_delta.is_some()) {
            bail!("A starting branch requires an isolated worktree.");
        }
        if self.drivers.get(&driver_name).is_none() {
            bail!("unknown driver '{driver_name}'");
        }

        let selected = self.initial_selection(&driver_name, model, effort, permission_mode)?;
        let mut materialized_note: Option<String> = None;
        let resolved_ws = if let Some(ref delta) = workspace_delta {
            let hint_path = resolve_workspace_path(&workspace.path);
            let hint_opt = if !workspace.path.trim().is_empty() && hint_path.exists() {
                Some(hint_path.as_path())
            } else {
                None
            };
            let subdir = format!("spawn_{}", ulid::Ulid::new().to_string().to_lowercase());
            let mat = self
                .materialize_incoming_delta(delta, &subdir, hint_opt)
                .await?;
            if mat.mode == "delta_bundle" {
                bail!(
                    "The target needs a Git checkout with the base commit. No agent was started."
                );
            }
            materialized_note = Some(mat.summary);
            mat.path
        } else if workspace.path.trim().is_empty() {
            if isolate_worktree || branch.as_ref().is_some_and(|b| !b.trim().is_empty()) {
                bail!("Choose a Git checkout before requesting a worktree or branch");
            }
            let path = self
                .data_dir
                .join("scratch")
                .join(ulid::Ulid::new().to_string());
            std::fs::create_dir_all(&path).context("creating private scratch folder")?;
            std::fs::canonicalize(path)?
        } else if isolate_worktree {
            let base = resolve_workspace_path(&workspace.path);
            let wt_tag = format!("wt_{}", ulid::Ulid::new().to_string().to_lowercase());
            let data_dir = self.data_dir.clone();
            let br = branch.clone();
            let wt = tokio::task::spawn_blocking(move || {
                create_session_worktree_from(
                    &base,
                    &data_dir,
                    &wt_tag,
                    br.as_deref(),
                    start.as_ref(),
                )
            })
            .await??;
            materialized_note = Some(format!(
                "Isolated git worktree created at {}{}",
                wt.display(),
                branch
                    .as_deref()
                    .filter(|s| !s.trim().is_empty())
                    .map(|b| format!(" (branch {b})"))
                    .unwrap_or_default()
            ));
            wt
        } else {
            resolve_workspace_path(&workspace.path)
        };

        let ws = WorkspaceSpec {
            path: resolved_ws.display().to_string(),
            repo_url: workspace.repo_url,
        };
        let title = title
            .filter(|t| !t.trim().is_empty())
            .unwrap_or_else(|| format!("{driver_name} session"));

        let (summary, created_ev) = self.store.create_session_with_parent(
            title,
            thread_id,
            driver_name,
            selected.model,
            selected.effort,
            selected.permission,
            ws,
            policy,
            None,
            parent_session_id,
        )?;
        let tagged = self.tag_local(summary);
        if isolate_worktree || workspace_delta.is_some() {
            // Also remember the original checkout for future clean starts.
            // The session itself is authoritative even if this hint cannot be stored.
            if let Err(error) = self.remember_checkout(
                &tagged.thread_id,
                &tagged.workspace_path,
                &resolve_workspace_path(&workspace.path)
                    .display()
                    .to_string(),
                true,
            ) {
                warn!(?error, "could not remember original checkout");
            }
        }
        self.emit_local(created_ev, tagged.clone());

        if let Some(note) = materialized_note {
            if let Ok((ev, sum)) = self.store.append_event(
                &tagged.session_id,
                EventKind::MigrationNote { text: note },
                None,
            ) {
                self.emit_local(ev, sum);
            }
        }

        if let Some(prompt) = initial_prompt.filter(|p| !p.trim().is_empty()) {
            let sid = tagged.session_id.clone();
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

        Ok(tagged)
    }

    fn record_failure(&self, id: &str, message: String) -> Result<()> {
        self.store
            .set_last_summary(id, Some(&format!("Error: {message}")))?;
        let (ev, sum) = self
            .store
            .append_event(id, EventKind::Error { message }, None)?;
        self.emit_local(ev, sum);
        let (ev, sum) = self.store.set_state(id, SessionState::Failed, None)?;
        self.emit_local(ev, sum);
        Ok(())
    }

    // Caller holds session_wake_lock across wake and dispatch.
    async fn ensure_warm_locked(
        self: &Arc<Self>,
        session_id: &str,
    ) -> Result<Arc<Box<dyn DriverHandle>>> {
        if let Some(handle) = self.actors.read().await.get(session_id).cloned() {
            return Ok(handle);
        }

        let row = self
            .store
            .get_session(session_id)?
            .ok_or_else(|| anyhow!("session {session_id} not found"))?;
        if row.summary.state == SessionState::Migrating {
            bail!("handoff in progress");
        }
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

        let additional = self.additional_paths(&row.summary)?;
        let variables = self
            .configured_session(session_id)?
            .map(|execution| {
                execution
                    .environment
                    .variables
                    .into_iter()
                    .map(|(key, value)| (format!("WISP_VAR_{key}"), value))
                    .collect()
            })
            .unwrap_or_default();
        let mcp = self.prepare_mcp_injection(session_id).await;

        let ctx = DriverStartContext {
            variables,
            session_id: session_id.to_string(),
            workspace_path: PathBuf::from(&row.summary.workspace_path),
            native_session_id: row.summary.native_session_id.clone(),
            model: row.summary.model.clone(),
            effort: row.summary.effort.clone(),
            permission_mode: row.summary.permission_mode.clone(),
            handoff_context: None,
            mcp,
        };

        let (handle, rx) = match driver.start_with_workspaces(ctx, additional).await {
            Ok(pair) => pair,
            Err(err) => {
                self.cleanup_mcp_session(session_id).await;
                self.record_failure(
                    session_id,
                    format!("Failed to start {}: {err}", row.summary.driver),
                )?;
                return Err(err);
            }
        };

        let handle = Arc::new(handle);
        self.actors
            .write()
            .await
            .insert(session_id.to_string(), handle.clone());

        self.spawn_driver_pump(
            session_id.to_string(),
            row.summary.driver,
            Arc::downgrade(&handle),
            rx,
        );
        Ok(handle)
    }

    fn spawn_driver_pump(
        self: &Arc<Self>,
        session_id: SessionId,
        driver_name: String,
        actor: std::sync::Weak<Box<dyn DriverHandle>>,
        mut rx: mpsc::Receiver<DriverEvent>,
    ) {
        let sup = Arc::clone(self);
        tokio::spawn(async move {
            let mut turn_assistant_buf = String::new();
            while let Some(ev) = rx.recv().await {
                if !sup
                    .actors
                    .read()
                    .await
                    .get(&session_id)
                    .is_some_and(|handle| actor.ptr_eq(&Arc::downgrade(handle)))
                {
                    break;
                }
                match ev {
                    DriverEvent::ProviderCatalog(catalog) => {
                        if sup.drivers.set_provider_catalog(&driver_name, catalog) {
                            sup.publish_catalogs(sup.drivers.descriptors()).await;
                        }
                    }
                    DriverEvent::NativeSessionBound { native_id } => {
                        if let Ok((rec, sum)) = sup.store.bind_native_session(
                            &session_id,
                            driver_name.clone(),
                            native_id,
                        ) {
                            sup.emit_local(rec, sum);
                        }
                        sup.sync_driver_catalogs_if_changed().await;
                    }
                    DriverEvent::MessageDelta {
                        turn_id,
                        channel,
                        text,
                        parent_call_id,
                        raw,
                    } => {
                        if channel == DeltaChannel::Assistant
                            && parent_call_id.is_none()
                            && turn_assistant_buf.len() < 4096
                        {
                            turn_assistant_buf.push_str(&text);
                        }
                        if let Ok((rec, sum)) = sup.store.append_event(
                            &session_id,
                            EventKind::MessageDelta {
                                turn_id,
                                channel,
                                text,
                                parent_call_id,
                            },
                            raw,
                        ) {
                            sup.emit_local(rec, sum);
                        }
                    }
                    DriverEvent::ToolCallStarted {
                        call_id,
                        name,
                        input,
                        parent_call_id,
                        tool_kind,
                        raw,
                    } => {
                        if let Ok((rec, sum)) = sup.store.append_event(
                            &session_id,
                            EventKind::ToolCallStarted {
                                call_id,
                                name,
                                input,
                                parent_call_id,
                                tool_kind,
                            },
                            raw,
                        ) {
                            sup.emit_local(rec, sum);
                        }
                    }
                    DriverEvent::ToolCallDelta {
                        call_id,
                        stream,
                        chunk,
                        replace,
                    } => {
                        sup.emit_ephemeral_event(
                            &session_id,
                            EventKind::ToolCallDelta {
                                call_id,
                                stream,
                                chunk,
                                replace,
                            },
                        );
                    }
                    DriverEvent::ToolCallOutput {
                        call_id,
                        output,
                        is_error,
                        parent_call_id,
                        raw,
                    } => {
                        if let Ok((rec, sum)) = sup.store.append_event(
                            &session_id,
                            EventKind::ToolCallOutput {
                                call_id,
                                output,
                                is_error,
                                parent_call_id,
                            },
                            raw,
                        ) {
                            sup.emit_local(rec, sum);
                        }
                    }
                    DriverEvent::ApprovalRequested {
                        vendor_request_id,
                        tool,
                        summary,
                        args,
                        prompt_kind,
                    } => {
                        let approval_id = new_approval_id();
                        let snippet = format!("Approval: {tool} — {summary}");
                        let _ = sup.store.set_last_summary(&session_id, Some(&snippet));
                        if let Ok((_pending, rec, sum)) =
                            sup.store.record_approval_request_with_kind(
                                &session_id,
                                approval_id,
                                vendor_request_id,
                                tool,
                                summary,
                                args,
                                prompt_kind,
                            )
                        {
                            sup.emit_local(rec, sum);
                            sup.approval_progress(&session_id, true);
                        }
                    }
                    DriverEvent::PlanUpdated { explanation, items } => {
                        let plan_summary = PlanSummary::from_items(&items);
                        let _ = sup
                            .store
                            .update_session_plan(&session_id, plan_summary.as_ref());
                        if let Ok((rec, sum)) = sup.store.append_event(
                            &session_id,
                            EventKind::PlanUpdated { explanation, items },
                            None,
                        ) {
                            sup.emit_local(rec, sum);
                        }
                    }
                    DriverEvent::CompactionEvent {
                        phase,
                        trigger,
                        tokens_before,
                        tokens_after,
                        summary,
                    } => {
                        if phase == wisp_proto::CompactionPhase::Completed {
                            if let Some(after) = tokens_after {
                                let usage = wisp_proto::TokenUsage {
                                    input_tokens: 0,
                                    output_tokens: 0,
                                    cache_read_tokens: None,
                                    cache_creation_tokens: None,
                                    reasoning_tokens: None,
                                    context_tokens: Some(after),
                                    context_window: None,
                                    cost_usd: None,
                                };
                                let _ =
                                    sup.store
                                        .update_session_telemetry(&session_id, &usage, false);
                            }
                        }
                        if let Ok((rec, sum)) = sup.store.append_event(
                            &session_id,
                            EventKind::CompactionEvent {
                                phase,
                                trigger,
                                tokens_before,
                                tokens_after,
                                summary,
                            },
                            None,
                        ) {
                            sup.emit_local(rec, sum);
                        }
                    }
                    DriverEvent::ContextUsageUpdated { usage } => {
                        let _ = sup
                            .store
                            .update_session_telemetry(&session_id, &usage, false);
                        if let Ok((rec, sum)) = sup.store.append_event(
                            &session_id,
                            EventKind::ContextUsageUpdated { usage },
                            None,
                        ) {
                            sup.emit_local(rec, sum);
                        }
                    }
                    DriverEvent::RateLimitNotice {
                        status,
                        message,
                        resets_at_ms,
                        utilization,
                    } => {
                        if let Ok((rec, sum)) = sup.store.append_event(
                            &session_id,
                            EventKind::RateLimitNotice {
                                status,
                                message,
                                resets_at_ms,
                                utilization,
                            },
                            None,
                        ) {
                            sup.emit_local(rec, sum);
                        }
                    }
                    DriverEvent::SystemNotice {
                        category,
                        title,
                        body,
                    } => {
                        if let Ok((rec, sum)) = sup.store.append_event(
                            &session_id,
                            EventKind::SystemNotice {
                                category,
                                title,
                                body,
                            },
                            None,
                        ) {
                            sup.emit_local(rec, sum);
                        }
                    }
                    DriverEvent::CommandsUpdated { commands } => {
                        if let Ok((rec, sum)) = sup.store.append_event(
                            &session_id,
                            EventKind::CommandsUpdated { commands },
                            None,
                        ) {
                            sup.emit_local(rec, sum);
                        }
                    }
                    DriverEvent::TurnCompleted {
                        turn_id,
                        usage,
                        stop_reason,
                        raw,
                    } => {
                        let _guard = sup.session_wake_lock(&session_id).await.lock_owned().await;
                        if !sup
                            .actors
                            .read()
                            .await
                            .get(&session_id)
                            .is_some_and(|h| actor.ptr_eq(&Arc::downgrade(h)))
                        {
                            break;
                        }
                        let failed = matches!(stop_reason.as_str(), "failed" | "error");
                        let interrupted = matches!(
                            stop_reason.as_str(),
                            "interrupted" | "cancelled" | "canceled" | "aborted"
                        );
                        if !failed
                            && let Some(snippet) = extract_summary_snippet(&turn_assistant_buf)
                        {
                            let _ = sup.store.set_last_summary(&session_id, Some(&snippet));
                        }
                        if let Some(ref u) = usage {
                            let _ = sup.store.update_session_telemetry(&session_id, u, true);
                        }
                        let (phase, excerpt) = if interrupted {
                            (
                                wisp_proto::assignments::Phase::Stopped,
                                "The assigned turn was interrupted.",
                            )
                        } else if failed {
                            (
                                wisp_proto::assignments::Phase::Failed,
                                "The driver reported an error. Inspect the assigned session.",
                            )
                        } else {
                            (
                                wisp_proto::assignments::Phase::Returned,
                                turn_assistant_buf.trim(),
                            )
                        };
                        match sup.end_execution_turn(&session_id, phase, excerpt) {
                            Ok(true) => {}
                            Ok(false) => sup.turn_ended(&session_id, None, phase, excerpt),
                            Err(error) => {
                                warn!(?error, "could not start verification");
                                sup.execution_error(
                                    &session_id,
                                    "Check setup failed. Review the workspace.",
                                );
                                sup.turn_ended(
                                    &session_id,
                                    None,
                                    wisp_proto::assignments::Phase::Unknown,
                                    "Could not confirm verification.",
                                );
                            }
                        }
                        turn_assistant_buf.clear();
                        if let Ok((rec, sum)) = sup.store.append_event(
                            &session_id,
                            EventKind::TurnCompleted {
                                turn_id,
                                usage,
                                stop_reason,
                            },
                            raw,
                        ) {
                            sup.emit_local(rec, sum);
                        }
                        let restart = sup
                            .restart_after_turn
                            .lock()
                            .await
                            .remove(&session_id)
                            .is_some();
                        if restart {
                            sup.recycle_for_settings(&session_id).await;
                        }
                        let next = if failed {
                            SessionState::Failed
                        } else if restart {
                            SessionState::Cold
                        } else {
                            SessionState::Idle
                        };
                        if let Ok((rec, sum)) = sup.store.set_state(&session_id, next, None) {
                            sup.emit_local(rec, sum);
                        }
                        if failed {
                            continue;
                        }
                        let sup_drain = Arc::clone(&sup);
                        let sid_drain = session_id.clone();
                        tokio::spawn(async move {
                            if !interrupted {
                                if let Err(err) = sup_drain.start_next_prompt(&sid_drain).await {
                                    warn!(session_id=%sid_drain,?err,"queued follow-up paused");
                                }
                            }
                            sup_drain.sync_driver_catalogs_if_changed().await;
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
                                sup.emit_local(rec, sum);
                            }
                        }
                    }
                    DriverEvent::Error { message } => {
                        let snippet = format!("Error: {message}");
                        let _ = sup.store.set_last_summary(&session_id, Some(&snippet));
                        if let Ok((rec, sum)) =
                            sup.store
                                .append_event(&session_id, EventKind::Error { message }, None)
                        {
                            sup.emit_local(rec, sum);
                        }
                    }
                    DriverEvent::Exited { reason } => {
                        // A recycled subprocess can close after its replacement has started.
                        let lock = sup.session_wake_lock(&session_id).await;
                        let _guard = lock.lock().await;
                        {
                            let mut actors = sup.actors.write().await;
                            if !actors
                                .get(&session_id)
                                .is_some_and(|current| actor.ptr_eq(&Arc::downgrade(current)))
                            {
                                break;
                            }
                            actors.remove(&session_id);
                        }
                        sup.cleanup_mcp_session(&session_id).await;
                        if let Ok(Some(row)) = sup.store.get_session(&session_id) {
                            if matches!(
                                row.summary.state,
                                SessionState::Running | SessionState::WaitingApproval
                            ) {
                                sup.execution_error(&session_id, "Driver exited during this turn.");
                                sup.turn_ended(
                                    &session_id,
                                    None,
                                    wisp_proto::assignments::Phase::Failed,
                                    "The driver exited during the assigned turn.",
                                );
                                if row
                                    .summary
                                    .last_summary
                                    .as_deref()
                                    .is_some_and(|s| s.starts_with("Error: "))
                                {
                                    if let Ok((ev, sum)) = sup.store.set_state(
                                        &session_id,
                                        SessionState::Failed,
                                        Some(reason),
                                    ) {
                                        sup.emit_local(ev, sum);
                                    }
                                } else {
                                    let _ = sup.record_failure(
                                        &session_id,
                                        format!("Driver exited during turn: {reason}"),
                                    );
                                }
                            } else if row.summary.state != SessionState::Cold
                                && row.summary.state != SessionState::Failed
                                && row.summary.state != SessionState::Migrating
                                && row.summary.state != SessionState::Moved
                            {
                                if let Ok((rec, sum)) = sup.store.set_state(
                                    &session_id,
                                    SessionState::Cold,
                                    Some(format!("driver_exited: {reason}")),
                                ) {
                                    sup.emit_local(rec, sum);
                                }
                            }
                        }
                        break;
                    }
                }
            }
        });
    }

    pub async fn send_prompt_routed(
        self: &Arc<Self>,
        session_id: &str,
        text: String,
        mode: PromptMode,
        source_label: String,
    ) -> Result<EventRecord> {
        self.send_prompt_routed_with_attachments(session_id, text, mode, source_label, Vec::new())
            .await
    }

    pub async fn send_prompt_routed_with_attachments(
        self: &Arc<Self>,
        session_id: &str,
        text: String,
        mode: PromptMode,
        source_label: String,
        attachments: Vec<BlobAttachment>,
    ) -> Result<EventRecord> {
        match self.route_owner(session_id)? {
            SessionOwner::Local => {
                self.send_prompt_with_attachments(session_id, text, mode, source_label, attachments)
                    .await
            }
            SessionOwner::Remote(peer_id) => {
                // If local blobs exist for attachments, upload them to the remote owner peer so the
                // remote driver can access them on disk.
                let mut remote_attachments = Vec::with_capacity(attachments.len());
                for att in attachments {
                    // A retried prompt may reference a file that already lives only on the
                    // session owner. The owner validates every reference before acceptance.
                    if !self.blobs.has(&att.blob_hash) {
                        remote_attachments.push(att);
                        continue;
                    }
                    self.validate_attachment(&att)?;
                    let bytes = self.blobs.read_bytes(&att.blob_hash)?;
                    let reply = self
                        .call_remote(
                            &peer_id,
                            RpcRequest::UploadBlob {
                                name: att.name,
                                mime: att.mime,
                                data_base64: base64::engine::general_purpose::STANDARD
                                    .encode(bytes),
                            },
                        )
                        .await?;
                    let RpcResponse::Blob { attachment } = reply else {
                        bail!("the remote host did not accept the file");
                    };
                    if attachment.blob_hash != att.blob_hash {
                        bail!("the remote file does not match the upload");
                    }
                    remote_attachments.push(attachment);
                }
                match self
                    .call_remote(
                        &peer_id,
                        RpcRequest::SendPrompt {
                            session_id: session_id.to_string(),
                            text,
                            mode,
                            source: source_label,
                            attachments: remote_attachments,
                        },
                    )
                    .await?
                {
                    RpcResponse::Event { event } => Ok(event),
                    other => bail!("unexpected remote SendPrompt response: {other:?}"),
                }
            }
        }
    }

    pub async fn send_prompt(
        self: &Arc<Self>,
        session_id: &str,
        text: String,
        mode: PromptMode,
        source_label: String,
    ) -> Result<EventRecord> {
        self.send_prompt_with_attachments(session_id, text, mode, source_label, Vec::new())
            .await
    }

    pub async fn send_prompt_with_attachments(
        self: &Arc<Self>,
        session_id: &str,
        text: String,
        mode: PromptMode,
        source_label: String,
        attachments: Vec<BlobAttachment>,
    ) -> Result<EventRecord> {
        let lock = self.session_wake_lock(session_id).await;
        let _sending = lock.lock().await;
        self.send_prompt_locked(session_id, text, mode, source_label, attachments)
            .await
    }

    pub(super) async fn send_prompt_locked(
        self: &Arc<Self>,
        session_id: &str,
        text: String,
        mode: PromptMode,
        source_label: String,
        attachments: Vec<BlobAttachment>,
    ) -> Result<EventRecord> {
        self.send_as_locked(
            session_id,
            text,
            mode,
            &self.node_id,
            source_label,
            attachments,
        )
        .await
    }

    pub(super) async fn send_as_locked(
        self: &Arc<Self>,
        session_id: &str,
        text: String,
        mode: PromptMode,
        actor: &str,
        source_label: String,
        attachments: Vec<BlobAttachment>,
    ) -> Result<EventRecord> {
        self.send_from_locked(
            session_id,
            text,
            mode,
            ActorRef {
                node: actor.into(),
                session_id: None,
                label: source_label,
            },
            attachments,
        )
        .await
    }

    pub(super) async fn send_from_locked(
        self: &Arc<Self>,
        session_id: &str,
        text: String,
        mode: PromptMode,
        source: ActorRef,
        attachments: Vec<BlobAttachment>,
    ) -> Result<EventRecord> {
        let session = self.local_work_session(session_id)?;
        if self
            .restart_after_turn
            .lock()
            .await
            .contains_key(session_id)
        {
            if matches!(
                session.state,
                SessionState::Running | SessionState::WaitingApproval
            ) {
                bail!(
                    "Settings are changing. Wait for the current turn to finish before sending another message."
                )
            }
            self.recycle_for_settings(session_id).await;
        }
        if session.driver == "pi"
            && matches!(session.permission_mode.as_deref(), Some(mode) if mode != "auto")
        {
            bail!(
                "Pi cannot enforce the saved permission mode. Choose Pi defaults before continuing."
            )
        }
        let configured = self.configured_session(session_id)?;
        let actor = source.node.clone();
        if let Some(run) = &configured {
            self.check_turn(run, &actor, mode)?;
        }
        let additional = self.additional_paths(&session)?;
        let was_cold = !self.actors.read().await.contains_key(session_id);

        let (attachment_paths, file_context) =
            self.prepare_attachments(&session.driver, &attachments)?;

        // Build Tier-2 checkpoint ONLY when cold-waking a session that has prior history
        // and no native session ID to resume — and build it BEFORE appending the new prompt
        // so the prompt isn't duplicated inside its own checkpoint.
        let mut effective_prompt =
            if was_cold && session.native_session_id.is_none() && session.last_seq > 1 {
                let cp = self.build_tier2_checkpoint(session_id)?;
                if cp.is_empty() {
                    text.clone()
                } else {
                    let origin = if source.label == "Wisp follow-up" {
                        "Conditional follow-up"
                    } else if source.session_id.is_some() {
                        "Agent message"
                    } else {
                        "User prompt"
                    };
                    format!("[Context checkpoint from prior events]\n{cp}\n\n[{origin}]\n{text}")
                }
            } else {
                text.clone()
            };

        // Keep host-specific paths out of the timeline and re-resolve them on retry.
        if !additional.is_empty() {
            effective_prompt.push_str(&format!("\n\n[Additional task folders on this host, subject to current tool permissions]\n{}",
                serde_json::to_string(&additional)?));
        }
        effective_prompt.push_str(&file_context);
        if mode != PromptMode::Steer {
            effective_prompt.push_str(&self.team_instructions(session_id)?);
            if let Some(run) = &configured {
                let env = &run.environment;
                effective_prompt.push_str(&format!(
                    "\n\n[Environment guidance from {} on {}. Does not change permissions.]\n{}",
                    env.name, self.node_name, env.instructions
                ));
                if !env.checks.is_empty() {
                    effective_prompt.push_str("\nWisp will run the configured checks after this turn. Completed reports wait for their results.");
                }
                if env.publish {
                    effective_prompt.push_str("\nPrepare and commit only the intended work on this isolated branch. Do not push or open a pull request. Wisp handles delivery after verification.");
                }
                if !env.tools.is_empty() {
                    effective_prompt
                        .push_str(&format!("\nAvailable tools: {}", env.tools.join(", ")));
                }
                if !env.variables.is_empty() {
                    effective_prompt.push_str(&format!(
                        "\nProject variables: {}",
                        env.variables
                            .keys()
                            .map(|k| format!("WISP_VAR_{k}"))
                            .collect::<Vec<_>>()
                            .join(", ")
                    ));
                }
            }
        }
        let (prompt_ev, sum) = self.store.append_event(
            session_id,
            EventKind::PromptAccepted {
                source,
                text,
                mode,
                attachments,
            },
            None,
        )?;
        self.emit_local(prompt_ev.clone(), sum);
        if mode != PromptMode::Steer
            && let Some(run) = configured
        {
            self.begin_execution_turn(run, prompt_ev.seq, &actor)?;
        }

        // Keep the original prompt (including attachments) available for a manual
        // retry even when starting the subprocess or initializing the thread fails.
        if session.state == SessionState::Failed {
            self.store.set_last_summary(session_id, None)?;
        }
        if session.state != SessionState::Running {
            let (st_ev, st_sum) = self
                .store
                .set_state(session_id, SessionState::Running, None)?;
            self.emit_local(st_ev, st_sum);
        }

        let handle = self
            .ensure_warm_locked(session_id)
            .await
            .inspect_err(|_| self.execution_error(session_id, "Could not start this agent."))?;
        if let Err(err) = handle
            .send_turn(&effective_prompt, mode, &attachment_paths)
            .await
        {
            error!(session_id, ?err, "driver send_turn failed");
            if mode != PromptMode::Steer {
                self.execution_error(
                    session_id,
                    "Agent rejected the turn. Check the conversation before retrying.",
                );
                self.record_failure(session_id, format!("Driver rejected turn: {err}"))?;
            }
            return Err(err);
        }

        Ok(prompt_ev)
    }

    pub async fn compact_session_routed(
        self: &Arc<Self>,
        session_id: &str,
        instructions: Option<String>,
    ) -> Result<()> {
        match self.route_owner(session_id)? {
            SessionOwner::Local => self.compact_session(session_id, instructions).await,
            SessionOwner::Remote(peer_id) => {
                self.call_remote(
                    &peer_id,
                    RpcRequest::CompactSession {
                        session_id: session_id.to_string(),
                        instructions,
                    },
                )
                .await?;
                Ok(())
            }
        }
    }

    pub async fn compact_session(
        self: &Arc<Self>,
        session_id: &str,
        instructions: Option<String>,
    ) -> Result<()> {
        let lock = self.session_wake_lock(session_id).await;
        let _guard = lock.lock().await;
        let handle = self.ensure_warm_locked(session_id).await?;
        handle.compact(instructions.as_deref()).await
    }

    // ── Approvals, Interrupt, Hibernate, Fork ────────────────────────────────

    pub async fn resolve_approval_routed(
        self: &Arc<Self>,
        session_id: &str,
        approval_id: &str,
        decision: ApprovalDecision,
        resolved_by: EndpointId,
    ) -> Result<EventRecord> {
        match self.route_owner(session_id)? {
            SessionOwner::Local => {
                self.resolve_approval(session_id, approval_id, decision, resolved_by)
                    .await
            }
            SessionOwner::Remote(peer_id) => {
                match self
                    .call_remote(
                        &peer_id,
                        RpcRequest::ResolveApproval {
                            session_id: session_id.to_string(),
                            approval_id: approval_id.to_string(),
                            decision,
                            resolved_by,
                        },
                    )
                    .await?
                {
                    RpcResponse::Event { event } => Ok(event),
                    other => bail!("unexpected remote ResolveApproval response: {other:?}"),
                }
            }
        }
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

        self.emit_local(resolved.event.clone(), resolved.summary);

        if let Some(handle) = self.actors.read().await.get(session_id).cloned() {
            let (st_ev, st_sum) = self.store.set_state(
                session_id,
                SessionState::Running,
                Some("approval_resolved".into()),
            )?;
            self.emit_local(st_ev, st_sum);
            self.approval_progress(session_id, false);
            handle
                .resolve_approval(&resolved.vendor_request_id, decision)
                .await?;
        } else {
            let (note_ev, note_sum) = self.store.append_event(
                session_id,
                EventKind::MigrationNote {
                    text: "Approval resolved while process was cold; next prompt will resume with updated policy.".into(),
                },
                None,
            )?;
            self.emit_local(note_ev, note_sum);
            let (st_ev, st_sum) = self.store.set_state(session_id, SessionState::Cold, None)?;
            self.emit_local(st_ev, st_sum);
        }

        Ok(resolved.event)
    }

    pub async fn interrupt_routed(self: &Arc<Self>, session_id: &str) -> Result<()> {
        match self.route_owner(session_id)? {
            SessionOwner::Local => self.interrupt(session_id).await,
            SessionOwner::Remote(peer_id) => {
                self.call_remote(
                    &peer_id,
                    RpcRequest::Interrupt {
                        session_id: session_id.to_string(),
                    },
                )
                .await?;
                Ok(())
            }
        }
    }

    pub async fn interrupt(self: &Arc<Self>, session_id: &str) -> Result<()> {
        if let Some(handle) = self.actors.read().await.get(session_id).cloned() {
            handle.interrupt().await?;
        }
        Ok(())
    }

    pub async fn hibernate_routed(self: &Arc<Self>, session_id: &str) -> Result<SessionSummary> {
        match self.route_owner(session_id)? {
            SessionOwner::Local => self.hibernate(session_id).await,
            SessionOwner::Remote(peer_id) => {
                match self
                    .call_remote(
                        &peer_id,
                        RpcRequest::Hibernate {
                            session_id: session_id.to_string(),
                        },
                    )
                    .await?
                {
                    RpcResponse::Session { session } => {
                        self.emit_summary_only(session.clone(), false);
                        Ok(session)
                    }
                    other => bail!("unexpected remote Hibernate response: {other:?}"),
                }
            }
        }
    }

    pub async fn hibernate(self: &Arc<Self>, session_id: &str) -> Result<SessionSummary> {
        let lock = self.session_wake_lock(session_id).await;
        let _wake_guard = lock.lock().await;
        if self.local_work_session(session_id)?.pending_approvals > 0 {
            bail!("resolve pending decisions before hibernating");
        }
        if let Some(handle) = self.actors.write().await.remove(session_id) {
            let _ = handle.shutdown().await;
        }
        self.turn_ended(
            session_id,
            None,
            wisp_proto::assignments::Phase::Stopped,
            "Hibernated by the operator.",
        );
        self.cleanup_mcp_session(session_id).await;
        let (ev, sum) = self.store.set_state(
            session_id,
            SessionState::Cold,
            Some("hibernated_by_operator".into()),
        )?;
        let tagged = self.tag_local(sum);
        self.emit_local(ev, tagged.clone());
        Ok(tagged)
    }

    pub async fn rename_session_routed(
        self: &Arc<Self>,
        session_id: &str,
        title: String,
    ) -> Result<SessionSummary> {
        match self.route_owner(session_id)? {
            SessionOwner::Local => self.rename_session(session_id, &title),
            SessionOwner::Remote(peer_id) => {
                match self
                    .call_remote(
                        &peer_id,
                        RpcRequest::RenameSession {
                            session_id: session_id.to_string(),
                            title,
                        },
                    )
                    .await?
                {
                    RpcResponse::Session { session } => {
                        self.emit_summary_only(session.clone(), false);
                        Ok(session)
                    }
                    other => bail!("unexpected remote RenameSession response: {other:?}"),
                }
            }
        }
    }

    pub fn rename_session(&self, session_id: &str, title: &str) -> Result<SessionSummary> {
        let sum = self.store.rename_session(session_id, title)?;
        let tagged = self.tag_local(sum);
        self.emit_summary_only(tagged.clone(), true);
        Ok(tagged)
    }

    pub async fn archive_session_routed(
        self: &Arc<Self>,
        session_id: &str,
        archived: bool,
    ) -> Result<SessionSummary> {
        match self.route_owner(session_id)? {
            SessionOwner::Local => self.archive_session(session_id, archived),
            SessionOwner::Remote(peer_id) => {
                match self
                    .call_remote(
                        &peer_id,
                        RpcRequest::ArchiveSession {
                            session_id: session_id.to_string(),
                            archived,
                        },
                    )
                    .await?
                {
                    RpcResponse::Session { session } => {
                        self.emit_summary_only(session.clone(), false);
                        Ok(session)
                    }
                    other => bail!("unexpected remote ArchiveSession response: {other:?}"),
                }
            }
        }
    }

    pub fn archive_session(&self, session_id: &str, archived: bool) -> Result<SessionSummary> {
        let sum = self.store.set_archived(session_id, archived)?;
        if archived {
            self.notify_watches();
        }
        let tagged = self.tag_local(sum);
        self.emit_summary_only(tagged.clone(), true);
        Ok(tagged)
    }

    pub async fn update_session_config_routed(
        self: &Arc<Self>,
        session_id: &str,
        model: Option<Option<String>>,
        effort: Option<Option<String>>,
        permission_mode: Option<Option<String>>,
    ) -> Result<SessionSummary> {
        match self.route_owner(session_id)? {
            SessionOwner::Local => {
                self.update_session_config(session_id, model, effort, permission_mode)
                    .await
            }
            SessionOwner::Remote(peer_id) => {
                match self
                    .call_remote(
                        &peer_id,
                        RpcRequest::UpdateSessionConfig {
                            session_id: session_id.to_string(),
                            model,
                            effort,
                            permission_mode,
                        },
                    )
                    .await?
                {
                    RpcResponse::Session { session } => {
                        self.emit_summary_only(session.clone(), false);
                        Ok(session)
                    }
                    other => bail!("unexpected remote UpdateSessionConfig response: {other:?}"),
                }
            }
        }
    }

    pub async fn update_session_config(
        self: &Arc<Self>,
        session_id: &str,
        model: Option<Option<String>>,
        effort: Option<Option<String>>,
        permission_mode: Option<Option<String>>,
    ) -> Result<SessionSummary> {
        let lock = self.session_wake_lock(session_id).await;
        let _wake_guard = lock.lock().await;

        let previous = self.local_work_session(session_id)?;
        let inherit_effort = effort.is_none() && model.is_some();
        let selected = self.selection(
            &previous.driver,
            model.unwrap_or_else(|| previous.model.clone()),
            effort.unwrap_or_else(|| previous.effort.clone()),
            permission_mode.unwrap_or_else(|| previous.permission_mode.clone()),
            inherit_effort,
        )?;
        if selected == selection::Selection::current(&previous) {
            return Ok(previous);
        }

        let busy = matches!(
            previous.state,
            SessionState::Running | SessionState::WaitingApproval
        );
        let actor = self.actors.read().await.get(session_id).cloned();
        let mut restart = false;
        if let Some(handle) = &actor {
            if busy || previous.driver == "pi" {
                restart = true;
            } else {
                match handle
                    .update_config(
                        selected.model.as_deref(),
                        selected.effort.as_deref(),
                        selected.permission.as_deref(),
                    )
                    .await
                {
                    Ok(applied) => restart = !applied,
                    Err(error) => {
                        // A failed/uncertain multi-setting change can have taken
                        // partial effect. Resume with the last committed settings.
                        self.recycle_for_settings(session_id).await;
                        return Err(error);
                    }
                }
            }
        }

        let result = self.store.update_session_config(
            session_id,
            Some(selected.model),
            Some(selected.effort),
            Some(selected.permission),
        );
        let (ev, sum) = match result {
            Ok(pair) => pair,
            Err(error) => {
                if actor.is_some() && !busy {
                    self.recycle_for_settings(session_id).await;
                }
                return Err(error);
            }
        };
        let tagged = self.tag_local(sum);
        self.emit_local(ev, tagged.clone());
        if restart {
            if busy {
                self.restart_after_turn
                    .lock()
                    .await
                    .entry(session_id.to_owned())
                    .or_insert_with(|| selection::Selection::current(&previous));
            } else {
                self.recycle_for_settings(session_id).await;
                if tagged.state == SessionState::Idle {
                    let (event, summary) = self.store.set_state(
                        session_id,
                        SessionState::Cold,
                        Some("config_updated".into()),
                    )?;
                    let summary = self.tag_local(summary);
                    self.emit_local(event, summary.clone());
                    return Ok(summary);
                }
            }
        }
        Ok(tagged)
    }

    pub async fn delete_session_routed(self: &Arc<Self>, session_id: &str) -> Result<bool> {
        match self.route_owner(session_id)? {
            SessionOwner::Local => self.delete_session(session_id).await,
            SessionOwner::Remote(peer_id) => {
                match self
                    .call_remote(
                        &peer_id,
                        RpcRequest::DeleteSession {
                            session_id: session_id.to_string(),
                        },
                    )
                    .await?
                {
                    RpcResponse::Ok => {
                        let _ = self.store.delete_session(session_id);
                        let msg = WsServerMessage::SessionDeleted {
                            session_id: session_id.to_string(),
                        };
                        let _ = self.bus.send(msg);
                        Ok(true)
                    }
                    other => bail!("unexpected remote DeleteSession response: {other:?}"),
                }
            }
        }
    }

    pub async fn delete_session(self: &Arc<Self>, session_id: &str) -> Result<bool> {
        let lock = self.session_wake_lock(session_id).await;
        let _wake_guard = lock.lock().await;
        self.store.ensure_assignments_settled(session_id)?;
        if self
            .store
            .get_session(session_id)?
            .is_some_and(|s| s.summary.state == SessionState::Migrating)
        {
            bail!("cannot delete a session during a handoff");
        }
        if self
            .runs
            .lock()
            .await
            .values()
            .any(|(sid, _)| sid == session_id)
        {
            bail!("stop running commands before deleting");
        }
        if let Some(handle) = self.actors.write().await.remove(session_id) {
            let _ = handle.shutdown().await;
        }
        self.cleanup_mcp_session(session_id).await;
        let deleted = self.store.delete_session(session_id)?;
        self.terminals.forget_session(session_id);
        drop(_wake_guard);
        self.wake_locks.lock().await.remove(session_id);
        if deleted {
            let msg = WsServerMessage::SessionDeleted {
                session_id: session_id.to_string(),
            };
            let _ = self.bus.send(msg.clone());
            let _ = self.local_origin_bus.send(msg);
        }
        Ok(deleted)
    }

    pub async fn fork_session_routed(
        self: &Arc<Self>,
        source_session_id: &str,
        at_seq: Option<u64>,
        override_driver: Option<String>,
        title: Option<String>,
    ) -> Result<SessionSummary> {
        self.fork_session_routed_with_config(
            source_session_id,
            at_seq,
            override_driver,
            title,
            None,
            None,
            None,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn fork_session_routed_with_config(
        self: &Arc<Self>,
        source_session_id: &str,
        at_seq: Option<u64>,
        override_driver: Option<String>,
        title: Option<String>,
        model: Option<String>,
        effort: Option<String>,
        permission_mode: Option<String>,
    ) -> Result<SessionSummary> {
        match self.route_owner(source_session_id)? {
            SessionOwner::Local => {
                self.fork_session_with_config(
                    source_session_id,
                    at_seq,
                    override_driver,
                    title,
                    model,
                    effort,
                    permission_mode,
                )
                .await
            }
            SessionOwner::Remote(peer_id) => {
                match self
                    .call_remote(
                        &peer_id,
                        RpcRequest::ForkSession {
                            source_session_id: source_session_id.to_string(),
                            at_seq,
                            override_driver,
                            title,
                            model,
                            effort,
                            permission_mode,
                        },
                    )
                    .await?
                {
                    RpcResponse::Session { session } => {
                        self.emit_summary_only(session.clone(), false);
                        Ok(session)
                    }
                    other => bail!("unexpected remote ForkSession response: {other:?}"),
                }
            }
        }
    }

    pub async fn fork_session(
        self: &Arc<Self>,
        source_session_id: &str,
        at_seq: Option<u64>,
        override_driver: Option<String>,
        title: Option<String>,
    ) -> Result<SessionSummary> {
        self.fork_session_with_config(
            source_session_id,
            at_seq,
            override_driver,
            title,
            None,
            None,
            None,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn fork_session_with_config(
        self: &Arc<Self>,
        source_session_id: &str,
        at_seq: Option<u64>,
        override_driver: Option<String>,
        title: Option<String>,
        model: Option<String>,
        effort: Option<String>,
        permission_mode: Option<String>,
    ) -> Result<SessionSummary> {
        if let Some(ref d) = override_driver {
            if self.drivers.get(d).is_none() {
                bail!("unknown driver '{d}'");
            }
        }
        let source = self.local_work_session(source_session_id)?;
        let driver = override_driver.as_deref().unwrap_or(&source.driver);
        let same = driver == source.driver;
        let inherit_effort = effort.is_none();
        let selected = self.selection(
            driver,
            model.or_else(|| same.then(|| source.model.clone()).flatten()),
            effort.or_else(|| same.then(|| source.effort.clone()).flatten()),
            permission_mode.or_else(|| {
                if same {
                    source.permission_mode.clone()
                } else if driver != "pi" {
                    Some(self.settings().default_permission_mode)
                } else {
                    None
                }
            }),
            inherit_effort,
        )?;
        // The store distinguishes an omitted override (inherit) from a reset.
        let explicit = |value: Option<String>| Some(value.unwrap_or_else(|| "default".into()));
        let (summary, events) = self.store.fork_session_with_config(
            source_session_id,
            at_seq,
            override_driver,
            title,
            explicit(selected.model),
            explicit(selected.effort),
            explicit(selected.permission),
        )?;
        let tagged = self.tag_local(summary);
        let _ = self.store.upsert_directory_summary(&tagged);
        for ev in events {
            let msg = WsServerMessage::Event { event: ev };
            let _ = self.bus.send(msg.clone());
            let _ = self.local_origin_bus.send(msg);
        }
        let sum_msg = WsServerMessage::SessionUpdated {
            work_changed: false,
            session: tagged.clone(),
        };
        let _ = self.bus.send(sum_msg.clone());
        let _ = self.local_origin_bus.send(sum_msg);
        Ok(tagged)
    }

    fn build_tier2_checkpoint(&self, session_id: &str) -> Result<String> {
        let events = self.store.list_events_after(session_id, 0)?;
        let mut lines = Vec::new();
        let mut current_assistant = String::new();
        let mut prompt_start = None;
        for ev in events {
            match ev.kind {
                EventKind::PromptAccepted { source, text, .. } => {
                    if !current_assistant.is_empty() {
                        lines.push(format!(
                            "Assistant: {}",
                            std::mem::take(&mut current_assistant)
                        ));
                    }
                    prompt_start = Some(lines.len());
                    lines.push(format!("{}: {}", source.label, text));
                }
                EventKind::MessageDelta {
                    channel: wisp_proto::DeltaChannel::Assistant,
                    text,
                    ..
                } => {
                    current_assistant.push_str(&text);
                }
                EventKind::SessionStateChanged {
                    state: SessionState::Failed,
                    ..
                } => {
                    // A startup rejection did not process its input. Don't insert
                    // it a second time as context on a subsequent manual retry.
                    if let Some(start) = prompt_start.take()
                        && current_assistant.is_empty()
                    {
                        lines.truncate(start);
                    }
                }
                EventKind::TurnCompleted { .. } => {
                    prompt_start = None;
                    if !current_assistant.is_empty() {
                        lines.push(format!(
                            "Assistant: {}",
                            std::mem::take(&mut current_assistant)
                        ));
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

/// Extract a crisp single-line summary snippet from assistant prose for Inbox & Mobile cards.
fn extract_summary_snippet(raw: &str) -> Option<String> {
    let mut in_fence = false;
    for line in raw.lines() {
        let t = line.trim();
        if t.starts_with("```") {
            in_fence = !in_fence;
            continue;
        }
        if in_fence || t.is_empty() {
            continue;
        }
        let cleaned = t
            .trim_start_matches('#')
            .trim_start_matches(['-', '*', '•', '>'])
            .trim()
            .replace("**", "")
            .replace('`', "");
        if cleaned.len() >= 4 {
            let truncated: String = cleaned.chars().take(160).collect();
            return Some(truncated);
        }
    }
    None
}
