mod common;

use anyhow::Result;
use common::{TempDirGuard, spawn_test_node};
use std::path::Path;
use std::process::Command;
use wisp_proto::work::{PeerAccess, Project, Projects, Task, WorkOp};
use wisp_proto::{RpcRequest, SessionPolicy, WorkspaceSpec};

fn checkout(path: &Path) -> Result<()> {
    std::fs::create_dir_all(path)?;
    for args in [
        vec!["init", "-q"],
        vec!["config", "user.email", "wisp@example.test"],
        vec!["config", "user.name", "Wisp Test"],
        vec![
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-qm",
            "first",
            "--allow-empty",
        ],
    ] {
        assert!(
            Command::new("git")
                .args(args)
                .current_dir(path)
                .status()?
                .success()
        );
    }
    Ok(())
}

#[tokio::test]
async fn research_and_explicit_attachments_remain_separate_from_projects() -> Result<()> {
    let tmp = TempDirGuard::new("objective")?;
    let (_, host) = spawn_test_node("studio", tmp.path(), None, false).await?;
    let new_task = || {
        host.spawn_session(
            Some("Compare plans".into()),
            None,
            "mock".into(),
            WorkspaceSpec {
                path: String::new(),
                repo_url: None,
            },
            None,
            SessionPolicy::default(),
        )
    };
    let first = new_task().await?;
    let other = new_task().await?;
    assert_ne!(first.thread_id, other.thread_id);
    assert_ne!(first.workspace_path, other.workspace_path);
    assert!(Path::new(&first.workspace_path).is_dir());
    let work = |op| host.work_on("local", op);
    let overview = work(WorkOp::Overview).await?;
    assert_eq!(overview["checkouts"], serde_json::json!({}));
    assert_eq!(overview["projects"]["items"], serde_json::json!([]));
    let mut links = vec![];
    for parent in ["one", "two"] {
        let repo = tmp.path().join(parent).join("service");
        checkout(&repo)?;
        let path = repo.display().to_string();
        let result = work(WorkOp::Folders {
            path: Some(path.clone()),
            hidden: false,
        })
        .await?;
        assert_eq!(result["git"], true);
        let link = work(WorkOp::Attach {
            thread_id: first.thread_id.clone(),
            path: path.clone(),
            isolated: true,
            base: None,
            branch: None,
        })
        .await?;
        assert_ne!(link["path"], path);
        links.push(link);
    }
    assert_ne!(links[0]["id"], links[1]["id"]);
    assert_ne!(links[0]["path"], links[1]["path"]);
    let mut task = Task {
        title: first.title.clone(),
        next: "Ask a reviewer".into(),
        ..Default::default()
    };
    for name in ["Payments", "Launch", ""] {
        task.project = name.to_string();
        task = serde_json::from_value(
            work(WorkOp::SaveTask {
                session_id: first.session_id.clone(),
                task,
            })
            .await?,
        )?;
        let view = work(WorkOp::Overview).await?;
        assert_eq!(view["tasks"][&first.thread_id]["project"], name);
        assert_eq!(view["tasks"][&first.thread_id]["next"], "Ask a reviewer");
        assert!(view["tasks"][&other.thread_id].is_null());
        assert_eq!(view["checkouts"].as_object().unwrap().len(), 2);
        assert_eq!(host.list_local_sessions()?.len(), 2);
    }
    let catalog = WorkOp::SaveProjects {
        projects: Projects {
            revision: 0,
            items: vec![Project {
                name: "Checkout".into(),
                id: "proj_1".into(),
                ..Default::default()
            }],
        },
    };
    work(catalog.clone()).await?;
    assert!(work(catalog).await.is_err());
    let first_id = links[0]["id"].as_str().unwrap();
    work(WorkOp::Detach {
        checkout_id: first_id.into(),
    })
    .await?;
    assert!(Path::new(links[0]["path"].as_str().unwrap()).is_dir());
    let view = work(WorkOp::Overview).await?;
    assert_eq!(view["checkouts"][first_id]["detached"], true);
    assert_eq!(
        view["checkouts"][links[1]["id"].as_str().unwrap()]["detached"],
        false
    );
    assert_eq!(view["tasks"][&first.thread_id]["project"], "");
    Ok(())
}

