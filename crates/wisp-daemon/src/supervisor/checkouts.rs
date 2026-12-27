//! Explicit, host-owned workspace references and user-defined collections.
//! Pre-existing sessions remain the source of truth for their working directories.
use super::*;
use std::collections::BTreeMap;
use wisp_proto::work::{Checkout, Projects, WorktreeBase};

type Links = BTreeMap<String, Checkout>;
const LINKS: &str = "checkout_links";
const PROJECTS: &str = "project_catalog";

pub(super) fn launch_path() -> Option<String> {
    // Starting in a checkout is a useful default. Never turn HOME or an
    // arbitrary daemon working directory into an agent's implicit work area.
    let cwd = std::env::current_dir().ok()?;
    cwd.ancestors()
        .find(|p| p.join(".git").exists())
        .map(|p| p.display().to_string())
}

pub(super) fn browse(path: Option<String>, hidden: bool) -> Result<Value> {
    let input = path
        .filter(|p| !p.trim().is_empty())
        .unwrap_or_else(|| "~".to_owned());
    let dir = resolve_workspace_path(&input)
        .canonicalize()
        .with_context(|| format!("Folder unavailable: {input}"))?;
    let mut folders = Vec::new();
    let mut truncated = false;
    for entry in std::fs::read_dir(&dir)
        .context("Unable to read this folder")?
        .flatten()
    {
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if name == ".git"
            || (!hidden && name.starts_with('.'))
            || !entry.file_type().is_ok_and(|t| t.is_dir())
        {
            continue;
        }
        if folders.len() == 2000 {
            truncated = true;
            break;
        }
        folders.push(name);
    }
    folders.sort_by_cached_key(|s| s.to_lowercase());
    let git = dir.join(".git").exists();
    let branch = git
        .then(|| {
            std::process::Command::new("git")
                .arg("-C")
                .arg(&dir)
                .args(["rev-parse", "--abbrev-ref", "HEAD"])
                .output()
                .ok()
                .filter(|out| out.status.success())
                .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_owned())
        })
        .flatten();
    let mut bases = Vec::new();
    if branch.is_some()
        && let Ok(out) = std::process::Command::new("git")
            .arg("-C")
            .arg(&dir)
            .args([
                "for-each-ref",
                "--count=300",
                "--sort=-committerdate",
                "--format=%(refname)%09%(objectname)",
                "refs/heads",
                "refs/remotes",
            ])
            .output()
        && out.status.success()
    {
        for line in out.stdout.split(|&c| c == b'\n') {
            if let Ok(line) = std::str::from_utf8(line)
                && let Some((reference, revision)) = line.split_once('\t')
                && reference.len() <= 1024
                && !reference.ends_with("/HEAD")
            {
                bases.push(WorktreeBase {
                    reference: reference.into(),
                    revision: revision.into(),
                });
            }
        }
    }
    Ok(
        json!({"path":dir,"parent":dir.parent(),"folders":folders,"truncated":truncated,
        "git":git,"branch":branch,"bases":bases,"launch_path":launch_path()}),
    )
}

impl Supervisor {
    pub(super) fn projects(&self) -> Result<Projects> {
        Ok(self.store.work_value(PROJECTS)?.unwrap_or_default())
    }

    pub(super) fn save_projects(&self, mut projects: Projects) -> Result<Value> {
        if serde_json::to_vec(&projects)?.len() > 128 * 1024 || projects.items.len() > 500 {
            bail!("Project list is too large");
        }
        let mut names = HashSet::new();
        let mut ids = HashSet::new();
        for p in &mut projects.items {
            p.name = p.name.trim().to_owned();
            if p.name.is_empty()
                || p.name.len() > 200
                || p.name.contains(['\n', '\r'])
                || !names.insert(p.name.to_lowercase())
            {
                bail!("Choose a unique project name up to 200 bytes");
            }
            if !is_safe_id(&p.id) || !ids.insert(p.id.clone()) {
                bail!("Invalid or duplicate project ID");
            }
        }
        let saved = self.store.edit_work(PROJECTS, |prev: &mut Projects| {
            if projects.revision != prev.revision {
                bail!("Projects changed on another device. Reload before saving.");
            }
            projects.revision += 1;
            *prev = projects;
            Ok(())
        })?;
        Ok(json!(saved))
    }

    pub(super) fn is_scratch(&self, path: &str) -> bool {
        let scratch = self.data_dir.join("scratch");
        Path::new(path).starts_with(scratch.canonicalize().unwrap_or(scratch))
    }

