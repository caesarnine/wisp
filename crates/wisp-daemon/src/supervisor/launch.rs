//! Starting from a phone is one host operation. A dropped RPC does not
//! abandon a task between creating its checkout and sending its opening turn.
use super::*;
use wisp_proto::work::{Draft, DraftScope, LaunchPlan, PromptAction, Task};

impl Supervisor {
    pub(super) async fn launch(
        self: &Arc<Self>,
        actor: &str,
        id: &str,
        plan: Option<Box<LaunchPlan>>,
    ) -> Result<Value> {
        if !is_safe_id(id) {
            bail!("Invalid launch ID");
        }
        let key = format!("launch:{actor}:{id}");
        let lock = self.session_wake_lock(&key).await;
        let Some(plan) = plan else {
            let mut receipt = self
                .store
                .work_value::<Value>(&key)?
                .unwrap_or(json!({"status":"unknown"}));
            if receipt["status"] == "running"
                && let Ok(_guard) = lock.try_lock()
            {
                // The host restarted mid-launch. Expose any known session, but
                // never infer permission to send the original prompt again.
                receipt = self.store.work_value::<Value>(&key)?.unwrap_or_default();
                if receipt["status"] == "running" {
                    receipt["status"] = json!("unknown");
                }
            }
            return Ok(receipt);
        };
        let sup = self.clone();
        let actor = actor.to_owned();
        let id = id.to_owned();
        tokio::spawn(async move {
            let _guard = lock.lock().await;
            let hash = blake3::hash(&serde_json::to_vec(&plan)?)
                .to_hex()
                .to_string();
            let mut fresh = false;
            let mut receipt = sup.store.edit_work(&key, |record: &mut Value| {
                if record.is_null() {
                    *record = json!({"plan":hash,"status":"running","at_ms":now_ms()});
                    fresh = true;
                } else if record["plan"] != hash {
                    bail!("That launch ID already belongs to another request.");
                }
                Ok(())
            })?;
            if !fresh {
                return Ok(receipt);
            }
            let result = sup
                .start_agent(&key, &id, &actor, *plan, &mut receipt)
                .await;
            receipt["status"] = json!(if receipt.get("session_id").is_some() {
                "complete"
            } else {
                "failed"
            });
            if let Err(err) = result {
                receipt["message"] = json!(format!("{err:#}"));
            }
            sup.store.edit_work(&key, |value: &mut Value| {
                *value = receipt;
                Ok(())
            })
        })
        .await?
    }

