use super::*;
use serde::{Deserialize, Serialize};
use wisp_proto::work::{GitChange, GitOp};
use wisp_workspace::changes;

#[derive(Default, Serialize, Deserialize)]
struct Delivery {
    outcomes: Vec<Value>,
    pulls: Vec<Value>,
}

impl Supervisor {
    pub(super) fn ci_issues(&self, id: &str, issues: &mut Vec<Value>) -> Result<()> {
        let Some(delivery) = self
            .store
            .work_value::<Delivery>(&format!("delivery:{id}"))?
        else {
            return Ok(());
        };
        for pr in delivery.pulls {
            if pr["state"] != "OPEN" {
                continue;
            }
            let Some(failure) = pr["checks"].as_array().into_iter().flatten().find(|c| {
                matches!(
                    c["status"].as_str(),
                    Some(
                        "FAILURE"
                            | "ERROR"
                            | "TIMED_OUT"
                            | "CANCELLED"
                            | "ACTION_REQUIRED"
                            | "STARTUP_FAILURE"
                    )
                )
            }) else {
                continue;
            };
            let name = failure["name"].as_str().unwrap_or("Check");
            let number = pr["number"].as_u64().unwrap_or_default();
            issues.push(json!({
                "checkout_id":id, "id":format!("{id}:pr:{number}"), "source":"ci",
                "occurrence":blake3::hash(&serde_json::to_vec(&(&pr["head"],failure))?).to_hex().to_string(),
                "at":pr["at_ms"], "title":format!("PR #{number} · {name} failed"),
            }));
        }
        Ok(())
    }

    pub(super) async fn git(self: &Arc<Self>, id: &str, command: GitOp) -> Result<Value> {
        self.guarded_git(id, command, None).await
    }

    pub(super) fn stored_pull(&self, id: &str, url: &str) -> Result<Value> {
        self.store
            .work_value::<Delivery>(&format!("delivery:{id}"))?
            .unwrap_or_default()
            .pulls
            .into_iter()
            .find(|pr| pr["url"] == url)
            .context("Could not confirm the linked pull request.")
    }

    pub(super) async fn guarded_git(
        self: &Arc<Self>,
        id: &str,
        command: GitOp,
        run: Option<super::environments::Execution>,
    ) -> Result<Value> {
        let checkout = self.checkout(id)?;
        let key = format!("delivery:{id}");
        let path = PathBuf::from(checkout.path);
        match command {
            GitOp::Outcome { request_id } => {
                let delivery = self.store.work_value::<Delivery>(&key)?.unwrap_or_default();
                Ok(delivery
                    .outcomes
                    .into_iter()
                    .find(|o| o["id"] == request_id)
                    .unwrap_or_else(|| json!({"status":"unknown"})))
            }
            GitOp::Summary { scope, base } => {
                let suggestions = super::checks::suggestions(&path);
                let mut summary=tokio::task::spawn_blocking(move || ->Result<Value>{
                    if !changes::is_root(&path) {
                        return Ok(json!({"is_git":false,"files":[],"warning":"Attach a repository root for Git actions."}));
                    }
                    Ok(json!(changes::inspect(&path,scope,base.as_deref())?))
                }).await??;
                if summary["is_git"] != false {
                    summary["is_git"] = json!(true);
                }
                let delivery = self.store.work_value::<Delivery>(&key)?.unwrap_or_default();
                summary["validation"] = self.check_summary(id).await?;
                summary["suggestions"] = json!(suggestions);
                summary["pulls"] = json!(delivery.pulls);
                summary["recent"] = json!(delivery.outcomes.iter().take(12).collect::<Vec<_>>());
                Ok(summary)
            }
            GitOp::Patch {
                scope,
                base,
                path: file,
                version,
                offset,
            } => {
                tokio::task::spawn_blocking(move || {
                    changes::patch(&path, scope, base.as_deref(), &file, &version, offset)
                })
                .await?
            }
            GitOp::Outgoing {
                remote,
                base,
                stamp,
            } => {
                tokio::task::spawn_blocking(move || {
                    changes::outgoing(&path, &remote, base.as_deref(), &stamp)
                })
                .await?
            }
            GitOp::Apply {
                request_id,
                stamp,
                change,
            } => {
                if !is_safe_id(&request_id)
                    || (run.is_none() && request_id.starts_with("publication_"))
                {
                    bail!("Invalid Git action ID");
                }
                let sup = Arc::clone(self);
                // A dropped browser request must not drop the outcome write
                // or release the lock while Git is still changing the index.
                tokio::spawn(async move {
                    let lock = sup
                        .session_wake_lock(&format!("files:{}", path.display()))
                        .await;
                    let _guard = lock.lock().await;
                    sup.checkout(&checkout.id)?;
                    let op = match &change {
                        GitChange::Stage { .. } => "Stage",
                        GitChange::Unstage { .. } => "Unstage",
                        GitChange::Discard { .. } => "Discard",
                        GitChange::Resolve { .. } => "Mark resolved",
                        GitChange::Commit { merge_heads, .. } if !merge_heads.is_empty() => {
                            "Finish merge"
                        }
                        GitChange::Commit { .. } => "Commit",
                        GitChange::Push { .. } => "Push",
                        GitChange::Pull { .. } => "Pull",
                        GitChange::Branch { .. } => "Switch branch",
                        GitChange::CreatePr { .. } => "Open pull request",
                        GitChange::RefreshPr => "Refresh pull request",
                    };
                    let mut result =
                        json!({"id":request_id,"status":"running","label":op,"at_ms":now_ms()});
                    let mut fresh = false;
                    let delivery = sup.store.edit_work(&key, |d: &mut Delivery| {
                        if !d.outcomes.iter().any(|r| r["id"] == request_id) {
                            fresh = true;
                            d.outcomes.insert(0, result.clone());
                            d.outcomes.truncate(100);
                        }
                        Ok(())
                    })?;
                    if !fresh {
                        if run.is_some() {
                            bail!("Publication receipt already exists. Check the previous action before continuing.");
                        }
                        return Ok(delivery
                            .outcomes
                            .into_iter()
                            .find(|r| r["id"] == request_id)
                            .context("Missing action receipt")?);
                    }
                    if let Some(run)=run {sup.check_execution(&run)?;}
                    let actual =
                        tokio::task::spawn_blocking(move || changes::apply(&path, &stamp, change))
                            .await?;
                    let mut pull = None;
                    match actual {
                        Ok(value) => {
                            result["status"] = json!("complete");
                            result["message"] = value["message"].clone();
                            if let Some(pr) = value.get("pr") {
                                pull = Some(pr.clone());
                                result["url"] = pr["url"].clone();
                            }
                        }
                        Err(err) => {
                            result["status"] = json!("failed");
                            result["message"] = json!(format!("{err:#}"));
                        }
                    }
                    sup.store.edit_work(&key, |d: &mut Delivery| {
                        if let Some(pr) = pull {
                            d.pulls.retain(|p| p["url"] != pr["url"]);
                            d.pulls.insert(0, pr);
                            d.pulls.truncate(50);
                        }
                        if let Some(outcome) = d.outcomes.iter_mut().find(|r| r["id"] == request_id)
                        {
                            *outcome = result.clone();
                        }
                        Ok(())
                    })?;
                    Ok(result)
                })
                .await?
            }
        }
    }
}
