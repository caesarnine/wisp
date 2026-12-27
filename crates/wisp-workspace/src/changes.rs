//! Checkout-scoped Git operations. The caller supplies the canonical root.
//! A file action always selects a literal path from the current change list.
//! All mutations are bound to a snapshot taken before confirmation.
use super::*;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::io::{BufRead, BufReader};
use std::process::{Output, Stdio};
use wisp_proto::work::{GitChange, GitScope};

mod outgoing;
mod review;
pub use outgoing::outgoing;
pub use review::review_lines;

const MAX_FILES: usize = 16_000;
const MAX_HASH_BYTES: u64 = 1024 * 1024 * 1024;
const CONFLICT: &str = "Resolve merge conflicts before committing or transferring changes.";
const PAGE_BYTES: usize = 160 * 1024;

fn git_command(root: &Path, args: &[&str]) -> Command {
    let mut cmd = checkout_command("git");
    cmd.current_dir(root)
        .env("GIT_LITERAL_PATHSPECS", "1")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .stdin(Stdio::null())
        .args(args);
    cmd
}

fn run(root: &Path, args: &[&str]) -> Result<Output> {
    git_command(root, args)
        .output()
        .context("Git is unavailable on this machine")
}

fn checked(output: Output) -> Result<Vec<u8>> {
    if !output.status.success() {
        let reason = String::from_utf8_lossy(&output.stderr);
        let reason = if reason.trim().is_empty() {
            String::from_utf8_lossy(&output.stdout)
        } else {
            reason
        };
        // Avoid returning an authenticated remote URL in an error.
        let summary = reason
            .split_whitespace()
            .map(|word| {
                if word.contains("://") && word.contains('@') {
                    "[remote]"
                } else {
                    word
                }
            })
            .collect::<Vec<_>>()
            .join(" ");
        bail!(
            "{}",
            if summary.is_empty() {
                format!("Command failed ({})", output.status)
            } else {
                summary.chars().take(1800).collect()
            }
        );
    }
    Ok(output.stdout)
}

fn git(root: &Path, args: &[&str]) -> Result<String> {
    Ok(String::from_utf8(checked(run(root, args)?)?)?
        .trim_end_matches(['\r', '\n'])
        .to_owned())
}

pub fn is_root(root: &Path) -> bool {
    git(root, &["rev-parse", "--show-toplevel"])
        .ok()
        .and_then(|dir| Path::new(&dir).canonicalize().ok())
        .is_some_and(|dir| dir == root)
}

fn ensure_root(root: &Path) -> Result<()> {
    if !is_root(root) {
        bail!("Attach the repository root for Git actions. This folder is not a checkout root.");
    }
    Ok(())
}

// Git keeps operation markers in the worktree's private Git directory.
// For linked checkouts .git is a file. Never inspect the parent clone's
// merge state or infer it from a detached HEAD.
fn pending_operation(root: &Path) -> Result<(Option<&'static str>, Vec<String>)> {
    let mut git_dir = root.join(".git");
    if !git_dir.is_dir() {
        git_dir = PathBuf::from(git(root, &["rev-parse", "--absolute-git-dir"])?);
    }
    for (marker, name) in [
        ("rebase-merge", "Rebase"),
        ("rebase-apply/applying", "Patch application"),
        ("rebase-apply", "Rebase"),
        ("MERGE_HEAD", "Merge"),
        ("CHERRY_PICK_HEAD", "Cherry-pick"),
        ("REVERT_HEAD", "Revert"),
        ("sequencer", "Commit sequence"),
    ] {
        let state = git_dir.join(marker);
        if !state.try_exists()? {
            continue;
        }
        let mut parents = vec![];
        if marker == "MERGE_HEAD" {
            // Record the actual incoming commit(s), including octopus merges.
            let meta = fs::symlink_metadata(&state)?;
            if meta.is_file() && meta.len() <= 4096 {
                let data = fs::read_to_string(state)?;
                if data.lines().all(|id| {
                    matches!(id.len(), 40 | 64) && id.bytes().all(|b| b.is_ascii_hexdigit())
                }) {
                    parents.extend(data.lines().map(str::to_owned));
                }
            }
        }
        return Ok((Some(name), parents));
    }
    Ok((None, vec![]))
}

fn safe_path(path: &str) -> Result<()> {
    if path.is_empty()
        || path.len() > 4096
        || path.contains('\0')
        || path
            .split('/')
            .any(|p| p.is_empty() || p == "." || p == ".." || p.eq_ignore_ascii_case(".git"))
        || !Path::new(path)
            .components()
            .all(|c| matches!(c, Component::Normal(_)))
    {
        bail!("Unsupported file path in checkout");
    }
    Ok(())
}

#[derive(Clone, Debug, Serialize)]
pub struct Remote {
    pub name: String,
    pub fetch: String,
    pub push: String,
}

pub(super) fn display_url(url: &str) -> String {
    let url = url.split(['?', '#']).next().unwrap_or("");
    match url.split_once("://") {
        Some((scheme, rest)) => format!("{scheme}://{}", rest.rsplit('@').next().unwrap_or("")),
        None => url.rsplit('@').next().unwrap_or("").into(),
    }
}