#[test]
fn collaboration_respects_viewer_and_per_peer_access() {
    use wisp_proto::work::{Contact, DiscussionOp};
    let no_workspace = PeerAccess {
        workspace: false,
        ..Default::default()
    };
    let no_prompt = PeerAccess {
        prompt: false,
        ..Default::default()
    };
    let no_management = PeerAccess {
        manage: false,
        ..Default::default()
    };
    let req = |action| RpcRequest::Work { action };
    for action in [
        WorkOp::SearchMessages {
            query: "renewal".into(),
            before: None,
        },
        WorkOp::Exchange {
            session_id: "source".into(),
            msg_id: "request".into(),
        },
    ] {
        let op = req(action);
        assert!(!op.is_mutating());
        assert!(no_workspace.permits(&op) && no_prompt.permits(&op));
    }
    let list = req(WorkOp::Discussion {
        checkout_id: "repo".into(),
        command: DiscussionOp::List { since: None },
    });
    assert!(!list.is_mutating());
    assert!(no_prompt.permits(&list));
    assert!(!no_workspace.permits(&list));
    let preview = req(WorkOp::AttachmentPreview {
        session_id: "source".into(),
    });
    assert!(!no_workspace.permits(&preview) && !no_prompt.permits(&preview));

    let contact = |attach_workspace| {
        req(WorkOp::Contact {
            session_id: "source".into(),
            request_id: "request".into(),
            message: Some(Contact {
                address: None,
                generation: 1,
                draft_version: None,
                target_session: "peer".into(),
                target_node: "builder".into(),
                target_generation: 1,
                body: "Check the date.".into(),
                attach_workspace,
                revision: None,
                interrupt: false,
            }),
        })
    };
    assert!(contact(false).is_mutating());
    assert!(no_workspace.permits(&contact(false)));
    assert!(!no_prompt.permits(&contact(false)));
    let reply = DiscussionOp::Update {
        request_id: "review".into(),
        thread_id: "review1".into(),
        expected: 2,
        body: "Looks good".into(),
        resolved: Some(true),
    };
    for op in [
        contact(true),
        req(WorkOp::Discussion {
            checkout_id: "repo".into(),
            command: reply.clone(),
        }),
        req(WorkOp::ReviewAgent {
            checkout_id: "repo".into(),
            session_id: "peer".into(),
            command: reply,
        }),
    ] {
        assert!(op.is_mutating());
        assert!(PeerAccess::default().permits(&op));
        assert!(!no_prompt.permits(&op) && !no_workspace.permits(&op));
    }
    let inbox = req(WorkOp::InboxPolicy {
        session_id: "source".into(),
        generation: 1,
        expected: false,
        replies_only: true,
    });
    assert!(inbox.is_mutating());
    assert!(!no_management.permits(&inbox));
}

#[test]
fn viewer_and_peer_policy_cover_new_operations() {
    let restricted = PeerAccess {
        workspace: false,
        prompt: false,
        ..Default::default()
    };
    for action in [
        WorkOp::AgentWorkspaces {
            session_id: "session".into(),
            generation: 1,
            expected: 0,
            checkout_ids: vec![],
            share_writes: true,
        },
        WorkOp::Handoff {
            command: wisp_proto::work::HandoffOp::List {
                checkout_id: "workspace".into(),
            },
        },
        WorkOp::MoveConfirmed {
            session_id: "session".into(),
            target: "away".into(),
            workspace: None,
            confirmation: "stale".into(),
        },
        WorkOp::Folders {
            path: None,
            hidden: false,
        },
        WorkOp::SaveProjects {
            projects: Projects::default(),
        },
        WorkOp::Attach {
            thread_id: "thr_unused".into(),
            path: ".".into(),
            isolated: true,
            base: None,
            branch: None,
        },
        WorkOp::Detach {
            checkout_id: "ws_unused".into(),
        },
    ] {
        let req = RpcRequest::Work { action };
        assert!(req.is_mutating(), "Viewer must have no authority here");
        assert!(!restricted.permits(&req));
    }
}

