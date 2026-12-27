//! Reusable host-local launch recipes. Edits never change the inputs,
//! permissions or commands of an existing conversation.
use super::*;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use wisp_proto::environments::{Catalog, Environment, EnvironmentOp, EnvironmentRef};
use wisp_proto::work::{CheckOp, LaunchFolder, LaunchPlan};

const CATALOG: &str = "environment_catalog";

#[derive(Default, Serialize, Deserialize, Clone)]
#[serde(default)]
pub(super) struct Execution {
    pub environment: Environment,
    pub actor: String,
    pub session: String,
    pub generation: u64,
    pub checkouts: Vec<String>,
    pub state: State,
    pub reason: String,
    pub revision: u64,
    pub started_at_ms: i64,
    pub updated_at_ms: i64,
    pub setup: Vec<String>,
    pub verification: Vec<String>,
    pub attempts: u8,
    pub prompt_seq: u64,
    pub initiated_by: String,
    pub assignment: Option<String>,
    pub pending: Option<wisp_proto::assignments::Report>,
    pub summary: String,
    pub active_run: Option<String>,
    pub inputs: Vec<Value>,
    pub verified: Vec<wisp_proto::assignments::Evidence>,
    pub verified_at_ms: Option<i64>,
    pub review_actor: Option<String>,
    pub branch: Option<String>,
    pub initial_head: Option<String>,
    pub publish_receipt: Option<String>,
    pub pr: Option<Value>,
    pub monitor_until_ms: i64,
}

#[derive(Default, Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum State {
    #[default]
    Preparing,
    SetupFailed,
    Ready,
    Working,
    Verifying,
    Repairing,
    Publishing,
    Monitoring,
    Review,
    NeedsInput,
    Interrupted,
    Stopped,
    Completed,
}

impl Execution {
    pub(super) fn update(&mut self, state: State, reason: impl Into<String>) {
        self.state = state;
        self.reason = reason.into();
        self.revision += 1;
        self.updated_at_ms = now_ms();
    }
    pub(super) fn busy(&self) -> bool {
        matches!(
            self.state,
            State::Preparing | State::Verifying | State::Repairing | State::Publishing
        )
    }
    /// Extra checkouts can be used by checks without being writable by the
    /// agent. The operator explicitly grants the additional paths at launch.
    pub(super) fn agent_folders(&self) -> &[String] {
        if self.environment.share_writes {
            self.checkouts.get(1..).unwrap_or_default()
        } else {
            &[]
        }
    }

    pub(super) fn public(&self) -> Value {
        json!({"id":self.session,"environment":self.environment.reference(),"name":self.environment.name,
            "state":self.state,"reason":self.reason,"revision":self.revision,"generation":self.generation,
            "started_at_ms": self.started_at_ms, "updated_at_ms":self.updated_at_ms, "checkouts":self.checkouts,
            "setup":self.setup, "verification":self.verification,"attempts":self.attempts,"retries":self.environment.retries,
            "check_count":self.environment.checks.len(),"publishing":self.environment.publish,
            "share_writes":self.environment.share_writes,
            "active_run":self.active_run, "inputs":self.inputs,"verified_at_ms":self.verified_at_ms,
            "assignment":self.assignment,"review_actor":self.review_actor, "pr":self.pr,
            "archive_merged":self.environment.archive_merged,"publish_target":self.environment.publish_target,"publish_base":self.environment.publish_base})
    }
}

// Commands can consume ordinary project variables. The harness gets only
// namespaced values to keep process loading, auth, API routing and its own
// configuration under the receiving host's control.
fn valid_variable(name: &str) -> bool {
    name.len() <= 80
        && name.as_bytes().first().is_some_and(u8::is_ascii_uppercase)
        && name
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
        && !matches!(
            name,
            "PATH"
                | "HOME"
                | "USER"
                | "SHELL"
                | "ENV"
                | "BASH_ENV"
                | "IFS"
                | "CDPATH"
                | "PWD"
                | "TMPDIR"
                | "SHELLOPTS"
                | "ZDOTDIR"
                | "NODE_OPTIONS"
                | "RUBYOPT"
                | "PERL5OPT"
                | "PYTHONPATH"
                | "PYTHONHOME"
        )
        && ![
            "WISP_",
            "DYLD_",
            "LD_",
            "GIT_",
            "SSH_",
            "CODEX_",
            "ANTHROPIC_",
            "CLAUDE_",
            "OPENAI_",
            "GOOGLE_",
            "GEMINI_",
            "AGY_",
            "AWS_",
        ]
        .iter()
        .any(|p| name.starts_with(p))
}