fn remotes(raw: &str) -> Vec<Remote> {
    let mut items = BTreeMap::new();
    for line in raw.lines() {
        let Some((name, url)) = line.split_once('\t') else {
            continue;
        };
        if name.starts_with('-') || name.is_empty() {
            continue;
        }
        let entry = items.entry(name.to_owned()).or_insert_with(|| Remote {
            name: name.to_owned(),
            fetch: String::new(),
            push: String::new(),
        });
        if let Some(value) = url.strip_suffix(" (push)") {
            // Multiple push URLs can publish to unintended destinations.
            if entry.push.is_empty() {
                entry.push = display_url(value);
            } else {
                entry.push = "Multiple destinations".into();
            }
        } else if let Some(value) = url.strip_suffix(" (fetch)") {
            entry.fetch = display_url(value);
        }
    }
    items.into_values().collect()
}

#[derive(Default, Clone, Debug, Serialize)]
pub struct ChangeFile {
    pub path: String,
    pub status: String,
    pub staged: bool,
    pub unstaged: bool,
    pub untracked: bool,
    pub conflict: bool,
    pub binary: bool,
    pub insertions: u32,
    pub deletions: u32,
    pub version: String,
    pub bytes: u64,
    #[serde(skip)]
    raw: String,
}

#[derive(Debug, Serialize)]
pub struct Summary {
    pub scope: GitScope,
    pub branch: Option<String>,
    pub head: Option<String>,
    pub upstream: Option<String>,
    pub remotes: Vec<Remote>,
    pub branches: Vec<String>,
    pub base: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub files: Vec<ChangeFile>,
    // Content of the working tree, independent of local staging state.
    pub revision: Option<String>,
    // Includes index, branch and remote configuration for confirmation.
    pub stamp: String,
    pub warning: Option<String>,
    pub operation: Option<&'static str>,
    pub merge_heads: Vec<String>,
    #[serde(skip)]
    pub target: String,
}

fn fields(bytes: &[u8]) -> Result<Vec<&str>> {
    Ok(std::str::from_utf8(bytes)
        .context("This checkout contains non-UTF-8 paths. Use the terminal to inspect them.")?
        .split_terminator('\0')
        .collect())
}

fn parse_changes(bytes: &[u8]) -> Result<BTreeMap<String, ChangeFile>> {
    let mut map = BTreeMap::new();
    let mut parts = fields(bytes)?.into_iter();
    while let Some(field) = parts.next() {
        if field.starts_with(':') {
            let path = parts.next().context("Incomplete Git diff")?;
            safe_path(path)?;
            let status = match field.split_whitespace().last() {
                Some("A") => "added",
                Some("D") => "deleted",
                Some("U") => "conflict",
                Some("T") => "type changed",
                _ => "modified",
            };
            map.insert(
                path.to_owned(),
                ChangeFile {
                    path: path.into(),
                    status: status.into(),
                    raw: field.into(),
                    ..Default::default()
                },
            );
        } else {
            let mut values = field.splitn(3, '\t');
            let added = values.next().context("Incomplete additions")?;
            let removed = values.next().context("Incomplete deletions")?;
            let path = values.next().context("Incomplete diff path")?;
            if let Some(file) = map.get_mut(path) {
                file.binary = added == "-";
                file.insertions = added.parse().unwrap_or_default();
                file.deletions = removed.parse().unwrap_or_default();
            }
        }
    }
    Ok(map)
}

