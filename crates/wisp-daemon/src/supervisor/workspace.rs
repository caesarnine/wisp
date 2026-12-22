use super::*;

impl Supervisor {
    /// Ensure a BLAKE3 blob exists locally, fetching it over `/wisp/blob/1` from `source_node` if needed.
    pub async fn ensure_blob_local(&self, source_node: &str, hash: &str) -> Result<PathBuf> {
        if self.blobs.has(hash) {
            return self.blobs.blob_path(hash);
        }
        if source_node.is_empty() || source_node == self.node_id {
            bail!("blob '{hash}' not found in local blob store");
        }
        let net = self
            .net
            .read()
            .await
            .clone()
            .ok_or_else(|| anyhow!("iroh networking not enabled to fetch blob {hash}"))?;
        let peer = self
            .store
            .get_peer(source_node)?
            .ok_or_else(|| anyhow!("source peer '{source_node}' not paired"))?;
        net.fetch_blob(&peer.endpoint_id, peer.addr_json.as_deref(), hash, &self.blobs)
            .await?;
        self.blobs.blob_path(hash)
    }

    pub async fn read_blob_bytes(&self, hash: &str, source_node: Option<&str>) -> Result<Vec<u8>> {
        if !self.blobs.has(hash) {
            if let Some(src) = source_node {
                self.ensure_blob_local(src, hash).await?;
            }
        }
        self.blobs.read_bytes(hash)
    }

    pub(super) async fn materialize_incoming_delta(
        &self,
        delta: &WorkspaceDeltaRef,
        subdir_name: &str,
        base_repo_hint: Option<&Path>,
    ) -> Result<MaterializedWorkspace> {
        if !is_safe_id(subdir_name) {
            bail!("unsafe workspace subdir identifier: '{subdir_name}'");
        }
        self.ensure_blob_local(&delta.source_node, &delta.blob_hash)
            .await?;
        let container = if subdir_name.starts_with("scratch_") {
            "scratch"
        } else {
            "workspaces"
        };
        let dest = self.data_dir.join(container).join(subdir_name);
        let blobs = self.blobs.clone();
        let delta_clone = delta.clone();
        let hint_owned = base_repo_hint.map(PathBuf::from);
        let mut mat = tokio::task::spawn_blocking(move || {
            materialize_workspace_delta(&blobs, &delta_clone, &dest, hint_owned.as_deref())
        })
        .await??;
        if !delta.revision.is_empty() && mat.mode != "delta_bundle" {
            let received = self.pack_local_workspace(&mat.path).await;
            if !matches!(&received, Ok(actual) if actual.revision == delta.revision) {
                if mat.mode == "git_worktree" {
                    if let Some(repo) = base_repo_hint {
                        wisp_workspace::transfer::remove_incomplete(repo, &mat.path);
                    }
                }
                received?;
                bail!(
                    "The destination could not reproduce the files and staging state. No agent started."
                );
            }
        }
        if let Ok(canon) = std::fs::canonicalize(&mat.path) {
            mat.path = canon;
        }
        Ok(mat)
    }

    pub(super) async fn pack_local_workspace(&self, workspace_path: &Path) -> Result<WorkspaceDeltaRef> {
        let ws = workspace_path.to_path_buf();
        let blobs = self.blobs.clone();
        let node_id = self.node_id.clone();
        tokio::task::spawn_blocking(move || pack_workspace_delta(&ws, &blobs, &node_id)).await?
    }

    pub async fn publish_artifact(
        &self,
        session_id: &str,
        rel_or_abs_path: &str,
    ) -> Result<BlobAttachment> {
        self.publish_artifact_scoped(session_id, rel_or_abs_path, true)
            .await
    }