    fn link(&self, thread: &str, path: &str, source: &str, isolated: bool) -> Checkout {
        let input = format!("{}\0{thread}\0{path}", self.node_id);
        Checkout {
            id: format!("ws_{}", blake3::hash(input.as_bytes()).to_hex()),
            thread_id: thread.into(),
            path: path.into(),
            source: source.into(),
            isolated,
            detached: false,
            received_patch: None,
        }
    }

    pub(super) fn checkouts(&self, sessions: &[SessionSummary]) -> Result<Links> {
        let mut links: Links = self.store.work_value(LINKS)?.unwrap_or_default();
        for s in sessions {
            if self.is_scratch(&s.workspace_path) {
                continue;
            }
            let link = self.link(&s.thread_id, &s.workspace_path, &s.workspace_path, false);
            links.entry(link.id.clone()).or_insert(link);
        }
        Ok(links)
    }

    pub(super) fn checkout(&self, id: &str) -> Result<Checkout> {
        let link = self
            .checkouts(&self.list_local_sessions()?)?
            .remove(id)
            .filter(|link| !link.detached)
            .context("Workspace is no longer attached")?;
        let dir = Path::new(&link.path);
        if !dir.is_dir() || dir.canonicalize()? != dir {
            bail!("Workspace location changed. Reattach the folder first.");
        }
        Ok(link)
    }

    pub(super) fn remember_checkout(
        &self,
        thread: &str,
        path: &str,
        source: &str,
        isolated: bool,
    ) -> Result<Checkout> {
        self.save_link(self.link(thread, path, source, isolated))
    }

    pub(super) fn remember_patch(
        &self,
        thread: &str,
        path: &str,
        revision: &str,
    ) -> Result<Checkout> {
        let mut link = self.link(thread, path, path, true);
        link.received_patch = Some(revision.to_owned());
        self.save_link(link)
    }

    fn save_link(&self, link: Checkout) -> Result<Checkout> {
        let links = self.store.edit_work(LINKS, |links: &mut Links| {
            let entry = links.entry(link.id.clone()).or_insert_with(|| link.clone());
            entry.detached = false;
            if links.len() > 4096 {
                bail!("Workspace limit reached on this machine");
            }
            Ok(())
        })?;
        Ok(links[&link.id].clone())
    }

    pub(super) async fn attach_checkout(
        &self,
        thread: String,
        path: String,
        isolated: bool,
        branch: Option<String>,
        start: Option<WorktreeBase>,
    ) -> Result<Value> {
        if !isolated && start.is_some() {
            bail!("A starting branch requires an isolated worktree.");
        }
        if !is_safe_id(&thread) || path.trim().is_empty() {
            bail!("Select a task and folder first");
        }
        let data_dir = self.data_dir.clone();
        let (dir, source) = tokio::task::spawn_blocking(move || -> Result<_> {
            let base = resolve_workspace_path(&path)
                .canonicalize()
                .with_context(|| format!("Choose an existing folder on this machine: {path}"))?;
            if !base.is_dir() {
                bail!("Select a directory");
            }
            let dir = if isolated {
                let tag = format!("wt_{}", ulid::Ulid::new().to_string().to_lowercase());
                create_session_worktree_from(
                    &base,
                    &data_dir,
                    &tag,
                    branch.as_deref(),
                    start.as_ref(),
                )?
                .canonicalize()?
            } else {
                base.clone()
            };
            Ok((dir.display().to_string(), base.display().to_string()))
        })
        .await??;
        Ok(json!(
            self.remember_checkout(&thread, &dir, &source, isolated)?
        ))
    }

    pub(super) fn detach_checkout(&self, id: &str) -> Result<Value> {
        let sessions = self.list_local_sessions()?;
        let links = self.agent_workspaces(&sessions)?;
        if let Some(s) = sessions.iter().find(|s| {
            links
                .get(&s.session_id)
                .is_some_and(|grant| grant.checkout_ids.iter().any(|v| v == id))
        }) {
            bail!(
                "Remove this folder from {}’s additional workspaces before detaching it.",
                s.title
            );
        }
        let mut item = self
            .checkouts(&sessions)?
            .remove(id)
            .context("Workspace is no longer on this host")?;
        // Never delete a worktree or change the directory of a live process.
        item.detached = true;
        self.store.edit_work(LINKS, |links: &mut Links| {
            links.insert(id.to_owned(), item);
            Ok(())
        })?;
        Ok(json!({"detached":id}))
    }
}

