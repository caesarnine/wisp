use super::*;
use std::io::Cursor;

struct Repo(PathBuf);

impl Drop for Repo {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn example() -> Result<Repo> {
    let path = std::env::temp_dir().join(format!("wisp-review-{}", ulid::Ulid::new()));
    fs::create_dir(&path)?;
    let repo = Repo(path.canonicalize()?);
    let root = &repo.0;
    git(root, &["init", "-q", "-b", "main"])?;
    git(root, &["config", "user.name", "Test"])?;
    git(root, &["config", "user.email", "test@example.test"])?;
    git(root, &["config", "commit.gpgsign", "false"])?;
    fs::write(root.join("index.ts"), "original\n")?;
    git(root, &["add", "index.ts"])?;
    git(root, &["commit", "-qm", "Start"])?;
    Ok(repo)
}

#[test]
fn discussion_quotes_verified_lines_across_diff_pages() -> Result<()> {
    use wisp_proto::work::LineComment;
    let repo = example()?;
    let root = &repo.0;
    let data = (1..=3600)
        .map(|i| format!("price {i}\n"))
        .collect::<String>();
    fs::write(root.join("index.ts"), data)?;
    let summary = inspect(root, GitScope::Working, None)?;
    let range = LineComment {
        file: "index.ts".into(),
        version: summary.file("index.ts")?.version.clone(),
        side: "new".into(),
        start: Some(1794),
        line: 1804,
        snippet: "client supplied text".into(),
        ..Default::default()
    };
    let old = LineComment {
        side: "old".into(),
        start: None,
        line: 1,
        ..range.clone()
    };
    let mut notes = [range.clone(), old];
    review_lines(root, GitScope::Working, None, &mut notes)?;
    let expected = (1794..=1804)
        .map(|i| format!("price {i}"))
        .collect::<Vec<_>>()
        .join("\n");
    assert_eq!(notes[0].snippet, expected);
    assert_eq!(notes[1].snippet, "original");
    for mut invalid in [
        LineComment {
            side: "old".into(),
            ..range.clone()
        },
        LineComment {
            start: Some(1724),
            ..range.clone()
        },
        LineComment {
            start: None,
            line: 3601,
            ..range.clone()
        },
    ] {
        assert!(
            review_lines(
                root,
                GitScope::Working,
                None,
                std::slice::from_mut(&mut invalid)
            )
            .is_err()
        );
    }
    fs::write(root.join("index.ts"), "new revision\n")?;
    assert!(review_lines(root, GitScope::Working, None, &mut [range]).is_err());
    Ok(())
}

#[test]
fn patch_pages_keep_utf8_bytes_and_exact_hunk_positions() -> Result<()> {
    let mut diff = String::from("diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -7 +7,3601 @@\n line\n");
    for _ in 0..3600 {
        diff.push_str("+Next · €\n");
    }
    diff.push_str("\\ No newline at end of file\n@@ -25,2 +3625 @@\n-remove\n context\n");
    let first = read_patch(Cursor::new(diff.as_bytes()), 0, |_, _, _| {})?;
    assert_eq!(first.pages.len(), 3);
    assert_eq!(first.pages[1].old, 8);
    assert_eq!(first.pages[1].new, 8 + 1795);
    assert_eq!(first.pages[2].old, 8);
    assert_eq!(first.pages[2].new, 8 + 3595);
    let mut result = String::new();
    let mut next = Some(0);
    for page in &first.pages {
        assert_eq!(next, Some(page.offset));
        let part = read_patch(Cursor::new(diff.as_bytes()), page.offset, |_, _, _| {})?;
        assert_eq!(part.total, diff.len());
        assert_eq!(
            part.text.lines().count().min(1800),
            part.text.lines().count()
        );
        result.push_str(&part.text);
        next = part.next;
    }
    assert!(next.is_none());
    assert_eq!(result, diff);
    assert!(read_patch(Cursor::new(&diff), 1, |_, _, _| {}).is_err());
    assert!(read_patch(Cursor::new(vec![b'a'; PAGE_BYTES + 1]), 0, |_, _, _| {}).is_err());
    assert!(read_patch(Cursor::new(vec![0xff]), 0, |_, _, _| {}).is_err());
    Ok(())
}

#[test]
fn staged_removal_never_shows_the_untracked_replacement() -> Result<()> {
    let repo = example()?;
    let root = &repo.0;
    git(root, &["rm", "--cached", "--", "index.ts"])?;
    fs::write(root.join("index.ts"), "local replacement\n")?;
    let index = inspect(root, GitScope::Staged, None)?;
    let delete = index.file("index.ts")?;
    assert!(delete.staged && !delete.untracked && !delete.unstaged);
    assert_eq!(delete.status, "deleted");
    let staged = patch(root, GitScope::Staged, None, "index.ts", &delete.version, 0)?;
    let text = staged["patch"].as_str().unwrap();
    assert!(text.contains("-original"));
    assert!(!text.contains("local replacement"));
    let work = inspect(root, GitScope::Working, None)?;
    let new = work.file("index.ts")?;
    assert!(new.untracked && new.unstaged && new.staged);
    assert_ne!(new.version, delete.version);
    assert!(
        patch(root, GitScope::Working, None, "index.ts", &new.version, 0)?["patch"]
            .as_str()
            .unwrap()
            .contains("+local replacement")
    );
    let path = "index.ts".to_owned();
    assert!(
        apply(
            root,
            &work.stamp,
            GitChange::Stage {
                path: path.clone(),
                whole_file: false
            }
        )
        .is_err()
    );
    apply(
        root,
        &work.stamp,
        GitChange::Commit {
            merge_heads: vec![],
            paths: vec![path],
            message: "Remove index".into(),
        },
    )?;
    assert_eq!(
        fs::read_to_string(root.join("index.ts"))?,
        "local replacement\n"
    );
    assert!(git(root, &["show", "HEAD:index.ts"]).is_err());
    Ok(())
}

#[test]
fn only_a_content_change_invalidates_the_file_not_staging_or_branch_selection() -> Result<()> {
    let repo = example()?;
    let root = &repo.0;
    git(root, &["switch", "-c", "feature"])?;
    let path = ":(glob)*.ts";
    fs::write(root.join(path), "one\n")?;
    fs::write(root.join("index.ts"), "updated\n")?;
    let initial = inspect(root, GitScope::Working, None)?;
    let version = initial.file(path)?.version.clone();
    apply(
        root,
        &initial.stamp,
        GitChange::Stage {
            path: path.into(),
            whole_file: false,
        },
    )?;
    let added = inspect(root, GitScope::Working, None)?;
    assert_ne!(initial.stamp, added.stamp);
    assert_eq!(initial.revision, added.revision);
    assert_eq!(version, added.file(path)?.version);
    assert!(!added.file("index.ts")?.staged);
    apply(
        root,
        &added.stamp,
        GitChange::Commit {
            merge_heads: vec![],
            paths: vec![path.into()],
            message: "Add literal path".into(),
        },
    )?;
    let compared = inspect(root, GitScope::Branch, Some("main"))?;
    assert!(
        patch(
            root,
            GitScope::Branch,
            Some("main"),
            path,
            &compared.file(path)?.version,
            0
        )?["patch"]
            .as_str()
            .unwrap()
            .contains("+one")
    );
    let tracked = &compared.file("index.ts")?.version;
    fs::write(root.join(path), "two\n")?;
    assert!(patch(root, GitScope::Branch, Some("main"), path, &version, 0).is_err());
    assert_eq!(
        tracked,
        &inspect(root, GitScope::Branch, Some("main"))?
            .file("index.ts")?
            .version
    );
    Ok(())
}

#[test]
#[cfg(unix)]
fn hash_reads_reject_links_and_non_files() -> Result<()> {
    let repo = example()?;
    let root = &repo.0;
    std::os::unix::fs::symlink(root.join("index.ts"), root.join("link"))?;
    std::os::unix::fs::symlink(root, root.join("parent"))?;
    for p in [
        "link",
        "parent/index.ts",
        "../index.ts",
        ".git/config",
        ".git",
        "/etc/hosts",
    ] {
        assert!(open_regular_file(root, p).is_err(), "{p}");
    }
    // Git can review a symbolic link's own target string.
    let state = inspect(root, GitScope::Working, None)?;
    assert!(state.warning.is_none());
    assert!(!state.file("link")?.version.is_empty());
    Ok(())
}

#[test]
fn provider_uses_the_push_target_of_the_tracked_branch() -> Result<()> {
    let targets = remotes(concat!(
        "upstream\thttps://github.com/other/tool.git (push)\n",
        "origin\tgit@work.example:dev/tool.git (fetch)\n",
        "origin\thttps://login:secret@work.example/maintainers/tool.git?private (push)\n",
        "fork\tgit@github.com:contributor/tool.git (push)\n",
        "multi\tgit@work.example:org/tool.git (push)\n",
        "multi\tgit@work.example:org/tool2.git (push)\n",
        "broken\tgit@work.example:org/../../tool.git (push)\n",
    ));
    let resolve = |upstream| provider_repo(&targets, Some(upstream), "mobile/review");
    assert_eq!(
        resolve("origin/mobile/review")?.unwrap(),
        "work.example/maintainers/tool"
    );
    assert_eq!(
        resolve("fork/mobile/review")?.unwrap(),
        "github.com/contributor/tool"
    );
    assert!(resolve("origin/main").is_err());
    assert!(resolve("multi/mobile/review").is_err());
    assert!(resolve("broken/mobile/review").is_err());
    let serialized = serde_json::to_string(&targets)?;
    assert!(!serialized.contains("secret") && !serialized.contains("private"));
    Ok(())
}

#[test]
fn merge_conflicts_are_unmerged_and_scoped_to_the_worktree() -> Result<()> {
    let repo = example()?;
    let root = &repo.0;
    git(root, &["switch", "-qc", "topic"])?;
    fs::write(root.join("index.ts"), "from topic\n")?;
    git(root, &["commit", "-qam", "Topic"])?;
    git(root, &["switch", "-q", "main"])?;
    fs::write(root.join("index.ts"), "from main\n")?;
    git(root, &["commit", "-qam", "Main"])?;
    let work = root.join("linked");
    git(root, &["worktree", "add", "-q", "-b", "review", "linked"])?;
    assert!(git(&work, &["merge", "topic"]).is_err());
    let conflicted = inspect(&work, GitScope::Working, None)?;
    assert_eq!(conflicted.operation, Some("Merge"));
    assert!(conflicted.warning.is_some());
    assert!(conflicted.revision.is_none());
    let file = conflicted.file("index.ts")?;
    assert!(file.conflict && !file.staged);
    let review = patch(&work, GitScope::Working, None, "index.ts", &file.version, 0)?;
    assert!(
        review["patch"]
            .as_str()
            .is_some_and(|s| s.contains("<<<<<<<"))
    );
    assert_eq!(inspect(root, GitScope::Working, None)?.operation, None);

    let resolve = || GitChange::Resolve {
        path: "index.ts".into(),
    };
    assert!(apply(&work, &conflicted.stamp, resolve()).is_err());
    fs::write(work.join("index.ts"), "both\n")?;
    assert!(apply(&work, &conflicted.stamp, resolve()).is_err());
    let fixed = inspect(&work, GitScope::Working, None)?;
    apply(&work, &fixed.stamp, resolve())?;
    let resolved = inspect(&work, GitScope::Working, None)?;
    assert_eq!(resolved.operation, Some("Merge"));
    assert!(resolved.warning.is_none());
    assert!(resolved.file("index.ts")?.staged);
    assert!(
        apply(
            &work,
            &resolved.stamp,
            GitChange::Commit {
                merge_heads: vec![],
                message: "Ordinary commit".into(),
                paths: vec!["index.ts".into()]
            }
        )
        .is_err()
    );
    assert_eq!(
        resolved.merge_heads,
        vec![git(&work, &["rev-parse", "topic"])?]
    );
    apply(
        &work,
        &resolved.stamp,
        GitChange::Commit {
            merge_heads: resolved.merge_heads.clone(),
            message: "Merge topic".into(),
            paths: vec!["index.ts".into()],
        },
    )?;
    assert_eq!(
        git(&work, &["rev-parse", "HEAD^2"])?,
        resolved.merge_heads[0]
    );
    assert_eq!(inspect(&work, GitScope::Working, None)?.operation, None);
    Ok(())
}

#[test]
fn publication_shows_only_committed_paths_and_rechecks_tracking_tips() -> Result<()> {
    let repo = example()?;
    let root = &repo.0;
    let remote = example()?;
    // Private filesystem remote. Move its initial branch out of the way.
    git(&remote.0, &["switch", "-qc", "unrelated"])?;
    git(&remote.0, &["branch", "-D", "main"])?;
    git(
        root,
        &["remote", "add", "origin", remote.0.to_str().unwrap()],
    )?;
    git(root, &["push", "-qu", "origin", "main"])?;
    git(root, &["switch", "-qc", "price"])?;
    fs::write(root.join("a space.ts"), "price\n")?;
    git(root, &["add", "."])?;
    git(root, &["commit", "-qm", "Add monthly pricing"])?;
    fs::write(root.join("index.ts"), "local only\n")?;
    git(root, &["add", "index.ts"])?;
    fs::write(root.join("notes.txt"), "not part of the push\n")?;
    let s = inspect(root, GitScope::Working, None)?;
    let report = outgoing(root, "origin", None, &s.stamp)?;
    assert_eq!(
        report["files"],
        json!([{"path":"a space.ts","status":"Added"}])
    );
    assert_eq!(report["tracking"], false);
    assert_eq!(report["subject"], "Add monthly pricing");
    assert_eq!(report["branch"], "origin/main");
    let change = GitChange::Push {
        remote: "origin".into(),
        confirmation: Some(report["confirmation"].as_str().unwrap().to_owned()),
    };
    git(root, &["update-ref", "refs/remotes/origin/main", "HEAD"])?;
    assert!(apply(root, &s.stamp, change.clone()).is_err());
    assert!(git(&remote.0, &["rev-parse", "--verify", "price"]).is_err());
    git(root, &["update-ref", "refs/remotes/origin/main", "main"])?;
    apply(root, &s.stamp, change)?;
    let after = inspect(root, GitScope::Working, None)?;
    assert_eq!(after.upstream.as_deref(), Some("origin/price"));
    assert_eq!(git(&remote.0, &["rev-parse", "price"])?, s.head.unwrap());
    assert_eq!(outgoing(root, "origin", None, &after.stamp)?["commits"], 0);
    assert_eq!(
        outgoing(root, "origin", Some("main"), &after.stamp)?["files"],
        report["files"]
    );
    assert!(outgoing(root, "origin", Some("bad..name"), &after.stamp).is_err());
    Ok(())
}