    pub async fn publish_artifact_scoped(
        &self,
        session_id: &str,
        rel_or_abs_path: &str,
        confine_to_workspace: bool,
    ) -> Result<BlobAttachment> {
        let lock = self.session_wake_lock(session_id).await;
        let _guard = lock.lock().await;
        let ws_root = PathBuf::from(self.local_work_session(session_id)?.workspace_path);
        let raw_path = PathBuf::from(rel_or_abs_path);
        let full_path = if raw_path.is_absolute() {
            raw_path
        } else {
            ws_root.join(raw_path)
        };
        let blobs = self.blobs.clone();
        let attachment = tokio::task::spawn_blocking(move || -> Result<BlobAttachment> {
            let resolved = std::fs::canonicalize(&full_path)
                .map_err(|e| anyhow!("artifact path '{}' not found: {e}", full_path.display()))?;
            if confine_to_workspace {
                let canon_ws = std::fs::canonicalize(&ws_root).map_err(|e| {
                    anyhow!("session workspace '{}' not found: {e}", ws_root.display())
                })?;
                if !resolved.starts_with(&canon_ws) {
                    bail!(
                        "policy forbids sharing artifact outside session workspace: {}",
                        resolved.display()
                    );
                }
            }
            blobs.ingest_artifact(&resolved)
        })
        .await??;

        let (ev, sum) = self.store.append_event(
            session_id,
            EventKind::ArtifactPublished {
                name: attachment.name.clone(),
                blob_hash: attachment.blob_hash.clone(),
                mime: attachment.mime.clone(),
                bytes: attachment.bytes,
            },
            None,
        )?;
        self.emit_local(ev, sum);
        Ok(attachment)
    }


    // ── Live Workspace Diff, Commit, Revert & Pull-Back (Pillar 1) ───────────

    pub async fn workspace_diff_routed(
        self: &Arc<Self>,
        session_id: &str,
        scope: Option<String>,
    ) -> Result<WorkspaceDiffStatus> {
        match self.route_owner(session_id)? {
            SessionOwner::Local => self.workspace_diff_local(session_id, scope).await,
            SessionOwner::Remote(peer_id) => {
                match self
                    .call_remote(
                        &peer_id,
                        RpcRequest::WorkspaceDiff {
                            session_id: session_id.to_string(),
                            scope,
                        },
                    )
                    .await?
                {
                    RpcResponse::WorkspaceDiff { status } => Ok(status),
                    other => bail!("unexpected remote WorkspaceDiff response: {other:?}"),
                }
            }
        }
    }

    pub(super) async fn workspace_diff_local(
        &self,
        session_id: &str,
        scope: Option<String>,
    ) -> Result<WorkspaceDiffStatus> {
        let row = self
            .store
            .get_session(session_id)?
            .ok_or_else(|| anyhow!("session {session_id} not found"))?;
        let ws = PathBuf::from(row.summary.workspace_path);
        let sc = scope.unwrap_or_else(|| "working".to_string());
        tokio::task::spawn_blocking(move || inspect_workspace_diff_scoped(&ws, &sc)).await?
    }

    pub async fn workspace_push_routed(
        self: &Arc<Self>,
        session_id: &str,
    ) -> Result<WorkspacePushResult> {
        match self.route_owner(session_id)? {
            SessionOwner::Local => self.workspace_push_local(session_id).await,
            SessionOwner::Remote(peer_id) => {
                match self
                    .call_remote(
                        &peer_id,
                        RpcRequest::WorkspacePush {
                            session_id: session_id.to_string(),
                        },
                    )
                    .await?
                {
                    RpcResponse::WorkspacePush { result } => Ok(result),
                    other => bail!("unexpected remote WorkspacePush response: {other:?}"),
                }
            }
        }
    }

    pub(super) async fn workspace_push_local(
        &self,
        session_id: &str,
    ) -> Result<WorkspacePushResult> {
        let lock = self.session_wake_lock(session_id).await;
        let _guard = lock.lock().await;
        let ws = PathBuf::from(self.local_work_session(session_id)?.workspace_path);
        tokio::task::spawn_blocking(move || push_workspace_branch(&ws)).await?
    }