#[tokio::test]
async fn checkout_edits_detect_conflicts_and_cannot_walk_through_symlinks() -> Result<()> {
    use std::fs;
    use std::os::unix::fs::{PermissionsExt, symlink};
    use wisp_proto::work::FileOp;
    let tmp = TempDirGuard::new("files")?;
    let (_, host) = spawn_test_node("studio", tmp.path(), None, false).await?;
    let dir = tmp.path().join("service");
    checkout(&dir)?;
    let link = host
        .work_on(
            "local",
            WorkOp::Attach {
                path: dir.display().to_string(),
                thread_id: "thr_docs".into(),
                isolated: false,
                base: None,
                branch: None,
            },
        )
        .await?;
    let key = link["id"].as_str().unwrap();
    let op = |command| WorkOp::File {
        checkout_id: key.into(),
        command,
    };
    let read = |path: &str| op(FileOp::Read { path: path.into() });
    let file = dir.join("app.sh");
    fs::write(&file, "echo café\n")?;
    fs::set_permissions(&file, fs::Permissions::from_mode(0o755))?;
    let orig = host.work_on("local", read("app.sh")).await?;
    let save = op(FileOp::Save {
        path: "app.sh".into(),
        text: "echo tested\n".into(),
        expected: orig["version"].as_str().unwrap().into(),
    });
    assert!(save.mutates());
    assert!(!read("app.sh").mutates());
    let blocked = PeerAccess {
        workspace: false,
        ..Default::default()
    };
    assert!(!blocked.permits(&RpcRequest::Work {
        action: read("app.sh")
    }));
    assert!(!blocked.permits(&RpcRequest::Work {
        action: save.clone()
    }));
    let (a, b) = tokio::join!(
        host.work_on("local", save.clone()),
        host.work_on("local", save)
    );
    assert_ne!(a.is_ok(), b.is_ok());
    assert_eq!(fs::read_to_string(&file)?, "echo tested\n");
    assert_eq!(fs::metadata(file)?.permissions().mode() & 0o777, 0o755);
    fs::write(tmp.path().join("private"), "secret")?;
    symlink(tmp.path(), dir.join("outside"))?;
    symlink("../private", dir.join("link"))?;
    fs::write(dir.join(".gitignore"), "ignored\n")?;
    fs::write(dir.join("ignored"), "secret")?;
    for invalid in [
        "link",
        "../private",
        "outside/private",
        ".git/config",
        "ignored",
        "/etc/hosts",
    ] {
        assert!(
            host.work_on("local", read(invalid)).await.is_err(),
            "{invalid}"
        );
    }
    host.work_on(
        "local",
        WorkOp::Detach {
            checkout_id: key.into(),
        },
    )
    .await?;
    assert!(host.work_on("local", read("app.sh")).await.is_err());
    Ok(())
}

#[tokio::test]
async fn drafts_detect_concurrent_edits_and_queue_claims_each_prompt_once() -> Result<()> {
    use tokio::time::{Duration, sleep, timeout};
    use wisp_proto::work::{Draft, DraftScope, PromptAction};
    use wisp_proto::{ApprovalDecision, EventKind, PromptMode};
    let tmp = TempDirGuard::new("continuity")?;
    let (_, host) = spawn_test_node("studio", tmp.path(), None, false).await?;
    let sid = host
        .spawn_session(
            Some("Continuity".into()),
            None,
            "mock".into(),
            WorkspaceSpec {
                path: String::new(),
                repo_url: None,
            },
            None,
            SessionPolicy::default(),
        )
        .await?
        .session_id;
    let draft = |value| {
        host.work_on(
            "local",
            WorkOp::Draft {
                id: sid.clone(),
                scope: DraftScope::Agent,
                value,
            },
        )
    };
    let a = Draft {
        text: "from phone".into(),
        ..Default::default()
    };
    let b = Draft {
        text: "from desktop".into(),
        ..Default::default()
    };
    let (first, second) = tokio::join!(draft(Some(a)), draft(Some(b)));
    assert_ne!(first.is_ok(), second.is_ok());
    let saved = draft(None).await?;
    assert_eq!(saved["version"], 1);
    assert_eq!(saved, first.or(second)?);

    let submit = |id: &str, text: &str| PromptAction::Submit {
        address: None,
        id: id.to_owned(),
        text: text.to_owned(),
        mode: PromptMode::FollowUp,
        attachments: vec![],
        draft_version: None,
    };
    let action = |command| {
        host.work_on(
            "local",
            WorkOp::Prompt {
                session_id: sid.clone(),
                command,
            },
        )
    };
    let initial = submit("first", "wisp:ask");
    let (r1, r2) = tokio::join!(action(initial.clone()), action(initial));
    assert_eq!(r1?, r2?);
    let question = timeout(Duration::from_secs(8), async {
        loop {
            if let Some(q) = host.list_pending_approvals(Some(&sid)).unwrap().pop() {
                return q;
            }
            sleep(Duration::from_millis(25)).await;
        }
    })
    .await?;
    let second = submit("second", "after the question");
    let list = action(second.clone()).await?;
    assert_eq!(list["pending"][0]["id"], "second");
    assert_eq!(list, action(second).await?);
    action(submit("cancel", "never run")).await?;
    action(PromptAction::Cancel {
        id: "cancel".into(),
    })
    .await?;
    assert!(
        action(PromptAction::Steer {
            id: "second".into()
        })
        .await
        .is_err()
    );
    host.resolve_approval(
        &sid,
        &question.approval_id,
        ApprovalDecision::Submit {
            answers: serde_json::json!({"profile":"Debug"}),
            persist_session: false,
        },
        "test".into(),
    )
    .await?;
    timeout(Duration::from_secs(12), async {
        loop {
            let list = action(PromptAction::List).await.unwrap();
            if list["receipts"][0]["id"] == "second" && list["receipts"][0]["status"] == "accepted"
            {
                break;
            }
            sleep(Duration::from_millis(35)).await;
        }
    })
    .await?;
    action(submit("third", "steer once")).await?;
    let steer = PromptAction::Steer { id: "third".into() };
    let (r1, r2) = tokio::join!(action(steer.clone()), action(steer));
    assert_eq!(r1?, r2?);
    let accepted: Vec<_> = host
        .list_events_after(&sid, 0)?
        .into_iter()
        .filter_map(|e| match e.kind {
            EventKind::PromptAccepted { text, mode, .. } => Some((text, mode)),
            _ => None,
        })
        .collect();
    assert_eq!(
        accepted,
        vec![
            ("wisp:ask".into(), PromptMode::FollowUp),
            ("after the question".into(), PromptMode::FollowUp),
            ("steer once".into(), PromptMode::Steer)
        ]
    );
    Ok(())
}