fn validate_recipe(env: &mut Environment, creating: bool) -> Result<()> {
    env.name = env.name.trim().to_owned();
    if !is_safe_id(&env.id)
        || env.name.is_empty()
        || env.name.len() > 100
        || env.name.chars().any(char::is_control)
        || env.description.len() > 600
        || env.instructions.len() > 4096
        || env.folders.len() > 17
        || env.tools.len() > 32
        || env.variables.len() + env.secrets.len() > 48
        || env.setup.len() + env.checks.len() > 16
        || env.checks.len() > 12
        || env.retries > 3
        || serde_json::to_vec(env)?.len() > 65536
    {
        bail!("Check the environment name, folder count, commands and limits.")
    }
    let mut paths = HashSet::new();
    for folder in &mut env.folders {
        if folder.path.trim().is_empty()
            || folder.path.len() > 4096
            || !folder.path.starts_with(['/', '~'])
        {
            bail!("Choose an absolute folder on this machine.");
        }
        let dir = resolve_workspace_path(&folder.path)
            .canonicalize()
            .context("An environment folder is missing.")?;
        if !dir.is_dir() || (folder.isolated && !dir.join(".git").exists()) {
            bail!("An isolated folder must be a Git checkout root.");
        }
        if !paths.insert(dir.clone()) {
            bail!("Use each folder only once.");
        }
        let canonical = dir.to_str().context("Choose a UTF-8 folder name.")?;
        if !creating && folder.path != canonical {
            bail!("A saved folder changed location. Review the environment.");
        }
        folder.path = canonical.to_owned();
    }
    if env.share_writes
        && (env.folders.len() < 2 || !matches!(env.driver.as_str(), "claude" | "codex"))
    {
        bail!("Sharing multiple folders needs Claude Code or Codex.");
    }
    if env
        .setup
        .iter()
        .chain(&env.checks)
        .any(|c| c.trim().is_empty() || c.len() > 16384 || c.contains('\0'))
        || (env.folders.is_empty() && (!env.setup.is_empty() || !env.checks.is_empty()))
    {
        bail!("Choose a folder and non-empty commands of at most 16 KiB each.");
    }
    if env
        .variables
        .keys()
        .chain(env.secrets.keys())
        .any(|k| !valid_variable(k))
        || env
            .variables
            .values()
            .any(|v| v.len() > 2048 || v.contains('\0'))
        || env
            .secrets
            .iter()
            .any(|(key, name)| env.variables.contains_key(key) || !is_safe_id(name))
        || (!env.secrets.is_empty() && env.setup.is_empty() && env.checks.is_empty())
    {
        bail!(
            "Use distinct uppercase project variable names. Keep secret references in the commands section."
        );
    }
    if env.tools.iter().any(|s| {
        s.len() > 80
            || s.is_empty()
            || s.starts_with('-')
            || !s
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._+-".contains(&b))
    }) {
        bail!("Use executable names, without paths or arguments.");
    }
    if env.allow_agents
        && (env.folders.iter().any(|f| !f.isolated)
            || env.permission_mode.as_deref() == Some("bypass"))
    {
        bail!(
            "Agent-selected environments require isolated Git folders or scratch and cannot use full access."
        );
    }
    if (env.retries > 0 || env.publish)
        && (env.checks.is_empty() || env.folders.iter().any(|f| !f.isolated))
    {
        bail!(
            "Automatic repair or publishing requires verification commands and isolated Git folders."
        );
    }
    if env.publish {
        if env.folders.len() != 1 {
            bail!("Choose exactly one isolated repository for automatic publishing.");
        }
        let root = Path::new(&env.folders[0].path);
        let (target, tip) = wisp_workspace::changes::publication_target(root, &env.publish_base)?;
        if !creating && env.publish_target != target {
            bail!("The publishing destination changed. Review the environment.");
        }
        let snapshot =
            wisp_workspace::changes::inspect(root, wisp_proto::work::GitScope::Working, None)?;
        if snapshot.head.as_deref() != Some(&tip) {
            bail!(
                "Start from the current origin base branch to avoid publishing unrelated commits."
            );
        }
        env.publish_target = target;
    } else {
        env.publish_base.clear();
        env.publish_target.clear();
    }
    if env.archive_merged && !env.publish {
        bail!("Automatic archive requires a tracked pull request.");
    }
    Ok(())
}

