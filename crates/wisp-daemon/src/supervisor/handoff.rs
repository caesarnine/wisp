//! Copying selected files creates a new agent. Ownership transfers are in
//! migration.rs and deliberately have different approval and recovery rules.
use super::*;
use wisp_proto::work::{HandoffOp, HandoffPlan};
use wisp_workspace::{changes, transfer};

impl Supervisor {
    pub(super) fn source_key(&self, path: &str) -> String {
        blake3::hash(format!("{}\0{path}", self.node_id).as_bytes())
            .to_hex()
            .to_string()
    }

    pub(super) fn remember_destination(&self, key: &str, path: &str) {
        if !BlobStore::is_valid_hash(key) {
            return;
        }
        let result = self
            .store
            .edit_work("destinations", |hints: &mut HashMap<String, String>| {
                if hints.len() < 4096 || hints.contains_key(key) {
                    hints.insert(key.to_owned(), path.to_owned());
                }
                Ok(())
            });
        if let Err(error) = result {
            warn!(?error, "could not save destination suggestion");
        }
    }

    fn inspect_destination(
        &self,
        workspace: &str,
        driver: &str,
        delta: &WorkspaceDeltaRef,
    ) -> Result<Value> {
        if !matches!(delta.kind.as_str(), "git_delta" | "snapshot")
            || delta.has_bundle
            || !BlobStore::is_valid_hash(&delta.revision)
            || !BlobStore::is_valid_hash(&delta.blob_hash)
        {
            bail!("Prepare a verified selection from a Git checkout first.");
        }
        if delta.source_node != self.node_id && self.store.get_peer(&delta.source_node)?.is_none() {
            bail!("Pair the two hosts with each other so the destination can fetch the patch.");
        }
        if delta.kind == "snapshot" {
            return self.check_target(driver, workspace, delta);
        }
        let path = Path::new(workspace);
        if !path.is_absolute() || !changes::is_root(path) {
            bail!(
                "Choose the root of the matching Git checkout on {}. Clone or fetch it there first if needed.",
                self.node_name
            );
        }
        self.check_target(driver, workspace, delta)
    }

