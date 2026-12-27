use super::work::{LiveLog, execute};
use super::*;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::process::Stdio;
use wisp_proto::work::{CheckOp, Checkout, GitScope};
use wisp_workspace::changes;

#[derive(Default, Serialize, Deserialize)]
struct History {
    items: Vec<Value>,
    commands: BTreeMap<String, String>,
    #[serde(default)]
    options: BTreeMap<String, CheckOptions>,
}

#[derive(Serialize, Deserialize)]
struct CheckOptions {
    inputs: Vec<String>,
    artifact: Option<String>,
}

pub(super) fn run_id(id: &str, request_id: &str) -> String {
    format!(
        "run_{}",
        blake3::hash(format!("{id}:{request_id}").as_bytes()).to_hex()
    )
}

fn validate_artifact(artifact: Option<String>) -> Result<Option<String>> {
    let artifact = artifact.filter(|path| !path.trim().is_empty());
    if let Some(path) = artifact.as_deref()
        && (path.len() > 4096
            || !Path::new(path)
                .components()
                .all(|p| matches!(p,std::path::Component::Normal(s) if s!=".git")))
    {
        bail!("Choose an artifact path inside the working checkout.");
    }
    Ok(artifact)
}

fn preset(name: &str, command: &str) -> Result<()> {
    if !["Test", "Build", "Lint", "Start server", "Custom"].contains(&name)
        || command.len() > 16_384
        || command.contains('\0')
    {
        bail!("Choose a check and a command of at most 16 KiB.");
    }
    Ok(())
}

pub(super) fn suggestions(root: &Path) -> BTreeMap<String, String> {
    // Only inspect filenames. No dependency scripts, hooks or package manager
    // subprocesses are executed during discovery.
    let mut values = BTreeMap::new();
    let mut add = |name: &str, command: &str| {
        values.insert(name.into(), command.into());
    };
    if root.join("Cargo.toml").is_file() {
        add("Test", "cargo test");
        add("Build", "cargo build");
        add("Lint", "cargo clippy");
        add("Start server", "cargo run");
    } else if root.join("package.json").is_file() {
        let runner = if root.join("pnpm-lock.yaml").exists() {
            "pnpm"
        } else if root.join("yarn.lock").exists() {
            "yarn"
        } else if root.join("bun.lock").exists() {
            "bun"
        } else {
            "npm"
        };
        add("Test", &format!("{runner} test"));
        add("Build", &format!("{runner} run build"));
        add("Lint", &format!("{runner} run lint"));
        add("Start server", &format!("{runner} run dev"));
    } else if root.join("go.mod").is_file() {
        add("Test", "go test ./...");
        add("Build", "go build ./...");
        add("Lint", "go vet ./...");
    } else if root.join("pyproject.toml").is_file() || root.join("requirements.txt").is_file() {
        add("Test", "python3 -m pytest");
        add("Build", "python3 -m build");
        add("Lint", "ruff check .");
    } else if root.join("Makefile").is_file() {
        add("Test", "make test");
        add("Build", "make build");
        add("Lint", "make lint");
        add("Start server", "make serve");
    }
    values
}

pub(super) fn revision(w: &Checkout) -> Value {
    let mut row = json!({"id":w.id,"path":w.path});
    match changes::inspect(Path::new(&w.path), GitScope::Working, None) {
        Ok(s) => {
            row["revision"] = json!(s.revision);
            row["head"] = json!(s.head);
            row["branch"] = json!(s.branch);
            row["warning"] = json!(s.warning);
        }
        Err(err) => row["warning"] = json!(err.to_string()),
    }
    row
}

