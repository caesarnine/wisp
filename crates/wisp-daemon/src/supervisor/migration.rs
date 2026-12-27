use super::*;
use wisp_proto::work::{Draft, GitScope, Task, WorkOp};

impl Supervisor {
    /// Migrate either a locally-owned session or ask a remote owner peer to migrate it to `target_node_query`.
    pub async fn move_session_routed(
        self: &Arc<Self>,
        session_id: &str,
        target_node_query: &str,
        target_workspace_hint: Option<String>,
    ) -> Result<MigrationAck> {
        match self.route_owner(session_id)? {
            SessionOwner::Local => {
                self.move_session(session_id, target_node_query, target_workspace_hint)
                    .await
            }
            SessionOwner::Remote(owner_peer) => {
                let target_id = match self.resolve_peer_query(target_node_query).await? {
                    Some(peer) => peer.endpoint_id,
                    None => self.node_id.clone(),
                };
                if target_id == owner_peer {
                    bail!("session is already hosted on that node");
                }
                match self
                    .call_remote(
                        &owner_peer,
                        RpcRequest::RequestMove {
                            session_id: session_id.to_string(),
                            target_node: target_id,
                            target_workspace_hint,
                        },
                    )
                    .await?
                {
                    RpcResponse::Migrated { ack } => Ok(ack),
                    other => bail!("unexpected remote RequestMove response: {other:?}"),
                }
            }
        }
    }

    /// Hand off all active/cold local sessions on this node to a paired remote node (e.g., before closing a laptop).
    pub async fn drain_local_sessions(
        self: &Arc<Self>,
        target_node_query: &str,
        target_workspace_hint: Option<String>,
    ) -> Result<DrainReport> {
        let Some(target_peer) = self.resolve_peer_query(target_node_query).await? else {
            bail!("target node resolves to this same local node");
        };

        let candidates: Vec<SessionSummary> = self
            .store
            .list_sessions()?
            .into_iter()
            .filter(|s| s.state != SessionState::Moved && s.archived_at_ms.is_none())
            .collect();

        let mut moved = Vec::new();
        let mut failed = Vec::new();
        for s in candidates {
            match self
                .move_session(
                    &s.session_id,
                    &target_peer.endpoint_id,
                    target_workspace_hint.clone(),
                )
                .await
            {
                Ok(ack) => moved.push(ack),
                Err(err) => failed.push(DrainFailure {
                    session_id: s.session_id,
                    title: s.title,
                    error: err.to_string(),
                }),
            }
        }

        Ok(DrainReport {
            from_node: self.node_id.clone(),
            from_node_name: self.node_name.clone(),
            target_node: target_peer.endpoint_id,
            target_node_name: target_peer.label,
            moved,
            failed,
        })
    }

    pub(super) fn check_target(
        &self,
        driver: &str,
        workspace: &str,
        delta: &WorkspaceDeltaRef,
    ) -> Result<Value> {
        let ready = self
            .drivers
            .descriptors()
            .into_iter()
            .find(|d| d.name == driver)
            .context("driver unavailable at destination")?;
        if ready.health != DriverHealth::Ready {
            bail!(
                "{driver} is not ready on {} ({:?})",
                self.node_name,
                ready.health
            );
        }
        let hint = resolve_workspace_path(workspace);
        if delta.kind == "git_delta" {
            let out = std::process::Command::new("git")
                .arg("-C")
                .arg(&hint)
                .args(["rev-parse", "--is-inside-work-tree"])
                .output()?;
            if !out.status.success() || out.stdout != b"true\n" {
                bail!(
                    "{} needs a Git checkout at {}. Supply its repository path before moving.",
                    self.node_name,
                    hint.display()
                );
            }
            if !delta.has_bundle {
                let base = delta.base_commit.as_deref().context("missing Git base")?;
                if !matches!(base.len(), 40 | 64)
                    || !base.bytes().all(|b| b.is_ascii_hexdigit())
                    || !std::process::Command::new("git")
                        .arg("-C")
                        .arg(&hint)
                        .args(["cat-file", "-e", &format!("{base}^{{commit}}")])
                        .output()?
                        .status
                        .success()
                {
                    bail!(
                        "destination is missing the base commit. Sync the checkout before moving."
                    );
                }
            }
        }
        Ok(
            json!({"driver": driver, "target": self.node_name, "workspace":hint,
            "kind": delta.kind,"base":delta.base_commit,"bytes":delta.bytes,"revision":delta.revision,
            "restores_index":true,"inbox_policy":true,"agent_protocol":1}),
        )
    }

