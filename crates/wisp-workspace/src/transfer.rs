//! A selective handoff is a literal file list at a verified revision. Never
//! implicitly send other untracked files, a commit bundle or an entire folder.
use super::*;
use std::collections::HashSet;
use wisp_proto::work::GitScope;

pub(super) fn folder_files(root: &Path) -> Result<Vec<(String, Vec<u8>, bool)>> {
    let mut files = Vec::new();
    let mut total = 0;
    collect_files(root, root, &mut files, &mut total)?;
    files.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(files)
}

fn plain_folder(root: &Path) -> Result<bool> {
    if root.ancestors().any(|a| a.join(".git").exists()) || detect_git_root(root).is_some() {
        if !changes::is_root(root) {
            bail!("Choose the Git checkout root to transfer this folder.");
        }
        return Ok(false);
    }
    Ok(true)
}

fn folder_stamp(files: &[(String, Vec<u8>, bool)]) -> String {
    let mut hash = blake3::Hasher::new();
    for (rel, data, executable) in files {
        hash.update(blake3::hash(rel.as_bytes()).as_bytes());
        hash.update(blake3::hash(data).as_bytes());
        hash.update(&[u8::from(*executable)]);
    }
    hash.finalize().to_hex().to_string()
}

pub fn list(root: &Path) -> Result<serde_json::Value> {
    use serde_json::json;
    if plain_folder(root)? {
        let files = folder_files(root)?;
        return Ok(json!({
            "is_git":false,"stamp":folder_stamp(&files),
            "files":files.iter().map(|f|json!({"path":f.0,"bytes":f.1.len(),"untracked":true})).collect::<Vec<_>>()
        }));
    }
    let summary = changes::inspect(root, GitScope::Working, None)?;
    Ok(
        json!({"is_git":true,"stamp":summary.stamp,"head":summary.head,"branch":summary.branch,
        "files":summary.files,"warning":summary.warning}),
    )
}

pub fn pack_selection(
    root: &Path,
    store: &BlobStore,
    source: &str,
    stamp: &str,
    paths: &[String],
) -> Result<WorkspaceDeltaRef> {
    if plain_folder(root)? {
        let mut files = folder_files(root)?;
        if folder_stamp(&files) != stamp {
            bail!("The folder changed. Review the files again.");
        }
        let wanted = paths.iter().collect::<HashSet<_>>();
        files.retain(|f| wanted.contains(&f.0));
        if files.len() != paths.len() || files.is_empty() {
            bail!("Select regular files in this folder.");
        }
        return pack_snapshot_entries(files, store, source);
    }
    let current = changes::inspect(root, GitScope::Working, None)?;
    current.verify(stamp)?;
    let head = current
        .head
        .context("Commit a base revision before transferring this checkout.")?;
    let mut missing = paths.iter().collect::<HashSet<_>>();
    if missing.len() != paths.len() || paths.iter().map(|p| p.len() + 1).sum::<usize>() > 96 * 1024
    {
        bail!("Choose a smaller set of distinct files.");
    }
    for file in current.files {
        missing.remove(&file.path);
    }
    if !missing.is_empty() {
        bail!("Select only paths in the current list of changes.");
    }
    let delta = pack_git_delta(root, &head, store, source, Some(paths))?;
    changes::inspect(root, GitScope::Working, None)?.verify(stamp)?;
    Ok(delta)
}

pub(super) fn diff(
    root: &Path,
    base: &str,
    selection: Option<&[String]>,
    index: bool,
) -> Result<Vec<u8>> {
    if selection == Some(&[]) {
        return Ok(vec![]);
    }
    let mut command = checkout_command("git");
    command.current_dir(root).args([
        "--literal-pathspecs",
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        "--full-index",
        "--binary",
        "--no-color",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        "--unified=3",
        "--diff-algorithm=myers",
    ]);
    if index {
        command.arg("--cached");
    }
    let result = command
        .arg(base)
        .arg("--")
        .args(selection.unwrap_or_default())
        .output()
        .context("Reading Git changes for handoff")?;
    if !result.status.success() {
        bail!(
            "Could not read Git changes. {}",
            String::from_utf8_lossy(&result.stderr)
        );
    }
    Ok(result.stdout)
}