impl Supervisor {
    /// Only return lightweight failures to the global task list. Never
    /// execute Git, fetch a PR or include command output during navigation.
    pub(super) fn check_issues(&self, id: &str, issues: &mut Vec<Value>) -> Result<()> {
        let Some(history) = self.store.work_value::<History>(&format!("checks:{id}"))? else {
            return Ok(());
        };
        let mut seen = std::collections::HashSet::new();
        for run in &history.items {
            if !run["preview"].is_null() || !run["execution"].is_null() {
                continue;
            }
            // WISP_INPUT_n is positional. An integration with two secondary
            // checkouts in a different order cannot replace this result.
            let inputs = run["inputs"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|w| w["id"].as_str())
                .collect::<Vec<_>>();
            let name = run["name"].as_str().unwrap_or("Check");
            let custom = if name == "Custom" {
                run["command"].as_str()
            } else {
                None
            };
            let integration = inputs.len() > 1;
            if !seen.insert((name, custom, inputs)) {
                continue;
            }
            let result = match run["status"].as_str() {
                Some("failed") => "failed",
                Some("timed_out") => "timed out",
                Some("interrupted") => "was interrupted",
                _ => continue,
            };
            let prefix = if integration { "Integration · " } else { "" };
            issues.push(json!({
                "checkout_id":id, "id":run["id"], "source":"command",
                "session_id":run["session_id"], "at":run["finished_at_ms"],
                "title":format!("{prefix}{name} {result}"),
            }));
        }
        Ok(())
    }

    fn check_inputs(&self, ws: &Checkout, inputs: &[String]) -> Result<Vec<Checkout>> {
        if inputs.len() > 16 {
            bail!("Choose at most 16 additional checkouts.");
        }
        let mut roots = vec![ws.clone()];
        for input in inputs {
            if roots.iter().any(|r| &r.id == input) {
                bail!("An input was selected twice.");
            }
            let other = self.checkout(input)?;
            if other.thread_id != ws.thread_id {
                bail!("All inputs must be attached to the same task and host.");
            }
            roots.push(other);
        }
        Ok(roots)
    }

    pub(super) async fn check_summary(&self, id: &str) -> Result<Value> {
        let mut history = self
            .store
            .work_value::<History>(&format!("checks:{id}"))?
            .unwrap_or_default();
        let live = self.check_logs.lock().await;
        for item in &mut history.items {
            if item["status"] == "running" {
                if let Some(log) = live.get(item["id"].as_str().unwrap_or("")) {
                    if item["name"] == "Start server" {
                        let data = log.snapshot();
                        item["ports"] = json!(super::terminals::printed_ports(
                            format!("{} {}", data["stdout"], data["stderr"]).as_bytes()
                        ));
                    }
                } else {
                    item["status"] = json!("unknown");
                }
            }
        }
        Ok(json!(history))
    }

    pub(super) async fn check(
        self: &Arc<Self>,
        actor: &str,
        id: &str,
        command: CheckOp,
    ) -> Result<Value> {
        self.configured_check(actor, id, command, None).await
    }

