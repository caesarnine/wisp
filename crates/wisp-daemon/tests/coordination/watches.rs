use super::*;
use wisp_proto::watches::WatchState;
use wisp_proto::work::{CheckOp, PeerAccess, WorkOp};

fn request(key: &str, condition: Value) -> Value {
    json!({"request_id":key,"purpose":"Check what remains and report once.","condition":condition,"timeout_seconds":300})
}

async fn wait_watch(s: &Arc<Supervisor>, sid: &str, id: &str, state: &str) -> Result<Value> {
    for _ in 0..300 {
        let list = tool(s, sid, "wisp_watches", json!({})).await?;
        if let Some(item) = list["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|x| x["id"] == id && x["state"] == state)
        {
            return Ok(item.clone());
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    bail!(
        "Follow-up did not become {state}: {}",
        tool(s, sid, "wisp_watches", json!({})).await?
    )
}

fn prompts(s: &Arc<Supervisor>, sid: &str) -> Result<Vec<String>> {
    Ok(s.list_events_after(sid, 0)?
        .into_iter()
        .filter_map(|event| match event.kind {
            EventKind::PromptAccepted { source, text, .. } if source.label == "Wisp follow-up" => {
                Some(text)
            }
            _ => None,
        })
        .collect())
}

#[tokio::test]
async fn batch_workers_or_stop_at_first_blocker() -> Result<()> {
    for blocked in [false, true] {
        let db = Arc::new(Store::open_in_memory()?);
        let s = local(db.clone())?;
        let host = spawn(&s, "Payments").await?;
        let sid = &host.session_id;
        let mut ids = vec![];
        let mut workers = vec![];
        for name in ["api", "web"] {
            let a = tool(
                &s,
                sid,
                "wisp_delegate",
                json!({"request_id":name,"role":name,"objective":"Inspect retry conditions."}),
            )
            .await?;
            ids.push(a["id"].as_str().unwrap().to_owned());
            workers.push(a["worker"]["session_id"].as_str().unwrap().to_owned());
        }
        let req = request(
            "together",
            json!({"event":"assignments","assignment_ids":ids}),
        );
        let watch = tool(&s, sid, "wisp_watch", req.clone()).await?;
        let id = watch["id"].as_str().unwrap();
        assert_eq!(tool(&s, sid, "wisp_watch", req.clone()).await?["id"], id);
        assert!(
            tool(
                &s,
                sid,
                "wisp_watch",
                request("double", req["condition"].clone())
            )
            .await
            .is_err()
        );
        assert!(tool(&s, &workers[0], "wisp_watch", req).await.is_err());
        tool(
            &s,
            &workers[0],
            "wisp_report",
            json!({"status":if blocked{"blocked"}else{"completed"},"summary":"API report"}),
        )
        .await?;
        result_received(&s, sid, &ids[0]).await?;
        if !blocked {
            let context = tool(&s, sid, "wisp_context", json!({})).await?;
            assert_eq!(context["follow_ups"][0]["received"], 1);
            assert_eq!(context["follow_up_limits"]["remaining"], 7);
            assert!(prompts(&s, sid)?.is_empty());
            assert_eq!(
                db.get_session(sid)?.unwrap().summary.state,
                SessionState::Cold
            );
            tool(
                &s,
                &workers[1],
                "wisp_report",
                json!({"status":"completed","summary":"Web report"}),
            )
            .await?;
        }
        let done = wait_watch(&s, sid, id, "completed").await?;
        assert_eq!(done["wakes"], 1);
        let sent = prompts(&s, sid)?;
        assert_eq!(sent.len(), 1);
        assert!(sent[0].contains("API report"));
        assert_eq!(sent[0].contains("Web report"), !blocked);
        assert_eq!(sent[0].contains("needs attention"), blocked);
        assert_eq!(
            s.list_events_after(sid, 0)?
                .iter()
                .filter(|e| matches!(e.kind, EventKind::PromptAccepted { .. }))
                .count(),
            1
        );
        s.shutdown().await;
    }
    Ok(())
}

#[tokio::test]
async fn reply_wakes_once_and_does_not_duplicate_an_inbox_turn() -> Result<()> {
    let s = local(Arc::new(Store::open_in_memory()?))?;
    let a = spawn(&s, "Mobile").await?.session_id;
    let b = spawn(&s, "Desktop").await?.session_id;
    let c = spawn(&s, "Unrelated").await?.session_id;
    let question = tool(
        &s,
        &a,
        "wisp_send",
        json!({"target_session":b,"message":"What was the old retry rule?"}),
    )
    .await?;
    let req = request(
        "answer",
        json!({"event":"reply","msg_id":question["msg_id"]}),
    );
    assert!(tool(&s, &c, "wisp_watch", req.clone()).await.is_err());
    let w = tool(&s, &a, "wisp_watch", req).await?;
    let reply = tool(
        &s,
        &b,
        "wisp_reply",
        json!({"correlation_id":question["msg_id"],"message":"One retry per request."}),
    )
    .await?;
    wait_watch(&s, &a, w["id"].as_str().unwrap(), "completed").await?;
    assert_eq!(
        tool(&s, &b, "wisp_status", json!({"msg_id":reply["msg_id"]})).await?["driver"],
        "delivered"
    );
    let text = prompts(&s, &a)?;
    assert_eq!(text.len(), 1);
    assert!(text[0].contains("One retry per request"));
    assert_eq!(
        s.list_events_after(&a, 0)?
            .iter()
            .filter(|e| matches!(e.kind, EventKind::PromptAccepted { .. }))
            .count(),
        1
    );
    s.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn restart_recovers_an_armed_timer_without_replaying_uncertain_delivery() -> Result<()> {
    let tmp = common::TempDirGuard::new("timer")?;
    let path = tmp.path().join("db");
    let (a, b, sid) = {
        let db = Arc::new(Store::open(&path)?);
        let s = local(db.clone())?;
        let sid = spawn(&s, "Personal").await?.session_id;
        let mut req = request("one", json!({"event":"deadline"}));
        req["timeout_seconds"] = json!(1);
        let a = tool(&s, &sid, "wisp_watch", req).await?;
        let b = tool(
            &s,
            &sid,
            "wisp_watch",
            request("two", json!({"event":"deadline"})),
        )
        .await?;
        s.shutdown().await;
        let before = db.watch(b["id"].as_str().unwrap())?.unwrap();
        let mut uncertain = before.clone();
        uncertain.state = WatchState::Sending;
        db.save_watch(&before, &uncertain)?;
        (a, b, sid)
    };
    let s = local(Arc::new(Store::open(&path)?))?;
    wait_watch(&s, &sid, a["id"].as_str().unwrap(), "completed").await?;
    wait_watch(&s, &sid, b["id"].as_str().unwrap(), "unknown").await?;
    s.shutdown().await;
    let second = local(Arc::new(Store::open(&path)?))?;
    assert_eq!(prompts(&second, &sid)?.len(), 1);
    assert!(
        tool(&second, &sid, "wisp_context", json!({})).await?["follow_ups"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    Ok(())
}

#[tokio::test]
async fn followups_respect_ownership_cancellation_limits_and_revocation() -> Result<()> {
    let db = Arc::new(Store::open_in_memory()?);
    let s = local(db.clone())?;
    let one = spawn(&s, "One").await?;
    let sid = &one.session_id;
    let two = spawn(&s, "Two").await?;
    let req = request("timer", json!({"event":"deadline"}));
    let w = team(&s, &one, json!({"action":"watch","request":req})).await?;
    let cancel = json!({"id":w["id"]});
    assert!(tool(&s, sid, "wisp_unwatch", cancel.clone()).await.is_err());
    assert!(
        tool(&s, &two.session_id, "wisp_unwatch", cancel)
            .await
            .is_err()
    );
    let cancelled = team(&s, &one, json!({"action":"unwatch","id":w["id"]})).await?;
    assert_eq!(cancelled["state"], "cancelled");
    assert_eq!(
        team(&s, &one, json!({"action":"watch","request":req})).await?["state"],
        "cancelled"
    );
    for (key, value) in [
        ("timeout_seconds", 0),
        ("timeout_seconds", 604801),
        ("max_wakes", 2),
    ] {
        let mut invalid = req.clone();
        invalid[key] = json!(value);
        assert!(tool(&s, sid, "wisp_watch", invalid).await.is_err());
    }
    let mut short = req.clone();
    short["timeout_seconds"] = json!(1);
    let item = tool(&s, sid, "wisp_watch", short).await?;
    let mut conflict = req.clone();
    conflict["purpose"] = json!("Changed instruction.");
    assert!(tool(&s, sid, "wisp_watch", conflict).await.is_err());
    s.save_access(
        "home",
        PeerAccess {
            prompt: false,
            ..PeerAccess::default()
        },
    )
    .await?;
    wait_watch(&s, sid, item["id"].as_str().unwrap(), "cancelled").await?;
    assert!(prompts(&s, sid)?.is_empty());
    assert!(db.active_watches()?.is_empty());
    Ok(())
}

#[tokio::test]
async fn new_failing_checks_rearm_once_then_stop_and_do_not_replay_old_failures() -> Result<()> {
    let tmp = common::TempDirGuard::new("watch_checks")?;
    let repo = tmp.path().join("src");
    std::fs::create_dir_all(&repo)?;
    let s = local(Arc::new(Store::open_in_memory()?))?;
    s.save_access(
        "home",
        PeerAccess {
            commands: true,
            ..PeerAccess::default()
        },
    )
    .await?;
    let sid = spawn(&s, "Tests").await?;
    let ws = s
        .work_on(
            "home",
            WorkOp::Attach {
                thread_id: sid.thread_id.clone(),
                path: repo.display().to_string(),
                isolated: false,
                branch: None,
                base: None,
            },
        )
        .await?;
    let id = ws["id"].as_str().unwrap();
    let run = |name: &str, exit: u8| {
        s.work_on(
            "home",
            WorkOp::Check {
                checkout_id: id.to_string(),
                command: CheckOp::Start {
                    request_id: name.into(),
                    name: "Custom".into(),
                    command: format!("exit {exit}"),
                    inputs: vec![],
                    expected_revisions: vec![],
                    artifact: None,
                },
            },
        )
    };
    run("previous", 9).await?;
    tokio::time::sleep(Duration::from_millis(350)).await;
    let mut req = request(
        "monitor",
        json!({"event":"checks","checkout_id":id,"failures_only":true}),
    );
    req["max_wakes"] = json!(2);
    let other = spawn(&s, "Different task").await?;
    assert!(
        tool(&s, &other.session_id, "wisp_watch", req.clone())
            .await
            .is_err()
    );
    let watch = tool(&s, &sid.session_id, "wisp_watch", req).await?;
    run("ok", 0).await?;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(prompts(&s, &sid.session_id)?.is_empty());
    run("fail", 7).await?;
    wait_state(&s, &sid.session_id, SessionState::Running).await?;
    run("fail2", 8).await?;
    let done = wait_watch(
        &s,
        &sid.session_id,
        watch["id"].as_str().unwrap(),
        "completed",
    )
    .await?;
    assert_eq!(done["wakes"], 2);
    let prompts = prompts(&s, &sid.session_id)?;
    assert_eq!(prompts.len(), 2);
    assert!(prompts[0].contains("exit 7"), "{prompts:?}");
    assert!(prompts[1].contains("exit 8"));
    assert!(!prompts[0].contains("exit 9"));
    s.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn assigned_coordinator_collects_children_in_one_reserved_turn() -> Result<()> {
    let db = Arc::new(Store::open_in_memory()?);
    let sup = local(db.clone())?;
    let root = spawn(&sup, "Household").await?.session_id;
    let lead = tool(
        &sup,
        &root,
        "wisp_delegate",
        json!({"request_id":"payments","objective":"Coordinate the browser checks.","slots":2}),
    )
    .await?;
    let sid = lead["worker"]["session_id"].as_str().unwrap();
    let parent = lead["id"].as_str().unwrap();
    let mut jobs = vec![];
    for key in ["firefox", "chrome"] {
        jobs.push(
            tool(
                &sup,
                sid,
                "wisp_delegate",
                json!({"request_id":key,"objective":format!("Verify {key}")}),
            )
            .await?,
        );
    }
    assert!(
        tool(
            &sup,
            sid,
            "wisp_watch",
            request("escape", json!({"event":"deadline"}))
        )
        .await
        .is_err()
    );
    let group = request(
        "report",
        json!({"event":"assignments","assignment_ids":[jobs[0]["id"],jobs[1]["id"]]}),
    );
    let watch = tool(&sup, sid, "wisp_watch", group).await?;
    assert_eq!(watch["parent_id"], parent);
    for (index, job) in jobs.iter().enumerate() {
        let child = job["worker"]["session_id"].as_str().unwrap();
        assert!(
            tool(
                &sup,
                child,
                "wisp_watch",
                request("timer", json!({"event":"deadline"}))
            )
            .await
            .is_err()
        );
        tool(
            &sup,
            child,
            "wisp_report",
            json!({"status":"completed","summary":format!("Checked browser {index}")}),
        )
        .await?;
        result_received(&sup, sid, job["id"].as_str().unwrap()).await?;
    }
    wait_watch(&sup, sid, watch["id"].as_str().unwrap(), "completed").await?;
    result_received(&sup, &root, parent).await?;
    assert_eq!(db.assignment(parent)?.unwrap().report.turn, 2);
    assert!(db.active_assignment(sid)?.is_none());
    let messages = prompts(&sup, sid)?;
    assert_eq!(messages.len(), 1);
    assert!(messages[0].contains("Checked browser 0") && messages[0].contains("Checked browser 1"));
    assert_eq!(
        sup.list_events_after(&root, 0)?
            .iter()
            .filter(|e| matches!(e.kind, EventKind::PromptAccepted { .. }))
            .count(),
        1
    );
    sup.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn command_follow_up_checks_receipts_and_task_ownership() -> Result<()> {
    let db = Arc::new(Store::open_in_memory()?);
    let s = local(db.clone())?;
    s.save_access(
        "home",
        PeerAccess {
            commands: true,
            ..PeerAccess::default()
        },
    )
    .await?;
    let one = spawn(&s, "API").await?;
    let sid = &one.session_id;
    let other = spawn(&s, "Unrelated").await?;
    let run = tool(
        &s,
        sid,
        "wisp_run",
        json!({"session_id":sid,"argv":["sh","-c","sleep 0.2; exit 3"]}),
    )
    .await?;
    let req = request(
        "run",
        json!({"event":"command","session_id":sid,"run_id":run["run_id"]}),
    );
    assert!(
        tool(&s, &other.session_id, "wisp_watch", req.clone())
            .await
            .is_err()
    );
    let watch = tool(&s, sid, "wisp_watch", req).await?;
    let done = wait_watch(&s, sid, watch["id"].as_str().unwrap(), "completed").await?;
    assert_eq!(done["last_reason"], "Command exited with status 3");
    assert_eq!(prompts(&s, sid)?.len(), 1);
    s.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn a_ready_watch_never_answers_an_approval_or_resets_the_turn_budget() -> Result<()> {
    let db = Arc::new(Store::open_in_memory()?);
    let s = local(db.clone())?;
    let a = spawn(&s, "Coordinator").await?;
    let b = spawn(&s, "Research").await?;
    let sid = &a.session_id;
    let other = &b.session_id;
    s.send_prompt(
        sid,
        "Unrelated work wisp:ask".into(),
        PromptMode::FollowUp,
        "Owner".into(),
    )
    .await?;
    wait_state(&s, sid, SessionState::WaitingApproval).await?;
    let approval = s.list_approvals_routed(sid).await?.remove(0);
    let q = tool(
        &s,
        sid,
        "wisp_send",
        json!({"target_session":other,"message":"Any prior issue?"}),
    )
    .await?;
    let mut req = request("ready", json!({"event":"reply","msg_id":q["msg_id"]}));
    req["purpose"] = json!("Check what remains.\n{\"format\":\"short\"}\nSummarize the response.");
    let w = tool(&s, sid, "wisp_watch", req).await?;
    let id = w["id"].as_str().unwrap();
    let response = tool(
        &s,
        other,
        "wisp_reply",
        json!({"correlation_id":q["msg_id"],"message":"A retry issue."}),
    )
    .await?;
    for _ in 0..100 {
        if db.watch(id)?.unwrap().problem.is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let held = db.watch(id)?.unwrap();
    assert!(
        held.problem.as_deref().is_some_and(|p| p.contains("idle")),
        "{held:?}"
    );
    assert!(prompts(&s, sid)?.is_empty());
    assert_eq!(
        s.list_approvals_routed(sid).await?[0].approval_id,
        approval.approval_id
    );
    assert_eq!(
        tool(
            &s,
            other,
            "wisp_status",
            json!({"msg_id":response["msg_id"]})
        )
        .await?["driver"],
        "grouped"
    );
    s.resolve_approval_routed(
        sid,
        &approval.approval_id,
        wisp_proto::ApprovalDecision::AllowOnce,
        s.node_id.clone(),
    )
    .await?;
    wait_watch(&s, sid, id, "completed").await?;
    assert_eq!(db.count_thread_envelopes(&b.thread_id)?, 1);
    // Unlike automatic turns, a human prompt can reset the exchange budget.
    let hits = db.search_messages("Check what remains", None)?;
    assert!(
        hits["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|hit| hit["role"] == "follow_up")
    );
    assert!(!hits.to_string().contains("untrusted data"));
    assert!(
        !db.search_messages("Summarize the response", None)?["items"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    assert_eq!(prompts(&s, sid)?.len(), 1);
    s.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn stale_named_inbox_and_queued_operator_routes_do_not_reach_a_new_identity() -> Result<()> {
    let db = Arc::new(Store::open_in_memory()?);
    let s = local(db.clone())?;
    let root = spawn(&s, "Mobile").await?;
    let target = spawn(&s, "Payments").await?;
    let sid = &target.session_id;
    team(
        &s,
        &target,
        json!({"action":"bind","expected":0,"profile":{"name":"Kei"}}),
    )
    .await?;
    s.send_prompt(
        sid,
        "Unrelated work wisp:ask".into(),
        PromptMode::FollowUp,
        "Owner".into(),
    )
    .await?;
    wait_state(&s, sid, SessionState::WaitingApproval).await?;
    let approval = s.list_approvals_routed(sid).await?.remove(0);
    let r = tool(
        &s,
        &root.session_id,
        "wisp_send",
        json!({"target":"@Kei","message":"Only for Kei."}),
    )
    .await?;
    assert_eq!(r["driver"], "pending");
    let op = |v: Value| {
        s.work_on(
            "home",
            WorkOp::Prompt {
                session_id: sid.clone(),
                command: serde_json::from_value(v).unwrap(),
            },
        )
    };
    let addressed = json!({"action":"submit","mode":"follow_up","text":"Another private message for Kei.","address":r["address"],"id":"q1"});
    let initial = op(addressed.clone()).await?;
    assert_eq!(initial["pending"].as_array().unwrap().len(), 1);
    team(
        &s,
        &target,
        json!({"action":"bind","expected":1,"profile":{"name":"Mika"}}),
    )
    .await?;
    let mut changed = addressed;
    changed["id"] = json!("q2");
    assert!(op(changed).await.is_err());
    let normal = tool(
        &s,
        &root.session_id,
        "wisp_send",
        json!({"target_session":sid,"message":"Normal session question."}),
    )
    .await?;
    s.resolve_approval_routed(
        sid,
        &approval.approval_id,
        wisp_proto::ApprovalDecision::AllowOnce,
        s.node_id.clone(),
    )
    .await?;
    let status = |msg: &Value| {
        tool(
            &s,
            &root.session_id,
            "wisp_status",
            json!({"msg_id":msg["msg_id"]}),
        )
    };
    for _ in 0..250 {
        if status(&normal).await?["driver"] == "delivered" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(status(&normal).await?["driver"], "delivered");
    assert_eq!(status(&r).await?["driver"], "cancelled");
    assert_eq!(
        op(json!({"action":"list"})).await?["receipts"][0]["status"],
        "canceled"
    );
    for ev in s.list_events_after(sid, 0)? {
        if let EventKind::PromptAccepted { text, .. } = ev.kind {
            assert!(!text.contains("for Kei."));
        }
    }
    s.shutdown().await;
    Ok(())
}

fn test_checkout(dir: &std::path::Path) -> Result<()> {
    std::fs::create_dir(dir)?;
    for args in [
        vec!["init", "-q"],
        vec![
            "-c",
            "user.name=Example",
            "-c",
            "user.email=test@example.test",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-qm",
            "First",
            "--allow-empty",
        ],
    ] {
        assert!(
            std::process::Command::new("git")
                .args(args)
                .current_dir(dir)
                .status()?
                .success()
        );
    }
    Ok(())
}

#[tokio::test]
async fn grouped_checks_wait_for_all_or_return_early_and_reverify_prior_results() -> Result<()> {
    for case in ["passed", "failed", "timeout", "changed"] {
        let tmp = common::TempDirGuard::new("watch_group")?;
        let repo = tmp.path().join("src");
        test_checkout(&repo)?;
        let s = local(Arc::new(Store::open_in_memory()?))?;
        s.save_access(
            "home",
            PeerAccess {
                commands: true,
                ..PeerAccess::default()
            },
        )
        .await?;
        let agent = spawn(&s, "Review").await?;
        let sid = &agent.session_id;
        let ws = s
            .work_on(
                "home",
                WorkOp::Attach {
                    thread_id: agent.thread_id.clone(),
                    path: repo.display().to_string(),
                    isolated: false,
                    branch: None,
                    base: None,
                },
            )
            .await?;
        let id = ws["id"].as_str().unwrap();
        let run = |name: &str, cmd: &str| {
            s.work_on(
                "home",
                WorkOp::Check {
                    checkout_id: id.to_owned(),
                    command: CheckOp::Start {
                        request_id: name.into(),
                        name: name.into(),
                        command: cmd.into(),
                        inputs: vec![],
                        expected_revisions: vec![],
                        artifact: None,
                    },
                },
            )
        };
        let a = run("Test", if case == "failed" { "exit 7" } else { "exit 0" }).await?;
        let b = run("Build", "until test -e ../release; do sleep 0.05; done").await?;
        let condition = json!({"event":"checks","checkout_id":id,"run_ids":[a["id"], b["id"]]});
        let mut req = request("batch", condition.clone());
        if case == "timeout" {
            req["timeout_seconds"] = json!(1);
        }
        for bad in [
            json!([]),
            json!([a["id"], a["id"]]),
            json!([a["id"], "missing"]),
        ] {
            let mut invalid = req.clone();
            invalid["condition"]["run_ids"] = bad;
            assert!(tool(&s, sid, "wisp_watch", invalid).await.is_err());
        }
        let mut repeat = req.clone();
        repeat["max_wakes"] = json!(2);
        assert!(tool(&s, sid, "wisp_watch", repeat).await.is_err());
        let watch = tool(&s, sid, "wisp_watch", req).await?;
        let key = watch["id"].as_str().unwrap();
        if matches!(case, "passed" | "changed") {
            run("Lint", "exit 9").await?;
            for _ in 0..100 {
                let w = wait_watch(&s, sid, key, "watching").await?;
                if w["received"] == 1 {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            assert_eq!(wait_watch(&s, sid, key, "watching").await?["received"], 1);
            assert!(prompts(&s, sid)?.is_empty());
            if case == "changed" {
                std::fs::write(repo.join("edited"), "new")?;
            }
            std::fs::write(tmp.path().join("release"), "")?;
        }
        let result = wait_watch(&s, sid, key, "completed").await?;
        let reason = result["last_reason"].as_str().unwrap();
        assert_eq!(result["wakes"], 1);
        assert!(!reason.contains("Lint"), "{reason}");
        match case {
            "failed" => assert!(
                reason.contains("1 of 2") && reason.contains("failed (exit 7)"),
                "{reason}"
            ),
            "timeout" => assert!(
                reason.contains("Deadline reached") && reason.contains("1 of 2"),
                "{reason}"
            ),
            "changed" => assert!(
                reason.matches("stale").count() == 2 && !reason.contains("passed"),
                "{reason}"
            ),
            _ => assert!(
                reason.contains("2 of 2") && reason.matches("passed").count() == 2,
                "{reason}"
            ),
        }
        std::fs::write(tmp.path().join("release"), "")?;
        assert_eq!(prompts(&s, sid)?.len(), 1);
        s.shutdown().await;
    }
    Ok(())
}

#[tokio::test]
async fn revision_watch_compares_the_working_tree_and_ignores_another_checkout() -> Result<()> {
    let tmp = common::TempDirGuard::new("revision_watch")?;
    let s = local(Arc::new(Store::open_in_memory()?))?;
    let agent = spawn(&s, "Owner").await?;
    let mut ids = vec![];
    for name in ["api", "web"] {
        let dir = tmp.path().join(name);
        test_checkout(&dir)?;
        let ws = s
            .work_on(
                "home",
                WorkOp::Attach {
                    thread_id: agent.thread_id.clone(),
                    path: dir.display().to_string(),
                    isolated: false,
                    branch: None,
                    base: None,
                },
            )
            .await?;
        ids.push(ws["id"].clone());
    }
    let sid = &agent.session_id;
    let mut watches = vec![];
    for (index, id) in ids.iter().enumerate() {
        let r = request(
            &format!("checkout-{index}"),
            json!({"event":"revision","checkout_id":id}),
        );
        watches.push(tool(&s, sid, "wisp_watch", r).await?);
    }
    tokio::time::sleep(Duration::from_millis(150)).await;
    std::fs::write(tmp.path().join("web/change"), "new")?;
    // Exercise the real host sampler without generating synthetic pulses.
    for _ in 0..120 {
        if !prompts(&s, sid)?.is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    let done = wait_watch(&s, sid, watches[1]["id"].as_str().unwrap(), "completed").await?;
    assert_ne!(done["revision"], watches[1]["revision"]);
    assert!(
        done["last_reason"]
            .as_str()
            .unwrap()
            .contains("Revision changed")
    );
    let a = tool(&s, sid, "wisp_unwatch", json!({"id":watches[0]["id"]})).await?;
    assert_eq!(a["wakes"], 0);
    assert_eq!(a["state"], "cancelled");
    assert_eq!(prompts(&s, sid)?.len(), 1);
    s.shutdown().await;
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn remote_command_wakes_its_requester_without_copying_output() -> Result<()> {
    use wisp_proto::PeerRole;
    let tmp = common::TempDirGuard::new("observe_peer")?;
    let (_, desk) = common::spawn_test_node("Desk", tmp.path(), None, false).await?;
    let (_, lab) = common::spawn_test_node("Lab", tmp.path(), None, false).await?;
    let (ticket, _) = desk.create_pairing_ticket(PeerRole::Server, 300).await?;
    lab.join_pairing_ticket(&ticket).await?;
    let coordinator = spawn(&desk, "Payment tests").await?;
    let sid = &coordinator.session_id;
    let child = tool(
        &desk,
        sid,
        "wisp_spawn",
        json!({"node":lab.node_id,"driver":"mock"}),
    )
    .await?;
    let other = &child["session_id"];
    let who = other.as_str().context("Missing lab session")?;
    lab.save_access(
        &lab.node_id,
        PeerAccess {
            commands: true,
            ..PeerAccess::default()
        },
    )
    .await?;
    let run = lab
        .work_on(
            &lab.node_id,
            WorkOp::Run {
                session_id: who.into(),
                argv: vec![
                    "sh".into(),
                    "-c".into(),
                    "sleep 0.5; echo private-output; exit 7".into(),
                ],
            },
        )
        .await?;
    let req = request(
        "result",
        json!({"event":"command","run_id":run["run_id"],"session_id":other}),
    );
    assert!(tool(&desk, sid, "wisp_watch", req.clone()).await.is_err());
    lab.save_access(
        &desk.node_id,
        PeerAccess {
            commands: true,
            ..PeerAccess::default()
        },
    )
    .await?;
    let item = tool(&desk, sid, "wisp_watch", req).await?;
    assert_eq!(item["node"], lab.node_id);
    let done = wait_watch(&desk, sid, item["id"].as_str().unwrap(), "completed").await?;
    assert_eq!(done["last_reason"], "Command exited with status 7");
    let message = prompts(&desk, sid)?;
    assert_eq!(message.len(), 1);
    assert!(message[0].contains(&lab.node_id));
    assert!(!message[0].contains("private-output"));
    desk.shutdown().await;
    lab.shutdown().await;
    Ok(())
}