    async fn prepare_move(
        &self,
        session_id: &str,
        peer: &PeerInfo,
        workspace: Option<String>,
    ) -> Result<(
        WorkspaceDeltaRef,
        Value,
        Option<wisp_proto::team::Continuity>,
    )> {
        let s = self.local_work_session(session_id)?;
        if self
            .store
            .session_assignments(session_id)?
            .iter()
            .any(|a| a.report.phase.active())
        {
            bail!("Finish or stop outstanding assignments before moving this session.");
        }
        if !self.workspace_grant(&s)?.checkout_ids.is_empty() {
            bail!(
                "Send additional workspaces separately, then remove them from this agent before moving. Folder permissions stay on this host."
            );
        }
        if s.pending_approvals > 0
            || matches!(
                s.state,
                SessionState::Running | SessionState::WaitingApproval
            )
        {
            bail!("finish the active turn and resolve decisions before moving");
        }
        if self
            .runs
            .lock()
            .await
            .values()
            .any(|(id, _)| id == session_id)
        {
            bail!("a command is still running");
        }
        if self
            .store
            .session_watches(session_id)?
            .iter()
            .any(|w| w.state.active())
        {
            bail!("Finish or cancel active follow-ups in Overview before moving this session.");
        }
        if self.has_queued_prompts(session_id)? {
            bail!("Finish or cancel queued follow-ups before moving this session");
        }
        let source = PathBuf::from(&s.workspace_path);
        let store = self.blobs.clone();
        let node = self.node_id.clone();
        let (delta, manifest, files) = tokio::task::spawn_blocking(move || -> Result<_> {
            use wisp_workspace::{changes, transfer};
            let summary = if source.ancestors().any(|p| p.join(".git").exists()) {
                if !changes::is_root(&source) {
                    bail!("This session is in a subfolder. Attach the repository root to send selected changes.");
                }
                let summary = changes::inspect(&source, GitScope::Working, None)?;
                summary.verify(&summary.stamp)?;
                if summary.head.is_none() {
                    bail!("Commit a base revision before moving a Git checkout.");
                }
                Some(summary)
            } else {
                None
            };
            let delta = pack_workspace_delta(&source,&store,&node)?;
            let manifest = transfer::manifest(&store,&delta)?;
            let files = if let Some(summary) = summary {
                changes::inspect(&source, GitScope::Working, None)?.verify(&summary.stamp)?;
                json!(summary.files)
            } else {
                json!(manifest.untracked_files.iter().map(|path|json!({"path":path})).collect::<Vec<_>>())
            };
            Ok((delta,manifest,files))
        }).await??;
        let hint = workspace
            .filter(|w| !w.trim().is_empty())
            .unwrap_or_else(|| s.workspace_path.clone());
        let action = WorkOp::CheckTarget {
            driver: s.driver.clone(),
            workspace: hint.clone(),
            delta: delta.clone(),
        };
        let RpcResponse::Work { mut result } = self
            .call_remote(&peer.endpoint_id, RpcRequest::Work { action })
            .await?
        else {
            bail!("destination did not confirm readiness");
        };
        let restricted = self
            .store
            .get_session(session_id)?
            .context("Session no longer available")?
            .policy
            .replies_only;
        if restricted && result["inbox_policy"] != true {
            bail!("Update the destination Wisp host to keep this agent's replies-only inbox.");
        }
        if delta.has_index && result["restores_index"] != true {
            bail!("Update the destination Wisp host to preserve staged files.");
        }
        // Another device can change a draft without adding a session event.
        // Bind consent to that exact revision, including any attachments.
        let draft = self
            .store
            .work_value::<Draft>(&format!("draft:{session_id}"))?
            .unwrap_or_default();
        result["has_draft"] = json!(
            !draft.text.is_empty() || !draft.comments.is_empty() || !draft.attachments.is_empty()
        );
        result["draft_files"] = json!(draft.attachments.len());
        let continuity = self.store.move_context(&s, s.parent_session_id.is_none())?;
        if let Some(c) = &continuity {
            if result["agent_protocol"] != 1 {
                bail!(
                    "Update the destination Wisp host to preserve the agent’s identity, notes and assignments."
                )
            }
            result["identity"] = json!(c.identity.as_ref().map(|(_, profile)| &profile.name));
            result["note_revisions"] = json!(c.agent_notes.len() + c.task_notes.len());
            result["assignment_count"] = json!(c.assignments.len());
        }
        let fingerprint = serde_json::to_vec(&(
            &s.session_id,
            &continuity,
            draft.version,
            restricted,
            s.generation,
            s.last_seq,
            &peer.endpoint_id,
            &hint,
            &delta.revision,
            &manifest.branch,
            manifest.has_bundle,
            &result["workspace"],
        ))?;
        result["confirmation"] = json!(blake3::hash(&fingerprint).to_hex().to_string());
        result["branch"] = json!(manifest.branch);
        result["has_bundle"] = json!(manifest.has_bundle);
        result["has_index"] = json!(manifest.has_index);
        result["files"] = files;
        result["native"] = json!(
            s.native_session_id.is_some()
                && self
                    .drivers
                    .descriptors()
                    .iter()
                    .any(|d| d.name == s.driver && d.native_teleport)
        );
        Ok((delta, result, continuity))
    }

