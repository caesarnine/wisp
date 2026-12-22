//! Read-only publication review. Use cached refs and two commit objects.
//! Never include the index, edits on disk or another checkout's files.
use super::*;

struct Comparison {
    name: Option<String>,
    tip: Option<String>,
    tracking: bool,
    confirmation: String,
}

fn comparison(root: &Path, s: &Summary, remote: &str, base: Option<&str>) -> Result<Comparison> {
    let dest = s
        .remotes
        .iter()
        .find(|r| r.name == remote)
        .context("Choose a configured remote.")?;
    let branch = s.branch.as_deref().context("Create a branch first.")?;
    let target = base.unwrap_or(branch);
    if target.is_empty()
        || target.starts_with('-')
        || git(root, &["check-ref-format", &format!("refs/heads/{target}")]).is_err()
    {
        bail!("Choose a valid branch name.");
    }
    let remote_ref = |name: &str| format!("refs/remotes/{remote}/{name}");
    let resolve = |name: &str| {
        git(
            root,
            &[
                "rev-parse",
                "--verify",
                "--quiet",
                &format!("{name}^{{commit}}"),
            ],
        )
        .ok()
    };
    let mut name = format!("{remote}/{target}");
    let mut tip = resolve(&remote_ref(target));
    let tracking = tip.is_some() && dest.fetch == dest.push;
    if tip.is_none() && base.is_some() {
        tip = resolve(&format!("refs/heads/{target}"));
        name = target.to_string();
    }
    if tip.is_none() && base.is_none() {
        // New branch. Prefer this remote's default branch to a similarly
        // named branch on an unrelated remote.
        let primary = git(root, &["symbolic-ref", "-q", &remote_ref("HEAD")]).ok();
        let prefix = format!("refs/remotes/{remote}/");
        for candidate in primary
            .as_ref()
            .and_then(|r| r.strip_prefix(&prefix))
            .into_iter()
            .chain(["main", "master", "trunk", "develop"])
        {
            if candidate != branch
                && let Some(id) = resolve(&remote_ref(candidate))
            {
                name = format!("{remote}/{candidate}");
                tip = Some(id);
                break;
            }
        }
    }
    let name = tip.as_ref().map(|_| name);
    let input = serde_json::to_vec(&(&s.stamp, remote, base, &name, &tip))?;
    Ok(Comparison {
        name,
        tip,
        tracking,
        confirmation: blake3::hash(&input).to_hex().to_string(),
    })
}

pub(super) fn verify(
    root: &Path,
    s: &Summary,
    remote: &str,
    base: Option<&str>,
    expected: Option<&str>,
) -> Result<()> {
    // Older clients supplied the checkout stamp only.
    if let Some(expected) = expected {
        let view = comparison(root, s, remote, base)?;
        if view.confirmation != expected {
            bail!(
                "The local branch comparison changed. Reopen the action to check the latest files."
            );
        }
    }
    Ok(())
}

pub fn outgoing(root: &Path, remote: &str, base: Option<&str>, stamp: &str) -> Result<Value> {
    let s = inspect(root, GitScope::Working, None)?;
    s.verify(stamp)?;
    let head = s.head.as_deref().context("Commit changes first.")?;
    let view = comparison(root, &s, remote, base)?;
    let mut files = Vec::new();
    let mut more = false;
    let mut count = None;
    let mut subject = None;
    let mut ancestor = None;
    if let Some(tip) = &view.tip {
        let from = git(root, &["merge-base", tip, head])
            .context("No common ancestor. Review the branches in a terminal.")?;
        let commits =
            git(root, &["rev-list", "--count", &format!("{from}..{head}")])?.parse::<u64>()?;
        count = Some(commits);
        if commits == 1 {
            let title = git(
                root,
                &["show", "-s", "--format=%s", "--no-show-signature", head],
            )?;
            if title.len() <= 256 {
                subject = Some(title);
            }
        }
        let paths = checked(run(
            root,
            &[
                "diff",
                "--name-status",
                "-z",
                "--no-renames",
                "--no-ext-diff",
                "--no-textconv",
                &from,
                head,
                "--",
            ],
        )?)?;
        let mut fields = fields(&paths)?.into_iter();
        let mut bytes = 0;
        while let Some(status) = fields.next() {
            let path = fields.next().context("Incomplete Git file list.")?;
            bytes += path.len();
            if files.len() == 1000 || bytes > 128 * 1024 {
                more = true;
                break;
            }
            files.push(json!({"path":path,"status":match status {"A"=>"Added","D"=>"Deleted","T"=>"Type changed",_=>"Modified"}}));
        }
        ancestor = Some(from);
    }
    Ok(
        json!({"confirmation":view.confirmation,"branch":view.name,"tip":view.tip,"tracking":view.tracking,
        "commits":count,"subject":subject,"ancestor":ancestor,"files":files,"truncated":more}),
    )
}