    async fn start_agent(
        self: &Arc<Self>,
        key: &str,
        id: &str,
        actor: &str,
        plan: LaunchPlan,
        receipt: &mut Value,
    ) -> Result<()> {
        if !plan.allowed(&self.access(actor)?) {
            bail!("Check agent, prompt and workspace access on this machine.");
        }
        if plan.thread_id.is_some() != plan.parent_session_id.is_some()
            || plan
                .thread_id
                .iter()
                .chain(&plan.parent_session_id)
                .any(|id| !is_safe_id(id))
        {
            bail!("Select a task and its parent agent together.");
        }
        let root = plan.thread_id.is_none();
        if plan.title.trim().is_empty()
            || plan.title.len() > 1024
            || plan.project.len() > 1024
            || plan.project_id.as_ref().is_some_and(|id| !is_safe_id(id))
        {
            bail!("Choose a short title and an existing project or leave it unfiled.");
        }
        if plan.prompt.len() > 256 * 1024
            || plan.attachments.len() > 12
            || (root && plan.prompt.trim().is_empty())
        {
            bail!("Describe the task in up to 256 KiB with up to 12 attachments.");
        }
        for file in &plan.attachments {
            self.validate_attachment(file)?;
        }
        if plan.folders.len() > 17 || plan.folders.iter().any(|f| f.path.trim().is_empty()) {
            bail!("Choose up to 17 folders or start without a workspace.");
        }
        if plan.share_writes
            && (plan.folders.len() < 2 || !matches!(plan.driver.as_str(), "codex" | "claude"))
        {
            bail!("This agent needs one primary and at least one supported additional folder.");
        }
        let mut folders = plan.folders.into_iter();
        let first = folders.next();
        let workspace = WorkspaceSpec {
            path: first.as_ref().map(|f| f.path.clone()).unwrap_or_default(),
            repo_url: None,
        };
        if first.is_some() && !resolve_workspace_path(&workspace.path).is_dir() {
            bail!("This folder is unavailable. Reconnect the volume or choose another workspace.");
        }
        let row = self
            .spawn_session_with_opts_and_parent(
                Some(plan.title.clone()),
                plan.thread_id,
                plan.driver,
                plan.model,
                plan.effort,
                plan.permission_mode,
                workspace,
                None,
                SessionPolicy::default(),
                None,
                first.as_ref().is_some_and(|f| f.isolated),
                first.as_ref().and_then(|f| f.branch.clone()),
                plan.parent_session_id,
                first.and_then(|f| f.base),
            )
            .await?;
        let sid = &row.session_id;
        receipt["session_id"] = json!(sid);
        receipt["thread_id"] = json!(row.thread_id);
        self.store.edit_work(key, |record: &mut Value| {
            *record = receipt.clone();
            Ok(())
        })?;
        if root {
            let mut task = Task {
                title: plan.title,
                project_id: if plan.project.trim().is_empty() {
                    None
                } else {
                    plan.project_id
                },
                project: plan.project.trim().into(),
                objective: plan.prompt.chars().take(6500).collect(),
                revision: 1,
                anchor: sid.clone(),
                updated_at_ms: now_ms(),
                ..Task::default()
            };
            while serde_json::to_vec(&task)?.len() > 32768 {
                task.objective = task
                    .objective
                    .chars()
                    .take(task.objective.chars().count() / 2)
                    .collect();
            }
            self.store
                .edit_work(&format!("task:{}", row.thread_id), |record: &mut Task| {
                    if record.revision != 0 {
                        bail!("Task notes were edited before launch. Check the brief.")
                    };
                    *record = task;
                    Ok(())
                })?;
        }
        let send = !plan.prompt.trim().is_empty() || !plan.attachments.is_empty();
        if send {
            let draft = Draft {
                text: plan.prompt.clone(),
                attachments: plan.attachments.clone(),
                ..Default::default()
            };
            self.sync_draft(sid, DraftScope::Agent, Some(draft)).await?;
            receipt["draft_saved"] = json!(true);
        }
        let mut additional = Vec::new();
        for folder in folders {
            let link = self
                .attach_checkout(
                    row.thread_id.clone(),
                    folder.path.clone(),
                    folder.isolated,
                    folder.branch,
                    folder.base,
                )
                .await
                .with_context(|| {
                    format!(
                        "Could not attach {}. Review workspaces before sending.",
                        folder.path
                    )
                })?;
            additional.push(
                link["id"]
                    .as_str()
                    .context("Missing checkout ID")?
                    .to_owned(),
            );
        }
        if plan.share_writes {
            self.set_agent_workspaces(sid, row.generation, 0, additional, true)
                .await?;
        }
        if send {
            let queue = self
                .prompt_action(
                    actor,
                    sid,
                    PromptAction::Submit {
                        address: None,
                        id: id.to_owned(),
                        text: plan.prompt,
                        mode: PromptMode::FollowUp,
                        attachments: plan.attachments,
                        draft_version: Some(1),
                    },
                )
                .await?;
            if let Some(r) = queue["receipts"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|r| r["id"] == id)
            {
                if r["status"] != "accepted" {
                    bail!(
                        "{}",
                        r["message"]
                            .as_str()
                            .unwrap_or("Check the first prompt in the conversation.")
                    );
                }
            }
        }
        Ok(())
    }
}