    pub(super) async fn preflight(
        &self,
        sid: &str,
        target: &str,
        hint: Option<String>,
    ) -> Result<Value> {
        let peer = self
            .resolve_peer_query(target)
            .await?
            .context("already on this machine")?;
        if let Some((pending, bundle)) = self
            .store
            .work_value::<(String, MigrationBundle)>(&format!("move:{sid}"))?
        {
            if pending != peer.endpoint_id {
                bail!("retry pending handoff to {pending} first");
            }
            return Ok(json!({"target":peer.label,"kind":"resume pending handoff",
                "workspace":bundle.target_workspace_hint,"pending":true,
                "confirmation":format!("pending-{}",bundle.session.generation)}));
        }
        Ok(self.prepare_move(sid, &peer, hint).await?.1)
    }

    pub async fn move_session(
        self: &Arc<Self>,
        session_id: &str,
        target_node_query: &str,
        target_workspace_hint: Option<String>,
    ) -> Result<MigrationAck> {
        self.move_session_checked(session_id, target_node_query, target_workspace_hint, None)
            .await
    }

    pub(super) async fn move_session_checked(
        self: &Arc<Self>,
        session_id: &str,
        target_node_query: &str,
        target_workspace_hint: Option<String>,
        expected: Option<&str>,
    ) -> Result<MigrationAck> {
        let target_peer = self
            .resolve_peer_query(target_node_query)
            .await?
            .context("already on this machine")?;
        let lock = self.session_wake_lock(session_id).await;
        let _wake_guard = lock.lock().await;
        if let Some((target, bundle)) = self
            .store
            .work_value::<(String, MigrationBundle)>(&format!("move:{session_id}"))?
        {
            if target != target_peer.endpoint_id {
                bail!("retry pending handoff to {target} first");
            }
            if expected
                .is_some_and(|value| value != format!("pending-{}", bundle.session.generation))
            {
                bail!("A handoff is pending. Check its outcome before continuing.");
            }
            let action = WorkOp::Receipt {
                session_id: session_id.to_owned(),
                generation: bundle.session.generation + 1,
            };
            let RpcResponse::Work { result } = self
                .call_remote(&target, RpcRequest::Work { action })
                .await
                .context("could not check destination receipt, retry when connected")?
            else {
                bail!("destination did not return a receipt");
            };
            return self
                .complete_move(&target_peer, bundle, serde_json::from_value(result)?)
                .await;
        }
        let (delta, preview, continuity) = self
            .prepare_move(session_id, &target_peer, target_workspace_hint.clone())
            .await?;
        if expected.is_some_and(|token| preview["confirmation"] != token) {
            bail!("The session or checkout changed. Review the move again.");
        }
        let (row, events, pending_inbox) = self.store.export_session_for_migration(session_id)?;
        let ws_path = PathBuf::from(&row.summary.workspace_path);
        let workspace_delta = Some(delta);

        // Tier-1 native state export (lossless driver transcript/session teleport over `/wisp/blob/1`)
        let native_state = if let Some(ref native_id) = row.summary.native_session_id {
            if let Some(driver) = self.drivers.get(&row.summary.driver) {
                match driver.export_native_state(native_id, &ws_path).await {
                    Ok(Some(bytes)) => match self.blobs.put_bytes(&bytes) {
                        Ok(meta) => Some(NativeStateRef {
                            source_node: self.node_id.clone(),
                            driver: row.summary.driver.clone(),
                            native_id: native_id.clone(),
                            old_workspace: row.summary.workspace_path.clone(),
                            blob_hash: meta.hash,
                            bytes: meta.bytes,
                        }),
                        Err(err) => {
                            warn!(session_id, ?err, "failed storing Tier-1 native state blob");
                            None
                        }
                    },
                    Ok(None) => None,
                    Err(err) => {
                        warn!(
                            session_id,
                            ?err,
                            "Tier-1 native export failed; falling back to Tier-2"
                        );
                        None
                    }
                }
            } else {
                None
            }
        } else {
            None
        };

        if self
            .store
            .session_watches(session_id)?
            .iter()
            .any(|w| w.state.active())
        {
            bail!("Finish or cancel active follow-ups in Overview before moving this session.");
        }
        if self.has_queued_prompts(session_id)? {
            bail!("Finish or cancel queued follow-ups before moving this session");
        }
        let scratch = self.is_scratch(&row.summary.workspace_path);
        let mut source_key = None;
        if !scratch {
            // Keep legacy implicit links after this host no longer owns the agent.
            if let Some(link) = self
                .checkouts(std::slice::from_ref(&row.summary))?
                .values()
                .find(|w| {
                    w.thread_id == row.summary.thread_id
                        && w.path == row.summary.workspace_path
                        && !w.detached
                })
            {
                self.remember_checkout(&link.thread_id, &link.path, &link.source, link.isolated)?;
                source_key = Some(self.source_key(&link.source));
            }
        }
        let bundle = MigrationBundle {
            continuity,
            scratch,
            source_key,
            draft: self.store.work_value(&format!("draft:{session_id}"))?,
            task: self
                .store
                .work_value::<Task>(&format!("task:{}", row.summary.thread_id))?
                .filter(|t| t.anchor == session_id),
            reviews: self
                .store
                .work_value(&format!("reviews:{session_id}"))?
                .unwrap_or_default(),
            from_node: self.node_id.clone(),
            from_node_name: self.node_name.clone(),
            session: self.tag_local(row.summary.clone()),
            policy: row.policy,
            events,
            pending_inbox,
            target_workspace_hint,
            workspace_delta,
            native_state,
        };

        if serde_json::to_vec(&bundle)?.len() + 128 > wisp_proto::wire::MAX_FRAME_BYTES {
            bail!(
                "handoff exceeds the RPC size limit. Continue in a new session with task notes instead."
            );
        }
        self.store.begin_move(&target_peer.endpoint_id, &bundle)?;
        let mut frozen = bundle.session.clone();
        frozen.state = SessionState::Migrating;
        self.emit_summary_only(frozen, true);
        if let Some(handle) = self.actors.write().await.remove(session_id) {
            let _ = handle.shutdown().await;
        }
        self.cleanup_mcp_session(session_id).await;
        self.complete_move(&target_peer, bundle, None).await
    }