#[tokio::test]
async fn git_honors_selected_paths_partial_index_and_durable_receipts() -> Result<()> {
    use wisp_proto::work::{GitChange as C, GitOp, GitScope};
    let tmp = TempDirGuard::new("git-selection")?;
    let root = tmp.path().join("api");
    checkout(&root)?;
    let run = |args: &[&str]| {
        let out = Command::new("git")
            .args(args)
            .current_dir(&root)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8(out.stdout).unwrap()
    };
    run(&["config", "commit.gpgsign", "false"]);
    run(&["branch", "-M", "main"]);
    std::fs::write(root.join("plans.ts"), "v1\n")?;
    run(&["add", "plans.ts"]);
    run(&["commit", "-qm", "add test"]);
    run(&["switch", "-qc", "feature"]);
    std::fs::write(root.join("plans.ts"), "staged\n")?;
    run(&["add", "plans.ts"]);
    std::fs::write(root.join("plans.ts"), "private\n")?;
    for name in ["fee*.ts", "fee2.ts", "a space\tfile.ts"] {
        std::fs::write(root.join(name), name)?;
    }
    let (_, host) = spawn_test_node("studio", tmp.path(), None, false).await?;
    let session = host
        .spawn_session(
            None,
            None,
            "mock".into(),
            WorkspaceSpec {
                path: root.display().to_string(),
                repo_url: None,
            },
            None,
            SessionPolicy::default(),
        )
        .await?;
    let links = host.work_on("local", WorkOp::Overview).await?;
    let id = links["checkouts"]
        .as_object()
        .unwrap()
        .keys()
        .next()
        .unwrap()
        .clone();
    let op = |command| {
        host.work_on(
            "local",
            WorkOp::Git {
                checkout_id: id.clone(),
                command,
            },
        )
    };
    let summary = || {
        op(GitOp::Summary {
            scope: GitScope::Working,
            base: None,
        })
    };
    let find = |view: &serde_json::Value, name: &str| {
        view["files"]
            .as_array()
            .unwrap()
            .iter()
            .find(|f| f["path"] == name)
            .unwrap()
            .clone()
    };
    let act = |view: &serde_json::Value, key: &str, change| GitOp::Apply {
        request_id: key.into(),
        stamp: view["stamp"].as_str().unwrap().into(),
        change,
    };
    let before = summary().await?;
    assert!(before["revision"].is_string(), "{before}");
    assert_eq!(before["files"].as_array().unwrap().len(), 4);
    let a = find(&before, "plans.ts");
    assert_eq!(a["staged"], true);
    assert_eq!(a["unstaged"], true);
    let staged = op(GitOp::Summary {
        scope: GitScope::Staged,
        base: None,
    })
    .await?;
    let patch = op(GitOp::Patch {
        scope: GitScope::Staged,
        base: None,
        path: "plans.ts".into(),
        version: find(&staged, "plans.ts")["version"]
            .as_str()
            .unwrap()
            .into(),
        offset: 0,
    })
    .await?;
    assert!(patch["patch"].as_str().unwrap().contains("+staged"));
    let reject = op(act(
        &before,
        "partial",
        C::Stage {
            path: "plans.ts".into(),
            whole_file: false,
        },
    ))
    .await?;
    assert_eq!(reject["status"], "failed");
    let one = act(
        &before,
        "exact",
        C::Stage {
            path: "fee*.ts".into(),
            whole_file: false,
        },
    );
    let (first, dup) = tokio::join!(op(one.clone()), op(one));
    let first = first?;
    assert_eq!(first, dup?);
    assert_eq!(first["status"], "complete", "{first}");
    let after = summary().await?;
    assert_eq!(
        after["revision"], before["revision"],
        "staging alone should not change validation inputs"
    );
    assert_eq!(
        find(&after, "fee*.ts")["version"],
        find(&before, "fee*.ts")["version"]
    );
    assert_eq!(find(&after, "fee2.ts")["staged"], false);
    assert_eq!(find(&after, "fee*.ts")["staged"], true);
    let commit = C::Commit {
        paths: vec!["plans.ts".into(), "fee*.ts".into()],
        message: "selected".into(),
        merge_heads: Vec::new(),
    };
    let stale = op(act(&before, "stale", commit.clone())).await?;
    assert_eq!(stale["status"], "failed");
    let posted = op(act(&after, "post", commit)).await?;
    assert_eq!(posted["status"], "complete", "{posted}");
    assert_eq!(
        op(GitOp::Outcome {
            request_id: "post".into()
        })
        .await?,
        posted
    );
    assert_eq!(run(&["show", "HEAD:plans.ts"]), "staged\n");
    assert_eq!(std::fs::read_to_string(root.join("plans.ts"))?, "private\n");
    let branch = op(GitOp::Summary {
        scope: GitScope::Branch,
        base: Some("main".into()),
    })
    .await?;
    assert_eq!(branch["base"], "main");
    assert_eq!(find(&branch, "fee*.ts")["status"], "added");
    let untracked = find(&branch, "a space\tfile.ts");
    let patch = op(GitOp::Patch {
        scope: GitScope::Branch,
        base: Some("main".into()),
        path: "a space\tfile.ts".into(),
        version: untracked["version"].as_str().unwrap().into(),
        offset: 0,
    })
    .await?;
    assert!(
        patch["patch"]
            .as_str()
            .unwrap()
            .contains("+a space\tfile.ts")
    );
    let new = summary().await?;
    let previous = find(&new, "plans.ts");
    std::fs::write(root.join("plans.ts"), "changed again\n")?;
    let next = summary().await?;
    assert_ne!(previous["version"], find(&next, "plans.ts")["version"]);
    assert_eq!(
        find(&next, "fee2.ts")["version"],
        find(&before, "fee2.ts")["version"]
    );
    assert!(
        op(GitOp::Patch {
            scope: GitScope::Working,
            base: None,
            path: "plans.ts".into(),
            version: previous["version"].as_str().unwrap().into(),
            offset: 0
        })
        .await
        .is_err()
    );
    assert_eq!(
        session.session_id,
        host.list_local_sessions()?[0].session_id
    );
    Ok(())
}