fn safe_metadata(root: &Path, path: &str) -> Result<Option<fs::Metadata>> {
    let file = root.join(path);
    let parent = file.parent().context("File has no parent")?;
    match parent.canonicalize() {
        Ok(dir) if dir != parent => bail!("A parent directory changed. Reopen the checkout."),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
        _ => {}
    }
    match fs::symlink_metadata(file) {
        Ok(meta) => Ok(Some(meta)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}

fn hash_content(root: &Path, file: &mut ChangeFile, budget: &mut u64, staged: bool) -> Result<()> {
    let mut hash = blake3::Hasher::new();
    hash.update(file.path.as_bytes());
    hash.update(&[0]);
    // Raw header includes old/new mode and object identities. Git may
    // substitute a known object ID for the all-zero working-tree object
    // when staged, which does not change what the reader sees.
    let header = file
        .raw
        .split_whitespace()
        .take(if staged { 5 } else { 3 })
        .collect::<Vec<_>>()
        .join(" ");
    hash.update(header.as_bytes());
    if !staged {
        if let Some(meta) = safe_metadata(root, &file.path)? {
            file.bytes = meta.len();
            if meta.file_type().is_symlink() {
                hash.update(
                    fs::read_link(root.join(&file.path))?
                        .as_os_str()
                        .as_encoded_bytes(),
                );
            } else if meta.is_file() {
                *budget = budget.checked_sub(meta.len()).context(
                    "More than 1 GiB of changes. Narrow the checkout to verify this revision.",
                )?;
                let mut handle = open_regular_file(root, &file.path)?;
                let mut remaining = meta.len();
                let mut buf = [0u8; 64 * 1024];
                let (mut lines, mut last) = (0u32, None);
                loop {
                    let n = handle.read(&mut buf)?;
                    if n == 0 {
                        break;
                    }
                    remaining = remaining
                        .checked_sub(n as u64)
                        .context("File grew during review. Refresh Changes.")?;
                    hash.update(&buf[..n]);
                    if file.untracked {
                        file.binary |= buf[..n].contains(&0);
                        lines += buf[..n].iter().filter(|&&c| c == b'\n').count() as u32;
                        last = Some(buf[n - 1]);
                    }
                }
                let after = handle.metadata()?;
                if remaining != 0
                    || after.len() != meta.len()
                    || after.modified().ok() != meta.modified().ok()
                {
                    bail!("File changed during review. Refresh Changes.");
                }
                #[cfg(unix)]
                {
                    use std::os::unix::fs::MetadataExt;
                    if (meta.dev(), meta.ino(), meta.mode())
                        != (after.dev(), after.ino(), after.mode())
                    {
                        bail!("File replaced during review. Refresh Changes.");
                    }
                }
                if file.untracked && !file.binary {
                    file.insertions = lines + u32::from(last.is_some_and(|c| c != b'\n'));
                }
            } else {
                bail!("Submodules and special files require manual verification");
            }
        } else {
            hash.update(b"deleted");
        }
    }
    file.version = hash.finalize().to_hex().to_string();
    Ok(())
}

fn raw(root: &Path, target: &str, staged: bool, only: Option<&str>) -> Result<Vec<u8>> {
    let mut args = vec![
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
        "--no-renames",
        "--raw",
        "--numstat",
        "--no-abbrev",
        "-z",
    ];
    if staged {
        args.push("--cached");
    }
    args.extend([target, "--"]);
    args.extend(only);
    checked(run(root, &args)?)
}

fn enrich(
    root: &Path,
    mut map: BTreeMap<String, ChangeFile>,
    status: &[u8],
    scope: GitScope,
    target: &str,
) -> Result<(Vec<ChangeFile>, Option<String>, Option<String>)> {
    let mut warning = None;
    for entry in fields(status)? {
        let xy = entry.get(..2).context("Invalid Git status")?;
        let path = entry.get(3..).context("Missing Git path")?;
        if path.ends_with('/') {
            warning =
                Some("Nested repositories must be reviewed in their own checkout.".to_owned());
            continue;
        }
        safe_path(path)?;
        let untracked = xy == "??";
        // A staged removal followed by a new file of the same name yields
        // both "D " and "??". Only the first belongs to the index.
        if untracked && scope == GitScope::Staged {
            continue;
        }
        if !map.contains_key(path)
            && (scope == GitScope::Staged || (scope == GitScope::Branch && !untracked))
        {
            continue;
        }
        let f = map.entry(path.into()).or_insert_with(|| ChangeFile {
            path: path.into(),
            status: "index only".into(),
            ..Default::default()
        });
        if untracked {
            f.untracked = true;
            f.unstaged = true;
            f.status = "untracked".into();
            // Treat an untracked file and the same file added to the index as
            // the same working-tree input for review and local checks.
            let meta = safe_metadata(root, path)?.context("File changed during review")?;
            let mut mode = if meta.file_type().is_symlink() {
                "120000"
            } else {
                "100644"
            };
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if meta.is_file() && meta.permissions().mode() & 0o111 != 0 {
                    mode = "100755";
                }
            }
            f.raw = format!(":000000 {mode} {}", "0".repeat(target.len()));
        } else {
            f.staged |= xy.as_bytes()[0] != b' ';
            f.unstaged |= xy.as_bytes()[1] != b' ';
            f.conflict = xy.contains('U') || xy == "AA" || xy == "DD";
            if f.conflict {
                warning = Some(CONFLICT.into());
                f.status = "conflict".into();
                // Unmerged index entries have multiple stages. They are
                // neither staged commits nor partially staged single files.
                f.staged = false;
                f.unstaged = true;
            }
        }
    }
    if map.len() > MAX_FILES {
        bail!("More than {MAX_FILES} files changed. Review the checkout in a terminal.");
    }
    let mut hash = blake3::Hasher::new();
    hash.update(target.as_bytes());
    let mut budget = MAX_HASH_BYTES;
    for f in map.values_mut() {
        if let Err(err) = hash_content(root, f, &mut budget, scope == GitScope::Staged) {
            warning = Some(err.to_string());
        }
        if f.status != "index only" {
            hash.update(f.version.as_bytes());
        }
    }
    let revision = warning
        .is_none()
        .then(|| hash.finalize().to_hex().to_string());
    Ok((map.into_values().collect(), revision, warning))
}

pub fn inspect(root: &Path, scope: GitScope, base: Option<&str>) -> Result<Summary> {
    ensure_root(root)?;
    let (operation, merge_heads) = pending_operation(root)?;
    let branch = git(root, &["symbolic-ref", "-q", "--short", "HEAD"]).ok();
    let head = git(root, &["rev-parse", "--verify", "HEAD"]).ok();
    let primary = match &head {
        Some(hash) => hash.clone(),
        None => git(root, &["hash-object", "-t", "tree", "--stdin"])?,
    };
    let refs = git(
        root,
        &[
            "for-each-ref",
            "--format=%(refname:short)",
            "refs/heads",
            "refs/remotes",
        ],
    )?;
    let branches: Vec<_> = refs
        .lines()
        .filter(|b| !b.ends_with("/HEAD") && !b.starts_with('-'))
        .map(str::to_owned)
        .collect();
    let base = if let Some(value) = base.filter(|b| !b.is_empty()) {
        if !branches.iter().any(|b| b == value) {
            bail!("Choose a branch from this checkout.");
        }
        Some(value.to_string())
    } else {
        [
            "origin/main",
            "origin/master",
            "main",
            "master",
            "trunk",
            "develop",
        ]
        .iter()
        .find(|name| branches.iter().any(|b| b == **name))
        .map(|b| b.to_string())
    };
    let upstream = git(
        root,
        &[
            "rev-parse",
            "--abbrev-ref",
            "--symbolic-full-name",
            "@{upstream}",
        ],
    )
    .ok();
    let (ahead, behind) = if upstream.is_some() {
        let numbers = git(
            root,
            &["rev-list", "--left-right", "--count", "HEAD...@{upstream}"],
        )?;
        let mut parts = numbers.split_whitespace();
        (
            parts.next().and_then(|v| v.parse().ok()).unwrap_or(0),
            parts.next().and_then(|v| v.parse().ok()).unwrap_or(0),
        )
    } else {
        (0, 0)
    };
    let urls = git(root, &["remote", "-v"])?;
    let remotes = remotes(&urls);
    let status = checked(run(
        root,
        &[
            "status",
            "--porcelain=v1",
            "--no-renames",
            "-z",
            "-uall",
            "--ignore-submodules=none",
        ],
    )?)?;
    let cached = raw(root, &primary, true, None)?;
    let working = raw(root, &primary, false, None)?;
    let (files, revision, warning) = enrich(
        root,
        parse_changes(&working)?,
        &status,
        GitScope::Working,
        &primary,
    )?;
    let mut stamp = blake3::Hasher::new();
    for input in [
        &cached[..],
        &working,
        &status,
        primary.as_bytes(),
        urls.as_bytes(),
        branch.as_deref().unwrap_or("").as_bytes(),
        upstream.as_deref().unwrap_or("").as_bytes(),
    ] {
        stamp.update(&(input.len() as u64).to_le_bytes());
        stamp.update(input);
    }
    if let Some(name) = operation {
        stamp.update(name.as_bytes());
    }
    for parent in &merge_heads {
        stamp.update(parent.as_bytes());
    }
    if files.iter().any(|f| f.conflict) {
        stamp.update(&checked(run(root, &["ls-files", "-u", "-z"])?)?);
    }
    for file in &files {
        stamp.update(file.version.as_bytes());
    }
    let stamp = stamp.finalize().to_hex().to_string();
    let (target, files) = match scope {
        GitScope::Working => (primary, files),
        GitScope::Staged => (
            primary.clone(),
            enrich(root, parse_changes(&cached)?, &status, scope, &primary)?.0,
        ),
        GitScope::Branch => {
            let against = base
                .as_deref()
                .context("Choose an available base branch first.")?;
            let target = git(root, &["merge-base", against, "HEAD"])
                .context("Branches have no common ancestor")?;
            let files = enrich(
                root,
                parse_changes(&raw(root, &target, false, None)?)?,
                &status,
                scope,
                &target,
            )?
            .0;
            (target, files)
        }
    };
    Ok(Summary {
        operation,
        merge_heads,
        head,
        branch,
        branches,
        upstream,
        ahead,
        behind,
        base,
        remotes,
        files,
        scope,
        revision,
        stamp,
        warning,
        target,
    })
}

impl Summary {
    pub fn file(&self, path: &str) -> Result<&ChangeFile> {
        self.files
            .iter()
            .find(|f| f.path == path)
            .context("File changed. Refresh Changes.")
    }
    pub fn verify(&self, expected: &str) -> Result<()> {
        if self.stamp != expected {
            bail!("The checkout changed. Refresh and review the current files before continuing.");
        }
        if let Some(warning) = &self.warning {
            bail!("Cannot verify the entire checkout. {warning}");
        }
        Ok(())
    }
}

/// Byte offsets are stable for a particular content version. Seed both
/// counters so a page can open in the middle of a hunk without downloading
/// or parsing any previous pages.
#[derive(Clone, Copy, Default, Serialize)]
struct DiffPage {
    offset: usize,
    old: usize,
    new: usize,
}

struct PatchSlice {
    pages: Vec<DiffPage>,
    text: String,
    total: usize,
    next: Option<usize>,
}

fn read_patch(
    mut input: impl BufRead,
    offset: usize,
    mut visit: impl FnMut(usize, usize, &str),
) -> Result<PatchSlice> {
    let mut cursor = DiffPage::default();
    let mut pages = vec![cursor];
    let mut current = 0;
    let mut lines = 0;
    let mut text = String::new();
    let mut line = Vec::new();
    loop {
        line.clear();
        let n = (&mut input)
            .take((PAGE_BYTES + 1) as u64)
            .read_until(b'\n', &mut line)?;
        if n == 0 {
            break;
        }
        if n > PAGE_BYTES {
            bail!("A line exceeds 160 KiB. Inspect this generated file in a terminal.");
        }
        let row = std::str::from_utf8(&line)
            .context("Diff is not valid UTF-8. Inspect this file in a terminal.")?;
        if let Some(hunk) = row.strip_prefix("@@ -") {
            let (before, after) = hunk.split_once(" +").context("Malformed Git hunk")?;
            cursor.old = before.split(',').next().unwrap_or_default().parse()?;
            cursor.new = after.split([',', ' ']).next().unwrap_or_default().parse()?;
        }
        if cursor.offset + n - current > PAGE_BYTES || lines >= 1800 {
            if pages.len() >= 4096 {
                bail!(
                    "This patch is too large to review in the browser. Inspect it in a terminal."
                );
            }
            current = cursor.offset;
            pages.push(cursor);
            lines = 0;
        }
        if current == offset {
            text.push_str(row);
        }
        cursor.offset += n;
        lines += 1;
        if cursor.old != 0 || cursor.new != 0 {
            visit(cursor.old, cursor.new, row);
            match row.as_bytes()[0] {
                b'+' => cursor.new += 1,
                b'-' => cursor.old += 1,
                b' ' => {
                    cursor.old += 1;
                    cursor.new += 1;
                }
                _ => {}
            }
        }
    }
    let index = pages
        .iter()
        .position(|p| p.offset == offset)
        .context("This section changed. Refresh the file and select it again.")?;
    Ok(PatchSlice {
        next: pages.get(index + 1).map(|p| p.offset),
        pages,
        text,
        total: cursor.offset,
    })
}

// Reviewing a single file should never hash all other untracked files
// or enumerate remotes. Branch comparisons still resolve the selected
// merge base using the same checked list of branches as the summary.
fn review_file(
    root: &Path,
    scope: GitScope,
    base: Option<&str>,
    path: &str,
) -> Result<(String, ChangeFile)> {
    safe_path(path)?;
    if scope == GitScope::Branch {
        let summary = inspect(root, scope, base)?;
        let file = summary.file(path)?.clone();
        return Ok((summary.target, file));
    }
    ensure_root(root)?;
    let target = git(root, &["rev-parse", "--verify", "HEAD"])
        .or_else(|_| git(root, &["hash-object", "-t", "tree", "--stdin"]))?;
    let status = checked(run(
        root,
        &[
            "status",
            "--porcelain=v1",
            "--no-renames",
            "-z",
            "-uall",
            "--ignore-submodules=none",
            "--",
            path,
        ],
    )?)?;
    let records = raw(root, &target, scope == GitScope::Staged, Some(path))?;
    let file = enrich(root, parse_changes(&records)?, &status, scope, &target)?
        .0
        .into_iter()
        .find(|file| file.path == path)
        .context("File changed. Refresh Changes.")?;
    Ok((target, file))
}

pub fn patch(
    root: &Path,
    scope: GitScope,
    base: Option<&str>,
    path: &str,
    version: &str,
    offset: usize,
) -> Result<Value> {
    patch_with(root, scope, base, path, version, offset, |_, _, _| {})
}

fn patch_with(
    root: &Path,
    scope: GitScope,
    base: Option<&str>,
    path: &str,
    version: &str,
    offset: usize,
    visit: impl FnMut(usize, usize, &str),
) -> Result<Value> {
    let (target, file) = review_file(root, scope, base, path)?;
    if file.version.is_empty() || file.version != version {
        bail!("File changed. Refresh Changes before reviewing the new version.");
    }
    if file.binary {
        return Ok(json!({"binary":true,"patch":"","version":version}));
    }
    let mut args = vec![
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
        "--no-renames",
        "--unified=3",
    ];
    if file.untracked {
        args.extend(["--no-index", "--", "/dev/null", path]);
    } else {
        if scope == GitScope::Staged {
            args.push("--cached");
        }
        args.extend([&target, "--", path]);
    }
    let mut child = git_command(root, &args)
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let page = read_patch(
        BufReader::new(child.stdout.take().context("Git diff output missing")?),
        offset,
        visit,
    );
    if page.is_err() {
        let _ = child.kill();
    }
    let status = child.wait()?;
    let page = page?;
    if !(status.success() || (file.untracked && status.code() == Some(1))) {
        bail!("Could not read the diff. Refresh Changes before reviewing.");
    }
    let mut check = file;
    if scope == GitScope::Staged {
        // A hash of the old index metadata cannot detect a simultaneous stage.
        let raw = checked(run(
            root,
            &[
                "diff",
                "--no-ext-diff",
                "--no-textconv",
                "--no-renames",
                "--cached",
                "--raw",
                "--no-abbrev",
                "-z",
                &target,
                "--",
                path,
            ],
        )?)?;
        check.raw = fields(&raw)?
            .first()
            .context("The index changed. Refresh Changes.")?
            .to_string();
    }
    let mut budget = MAX_HASH_BYTES;
    hash_content(root, &mut check, &mut budget, scope == GitScope::Staged)?;
    if check.version != version {
        bail!("File changed while loading this patch. Refresh Changes.");
    }
    Ok(
        json!({"version":version,"patch":page.text,"total":page.total,"next":page.next,
        "pages":page.pages,"offset":offset}),
    )
}

// Do not let an unrelated "gh repo set-default", fork or GH_REPO choose the
// destination. Resolve the pushed branch and qualify both create and view.
fn provider_repo(
    remotes: &[Remote],
    upstream: Option<&str>,
    branch: &str,
) -> Result<Option<String>> {
    let remote = remotes
        .iter()
        .find(|r| Some(format!("{}/{branch}", r.name).as_str()) == upstream)
        .context("Push this branch to a matching remote branch first.")?;
    let url = remote.push.trim_end_matches('/');
    if url.starts_with('/') || url.starts_with("file:///") {
        // A local provider wrapper can resolve one unambiguous file remote.
        if remotes.len() == 1 && remote.fetch == remote.push {
            return Ok(None);
        }
        bail!(
            "This checkout has several destinations. Use Terminal to select a provider repository."
        );
    }
    let parts = match url.split_once("://") {
        Some(("http" | "https" | "ssh" | "git", rest)) => rest.split_once('/'),
        None => url.split_once(':'),
        _ => None,
    };
    let invalid =
        "Cannot identify the provider repository from the push URL. Check the remote in Terminal.";
    let (host, path) = parts.context(invalid)?;
    let (owner, name) = path.split_once('/').context(invalid)?;
    let name = name.strip_suffix(".git").unwrap_or(name);
    for part in [host, owner, name] {
        if part.is_empty()
            || part.starts_with('-')
            || part == "."
            || part == ".."
            || !part
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
        {
            bail!("{invalid}");
        }
    }
    Ok(Some(format!("{host}/{owner}/{name}")))
}

fn provider(root: &Path, repo: Option<&str>, args: &[&str]) -> Result<String> {
    let mut cmd = checkout_command("gh");
    cmd.current_dir(root).args(args);
    if let Some(repository) = repo {
        cmd.args(["--repo", repository]);
    }
    let out = cmd
        .env("GH_PROMPT_DISABLED", "1")
        .env("GH_NO_UPDATE_NOTIFIER", "1")
        .env("GH_NO_EXTENSION_UPDATE_NOTIFIER", "1")
        .env("NO_COLOR", "1")
        .stdin(Stdio::null())
        .output()
        .context("Install GitHub CLI and run gh auth login on this machine first.")?;
    Ok(String::from_utf8(checked(out)?)?.trim().into())
}

fn web_link(value: &str) -> Result<&str> {
    if !value.starts_with("https://") && !value.starts_with("http://")
        || value.chars().any(char::is_whitespace)
    {
        bail!("The provider did not return a web link. Check the provider before trying again.");
    }
    Ok(value)
}

/// Resolve the single publishing destination without contacting it. An
/// environment pins the redacted origin and requires a known tracking
/// branch so new work cannot accidentally publish unrelated local history.
pub fn publication_target(root:&Path,base:&str)->Result<(String,String)> {
    ensure_root(root)?;
    if base.is_empty() || base.starts_with('-') || base.len()>200
        || git(root,&["check-ref-format",&format!("refs/heads/{base}")]).is_err() {
        bail!("Choose a valid base branch.");
    }
    let all=remotes(&git(root,&["remote","-v"])?);
    let origin=all.iter().find(|r| r.name=="origin" && !r.push.is_empty() && r.push==r.fetch)
        .context("Publishing needs one matching origin for fetch and push.")?;
    provider_repo(&all,Some("origin/branch"),"branch")?;
    let tip=git(root,&["rev-parse","--verify",&format!("refs/remotes/origin/{base}^{{commit}}")])
        .context("Fetch the base branch from origin before enabling publishing.")?;
    Ok((origin.push.clone(),tip))
}

/// Automatic publication only accepts a straight line of new commits
/// descended from the branch created for this execution.
pub fn publication_commits(root:&Path,start:&str,head:&str)->Result<()> {
    if start==head || ![start,head].iter().all(|s|matches!(s.len(),40|64) && s.bytes().all(|b|b.is_ascii_hexdigit())) {
        bail!("Commit the intended changes on the isolated branch first.");
    }
    let range=format!("{start}..{head}");
    if !run(root,&["merge-base","--is-ancestor",start,head])?.status.success()
        || !git(root,&["rev-list","--merges","--max-count=1",&range])?.is_empty(){
        bail!("The branch history changed. Review outgoing commits in Changes.");
    }
    Ok(())
}

// Hosted checks are reports about a specific pushed commit, never a local
// command exit status. An omitted or truncated list is not a positive result.
fn pr_report(root: &Path, s: &Summary, branch: &str) -> Result<Value> {
    let repo = provider_repo(&s.remotes, s.upstream.as_deref(), branch)?;
    let out = provider(
        root,
        repo.as_deref(),
        &[
            "pr",
            "view",
            branch,
            "--json",
            "url,title,state,number,isDraft,headRefName,headRefOid,baseRefName,statusCheckRollup,reviewDecision",
        ],
    )?;
    let data: Value = serde_json::from_str(&out)?;
    let url = web_link(data["url"].as_str().unwrap_or(""))?;
    if data["headRefName"].as_str() != Some(branch) {
        bail!("Provider returned a different branch. Check the remote in a terminal.");
    }
    let checks_complete=data["statusCheckRollup"].as_array().is_some_and(|rows|rows.len()<=300);
    let checks = data["statusCheckRollup"]
        .as_array()
        .into_iter()
        .flatten()
        .take(300)
        .map(|check| {
            let name = check["name"]
                .as_str()
                .or_else(|| check["context"].as_str())
                .unwrap_or("Check");
            let status = check["conclusion"]
                .as_str()
                .filter(|s| !s.is_empty())
                .or_else(|| check["state"].as_str())
                .or_else(|| check["status"].as_str())
                .unwrap_or("UNKNOWN");
            let link = check["detailsUrl"]
                .as_str()
                .or_else(|| check["targetUrl"].as_str())
                .and_then(|l| web_link(l).ok());
            json!({"name":name,"status":status,"url":link,"time":check["completedAt"]})
        })
        .collect::<Vec<_>>();
    Ok(
        json!({"message":"Updated pull request","pr":{"url":url,"title":data["title"],"state":data["state"],"number":data["number"],
        "draft":data["isDraft"],"review":data["reviewDecision"],"branch":branch,"head":data["headRefOid"],"base":data["baseRefName"],"checks":checks,"checks_complete":checks_complete,"at_ms":wisp_proto::now_ms()}}),
    )
}

pub fn apply(root: &Path, stamp: &str, change: GitChange) -> Result<Value> {
    let s = inspect(root, GitScope::Working, None)?;
    let resolving =
        matches!(change, GitChange::Resolve { .. }) && s.warning.as_deref() == Some(CONFLICT);
    if resolving {
        if s.stamp != stamp {
            bail!("Checkout changed. Review the resolution again.");
        }
    } else if !matches!(change, GitChange::RefreshPr) {
        s.verify(stamp)?;
    }
    if let Some(operation) = s.operation {
        let merge = operation == "Merge"
            && !s.merge_heads.is_empty()
            && matches!(&change,GitChange::Commit{merge_heads,..} if *merge_heads==s.merge_heads);
        if !merge
            && !matches!(
                change,
                GitChange::RefreshPr
                    | GitChange::Stage { .. }
                    | GitChange::Unstage { .. }
                    | GitChange::Resolve { .. }
            )
        {
            bail!("{operation} in progress. Finish it in this checkout’s terminal first.");
        }
    }
    let branch = || {
        s.branch
            .as_deref()
            .context("Create a branch before continuing.")
    };
    let remote = |name: &str| {
        s.remotes
            .iter()
            .find(|r| r.name == name)
            .context("Select an existing remote.")
    };
    let message = match change {
        GitChange::Stage { path, whole_file } => {
            let file = s.file(&path)?;
            if file.staged && file.unstaged && !whole_file {
                bail!(
                    "Partially staged. Confirm staging the whole file or keep the existing selection."
                );
            }
            if !file.unstaged {
                bail!("File is already staged.");
            }
            git(root, &["add", "--", &path])?;
            "File staged".to_string()
        }
        GitChange::Unstage { path } => {
            if !s.file(&path)?.staged {
                bail!("File is not staged.");
            }
            if s.head.is_some() {
                git(root, &["restore", "--staged", "--", &path])?;
            } else {
                git(root, &["rm", "--cached", "-f", "--", &path])?;
            }
            "File unstaged".into()
        }
        GitChange::Discard { path } => {
            let file = s.file(&path)?;
            if !file.unstaged || file.untracked {
                bail!("Only unstaged edits to a tracked file can be discarded.");
            }
            git(root, &["restore", "--worktree", "--", &path])?;
            "Unstaged edits discarded".into()
        }
        GitChange::Resolve { path } => {
            let file = s.file(&path)?;
            if !file.conflict || file.version.is_empty() || !resolving {
                bail!("Refresh Changes and choose an unresolved file.");
            }
            let mut text = String::new();
            open_regular_file(root, &path)?
                .take(256 * 1024 + 1)
                .read_to_string(&mut text)
                .context("Resolve non-text files in the terminal.")?;
            if text.len() > 256 * 1024 || text.contains('\0') {
                bail!("Resolve large or binary files in the terminal.");
            }
            if text.lines().any(|l| {
                ["<<<<<<<", "=======", ">>>>>>>", "|||||||"]
                    .iter()
                    .any(|p| l.starts_with(p))
            }) {
                bail!("Conflict markers remain. Open the file and remove the markers first.");
            }
            git(root, &["add", "--", &path])?;
            "Resolution staged".to_string()
        }
        GitChange::Commit {
            message,
            paths,
            merge_heads,
        } => {
            if merge_heads != s.merge_heads {
                bail!("Merge parents changed. Review Changes again.");
            }
            let message = message.trim();
            if message.is_empty() || message.len() > 64 * 1024 {
                bail!("Enter a commit message of up to 64 KiB.");
            }
            let staged = s
                .files
                .iter()
                .filter(|f| f.staged)
                .map(|f| f.path.as_str())
                .collect::<BTreeSet<_>>();
            if (staged.is_empty() && merge_heads.is_empty())
                || staged != paths.iter().map(String::as_str).collect()
            {
                bail!("Review all staged files before committing.");
            }
            // Supplying pathspecs to commit would include unstaged lines.
            // Commit the exact index and never implicitly stage anything.
            git(root, &["commit", "-m", message])?;
            format!(
                "Committed {}",
                git(root, &["rev-parse", "--short", "HEAD"])?
            )
        }
        GitChange::Push {
            remote: name,
            confirmation,
        } => {
            let dest = remote(&name)?;
            if dest.push == "Multiple destinations" || dest.push.is_empty() {
                bail!("Select a remote with exactly one push URL.");
            }
            let branch = branch()?;
            outgoing::verify(root, &s, &name, None, confirmation.as_deref())?;
            // Pin the source to the reviewed commit even if an external Git
            // process advances the branch while the push is negotiating.
            let head = s
                .head
                .as_deref()
                .context("Commit changes before pushing.")?;
            let refspec = format!("{head}:refs/heads/{branch}");
            git(
                root,
                &[
                    "push",
                    "--no-follow-tags",
                    "--recurse-submodules=no",
                    "--",
                    &name,
                    &refspec,
                ],
            )?;
            let upstream = format!("--set-upstream-to=refs/remotes/{name}/{branch}");
            if git(root, &["branch", &upstream, "--", branch]).is_err() {
                // A push that already succeeded must never appear retryable.
                format!("Pushed to {name}/{branch}. Set the upstream in Git before opening a PR.")
            } else {
                format!("Pushed to {name}/{branch}")
            }
        }
        GitChange::Pull { remote: name } => {
            remote(&name)?;
            if !s.files.is_empty() {
                bail!("Commit or set aside local edits before pulling.");
            }
            let branch = branch()?;
            git(
                root,
                &["pull", "--ff-only", "--no-rebase", "--", &name, branch],
            )?;
            format!("Updated from {name}/{branch}")
        }
        GitChange::Branch { name, create } => {
            if name.starts_with('-')
                || name == "HEAD"
                || name.is_empty()
                || name.contains("@{")
                || git(root, &["check-ref-format", &format!("refs/heads/{name}")]).is_err()
            {
                bail!("Enter a valid local branch name.");
            }
            if create {
                git(root, &["switch", "-c", &name])?;
            } else {
                if !s.files.is_empty() {
                    bail!("Commit or set aside local edits before switching branches.");
                }
                git(root, &["switch", "--no-guess", "--", &name])?;
            }
            format!("Switched to {name}")
        }
        GitChange::CreatePr {
            title,
            body,
            base,
            draft,
            confirmation,
        } => {
            let branch = branch()?;
            let title = title.trim();
            if title.is_empty() || title.len() > 256 || body.len() > 64 * 1024 {
                bail!("Enter a title up to 256 bytes and a description up to 64 KiB.");
            }
            if base == branch
                || base.starts_with('-')
                || base.is_empty()
                || git(root, &["check-ref-format", &format!("refs/heads/{base}")]).is_err()
            {
                bail!("Choose a base branch different from the current branch.");
            }
            let repo = provider_repo(&s.remotes, s.upstream.as_deref(), branch)?;
            if s.ahead != 0 || s.behind != 0 {
                bail!("Push and synchronize this branch with its matching remote branch first.");
            }
            let remote = s
                .remotes
                .iter()
                .find(|r| s.upstream.as_deref() == Some(&format!("{}/{branch}", r.name)))
                .context("Push the reviewed branch to a matching upstream first.")?;
            outgoing::verify(root, &s, &remote.name, Some(&base), confirmation.as_deref())?;
            // Explicit --head prevents gh from pushing or forking on its own.
            let mut args = vec![
                "pr", "create", "--base", &base, "--head", branch, "--title", title, "--body",
                &body,
            ];
            if draft {
                args.push("--draft");
            }
            let result = provider(root, repo.as_deref(), &args)?;
            let url = web_link(result.lines().last().unwrap_or("").trim())?;
            // gh pr create returns the URL. Preserve its receipt even when a
            // separate status query is unavailable or the provider is slow.
            let number = url
                .rsplit_once("/pull/")
                .and_then(|(_, tail)| tail.trim_end_matches('/').parse::<u64>().ok());
            return Ok(json!({"message":"Pull request created","pr":{
                "url":url,"number":number,"title":title,"state":"OPEN","draft":draft,"head":s.head,
                "branch":branch,"base":base,"at_ms":wisp_proto::now_ms(),"checks":[],
            }}));
        }
        GitChange::RefreshPr => return pr_report(root, &s, branch()?),
    };
    Ok(json!({"message":message}))
}

#[cfg(test)]
mod tests;