    // The durable intent fences the source until acknowledgement. Retrying after a
    // dropped connection reuses the immutable bundle and the destination receipt.
    async fn complete_move(
        &self,
        peer: &PeerInfo,
        bundle: MigrationBundle,
        receipt: Option<MigrationAck>,
    ) -> Result<MigrationAck> {
        let sid = bundle.session.session_id.clone();
        let session_id = sid.as_str();
        let generation = bundle.session.generation + 1;
        let result = if let Some(ack) = receipt {
            RpcResponse::Migrated { ack }
        } else {
            let net = self
                .net
                .read()
                .await
                .clone()
                .context("network unavailable")?;
            net.call_peer(
                &peer.endpoint_id,
                peer.addr_json.as_deref(),
                RpcRequest::MigrateSession { bundle },
            )
            .await
            .with_context(|| {
                format!(
                    "handoff unconfirmed; retry move to {} to reconcile",
                    peer.label
                )
            })?
        };
        let ack = match result {
            RpcResponse::Migrated { ack }
                if ack.session_id == session_id
                    && ack.target_node == peer.endpoint_id
                    && ack.new_generation == generation
                    && !ack.workspace.is_empty() =>
            {
                ack
            }
            RpcResponse::Error { message } => {
                self.store.abort_move(session_id)?;
                let (ev, s) = self.store.set_state(
                    session_id,
                    SessionState::Cold,
                    Some("handoff rejected".into()),
                )?;
                self.emit_local(ev, s);
                bail!("{} rejected handoff: {message}", peer.label)
            }
            _ => bail!("unverified handoff response; retry to reconcile"),
        };

        let mut moved_summary =
            self.store
                .tombstone_moved_session(session_id, &ack.target_node, ack.new_generation)?;
        moved_summary.workspace_path = ack.workspace.clone();
        moved_summary.state = SessionState::Cold;
        moved_summary.owner_node = ack.target_node.clone();
        moved_summary.owner_name = ack.target_node_name.clone();
        moved_summary.last_seq = ack.last_seq;
        moved_summary.moved_to_endpoint = None;
        self.store.upsert_directory_summary(&moved_summary)?;
        self.emit_summary_only(moved_summary, false);

        Ok(ack)
    }