    pub async fn workspace_pr_routed(
        self: &Arc<Self>,
        session_id: &str,
        title: String,
        body: Option<String>,
        draft: bool,
    ) -> Result<WorkspacePrResult> {
        match self.route_owner(session_id)? {
            SessionOwner::Local => self.workspace_pr_local(session_id, title, body, draft).await,
            SessionOwner::Remote(peer_id) => {
                match self
                    .call_remote(
                        &peer_id,
                        RpcRequest::WorkspacePr {
                            session_id: session_id.to_string(),
                            title,
                            body,
                            draft,
                        },
                    )
                    .await?
                {
                    RpcResponse::WorkspacePr { result } => Ok(result),
                    other => bail!("unexpected remote WorkspacePr response: {other:?}"),
                }
            }
        }
    }

    pub(super) async fn workspace_pr_local(
        &self,
        session_id: &str,
        title: String,
        body: Option<String>,
        draft: bool,
    ) -> Result<WorkspacePrResult> {
        let lock = self.session_wake_lock(session_id).await;
        let _guard = lock.lock().await;
        let ws = PathBuf::from(self.local_work_session(session_id)?.workspace_path);
        tokio::task::spawn_blocking(move || {
            create_workspace_pr(&ws, &title, body.as_deref(), draft)
        })
        .await?
    }

    pub async fn workspace_files_routed(
        self: &Arc<Self>,
        session_id: &str,
        query: Option<String>,
    ) -> Result<WorkspaceFilesResult> {
        match self.route_owner(session_id)? {
            SessionOwner::Local => self.workspace_files_local(session_id, query).await,
            SessionOwner::Remote(peer_id) => {
                match self
                    .call_remote(
                        &peer_id,
                        RpcRequest::WorkspaceFiles {
                            session_id: session_id.to_string(),
                            query,
                        },
                    )
                    .await?
                {
                    RpcResponse::WorkspaceFiles { result } => Ok(result),
                    other => bail!("unexpected remote WorkspaceFiles response: {other:?}"),
                }
            }
        }
    }

    pub(super) async fn workspace_files_local(
        &self,
        session_id: &str,
        query: Option<String>,
    ) -> Result<WorkspaceFilesResult> {
        let row = self
            .store
            .get_session(session_id)?
            .ok_or_else(|| anyhow!("session {session_id} not found"))?;
        let ws = PathBuf::from(row.summary.workspace_path);
        tokio::task::spawn_blocking(move || list_workspace_files(&ws, query.as_deref())).await?
    }

    pub async fn workspace_commit_routed(
        self: &Arc<Self>,
        session_id: &str,
        message: String,
        paths: Vec<String>,
    ) -> Result<WorkspaceCommitResult> {
        match self.route_owner(session_id)? {
            SessionOwner::Local => {
                self.workspace_commit_local(session_id, message, paths).await
            }
            SessionOwner::Remote(peer_id) => {
                match self
                    .call_remote(
                        &peer_id,
                        RpcRequest::WorkspaceCommit {
                            session_id: session_id.to_string(),
                            message,
                            paths,
                        },
                    )
                    .await?
                {
                    RpcResponse::WorkspaceCommit { result } => Ok(result),
                    other => bail!("unexpected remote WorkspaceCommit response: {other:?}"),
                }
            }
        }
    }

    pub(super) async fn workspace_commit_local(
        &self,
        session_id: &str,
        message: String,
        paths: Vec<String>,
    ) -> Result<WorkspaceCommitResult> {
        let lock = self.session_wake_lock(session_id).await;
        let _guard = lock.lock().await;
        let ws = PathBuf::from(self.local_work_session(session_id)?.workspace_path);
        tokio::task::spawn_blocking(move || commit_workspace_changes(&ws, &message, &paths)).await?
    }

    pub async fn workspace_revert_routed(
        self: &Arc<Self>,
        session_id: &str,
        path: Option<String>,
    ) -> Result<()> {
        match self.route_owner(session_id)? {
            SessionOwner::Local => self.workspace_revert_local(session_id, path).await,
            SessionOwner::Remote(peer_id) => {
                match self
                    .call_remote(
                        &peer_id,
                        RpcRequest::WorkspaceRevert {
                            session_id: session_id.to_string(),
                            path,
                        },
                    )
                    .await?
                {
                    RpcResponse::Ok => Ok(()),
                    other => bail!("unexpected remote WorkspaceRevert response: {other:?}"),
                }
            }
        }
    }