impl Supervisor {
    pub(super) fn environment_catalog(&self) -> Result<Catalog> {
        Ok(self.store.work_value(CATALOG)?.unwrap_or_default())
    }

    pub(super) fn environment_summaries(&self, actor: &str, agents_only: bool) -> Result<Value> {
        let access = self.access(actor)?;
        if !access.workspace {
            return Ok(Value::Null);
        }
        let catalog = self.environment_catalog()?;
        let items:Vec<_>=catalog.items.iter()
            .filter(|e| !agents_only || e.allow_agents && access.spawn && access.prompt && (!e.requires_commands() || access.commands))
            .map(|e|json!({"id":e.id,"revision":e.revision,"name":e.name,"description":e.description,
                "driver":e.driver,"model":e.model,"effort":e.effort,"permission_mode":e.permission_mode,
                "folder_count":e.folders.len(),"isolated":e.folders.iter().all(|f|f.isolated),
                "tools":e.tools,"allow_agents":e.allow_agents,"requires_commands":e.requires_commands(),
                "setup":e.setup.len(),"checks":e.checks.len(),"retries":e.retries,"publish":e.publish,
                "credentials":e.secrets.len()})).collect();
        Ok(json!({"revision":catalog.revision,"items":items}))
    }

    pub(super) async fn environment_action(&self, actor: &str, op: EnvironmentOp) -> Result<Value> {
        if !op.allowed(&self.access(actor)?) {
            bail!("Check management, workspace and command access on this host.");
        }
        let (expected, reference, replacement) = match op {
            EnvironmentOp::List => return Ok(json!(self.environment_catalog()?)),
            EnvironmentOp::Save {
                expected,
                environment,
            } => {
                let mut e = *environment;
                let driver = self
                    .drivers
                    .get(&e.driver)
                    .context("Unknown environment provider.")?;
                let selection = self.initial_selection(
                    driver.name(),
                    e.model.take(),
                    e.effort.take(),
                    e.permission_mode.take(),
                )?;
                e.model = selection.model;
                e.effort = selection.effort;
                e.permission_mode = selection.permission;
                let e = tokio::task::spawn_blocking(move || {
                    validate_recipe(&mut e, true)?;
                    Ok::<_, anyhow::Error>(e)
                })
                .await??;
                (expected, e.reference(), Some(e))
            }
            EnvironmentOp::Remove {
                expected,
                environment,
            } => (expected, environment, None),
        };
        let catalog = self.store.edit_work(CATALOG, |catalog: &mut Catalog| {
            if catalog.revision != expected {
                bail!("Environments changed on another device. Reload before editing.");
            }
            let index = catalog.items.iter().position(|e| e.id == reference.id);
            if index.map(|i| catalog.items[i].revision).unwrap_or(0) != reference.revision {
                bail!("The selected environment revision has changed.");
            }
            catalog.revision += 1;
            if let Some(mut e) = replacement {
                if catalog
                    .items
                    .iter()
                    .any(|v| v.id != e.id && v.name.to_lowercase() == e.name.to_lowercase())
                {
                    bail!("There is already an environment with this name on this host.");
                }
                // Never reuse an old revision, even if an ID was deleted.
                e.revision = catalog.revision;
                if let Some(i) = index {
                    catalog.items[i] = e;
                } else {
                    catalog.items.push(e);
                }
            } else {
                catalog
                    .items
                    .remove(index.context("This environment no longer exists.")?);
            }
            if catalog.items.len() > 100 || serde_json::to_vec(catalog)?.len() > 512 * 1024 {
                bail!("This host's environment catalog is full.");
            }
            Ok(())
        })?;
        Ok(json!(catalog))
    }