    pub(super) async fn accept_migrated_session(
        self: &Arc<Self>,
        bundle: MigrationBundle,
    ) -> Result<MigrationAck> {
        if !is_safe_id(&bundle.session.session_id) {
            bail!(
                "invalid session_id '{}' in migration bundle",
                bundle.session.session_id
            );
        }
        if bundle.session.owner_node != bundle.from_node
            || bundle
                .events
                .iter()
                .any(|ev| ev.session_id != bundle.session.session_id)
            || bundle.workspace_delta.as_ref().is_some_and(|delta| {
                delta.source_node != bundle.from_node || delta.revision.is_empty()
            })
            || bundle.native_state.as_ref().is_some_and(|ns| {
                ns.source_node != bundle.from_node || ns.driver != bundle.session.driver
            })
        {
            bail!("invalid source or revision in handoff");
        }
        let sid = &bundle.session.session_id;
        let generation = bundle.session.generation + 1;
        let lock = self.session_wake_lock(sid).await;
        let _guard = lock.lock().await;
        if let Some(receipt) = self
            .store
            .work_value::<MigrationAck>(&format!("receipt:{sid}:{generation}"))?
        {
            return Ok(receipt);
        }
        if let Some(old) = self.store.get_session(sid)? {
            if old.summary.state != SessionState::Moved || old.summary.generation >= generation {
                bail!("destination already has this session");
            }
        }
        let delta = bundle
            .workspace_delta
            .as_ref()
            .context("missing workspace delta")?;
        let mut hashes = HashSet::new();
        for ev in &bundle.events {
            match &ev.kind {
                EventKind::ArtifactPublished { blob_hash, .. } => {
                    hashes.insert(blob_hash);
                }
                EventKind::PromptAccepted { attachments, .. } => {
                    hashes.extend(attachments.iter().map(|a| &a.blob_hash))
                }
                _ => {}
            }
        }
        if let Some(draft) = &bundle.draft {
            hashes.extend(draft.attachments.iter().map(|a| &a.blob_hash));
        }
        for hash in hashes {
            self.ensure_blob_local(&bundle.from_node, hash).await?;
        }
        let hint = bundle
            .target_workspace_hint
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(&bundle.session.workspace_path);
        self.check_target(&bundle.session.driver, hint, delta)?;
        let base_hint = resolve_workspace_path(hint);
        let prefix = if bundle.scratch { "scratch" } else { "mig" };
        let subdir = format!("{prefix}_{sid}_g{generation}_{}", ulid::Ulid::new());
        let mat = self
            .materialize_incoming_delta(delta, &subdir, Some(&base_hint))
            .await?;
        if mat.mode == "delta_bundle" || !mat.path.is_dir() {
            bail!("missing matching base commit; sync the destination repository and retry");
        }
        let resolved_ws = mat.path;
        let resolved_ws_str = resolved_ws.display().to_string();

        // Attempt Tier-1 native state teleport (fetch blob over `/wisp/blob/1` & remap paths)
        let mut imported_native_id: Option<String> = None;
        let mut tier1_note: Option<String> = None;
        if let Some(ref ns) = bundle.native_state {
            if let Some(driver) = self.drivers.get(&ns.driver) {
                match self
                    .read_blob_bytes(&ns.blob_hash, Some(&ns.source_node))
                    .await
                {
                    Ok(bytes) => {
                        match driver
                            .import_native_state(&bytes, Path::new(&ns.old_workspace), &resolved_ws)
                            .await
                        {
                            Ok(new_native_id) => {
                                info!(
                                    session_id = %bundle.session.session_id,
                                    driver = %ns.driver,
                                    native_id = %new_native_id,
                                    "Tier-1 native state teleported over Iroh"
                                );
                                tier1_note = Some(format!(
                                    "Tier-1 native state teleported ({} · blake3:{} · native session restored).",
                                    ns.driver,
                                    &ns.blob_hash[..ns.blob_hash.len().min(12)]
                                ));
                                imported_native_id = Some(new_native_id);
                            }
                            Err(err) => {
                                warn!(
                                    ?err,
                                    "Tier-1 import failed; using Tier-2 checkpoint fallback"
                                );
                                tier1_note = Some(format!(
                                    "Tier-1 import fell back to Tier-2 checkpoint ({err})."
                                ));
                            }
                        }
                    }
                    Err(err) => {
                        warn!(
                            ?err,
                            "fetching Tier-1 native state blob failed; using Tier-2 fallback"
                        );
                    }
                }
            }
        }

        let (ack, summary, emitted) = self.store.import_migrated_session(
            &bundle,
            &self.node_id,
            &self.node_name,
            &resolved_ws_str,
            imported_native_id.as_deref(),
            tier1_note.as_deref(),
        )?;
        if !bundle.scratch {
            let base = if delta.kind == "git_delta" {
                base_hint.display().to_string()
            } else {
                bundle.session.workspace_path.clone()
            };
            if let Err(err) =
                self.remember_checkout(&summary.thread_id, &resolved_ws_str, &base, true)
            {
                warn!(?err, "could not save transferred checkout name");
            }
            if let Some(key) = &bundle.source_key {
                if delta.kind == "git_delta" {
                    self.remember_destination(key, &base);
                }
            }
        }
        let _ = self.store.upsert_directory_summary(&summary);
        for ev in emitted {
            let msg = WsServerMessage::Event { event: ev };
            let _ = self.bus.send(msg.clone());
            let _ = self.local_origin_bus.send(msg);
        }
        let sum_msg = WsServerMessage::SessionUpdated {
            work_changed: false,
            session: summary.clone(),
        };
        let _ = self.bus.send(sum_msg.clone());
        let _ = self.local_origin_bus.send(sum_msg);

        let sup_drain = Arc::clone(self);
        let sid = summary.session_id.clone();
        tokio::spawn(async move {
            let _ = sup_drain.drain_inbox(&sid).await;
        });

        Ok(ack)
    }
}