#[tokio::test]
async fn validation_records_input_revisions_and_never_replays_on_log_reads() -> Result<()> {
    use tokio::time::{Duration, sleep, timeout};
    use wisp_proto::work::{CheckOp, GitOp, GitScope};
    let tmp = TempDirGuard::new("checks")?;
    let a = tmp.path().join("api");
    let b = tmp.path().join("web");
    checkout(&a)?;
    checkout(&b)?;
    std::fs::write(a.join("plans.ts"), "API")?;
    std::fs::write(b.join("plans.ts"), "Web")?;
    let (_, host) = spawn_test_node("studio", tmp.path(), None, false).await?;
    let first = host
        .spawn_session(
            None,
            None,
            "mock".into(),
            WorkspaceSpec {
                path: a.display().to_string(),
                repo_url: None,
            },
            None,
            SessionPolicy::default(),
        )
        .await?;
    let before = host.work_on("local", WorkOp::Overview).await?;
    let id = before["checkouts"]
        .as_object()
        .unwrap()
        .keys()
        .next()
        .unwrap();
    let attach = |thread| {
        host.work_on(
            "local",
            WorkOp::Attach {
                thread_id: thread,
                path: b.display().to_string(),
                isolated: false,
                base: None,
                branch: None,
            },
        )
    };
    let linked = attach(first.thread_id.clone()).await?;
    let second = linked["id"].as_str().unwrap();
    let op = |command| {
        host.work_on(
            "local",
            WorkOp::Check {
                checkout_id: id.into(),
                command,
            },
        )
    };
    let start=CheckOp::Start{request_id:"first".into(),name:"Test".into(),
        command:"printf 'Checking\\n'; cat \"$WISP_INPUT_2/plans.ts\"; printf x >> .git/runs; sleep 0.3; exit 7".into(),
        artifact:Some("plans.ts".into()), inputs:vec![second.into()], expected_revisions:vec![]};
    assert!(op(start.clone()).await.is_err());
    let node = before["node_id"].as_str().unwrap();
    host.save_access(
        node,
        PeerAccess {
            commands: true,
            ..Default::default()
        },
    )
    .await?;
    let (one, duplicate) = tokio::join!(op(start.clone()), op(start.clone()));
    let one = one?;
    assert_eq!(one["id"], duplicate?["id"]);
    let run_id = one["id"].as_str().unwrap();
    let log = || {
        op(CheckOp::Log {
            run_id: run_id.into(),
        })
    };
    let report = timeout(Duration::from_secs(8), async {
        loop {
            let r = log().await.unwrap();
            if r["run"]["status"] != "running" {
                break r;
            }
            sleep(Duration::from_millis(25)).await;
        }
    })
    .await?;
    assert_eq!(report["run"]["status"], "failed");
    assert_eq!(report["run"]["exit_code"], 7);
    assert_eq!(report["run"]["artifact"]["name"], "plans.ts");
    assert_eq!(report["output"]["stdout"], "Checking\nWeb");
    assert_eq!(op(start).await?["status"], "failed");
    assert_eq!(std::fs::read_to_string(a.join(".git/runs"))?, "x");
    std::fs::write(b.join("plans.ts"), "New web")?;
    let summary = |id: &str| {
        host.work_on(
            "local",
            WorkOp::Git {
                checkout_id: id.into(),
                command: GitOp::Summary {
                    scope: GitScope::Working,
                    base: None,
                },
            },
        )
    };
    assert_eq!(
        report["run"]["inputs"][0]["revision"],
        summary(id).await?["revision"]
    );
    assert_ne!(
        report["run"]["inputs"][1]["revision"],
        summary(second).await?["revision"]
    );
    // Changing a secondary input invalidates a reviewed rerun before the
    // host queues any command, even when the primary checkout is unchanged.
    let reviewed = report["run"]["inputs"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i["revision"].as_str().unwrap().to_string())
        .collect();
    let rejected = op(CheckOp::Start {
        request_id: "outdated".into(),
        name: "Test".into(),
        command: "printf y >> .git/runs".into(),
        inputs: vec![second.into()],
        expected_revisions: reviewed,
        artifact: None,
    })
    .await
    .unwrap_err();
    assert!(rejected.to_string().contains("input changed"));
    let other = host
        .spawn_session(
            None,
            None,
            "mock".into(),
            WorkspaceSpec {
                path: b.display().to_string(),
                repo_url: None,
            },
            None,
            SessionPolicy::default(),
        )
        .await?;
    let wrong = attach(other.thread_id).await?;
    assert!(
        op(CheckOp::Start {
            request_id: "wrong".into(),
            name: "Test".into(),
            command: "exit 1".into(),
            inputs: vec![wrong["id"].as_str().unwrap().to_owned()],
            expected_revisions: vec![],
            artifact: None
        })
        .await
        .is_err()
    );
    Ok(())
}