    pub(super) async fn configured_check(
        self: &Arc<Self>,
        actor: &str,
        id: &str,
        command: CheckOp,
        execution: Option<&super::environments::Execution>,
    ) -> Result<Value> {
        if !self.access(actor)?.commands || !self.access(actor)?.workspace {
            bail!("This machine requires both command and workspace access for checks.");
        }
        let ws = self.checkout(id)?;
        let key = format!("checks:{id}");
        let name_for_lock = format!("checks:{id}");
        let lock = self.session_wake_lock(&name_for_lock).await;
        let _guard = lock.lock().await;
        match command {
            CheckOp::Log { ref run_id } | CheckOp::Stop { ref run_id } => {
                if !is_safe_id(run_id) {
                    bail!("Invalid command ID.");
                }
                let history = self.store.work_value::<History>(&key)?.unwrap_or_default();
                let record = history
                    .items
                    .iter()
                    .find(|item| item["id"] == *run_id)
                    .context("Check not found in this checkout")?;
                if matches!(command, CheckOp::Stop { .. }) {
                    let mut runs = self.runs.lock().await;
                    let (_, cancel) = runs.get_mut(run_id).context("Command already finished.")?;
                    if let Some(tx) = cancel.take() {
                        let _ = tx.send(());
                    }
                    return Ok(json!({"stopping":run_id}));
                }
                if let Some(output) = self
                    .store
                    .work_value::<Value>(&format!("check-log:{id}:{run_id}"))?
                {
                    return Ok(json!({"run":record,"output":output}));
                }
                let logs = self.check_logs.lock().await;
                let live = logs
                    .get(run_id)
                    .context("Outcome unknown. Check the host before running this again.")?;
                Ok(json!({"run":record,"output":live.snapshot()}))
            }
            CheckOp::Save {
                name,
                command,
                inputs,
                artifact,
            } => {
                preset(&name, &command)?;
                if !command.trim().is_empty() {
                    self.check_inputs(&ws, &inputs)?;
                }
                let artifact = validate_artifact(artifact)?;
                let history = self.store.edit_work(&key, |h: &mut History| {
                    if command.trim().is_empty() {
                        h.commands.remove(&name);
                        h.options.remove(&name);
                    } else {
                        h.options
                            .insert(name.clone(), CheckOptions { inputs, artifact });
                        h.commands.insert(name, command);
                    }
                    Ok(())
                })?;
                Ok(json!(history.commands))
            }
            start @ (CheckOp::Start { .. } | CheckOp::Preview { .. }) => {
                let (request_id, name, mut command, inputs, expected, artifact, preview) =
                    match start {
                        CheckOp::Start {
                            request_id,
                            name,
                            command,
                            inputs,
                            expected_revisions,
                            artifact,
                        } => {
                            preset(&name, &command)?;
                            (
                                request_id,
                                name,
                                command,
                                inputs,
                                expected_revisions,
                                artifact,
                                None,
                            )
                        }
                        CheckOp::Preview {
                            request_id,
                            port,
                            desktop,
                        } => {
                            if !self.access(actor)?.tunnel {
                                bail!("Port access is disabled on this machine.");
                            }
                            (
                                request_id,
                                "Preview".into(),
                                String::new(),
                                Vec::new(),
                                Vec::new(),
                                None,
                                Some((port, desktop)),
                            )
                        }
                        _ => unreachable!(),
                    };
                if !is_safe_id(&request_id)
                    || (execution.is_none() && request_id.starts_with("flow_"))
                    || (preview.is_none() && command.trim().is_empty())
                    || inputs.len() > 16
                {
                    bail!("Enter a command and choose at most 16 related checkouts.");
                }
                let artifact = validate_artifact(artifact)?;
                let run_id = run_id(id, &request_id);
                let history = self.store.work_value::<History>(&key)?.unwrap_or_default();
                if let Some(existing) = history.items.into_iter().find(|r| r["id"] == run_id) {
                    if execution.is_some() {
                        bail!(
                            "This environment step already has a receipt. Inspect it before continuing."
                        );
                    }
                    return Ok(existing);
                }
                let roots = self.check_inputs(&ws, &inputs)?;
                let copy = roots.clone();
                let stamps = tokio::task::spawn_blocking(move || {
                    copy.iter().map(revision).collect::<Vec<_>>()
                })
                .await?;
                if !expected.is_empty()
                    && (expected.len() != stamps.len()
                        || stamps.iter().zip(&expected).any(|(input, expected)| {
                            expected.is_empty()
                                || input["revision"].as_str() != Some(expected.as_str())
                        }))
                {
                    bail!(
                        "An input changed since review. Inspect the new revisions before running this check."
                    );
                }
                let session = self.list_local_sessions()?.into_iter().find(|s| {
                    execution.is_none_or(|r| r.session == s.session_id)
                        && s.thread_id == ws.thread_id
                        && s.workspace_path == ws.path
                        && !matches!(s.state, SessionState::Moved | SessionState::Migrating)
                });
                let session_lock = self
                    .session_wake_lock(session.as_ref().map_or(id, |s| &s.session_id))
                    .await;
                let _session_guard = session_lock.lock().await;
                let sid = session.map(|s| s.session_id);
                if let Some(sid) = &sid {
                    self.local_work_session(sid)?;
                }
                for root in &roots {
                    self.checkout(&root.id)?;
                }
                let mut private = false;
                if let Some(run) = execution {
                    if sid.as_deref() != Some(&run.session)
                        || actor != run.actor
                        || run.checkouts.first().map(String::as_str) != Some(id)
                        || !self.execution(&run.session)?.is_some_and(|r| {
                            r.revision == run.revision && r.environment == run.environment
                        })
                        || !self.access(actor)?.commands
                        || !self.access(actor)?.workspace
                    {
                        bail!("Environment or command access changed.");
                    }
                    self.check_execution(run)?;
                    private = !run.environment.secrets.is_empty();
                    if private && !self.access(actor)?.manage {
                        bail!("Secret access revoked.");
                    }
                }
                let snapshot = if let Some((port, desktop)) = preview {
                    Some(super::preview::Snapshot::new(port, desktop).await?)
                } else {
                    None
                };
                let mut cmd = if let Some(image) = &snapshot {
                    command = image.description();
                    image.command()
                } else {
                    let mut cmd = tokio::process::Command::new("/bin/sh");
                    cmd.args(["-c", &command]).current_dir(&ws.path);
                    if let Some(run) = execution {
                        cmd.envs(&run.environment.variables);
                        for (name, secret) in &run.environment.secrets {
                            cmd.env(
                                name,
                                super::environments::read_secret(&self.data_dir, secret)?,
                            );
                        }
                    }
                    cmd
                };
                cmd.stdin(Stdio::null())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped())
                    .kill_on_drop(true);
                #[cfg(unix)]
                cmd.process_group(0);
                for (index, input) in roots.iter().enumerate() {
                    cmd.env(format!("WISP_INPUT_{}", index + 1), &input.path);
                }
                let timeout = if preview.is_some() {
                    Some(30)
                } else if name == "Start server" {
                    None
                } else {
                    Some(300)
                };
                let mut runs = self.runs.lock().await;
                if runs.len() >= 8 {
                    bail!("This machine is already running eight commands.");
                }
                let record = json!({"id":run_id,"request_id":request_id,"name":name,"command":command,"inputs":stamps,
                    "execution":execution.map(|r|&r.session),"private_output":private,
                    "preview":preview.map(|(port,desktop)|json!({"port":port,"desktop":desktop})),
                    "artifact_path":artifact,"status":"running","started_at_ms":now_ms(),"actor":actor,
                    "node":self.node_id,"host":self.node_name,"checkout_id":ws.id,"session_id":sid});
                self.store.edit_work(&key, |h: &mut History| {
                    h.items.insert(0, record.clone());
                    // Running work cannot fall out of history.
                    if h.items.len() > 100
                        && let Some(i) = h.items.iter().rposition(|v| v["status"] != "running")
                    {
                        h.items.remove(i);
                    }
                    Ok(())
                })?;
                let log = LiveLog::default();
                self.check_logs
                    .lock()
                    .await
                    .insert(run_id.clone(), log.clone());
                let (tx, rx) = tokio::sync::oneshot::channel();
                runs.insert(
                    run_id.clone(),
                    (sid.clone().unwrap_or_else(|| ws.id.clone()), Some(tx)),
                );
                drop(runs);
                if let Some(sid) = &sid
                    && let Ok((ev, sum)) = self.store.append_event(
                        sid,
                        EventKind::ToolCallStarted {
                            call_id: run_id.clone(),
                            name: "Wisp command".into(),
                            input: json!({"command":command,"actor":actor,"inputs":stamps}),
                            parent_call_id: None,
                            tool_kind: None,
                        },
                        None,
                    )
                {
                    self.emit_local(ev, sum);
                }
                let sup = self.clone();
                tokio::spawn(async move {
                    let mut stop = sup.subscribe_shutdown();
                    let mut output =
                        execute(&mut cmd, rx, &mut stop, (!private).then_some(log), timeout)
                            .await
                            .unwrap_or_else(|e| json!({"error":e.to_string()}));
                    if private {
                        output["stdout"] =
                            json!("[Output withheld because this command uses secret references.]");
                        output["stderr"] = json!("");
                    }
                    let mut attachment = None;
                    let mut artifact_error = None;
                    let capture = snapshot
                        .as_ref()
                        .map(|s| (s.directory(), "screenshot.png".to_owned()));
                    if let Some((path, rel)) =
                        capture.or_else(|| artifact.map(|a| (PathBuf::from(&ws.path), a)))
                    {
                        let store = sup.blobs.clone();
                        match tokio::task::spawn_blocking(move || -> Result<BlobAttachment> {
                            let file = path.join(&rel).canonicalize()?;
                            if file != path.join(rel) || !file.starts_with(&path) || !file.is_file()
                            {
                                bail!("Artifact is not a regular file inside the workspace.");
                            }
                            store.ingest_artifact(&file)
                        })
                        .await
                        {
                            Ok(Ok(file)) => attachment = Some(file),
                            Ok(Err(e)) => artifact_error = Some(e.to_string()),
                            Err(e) => artifact_error = Some(e.to_string()),
                        }
                    }
                    if let Some(snapshot) = snapshot {
                        let _ = tokio::task::spawn_blocking(move || drop(snapshot)).await;
                    }
                    let lock = sup.session_wake_lock(&key).await;
                    let _guard = lock.lock().await;
                    let status = if output["reason"] == "stopped" {
                        "stopped"
                    } else if output["reason"] == "host stopped" {
                        "interrupted"
                    } else if output["reason"] == "timed out" {
                        "timed_out"
                    } else if output["exit_code"] == 0
                        && (preview.is_none() || attachment.is_some())
                    {
                        "passed"
                    } else {
                        "failed"
                    };
                    let result = sup
                        .store
                        .edit_work(&format!("check-log:{}:{run_id}", ws.id), |v: &mut Value| {
                            *v = output.clone();
                            Ok(())
                        })
                        .and_then(|_| {
                            sup.store.edit_work(&key, |h: &mut History| {
                                let item = h
                                    .items
                                    .iter_mut()
                                    .find(|i| i["id"] == run_id)
                                    .context("Missing run")?;
                                item["status"] = json!(status);
                                item["finished_at_ms"] = json!(now_ms());
                                item["exit_code"] = output["exit_code"].clone();
                                item["artifact"] = json!(attachment);
                                item["artifact_error"] = json!(artifact_error);
                                Ok(())
                            })
                        });
                    if let Err(err) = result {
                        warn!(?err, "Could not save validation result");
                    }
                    sup.notify_result(&sup.node_id, &ws.thread_id, &run_id);
                    if let Some(sid) = &sid {
                        if let Ok((ev, sum)) = sup.store.append_event(
                            sid,
                            EventKind::ToolCallOutput {
                                call_id: run_id.clone(),
                                output,
                                is_error: status != "passed",
                                parent_call_id: None,
                            },
                            None,
                        ) {
                            sup.emit_local(ev, sum);
                        }
                        if let Some(a) = attachment
                            && let Ok((ev, sum)) = sup.store.append_event(
                                sid,
                                EventKind::ArtifactPublished {
                                    name: a.name,
                                    blob_hash: a.blob_hash,
                                    mime: a.mime,
                                    bytes: a.bytes,
                                },
                                None,
                            )
                        {
                            sup.emit_local(ev, sum);
                        }
                    }
                    sup.check_logs.lock().await.remove(&run_id);
                    sup.runs.lock().await.remove(&run_id);
                });
                Ok(record)
            }
        }
    }
}