    pub(super) async fn resolve_environment(
        &self,
        actor: &str,
        reference: &EnvironmentRef,
        agent: bool,
    ) -> Result<Environment> {
        let access = self.access(actor)?;
        let mut env = self
            .environment_catalog()?
            .items
            .into_iter()
            .find(|e| e.reference() == *reference)
            .context(
                "Environment changed or removed. Review its latest revision before starting.",
            )?;
        if !access.workspace
            || !access.prompt
            || !access.spawn
            || (env.requires_commands() && !access.commands)
            || (!agent && !access.manage)
            || (agent && !env.allow_agents)
            || ((env.share_writes || env.publish || !env.secrets.is_empty()) && !access.manage)
        {
            bail!(
                "The requester cannot use this environment. Check workspace, command and agent access."
            );
        }
        if !self
            .drivers
            .descriptors()
            .iter()
            .any(|d| d.name == env.driver && d.health == DriverHealth::Ready)
        {
            bail!(
                "The environment's provider is unavailable. Check setup or sign in on this machine."
            );
        }
        self.selection(
            &env.driver,
            env.model.clone(),
            env.effort.clone(),
            env.permission_mode.clone(),
            false,
        )?;
        let data = self.data_dir.clone();
        tokio::task::spawn_blocking(move || {
            validate_recipe(&mut env, false)?;
            for name in env.secrets.values() {
                read_secret(&data, name)?;
            }
            for tool in &env.tools {
                let exists = std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
                    .any(|dir| {
                        let path = dir.join(tool);
                        #[cfg(unix)]
                        {
                            use std::os::unix::fs::PermissionsExt;
                            path.metadata()
                                .is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
                        }
                        #[cfg(not(unix))]
                        path.is_file()
                    });
                if !exists {
                    bail!("The required tool {tool} is not available on this machine.");
                }
            }
            Ok(env)
        })
        .await?
    }

    pub(super) async fn apply_environment(
        &self,
        actor: &str,
        plan: &mut LaunchPlan,
    ) -> Result<Option<Environment>> {
        let Some(reference) = &plan.environment else {
            return Ok(None);
        };
        if !plan.folders.is_empty() || plan.share_writes {
            bail!("Review the saved environment folders separately from a one-off workspace.");
        }
        let env = self.resolve_environment(actor, reference, false).await?;
        if !plan.driver.is_empty() && plan.driver != env.driver {
            bail!("This environment uses a different provider.");
        }
        plan.driver = env.driver.clone();
        plan.model = env.model.clone();
        plan.effort = env.effort.clone();
        plan.permission_mode = env.permission_mode.clone();
        plan.share_writes = env.share_writes;
        plan.folders = env
            .folders
            .iter()
            .map(|f| LaunchFolder {
                path: f.path.clone(),
                isolated: f.isolated,
                branch: None,
                base: None,
            })
            .collect();
        Ok(Some(env))
    }

    pub(super) fn execution(&self, sid: &str) -> Result<Option<Execution>> {
        self.store.work_value(&format!("execution:{sid}"))
    }

    pub(super) fn edit_execution(
        &self,
        sid: &str,
        expected: u64,
        edit: impl FnOnce(&mut Execution),
    ) -> Result<Execution> {
        let updated =
            self.store
                .edit_work(&format!("execution:{sid}"), |run: &mut Execution| {
                    if run.revision != expected {
                        bail!("The execution changed. Refresh before acting.");
                    }
                    edit(run);
                    Ok(())
                })?;
        self.invalidate_work(sid);
        Ok(updated)
    }