#[tokio::test]
async fn isolated_handoffs_reconcile_and_moves_keep_the_same_task() -> Result<()> {
    use serde_json::json;
    use wisp_proto::PeerRole;
    use wisp_proto::work::{GitOp, GitScope, HandoffOp, HandoffPlan};

    let tmp = TempDirGuard::new("transfer")?;
    let repo = tmp.path().join("payments");
    checkout(&repo)?;
    let repo = repo.canonicalize()?;
    let target = tmp.path().join("testing");
    assert!(
        Command::new("git")
            .args(["clone", "-q"])
            .arg(&repo)
            .arg(&target)
            .status()?
            .success()
    );
    let path = target.canonicalize()?.display().to_string();
    std::fs::write(repo.join("billing.txt"), "api")?;
    std::fs::write(repo.join("private.txt"), "stay home")?;
    assert!(
        Command::new("git")
            .current_dir(&repo)
            .args(["add", "billing.txt"])
            .status()?
            .success()
    );
    std::fs::write(repo.join("billing.txt"), "api v2")?;
    let (_, home) = spawn_test_node("studio", tmp.path(), None, false).await?;
    let (_, away) = spawn_test_node("staging", tmp.path(), None, false).await?;
    let (ticket, _) = home.create_pairing_ticket(PeerRole::Server, 300).await?;
    away.join_pairing_ticket(&ticket).await?;
    let root = home
        .spawn_session(
            Some("Billing".into()),
            None,
            "mock".into(),
            WorkspaceSpec {
                path: repo.display().to_string(),
                repo_url: None,
            },
            None,
            SessionPolicy::default(),
        )
        .await?;
    let view = home.work_on("local", WorkOp::Overview).await?;
    let id = view["checkouts"]
        .as_object()
        .unwrap()
        .keys()
        .next()
        .unwrap()
        .clone();
    let summary = home
        .work_on(
            "local",
            WorkOp::Git {
                checkout_id: id.clone(),
                command: GitOp::Summary {
                    scope: GitScope::Working,
                    base: None,
                },
            },
        )
        .await?;
    let prepared = home
        .work_on(
            "local",
            WorkOp::Handoff {
                command: HandoffOp::Prepare {
                    checkout_id: id.clone(),
                    stamp: summary["stamp"].as_str().unwrap().to_owned(),
                    paths: vec!["billing.txt".into()],
                },
            },
        )
        .await?;
    let plan = Box::new(HandoffPlan {
        effort: None,
        source_key: prepared["source_key"].as_str().unwrap().to_owned(),
        workspace: path.clone(),
        title: "Integration".into(),
        thread_id: root.thread_id.clone(),
        parent_session_id: root.session_id.clone(),
        driver: "mock".into(),
        model: None,
        permission_mode: Some("ask".into()),
        prompt: String::new(),
        delta: serde_json::from_value(prepared["delta"].clone())?,
    });
    let at_target = |command| home.work_on(&away.node_id, WorkOp::Handoff { command });
    let inspect = |workspace| HandoffOp::Inspect {
        workspace,
        driver: "mock".into(),
        delta: plan.delta.clone().unwrap(),
    };
    assert!(at_target(inspect("/missing".into())).await.is_err());
    let checked = at_target(inspect(path.clone())).await?;
    assert_eq!(checked["restores_index"], true);
    let request = || HandoffOp::Receive {
        request_id: "handoff_a".into(),
        plan: plan.clone(),
    };
    away.save_access(
        &home.node_id,
        PeerAccess {
            spawn: false,
            ..Default::default()
        },
    )
    .await?;
    assert!(at_target(request()).await.is_err());
    away.save_access(&home.node_id, PeerAccess::default())
        .await?;
    let (a, b) = tokio::join!(at_target(request()), at_target(request()));
    let receipt = a?;
    assert_eq!(receipt, b?);
    assert_eq!(receipt["status"], "complete", "{receipt}");
    let received = Path::new(receipt["path"].as_str().unwrap());
    assert_eq!(
        std::fs::read_to_string(received.join("billing.txt"))?,
        "api v2"
    );
    assert_eq!(
        Command::new("git")
            .current_dir(received)
            .args(["show", ":billing.txt"])
            .output()?
            .stdout,
        b"api"
    );
    assert!(!received.join("private.txt").exists());
    assert!(!target.join("billing.txt").exists());
    assert_eq!(
        at_target(HandoffOp::Status {
            request_id: "handoff_a".into()
        })
        .await?,
        receipt
    );
    assert_eq!(away.list_local_sessions()?.len(), 1);
    assert_eq!(
        away.list_local_sessions()?[0].parent_session_id.as_ref(),
        Some(&root.session_id)
    );
    let mapped = away.work_on("local", WorkOp::Overview).await?;
    assert_eq!(mapped["destinations"][&plan.source_key], path);
    let preview = || {
        home.work_on(
            "local",
            WorkOp::Preflight {
                session_id: root.session_id.clone(),
                target: away.node_id.clone(),
                workspace: Some(path.clone()),
            },
        )
    };
    let first = preview().await?;
    assert_eq!(first["files"].as_array().unwrap().len(), 2);
    let confirm = |v: &serde_json::Value| {
        home.work_on(
            "local",
            WorkOp::MoveConfirmed {
                session_id: root.session_id.clone(),
                target: away.node_id.clone(),
                workspace: Some(path.clone()),
                confirmation: v["confirmation"].as_str().unwrap().into(),
            },
        )
    };
    std::fs::write(repo.join("billing.txt"), "api v3")?;
    assert!(confirm(&first).await.is_err());
    assert_eq!(away.list_local_sessions()?.len(), 1);
    let ack = confirm(&preview().await?).await?;
    assert_eq!(ack["session_id"], root.session_id);
    assert_eq!(away.list_local_sessions()?.len(), 2);
    assert!(
        away.list_local_sessions()?
            .iter()
            .all(|s| s.thread_id == root.thread_id)
    );
    assert!(home.list_local_sessions()?.is_empty());
    let view = home.work_on("local", WorkOp::Overview).await?;
    assert_eq!(view["checkouts"][&id]["path"], repo.display().to_string());

    let scratch = home
        .spawn_session(
            None,
            None,
            "mock".into(),
            WorkspaceSpec {
                path: String::new(),
                repo_url: None,
            },
            None,
            SessionPolicy::default(),
        )
        .await?;
    std::fs::write(Path::new(&scratch.workspace_path).join("plan.txt"), "notes")?;
    let ack = home
        .move_session(&scratch.session_id, &away.node_id, None)
        .await?;
    assert_eq!(
        std::fs::read_to_string(Path::new(&ack.workspace).join("plan.txt"))?,
        "notes"
    );
    let dest = away.work_on("local", WorkOp::Overview).await?;
    assert_eq!(dest["scratch"], json!([scratch.session_id]));
    assert_eq!(dest["checkouts"].as_object().unwrap().len(), 2);
    Ok(())
}

