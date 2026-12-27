//! Optional draft delivery for one verified, isolated repository. The Git
//! path only publishes existing commits. It never stages, commits, force
//! pushes, merges a PR, removes a branch or deletes a worktree.
use super::environments::{Execution, State};
use super::*;
use wisp_proto::assignments::Phase;
use wisp_proto::work::{Draft, GitChange, GitOp, GitScope};
use wisp_workspace::changes;

impl Supervisor {
    async fn publication_snapshot(&self, run: &Execution) -> Result<changes::Summary> {
        let s = self.check_execution(run)?;
        let input = run.inputs.first().context("Missing verification input.")?;
        if run.verified_at_ms.is_none()
            || !run.environment.publish
            || run.branch.is_none()
            || run.checkouts.len() != 1
            || !self.checkout(&run.checkouts[0])?.isolated
            || run.verified.len() != run.environment.checks.len()
            || run.verified.iter().any(|e| e.exit_code != Some(0))
        {
            bail!("Complete verification in an isolated environment first.");
        }
        let root = PathBuf::from(s.workspace_path);
        let base = run.environment.publish_base.clone();
        let initial = run
            .initial_head
            .clone()
            .context("Missing starting commit.")?;
        let (snapshot, target) = tokio::task::spawn_blocking(move || {
            let (target, _) = changes::publication_target(&root, &base)?;
            let snapshot = changes::inspect(&root, GitScope::Working, None)?;
            let head = snapshot
                .head
                .as_deref()
                .context("No committed work here.")?;
            changes::publication_commits(&root, &initial, head)?;
            Ok::<_, anyhow::Error>((snapshot, target))
        })
        .await??;
        if snapshot.branch != run.branch
            || target != run.environment.publish_target
            || snapshot.warning.is_some()
            || snapshot.operation.is_some()
            || !snapshot.files.is_empty()
            || input["head"] != json!(snapshot.head)
            || input["branch"] != json!(snapshot.branch)
            || input["revision"] != json!(snapshot.revision)
            || snapshot.revision.is_none()
        {
            bail!(
                "Delivery paused. Commit only the intended changes on the original branch, then verify again."
            );
        }
        Ok(snapshot)
    }

    async fn publication_step(
        self: &Arc<Self>,
        run: &mut Execution,
        change: GitChange,
        label: &str,
    ) -> Result<Value> {
        let snapshot = self.publication_snapshot(run).await?;
        let id = run.checkouts[0].clone();
        let sid = run.session.clone();
        let reading = matches!(change, GitChange::RefreshPr);
        let creating = matches!(change, GitChange::CreatePr { .. });
        let operation = if reading {
            "view"
        } else if creating {
            "create"
        } else {
            "push"
        };
        let request_id = format!("publication_{sid}_{}_{operation}", run.revision);
        if !reading {
            if run.publish_receipt.is_some() {
                bail!(
                    "An earlier publication is unconfirmed. Inspect the remote before continuing in Changes."
                );
            }
            *run = self.edit_execution(&sid, run.revision, |r| {
                r.publish_receipt = Some(request_id.clone());
                r.update(State::Publishing, label);
            })?;
        }
        let result = self
            .guarded_git(
                &id,
                GitOp::Apply {
                    request_id,
                    stamp: snapshot.stamp,
                    change,
                },
                Some(run.clone()),
            )
            .await?;
        if result["status"] != "complete" {
            bail!(
                "{label} could not be confirmed. Inspect Changes and the remote before continuing."
            );
        }
        if !reading {
            // Clear the reservation in the SAME write as recording the new
            // URL or head. An unknown result must remain non-replayable.
            let pull = if creating {
                Some(self.stored_pull(&id, result["url"].as_str().context("Missing PR URL.")?)?)
            } else {
                run.pr.clone().map(|mut pr| {
                    pr["head"] = run.inputs[0]["head"].clone();
                    pr["checks"] = json!([]);
                    pr["checks_complete"] = json!(false);
                    pr["review"] = Value::Null;
                    pr
                })
            };
            *run = self.edit_execution(&sid, run.revision, |r| {
                r.pr = pull;
                r.publish_receipt = None;
                r.update(State::Publishing, "Checking delivery receipt");
            })?;
        }
        Ok(result)
    }