    // Missing state is not permission to send. A process can be observed
    // between session creation and setup, including after a daemon restart.
    pub(super) fn configured_session(&self, sid: &str) -> Result<Option<Execution>> {
        let row = self
            .store
            .get_session(sid)?
            .context("Conversation unavailable.")?;
        let Some(reference) = row.policy.environment else {
            return Ok(None);
        };
        let run = self
            .execution(sid)?
            .filter(|r| r.environment.reference() == reference && r.generation == row.summary.generation)
            .context("Environment preparation was interrupted. Start a new conversation with a verified environment.")?;
        if matches!(run.state, State::Preparing | State::SetupFailed) {
            bail!("Environment setup is incomplete. Check the recorded commands before sending.");
        }
        if !run.environment.variables.is_empty() && !self.access(&run.actor)?.commands {
            bail!("Command access for the environment has been revoked.");
        }
        Ok(Some(run))
    }

    pub(super) fn execution_summaries(
        &self,
        sessions: &[SessionSummary],
    ) -> Result<BTreeMap<String, Value>> {
        let mut public = BTreeMap::new();
        for s in sessions {
            if let Some(run) = self.execution(&s.session_id)? {
                public.insert(s.session_id.clone(), run.public());
            }
        }
        Ok(public)
    }

    pub(super) async fn configure_session(
        self: &Arc<Self>,
        actor: &str,
        row: &SessionSummary,
        env: Environment,
        additional: Vec<String>,
    ) -> Result<()> {
        let mut checkouts = Vec::new();
        if !env.folders.is_empty() {
            let primary = self
                .checkouts(std::slice::from_ref(row))?
                .into_values()
                .find(|w| {
                    w.thread_id == row.thread_id && w.path == row.workspace_path && !w.detached
                })
                .context("The primary checkout was not attached.")?;
            checkouts.push(primary.id);
            checkouts.extend(additional);
        }
        let sid = &row.session_id;
        let (branch, initial_head) = if env.publish {
            let root = PathBuf::from(&row.workspace_path);
            let base = env.publish_base.clone();
            let dest = env.publish_target.clone();
            tokio::task::spawn_blocking(move || {
                let (target, tip) = wisp_workspace::changes::publication_target(&root, &base)?;
                let snapshot = wisp_workspace::changes::inspect(
                    &root,
                    wisp_proto::work::GitScope::Working,
                    None,
                )?;
                if target != dest
                    || snapshot.head.as_deref() != Some(&tip)
                    || snapshot
                        .branch
                        .as_ref()
                        .is_none_or(|s| !s.starts_with("wisp/"))
                {
                    bail!("The publishing branch or base changed. Review your workspace.");
                }
                Ok::<_, anyhow::Error>((snapshot.branch, snapshot.head))
            })
            .await??
        } else {
            (None, None)
        };
        let run = self.edit_execution(sid, 0, |r| {
            r.branch = branch;
            r.initial_head = initial_head;
            r.environment = env;
            r.actor = actor.into();
            r.initiated_by = actor.into();
            r.session = sid.clone();
            r.generation = row.generation;
            r.checkouts = checkouts;
            r.started_at_ms = now_ms();
            r.update(State::Preparing, "Preparing workspace");
        })?;
        self.run_setup(run).await
    }

    pub(super) async fn run_setup(self: &Arc<Self>, mut run: Execution) -> Result<()> {
        let sid = run.session.clone();
        for (index, command) in run.environment.setup.clone().into_iter().enumerate() {
            let result = self.execute_step(&mut run, true, index, command).await;
            let (id, success, reason) = outcome(result, "Setup");
            run = self.edit_execution(&sid, run.revision, |r| {
                r.active_run = None;
                if let Some(id) = id
                    && r.setup.last() != Some(&id)
                {
                    r.setup.push(id);
                }
                r.update(
                    if success {
                        State::Preparing
                    } else {
                        State::SetupFailed
                    },
                    &reason,
                );
            })?;
            if !success {
                bail!("{reason}");
            }
        }
        self.edit_execution(&sid, run.revision, |r| {
            r.update(State::Ready, "Workspace ready")
        })?;
        Ok(())
    }