#[tokio::test]
async fn extra_folders_are_scoped_to_an_explicit_task_and_session_generation() -> Result<()> {
    let tmp = TempDirGuard::new("agent_folders")?;
    let (_, host) = spawn_test_node("studio", tmp.path(), None, false).await?;
    let start = |driver: &str| {
        host.spawn_session(
            None,
            None,
            driver.to_string(),
            WorkspaceSpec {
                path: String::new(),
                repo_url: None,
            },
            None,
            SessionPolicy::default(),
        )
    };
    // Neither CLI is invoked. The workspace grant precedes a first prompt.
    let s = start("codex").await?;
    let unrelated = start("claude").await?;
    let unsupported = start("mock").await?;
    let folder = tmp.path().join("frontend");
    checkout(&folder)?;
    let attach = |thread_id| {
        host.work_on(
            "local",
            WorkOp::Attach {
                thread_id,
                path: folder.display().to_string(),
                isolated: false,
                base: None,
                branch: None,
            },
        )
    };
    let link = attach(s.thread_id.clone()).await?;
    let other = attach(unrelated.thread_id).await?;
    let id = link["id"].as_str().unwrap().to_string();
    let set = |agent: &wisp_proto::SessionSummary, expected, checkout_ids, share_writes| {
        host.work_on(
            "local",
            WorkOp::AgentWorkspaces {
                session_id: agent.session_id.clone(),
                generation: agent.generation,
                expected,
                checkout_ids,
                share_writes,
            },
        )
    };
    assert!(set(&unsupported, 0, vec![], false).await.is_err());
    assert!(set(&s, 0, vec![id.clone()], false).await.is_err());
    assert!(
        set(&s, 0, vec![other["id"].as_str().unwrap().into()], true)
            .await
            .is_err()
    );
    let saved = set(&s, 0, vec![id.clone()], true).await?;
    assert_eq!(saved["revision"], 1);
    assert!(set(&s, 0, vec![], false).await.is_err());
    assert!(
        host.work_on(
            "local",
            WorkOp::Detach {
                checkout_id: id.clone()
            }
        )
        .await
        .is_err()
    );
    let current = host.work_on("local", WorkOp::Overview).await?;
    assert_eq!(current["agent_workspaces"][&s.session_id], saved);
    assert!(current["agent_workspaces"][&unrelated.session_id].is_null());
    set(&s, 1, vec![], false).await?;
    host.work_on("local", WorkOp::Detach { checkout_id: id })
        .await?;
    Ok(())
}