    async fn matching_pull(self: &Arc<Self>, run: &mut Execution) -> Result<Value> {
        let previous = run.pr.clone().context("No linked pull request.")?;
        let result = self
            .publication_step(run, GitChange::RefreshPr, "Refreshing the pull request")
            .await?;
        let next = self.stored_pull(
            &run.checkouts[0],
            result["url"].as_str().context("Missing PR URL.")?,
        )?;
        for key in ["head", "url", "branch", "base", "number"] {
            if next[key].is_null() || previous[key] != next[key] {
                bail!(
                    "The remote pull request changed. Inspect the branch, base and commit in Changes."
                );
            }
        }
        Ok(next)
    }

    pub(super) async fn deliver_verified(self: &Arc<Self>, run: &mut Execution) -> Result<()> {
        let sid = run.session.clone();
        let snapshot = self.publication_snapshot(run).await?;
        let branch = snapshot
            .branch
            .as_deref()
            .context("No publishing branch.")?;
        let tracking = format!("origin/{branch}");
        if snapshot.upstream.as_ref().is_some_and(|x| x != &tracking) || snapshot.behind != 0 {
            bail!("The branch is out of sync. Review the upstream in Changes.");
        }
        if run.publish_receipt.is_some() {
            bail!("An earlier publication is unconfirmed. Inspect Changes before continuing.");
        }
        if let Some(pr) = &run.pr {
            if pr["state"] != "OPEN" || pr["branch"] != branch {
                bail!("Check the existing pull request before publishing.");
            }
            let previous = pr["head"]
                .as_str()
                .context("Missing remote commit.")?
                .to_owned();
            let head = snapshot.head.clone().context("Missing verified commit.")?;
            if head == previous {
                bail!(
                    "No new commit for this pull request. Review the previous checks before continuing."
                );
            }
            if snapshot.upstream.as_ref() != Some(&tracking) {
                bail!("The original publishing branch is no longer tracked.");
            }
            let root = PathBuf::from(self.checkout(&run.checkouts[0])?.path);
            tokio::task::spawn_blocking(move || {
                changes::publication_commits(&root, &previous, &head)
            })
            .await??;
            let current = self.matching_pull(run).await?;
            if current["state"] != "OPEN" || current["review"] == "CHANGES_REQUESTED" {
                bail!(
                    "The pull request closed or a reviewer requested changes. Review the remote before pushing."
                );
            }
        }
        self.publication_step(
            run,
            GitChange::Push {
                remote: "origin".into(),
                confirmation: None,
            },
            "Pushing verified commit",
        )
        .await?;
        if run.pr.is_none() {
            let head = run.inputs[0]["head"].as_str().context("Missing commit")?;
            let change = GitChange::CreatePr {
                title: format!("Review {branch}"),
                body: format!(
                    "Wisp ran {} configured checks on commit {head}. Review changes and CI before merging.",
                    run.verified.len()
                ),
                base: run.environment.publish_base.clone(),
                draft: true,
                confirmation: None,
            };
            self.publication_step(run, change, "Opening draft pull request")
                .await?;
        }
        let url = run
            .pr
            .as_ref()
            .and_then(|p| p["url"].as_str())
            .context("Missing PR URL.")?
            .to_owned();
        *run = self.edit_execution(&sid, run.revision, |r| {
            r.monitor_until_ms = now_ms() + 24 * 3600 * 1000;
            r.update(State::Monitoring, "Waiting for CI and review");
        })?;
        self.report_execution(
            run,
            Phase::Running,
            &format!("Configured checks passed. Monitoring the draft at {url}."),
        );
        self.schedule_pull(run.clone());
        Ok(())
    }

    pub(super) fn schedule_pull(self: &Arc<Self>, mut run: Execution) {
        let sup = self.clone();
        tokio::spawn(async move {
            let mut stop = sup.subscribe_shutdown();
            let seconds = if run
                .pr
                .as_ref()
                .is_some_and(|p| p["review"].is_null() && p["checks"] == json!([]))
            {
                45
            } else {
                180
            };
            tokio::select! {
                _=tokio::time::sleep(Duration::from_secs(seconds))=>sup.poll_pull(&mut run).await,
                _=stop.changed()=>{}
            }
        });
    }