    pub(super) async fn execute_step(
        self: &Arc<Self>,
        run: &mut Execution,
        setup: bool,
        index: usize,
        command: String,
    ) -> Result<Value> {
        self.check_execution(run)?;
        let (primary, inputs) = run
            .checkouts
            .split_first()
            .context("No checkout available for commands.")?;
        let primary = primary.clone();
        let request_id = format!(
            "flow_{}_{}_{}_{}",
            run.session,
            run.revision,
            if setup { "s" } else { "v" },
            index
        );
        let id = super::checks::run_id(&primary, &request_id);
        let expected_revisions = if setup || run.inputs.iter().any(|i| !i["revision"].is_string()) {
            vec![]
        } else {
            run.inputs
                .iter()
                .map(|i| i["revision"].as_str().unwrap_or_default().to_owned())
                .collect()
        };
        let command = CheckOp::Start {
            request_id,
            name: if setup { "Custom" } else { "Test" }.into(),
            command,
            inputs: inputs.to_vec(),
            expected_revisions,
            artifact: None,
        };
        // Reserve the exact command receipt before starting the subprocess.
        // A lost response can be inspected without re-running the command.
        *run = self.edit_execution(&run.session, run.revision, |r| {
            r.active_run = Some(id.clone());
            let (list, state, label, count) = if setup {
                (
                    &mut r.setup,
                    State::Preparing,
                    "Setting up",
                    r.environment.setup.len(),
                )
            } else {
                (
                    &mut r.verification,
                    State::Verifying,
                    "Checking",
                    r.environment.checks.len(),
                )
            };
            list.push(id.clone());
            if list.len() > 96 {
                list.remove(0);
            }
            r.update(state, format!("{label} · {} of {count}", index + 1));
        })?;
        let start = self
            .configured_check(&run.actor, &primary, command, Some(run))
            .await?;
        if start["id"] != id || start["execution"] != run.session {
            bail!("Check did not return the expected receipt.");
        }
        let mut stop = self.subscribe_shutdown();
        loop {
            let summary = self.check_summary(&primary).await?;
            let item = summary["items"]
                .as_array()
                .and_then(|rows| rows.iter().find(|r| r["id"] == id))
                .context("Recorded check is unavailable.")?;
            if item["status"] != "running" {
                return Ok(item.clone());
            }
            tokio::select! {
                _=tokio::time::sleep(Duration::from_millis(180))=>{},
                _=stop.changed()=>bail!("The host stopped during a command."),
            }
        }
    }
}

pub(super) fn outcome(result: Result<Value>, stage: &str) -> (Option<String>, bool, String) {
    match result {
        Ok(row) => (
            row["id"].as_str().map(str::to_owned),
            row["status"] == "passed" && row["exit_code"] == 0,
            format!(
                "{} {}. Review the recorded command.",
                stage,
                row["status"].as_str().unwrap_or("unconfirmed")
            ),
        ),
        Err(e) => (None, false, format!("{stage} unavailable. {e}")),
    }
}

// A reference is a single opaque basename, never an arbitrary host path.
// Only explicit setup/check subprocesses receive these values. Neither live
// logs nor event payloads may carry their output off the host.
pub(super) fn read_secret(data: &Path, name: &str) -> Result<String> {
    if !is_safe_id(name) {
        bail!("Invalid secret reference.");
    }
    let dir = data.join("secrets");
    if !dir.symlink_metadata().is_ok_and(|m| m.is_dir()) {
        bail!("The host secret directory is unavailable.");
    }
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let mut file = options
        .open(dir.join(name))
        .with_context(|| format!("Host secret {name} is unavailable."))?;
    let meta = file.metadata()?;
    if !meta.is_file() || meta.len() > 8192 {
        bail!("Invalid host secret {name}.");
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.mode() & 0o077 != 0 || meta.uid() != unsafe { libc::geteuid() } {
            bail!("Host secret {name} must be private to the daemon owner.");
        }
    }
    let mut text = String::new();
    std::io::Read::read_to_string(&mut file, &mut text).context("Host secret is not text.")?;
    let text = text.trim_end_matches(['\r', '\n']);
    if text.is_empty() || text.contains('\0') {
        bail!("Invalid host secret {name}.");
    }
    Ok(text.to_owned())
}