    pub(super) async fn handoff(
        self: &Arc<Self>,
        actor: &str,
        command: HandoffOp,
    ) -> Result<Value> {
        let access = self.access(actor)?;
        if !access.workspace || !access.spawn {
            bail!("Workspace and agent access are required for a handoff.");
        }
        match command {
            HandoffOp::List { checkout_id } => {
                let checkout = self.checkout(&checkout_id)?;
                tokio::task::spawn_blocking(move || transfer::list(Path::new(&checkout.path)))
                    .await?
            }
            HandoffOp::Prepare {
                checkout_id,
                stamp,
                paths,
            } => {
                let link = self.checkout(&checkout_id)?;
                let source_key = self.source_key(&link.source);
                let lock = self
                    .session_wake_lock(&format!("files:{}", link.path))
                    .await;
                let _guard = lock.lock().await;
                let store = self.blobs.clone();
                let node = self.node_id.clone();
                tokio::task::spawn_blocking(move || {
                    let delta = transfer::pack_selection(
                        Path::new(&link.path),
                        &store,
                        &node,
                        &stamp,
                        &paths,
                    )?;
                    Ok(json!({"source_key":source_key, "delta":delta}))
                })
                .await?
            }
            HandoffOp::Inspect {
                workspace,
                driver,
                delta,
            } => {
                let sup = self.clone();
                tokio::task::spawn_blocking(move || {
                    sup.inspect_destination(&workspace, &driver, &delta)
                })
                .await?
            }
            HandoffOp::Status { request_id } => {
                if !is_safe_id(&request_id) {
                    bail!("Invalid transfer ID");
                }
                let key = format!("handoff:{request_id}");
                let mut receipt = self
                    .store
                    .work_value::<Value>(&key)?
                    .unwrap_or(json!({"status":"unknown"}));
                // A daemon that exited between claim and completion must
                // never assume the operation failed and replay the request.
                if receipt["status"] == "running"
                    && self.session_wake_lock(&key).await.try_lock().is_ok()
                {
                    receipt = self.store.work_value::<Value>(&key)?.unwrap_or_default();
                    if receipt["status"] == "running" {
                        receipt["status"] = json!("unknown");
                    }
                }
                Ok(receipt)
            }
            HandoffOp::Receive { request_id, plan } => {
                if !is_safe_id(&request_id) {
                    bail!("Invalid transfer ID");
                }
                if !plan.prompt.trim().is_empty() && !access.prompt {
                    bail!("Sending instructions is disabled on this host.");
                }
                let key = format!("handoff:{request_id}");
                let sup = self.clone();
                // Finish writing the receipt even if the phone disconnects.
                tokio::spawn(async move {
                    let lock = sup.session_wake_lock(&key).await;
                    let _guard = lock.lock().await;
                    let hash = blake3::hash(&serde_json::to_vec(&plan)?).to_hex().to_string();
                    let mut claimed = false;
                    let mut receipt = sup.store.edit_work(&key, |value:&mut Value| {
                        if value.is_null() {
                            *value = json!({"id":request_id,"status":"running","plan":hash,"at_ms":now_ms()});
                            claimed = true;
                        } else if value["plan"] != hash {
                            bail!("This ID belongs to a different transfer.");
                        }
                        Ok(())
                    })?;
                    if !claimed {return Ok(receipt);}
                    match sup.receive_selection(*plan).await {
                        Ok((agent,warning)) => {
                            receipt["status"] = json!("complete");
                            receipt["session_id"] = json!(agent.session_id);
                            receipt["thread_id"] = json!(agent.thread_id);
                            receipt["path"] = json!(agent.workspace_path);
                            receipt["warning"] = json!(warning);
                        }
                        Err(error) => {
                            receipt["status"] = json!("failed");
                            receipt["message"] = json!(format!("{error:#}"));
                        }
                    }
                    sup.store.edit_work(&key, |value:&mut Value| {
                        *value=receipt;
                        Ok(())
                    })
                }).await?
            }
        }
    }

    async fn receive_selection(
        self: &Arc<Self>,
        plan: HandoffPlan,
    ) -> Result<(SessionSummary, Option<String>)> {
        if !is_safe_id(&plan.thread_id)
            || !is_safe_id(&plan.parent_session_id)
            || (plan.delta.is_some() && !BlobStore::is_valid_hash(&plan.source_key))
            || plan.title.trim().is_empty()
            || plan.title.len() > 512
            || plan.prompt.len() > 256 * 1024
        {
            bail!("Check the task, agent name and instructions before sending.");
        }
        let remember = if let Some(delta) = &plan.delta {
            self.inspect_destination(&plan.workspace, &plan.driver, delta)?;
            delta.kind == "git_delta"
        } else {
            if !plan.workspace.is_empty()
                || !self
                    .drivers
                    .descriptors()
                    .iter()
                    .any(|d| d.name == plan.driver && d.health == DriverHealth::Ready)
            {
                bail!("Choose a ready agent for a private scratch folder.");
            }
            false
        };
        let agent = self
            .spawn_session_with_opts_and_parent(
                Some(plan.title),
                Some(plan.thread_id),
                plan.driver,
                plan.model,
                plan.effort,
                plan.permission_mode,
                WorkspaceSpec {
                    path: plan.workspace.clone(),
                    repo_url: None,
                },
                None,
                SessionPolicy::default(),
                plan.delta,
                false,
                None,
                Some(plan.parent_session_id),
                None,
            )
            .await?;
        // No post-creation failure can turn this into a retryable launch.
        if remember {
            self.remember_destination(&plan.source_key, &plan.workspace);
        }
        let mut warning = None;
        if !plan.prompt.trim().is_empty() {
            if let Err(err) = self
                .send_prompt(
                    &agent.session_id,
                    plan.prompt,
                    PromptMode::FollowUp,
                    "operator".into(),
                )
                .await
            {
                warning = Some(format!(
                    "Agent created. Check its conversation before sending the instructions again. {err}"
                ));
            }
        }
        Ok((agent, warning))
    }
}