    pub(super) async fn poll_pull(self: &Arc<Self>, run: &mut Execution) {
        if let Err(error) = self.refresh_pull(run).await {
            self.execution_problem(run, &error.to_string());
        }
    }

    async fn refresh_pull(self: &Arc<Self>, run: &mut Execution) -> Result<()> {
        if run.monitor_until_ms < now_ms() {
            bail!("Monitoring window ended. Refresh the pull request to resume.");
        }
        let next = self.matching_pull(run).await?;
        let sid = run.session.clone();
        let checks = next["checks"]
            .as_array()
            .context("No CI information was returned.")?;
        let failure = checks.iter().any(|c| {
            matches!(
                c["status"].as_str(),
                Some("FAILURE" | "ERROR" | "TIMED_OUT" | "STARTUP_FAILURE")
            )
        });
        let complete = next["checks_complete"] == true;
        let passed = complete
            && checks.iter().any(|c| c["status"] == "SUCCESS")
            && checks.iter().all(|c| {
                matches!(
                    c["status"].as_str(),
                    Some("SUCCESS" | "NEUTRAL" | "SKIPPED")
                )
            });
        let approved = complete && checks.is_empty() && next["review"] == "APPROVED";
        *run = self.edit_execution(&sid, run.revision, |r| {
            r.pr = Some(next.clone());
            r.update(
                State::Monitoring,
                if passed {
                    "CI passed · watching for review"
                } else {
                    "Watching CI and review"
                },
            );
        })?;
        match next["state"].as_str() {
            Some("MERGED") => {
                let _lock = self.session_wake_lock(&sid).await.lock_owned().await;
                let s = self.check_execution(run)?;
                self.verify_fresh(run).await?;
                self.report_execution(
                    run,
                    Phase::Completed,
                    "The verified pull request was merged.",
                );
                let draft = self
                    .store
                    .work_value::<Draft>(&format!("draft:{sid}"))?
                    .unwrap_or_default();
                let archive = run.environment.archive_merged
                    && s.pending_approvals == 0
                    && matches!(s.state, SessionState::Idle | SessionState::Cold)
                    && !self.directory()?.bindings.contains_key(&sid)
                    && !self.has_queued_prompts(&sid)?
                    && self.store.active_assignment(&sid)?.is_none()
                    && self.store.next_pending_inbox(&sid)?.is_none()
                    && draft.text.is_empty()
                    && draft.attachments.is_empty()
                    && draft.comments.is_empty()
                    && draft.address.is_none()
                    && draft.title.is_empty();
                if archive {
                    self.archive_session(&sid, true)?;
                }
                *run = self.edit_execution(&sid, run.revision, |r| {
                    r.update(
                        State::Completed,
                        if archive {
                            "Merged and archived · workspace retained"
                        } else {
                            "Pull request merged"
                        },
                    );
                })?;
                if !archive {
                    self.continue_execution_queue(&sid);
                }
            }
            Some("OPEN") => {
                if next["review"] == "CHANGES_REQUESTED" {
                    bail!("A reviewer requested changes. Read the feedback before continuing.");
                }
                if !complete
                    || checks.iter().any(|c| {
                        matches!(
                            c["status"].as_str(),
                            Some("CANCELLED" | "ACTION_REQUIRED" | "STALE" | "UNKNOWN")
                        )
                    })
                {
                    bail!("CI needs attention. Open the pull request for details.");
                }
                if failure {
                    if run.attempts >= run.environment.retries {
                        bail!("CI failed. Review the pull request and remaining work.");
                    }
                    // Do not inject provider-controlled comments or output.
                    return self.repair(run,"CI failed on the verified commit. Inspect the failing check and commit a focused fix on this branch.".into()).await;
                }
                if passed || approved {
                    let _lock = self.session_wake_lock(&sid).await.lock_owned().await;
                    self.verify_fresh(run).await?;
                    let reason = if passed {
                        "CI passed on the verified commit."
                    } else {
                        "Pull request approved without CI results."
                    };
                    self.report_execution(
                        run,
                        Phase::Completed,
                        &format!("{reason} {}", next["url"].as_str().unwrap_or_default()),
                    );
                }
                self.schedule_pull(run.clone());
            }
            _ => bail!(
                "The pull request is closed or unavailable. Check its status before continuing."
            ),
        }
        Ok(())
    }
}