#[tokio::test]
async fn launch_receipts_do_not_recreate_tasks_or_replay_the_first_prompt() -> Result<()> {
    use serde_json::json;
    let tmp = TempDirGuard::new("launch")?;
    let (_, host) = spawn_test_node("studio", tmp.path(), None, false).await?;
    let work = |op| host.work_on("local", op);
    let status = WorkOp::Launch {
        request_id: "first".into(),
        plan: None,
    };
    assert_eq!(work(status.clone()).await?["status"], "unknown");
    assert!(host.list_local_sessions()?.is_empty());
    let action = |text: &str| {
        serde_json::from_value::<WorkOp>(json!({
        "op":"launch","request_id":"first",
        "plan":{"title":"Plan pricing","driver":"mock","prompt":text,"project":"Billing","project_id":"project_billing"}
    })).unwrap()
    };
    let (a, b) = tokio::join!(work(action("Check pricing")), work(action("Check pricing")));
    let receipt = a?;
    assert_eq!(receipt, b?);
    assert_eq!(receipt["status"], "complete");
    assert_eq!(work(status).await?, receipt);
    assert!(work(action("Different instruction")).await.is_err());
    let agents = host.list_local_sessions()?;
    assert_eq!(agents.len(), 1);
    let row = &agents[0];
    assert_eq!(row.session_id, receipt["session_id"]);
    let state = work(WorkOp::Overview).await?;
    assert_eq!(state["tasks"][&row.thread_id]["objective"], "Check pricing");
    assert_eq!(
        state["tasks"][&row.thread_id]["project_id"],
        "project_billing"
    );
    assert_eq!(state["checkouts"], json!({}));
    assert_eq!(
        host.list_events_after(&row.session_id, 0)?
            .iter()
            .filter(|e| matches!(e.kind, wisp_proto::EventKind::PromptAccepted { .. }))
            .count(),
        1
    );
    let req = RpcRequest::Work {
        action: action("Check pricing"),
    };
    assert!(req.is_mutating());
    for peer in [
        PeerAccess {
            prompt: false,
            ..Default::default()
        },
        PeerAccess {
            spawn: false,
            ..Default::default()
        },
    ] {
        assert!(!peer.permits(&req));
    }
    let restricted = PeerAccess {
        workspace: false,
        ..Default::default()
    };
    let plan = serde_json::from_value(json!({"op":"launch","request_id":"second","plan":{
        "driver":"mock","prompt":"test","title":"Test","folders":[{"path":"/service"}]
    }}))?;
    assert!(!restricted.permits(&RpcRequest::Work { action: plan }));
    host.shutdown().await;
    Ok(())
}