    pub(super) async fn workspace_revert_local(
        &self,
        session_id: &str,
        path: Option<String>,
    ) -> Result<()> {
        let lock = self.session_wake_lock(session_id).await;
        let _guard = lock.lock().await;
        let ws = PathBuf::from(self.local_work_session(session_id)?.workspace_path);
        tokio::task::spawn_blocking(move || revert_workspace_changes(&ws, path.as_deref())).await?
    }

    pub(super) async fn export_session_workspace_delta(&self, session_id: &str) -> Result<WorkspaceDeltaRef> {
        let row = self
            .store
            .get_session(session_id)?
            .ok_or_else(|| anyhow!("session {session_id} not found"))?;
        let ws = PathBuf::from(row.summary.workspace_path);
        self.pack_local_workspace(&ws).await
    }

    /// Pull uncommitted changes from a session (remote over Iroh `/wisp/blob/1`, or local worktree)
    /// directly onto a target local checkout on this machine.
    pub async fn pull_session_workspace_back(
        self: &Arc<Self>,
        session_id: &str,
        target_local_path: Option<String>,
    ) -> Result<WorkspacePullResult> {
        let delta = match self.route_owner(session_id)? {
            SessionOwner::Local => self.export_session_workspace_delta(session_id).await?,
            SessionOwner::Remote(peer_id) => {
                match self
                    .call_remote(
                        &peer_id,
                        RpcRequest::ExportWorkspaceDelta {
                            session_id: session_id.to_string(),
                        },
                    )
                    .await?
                {
                    RpcResponse::WorkspaceDelta { delta } => delta,
                    other => bail!("unexpected ExportWorkspaceDelta response: {other:?}"),
                }
            }
        };

        let archive_bytes = self
            .read_blob_bytes(&delta.blob_hash, Some(&delta.source_node))
            .await?;

        let target_path = match target_local_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(p) => resolve_workspace_path(p),
            None => std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")),
        };

        tokio::task::spawn_blocking(move || apply_delta_to_workspace(&target_path, &archive_bytes))
            .await?
    }

    /// Open a local session's workspace directory in an installed code editor (`cursor`, `zed`, `code`, etc.).
    pub async fn open_session_in_editor(
        &self,
        session_id: &str,
        preferred: Option<String>,
    ) -> Result<String> {
        match self.route_owner(session_id)? {
            SessionOwner::Local => {}
            SessionOwner::Remote(_) => {
                bail!("open in editor is only supported for sessions on this computer");
            }
        }
        let row = self
            .store
            .get_session(session_id)?
            .ok_or_else(|| anyhow!("session {session_id} not found"))?;
        let ws = PathBuf::from(&row.summary.workspace_path);
        if !ws.exists() {
            bail!("workspace directory does not exist: {}", ws.display());
        }

        tokio::task::spawn_blocking(move || {
            let candidates: Vec<&str> = match preferred.as_deref().map(str::trim) {
                Some("cursor") => vec!["cursor"],
                Some("zed") => vec!["zed"],
                Some("code") | Some("vscode") => vec!["code"],
                Some("windsurf") => vec!["windsurf"],
                Some("finder") | Some("files") => {
                    #[cfg(target_os = "macos")]
                    {
                        vec!["open"]
                    }
                    #[cfg(not(target_os = "macos"))]
                    {
                        vec!["xdg-open"]
                    }
                }
                _ => {
                    #[cfg(target_os = "macos")]
                    {
                        vec!["cursor", "zed", "code", "windsurf", "open"]
                    }
                    #[cfg(not(target_os = "macos"))]
                    {
                        vec!["cursor", "zed", "code", "windsurf", "xdg-open"]
                    }
                }
            };

            for bin in candidates {
                let mut cmd = std::process::Command::new(bin);
                cmd.arg(&ws)
                    .stdin(std::process::Stdio::null())
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null());
                if cmd.spawn().is_ok() {
                    return Ok(bin.to_string());
                }
            }
            bail!("no supported editor found in PATH (tried cursor, zed, code, windsurf)")
        })
        .await?
    }

}