pub(super) fn read_new_file(root: &Path, rel: &str) -> Result<(Vec<u8>, bool)> {
    let file = open_regular_file(root, rel)?;
    let meta = file.metadata()?;
    if !meta.is_file() || meta.len() > MAX_SINGLE_FILE_BYTES {
        bail!("Cannot transfer {rel}. Select a regular file up to 10 MiB.");
    }
    let mut bytes = Vec::new();
    file.take(MAX_SINGLE_FILE_BYTES + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 != meta.len() {
        bail!("{rel} changed while preparing the handoff.");
    }
    #[cfg(unix)]
    let executable = {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    };
    #[cfg(not(unix))]
    let executable = false;
    Ok((bytes, executable))
}

/// Only for a new, private worktree before an agent or user has access.
pub fn remove_incomplete(root: &Path, dest: &Path) {
    let _ = checkout_command("git")
        .current_dir(root)
        .args(["worktree", "remove", "--force", "--"])
        .arg(dest)
        .output();
}

pub(super) fn apply(store: &BlobStore, root: &Path, bytes: &[u8], index: bool) -> Result<()> {
    let path = store.temp_path();
    fs::write(&path, bytes)?;
    let mut cmd = checkout_command("git");
    cmd.current_dir(root)
        .args(["apply", "--binary", "--whitespace=nowarn"]);
    if index {
        // The working tree is already exactly HEAD + diff.patch. Restore
        // the independent staged version, including new and deleted paths.
        cmd.arg("--cached");
    }
    let result = cmd.arg(&path).output();
    let _ = fs::remove_file(&path);
    let out = result.context("Applying workspace patch")?;
    if !out.status.success() {
        bail!(
            "Could not apply {} patch. {}",
            if index { "staged" } else { "workspace" },
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }
    Ok(())
}

/// Read a locally prepared manifest for the confirmation screen.
pub fn manifest(store: &BlobStore, delta: &WorkspaceDeltaRef) -> Result<WorkspaceManifest> {
    let raw = File::open(store.blob_path(&delta.blob_hash)?)?;
    let mut archive = tar::Archive::new(GzDecoder::new(raw).take(4 * 1024 * 1024));
    let entry = archive
        .entries()?
        .next()
        .context("Missing transfer manifest")??;
    if entry.path()?.as_ref() != Path::new("manifest.json") {
        bail!("Missing transfer manifest");
    }
    Ok(serde_json::from_reader(entry)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn git(root: &Path, args: &[&str]) -> Result<String> {
        let out = Command::new("git").current_dir(root).args(args).output()?;
        anyhow::ensure!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        Ok(String::from_utf8(out.stdout)?)
    }

    #[test]
    fn selective_patch_preserves_index_and_only_selected_paths() -> Result<()> {
        let dir = std::env::temp_dir().join(format!("wisp-select-{}", ulid::Ulid::new()));
        let repo = dir.join("src");
        fs::create_dir_all(&repo)?;
        let repo = repo.canonicalize()?;
        let blobs = BlobStore::open(dir.join("blobs"))?;
        git(&repo, &["init", "-q"])?;
        git(&repo, &["config", "user.name", "Test"])?;
        git(&repo, &["config", "user.email", "test@wisp.test"])?;
        git(&repo, &["config", "commit.gpgsign", "false"])?;
        git(
            &repo,
            &[
                "remote",
                "add",
                "origin",
                "https://user:private@example.invalid/path.git",
            ],
        )?;
        for name in ["app", "app*", "index only", "removed", "keep", "secret"] {
            fs::write(repo.join(name), "one\n")?;
        }
        git(&repo, &["add", "."])?;
        git(&repo, &["commit", "-qm", "base"])?;
        fs::write(repo.join("app*"), "two\n")?;
        fs::write(repo.join("index only"), "index\n")?;
        fs::write(repo.join("added"), [0u8, 2, 3])?;
        fs::remove_file(repo.join("removed"))?;
        git(&repo, &["add", "-A"])?;
        fs::write(repo.join("app*"), "three\n")?;
        fs::write(repo.join("app"), "not selected\n")?;
        fs::write(repo.join("index only"), "one\n")?;
        fs::write(repo.join("secret"), "not selected\n")?;
        fs::write(repo.join("private.txt"), "not selected\n")?;
        fs::write(repo.join("run.sh"), "exit 0\n")?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(repo.join("run.sh"), fs::Permissions::from_mode(0o755))?;
        }

        let info = changes::inspect(&repo, GitScope::Working, None)?;
        let selected = ["app*", "index only", "added", "removed", "run.sh"].map(String::from);
        let pack = |paths: &[String]| pack_selection(&repo, &blobs, "source", &info.stamp, paths);
        let delta = pack(&selected)?;
        assert!(delta.has_index && !delta.has_bundle);
        assert!(!serde_json::to_string(&delta)?.contains("private"));
        let dest = dir.join("dst");
        materialize_workspace_delta(&blobs, &delta, &dest, Some(&repo))?;
        assert_eq!(
            pack_workspace_delta(&dest, &blobs, "receiver")?.revision,
            delta.revision
        );
        assert_eq!(git(&dest, &["show", ":app*"])?, "two\n");
        assert_eq!(fs::read_to_string(dest.join("app*"))?, "three\n");
        assert_eq!(git(&dest, &["show", ":index only"])?, "index\n");
        assert_eq!(git(&dest, &["show", ":added"])?.as_bytes(), [0, 2, 3]);
        assert!(!dest.join("removed").exists());
        assert!(!dest.join("private.txt").exists());
        assert_eq!(fs::read_to_string(dest.join("secret"))?, "one\n");
        assert_eq!(fs::read_to_string(dest.join("app"))?, "one\n");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert!(dest.join("run.sh").metadata()?.permissions().mode() & 0o100 != 0);
        }
        let clean = pack(&[])?;
        assert!(!clean.has_index && !clean.has_bundle);
        let other = dir.join("clean");
        materialize_workspace_delta(&blobs, &clean, &other, Some(&repo))?;
        assert!(git(&other, &["status", "--porcelain"])?.is_empty());
        assert!(pack(&["keep".into()]).is_err());
        assert!(pack(&["../private.txt".into()]).is_err());
        assert!(pack(&[":(all)".into()]).is_err());
        git(&repo, &["add", "secret"])?;
        assert!(
            pack(&selected).is_err(),
            "a staging change must invalidate confirmation"
        );
        fs::remove_dir_all(dir)?;
        Ok(())
    }
}
