pub mod changes;
pub mod transfer;
use anyhow::{Context, Result, anyhow, bail};
use flate2::Compression;
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use wisp_proto::{
    BlobAttachment, WorkspaceCommitResult, WorkspaceDeltaRef, WorkspaceDiffStatus,
    WorkspaceFileChange, WorkspaceFilesResult, WorkspacePrResult, WorkspacePullResult,
    WorkspacePushResult,
};

// A daemon launched from a hook, worktree shell or a CLI with an alternate
// index can inherit unrelated Git selectors. The chosen checkout owns these.
// Keep host credentials and helpers intact.
fn checkout_command(tool: &str) -> Command {
    let mut cmd = Command::new(tool);
    for key in [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_COMMON_DIR",
        "GIT_INDEX_FILE",
        "GIT_PREFIX",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
        "GIT_NAMESPACE",
        "GIT_SHALLOW_FILE",
        "GH_REPO",
    ] {
        cmd.env_remove(key);
    }
    cmd
}

const MAX_SINGLE_FILE_BYTES: u64 = 10 * 1024 * 1024;
const MAX_SNAPSHOT_TOTAL_BYTES: u64 = 25 * 1024 * 1024;
/// Hard ceiling on decompressed bytes unpacked from an incoming gzipped tar archive (prevents gzip bombs).
pub const MAX_DECOMPRESSED_ARCHIVE_BYTES: u64 = 128 * 1024 * 1024;
const SKIP_DIRS: &[&str] = &[
    ".git",
    "target",
    "node_modules",
    ".venv",
    "venv",
    "dist",
    ".next",
    "__pycache__",
];

#[derive(Debug, Clone)]
pub struct BlobMeta {
    pub hash: String,
    pub bytes: u64,
}

/// Content-addressed BLAKE3 blob store on disk (`<root>/<64-hex-hash>`).
#[derive(Debug, Clone)]
pub struct BlobStore {
    root: PathBuf,
}