/// Additional folders belong to a single generation of one local agent.
/// Neither a project assignment nor returning from another host grants access.
#[derive(Clone, Default, serde::Serialize, serde::Deserialize)]
pub(super) struct WorkspaceGrant {
    pub(super) revision: u64,
    pub(super) checkout_ids: Vec<String>,
}

fn grant_key(s: &SessionSummary) -> String {
    format!("agent-workspaces:{}:{}", s.session_id, s.generation)
}

impl Supervisor {
    pub(super) fn workspace_grant(&self, s: &SessionSummary) -> Result<WorkspaceGrant> {
        if !matches!(s.driver.as_str(), "claude" | "codex") {
            return Ok(WorkspaceGrant::default());
        }
        Ok(self.store.work_value(&grant_key(s))?.unwrap_or_default())
    }

    pub(super) fn agent_workspaces(
        &self,
        sessions: &[SessionSummary],
    ) -> Result<HashMap<String, WorkspaceGrant>> {
        let mut grants = HashMap::new();
        for s in sessions {
            let grant = self.workspace_grant(s)?;
            if grant.revision > 0 {
                grants.insert(s.session_id.clone(), grant);
            }
        }
        Ok(grants)
    }

    fn verify_additional(&self, s: &SessionSummary, ids: &[String]) -> Result<Vec<PathBuf>> {
        let mut paths = Vec::new();
        for id in ids {
            let ws = self.checkout(id)?;
            if ws.thread_id != s.thread_id
                || s.workspace_path == ws.path
                || paths.contains(&PathBuf::from(&ws.path))
            {
                bail!("Choose a different attached checkout in this task on the same host.");
            }
            paths.push(PathBuf::from(ws.path));
        }
        Ok(paths)
    }

    pub(super) fn additional_paths(&self, s: &SessionSummary) -> Result<Vec<PathBuf>> {
        let grant = self.workspace_grant(s)?;
        self.verify_additional(s, &grant.checkout_ids)
    }

    pub(super) async fn set_agent_workspaces(
        self: &Arc<Self>,
        id: &str,
        generation: u64,
        expected: u64,
        checkout_ids: Vec<String>,
        share_writes: bool,
    ) -> Result<Value> {
        let lock = self.session_wake_lock(id).await;
        let _guard = lock.lock().await;
        let s = self.local_work_session(id)?;
        if s.generation != generation {
            bail!("The session moved. Refresh before editing its folders.");
        }
        if s.pending_approvals > 0
            || matches!(
                s.state,
                SessionState::Running | SessionState::WaitingApproval
            )
            || self.has_queued_prompts(id)?
        {
            bail!("Finish the current turn, decisions and queue before changing agent workspaces.");
        }
        if !matches!(s.driver.as_str(), "codex" | "claude") {
            bail!("This driver supports one folder. Add a linked agent instead.");
        }
        if checkout_ids.len() > 16 {
            bail!("Choose up to 16 additional folders.");
        }
        if !checkout_ids.is_empty() && !share_writes {
            bail!("Confirm access to the selected folders, including any shared writes.");
        }
        // Revocation remains available. A later re-grant must stay within
        // the pinned recipe, including when the agent is idle between checks.
        if let Some(run) = self.execution(id)?
            && checkout_ids
                .iter()
                .any(|id| !run.agent_folders().contains(id))
        {
            bail!(
                "Choose only the agent folders approved for this environment. Start a new conversation to change the environment."
            );
        }
        let links = self.session_wake_lock("workspace-links").await;
        let _links = links.lock().await;
        self.verify_additional(&s, &checkout_ids)?;
        let grant=self.store.edit_work(&grant_key(&s),|current:&mut WorkspaceGrant|{
            if current.revision!=expected {
                bail!("Agent workspaces changed on another device. Reopen and check the selection.");
            }
            current.revision+=1;
            current.checkout_ids=checkout_ids;
            Ok(())
        })?;
        // Startup arguments can only change between processes. The agent's
        // next turn resumes its transcript in the same task, with fresh paths.
        if let Some(handle) = self.actors.write().await.remove(id) {
            let _ = handle.shutdown().await;
        }
        self.cleanup_mcp_session(id).await;
        if s.state == SessionState::Idle {
            let (event, sum) = self.store.set_state(
                id,
                SessionState::Cold,
                Some("agent_workspaces_updated".into()),
            )?;
            self.emit_local(event, sum);
        }
        self.invalidate_work(id);
        Ok(json!(grant))
    }
}
