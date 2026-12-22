//! A message, patch receipt and host run are separate facts. Only the host
//! owning the materialized checkout can attest to running a command there.
use super::*;
use wisp_proto::work::GitScope;
use wisp_workspace::{changes, transfer};

impl Supervisor {
    pub(super) async fn preview_attachment(&self, sid: &str) -> Result<(WorkspaceDeltaRef, Value)> {
        let s = self.local_work_session(sid)?;
        let store = self.blobs.clone();
        let node = self.node_id.clone();
        tokio::task::spawn_blocking(move || -> Result<_> {
            let path = Path::new(&s.workspace_path);
            if path.ancestors().any(|p| p.join(".git").exists()) && !changes::is_root(path) {
                bail!(
                    "Attach the repository root before sharing changes. This agent has a subfolder."
                )
            }
            let mut view = transfer::list(path)?;
            if view["is_git"] == true && view["head"].is_null() {
                bail!("Commit a base revision before sharing a Git patch.")
            }
            if let Some(warning) = view["warning"].as_str() {
                bail!("{warning}")
            }
            let delta = pack_workspace_delta(path, &store, &node)?;
            let manifest = transfer::manifest(&store, &delta)?;
            if transfer::list(path)?["stamp"] != view["stamp"] {
                bail!("Files changed during review. Refresh before sending.")
            }
            view["path"] = json!(s.workspace_path);
            view["revision"] = json!(delta.revision);
            view["confirmation"] = json!(delta.blob_hash);
            view["bytes"] = json!(delta.bytes);
            view["has_bundle"] = json!(manifest.has_bundle);
            view["has_index"] = json!(manifest.has_index);
            Ok((delta, view))
        })
        .await?
    }

    pub(super) fn save_evidence(&self, id: &str, value: Value) -> Result<()> {
        self.store
            .edit_work(&format!("evidence:{id}"), |previous: &mut Value| {
                if previous.is_null() {
                    *previous = value;
                }
                Ok(())
            })?;
        Ok(())
    }

    pub(super) async fn record_attachment(
        &self,
        session: &SessionSummary,
        msg: &str,
        delta: &WorkspaceDeltaRef,
        mat: &MaterializedWorkspace,
    ) -> Result<()> {
        if mat.mode == "delta_bundle" {
            bail!(
                "Received a patch archive. No matching base checkout was available for verification."
            )
        }
        let path = mat.path.clone();
        let repo = delta.kind == "git_delta";
        let store = self.blobs.clone();
        let node = self.node_id.clone();
        let (revision, files) = tokio::task::spawn_blocking(move || -> Result<_> {
            let before = if repo {
                Some(changes::inspect(&path, GitScope::Working, None)?)
            } else {
                None
            };
            let check = pack_workspace_delta(&path, &store, &node)?;
            let files = if let Some(summary) = before {
                changes::inspect(&path, GitScope::Working, None)?.verify(&summary.stamp)?;
                json!({"revision":summary.revision,"head":summary.head,"branch":summary.branch,
                    "files":summary.files,"warning":summary.warning})
            } else {
                transfer::list(&path)?
            };
            Ok((check.revision, files))
        })
        .await??;
        if delta.revision.is_empty() || revision != delta.revision {
            bail!("Unable to match the received files to the sent revision.")
        }
        let path = mat.path.to_str().context("Unsupported checkout path")?;
        let checkout = self.remember_patch(&session.thread_id, path, &revision)?;
        self.save_evidence(
            msg,
            json!({"workspace":checkout,"snapshot":files,"mode":mat.mode,
            "transfer":revision,"received_at_ms":now_ms()}),
        )?;
        Ok(())
    }

    pub(super) async fn inspect_exchange(
        &self,
        actor: &str,
        sid: &str,
        msg: &str,
    ) -> Result<Value> {
        self.local_work_session(sid)?;
        if !is_safe_id(msg) {
            bail!("Invalid message identifier")
        }
        let mut result = self.store.exchange(sid, msg)?;
        let env: AgentEnvelope = serde_json::from_value(result["question"]["envelope"].clone())?;
        if result["question"]["sent"] == true && result["question"]["status"] == "failed" {
            result["error"] = json!(
                self.store
                    .work_value::<String>(&format!("outbox-error:{}", env.msg_id))?
            );
        }
        let access = self.access(actor)?;
        if !access.workspace || env.workspace_ref.is_none() {
            return Ok(result);
        }
        if result["question"]["sent"] == true {
            if let Some(before) = self
                .store
                .work_value::<Value>(&format!("shared:{}", env.msg_id))?
            {
                let root = PathBuf::from(&self.local_work_session(sid)?.workspace_path);
                let current = tokio::task::spawn_blocking(move || transfer::list(&root)).await?;
                result["source_changed"] =
                    json!(current.ok().map(|c| c["stamp"] != before["stamp"]));
                result["source"] = before;
            }
            return Ok(result);
        }
        let Some(mut delivery) = self
            .store
            .work_value::<Value>(&format!("evidence:{}", env.msg_id))?
        else {
            return Ok(result);
        };
        if let Some(id) = delivery["workspace"]["id"].as_str().map(str::to_owned) {
            match self.checkout(&id) {
                Err(err) => delivery["error"] = json!(err.to_string()),
                Ok(ws) => {
                    let mut ids = HashSet::from([id.clone()]);
                    if access.commands {
                        let history = self.check_summary(&id).await?;
                        let mut runs = vec![];
                        for run in history["items"].as_array().into_iter().flatten().take(32) {
                            if run["started_at_ms"].as_i64() < delivery["received_at_ms"].as_i64() {
                                continue;
                            }
                            let Some(inputs) = run["inputs"].as_array() else {
                                continue;
                            };
                            ids.extend(
                                inputs
                                    .iter()
                                    .filter_map(|v| v["id"].as_str().map(str::to_owned)),
                            );
                            runs.push(run);
                        }
                        delivery["runs"] = json!(runs);
                    }
                    let roots = ids
                        .into_iter()
                        .filter_map(|i| self.checkout(&i).ok())
                        .filter(|link| link.thread_id == ws.thread_id)
                        .collect::<Vec<_>>();
                    delivery["current"] = tokio::task::spawn_blocking(move || {
                        let mut stamps = json!({});
                        for link in roots {
                            if let Ok(s) =
                                changes::inspect(Path::new(&link.path), GitScope::Working, None)
                            {
                                stamps[&link.id] = json!(s.revision);
                            }
                        }
                        stamps
                    })
                    .await?;
                }
            }
        }
        result["delivery"] = delivery;
        Ok(result)
    }
}