pub(super) fn recorded_evidence(row: &Value) -> Result<wisp_proto::assignments::Evidence> {
    use wisp_proto::assignments::{CheckInput, Evidence};
    let inputs = row["inputs"]
        .as_array()
        .context("Missing check inputs")?
        .iter()
        .map(|input| {
            Ok(CheckInput {
                checkout_id: input["id"].as_str().context("Missing input ID")?.into(),
                revision: input["revision"].as_str().map(String::from),
            })
        })
        .collect::<Result<Vec<_>>>()?;
    Ok(Evidence {
        node: row["node"].as_str().context("Missing check host")?.into(),
        run_id: row["id"].as_str().context("Missing check ID")?.into(),
        session_id: row["session_id"].as_str().unwrap_or_default().into(),
        checkout_id: row["checkout_id"].as_str().map(String::from),
        exit_code: row["exit_code"].as_i64(),
        revision: inputs.first().and_then(|input| input.revision.clone()),
        inputs,
        finished_at_ms: row["finished_at_ms"].as_i64(),
    })
}

impl Supervisor {
    /// Verification is a read of host records. Recompute the revision once
    /// per distinct input. Never return shell output or trust a model's
    /// supplied status, hash or text as proof of a successful check.
    pub(super) async fn recorded_checks(
        &self,
        thread: &str,
        checkout: Option<&str>,
        run: Option<&str>,
        limit: u32,
    ) -> Result<Value> {
        let Some(id) = checkout else {
            if run.is_some() {
                bail!("Choose a checkout before looking up a run.")
            }
            let items = self
                .checkouts(&self.list_local_sessions()?)?
                .into_values()
                .filter(|ws| ws.thread_id == thread && !ws.detached)
                .map(|w| json!({"checkout_id":w.id,"path":w.path,"isolated":w.isolated}))
                .collect::<Vec<_>>();
            return Ok(json!({"node":self.node_id,"workspaces":items}));
        };
        if self.checkout(id)?.thread_id != thread {
            bail!("Choose a checkout in the same task.")
        }
        let history = self.check_summary(id).await?;
        let rows = history["items"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|r| r["preview"].is_null() && run.is_none_or(|v| r["id"] == v))
            .take(limit.clamp(1, 12) as usize)
            .map(|r| {
                Ok((
                    r["name"].clone(),
                    r["status"].clone(),
                    recorded_evidence(r)?,
                ))
            })
            .collect::<Result<Vec<_>>>()?;
        let ids = rows
            .iter()
            .flat_map(|(_, _, e)| e.inputs.iter().map(|i| &i.checkout_id))
            .collect::<HashSet<_>>();
        let workspaces = ids
            .into_iter()
            .filter_map(|id| self.checkout(id).ok().filter(|w| w.thread_id == thread))
            .collect::<Vec<_>>();
        let versions = tokio::task::spawn_blocking(move || {
            workspaces
                .iter()
                .map(|ws| (ws.id.clone(), revision(ws)))
                .collect::<HashMap<_, _>>()
        })
        .await?;
        let items = rows
            .into_iter()
            .map(|(name, status, record)| {
                let mut stale = false;
                let mut missing = record.inputs.is_empty() || status == "unknown";
                for input in &record.inputs {
                    let current = versions.get(&input.checkout_id);
                    match (
                        input.revision.as_deref(),
                        current.and_then(|v| v["revision"].as_str()),
                    ) {
                        (Some(expected), Some(actual))
                            if !expected.is_empty() && !actual.is_empty() =>
                        {
                            stale |= expected != actual;
                            missing |= current.is_some_and(|v| {
                                v["warning"].as_str().is_some_and(|w| !w.is_empty())
                            });
                        }
                        _ => missing = true,
                    }
                }
                let freshness = if status == "running" {
                    "running"
                } else if stale {
                    "stale"
                } else if missing {
                    "unverified"
                } else {
                    "current"
                };
                json!({"name":name,"status":status,"freshness":freshness,"record":record})
            })
            .collect::<Vec<_>>();
        Ok(json!({"source":"host_command","node":self.node_id,"checkout_id":id,"items":items}))
    }
}