impl BlobStore {
    pub fn open(root: PathBuf) -> Result<Self> {
        fs::create_dir_all(&root)
            .with_context(|| format!("creating blob store directory {}", root.display()))?;
        Ok(Self { root })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn is_valid_hash(hash: &str) -> bool {
        hash.len() == 64 && hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    }

    pub fn blob_path(&self, hash: &str) -> Result<PathBuf> {
        if !Self::is_valid_hash(hash) {
            bail!("invalid BLAKE3 blob hash '{hash}'");
        }
        Ok(self.root.join(hash))
    }

    pub fn has(&self, hash: &str) -> bool {
        self.blob_path(hash).map(|p| p.is_file()).unwrap_or(false)
    }

    pub fn size(&self, hash: &str) -> Result<u64> {
        let path = self.blob_path(hash)?;
        Ok(fs::metadata(&path)?.len())
    }

    pub fn put_bytes(&self, data: &[u8]) -> Result<BlobMeta> {
        let hash = blake3::hash(data).to_hex().to_string();
        let dest = self.root.join(&hash);
        if !dest.exists() {
            let tmp = self.root.join(format!(".tmp_{}", ulid::Ulid::new()));
            fs::write(&tmp, data)?;
            fs::rename(&tmp, &dest)?;
        }
        Ok(BlobMeta {
            hash,
            bytes: data.len() as u64,
        })
    }

    pub fn put_file(&self, src: &Path) -> Result<BlobMeta> {
        let mut f = File::open(src)
            .with_context(|| format!("opening file {} for blob ingestion", src.display()))?;
        let tmp = self.root.join(format!(".tmp_{}", ulid::Ulid::new()));
        let mut out = File::create(&tmp)?;
        let mut hasher = blake3::Hasher::new();
        let mut buf = [0u8; 64 * 1024];
        let mut total: u64 = 0;

        loop {
            let n = f.read(&mut buf)?;
            if n == 0 {
                break;
            }
            hasher.update(&buf[..n]);
            out.write_all(&buf[..n])?;
            total += n as u64;
        }
        out.flush()?;
        drop(out);

        let hash = hasher.finalize().to_hex().to_string();
        let dest = self.root.join(&hash);
        if dest.exists() {
            let _ = fs::remove_file(&tmp);
        } else {
            fs::rename(&tmp, &dest)?;
        }
        Ok(BlobMeta { hash, bytes: total })
    }

    pub fn read_bytes(&self, hash: &str) -> Result<Vec<u8>> {
        let path = self.blob_path(hash)?;
        fs::read(&path).with_context(|| format!("reading blob {hash}"))
    }

    pub fn temp_path(&self) -> PathBuf {
        self.root.join(format!(".recv_{}", ulid::Ulid::new()))
    }

    /// Commit a pre-written temp file after verifying its computed BLAKE3 digest matches `expected_hash`.
    pub fn commit_verified_temp(&self, tmp_path: &Path, expected_hash: &str) -> Result<u64> {
        let dest = self.blob_path(expected_hash)?;
        let meta = fs::metadata(tmp_path)?;
        if dest.exists() {
            let _ = fs::remove_file(tmp_path);
        } else {
            fs::rename(tmp_path, &dest)?;
        }
        Ok(meta.len())
    }

    /// Ingest an artifact file and build a `BlobAttachment` descriptor.
    pub fn ingest_artifact(&self, path: &Path) -> Result<BlobAttachment> {
        let meta = self.put_file(path)?;
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("artifact")
            .to_string();
        let mime = guess_mime(&name).to_string();
        Ok(BlobAttachment {
            name,
            blob_hash: meta.hash,
            mime,
            bytes: meta.bytes,
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceManifest {
    pub kind: String, // "git_delta" | "snapshot"
    pub repo_url: Option<String>,
    pub base_commit: Option<String>,
    pub branch: Option<String>,
    pub head_subject: Option<String>,
    pub has_patch: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub has_index: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub executables: Vec<String>,
    pub has_bundle: bool,
    pub untracked_files: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct MaterializedWorkspace {
    pub path: PathBuf,
    pub mode: &'static str, // "git_worktree" | "delta_bundle" | "snapshot"
    pub summary: String,
}

/// Pack a workspace into a BLAKE3 content-addressed `.tar.gz` delta (git-aware when inside a git repo).
pub fn pack_workspace_delta(
    workspace: &Path,
    store: &BlobStore,
    source_node: &str,
) -> Result<WorkspaceDeltaRef> {
    if !workspace.is_dir() {
        bail!("workspace is missing: {}", workspace.display());
    }
    if let Some(git_root) = detect_git_root(workspace) {
        if let Some(head_commit) = git_stdout(&git_root, &["rev-parse", "HEAD"]) {
            return pack_git_delta(&git_root, &head_commit, store, source_node, None);
        }
    }
    pack_folder_snapshot(workspace, store, source_node)
}

fn pack_git_delta(
    git_root: &Path,
    base_commit: &str,
    store: &BlobStore,
    source_node: &str,
    selection: Option<&[String]>,
) -> Result<WorkspaceDeltaRef> {
    let repo_url = git_stdout(git_root, &["remote", "get-url", "origin"])
        .map(|url| changes::display_url(&url));
    let branch = git_stdout(git_root, &["rev-parse", "--abbrev-ref", "HEAD"]);
    let head_subject = git_stdout(git_root, &["log", "-1", "--pretty=%s"]);
    let patch_bytes = transfer::diff(git_root, base_commit, selection, false)?;
    let index_bytes = transfer::diff(git_root, base_commit, selection, true)?;
    if (patch_bytes.len() + index_bytes.len()) as u64 > MAX_DECOMPRESSED_ARCHIVE_BYTES / 2 {
        bail!("The patch is too large. Send fewer files at a time.");
    }

    // Unpushed commits relative to upstream if one exists
    let mut bundle_bytes: Option<Vec<u8>> = None;
    if let Some(upstream) = selection
        .is_none()
        .then(|| git_stdout(git_root, &["rev-parse", "--abbrev-ref", "@{u}"]))
        .flatten()
    {
        if let Some(ahead) = git_stdout(
            git_root,
            &["rev-list", "--count", &format!("{upstream}..HEAD")],
        ) {
            if ahead.parse::<u64>().unwrap_or(0) > 0 {
                let tmp_bundle = store.temp_path();
                let status = checkout_command("git")
                    .arg("-C")
                    .arg(git_root)
                    .args([
                        "bundle",
                        "create",
                        &tmp_bundle.to_string_lossy(),
                        &format!("{upstream}..HEAD"),
                    ])
                    .output();
                if let Ok(o) = status {
                    if o.status.success() {
                        if let Ok(bytes) = fs::read(&tmp_bundle) {
                            if (bytes.len() as u64) <= MAX_SNAPSHOT_TOTAL_BYTES {
                                bundle_bytes = Some(bytes);
                            }
                        }
                    }
                }
                let _ = fs::remove_file(&tmp_bundle);
            }
        }
    }

    // Non-ignored untracked files
    let untracked_out = checkout_command("git")
        .arg("-C")
        .arg(git_root)
        .args(["ls-files", "--others", "--exclude-standard", "-z"])
        .output()
        .context("running git ls-files for untracked files")?;

    let mut untracked_files = Vec::new();
    let mut executables = Vec::new();
    let selected = selection.map(|paths| paths.iter().collect::<std::collections::HashSet<_>>());
    let mut untracked_entries: Vec<(String, Vec<u8>)> = Vec::new();
    let mut total_untracked: u64 = 0;

    if !untracked_out.status.success() {
        bail!("cannot enumerate untracked files");
    }
    {
        for raw in untracked_out.stdout.split(|&b| b == 0) {
            if raw.is_empty() {
                continue;
            }
            let rel = std::str::from_utf8(raw)
                .context("untracked path is not UTF-8")?
                .to_string();
            if selected.as_ref().is_some_and(|paths| !paths.contains(&rel)) {
                continue;
            }
            let (bytes, executable) = transfer::read_new_file(git_root, &rel)?;
            total_untracked += bytes.len() as u64;
            if total_untracked > MAX_SNAPSHOT_TOTAL_BYTES {
                bail!("More than 25 MiB of untracked files. Choose fewer files.");
            }
            if executable {
                executables.push(rel.clone());
            }
            untracked_files.push(rel.clone());
            untracked_entries.push((rel, bytes));
        }
    }

    let mut digest = blake3::Hasher::new();
    digest.update(base_commit.as_bytes());
    digest.update(blake3::hash(&patch_bytes).as_bytes());
    for (path, contents) in &untracked_entries {
        digest.update(blake3::hash(path.as_bytes()).as_bytes());
        digest.update(blake3::hash(contents).as_bytes());
    }
    if !index_bytes.is_empty() || !executables.is_empty() {
        digest.update(b"wisp-index-v1");
        digest.update(blake3::hash(&index_bytes).as_bytes());
        digest.update(blake3::hash(&serde_json::to_vec(&executables)?).as_bytes());
    }
    let manifest = WorkspaceManifest {
        kind: "git_delta".into(),
        repo_url: repo_url.clone(),
        base_commit: Some(base_commit.to_string()),
        branch,
        head_subject,
        has_patch: !patch_bytes.is_empty(),
        has_index: !index_bytes.is_empty(),
        executables,
        has_bundle: bundle_bytes.is_some(),
        untracked_files,
    };

    let mut gz = GzEncoder::new(Vec::new(), Compression::fast());
    {
        let mut builder = tar::Builder::new(&mut gz);
        append_tar_bytes(
            &mut builder,
            "manifest.json",
            &serde_json::to_vec_pretty(&manifest)?,
        )?;
        if !patch_bytes.is_empty() {
            append_tar_bytes(&mut builder, "diff.patch", &patch_bytes)?;
        }
        if !index_bytes.is_empty() {
            append_tar_bytes(&mut builder, "index.patch", &index_bytes)?;
        }
        if let Some(ref b) = bundle_bytes {
            append_tar_bytes(&mut builder, "commits.bundle", b)?;
        }
        for (rel, bytes) in untracked_entries {
            append_tar_bytes(&mut builder, &format!("untracked/{rel}"), &bytes)?;
        }
        builder.finish()?;
    }
    let archive = gz.finish()?;
    let meta = store.put_bytes(&archive)?;

    Ok(WorkspaceDeltaRef {
        revision: digest.finalize().to_hex().to_string(),
        has_bundle: manifest.has_bundle,
        has_index: manifest.has_index,
        source_node: source_node.to_string(),
        kind: "git_delta".into(),
        repo_url,
        base_commit: Some(base_commit.to_string()),
        blob_hash: meta.hash,
        bytes: meta.bytes,
    })
}

fn pack_folder_snapshot(
    workspace: &Path,
    store: &BlobStore,
    source_node: &str,
) -> Result<WorkspaceDeltaRef> {
    pack_snapshot_entries(transfer::folder_files(workspace)?, store, source_node)
}

fn pack_snapshot_entries(
    files: Vec<(String, Vec<u8>, bool)>,
    store: &BlobStore,
    source_node: &str,
) -> Result<WorkspaceDeltaRef> {
    let manifest = WorkspaceManifest {
        kind: "snapshot".into(),
        repo_url: None,
        base_commit: None,
        branch: None,
        head_subject: None,
        has_patch: false,
        executables: files.iter().filter(|f| f.2).map(|f| f.0.clone()).collect(),
        has_bundle: false,
        has_index: false,
        untracked_files: files.iter().map(|f| f.0.clone()).collect(),
    };

    let mut gz = GzEncoder::new(Vec::new(), Compression::fast());
    {
        let mut builder = tar::Builder::new(&mut gz);
        append_tar_bytes(
            &mut builder,
            "manifest.json",
            &serde_json::to_vec_pretty(&manifest)?,
        )?;
        for (rel, bytes, _) in files {
            append_tar_bytes(&mut builder, &format!("files/{rel}"), &bytes)?;
        }
        builder.finish()?;
    }
    let archive = gz.finish()?;
    let meta = store.put_bytes(&archive)?;

    Ok(WorkspaceDeltaRef {
        revision: meta.hash.clone(),
        has_bundle: false,
        has_index: false,
        source_node: source_node.to_string(),
        kind: "snapshot".into(),
        repo_url: None,
        base_commit: None,
        blob_hash: meta.hash,
        bytes: meta.bytes,
    })
}

/// Materialize a BLAKE3 workspace delta into `dest_dir`, using an isolated `git worktree` when a
/// matching local repository is available on this node.
pub fn materialize_workspace_delta(
    store: &BlobStore,
    delta: &WorkspaceDeltaRef,
    dest_dir: &Path,
    base_repo_hint: Option<&Path>,
) -> Result<MaterializedWorkspace> {
    let raw = store.read_bytes(&delta.blob_hash)?;
    let bounded = GzDecoder::new(&raw[..]).take(MAX_DECOMPRESSED_ARCHIVE_BYTES + 1);
    let mut archive = tar::Archive::new(bounded);

    let mut manifest: Option<WorkspaceManifest> = None;
    let mut patch_bytes: Option<Vec<u8>> = None;
    let mut index_bytes: Option<Vec<u8>> = None;
    let mut bundle_bytes: Option<Vec<u8>> = None;
    let mut untracked: Vec<(PathBuf, Vec<u8>)> = Vec::new();
    let mut snapshot_files: Vec<(PathBuf, Vec<u8>)> = Vec::new();
    let mut total_unpacked: u64 = 0;

    for entry in archive.entries()? {
        let mut entry = entry?;
        if total_unpacked.saturating_add(entry.size()) > MAX_DECOMPRESSED_ARCHIVE_BYTES {
            bail!(
                "workspace archive exceeds maximum decompressed size ({MAX_DECOMPRESSED_ARCHIVE_BYTES} bytes)"
            );
        }
        let path = entry.path()?.into_owned();
        let mut data = Vec::new();
        entry.read_to_end(&mut data)?;
        total_unpacked = total_unpacked.saturating_add(data.len() as u64);
        if total_unpacked > MAX_DECOMPRESSED_ARCHIVE_BYTES {
            bail!(
                "workspace archive exceeds maximum decompressed size ({MAX_DECOMPRESSED_ARCHIVE_BYTES} bytes)"
            );
        }

        if path == Path::new("manifest.json") {
            manifest = Some(serde_json::from_slice(&data)?);
        } else if path == Path::new("diff.patch") {
            patch_bytes = Some(data);
        } else if path == Path::new("index.patch") {
            index_bytes = Some(data);
        } else if path == Path::new("commits.bundle") {
            bundle_bytes = Some(data);
        } else if let Ok(rel) = path.strip_prefix("untracked") {
            untracked.push((sanitize_rel_path(rel)?, data));
        } else if let Ok(rel) = path.strip_prefix("files") {
            snapshot_files.push((sanitize_rel_path(rel)?, data));
        }
    }

    let manifest = manifest.ok_or_else(|| anyhow!("workspace delta missing manifest.json"))?;

    if manifest.kind != delta.kind
        || manifest.base_commit != delta.base_commit
        || manifest.has_patch != patch_bytes.is_some()
        || manifest.has_bundle != bundle_bytes.is_some()
        || manifest.has_bundle != delta.has_bundle
        || manifest.has_index != index_bytes.is_some()
        || manifest.has_index != delta.has_index
    {
        bail!("workspace archive does not match the transfer manifest");
    }
    if manifest.kind == "git_delta" {
        if let Some(base_commit) = &manifest.base_commit {
            if !matches!(base_commit.len(), 40 | 64)
                || !base_commit.bytes().all(|b| b.is_ascii_hexdigit())
            {
                bail!("invalid workspace base commit");
            }
            if let Some(repo_root) = base_repo_hint.and_then(detect_git_root) {
                // If unpushed commits bundle was included, fetch it into the local repo first.
                if let Some(ref bundle) = bundle_bytes {
                    let tmp_b = store.temp_path();
                    if fs::write(&tmp_b, bundle).is_ok() {
                        let _ = checkout_command("git")
                            .arg("-C")
                            .arg(&repo_root)
                            .args(["fetch", &tmp_b.to_string_lossy()])
                            .output();
                        let _ = fs::remove_file(&tmp_b);
                    }
                }

                // Check whether the local repo contains `base_commit`
                let has_commit = checkout_command("git")
                    .arg("-C")
                    .arg(&repo_root)
                    .args(["cat-file", "-e", &format!("{base_commit}^{{commit}}")])
                    .status()
                    .map(|s| s.success())
                    .unwrap_or(false);

                if has_commit {
                    if let Some(parent) = dest_dir.parent() {
                        fs::create_dir_all(parent)?;
                    }
                    let wt = checkout_command("git")
                        .arg("-C")
                        .arg(&repo_root)
                        .args([
                            "worktree",
                            "add",
                            "--detach",
                            &dest_dir.to_string_lossy(),
                            base_commit,
                        ])
                        .output()
                        .context("creating git worktree for workspace delta")?;
                    if wt.status.success() {
                        let apply = || -> Result<()> {
                            if let Some(ref patch) = patch_bytes {
                                transfer::apply(store, dest_dir, patch, false)?;
                            }
                            if let Some(ref patch) = index_bytes {
                                transfer::apply(store, dest_dir, patch, true)?;
                            }
                            for (rel, data) in &untracked {
                                write_new_entry(dest_dir, rel, data)?;
                                #[cfg(unix)]
                                if manifest.executables.iter().any(|p| Path::new(p) == rel) {
                                    use std::os::unix::fs::PermissionsExt;
                                    fs::set_permissions(
                                        dest_dir.join(rel),
                                        fs::Permissions::from_mode(0o755),
                                    )?;
                                }
                            }
                            Ok(())
                        };
                        // This worktree was just created above and is not in use yet.
                        if let Err(error) = apply() {
                            transfer::remove_incomplete(&repo_root, dest_dir);
                            return Err(error);
                        }
                        let short_sha = &base_commit[..base_commit.len().min(8)];
                        return Ok(MaterializedWorkspace {
                            path: dest_dir.to_path_buf(),
                            mode: "git_worktree",
                            summary: format!(
                                "Materialized git worktree at {} (base {short_sha}, patch={}, untracked={})",
                                dest_dir.display(),
                                manifest.has_patch,
                                untracked.len()
                            ),
                        });
                    }
                }
            }
        }

        // Fallback when target node does not have the git repo cloned locally:
        fs::create_dir_all(dest_dir)?;
        fs::write(
            dest_dir.join("manifest.json"),
            serde_json::to_vec_pretty(&manifest)?,
        )?;
        if let Some(ref patch) = patch_bytes {
            fs::write(dest_dir.join("diff.patch"), patch)?;
        }
        if let Some(ref patch) = index_bytes {
            fs::write(dest_dir.join("index.patch"), patch)?;
        }
        for (rel, data) in &untracked {
            let target = dest_dir.join("untracked").join(rel);
            if let Some(p) = target.parent() {
                fs::create_dir_all(p)?;
            }
            fs::write(&target, data)?;
        }
        let readme = format!(
            "# Wisp Workspace Delta\n\n- Base commit: `{}`\n- Branch: `{}`\n- Patch included: `{}` (`diff.patch`)\n- Untracked files: {} (under `untracked/`)\n",
            manifest.base_commit.as_deref().unwrap_or("unknown"),
            manifest.branch.as_deref().unwrap_or("unknown"),
            manifest.has_patch,
            untracked.len()
        );
        fs::write(dest_dir.join("WISP_WORKSPACE_DELTA.md"), readme)?;
        return Ok(MaterializedWorkspace {
            path: dest_dir.to_path_buf(),
            mode: "delta_bundle",
            summary: format!(
                "Materialized git delta bundle at {} (diff.patch + {} untracked files)",
                dest_dir.display(),
                untracked.len()
            ),
        });
    }

    // Plain folder snapshot
    fs::create_dir_all(dest_dir)?;
    for (rel, data) in &snapshot_files {
        write_new_entry(dest_dir, rel, data)?;
        #[cfg(unix)]
        if manifest.executables.iter().any(|p| Path::new(p) == rel) {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(dest_dir.join(rel), fs::Permissions::from_mode(0o755))?;
        }
    }
    Ok(MaterializedWorkspace {
        path: dest_dir.to_path_buf(),
        mode: "snapshot",
        summary: format!(
            "Materialized folder snapshot at {} ({} files)",
            dest_dir.display(),
            snapshot_files.len()
        ),
    })
}

fn append_tar_bytes<W: Write>(
    builder: &mut tar::Builder<W>,
    path: &str,
    data: &[u8],
) -> Result<()> {
    let mut header = tar::Header::new_gnu();
    header.set_size(data.len() as u64);
    header.set_mode(0o644);
    header.set_cksum();
    builder.append_data(&mut header, path, data)?;
    Ok(())
}

// Never follow a symlink introduced by the checkout or patch while unpacking new files.
fn write_new_entry(root: &Path, rel: &Path, data: &[u8]) -> Result<()> {
    let mut dir = root.to_path_buf();
    if let Some(parent) = rel.parent() {
        for part in parent.components() {
            dir.push(part);
            if !dir.try_exists()? {
                fs::create_dir(&dir)?;
            }
            if !dir.symlink_metadata()?.is_dir() {
                bail!("unsafe workspace parent");
            }
        }
    }
    File::create_new(root.join(rel))?.write_all(data)?;
    Ok(())
}

fn sanitize_rel_path(rel: &Path) -> Result<PathBuf> {
    let mut clean = PathBuf::new();
    for comp in rel.components() {
        match comp {
            Component::Normal(c) if !c.eq_ignore_ascii_case(std::ffi::OsStr::new(".git")) => {
                clean.push(c)
            }
            Component::CurDir => {}
            _ => bail!("unsafe path component in workspace archive: {}", rel.display()),
        }
    }
    if clean.as_os_str().is_empty() {
        bail!("empty relative path in workspace archive");
    }
    Ok(clean)
}

/// Open every component relative to a pinned directory. A concurrent
/// edit must not redirect a review or transfer through a symbolic link.
fn open_regular_file(root: &Path, rel: &str) -> Result<File> {
    let path = sanitize_rel_path(Path::new(rel))?;
    #[cfg(unix)]
    let file = {
        use rustix::fs::{self, Mode, OFlags};
        let flags = OFlags::RDONLY | OFlags::CLOEXEC | OFlags::NOFOLLOW | OFlags::NONBLOCK;
        let mut parent = fs::open(root, flags | OFlags::DIRECTORY, Mode::empty())?;
        for part in path.parent().context("Invalid file")?.iter() {
            parent = fs::openat(&parent, part, flags | OFlags::DIRECTORY, Mode::empty())?;
        }
        File::from(
            fs::openat(
                &parent,
                path.file_name().context("Invalid file")?,
                flags,
                Mode::empty(),
            )
            .with_context(|| format!("Cannot read {rel}. Select a regular file."))?,
        )
    };
    #[cfg(not(unix))]
    let file = {
        if root.join(&path).canonicalize()? != root.canonicalize()?.join(&path) {
            bail!("Select a regular file inside the workspace.");
        }
        File::open(root.join(&path))?
    };
    if !file.metadata()?.is_file() {
        bail!("Select a regular file inside the workspace.");
    }
    Ok(file)
}

fn collect_files(
    root: &Path,
    dir: &Path,
    out: &mut Vec<(String, Vec<u8>, bool)>,
    total: &mut u64,
) -> Result<()> {
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let ft = entry.file_type()?;
        if ft.is_symlink() {
            continue;
        }
        let path = entry.path();
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if ft.is_dir() {
            if SKIP_DIRS.iter().any(|&s| s == name_str) {
                continue;
            }
            collect_files(root, &path, out, total)?;
        } else if ft.is_file() {
            let rel = path
                .strip_prefix(root)?
                .to_str()
                .context("File path is not UTF-8")?;
            let (bytes, executable) = transfer::read_new_file(root, rel)?;
            *total += bytes.len() as u64;
            if *total > MAX_SNAPSHOT_TOTAL_BYTES || out.len() >= 16_000 {
                bail!("Folder snapshots support up to 25 MiB and 16,000 files.");
            }
            out.push((rel.to_string(), bytes, executable));
        }
    }
    Ok(())
}

fn detect_git_root(dir: &Path) -> Option<PathBuf> {
    git_stdout(dir, &["rev-parse", "--show-toplevel"]).map(PathBuf::from)
}

fn git_stdout(dir: &Path, args: &[&str]) -> Option<String> {
    let out = checkout_command("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if s.is_empty() { None } else { Some(s) }
}

fn guess_mime(filename: &str) -> &'static str {
    match Path::new(filename)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase()
        .as_str()
    {
        "json" => "application/json",
        "md" => "text/markdown",
        "patch" | "diff" => "text/x-diff",
        "txt" | "log" | "rs" | "ts" | "js" | "py" | "toml" | "yaml" | "yml" => "text/plain",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gz" | "tgz" => "application/gzip",
        _ => "application/octet-stream",
    }
}

/// Create an isolated per-session git worktree on a dedicated branch (`wisp/<id>` or custom).
/// An explicit isolation request must never silently share the original directory.
pub fn create_session_worktree(
    base_workspace: &Path,
    data_dir: &Path,
    session_id: &str,
    branch_override: Option<&str>,
) -> Result<PathBuf> {
    create_session_worktree_from(base_workspace, data_dir, session_id, branch_override, None)
}

pub fn create_session_worktree_from(
    base_workspace: &Path,
    data_dir: &Path,
    session_id: &str,
    branch_override: Option<&str>,
    base: Option<&wisp_proto::work::WorktreeBase>,
) -> Result<PathBuf> {
    let Some(git_root) = detect_git_root(base_workspace) else {
        bail!(
            "Isolation requires a Git checkout. Choose a repository or turn off Worktree to share this folder."
        );
    };
    let head = if let Some(base) = base {
        let name = &base.reference;
        if !(name.starts_with("refs/heads/") || name.starts_with("refs/remotes/"))
            || name.len() > 1024
            || !checkout_command("git")
                .arg("-C")
                .arg(&git_root)
                .args(["check-ref-format", name])
                .output()?
                .status
                .success()
        {
            bail!("Choose a local or remote-tracking branch.");
        }
        let oid = git_stdout(
            &git_root,
            &["rev-parse", "--verify", &format!("{name}^{{commit}}")],
        )
        .ok_or_else(|| anyhow!("That branch is unavailable. Choose the starting branch again."))?;
        if oid != base.revision {
            bail!("The starting branch changed. Choose it again to review the new revision.");
        }
        oid
    } else {
        git_stdout(&git_root, &["rev-parse", "--verify", "HEAD"])
            .ok_or_else(|| anyhow!("git repository has no HEAD commit yet"))?
    };

    let wt_root = data_dir.join("worktrees");
    fs::create_dir_all(&wt_root)?;
    let safe_sid: String = session_id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' })
        .collect();
    let wt_path = wt_root.join(&safe_sid);
    if wt_path.exists() {
        bail!("worktree path already exists: {}", wt_path.display());
    }

    let branch_name = branch_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| {
            // The suffix of a ULID carries entropy even for concurrent requests.
            let short = &safe_sid[safe_sid.len().saturating_sub(14)..];
            format!("wisp/{short}")
        });
    if branch_name.starts_with('-') || branch_name.len() > 1024 || branch_name.contains("@{") {
        bail!("Choose a valid new branch name.");
    }

    let status = checkout_command("git")
        .arg("-C")
        .arg(&git_root)
        .args([
            "worktree",
            "add",
            "-b",
            &branch_name,
            &wt_path.to_string_lossy(),
            &head,
        ])
        .output()
        .context("running git worktree add")?;

    if !status.status.success() {
        bail!(
            "Could not create worktree on {branch_name}: {}",
            String::from_utf8_lossy(&status.stderr).trim()
        );
    }

    Ok(wt_path)
}

/// Inspect live uncommitted changes, file stats, branch status, and unified diff for a session workspace.
pub fn inspect_workspace_diff(workspace: &Path) -> Result<WorkspaceDiffStatus> {
    inspect_workspace_diff_scoped(workspace, "working")
}

fn detect_branch_base_ref(git_root: &Path) -> Option<String> {
    if let Some(sym) = git_stdout(git_root, &["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]) {
        if git_stdout(git_root, &["rev-parse", "--verify", "--quiet", &sym]).is_some() {
            return Some(sym);
        }
    }
    for candidate in ["origin/main", "origin/master", "main", "master"] {
        if git_stdout(git_root, &["rev-parse", "--verify", "--quiet", candidate]).is_some() {
            return Some(candidate.to_string());
        }
    }
    if git_stdout(git_root, &["rev-parse", "--verify", "--quiet", "HEAD~1"]).is_some() {
        return Some("HEAD~1".to_string());
    }
    None
}

/// Inspect workspace diff for either `"working"` (uncommitted vs HEAD) or `"branch"` (branch + working tree vs merge-base).
pub fn inspect_workspace_diff_scoped(workspace: &Path, scope: &str) -> Result<WorkspaceDiffStatus> {
    let normalized_scope = if scope.eq_ignore_ascii_case("branch") {
        "branch"
    } else {
        "working"
    };
    let ws_str = workspace.display().to_string();
    let Some(git_root) = detect_git_root(workspace) else {
        return Ok(WorkspaceDiffStatus {
            workspace_path: ws_str,
            is_git: false,
            branch: None,
            head_commit: None,
            ahead: 0,
            behind: 0,
            files: Vec::new(),
            diff: String::new(),
            scope: Some(normalized_scope.to_string()),
            base_ref: None,
        });
    };

    let branch = git_stdout(&git_root, &["rev-parse", "--abbrev-ref", "HEAD"]);
    let head_commit = git_stdout(&git_root, &["rev-parse", "--short", "HEAD"]);

    let (ahead, behind) = if let Some(ab) =
        git_stdout(&git_root, &["rev-list", "--left-right", "--count", "@{u}...HEAD"])
    {
        let mut parts = ab.split_whitespace();
        let b = parts.next().and_then(|s| s.parse::<u32>().ok()).unwrap_or(0);
        let a = parts.next().and_then(|s| s.parse::<u32>().ok()).unwrap_or(0);
        (a, b)
    } else {
        (0, 0)
    };

    let (diff_target, base_ref) = if normalized_scope == "branch" {
        if let Some(base) = detect_branch_base_ref(&git_root) {
            let mb = git_stdout(&git_root, &["merge-base", &base, "HEAD"])
                .unwrap_or_else(|| base.clone());
            (mb, Some(base))
        } else {
            ("HEAD".to_string(), None)
        }
    } else {
        ("HEAD".to_string(), None)
    };

    // Per-file numstat for tracked changes vs target
    let mut numstats: HashMap<String, (u32, u32)> = HashMap::new();
    if let Ok(out) = checkout_command("git")
        .arg("-C")
        .arg(&git_root)
        .args(["diff", &diff_target, "--numstat"])
        .output()
    {
        if out.status.success() {
            for line in String::from_utf8_lossy(&out.stdout).lines() {
                let mut parts = line.splitn(3, '\t');
                let ins = parts.next().and_then(|s| s.parse::<u32>().ok()).unwrap_or(0);
                let del = parts.next().and_then(|s| s.parse::<u32>().ok()).unwrap_or(0);
                if let Some(p) = parts.next() {
                    let clean = p.trim();
                    let final_path = clean.split(" => ").last().unwrap_or(clean).trim();
                    numstats.insert(final_path.to_string(), (ins, del));
                    numstats.insert(clean.to_string(), (ins, del));
                }
            }
        }
    }

    let mut files = Vec::new();
    let mut untracked_paths = Vec::new();

    if normalized_scope == "branch" {
        let mut seen_paths: std::collections::HashSet<String> = std::collections::HashSet::new();
        if let Ok(out) = checkout_command("git")
            .arg("-C")
            .arg(&git_root)
            .args(["diff", &diff_target, "--name-status"])
            .output()
        {
            if out.status.success() {
                for line in String::from_utf8_lossy(&out.stdout).lines() {
                    let mut parts = line.split('\t');
                    let Some(code) = parts.next() else {
                        continue;
                    };
                    let first_char = code.chars().next().unwrap_or('M');
                    let path = match first_char {
                        'R' | 'C' => parts.nth(1).or(parts.next()).unwrap_or("").trim().to_string(),
                        _ => parts.next().unwrap_or("").trim().to_string(),
                    };
                    if path.is_empty() || !seen_paths.insert(path.clone()) {
                        continue;
                    }
                    let status = match first_char {
                        'A' => "added",
                        'D' => "deleted",
                        'R' => "renamed",
                        _ => "modified",
                    }
                    .to_string();
                    let (ins, del) = numstats.get(&path).copied().unwrap_or((0, 0));
                    files.push(WorkspaceFileChange {
                        path,
                        status,
                        staged: true,
                        insertions: ins,
                        deletions: del,
                    });
                }
            }
        }
        // Include untracked working tree files as well so nothing is missed in branch view
        if let Ok(out) = checkout_command("git")
            .arg("-C")
            .arg(&git_root)
            .args(["ls-files", "--others", "--exclude-standard", "-z"])
            .output()
        {
            if out.status.success() {
                for raw in out.stdout.split(|&b| b == 0) {
                    if raw.is_empty() {
                        continue;
                    }
                    let path = String::from_utf8_lossy(raw).to_string();
                    if !seen_paths.insert(path.clone()) {
                        continue;
                    }
                    let ins = fs::read_to_string(git_root.join(&path))
                        .map(|t| t.lines().count() as u32)
                        .unwrap_or(0);
                    untracked_paths.push(path.clone());
                    files.push(WorkspaceFileChange {
                        path,
                        status: "untracked".into(),
                        staged: false,
                        insertions: ins,
                        deletions: 0,
                    });
                }
            }
        }
    } else if let Ok(out) = checkout_command("git")
        .arg("-C")
        .arg(&git_root)
        .args(["status", "--porcelain=v1", "-uall"])
        .output()
    {
        if out.status.success() {
            for line in String::from_utf8_lossy(&out.stdout).lines() {
                if line.len() < 4 {
                    continue;
                }
                let x = line.as_bytes()[0] as char;
                let y = line.as_bytes()[1] as char;
                let raw_path = line[3..].trim();
                let path = raw_path
                    .split(" -> ")
                    .last()
                    .unwrap_or(raw_path)
                    .trim_matches('"')
                    .to_string();
                let (status, staged) = if x == '?' && y == '?' {
                    untracked_paths.push(path.clone());
                    ("untracked".to_string(), false)
                } else if x == 'A' || y == 'A' {
                    ("added".to_string(), x == 'A')
                } else if x == 'D' || y == 'D' {
                    ("deleted".to_string(), x == 'D')
                } else if x == 'R' || y == 'R' {
                    ("renamed".to_string(), x == 'R')
                } else {
                    ("modified".to_string(), x != ' ' && x != '?')
                };

                let (mut ins, del) = numstats.get(&path).copied().unwrap_or((0, 0));
                if status == "untracked" {
                    if let Ok(text) = fs::read_to_string(git_root.join(&path)) {
                        ins = text.lines().count() as u32;
                    }
                }
                files.push(WorkspaceFileChange {
                    path,
                    status,
                    staged,
                    insertions: ins,
                    deletions: del,
                });
            }
        }
    }

    // Unified diff vs target (capped cleanly at 512 KB for snappy UI streaming)
    const MAX_DIFF_BYTES: usize = 512 * 1024;
    let mut diff = String::new();
    if let Ok(out) = checkout_command("git")
        .arg("-C")
        .arg(&git_root)
        .args(["diff", &diff_target])
        .output()
    {
        if out.status.success() {
            let text = String::from_utf8_lossy(&out.stdout);
            if text.len() > MAX_DIFF_BYTES {
                let mut end = MAX_DIFF_BYTES;
                while end > 0 && !text.is_char_boundary(end) {
                    end -= 1;
                }
                diff.push_str(&text[..end]);
                diff.push_str("\n... [diff truncated at 512 KB] ...\n");
            } else {
                diff.push_str(&text);
            }
        }
    }

    // Synthesize unified diff sections for untracked text files so the Changes drawer shows them cleanly
    for rel in untracked_paths {
        if diff.len() >= MAX_DIFF_BYTES {
            break;
        }
        let full = git_root.join(&rel);
        let Ok(meta) = fs::metadata(&full) else {
            continue;
        };
        if !meta.is_file() || meta.len() > 128 * 1024 {
            continue;
        }
        let Ok(bytes) = fs::read(&full) else {
            continue;
        };
        if bytes.contains(&0) {
            continue; // skip binary untracked file preview
        }
        let text = String::from_utf8_lossy(&bytes);
        let line_count = text.lines().count();
        if !diff.is_empty() && !diff.ends_with('\n') {
            diff.push('\n');
        }
        diff.push_str(&format!(
            "diff --git a/{rel} b/{rel}\nnew file mode 100644\n--- /dev/null\n+++ b/{rel}\n@@ -0,0 +1,{line_count} @@\n"
        ));
        for line in text.lines() {
            diff.push('+');
            diff.push_str(line);
            diff.push('\n');
        }
    }

    Ok(WorkspaceDiffStatus {
        workspace_path: git_root.display().to_string(),
        is_git: true,
        branch,
        head_commit,
        ahead,
        behind,
        files,
        diff,
        scope: Some(normalized_scope.to_string()),
        base_ref,
    })
}

/// Push the current git branch upstream (`git push -u <remote> HEAD`).
pub fn push_workspace_branch(workspace: &Path) -> Result<WorkspacePushResult> {
    let git_root = detect_git_root(workspace)
        .ok_or_else(|| anyhow!("workspace '{}' is not a git repository", workspace.display()))?;
    let branch = git_stdout(&git_root, &["rev-parse", "--abbrev-ref", "HEAD"]);
    if branch.as_deref() == Some("HEAD") {
        bail!("cannot push detached HEAD — create or checkout a branch first");
    }
    let remotes = git_stdout(&git_root, &["remote"]).unwrap_or_default();
    let remote = if remotes.lines().any(|r| r.trim() == "origin") {
        "origin".to_string()
    } else if let Some(first) = remotes.lines().map(str::trim).find(|r| !r.is_empty()) {
        first.to_string()
    } else {
        bail!("no git remote configured — add an 'origin' remote before pushing");
    };

    let out = checkout_command("git")
        .arg("-C")
        .arg(&git_root)
        .args(["push", "-u", &remote, "HEAD"])
        .output()
        .context("running git push")?;

    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
    if !out.status.success() {
        bail!(
            "git push failed: {}",
            if stderr.is_empty() { stdout } else { stderr }
        );
    }

    let summary = if !stderr.is_empty() {
        stderr
            .lines()
            .last()
            .unwrap_or("Pushed successfully")
            .trim()
            .to_string()
    } else if !stdout.is_empty() {
        stdout
    } else {
        format!(
            "Pushed {} → {}",
            branch.as_deref().unwrap_or("HEAD"),
            remote
        )
    };

    Ok(WorkspacePushResult {
        branch,
        remote,
        summary,
    })
}

/// Create a GitHub Pull Request via the `gh` CLI in the session workspace.
pub fn create_workspace_pr(
    workspace: &Path,
    title: &str,
    body: Option<&str>,
    draft: bool,
) -> Result<WorkspacePrResult> {
    let clean_title = title.trim();
    if clean_title.is_empty() {
        bail!("pull request title cannot be empty");
    }
    let git_root = detect_git_root(workspace)
        .ok_or_else(|| anyhow!("workspace '{}' is not a git repository", workspace.display()))?;

    match checkout_command("gh").arg("--version").output() {
        Ok(o) if o.status.success() => {}
        _ => {
            bail!(
                "GitHub CLI (gh) is not installed on this machine. Install it from https://cli.github.com and run `gh auth login`."
            );
        }
    }

    let mut cmd = checkout_command("gh");
    cmd.current_dir(&git_root).args([
        "pr",
        "create",
        "--title",
        clean_title,
        "--body",
        body.unwrap_or("").trim(),
    ]);
    if draft {
        cmd.arg("--draft");
    }
    let out = cmd.output().context("running gh pr create")?;
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
    if !out.status.success() {
        let lower = stderr.to_ascii_lowercase();
        if lower.contains("not logged into") || lower.contains("auth login") || lower.contains("gh_token") {
            bail!("GitHub CLI is not authenticated — run `gh auth login` on this machine first.");
        }
        bail!(
            "gh pr create failed: {}",
            if stderr.is_empty() { stdout } else { stderr }
        );
    }

    let url = stdout
        .lines()
        .rev()
        .map(str::trim)
        .find(|l| l.starts_with("http://") || l.starts_with("https://"))
        .unwrap_or(stdout.as_str())
        .to_string();

    Ok(WorkspacePrResult {
        url,
        title: clean_title.to_string(),
    })
}

/// List tracked + non-ignored untracked workspace paths (capped at 200) with optional fuzzy filtering.
pub fn list_workspace_files(workspace: &Path, query: Option<&str>) -> Result<WorkspaceFilesResult> {
    const MAX_FILES: usize = 200;
    let mut all_paths: Vec<String> = Vec::new();

    if detect_git_root(workspace).is_some() {
        if let Ok(out) = checkout_command("git")
            .arg("-C")
            .arg(workspace)
            .args([
                "ls-files",
                "--cached",
                "--others",
                "--exclude-standard",
                "-z",
            ])
            .output()
        {
            if out.status.success() {
                for raw in out.stdout.split(|&b| b == 0) {
                    if raw.is_empty() {
                        continue;
                    }
                    all_paths.push(String::from_utf8_lossy(raw).to_string());
                }
            }
        }
    } else if workspace.is_dir() {
        collect_rel_paths(workspace, workspace, &mut all_paths, 4000);
    }

    all_paths.sort();
    all_paths.dedup();

    let q = query.map(str::trim).unwrap_or("");
    if q.is_empty() {
        let truncated = all_paths.len() > MAX_FILES;
        all_paths.truncate(MAX_FILES);
        return Ok(WorkspaceFilesResult {
            files: all_paths,
            truncated,
        });
    }

    let tokens: Vec<String> = q
        .to_ascii_lowercase()
        .split_whitespace()
        .map(String::from)
        .collect();
    let mut scored: Vec<(u32, String)> = all_paths
        .into_iter()
        .filter_map(|p| {
            let score = fuzzy_path_score(&p, &tokens)?;
            Some((score, p))
        })
        .collect();
    scored.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.len().cmp(&b.1.len())).then_with(|| a.1.cmp(&b.1)));
    let truncated = scored.len() > MAX_FILES;
    let files = scored.into_iter().take(MAX_FILES).map(|(_, p)| p).collect();
    Ok(WorkspaceFilesResult { files, truncated })
}

fn fuzzy_path_score(path: &str, tokens: &[String]) -> Option<u32> {
    let lower = path.to_ascii_lowercase();
    let base = lower.rsplit('/').next().unwrap_or(&lower);
    let mut total = 0u32;
    for tok in tokens {
        if base == tok {
            total += 0;
        } else if base.starts_with(tok) {
            total += 5;
        } else if base.contains(tok) {
            total += 15;
        } else if lower.contains(tok) {
            total += 30;
        } else if let Some(gap) = subsequence_gap(&lower, tok) {
            total += 60 + gap.min(200);
        } else {
            return None;
        }
    }
    Some(total)
}

fn subsequence_gap(hay: &str, needle: &str) -> Option<u32> {
    let mut it = hay.chars().enumerate();
    let mut first = None;
    let mut last = 0usize;
    for nc in needle.chars() {
        let mut found = None;
        for (idx, hc) in it.by_ref() {
            if hc == nc {
                found = Some(idx);
                break;
            }
        }
        let pos = found?;
        if first.is_none() {
            first = Some(pos);
        }
        last = pos;
    }
    Some((last.saturating_sub(first.unwrap_or(0))) as u32)
}

fn collect_rel_paths(root: &Path, dir: &Path, out: &mut Vec<String>, limit: usize) {
    if out.len() >= limit {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        if out.len() >= limit {
            break;
        }
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_symlink() {
            continue;
        }
        let path = entry.path();
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if ft.is_dir() {
            if SKIP_DIRS.iter().any(|&s| s == name_str) {
                continue;
            }
            collect_rel_paths(root, &path, out, limit);
        } else if ft.is_file() {
            if let Ok(rel) = path.strip_prefix(root) {
                out.push(rel.to_string_lossy().replace('\\', "/"));
            }
        }
    }
}

/// Stage and commit changes in a session's git workspace (either specified paths or all changes).
pub fn commit_workspace_changes(
    workspace: &Path,
    message: &str,
    paths: &[String],
) -> Result<WorkspaceCommitResult> {
    let msg = message.trim();
    if msg.is_empty() {
        bail!("commit message cannot be empty");
    }
    let git_root = detect_git_root(workspace)
        .ok_or_else(|| anyhow!("workspace '{}' is not a git repository", workspace.display()))?;

    let mut add = checkout_command("git");
    add.arg("-C").arg(&git_root).arg("add");
    if paths.is_empty() {
        add.arg("-A");
    } else {
        add.arg("--");
        for p in paths {
            let _ = sanitize_rel_path(Path::new(p))?;
            add.arg(p);
        }
    }
    let add_out = add.output().context("running git add")?;
    if !add_out.status.success() {
        bail!(
            "git add failed: {}",
            String::from_utf8_lossy(&add_out.stderr).trim()
        );
    }

    let mut commit = checkout_command("git");
    commit.arg("-C").arg(&git_root).args(["commit", "-m", msg]);
    // Ensure commits succeed cleanly even in fresh containers without global git user config
    if git_stdout(&git_root, &["config", "user.name"]).is_none() {
        commit.env("GIT_AUTHOR_NAME", "wisp");
        commit.env("GIT_COMMITTER_NAME", "wisp");
    }
    if git_stdout(&git_root, &["config", "user.email"]).is_none() {
        commit.env("GIT_AUTHOR_EMAIL", "wisp@local");
        commit.env("GIT_COMMITTER_EMAIL", "wisp@local");
    }
    let commit_out = commit.output().context("running git commit")?;
    if !commit_out.status.success() {
        let stderr = String::from_utf8_lossy(&commit_out.stderr);
        let stdout = String::from_utf8_lossy(&commit_out.stdout);
        bail!(
            "git commit failed: {}",
            if stderr.trim().is_empty() {
                stdout.trim()
            } else {
                stderr.trim()
            }
        );
    }

    let commit_hash = git_stdout(&git_root, &["rev-parse", "--short", "HEAD"])
        .unwrap_or_else(|| "HEAD".into());
    let branch = git_stdout(&git_root, &["rev-parse", "--abbrev-ref", "HEAD"]);
    let summary = git_stdout(&git_root, &["log", "-1", "--pretty=%s"])
        .unwrap_or_else(|| msg.to_string());

    Ok(WorkspaceCommitResult {
        commit_hash,
        branch,
        summary,
    })
}

/// Revert either a single path (tracked checkout or untracked removal) or all uncommitted changes.
pub fn revert_workspace_changes(workspace: &Path, path: Option<&str>) -> Result<()> {
    let git_root = detect_git_root(workspace)
        .ok_or_else(|| anyhow!("workspace '{}' is not a git repository", workspace.display()))?;

    if let Some(raw_rel) = path.map(str::trim).filter(|s| !s.is_empty()) {
        let rel = sanitize_rel_path(Path::new(raw_rel))?;
        let target = git_root.join(&rel);
        // Check if file is tracked in HEAD
        let tracked = checkout_command("git")
            .arg("-C")
            .arg(&git_root)
            .args(["ls-files", "--error-unmatch", "--", &rel.to_string_lossy()])
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false);
        if tracked {
            let _ = checkout_command("git")
                .arg("-C")
                .arg(&git_root)
                .args(["reset", "HEAD", "--", &rel.to_string_lossy()])
                .output();
            let out = checkout_command("git")
                .arg("-C")
                .arg(&git_root)
                .args(["checkout", "HEAD", "--", &rel.to_string_lossy()])
                .output()
                .context("running git checkout HEAD -- path")?;
            if !out.status.success() {
                bail!(
                    "git revert failed: {}",
                    String::from_utf8_lossy(&out.stderr).trim()
                );
            }
        } else if target.exists() {
            // Untracked file inside repo root — remove safely
            let canon_root = fs::canonicalize(&git_root)?;
            let canon_target = fs::canonicalize(&target)?;
            if !canon_target.starts_with(&canon_root) {
                bail!("path escapes workspace root");
            }
            if canon_target.is_file() {
                fs::remove_file(&canon_target)?;
            } else if canon_target.is_dir() {
                fs::remove_dir_all(&canon_target)?;
            }
        }
        return Ok(());
    }

    // Revert entire working tree to HEAD (tracked files)
    let out = checkout_command("git")
        .arg("-C")
        .arg(&git_root)
        .args(["reset", "--hard", "HEAD"])
        .output()
        .context("running git reset --hard HEAD")?;
    if !out.status.success() {
        bail!(
            "git reset failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }
    Ok(())
}

/// Apply a packed `git_delta` archive fetched over `/wisp/blob/1` directly onto an existing local workspace
/// (powering 1-click "Pull changes back from @server-1 → @laptop").
pub fn apply_delta_to_workspace(
    target_workspace: &Path,
    archive_bytes: &[u8],
) -> Result<WorkspacePullResult> {
    let git_root = detect_git_root(target_workspace)
        .unwrap_or_else(|| target_workspace.to_path_buf());
    let staging = std::env::temp_dir().join(format!(
        "wisp_pull_{}",
        ulid::Ulid::new().to_string().to_lowercase()
    ));
    fs::create_dir_all(&staging)?;

    let unpack_res = (|| -> Result<WorkspacePullResult> {
        let dec = GzDecoder::new(archive_bytes).take(MAX_DECOMPRESSED_ARCHIVE_BYTES + 1);
        let mut archive = tar::Archive::new(dec);
        let mut total_unpacked: u64 = 0;
        for entry in archive.entries()? {
            let mut entry = entry?;
            if total_unpacked.saturating_add(entry.size()) > MAX_DECOMPRESSED_ARCHIVE_BYTES {
                bail!(
                    "workspace archive exceeds maximum decompressed size ({MAX_DECOMPRESSED_ARCHIVE_BYTES} bytes)"
                );
            }
            let rel = entry.path()?.into_owned();
            let safe = sanitize_rel_path(&rel)?;
            let dst = staging.join(safe);
            if let Some(parent) = dst.parent() {
                fs::create_dir_all(parent)?;
            }
            if entry.header().entry_type().is_file() {
                let mut out = File::create(&dst)?;
                let copied = std::io::copy(&mut entry, &mut out)?;
                total_unpacked = total_unpacked.saturating_add(copied);
                if total_unpacked > MAX_DECOMPRESSED_ARCHIVE_BYTES {
                    bail!(
                        "workspace archive exceeds maximum decompressed size ({MAX_DECOMPRESSED_ARCHIVE_BYTES} bytes)"
                    );
                }
            }
        }

        let mut files_changed = 0usize;
        let mut patch_bytes = 0usize;

        let patch_path = staging.join("diff.patch");
        if patch_path.is_file() {
            let bytes = fs::read(&patch_path)?;
            patch_bytes = bytes.len();
            if !bytes.is_empty() {
                let patch_text = String::from_utf8_lossy(&bytes);
                files_changed += patch_text
                    .lines()
                    .filter(|l| l.starts_with("diff --git "))
                    .count();
                let apply = checkout_command("git")
                    .arg("-C")
                    .arg(&git_root)
                    .args([
                        "apply",
                        "--3way",
                        "--whitespace=nowarn",
                        &patch_path.to_string_lossy(),
                    ])
                    .output()
                    .context("applying remote diff.patch")?;
                if !apply.status.success() {
                    bail!(
                        "failed applying remote patch to {}: {}",
                        git_root.display(),
                        String::from_utf8_lossy(&apply.stderr).trim()
                    );
                }
            }
        }

        let untracked_root = staging.join("untracked");
        if untracked_root.is_dir() {
            files_changed += copy_tree_overwrite(&untracked_root, &git_root)?;
        }

        let branch = git_stdout(&git_root, &["rev-parse", "--abbrev-ref", "HEAD"]);
        Ok(WorkspacePullResult {
            applied_to: git_root.display().to_string(),
            branch,
            files_changed,
            patch_bytes,
        })
    })();

    let _ = fs::remove_dir_all(&staging);
    unpack_res
}

fn copy_tree_overwrite(src_dir: &Path, dst_dir: &Path) -> Result<usize> {
    let mut copied = 0usize;
    for entry in fs::read_dir(src_dir)? {
        let entry = entry?;
        let ft = entry.file_type()?;
        if ft.is_symlink() {
            continue;
        }
        let src_path = entry.path();
        let name = entry.file_name();
        let dst_path = dst_dir.join(&name);
        if ft.is_dir() {
            fs::create_dir_all(&dst_path)?;
            copied += copy_tree_overwrite(&src_path, &dst_path)?;
        } else if ft.is_file() {
            if let Some(parent) = dst_path.parent() {
                fs::create_dir_all(parent)?;
            }
            fs::copy(&src_path, &dst_path)?;
            copied += 1;
        }
    }
    Ok(copied)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(prefix: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!("wisp_ws_{prefix}_{}", ulid::Ulid::new()));
        fs::create_dir_all(&p).unwrap();
        p
    }

    #[test]
    fn blob_store_roundtrip_and_hash_validation() -> Result<()> {
        let dir = temp_dir("blobs");
        let store = BlobStore::open(dir.clone())?;
        let meta = store.put_bytes(b"hello wisp blake3")?;
        assert!(BlobStore::is_valid_hash(&meta.hash));
        assert!(store.has(&meta.hash));
        assert_eq!(store.read_bytes(&meta.hash)?, b"hello wisp blake3");
        assert!(store.blob_path("../etc/passwd").is_err());
        let _ = fs::remove_dir_all(&dir);
        Ok(())
    }

    #[test]
    fn isolation_requires_git_and_snapshots_detect_changes() -> Result<()> {
        let root = temp_dir("isolation");
        let project = root.join("plain");
        fs::create_dir_all(&project)?;
        assert!(create_session_worktree(&project, &root, "test", None).is_err());
        let blobs = BlobStore::open(root.join("blobs"))?;
        fs::write(project.join("a"), "One")?;
        let a = pack_workspace_delta(&project, &blobs, "local")?;
        assert_eq!(
            a.revision,
            pack_workspace_delta(&project, &blobs, "local")?.revision
        );
        fs::write(project.join("a"), "Two")?;
        assert_ne!(
            a.revision,
            pack_workspace_delta(&project, &blobs, "local")?.revision
        );
        assert!(sanitize_rel_path(Path::new(".git/config")).is_err());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&root, project.join("redirect"))?;
            assert!(write_new_entry(&project, Path::new("redirect/leak"), b"x").is_err());
            assert!(!root.join("leak").exists());
        }
        fs::remove_dir_all(root)?;
        Ok(())
    }

    #[test]
    fn git_delta_packs_and_materializes_worktree_with_uncommitted_and_untracked() -> Result<()> {
        let root = temp_dir("git");
        let repo = root.join("repo");
        let blobs = BlobStore::open(root.join("blobs"))?;
        fs::create_dir_all(&repo)?;

        // Initialize repo with one commit + .gitignore
        assert!(Command::new("git").arg("-C").arg(&repo).args(["init"]).status()?.success());
        assert!(Command::new("git").arg("-C").arg(&repo).args(["config", "user.email", "test@wisp.dev"]).status()?.success());
        assert!(Command::new("git").arg("-C").arg(&repo).args(["config", "--local", "commit.gpgsign", "false"]).status()?.success());
        assert!(Command::new("git").arg("-C").arg(&repo).args(["config", "user.name", "Wisp Test"]).status()?.success());
        fs::write(repo.join(".gitignore"), "ignored.log\n")?;
        fs::write(repo.join("app.rs"), "fn main() { println!(\"v1\"); }\n")?;
        assert!(Command::new("git").arg("-C").arg(&repo).args(["add", "."]).status()?.success());
        assert!(Command::new("git").arg("-C").arg(&repo).args(["commit", "-m", "initial"]).status()?.success());

        // Make uncommitted edit + add untracked file + add ignored file
        fs::write(repo.join("app.rs"), "fn main() { println!(\"v2_uncommitted\"); }\n")?;
        fs::write(repo.join("notes.txt"), "new untracked review note")?;
        fs::write(repo.join("ignored.log"), "secret build log")?;

        let delta = pack_workspace_delta(&repo, &blobs, "node_a")?;
        assert_eq!(delta.kind, "git_delta");
        assert!(delta.base_commit.is_some());

        // 1. Materialize with matching local repo -> creates isolated git worktree!
        let wt_dest = root.join("worktrees").join("review-1");
        let mat = materialize_workspace_delta(&blobs, &delta, &wt_dest, Some(&repo))?;
        assert_eq!(mat.mode, "git_worktree");
        let received = pack_workspace_delta(&wt_dest, &blobs, "other")?;
        assert_eq!(delta.revision, received.revision);
        assert_eq!(
            fs::read_to_string(wt_dest.join("app.rs"))?,
            "fn main() { println!(\"v2_uncommitted\"); }\n"
        );
        assert_eq!(
            fs::read_to_string(wt_dest.join("notes.txt"))?,
            "new untracked review note"
        );
        assert!(!wt_dest.join("ignored.log").exists(), "ignored files must not be transferred");

        // 2. Materialize without a local repo clone -> falls back to delta_bundle!
        let fallback_dest = root.join("fallback").join("review-2");
        let mat2 = materialize_workspace_delta(&blobs, &delta, &fallback_dest, None)?;
        assert_eq!(mat2.mode, "delta_bundle");
        assert!(fallback_dest.join("diff.patch").is_file());
        assert_eq!(
            fs::read_to_string(fallback_dest.join("untracked").join("notes.txt"))?,
            "new untracked review note"
        );

        let _ = Command::new("git")
            .arg("-C")
            .arg(&repo)
            .args(["worktree", "remove", "--force", &wt_dest.to_string_lossy()])
            .status();
        let _ = fs::remove_dir_all(&root);
        Ok(())
    }

    #[test]
    fn session_worktree_diff_revert_commit_and_pull_back() -> Result<()> {
        let root = temp_dir("workbench");
        let repo = root.join("repo");
        let data_dir = root.join("data");
        let blobs = BlobStore::open(data_dir.join("blobs"))?;
        fs::create_dir_all(&repo)?;

        assert!(Command::new("git").arg("-C").arg(&repo).args(["init"]).status()?.success());
        assert!(Command::new("git").arg("-C").arg(&repo).args(["config", "user.email", "test@wisp.dev"]).status()?.success());
        assert!(Command::new("git").arg("-C").arg(&repo).args(["config", "--local", "commit.gpgsign", "false"]).status()?.success());
        assert!(Command::new("git").arg("-C").arg(&repo).args(["config", "user.name", "Wisp Test"]).status()?.success());
        fs::write(repo.join("lib.rs"), "pub fn ver() -> u32 { 1 }\n")?;
        assert!(Command::new("git").arg("-C").arg(&repo).args(["add", "."]).status()?.success());
        assert!(Command::new("git").arg("-C").arg(&repo).args(["commit", "-m", "init"]).status()?.success());

        // 1. Create isolated per-session worktree
        let wt = create_session_worktree(&repo, &data_dir, "ses_wt_test", Some("feat/wt-test"))?;
        assert!(wt.is_dir());
        assert_ne!(fs::canonicalize(&wt)?, fs::canonicalize(&repo)?);

        // 2. Edit + add untracked file inside isolated worktree -> main repo stays untouched!
        fs::write(wt.join("lib.rs"), "pub fn ver() -> u32 { 2 }\n")?;
        fs::write(wt.join("scratch.txt"), "discard me\n")?;
        fs::write(wt.join("feature.rs"), "pub fn hello() -> &'static str { \"hi\" }\n")?;
        assert_eq!(fs::read_to_string(repo.join("lib.rs"))?, "pub fn ver() -> u32 { 1 }\n");

        // 3. Inspect live diff
        let status = inspect_workspace_diff(&wt)?;
        assert!(status.is_git);
        assert_eq!(status.branch.as_deref(), Some("feat/wt-test"));
        assert_eq!(status.files.len(), 3);
        assert!(status.diff.contains("+pub fn ver() -> u32 { 2 }"));
        assert!(status.diff.contains("+pub fn hello()"));

        // 4. Revert single untracked file cleanly
        revert_workspace_changes(&wt, Some("scratch.txt"))?;
        assert!(!wt.join("scratch.txt").exists());
        assert!(revert_workspace_changes(&wt, Some("../outside")).is_err());

        // 5. Pack delta & pull changes directly back into base repo (simulating @server-1 -> @laptop pull-back!)
        let delta = pack_workspace_delta(&wt, &blobs, "server-1")?;
        let archive_bytes = blobs.read_bytes(&delta.blob_hash)?;
        let pull_res = apply_delta_to_workspace(&repo, &archive_bytes)?;
        assert!(pull_res.files_changed >= 2);
        assert_eq!(fs::read_to_string(repo.join("lib.rs"))?, "pub fn ver() -> u32 { 2 }\n");
        assert!(repo.join("feature.rs").is_file());

        // 6. Commit inside worktree
        let committed = commit_workspace_changes(&wt, "feat: bump version", &[])?;
        assert!(!committed.commit_hash.is_empty());
        let after = inspect_workspace_diff(&wt)?;
        assert!(after.files.is_empty(), "worktree should be clean after commit");

        // 7. Branch scope still shows committed branch diff against base branch!
        let branch_diff = inspect_workspace_diff_scoped(&wt, "branch")?;
        assert_eq!(branch_diff.scope.as_deref(), Some("branch"));
        assert!(
            branch_diff.files.iter().any(|f| f.path == "lib.rs"),
            "branch diff should include committed lib.rs change"
        );
        assert!(branch_diff.diff.contains("+pub fn ver() -> u32 { 2 }"));

        // 8. List workspace files with fuzzy query
        let listing = list_workspace_files(&wt, Some("feat"))?;
        assert!(listing.files.iter().any(|p| p == "feature.rs"));
        assert!(!listing.files.iter().any(|p| p == "lib.rs"));

        let _ = Command::new("git")
            .arg("-C")
            .arg(&repo)
            .args(["worktree", "remove", "--force", &wt.to_string_lossy()])
            .status();
        let _ = fs::remove_dir_all(&root);
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn pack_workspace_skips_symlinks_outside_workspace() -> Result<()> {
        let root = std::env::temp_dir().join(format!(
            "wisp_ws_sym_{}",
            ulid::Ulid::new().to_string().to_lowercase()
        ));
        let ws = root.join("ws");
        let secret = root.join("outside_secret.txt");
        let dest = root.join("dest");
        fs::create_dir_all(&ws)?;
        fs::write(&secret, "TOP_SECRET_DATA")?;
        fs::write(ws.join("normal.txt"), "hello")?;
        std::os::unix::fs::symlink(&secret, ws.join("escape_link.txt"))?;

        let blobs = BlobStore::open(root.join("blobs"))?;
        let delta = pack_workspace_delta(&ws, &blobs, "node-a")?;
        let mat = materialize_workspace_delta(&blobs, &delta, &dest, None)?;
        assert!(mat.path.join("normal.txt").is_file());
        assert!(!mat.path.join("escape_link.txt").exists());

        let _ = fs::remove_dir_all(&root);
        Ok(())
    }

    #[test]
    fn oversized_gzip_archive_is_rejected() -> Result<()> {
        let root = std::env::temp_dir().join(format!(
            "wisp_ws_bomb_{}",
            ulid::Ulid::new().to_string().to_lowercase()
        ));
        let repo = root.join("repo");
        fs::create_dir_all(&repo)?;

        // Build a valid tar.gz containing a 130 MB entry (exceeding MAX_DECOMPRESSED_ARCHIVE_BYTES = 128 MB)
        let gz = GzEncoder::new(Vec::new(), Compression::fast());
        let mut tar_builder = tar::Builder::new(gz);
        let entry_size = (MAX_DECOMPRESSED_ARCHIVE_BYTES as usize) + 2 * 1024 * 1024;
        let mut header = tar::Header::new_gnu();
        header.set_size(entry_size as u64);
        header.set_mode(0o644);
        header.set_cksum();
        tar_builder.append_data(
            &mut header,
            "files/bomb.bin",
            std::io::repeat(b'A').take(entry_size as u64),
        )?;
        let gz = tar_builder.into_inner()?;
        let bomb_bytes = gz.finish()?;
        assert!(bomb_bytes.len() < 1024 * 1024, "repeated data should compress tightly");

        let res = apply_delta_to_workspace(&repo, &bomb_bytes);
        assert!(res.is_err(), "oversized decompressed archive must be rejected");
        let msg = res.unwrap_err().to_string();
        assert!(
            msg.contains("size limit") || msg.contains("128 MB") || msg.contains("exceeds"),
            "unexpected error message: {msg}"
        );

        let _ = fs::remove_dir_all(&root);
        Ok(())
    }
}
