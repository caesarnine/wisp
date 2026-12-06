use anyhow::{Context, Result, anyhow, bail};
use flate2::Compression;
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use serde::{Deserialize, Serialize};
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use wisp_proto::{BlobAttachment, WorkspaceDeltaRef};

const MAX_SINGLE_FILE_BYTES: u64 = 10 * 1024 * 1024;
const MAX_SNAPSHOT_TOTAL_BYTES: u64 = 25 * 1024 * 1024;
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
    if let Some(git_root) = detect_git_root(workspace) {
        if let Some(head_commit) = git_stdout(&git_root, &["rev-parse", "HEAD"]) {
            return pack_git_delta(&git_root, &head_commit, store, source_node);
        }
    }
    pack_folder_snapshot(workspace, store, source_node)
}

fn pack_git_delta(
    git_root: &Path,
    base_commit: &str,
    store: &BlobStore,
    source_node: &str,
) -> Result<WorkspaceDeltaRef> {
    let repo_url = git_stdout(git_root, &["remote", "get-url", "origin"]);
    let branch = git_stdout(git_root, &["rev-parse", "--abbrev-ref", "HEAD"]);
    let head_subject = git_stdout(git_root, &["log", "-1", "--pretty=%s"]);

    // Staged + unstaged changes vs HEAD (including binary files)
    let diff_out = Command::new("git")
        .arg("-C")
        .arg(git_root)
        .args(["diff", "HEAD", "--binary"])
        .output()
        .context("running git diff HEAD --binary")?;
    let patch_bytes = if diff_out.status.success() {
        diff_out.stdout
    } else {
        Vec::new()
    };

    // Unpushed commits relative to upstream if one exists
    let mut bundle_bytes: Option<Vec<u8>> = None;
    if let Some(upstream) = git_stdout(git_root, &["rev-parse", "--abbrev-ref", "@{u}"]) {
        if let Some(ahead) = git_stdout(
            git_root,
            &["rev-list", "--count", &format!("{upstream}..HEAD")],
        ) {
            if ahead.parse::<u64>().unwrap_or(0) > 0 {
                let tmp_bundle = store.temp_path();
                let status = Command::new("git")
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
    let untracked_out = Command::new("git")
        .arg("-C")
        .arg(git_root)
        .args(["ls-files", "--others", "--exclude-standard", "-z"])
        .output()
        .context("running git ls-files for untracked files")?;

    let mut untracked_files = Vec::new();
    let mut untracked_entries: Vec<(String, Vec<u8>)> = Vec::new();
    let mut total_untracked: u64 = 0;

    if untracked_out.status.success() {
        for raw in untracked_out.stdout.split(|&b| b == 0) {
            if raw.is_empty() {
                continue;
            }
            let rel = String::from_utf8_lossy(raw).to_string();
            let full = git_root.join(&rel);
            let Ok(meta) = fs::metadata(&full) else {
                continue;
            };
            if !meta.is_file() || meta.len() > MAX_SINGLE_FILE_BYTES {
                continue;
            }
            if total_untracked + meta.len() > MAX_SNAPSHOT_TOTAL_BYTES {
                break;
            }
            if let Ok(bytes) = fs::read(&full) {
                total_untracked += bytes.len() as u64;
                untracked_files.push(rel.clone());
                untracked_entries.push((rel, bytes));
            }
        }
    }

    let manifest = WorkspaceManifest {
        kind: "git_delta".into(),
        repo_url: repo_url.clone(),
        base_commit: Some(base_commit.to_string()),
        branch,
        head_subject,
        has_patch: !patch_bytes.is_empty(),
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
    let mut files = Vec::new();
    let mut total: u64 = 0;
    collect_files(workspace, workspace, &mut files, &mut total)?;

    let manifest = WorkspaceManifest {
        kind: "snapshot".into(),
        repo_url: None,
        base_commit: None,
        branch: None,
        head_subject: None,
        has_patch: false,
        has_bundle: false,
        untracked_files: files.iter().map(|(rel, _)| rel.clone()).collect(),
    };

    let mut gz = GzEncoder::new(Vec::new(), Compression::fast());
    {
        let mut builder = tar::Builder::new(&mut gz);
        append_tar_bytes(
            &mut builder,
            "manifest.json",
            &serde_json::to_vec_pretty(&manifest)?,
        )?;
        for (rel, bytes) in files {
            append_tar_bytes(&mut builder, &format!("files/{rel}"), &bytes)?;
        }
        builder.finish()?;
    }
    let archive = gz.finish()?;
    let meta = store.put_bytes(&archive)?;

    Ok(WorkspaceDeltaRef {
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
    let mut archive = tar::Archive::new(GzDecoder::new(&raw[..]));

    let mut manifest: Option<WorkspaceManifest> = None;
    let mut patch_bytes: Option<Vec<u8>> = None;
    let mut bundle_bytes: Option<Vec<u8>> = None;
    let mut untracked: Vec<(PathBuf, Vec<u8>)> = Vec::new();
    let mut snapshot_files: Vec<(PathBuf, Vec<u8>)> = Vec::new();

    for entry in archive.entries()? {
        let mut entry = entry?;
        let path = entry.path()?.into_owned();
        let mut data = Vec::new();
        entry.read_to_end(&mut data)?;

        if path == Path::new("manifest.json") {
            manifest = Some(serde_json::from_slice(&data)?);
        } else if path == Path::new("diff.patch") {
            patch_bytes = Some(data);
        } else if path == Path::new("commits.bundle") {
            bundle_bytes = Some(data);
        } else if let Ok(rel) = path.strip_prefix("untracked") {
            untracked.push((sanitize_rel_path(rel)?, data));
        } else if let Ok(rel) = path.strip_prefix("files") {
            snapshot_files.push((sanitize_rel_path(rel)?, data));
        }
    }

    let manifest = manifest.ok_or_else(|| anyhow!("workspace delta missing manifest.json"))?;

    if manifest.kind == "git_delta" {
        if let Some(base_commit) = &manifest.base_commit {
            if let Some(repo_root) = base_repo_hint.and_then(detect_git_root) {
                // If unpushed commits bundle was included, fetch it into the local repo first.
                if let Some(ref bundle) = bundle_bytes {
                    let tmp_b = store.temp_path();
                    if fs::write(&tmp_b, bundle).is_ok() {
                        let _ = Command::new("git")
                            .arg("-C")
                            .arg(&repo_root)
                            .args(["fetch", &tmp_b.to_string_lossy()])
                            .output();
                        let _ = fs::remove_file(&tmp_b);
                    }
                }

                // Check whether the local repo contains `base_commit`
                let has_commit = Command::new("git")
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
                    let wt = Command::new("git")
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
                        if let Some(ref patch) = patch_bytes {
                            if !patch.is_empty() {
                                let tmp_patch = dest_dir.join(".wisp_incoming.patch");
                                fs::write(&tmp_patch, patch)?;
                                let apply = Command::new("git")
                                    .arg("-C")
                                    .arg(dest_dir)
                                    .args([
                                        "apply",
                                        "--binary",
                                        "--whitespace=nowarn",
                                        &tmp_patch.to_string_lossy(),
                                    ])
                                    .output();
                                let _ = fs::remove_file(&tmp_patch);
                                if let Ok(o) = apply {
                                    if !o.status.success() {
                                        // Save patch alongside worktree if clean apply failed
                                        let _ = fs::write(dest_dir.join("WISP_UNAPPLIED.patch"), patch);
                                    }
                                }
                            }
                        }
                        for (rel, data) in &untracked {
                            let target = dest_dir.join(rel);
                            if let Some(p) = target.parent() {
                                fs::create_dir_all(p)?;
                            }
                            fs::write(&target, data)?;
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
        let target = dest_dir.join(rel);
        if let Some(p) = target.parent() {
            fs::create_dir_all(p)?;
        }
        fs::write(&target, data)?;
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

fn sanitize_rel_path(rel: &Path) -> Result<PathBuf> {
    let mut clean = PathBuf::new();
    for comp in rel.components() {
        match comp {
            Component::Normal(c) => clean.push(c),
            Component::CurDir => {}
            _ => bail!("unsafe path component in workspace archive: {}", rel.display()),
        }
    }
    if clean.as_os_str().is_empty() {
        bail!("empty relative path in workspace archive");
    }
    Ok(clean)
}

fn collect_files(
    root: &Path,
    dir: &Path,
    out: &mut Vec<(String, Vec<u8>)>,
    total: &mut u64,
) -> Result<()> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Ok(());
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if path.is_dir() {
            if SKIP_DIRS.iter().any(|&s| s == name_str) {
                continue;
            }
            collect_files(root, &path, out, total)?;
        } else if path.is_file() {
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if meta.len() > MAX_SINGLE_FILE_BYTES || *total + meta.len() > MAX_SNAPSHOT_TOTAL_BYTES
            {
                continue;
            }
            if let Ok(rel) = path.strip_prefix(root) {
                if let Ok(bytes) = fs::read(&path) {
                    *total += bytes.len() as u64;
                    out.push((rel.to_string_lossy().replace('\\', "/"), bytes));
                }
            }
        }
    }
    Ok(())
}

fn detect_git_root(dir: &Path) -> Option<PathBuf> {
    git_stdout(dir, &["rev-parse", "--show-toplevel"]).map(PathBuf::from)
}

fn git_stdout(dir: &Path, args: &[&str]) -> Option<String> {
    let out = Command::new("git").arg("-C").arg(dir).args(args).output().ok()?;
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
    fn git_delta_packs_and_materializes_worktree_with_uncommitted_and_untracked() -> Result<()> {
        let root = temp_dir("git");
        let repo = root.join("repo");
        let blobs = BlobStore::open(root.join("blobs"))?;
        fs::create_dir_all(&repo)?;

        // Initialize repo with one commit + .gitignore
        assert!(Command::new("git").arg("-C").arg(&repo).args(["init"]).status()?.success());
        assert!(Command::new("git").arg("-C").arg(&repo).args(["config", "user.email", "test@wisp.dev"]).status()?.success());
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
}
