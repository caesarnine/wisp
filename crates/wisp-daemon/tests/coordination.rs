//! These exercise the actual MCP dispatcher with scoped tokens. The only
//! simulated component is the provider CLI.
mod common;
use anyhow::{Context, Result, bail};
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
use wisp_daemon::Supervisor;
use wisp_drivers::DriverRegistry;
use wisp_proto::{
    DeltaChannel, EventKind, PromptMode, SessionPolicy, SessionState, SessionSummary, WorkspaceSpec,
};
use wisp_store::Store;

fn local(store: Arc<Store>) -> Result<Arc<Supervisor>> {
    Supervisor::new(
        "home".into(),
        "Home".into(),
        store,
        Arc::new(DriverRegistry::default()),
    )
}

async fn spawn(s: &Arc<Supervisor>, title: &str) -> Result<SessionSummary> {
    s.spawn_session(
        Some(title.into()),
        None,
        "mock".into(),
        WorkspaceSpec {
            path: "".into(),
            repo_url: None,
        },
        None,
        SessionPolicy::default(),
    )
    .await
}

async fn tool(s: &Arc<Supervisor>, sid: &str, name: &str, args: Value) -> Result<Value> {
    let t = s.issue_mcp_token(sid).await;
    s.execute_mcp_tool(sid, &t, name, args).await
}

async fn wait_state(s: &Arc<Supervisor>, sid: &str, state: SessionState) -> Result<()> {
    for _ in 0..250 {
        if s.list_local_sessions()?
            .iter()
            .any(|r| r.session_id == sid && r.state == state)
        {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    bail!("session {sid} did not reach {state:?}")
}

#[tokio::test]
async fn discovery_paginates_without_waking_or_reading_private_events() -> Result<()> {
    let db = Arc::new(Store::open_in_memory()?);
    let sup = local(db.clone())?;
    let lead = spawn(&sup, "Lead").await?.session_id;
    let old = spawn(&sup, "Legacy sign-in").await?.session_id;
    for (channel, text) in [
        (DeltaChannel::Assistant, "Retry after 45 seconds"),
        (DeltaChannel::Reasoning, "Hidden secret"),
        (DeltaChannel::Assistant, "Retry after 15 seconds"),
    ] {
        db.append_event(
            &old,
            EventKind::MessageDelta {
                turn_id: "a".into(),
                channel,
                text: text.into(),
                parent_call_id: None,
            },
            Some(json!({"raw":"secret"})),
        )?;
    }
    db.set_archived(&old, true)?;
    let search = tool(&sup, &lead, "wisp_search", json!({"query":"45 seconds"})).await?;
    assert_eq!(search["hosts"][0]["items"][0]["session_id"], old);
    let h = tool(
        &sup,
        &lead,
        "wisp_history",
        json!({"session_id":old,"limit":1}),
    )
    .await?;
    assert!(!h.to_string().contains("secret"));
    assert!(
        h["items"][0]["text"]
            .as_str()
            .unwrap()
            .contains("15 seconds")
    );
    let h2 = tool(
        &sup,
        &lead,
        "wisp_history",
        json!({"session_id":old,"before":h["before"]}),
    )
    .await?;
    assert!(
        h2["items"][0]["text"]
            .as_str()
            .unwrap()
            .contains("45 seconds")
    );
    assert_eq!(
        db.get_session(&old)?.unwrap().summary.state,
        SessionState::Cold
    );
    let other = tool(
        &sup,
        &lead,
        "wisp_agents",
        json!({"query":"legacy","limit":1}),
    )
    .await?;
    assert_eq!(other["hosts"][0]["items"][0]["archived"], true);
    // Archiving the whole task is independent of archiving a session.
    let old_session = db.set_archived(&old, false)?;
    db.edit_work(
        &format!("task:{}", old_session.thread_id),
        |task: &mut wisp_proto::work::Task| {
            task.archived = true;
            Ok(())
        },
    )?;
    let row =
        &tool(&sup, &lead, "wisp_agents", json!({"query":"legacy"})).await?["hosts"][0]["items"][0];
    assert_eq!(row["archived"], true);
    assert_eq!(row["available"], false);
    let refused = tool(
        &sup,
        &lead,
        "wisp_delegate",
        json!({
            "request_id":"archived","target_session":old,"objective":"Answer a question."
        }),
    )
    .await?;
    assert_eq!(refused["report"]["phase"], "failed");
    assert!(
        refused["report"]["summary"]
            .as_str()
            .unwrap()
            .contains("archived")
    );
    assert_eq!(
        db.get_session(&old)?.unwrap().summary.state,
        SessionState::Cold
    );
    let child = tool(&sup, &lead, "wisp_spawn", json!({"driver":"mock"})).await?;
    let sid = child["session_id"].as_str().unwrap();
    assert!(
        tool(&sup, sid, "wisp_history", json!({"session_id":old}))
            .await
            .is_err()
    );
    assert_eq!(
        tool(&sup, sid, "wisp_search", json!({"query":"45 seconds"})).await?["hosts"][0]["items"],
        json!([])
    );
    assert!(
        sup.execute_mcp_tool(sid, "fake", "wisp_context", json!({}))
            .await
            .is_err()
    );
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn restricted_children_receive_only_their_authorized_opening_prompt() -> Result<()> {
    use wisp_proto::{PeerRole, work::WorkOp};
    let tmp = common::TempDirGuard::new("restricted-children")?;
    let (_, home) = common::spawn_test_node("Desk", tmp.path(), None, false).await?;
    let (_, lab) = common::spawn_test_node("Lab", tmp.path(), None, false).await?;
    let (ticket, _) = home.create_pairing_ticket(PeerRole::Server, 300).await?;
    lab.join_pairing_ticket(&ticket).await?;
    let lead = spawn(&home, "Restricted lead").await?;
    let sid = &lead.session_id;
    home.work_on(
        &home.node_id,
        WorkOp::InboxPolicy {
            session_id: sid.clone(),
            generation: lead.generation,
            expected: false,
            replies_only: true,
        },
    )
    .await?;
    for (index, target) in [&home, &lab].into_iter().enumerate() {
        let child = tool(
            &home,
            sid,
            "wisp_spawn",
            json!({
                "node":target.node_id,"driver":"mock","prompt":"Read the last change."
            }),
        )
        .await?;
        assert_eq!(child["prompt_receipt"]["driver"], "delivered", "{child}");
        let tracked = tool(
            &home,
            sid,
            "wisp_delegate",
            json!({
                "request_id":format!("restricted_{index}"),"node":target.node_id,"driver":"mock",
                "objective":"Check formatting."
            }),
        )
        .await?;
        let worker = tracked["worker"]["session_id"]
            .as_str()
            .context("Missing restricted worker")?;
        for session in [child["session_id"].as_str().unwrap(), worker] {
            let ctx = tool(target, session, "wisp_context", json!({})).await?;
            assert_eq!(ctx["replies_only"], true);
            assert_eq!(ctx["can_spawn"], false);
            assert!(
                tool(
                    &home,
                    sid,
                    "wisp_send",
                    json!({
                        "target_session":session,"message":"Uninvited second request."
                    })
                )
                .await
                .is_err()
            );
            let events = target.list_events_after(session, 0)?;
            assert_eq!(events.iter().filter(|e| matches!(&e.kind,
                EventKind::PromptAccepted {source,..} if source.session_id.as_ref()==Some(sid)
            )).count(),1);
            assert_eq!(
                events
                    .iter()
                    .filter(|e| matches!(e.kind, EventKind::EnvelopeReceived { .. }))
                    .count(),
                1
            );
        }
        result_received(&home, sid, tracked["id"].as_str().unwrap()).await?;
        assert_eq!(
            tool(
                &home,
                sid,
                "wisp_status",
                json!({"assignment_id":tracked["id"]})
            )
            .await?["report"]["phase"],
            "returned"
        );
    }
    Ok(())
}

#[tokio::test]
async fn live_steer_preserves_authorship_and_does_not_start_a_followup() -> Result<()> {
    let db = Arc::new(Store::open_in_memory()?);
    let sup = local(db.clone())?;
    let lead = spawn(&sup, "Auth lead").await?.session_id;
    let child = tool(
        &sup,
        &lead,
        "wisp_spawn",
        json!({"driver":"mock","prompt":"Read the retry policy"}),
    )
    .await?;
    let sid = child["session_id"].as_str().unwrap();
    let steer = tool(
        &sup,
        &lead,
        "wisp_send",
        json!({"target_session":sid,"message":"Include mobile","interrupt":true}),
    )
    .await?;
    assert_eq!(steer["status"], "acked");
    assert_eq!(steer["driver"], "delivered");
    let receipt = tool(
        &sup,
        &lead,
        "wisp_status",
        json!({"msg_id":steer["msg_id"]}),
    )
    .await?;
    assert_eq!(receipt["driver"], "delivered");
    assert!(
        tool(&sup, sid, "wisp_status", json!({"msg_id":steer["msg_id"]}))
            .await
            .is_err()
    );
    wait_state(&sup, sid, SessionState::Idle).await?;
    let events = sup.list_events_after(sid, 0)?;
    let mut prompts = 0;
    for e in &events {
        if let EventKind::PromptAccepted { source, mode, .. } = &e.kind {
            assert_eq!(source.session_id.as_deref(), Some(lead.as_str()));
            assert_eq!(
                *mode,
                if prompts == 0 {
                    PromptMode::FollowUp
                } else {
                    PromptMode::Steer
                }
            );
            prompts += 1;
        }
    }
    assert_eq!(prompts, 2);
    assert_eq!(
        events
            .iter()
            .filter(|e| matches!(e.kind, EventKind::TurnCompleted { .. }))
            .count(),
        1
    );
    assert!(
        tool(
            &sup,
            &lead,
            "wisp_send",
            json!({"target_session":sid,"message":"Late","interrupt":true})
        )
        .await
        .is_err()
    );
    assert!(db.next_pending_inbox(sid)?.is_none());
    Ok(())
}

async fn result_received(s: &Arc<Supervisor>, sid: &str, id: &str) -> Result<()> {
    for _ in 0..300 {
        if s.list_events_after(sid,0)?.iter().any(|ev|
            matches!(&ev.kind,EventKind::EnvelopeReceived{envelope} if envelope.correlation_id.as_deref()==Some(id))) {
            return Ok(())
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    bail!(
        "No result {id} on {sid}: {}",
        tool(s, sid, "wisp_status", json!({"assignment_id":id})).await?
    )
}

#[tokio::test]
async fn delegate_once_and_return_attributed_result_across_tasks() -> Result<()> {
    let db = Arc::new(Store::open_in_memory()?);
    let sup = local(db.clone())?;
    let lead = spawn(&sup, "Payments").await?;
    let args = json!({"request_id":"once","objective":"Recheck retries","new_task":true,"role":"Protocol reader","acceptance":"Cite the spec."});
    let (a, b) = tokio::join!(
        tool(&sup, &lead.session_id, "wisp_delegate", args.clone()),
        tool(&sup, &lead.session_id, "wisp_delegate", args.clone())
    );
    let a = a?;
    assert_eq!(a["id"], b?["id"]);
    assert_eq!(sup.list_local_sessions()?.len(), 2);
    assert_eq!(a["report"]["phase"], "running", "{a}");
    let id = a["id"].as_str().unwrap();
    let worker = a["worker"]["session_id"].as_str().unwrap();
    let other = db.get_session(worker)?.unwrap();
    assert_ne!(lead.thread_id, other.summary.thread_id);
    assert!(other.summary.parent_session_id.is_none());
    assert!(!other.policy.can_spawn);
    let ctx = tool(&sup, worker, "wisp_context", json!({})).await?;
    assert_eq!(ctx["task"]["objective"], "Recheck retries");
    assert!(ctx["task"]["project_id"].is_null());
    assert_eq!(
        ctx["assignments"][0]["requester"]["session_id"],
        lead.session_id
    );
    let mut diff = args.clone();
    diff["objective"] = json!("different");
    assert!(
        tool(&sup, &lead.session_id, "wisp_delegate", diff)
            .await
            .is_err()
    );
    let report = json!({"status":"completed","summary":"Requires idempotency","assignment_id":id});
    assert!(
        tool(&sup, &lead.session_id, "wisp_report", report.clone())
            .await
            .is_err()
    );
    db.append_event(
        worker,
        EventKind::ToolCallOutput {
            call_id: "run_fiction".into(),
            output: json!({"exit_code":0}),
            is_error: false,
            parent_call_id: None,
        },
        None,
    )?;
    assert!(
        tool(
            &sup,
            worker,
            "wisp_report",
            json!({"status":"completed","summary":"passed","evidence":[{"run_id":"run_fiction"}]})
        )
        .await
        .is_err()
    );
    let progress = tool(
        &sup,
        worker,
        "wisp_report",
        json!({"status":"progress","summary":"Checking retries."}),
    )
    .await?;
    assert_eq!(progress["report"]["phase"], "running");
    assert_eq!(
        db.get_session(&lead.session_id)?.unwrap().summary.state,
        SessionState::Cold
    );
    let receipt = tool(&sup, worker, "wisp_report", report).await?;
    assert_eq!(receipt["report"]["phase"], "completed");
    result_received(&sup, &lead.session_id, id).await?;
    wait_state(&sup, worker, SessionState::Idle).await?;
    let same = tool(&sup, &lead.session_id, "wisp_delegate", args).await?;
    assert_eq!(same["report"], receipt["report"]);
    let events = sup.list_events_after(&lead.session_id, 0)?;
    assert_eq!(events.iter().filter(|ev|matches!(&ev.kind,EventKind::EnvelopeReceived{envelope} if envelope.correlation_id.as_deref()==Some(id))).count(),1);
    assert!(events.iter().any(|ev|matches!(&ev.kind,EventKind::PromptAccepted{source,..} if source.session_id.as_deref()==Some(worker))));
    Ok(())
}

#[tokio::test]
async fn grants_are_split_not_multiplied_and_children_wake_their_parent() -> Result<()> {
    let db = Arc::new(Store::open_in_memory()?);
    let sup = local(db.clone())?;
    let root = spawn(&sup, "Root").await?.session_id;
    let a=tool(&sup,&root,"wisp_delegate",json!({"request_id":"pod","role":"Accessibility","objective":"Read documentation","slots":3})).await?;
    let parent = a["worker"]["session_id"].as_str().unwrap();
    let sub = json!({"request_id":"review","role":"Screen reader specialist","objective":"Check names","slots":2});
    assert!(
        tool(&sup, &root, "wisp_delegate", sub.clone())
            .await
            .is_err()
    );
    let r = tool(&sup, parent, "wisp_delegate", sub.clone()).await?;
    assert_eq!(r["parent_id"], a["id"]);
    let reviewer = r["worker"]["session_id"].as_str().unwrap();
    assert_eq!(
        tool(&sup, parent, "wisp_context", json!({})).await?["delegation"]["available"],
        0
    );
    let cycle = json!({"request_id":"cycle","target_session":root,"objective":"Ask the top-level coordinator to work on its own request."});
    assert!(tool(&sup, reviewer, "wisp_delegate", cycle).await.is_err());
    assert!(
        tool(&sup, reviewer, "wisp_delegate", sub.clone())
            .await
            .is_err()
    );
    assert!(
        tool(&sup, parent, "wisp_spawn", json!({"driver":"mock"}))
            .await
            .is_err()
    );
    assert!(
        tool(
            &sup,
            parent,
            "wisp_report",
            json!({"summary":"Done","status":"completed"})
        )
        .await
        .is_err()
    );
    assert!(
        tool(&sup, &root, "wisp_stop", json!({"assignment_id":a["id"]}))
            .await
            .is_err()
    );
    let check = tool(
        &sup,
        reviewer,
        "wisp_delegate",
        json!({
           "request_id":"compat","objective":"Check compatibility","slots":1
        }),
    )
    .await?;
    let checker = check["worker"]["session_id"].as_str().unwrap();
    let leaf = tool(
        &sup,
        checker,
        "wisp_delegate",
        json!({
           "request_id":"last","objective":"Inspect the compatibility table"
        }),
    )
    .await?;
    let last = leaf["worker"]["session_id"].as_str().unwrap();
    assert_eq!(leaf["ancestors"], json!([root, parent, reviewer]));
    assert_eq!(leaf["parent_id"], check["id"]);
    assert!(
        tool(
            &sup,
            last,
            "wisp_delegate",
            json!({"request_id":"over","objective":"More"})
        )
        .await
        .is_err()
    );
    assert_eq!(sup.list_sessions()?.len(), 5);
    result_received(&sup, checker, leaf["id"].as_str().unwrap()).await?;
    result_received(&sup, reviewer, check["id"].as_str().unwrap()).await?;
    result_received(&sup, parent, r["id"].as_str().unwrap()).await?;
    result_received(&sup, &root, a["id"].as_str().unwrap()).await?;
    let final_status = tool(&sup, &root, "wisp_status", json!({"assignment_id":a["id"]})).await?;
    assert_eq!(final_status["report"]["phase"], "returned");
    assert_eq!(final_status["report"]["turn"], 2);
    assert_eq!(final_status["report"]["evidence"], json!([]));
    assert!(db.active_assignment(parent)?.is_none());
    Ok(())
}

#[tokio::test]
async fn concurrent_siblings_share_capacity_and_each_result_reaches_the_lead_once() -> Result<()> {
    use futures_util::future::join_all;
    let db = Arc::new(Store::open_in_memory()?);
    let sup = local(db.clone())?;
    let root = spawn(&sup, "Personal").await?.session_id;
    let lead = tool(
        &sup,
        &root,
        "wisp_delegate",
        json!({"request_id":"web","objective":"Coordinate the browser checks","slots":3}),
    )
    .await?;
    let sid = lead["worker"]["session_id"].as_str().unwrap();
    // Race more distinct requests than the lead has room for. A rejected
    // reservation must not create a session or consume a second turn.
    let requests = (1..=5).map(|i| {
        tool(
            &sup,
            sid,
            "wisp_delegate",
            json!({"request_id":format!("browser-{i}"),"objective":format!("Inspect browser {i}")}),
        )
    });
    let mut workers = Vec::new();
    for result in join_all(requests).await {
        match result {
            Ok(job) => {
                assert_eq!(job["parent_id"], lead["id"]);
                workers.push(job["worker"]["session_id"].as_str().unwrap().to_owned());
            }
            Err(e) => assert!(e.to_string().contains("limit reached"), "{e}"),
        }
    }
    assert_eq!(workers.len(), 3);
    assert_eq!(sup.list_local_sessions()?.len(), 5);
    let outcomes = ["completed", "failed", "blocked"];
    let reports = workers.iter().zip(outcomes).map(|(worker, status)| {
        tool(
            &sup,
            worker,
            "wisp_report",
            json!({"status":status,"summary":format!("Browser check {status}")}),
        )
    });
    for (report, outcome) in join_all(reports).await.into_iter().zip(outcomes) {
        let report = report?;
        assert_eq!(report["report"]["phase"], outcome);
        result_received(&sup, sid, report["id"].as_str().unwrap()).await?;
    }
    result_received(&sup, &root, lead["id"].as_str().unwrap()).await?;
    let events = sup.list_events_after(sid, 0)?;
    for worker in workers {
        assert_eq!(
            events
                .iter()
                .filter(|e| matches!(&e.kind, EventKind::PromptAccepted{source,..}
                if source.session_id.as_ref() == Some(&worker)))
                .count(),
            1
        );
    }
    let final_job = db.assignment(lead["id"].as_str().unwrap())?.unwrap();
    assert_eq!(final_job.report.turn, 4);
    assert_eq!(
        final_job.report.phase,
        wisp_proto::assignments::Phase::Returned
    );
    assert_eq!(
        tool(&sup, &root, "wisp_context", json!({})).await?["delegation"]["available"],
        4
    );
    Ok(())
}

#[tokio::test]
async fn existing_lead_can_use_reserved_slots_without_a_new_task_or_permission_change() -> Result<()>
{
    let db = Arc::new(Store::open_in_memory()?);
    let sup = local(db.clone())?;
    let personal = spawn(&sup, "Personal").await?;
    let project = spawn(&sup, "API").await?;
    let limited = tool(
        &sup,
        &personal.session_id,
        "wisp_spawn",
        json!({"driver":"mock"}),
    )
    .await?;
    let page = tool(&sup, &personal.session_id, "wisp_agents", json!({})).await?;
    let candidates = page["hosts"][0]["items"].as_array().unwrap();
    let candidate = |sid: &str| {
        candidates
            .iter()
            .find(|row| row["session_id"] == sid)
            .unwrap()
    };
    let lead = candidate(&project.session_id);
    assert_eq!(lead["driver_health"], "ready");
    assert_eq!(lead["supports_steer"], true);
    assert_eq!(lead["available"], true);
    assert_eq!(lead["accepts_slots"], true);
    let worker = candidate(limited["session_id"].as_str().unwrap());
    assert_eq!(worker["available"], true);
    assert_eq!(worker["accepts_slots"], false);
    let delegated = tool(
        &sup,
        &personal.session_id,
        "wisp_delegate",
        json!({
            "target_session":limited["session_id"], "request_id":"restricted",
            "slots":1, "objective":"Coordinate this"
        }),
    )
    .await?;
    assert_eq!(delegated["report"]["phase"], "failed");
    let job = tool(
        &sup,
        &personal.session_id,
        "wisp_delegate",
        json!({
            "target_session":project.session_id, "request_id":"project", "slots":1,
            "objective":"Check caching", "acceptance":"Explain how responses expire."
        }),
    )
    .await?;
    let ctx = tool(&sup, &project.session_id, "wisp_context", json!({})).await?;
    assert_eq!(ctx["delegation"]["available"], 1, "{ctx}");
    assert_eq!(
        ctx["assignments"][0]["acceptance"],
        "Explain how responses expire."
    );
    assert_eq!(ctx["delegation"]["may_reserve_slots"], false);
    let worker = tool(
        &sup,
        &project.session_id,
        "wisp_delegate",
        json!({"request_id":"headers","objective":"Check headers"}),
    )
    .await?;
    assert_eq!(worker["worker"]["thread_id"], project.thread_id);
    assert_ne!(personal.thread_id, project.thread_id);
    let page = tool(
        &sup,
        &personal.session_id,
        "wisp_agents",
        json!({"query":project.session_id}),
    )
    .await?;
    let lead = &page["hosts"][0]["items"][0];
    assert_eq!(lead["assignment"]["id"], job["id"]);
    assert_eq!(lead["assignment"]["requester"], personal.session_id);
    assert_eq!(lead["available"], false);
    assert_eq!(lead["accepts_slots"], false);
    let ctx = tool(&sup, &project.session_id, "wisp_context", json!({})).await?;
    assert_eq!(ctx["delegation"]["available"], 0);
    assert!(
        tool(
            &sup,
            &project.session_id,
            "wisp_delegate",
            json!({"request_id":"overflow","objective":"More"})
        )
        .await
        .is_err()
    );
    result_received(&sup, &project.session_id, worker["id"].as_str().unwrap()).await?;
    // This reply wakes the same assignment. Old controls must expire,
    // even though the session, generation and assignment ID all match.
    assert_eq!(job["report"]["turn"], 1);
    tokio::time::timeout(Duration::from_secs(4), async {
        loop {
            if db
                .active_assignment(&project.session_id)?
                .is_some_and(|a| a.report.turn == 2)
            {
                return Ok::<_, anyhow::Error>(());
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await??;
    let stale = json!({"assignment_id":job["id"],"expected_turn":1});
    for command in ["wisp_stop", "wisp_steer"] {
        let mut args = stale.clone();
        if command == "wisp_steer" {
            args["message"] = json!("Too late to change the assignment");
        }
        let failure = tool(&sup, &personal.session_id, command, args)
            .await
            .unwrap_err();
        assert!(failure.to_string().contains("turn changed"), "{failure}");
    }
    assert!(
        team(
            &sup,
            &personal,
            json!({"action":"stop","assignment_id":job["id"],"expected_turn":1})
        )
        .await
        .is_err()
    );
    result_received(&sup, &personal.session_id, job["id"].as_str().unwrap()).await?;
    let ctx = tool(&sup, &personal.session_id, "wisp_context", json!({})).await?;
    assert_eq!(ctx["delegation"]["available"], 4);
    assert!(
        db.get_session(&project.session_id)?
            .unwrap()
            .policy
            .can_spawn
    );
    Ok(())
}

#[tokio::test]
async fn only_the_requester_can_steer_or_stop_and_only_that_turn() -> Result<()> {
    let sup = local(Arc::new(Store::open_in_memory()?))?;
    let root = spawn(&sup, "Lead").await?.session_id;
    let other = spawn(&sup, "Other").await?.session_id;
    let old = spawn(&sup, "Previous work").await?;
    let row=tool(&sup,&root,"wisp_delegate",json!({"request_id":"use_old","target_session":old.session_id,"objective":"Check behavior"})).await?;
    let mut args = json!({"assignment_id":row["id"]});
    args["expected_turn"] = row["report"]["turn"].clone();
    assert_eq!(row["worker"]["thread_id"], old.thread_id);
    assert!(tool(&sup, &other, "wisp_stop", args.clone()).await.is_err());
    args["message"] = json!("Focus on keyboard");
    let steer = tool(&sup, &root, "wisp_steer", args.clone()).await?;
    assert_eq!(steer["driver"], "delivered");
    tokio::time::sleep(Duration::from_millis(75)).await;
    tool(&sup, &root, "wisp_stop", args.clone()).await?;
    result_received(&sup, &root, row["id"].as_str().unwrap()).await?;
    let done = tool(&sup, &root, "wisp_status", args.clone()).await?;
    assert_eq!(done["report"]["phase"], "stopped");
    assert!(tool(&sup, &root, "wisp_steer", args.clone()).await.is_err());
    wait_state(&sup, &old.session_id, SessionState::Idle).await?;
    sup.send_prompt(
        &old.session_id,
        "Show progress".into(),
        PromptMode::FollowUp,
        "Operator".into(),
    )
    .await?;
    assert!(tool(&sup, &root, "wisp_stop", args).await.is_err());
    assert_eq!(
        sup.list_local_sessions()?
            .iter()
            .find(|s| s.session_id == old.session_id)
            .unwrap()
            .state,
        SessionState::Running
    );
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn withdraw_just_one_pending_question_and_route_the_other_reply() -> Result<()> {
    use wisp_proto::{ApprovalDecision, PeerRole};
    let temp = common::TempDirGuard::new("withdraw")?;
    let (_, home) = common::spawn_test_node("Home", temp.path(), None, false).await?;
    let (_, lab) = common::spawn_test_node("Lab", temp.path(), None, false).await?;
    let sender = spawn(&home, "Coordinator").await?.session_id;
    let other = spawn(&home, "Other").await?.session_id;
    let target = spawn(&lab, "Tests").await?.session_id;
    let (ticket, _) = home.create_pairing_ticket(PeerRole::Server, 300).await?;
    lab.join_pairing_ticket(&ticket).await?;
    lab.send_prompt(
        &target,
        "Unrelated work wisp:ask".into(),
        PromptMode::FollowUp,
        "Owner".into(),
    )
    .await?;
    wait_state(&lab, &target, SessionState::WaitingApproval).await?;
    let pending = lab.list_approvals_routed(&target).await?;
    // Pairing establishes transport first. Wait for the directory to include
    // the remote conversation before addressing a message by session ID.
    tokio::time::timeout(Duration::from_secs(5), async {
        while !home.list_sessions()?.iter().any(|s| s.session_id == target) {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        Ok::<_, anyhow::Error>(())
    })
    .await??;
    let ask = |body: &str| json!({"target_session":target, "message":body});
    let first = tool(&home, &sender, "wisp_send", ask("Obsolete question")).await?;
    let second = tool(&home, &sender, "wisp_send", ask("Check mobile behavior")).await?;
    assert_eq!(first["driver"], "pending");
    assert_eq!(second["driver"], "pending");
    let obsolete = json!({"msg_id":first["msg_id"]});
    assert!(
        tool(&home, &other, "wisp_withdraw", obsolete.clone())
            .await
            .is_err()
    );
    for _ in 0..2 {
        let cancelled = tool(&home, &sender, "wisp_withdraw", obsolete.clone()).await?;
        assert_eq!(cancelled["status"], "withdrawn");
    }
    let options = tool(&lab, &target, "wisp_context", json!({})).await?;
    assert_eq!(options["reply_options"].as_array().unwrap().len(), 1);
    assert_eq!(options["reply_options"][0]["delivery"], "pending");
    assert!(options["reply_options"][0]["excerpt"].is_null());
    assert_eq!(
        options["reply_options"][0]["correlation_id"],
        second["msg_id"]
    );
    let reply =
        |msg: &Value| json!({"correlation_id":msg["msg_id"], "message":"Checked on this host."});
    assert!(
        tool(&lab, &target, "wisp_reply", reply(&first))
            .await
            .is_err()
    );
    assert_eq!(
        lab.list_approvals_routed(&target).await?[0].approval_id,
        pending[0].approval_id
    );
    lab.resolve_approval_routed(
        &target,
        &pending[0].approval_id,
        ApprovalDecision::AllowOnce,
        lab.node_id.clone(),
    )
    .await?;
    let wanted = json!({"msg_id":second["msg_id"]});
    let mut state = String::new();
    for _ in 0..150 {
        let status = tool(&home, &sender, "wisp_status", wanted.clone()).await?;
        state = status["driver"].as_str().unwrap().into();
        if state == "delivered" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(state, "delivered");
    assert!(tool(&home, &sender, "wisp_withdraw", wanted).await.is_err());
    let options = tool(&lab, &target, "wisp_context", json!({})).await?;
    assert_eq!(
        options["reply_options"][0]["excerpt"],
        "Check mobile behavior"
    );
    let answer = tool(&lab, &target, "wisp_reply", reply(&second)).await?;
    assert_eq!(answer["target_session"], sender);
    assert_eq!(answer["driver"], "delivered");
    let history = tool(&home, &sender, "wisp_history", json!({"session_id":sender})).await?;
    let received = history["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["msg_id"] == answer["msg_id"])
        .expect("linked answer");
    assert_eq!(received["correlation_id"], second["msg_id"]);
    let events = lab.list_events_after(&target, 0)?;
    let prompts: Vec<_> = events
        .iter()
        .filter_map(|e| match &e.kind {
            EventKind::PromptAccepted { text, .. } => Some(text),
            _ => None,
        })
        .collect();
    assert_eq!(prompts.len(), 2);
    assert!(prompts[0].contains("Unrelated work"));
    assert!(prompts[1].contains("Check mobile behavior"));
    assert!(!prompts.iter().any(|p| p.contains("Obsolete question")));
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn assignment_round_trip_and_remote_access_revocation() -> Result<()> {
    use wisp_proto::{PeerRole, work::PeerAccess};
    let root = common::TempDirGuard::new("collab")?;
    let (_, a) = common::spawn_test_node("Home", root.path(), None, false).await?;
    let (_, b) = common::spawn_test_node("Lab", root.path(), None, false).await?;
    let (ticket, _) = a.create_pairing_ticket(PeerRole::Server, 300).await?;
    b.join_pairing_ticket(&ticket).await?;
    let lead = spawn(&a, "Lead").await?;
    let row = tool(
        &a,
        &lead.session_id,
        "wisp_delegate",
        json!({"request_id":"lab","node":b.node_id,"objective":"Review retries","driver":"mock"}),
    )
    .await?;
    assert_eq!(row["worker"]["node"], b.node_id, "{row}");
    let worker = row["worker"]["session_id"].as_str().unwrap();
    assert_eq!(b.list_local_sessions()?[0].thread_id, lead.thread_id);
    let status = tool(
        &a,
        &lead.session_id,
        "wisp_status",
        json!({"assignment_id":row["id"]}),
    )
    .await?;
    assert_eq!(status["report"]["phase"], "running", "{status}");
    assert_eq!(status["report"]["turn"], 1);
    let ctx = tool(&b, worker, "wisp_context", json!({})).await?;
    assert_eq!(ctx["assignments"][0]["requester"]["node"], a.node_id);
    let progress = tool(
        &b,
        worker,
        "wisp_report",
        json!({
            "status":"progress","summary":"Reading the retry policy."
        }),
    )
    .await?;
    assert_eq!(progress["report"]["turn"], 1);
    assert_ne!(progress["report"]["version"], status["report"]["version"]);
    let steer = tool(&a, &lead.session_id, "wisp_steer", json!({
        "assignment_id":row["id"],"expected_turn":status["report"]["turn"],"message":"Check old clients too."
    })).await?;
    assert_eq!(steer["driver"], "delivered");
    let post = tool(
        &b,
        worker,
        "wisp_post",
        json!({"request_id":"note","body":"Server reachable"}),
    )
    .await?;
    assert_eq!(post["node"], a.node_id);
    let read = tool(&a, &lead.session_id, "wisp_read", json!({})).await?;
    assert_eq!(read["items"][0]["author"]["node"], b.node_id);
    assert_eq!(read["items"][0]["author"]["session_id"], worker);
    let result = tool(
        &b,
        worker,
        "wisp_report",
        json!({"status":"blocked","summary":"Need a fixture."}),
    )
    .await?;
    result_received(&a, &lead.session_id, row["id"].as_str().unwrap()).await?;
    let updated = tool(
        &a,
        &lead.session_id,
        "wisp_status",
        json!({"assignment_id":row["id"]}),
    )
    .await?;
    assert_eq!(result["report"], updated["report"]);
    assert_eq!(updated["decision"], "open");
    let status = || {
        tool(
            &a,
            &lead.session_id,
            "wisp_status",
            json!({"assignment_id": row["id"]}),
        )
    };
    let unrelated = spawn(&a, "Different task").await?;
    assert!(
        tool(
            &a,
            &unrelated.session_id,
            "wisp_status",
            json!({"assignment_id":row["id"]})
        )
        .await
        .is_err()
    );
    b.work_on(
        &b.node_id,
        wisp_proto::work::WorkOp::Decision {
            assignment_id: row["id"].as_str().unwrap().into(),
            version: updated["report"]["version"].as_u64().unwrap(),
            expected: 0,
            action: wisp_proto::work::DecisionAction::Resolve,
        },
    )
    .await?;
    let resolved = status().await?;
    assert_eq!(resolved["decision"], "resolved");
    assert_eq!(resolved["report"], updated["report"]);
    let search = tool(
        &a,
        &lead.session_id,
        "wisp_search",
        json!({"query":"Review retries","node":b.node_id}),
    )
    .await?;
    assert_eq!(
        search["hosts"][0]["items"][0]["session_id"], worker,
        "{search}"
    );
    b.save_access(
        &a.node_id,
        PeerAccess {
            workspace: false,
            spawn: false,
            ..PeerAccess::default()
        },
    )
    .await?;
    let after = tool(
        &a,
        &lead.session_id,
        "wisp_search",
        json!({"query":"Review retries","node":b.node_id}),
    )
    .await?;
    assert_eq!(after["partial"], true);
    assert_eq!(status().await?["decision"], "unavailable");
    let blocked = tool(
        &a,
        &lead.session_id,
        "wisp_delegate",
        json!({"request_id":"lab2","node":b.node_id,"objective":"Do more","driver":"mock"}),
    )
    .await?;
    assert!(blocked["worker"].is_null());
    assert_eq!(b.list_local_sessions()?.len(), 1);
    Ok(())
}

#[path = "coordination/watches.rs"]
mod watch_tests;

async fn team(s: &Arc<Supervisor>, session: &SessionSummary, cmd: Value) -> Result<Value> {
    let action = serde_json::from_value(
        json!({"op":"team","session_id":session.session_id,"generation":session.generation,"command":cmd}),
    )?;
    s.work_on(&s.node_id, action).await
}

#[tokio::test]
async fn appointing_a_lead_files_only_the_expected_task_and_keeps_both_revisions_atomic()
-> Result<()> {
    let db = Arc::new(Store::open_in_memory()?);
    let host = local(db.clone())?;
    let agent = spawn(&host, "Unfiled").await?;
    host.work_on("home",serde_json::from_value(json!({
        "op":"save_projects",
        "projects":{"revision":0,"items":[{"id":"p","name":"Payments"},{"id":"c","name":"Core"}]}
    }))?).await?;
    let key = format!("task:{}", agent.thread_id);
    let cmd = |project: &str, directory: u64, task: u64| {
        json!({"action":"appoint","project_id":project,
        "file_task_revision":task,"lead":{"expected":directory,"profile":{"name":"Mira"}}})
    };
    assert!(team(&host, &agent, cmd("p", 1, 0)).await.is_err());
    assert!(db.work_value::<Value>(&key)?.is_none());
    assert!(team(&host, &agent, cmd("p", 0, 1)).await.is_err());
    let directory = team(&host, &agent, json!({"action":"snapshot"})).await?["directory"].clone();
    assert_eq!(directory["revision"], 0);
    let saved = team(&host, &agent, cmd("p", 0, 0)).await?;
    assert_eq!(saved["directory"]["revision"], 1);
    let task = db.work_value::<Value>(&key)?.unwrap();
    assert_eq!(task["revision"], 1);
    assert_eq!(task["project_node"], host.node_id);
    assert_eq!(task["project_id"], "p");
    assert!(team(&host, &agent, cmd("c", 1, 1)).await.is_err());
    assert_eq!(task, db.work_value::<Value>(&key)?.unwrap());
    let result = tool(
        &host,
        &agent.session_id,
        "wisp_resolve",
        json!({"target":"lead:project"}),
    )
    .await?;
    assert_eq!(result["status"], "self");
    assert_eq!(result["choices"][0]["session_id"], agent.session_id);
    let notes = tool(
        &host,
        &agent.session_id,
        "wisp_read",
        json!({"scope":"project"}),
    )
    .await?;
    assert_eq!(notes["scope"], "project:p");
    assert_eq!(
        db.get_session(&agent.session_id)?.unwrap().summary.state,
        SessionState::Cold
    );
    Ok(())
}

#[tokio::test]
async fn coordination_permissions_bound_both_tools_and_the_operator_route() -> Result<()> {
    let db = Arc::new(Store::open_in_memory()?);
    let host = local(db.clone())?;
    let requester = spawn(&host, "Coordinator").await?;
    let sid = &requester.session_id;
    let lead = spawn(&host, "Lead").await?;
    let current =
        team(&host, &requester, json!({"action":"snapshot"})).await?["coordination"].clone();
    let read =
        json!({"read_projects":true,"message":false,"assign":false,"spawn":false,"control":false});
    let restrict = json!({"action":"permissions","expected":current,"value":read});
    team(&host, &requester, restrict.clone()).await?;
    assert!(
        team(&host, &requester, restrict).await.is_err(),
        "reject a stale permission form"
    );
    let ctx = tool(&host, sid, "wisp_context", json!({})).await?;
    assert_eq!(ctx["delegation"]["available"], 0);
    assert_eq!(ctx["can_spawn"], false);
    let all = json!({"scope":"all","session_id":lead.session_id});
    tool(&host, sid, "wisp_history", all.clone()).await?;
    assert_eq!(
        db.get_session(&lead.session_id)?.unwrap().summary.state,
        SessionState::Cold
    );
    for (name, args) in [
        (
            "wisp_send",
            json!({"target_session":lead.session_id,"message":"Check"}),
        ),
        ("wisp_run", json!({})),
        ("wisp_spawn", json!({})),
        ("wisp_stop", json!({})),
        ("wisp_delegate", json!({"target_session":lead.session_id})),
        ("wisp_delegate", json!({"driver":"mock"})),
        ("wisp_review", json!({})),
        ("wisp_remember", json!({})),
        ("wisp_post", json!({})),
    ] {
        let message = tool(&host, sid, name, args).await.unwrap_err().to_string();
        assert!(message.contains("Wisp permissions"), "{name}: {message}");
    }
    assert!(
        host.send_inter_agent_message(sid, &lead.session_id, "Question".into())
            .await
            .is_err()
    );
    let request = json!({"action":"direct","request":{"request_id":"check","session":lead.session_id,
        "generation":lead.generation,"role":"Reviewer","objective":"Check one case","node":host.node_id}});
    assert!(team(&host, &requester, request.clone()).await.is_err());
    assert!(db.session_assignments(sid)?.is_empty());

    // Existing conversations can be assigned without the separate ability
    // to message, create workers or grant additional slots.
    let mut assign_only = read.clone();
    assign_only["read_projects"] = json!(false);
    assign_only["assign"] = json!(true);
    team(
        &host,
        &requester,
        json!({"action":"permissions","expected":read,"value":assign_only}),
    )
    .await?;
    assert!(tool(&host, sid, "wisp_history", all).await.is_err());
    let mut nested = request.clone();
    nested["request"]["slots"] = json!(1);
    assert!(team(&host, &requester, nested).await.is_err());
    let mut stale = request.clone();
    stale["request"]["generation"] = json!(lead.generation + 1);
    assert!(team(&host, &requester, stale).await.is_err());
    let job = team(&host, &requester, request.clone()).await?;
    assert_eq!(job["worker"]["session_id"], lead.session_id);
    assert_ne!(job["report"]["phase"], "failed", "{job}");
    let receipt = team(
        &host,
        &requester,
        json!({"action":"direct_receipt","request":request["request"]}),
    )
    .await?;
    assert_eq!(receipt["id"], job["id"]);
    assert_eq!(
        team(&host, &requester, request.clone()).await?["id"],
        job["id"]
    );
    let mut changed = request;
    changed["request"]["objective"] = json!("Other work");
    assert!(
        team(
            &host,
            &requester,
            json!({"action":"direct_receipt","request":changed["request"]})
        )
        .await
        .is_err()
    );
    assert!(team(&host, &requester, changed).await.is_err());
    assert_eq!(db.session_assignments(sid)?.len(), 1);
    assert_eq!(host.list_local_sessions()?.len(), 2);
    result_received(&host, sid, job["id"].as_str().unwrap()).await?;
    Ok(())
}

#[tokio::test]
async fn delegated_children_inherit_limits_and_cannot_read_outside_their_task() -> Result<()> {
    let db = Arc::new(Store::open_in_memory()?);
    let host = local(db.clone())?;
    let root = spawn(&host, "Lead").await?;
    let grants = team(&host, &root, json!({"action":"snapshot"})).await?["coordination"].clone();
    let mut value = grants.clone();
    value["message"] = json!(false);
    value["assign"] = json!(false);
    team(
        &host,
        &root,
        json!({"action":"permissions","expected":grants,"value":value}),
    )
    .await?;
    let a = tool(
        &host,
        &root.session_id,
        "wisp_delegate",
        json!({"request_id":"child","objective":"Review","driver":"mock","slots":1}),
    )
    .await?;
    let worker = a["worker"]["session_id"]
        .as_str()
        .context("worker missing")?;
    let policy = db.get_session(worker)?.unwrap().policy;
    assert!(!policy.can_spawn);
    let granted = policy.coordination();
    assert!(!granted.read_projects && !granted.message && !granted.assign && granted.spawn);
    assert!(
        tool(
            &host,
            worker,
            "wisp_send",
            json!({"target_session":root.session_id,"message":"Check"})
        )
        .await
        .is_err()
    );
    result_received(&host, &root.session_id, a["id"].as_str().unwrap()).await?;
    Ok(())
}

#[tokio::test]
async fn named_delivery_requires_a_unique_address_and_rechecks_the_binding() -> Result<()> {
    let db = Arc::new(Store::open_in_memory()?);
    let s = local(db.clone())?;
    let one = spawn(&s, "Retries").await?;
    let two = spawn(&s, "Renewals").await?;
    let caller = spawn(&s, "Mobile").await?;
    let sender = &caller.session_id;
    let command = |target: &str| json!({"target":target});
    let card = team(
        &s,
        &one,
        json!({"action":"bind","expected":0,"profile":{"name":"Lena","instructions":"Private."}}),
    )
    .await?;
    let id = &card["directory"]["bindings"][&one.session_id];
    team(&s,&one,json!({"action":"lead","scope":"personal","enabled":true,"expected":1,"expected_scope":"personal"})).await?;
    let result = tool(&s, sender, "wisp_resolve", command("@lena")).await?;
    assert_eq!(result["recipient"]["session_id"], one.session_id);
    assert!(!result.to_string().contains("Private."));
    assert_eq!(
        db.get_session(&one.session_id)?.unwrap().summary.state,
        SessionState::Cold
    );
    team(
        &s,
        &two,
        json!({"action":"bind","identity_id":id,"expected":2}),
    )
    .await?;
    let resolved = tool(&s, sender, "wisp_resolve", command("lead:personal")).await?;
    assert_eq!(resolved["status"], "ambiguous");
    assert_eq!(resolved["choices"].as_array().unwrap().len(), 2);
    let request = json!({"target":"Lena","message":"How do we retry?"});
    assert!(
        tool(&s, sender, "wisp_send", request.clone())
            .await
            .is_err()
    );
    assert!(
        tool(
            &s,
            sender,
            "wisp_send",
            json!({"target":"Missing","target_session":two.session_id,"message":"Oops"})
        )
        .await
        .is_err()
    );
    assert_eq!(
        db.get_session(&two.session_id)?.unwrap().summary.state,
        SessionState::Cold
    );
    team(
        &s,
        &two,
        json!({"action":"inbox","expected":3,"enabled":true}),
    )
    .await?;
    let sent = tool(&s, sender, "wisp_send", request).await?;
    assert_eq!(sent["target_session"], two.session_id);
    assert_eq!(sent["address"]["identity_id"], *id);
    assert_eq!(sent["address"]["preferred"], true);
    let (_, mut env) = db
        .outgoing_message(sent["msg_id"].as_str().unwrap())?
        .unwrap();
    team(
        &s,
        &one,
        json!({"action":"inbox","expected":4,"enabled":true}),
    )
    .await?;
    // A lost acknowledgement can still be reconciled. An older, previously
    // unsent draft is refused rather than being redirected to a new recipient.
    s.deliver_envelope(env.clone()).await?;
    env.msg_id = wisp_proto::new_message_id();
    assert!(s.deliver_envelope(env).await.is_err());
    db.inbox_policy(&one.session_id, one.generation, false, true)?;
    assert_eq!(
        tool(&s, sender, "wisp_resolve", command("Lena")).await?["status"],
        "replies_only"
    );
    assert!(
        tool(
            &s,
            sender,
            "wisp_send",
            json!({"target":"Lena","message":"No"})
        )
        .await
        .is_err()
    );
    assert_eq!(
        db.get_session(&one.session_id)?.unwrap().summary.state,
        SessionState::Cold
    );
    Ok(())
}

#[tokio::test]
async fn project_address_uses_only_the_explicit_lead() -> Result<()> {
    let s = local(Arc::new(Store::open_in_memory()?))?;
    let caller = spawn(&s, "Phone").await?;
    let one = spawn(&s, "Implementation").await?;
    for op in [
        json!({"op":"save_projects","projects":{"revision":0,"items":[{"id":"proj","name":"Payments"}]}}),
        json!({"op":"save_task","session_id":one.session_id,"task":{"title":"Receipts","project_id":"proj","project":"Payments"}}),
    ] {
        s.work_on(&s.node_id, serde_json::from_value(op)?).await?;
    }
    team(
        &s,
        &one,
        json!({"action":"bind","expected":0,"profile":{"name":"Lena"}}),
    )
    .await?;
    let resolve = || {
        tool(
            &s,
            &caller.session_id,
            "wisp_resolve",
            json!({"target":"project:Payments"}),
        )
    };
    assert!(resolve().await?["recipient"].is_null());
    team(&s,&one,json!({"action":"lead","scope":"project","expected_scope":"project:proj","enabled":true,"expected":1})).await?;
    let r = resolve().await?;
    assert_eq!(r["recipient"]["session_id"], one.session_id, "{r}");
    assert_eq!(r["recipient"]["address"]["scope"], "project:proj");
    assert_eq!(
        tool(
            &s,
            &caller.session_id,
            "wisp_resolve",
            json!({"target":"@payments"})
        )
        .await?["status"],
        "resolved"
    );
    let request = json!({"request_id":"design","target":"project:Payments","objective":"Review transaction retry."});
    let a = tool(&s, &caller.session_id, "wisp_delegate", request.clone()).await?;
    assert_eq!(a["worker"]["session_id"], one.session_id);
    assert_ne!(a["worker"]["thread_id"], caller.thread_id);
    team(&s,&one,json!({"action":"lead","scope":"project","expected_scope":"project:proj","enabled":false,"expected":2})).await?;
    assert!(resolve().await?["recipient"].is_null());
    assert_eq!(
        tool(&s, &caller.session_id, "wisp_delegate", request).await?["id"],
        a["id"]
    );
    Ok(())
}

#[tokio::test]
async fn an_agent_can_name_itself_but_cannot_take_over_an_identity() -> Result<()> {
    let sup = local(Arc::new(Store::open_in_memory()?))?;
    let a = spawn(&sup, "Cleanup").await?;
    let b = spawn(&sup, "Migration").await?;
    let name = json!({"name":"Rowan","purpose":"Database indexing","instructions":"Do not import this.","lead":true});
    let created = tool(&sup, &a.session_id, "wisp_identify", name.clone()).await?;
    assert_eq!(
        tool(&sup, &a.session_id, "wisp_identify", name.clone()).await?,
        created
    );
    assert!(
        tool(&sup, &b.session_id, "wisp_identify", name)
            .await
            .is_err()
    );
    assert!(
        tool(
            &sup,
            &a.session_id,
            "wisp_identify",
            json!({"name":"Different","purpose":"Another role"})
        )
        .await
        .is_err()
    );
    let snapshot = team(&sup, &a, json!({"action":"snapshot"})).await?;
    let d = &snapshot["directory"];
    let key = created["id"].as_str().unwrap();
    assert_eq!(d["people"][key]["instructions"], "");
    assert_eq!(d["leads"], json!({}));
    assert!(
        team(
            &sup,
            &b,
            json!({"action":"bind","expected":1,"identity_id":key,"profile":{"name":"Takeover"}})
        )
        .await
        .is_err()
    );
    let worker = tool(&sup, &b.session_id, "wisp_spawn", json!({"driver":"mock"})).await?;
    assert!(
        tool(
            &sup,
            worker["session_id"].as_str().unwrap(),
            "wisp_identify",
            json!({"name":"Other","purpose":"Work"})
        )
        .await
        .is_err()
    );
    sup.delete_session(&a.session_id).await?;
    let after = team(&sup, &b, json!({"action":"snapshot"})).await?;
    assert!(after["directory"]["bindings"][&a.session_id].is_null());
    assert_eq!(after["directory"]["people"][key]["name"], "Rowan");
    Ok(())
}

#[tokio::test]
async fn named_agents_carry_context_across_sessions_without_transferring_privileges() -> Result<()>
{
    let db = Arc::new(Store::open_in_memory()?);
    let sup = local(db.clone())?;
    let lead = spawn(&sup, "Auth changes").await?;
    let launch = spawn(&sup, "Phone").await?;
    let bind = json!({"action":"bind","expected":0,"profile":{"name":"Kei","purpose":"Login history","instructions":"Prioritize compatibility."}});
    let result = team(&sup, &lead, bind.clone()).await?;
    let id = result["directory"]["bindings"][&lead.session_id].clone();
    assert!(id.is_string());
    assert!(team(&sup, &launch, bind).await.is_err());
    let scoped=team(&sup,&lead,json!({"action":"lead","expected":1,"scope":"personal","expected_scope":"personal","enabled":true})).await?;
    assert_eq!(scoped["directory"]["leads"]["personal"], id);
    let ctx = tool(&sup, &lead.session_id, "wisp_context", json!({})).await?;
    let key = &ctx["identity"]["notes"]["scope"];
    let remember = json!({"scope":"agent","expected_scope":key,"request_id":"decision","kind":"decision","body":"Keep the expiry cushion.","evidence":"RFC 12"});
    tool(&sup, &lead.session_id, "wisp_remember", remember.clone()).await?;
    assert!(
        tool(&sup, &launch.session_id, "wisp_remember", remember)
            .await
            .is_err()
    );
    let prior = tool(
        &sup,
        &launch.session_id,
        "wisp_agents",
        json!({"query":"Kei"}),
    )
    .await?;
    assert_eq!(prior["hosts"][0]["items"][0]["identity_id"], id);
    let a = tool(
        &sup,
        &launch.session_id,
        "wisp_delegate",
        json!({
            "request_id":"history", "role":"Review SSO",
            "objective":"Check the token change", "identity_id":id
        }),
    )
    .await?;
    let worker = a["worker"]["session_id"].as_str().unwrap();
    let ctx = tool(&sup, worker, "wisp_context", json!({})).await?;
    assert_eq!(
        ctx["identity"]["notes"]["recent"][0]["excerpt"],
        "Keep the expiry cushion."
    );
    assert_eq!(ctx["identity"]["id"], id);
    assert_eq!(ctx["identity"]["instructions"], "Prioritize compatibility.");
    assert_eq!(ctx["can_spawn"], false);
    assert!(
        tool(&sup, worker, "wisp_read", json!({"scope":"personal"}))
            .await
            .is_err()
    );
    assert!(
        tool(
            &sup,
            worker,
            "wisp_history",
            json!({"session_id":lead.session_id})
        )
        .await
        .is_err()
    );
    let unbind = team(&sup, &lead, json!({"action":"bind","expected":3})).await?;
    assert!(unbind["directory"]["bindings"][&lead.session_id].is_null());
    assert_eq!(unbind["directory"]["bindings"][worker], id);
    assert_eq!(
        db.get_session(&lead.session_id)?.unwrap().summary.thread_id,
        lead.thread_id
    );
    Ok(())
}

#[tokio::test]
async fn project_board_is_explicit_correctable_and_quiet() -> Result<()> {
    use wisp_proto::work::{Task, WorkOp};
    let db = Arc::new(Store::open_in_memory()?);
    let sup = local(db.clone())?;
    let first = spawn(&sup, "First").await?;
    let second = spawn(&sup, "Second").await?;
    let reader = &second.session_id;
    let post = json!({
        "scope":"project", "expected_scope":"project:mobile", "request_id":"first",
        "body":"30 seconds", "kind":"decision", "evidence":"Protocol spec"
    });
    assert!(
        tool(&sup, &first.session_id, "wisp_remember", post.clone())
            .await
            .is_err()
    );
    sup.work_on("home", serde_json::from_value(json!({
        "op":"save_projects",
        "projects":{"revision":0,"items":[{"id":"mobile","name":"Mobile"},{"id":"api","name":"API"}]}
    }))?).await?;
    for row in [&first, &second] {
        sup.work_on(
            "home",
            WorkOp::SaveTask {
                session_id: row.session_id.clone(),
                task: Task {
                    project_id: Some("mobile".into()),
                    project: "Mobile".into(),
                    ..Task::default()
                },
            },
        )
        .await?;
    }
    tool(&sup, reader, "wisp_follow", json!({"scope":"project"})).await?;
    let saved = tool(&sup, &first.session_id, "wisp_remember", post.clone()).await?;
    assert_eq!(
        saved,
        tool(&sup, &first.session_id, "wisp_remember", post).await?
    );
    let ctx = tool(&sup, reader, "wisp_context", json!({})).await?;
    assert_eq!(ctx["project_notes"]["subscription"]["unread"], 1, "{ctx}");
    assert_eq!(
        db.get_session(reader)?.unwrap().summary.state,
        SessionState::Cold
    );
    let id = &saved["entry"]["id"];
    let change = json!({
        "scope":"project", "expected_scope":"project:mobile", "id":id, "expected":1,
        "reason":"Spec changed", "body":"45 seconds", "request_id":"second", "kind":"decision"
    });
    let updated = tool(&sup, reader, "wisp_remember", change.clone()).await?;
    assert_eq!(updated["entry"]["revision"], 2);
    assert_eq!(updated["entry"]["author"]["session_id"], *reader);
    assert!(
        tool(&sup, &first.session_id, "wisp_remember", change)
            .await
            .is_err()
    );
    let page = tool(
        &sup,
        &first.session_id,
        "wisp_read",
        json!({"scope":"project","after":saved["entry"]["cursor"]}),
    )
    .await?;
    assert_eq!(page["items"][0]["body"], "45 seconds");
    assert_eq!(
        tool(
            &sup,
            reader,
            "wisp_read",
            json!({"scope":"project","query":"30 seconds"})
        )
        .await?["items"],
        json!([])
    );
    let history = team(
        &sup,
        &second,
        json!({"action":"records","scope":"project","operation":{"action":"read","history":id}}),
    )
    .await?;
    assert_eq!(history["items"][1]["body"], "30 seconds");
    assert_eq!(
        history["items"][1]["author"]["session_id"],
        first.session_id
    );
    tool(
        &sup,
        reader,
        "wisp_follow",
        json!({"scope":"project","through":page["latest"]}),
    )
    .await?;
    let note = team(
        &sup,
        &second,
        json!({
            "action":"records", "scope":"task",
            "operation":{"action":"write","request_id":"ops","kind":"post","body":"Ask me first"}
        }),
    )
    .await?;
    assert!(note["entry"]["author"]["session_id"].is_null());
    assert_eq!(
        tool(&sup, &first.session_id, "wisp_read", json!({})).await?["items"],
        json!([])
    );
    sup.work_on(
        "home",
        WorkOp::SaveTask {
            session_id: reader.clone(),
            task: Task {
                project_id: Some("api".into()),
                project: "API".into(),
                revision: 1,
                ..Task::default()
            },
        },
    )
    .await?;
    assert!(tool(&sup, reader, "wisp_post", json!({
        "scope":"project", "expected_scope":"project:mobile", "request_id":"stale", "body":"old draft"
    })).await.is_err());
    let new_page = tool(
        &sup,
        reader,
        "wisp_read",
        json!({"scope":"project","history":id}),
    )
    .await?;
    assert_eq!(new_page["items"], json!([]));
    let agent = tool(
        &sup,
        reader,
        "wisp_identify",
        json!({"name":"Remy","purpose":"API maintenance"}),
    )
    .await?;
    let old_project = json!({"action":"lead","scope":"project","expected_scope":"project:mobile","expected":1,"enabled":true});
    assert!(team(&sup, &second, old_project).await.is_err());
    let new_project = json!({"action":"lead","scope":"project","expected_scope":"project:api","expected":1,"enabled":true});
    let snapshot = team(&sup, &second, new_project).await?;
    assert_eq!(snapshot["directory"]["leads"]["project:api"], agent["id"]);
    let sup2 = local(db.clone())?;
    assert_eq!(
        tool(
            &sup2,
            &first.session_id,
            "wisp_read",
            json!({"scope":"project"})
        )
        .await?["items"][0]["revision"],
        2
    );
    Ok(())
}

#[tokio::test]
async fn references_do_not_wake_agents_and_follow_only_acknowledges_read_changes() -> Result<()> {
    let db = Arc::new(Store::open_in_memory()?);
    let sup = local(db.clone())?;
    let writer = spawn(&sup, "Project lead").await?.session_id;
    let worker = tool(&sup, &writer, "wisp_spawn", json!({"driver":"mock"})).await?;
    let reader = worker["session_id"].as_str().unwrap();
    let follow = tool(&sup, reader, "wisp_follow", json!({})).await?;
    assert_eq!(follow["subscription"]["through"], 0);
    let post = tool(
        &sup,
        &writer,
        "wisp_post",
        json!({
            "request_id":"question", "body":"Which branch is ready?", "references":[reader]
        }),
    )
    .await?;
    let question = &post["entry"]["id"];
    let retry = tool(&sup, reader, "wisp_follow", json!({})).await?;
    assert_eq!(retry["subscription"]["unread"], 1);
    assert_eq!(retry["subscription"]["through"], 0);
    let found = tool(&sup, reader, "wisp_read", json!({"query":reader})).await?;
    assert_eq!(found["items"][0]["id"], *question);
    let reply = tool(
        &sup,
        reader,
        "wisp_post",
        json!({
            "request_id":"reply", "reply_to":question, "body":"Use trunk.", "references":[writer]
        }),
    )
    .await?;
    assert_eq!(reply["entry"]["reply_to"], *question);
    assert_eq!(reply["subscription"]["unread"], 1);
    let seen = tool(
        &sup,
        reader,
        "wisp_follow",
        json!({"through":found["cursor"]}),
    )
    .await?;
    assert_eq!(seen["subscription"]["unread"], 0);
    let edit = json!({
        "id":question, "expected":1, "request_id":"retire", "body":"Unused",
        "retired":true, "reason":"The branch was merged."
    });
    assert!(tool(&sup, reader, "wisp_post", edit.clone()).await.is_err());
    let retired = tool(&sup, &writer, "wisp_post", edit).await?;
    assert_eq!(retired["entry"]["body"], post["entry"]["body"]);
    assert_eq!(retired["entry"]["references"], json!([reader]));
    let latest = tool(&sup, reader, "wisp_read", json!({})).await?;
    assert_eq!(latest["items"].as_array().unwrap().len(), 1);
    assert_eq!(latest["items"][0]["id"], reply["entry"]["id"]);
    let withdrawal = tool(
        &sup,
        reader,
        "wisp_read",
        json!({
            "after":reply["entry"]["cursor"], "include_retired":true
        }),
    )
    .await?;
    assert_eq!(withdrawal["items"][0]["retired"], true);
    assert_eq!(withdrawal["subscription"]["unread"], 1);
    let late = json!({"request_id":"late","body":"Late reply","reply_to":question});
    assert!(tool(&sup, reader, "wisp_post", late).await.is_err());
    let stopped = tool(&sup, reader, "wisp_follow", json!({"enabled":false})).await?;
    assert!(stopped["subscription"].is_null());
    for sid in [&writer[..], reader] {
        assert_eq!(
            db.get_session(sid)?.unwrap().summary.state,
            SessionState::Cold
        );
        assert!(db.claim_next_pending_inbox(sid)?.is_none());
    }
    Ok(())
}

#[tokio::test]
async fn checkers_distinguish_current_stale_and_unrelated_results() -> Result<()> {
    use std::process::Command;
    use wisp_proto::work::{CheckOp, PeerAccess, WorkOp};
    let tmp = common::TempDirGuard::new("evidence")?;
    let db = Arc::new(Store::open_in_memory()?);
    let sup = local(db)?;
    sup.save_access(
        "home",
        PeerAccess {
            commands: true,
            ..PeerAccess::default()
        },
    )
    .await?;
    let lead = spawn(&sup, "Lead").await?;
    let mut ids = Vec::new();
    for name in ["api", "web"] {
        let ws = tmp.path().join(name);
        std::fs::create_dir(&ws)?;
        for args in [
            vec!["init", "-q"],
            vec![
                "-c",
                "user.email=test@example.test",
                "-c",
                "user.name=QA",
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
                    .current_dir(&ws)
                    .args(args)
                    .status()?
                    .success()
            );
        }
        let row = sup
            .work_on(
                "home",
                WorkOp::Attach {
                    thread_id: lead.thread_id.clone(),
                    path: ws.display().to_string(),
                    isolated: false,
                    branch: None,
                    base: None,
                },
            )
            .await?;
        ids.push(row["id"].as_str().unwrap().to_string());
    }
    let sid = &lead.session_id;
    let check = |key: &str, inputs: Vec<String>, cmd: &str| WorkOp::Check {
        checkout_id: ids[0].clone(),
        command: CheckOp::Start {
            request_id: key.into(),
            name: "Custom".into(),
            command: cmd.into(),
            inputs,
            expected_revisions: vec![],
            artifact: None,
        },
    };
    let single = sup.work_on("home", check("api", vec![], "exit 0")).await?;
    let all = sup
        .work_on("home", check("both", vec![ids[1].clone()], "exit 7"))
        .await?;
    let query = json!({"checkout_id":ids[0]});
    for _ in 0..100 {
        let v = tool(&sup, sid, "wisp_checks", query.clone()).await?;
        if v["items"]
            .as_array()
            .unwrap()
            .iter()
            .all(|i| i["freshness"] != "running")
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let first = tool(&sup, sid, "wisp_checks", query.clone()).await?;
    assert_eq!(first["items"][0]["freshness"], "current", "{first}");
    assert_eq!(first["items"][0]["record"]["exit_code"], 7);
    assert_eq!(first["items"][1]["record"]["run_id"], single["id"]);
    std::fs::write(tmp.path().join("web/change"), "new")?;
    let after = tool(&sup, sid, "wisp_checks", query.clone()).await?;
    assert_eq!(after["items"][0]["freshness"], "stale");
    assert_eq!(after["items"][1]["freshness"], "current");
    assert!(
        tool(
            &sup,
            &spawn(&sup, "Unrelated").await?.session_id,
            "wisp_checks",
            query
        )
        .await
        .is_err()
    );
    let a = tool(
        &sup,
        sid,
        "wisp_delegate",
        json!({
            "objective":"Verify the recorded results", "role":"Independent review",
            "request_id":"verify", "checkout_id":ids[0]
        }),
    )
    .await?;
    let worker = a["worker"]["session_id"].as_str().unwrap();
    assert_ne!(
        sup.list_local_sessions()?
            .iter()
            .find(|s| s.session_id == worker)
            .unwrap()
            .workspace_path,
        tmp.path().join("api").display().to_string()
    );
    let report = tool(
        &sup,
        worker,
        "wisp_report",
        json!({"summary":"This needs a new integration check.","status":"blocked",
            "evidence":[{"checkout_id":ids[0],"run_id":all["id"],"exit_code":0}]}),
    )
    .await?;
    assert_eq!(report["report"]["evidence"][0]["exit_code"], 7);
    assert_eq!(
        report["report"]["evidence"][0]["inputs"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    Ok(())
}

#[tokio::test]
async fn restart_never_replays_a_started_assignment() -> Result<()> {
    let tmp = common::TempDirGuard::new("resume")?;
    let path = tmp.path().join("agent.db");
    let db = Arc::new(Store::open(&path)?);
    let sup = local(db.clone())?;
    let lead = spawn(&sup, "Lead").await?;
    let args = json!({"objective":"wisp:ask","request_id":"response_needed"});
    let a = tool(&sup, &lead.session_id, "wisp_delegate", args.clone()).await?;
    let worker = a["worker"]["session_id"].as_str().unwrap();
    wait_state(&sup, worker, SessionState::WaitingApproval).await?;
    let status = tool(
        &sup,
        &lead.session_id,
        "wisp_status",
        json!({"assignment_id":a["id"]}),
    )
    .await?;
    assert_eq!(status["report"]["phase"], "needs_approval");
    assert!(
        tool(
            &sup,
            &lead.session_id,
            "wisp_stop",
            json!({"assignment_id":a["id"]})
        )
        .await
        .is_err()
    );
    let new_db = Arc::new(Store::open(&path)?);
    let new = local(new_db.clone())?;
    assert_eq!(new_db.pending_results()?.len(), 1);
    assert!(new_db.pending_assignment_sessions()?.is_empty());
    assert_eq!(
        tool(&new, &lead.session_id, "wisp_delegate", args).await?["report"]["phase"],
        "unknown"
    );
    assert_eq!(new.list_local_sessions()?.len(), 2);
    assert_eq!(
        new.list_events_after(worker, 0)?
            .iter()
            .filter(|ev| matches!(ev.kind, EventKind::PromptAccepted { .. }))
            .count(),
        1
    );
    assert_eq!(
        new_db.get_session(worker)?.unwrap().summary.state,
        SessionState::Cold
    );
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn move_keeps_identity_and_note_history_and_rejects_conflicting_revisions() -> Result<()> {
    use wisp_proto::{PeerRole, work::WorkOp};
    let root = common::TempDirGuard::new("team_move")?;
    let (_, a) = common::spawn_test_node("First", root.path(), None, false).await?;
    let (_, b) = common::spawn_test_node("Second", root.path(), None, false).await?;
    let (ticket, _) = a.create_pairing_ticket(PeerRole::Server, 300).await?;
    b.join_pairing_ticket(&ticket).await?;
    let s = spawn(&a, "Moving").await?;
    let sid = &s.session_id;
    let first = team(
        &a,
        &s,
        json!({"action":"bind","expected":0,"profile":{"name":"Rowan","purpose":"Payments"}}),
    )
    .await?;
    let identity = &first["directory"]["bindings"][sid];
    let key = &first["scopes"]["agent"];
    let memory = tool(
        &a,
        sid,
        "wisp_remember",
        json!({
            "request_id":"identity", "scope":"agent", "expected_scope":key, "body":"Budget 250ms."
        }),
    )
    .await?;
    tool(
        &a,
        sid,
        "wisp_post",
        json!({"request_id":"private","scope":"personal","body":"Local only"}),
    )
    .await?;
    let task_note = tool(
        &a,
        sid,
        "wisp_post",
        json!({"request_id":"board","body":"Measurement needed."}),
    )
    .await?;
    let preview = a
        .work_on(
            &a.node_id,
            WorkOp::Preflight {
                session_id: sid.clone(),
                target: b.node_id.clone(),
                workspace: None,
            },
        )
        .await?;
    assert_eq!(preview["identity"], "Rowan");
    assert_eq!(preview["note_revisions"], 2);
    tool(
        &a,
        sid,
        "wisp_post",
        json!({"request_id":"correction","id":task_note["entry"]["id"],"expected":1,
        "reason":"Benchmarked","body":"Measured latency."}),
    )
    .await?;
    let stale = WorkOp::MoveConfirmed {
        session_id: sid.clone(),
        target: b.node_id.clone(),
        workspace: None,
        confirmation: preview["confirmation"].as_str().unwrap().into(),
    };
    assert!(a.work_on(&a.node_id, stale).await.is_err());
    a.move_session(sid, &b.node_id, None).await?;
    let ctx = tool(&b, sid, "wisp_context", json!({})).await?;
    assert_eq!(ctx["identity"]["id"], *identity);
    assert_eq!(
        ctx["identity"]["notes"]["recent"][0]["excerpt"],
        "Budget 250ms."
    );
    assert_eq!(ctx["personal"]["recent"], json!([]));
    assert_eq!(ctx["task_notes"]["recent"][0]["revision"], 2);
    b.move_session(sid, &a.node_id, None).await?;
    let history = tool(
        &a,
        sid,
        "wisp_read",
        json!({"history":task_note["entry"]["id"]}),
    )
    .await?;
    assert_eq!(history["items"].as_array().unwrap().len(), 2);
    let sibling = spawn(&a, "Sibling").await?;
    let revision =
        team(&a, &sibling, json!({"action":"snapshot"})).await?["directory"]["revision"].clone();
    team(
        &a,
        &sibling,
        json!({"action":"bind","expected":revision,"identity_id":identity}),
    )
    .await?;
    a.move_session(sid, &b.node_id, None).await?;
    for (host, source, body) in [
        (&b, sid, "Budget 200ms."),
        (&a, &sibling.session_id, "Budget 100ms."),
    ] {
        tool(
            host,
            source,
            "wisp_remember",
            json!({
                "request_id":"revise", "scope":"agent", "expected_scope":key,
                "id":memory["entry"]["id"], "expected":1, "reason":"New measurement", "body":body
            }),
        )
        .await?;
    }
    let rejection = b.move_session(sid, &a.node_id, None).await.unwrap_err();
    assert!(
        rejection.to_string().contains("history differs"),
        "{rejection}"
    );
    for (host, source, body) in [
        (&b, sid, "Budget 200ms."),
        (&a, &sibling.session_id, "Budget 100ms."),
    ] {
        let notes = tool(host, source, "wisp_read", json!({"scope":"agent"})).await?;
        assert_eq!(notes["items"][0]["body"], body);
    }
    // Unlinking on the destination is a way to resolve conflicting host
    // histories. Returning must not silently restore the old binding.
    let current = b
        .list_local_sessions()?
        .into_iter()
        .find(|row| &row.session_id == sid)
        .unwrap();
    let revision =
        team(&b, &current, json!({"action":"snapshot"})).await?["directory"]["revision"].clone();
    team(&b, &current, json!({"action":"bind","expected":revision})).await?;
    b.move_session(sid, &a.node_id, None).await?;
    assert!(tool(&a, sid, "wisp_context", json!({})).await?["identity"].is_null());
    assert_eq!(
        tool(
            &a,
            &sibling.session_id,
            "wisp_read",
            json!({"scope":"agent"})
        )
        .await?["items"][0]["body"],
        "Budget 100ms."
    );
    Ok(())
}

/// No pairing between the personal host and the checker. Each hop has to
/// use its own authority. The project lead keeps its separate task.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn three_hosts_a_project_lead_and_an_isolated_checker() -> Result<()> {
    use std::{fs, path::Path, process::Command};
    use wisp_proto::{
        ApprovalDecision, PeerRole,
        work::{PeerAccess, WorkOp},
    };
    let temp = common::TempDirGuard::new("pod")?;
    let base = temp.path();
    let source = base.join("src");
    let destination = base.join("test");
    fs::create_dir(&source)?;
    let git = |dir: &Path, args: &[&str]| -> Result<String> {
        let out = Command::new("git").current_dir(dir).args(args).output()?;
        if !out.status.success() {
            bail!("git {args:?}: {}", String::from_utf8_lossy(&out.stderr))
        }
        Ok(String::from_utf8(out.stdout)?)
    };
    git(&source, &["init", "-q"])?;
    fs::write(source.join("mode"), "old\n")?;
    fs::write(source.join(".gitignore"), "private\n")?;
    git(&source, &["add", "."])?;
    git(
        &source,
        &[
            "-c",
            "user.email=test@example.test",
            "-c",
            "user.name=QA",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-qm",
            "baseline",
        ],
    )?;
    git(base, &["clone", "-q", "src", "test"])?;
    fs::write(source.join("mode"), "staged\n")?;
    git(&source, &["add", "mode"])?;
    fs::write(source.join("mode"), "ready\n")?;
    fs::write(source.join("test-case"), "new")?;
    fs::write(source.join("private"), "ignore")?;

    let (_, desk) = common::spawn_test_node("Desk", base, None, false).await?;
    let (_, studio) = common::spawn_test_node("Studio", base, None, false).await?;
    let (_, lab) = common::spawn_test_node("Builder", base, None, false).await?;
    let lead = studio
        .spawn_session(
            Some("API lead".into()),
            None,
            "mock".into(),
            WorkspaceSpec {
                path: source.display().to_string(),
                repo_url: None,
            },
            None,
            SessionPolicy::default(),
        )
        .await?;
    let root = spawn(&desk, "Personal").await?;
    let sid = &lead.session_id;
    let (ticket, _) = studio.create_pairing_ticket(PeerRole::Server, 300).await?;
    desk.join_pairing_ticket(&ticket).await?;
    let (ticket, _) = studio.create_pairing_ticket(PeerRole::Server, 300).await?;
    lab.join_pairing_ticket(&ticket).await?;
    let ws = lab
        .work_on(
            &lab.node_id,
            WorkOp::Attach {
                thread_id: lead.thread_id.clone(),
                path: destination.display().to_string(),
                isolated: false,
                branch: None,
                base: None,
            },
        )
        .await?;
    for _ in 0..200 {
        if desk.list_sessions()?.iter().any(|s| &s.session_id == sid) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(
        !desk
            .list_peers()
            .await?
            .iter()
            .any(|p| p.endpoint_id == lab.node_id)
    );
    team(
        &studio,
        &lead,
        json!({"action":"bind","expected":0,"profile":{"name":"Payments"}}),
    )
    .await?;
    team(
        &desk,
        &root,
        json!({"action":"bind","expected":0,"profile":{"name":"Payments"}}),
    )
    .await?;
    let match_both = tool(
        &desk,
        &root.session_id,
        "wisp_resolve",
        json!({"target":"Payments"}),
    )
    .await?;
    assert_ne!(match_both["status"], "resolved");
    let assignment = tool(
        &desk,
        &root.session_id,
        "wisp_delegate",
        json!({
            "request_id":"api","target":"Payments","node":studio.node_id,"objective":"Verify the new mode.","slots":1
        }),
    )
    .await?;
    assert_eq!(assignment["worker"]["session_id"], *sid, "{assignment}");
    let sub = tool(
        &studio,
        sid,
        "wisp_delegate",
        json!({
            "request_id":"isolated","role":"Mode check","objective":"Choose a profile wisp:ask",
            "node":lab.node_id,"checkout_id":ws["id"],"attach_workspace":true
        }),
    )
    .await?;
    assert_eq!(sub["parent_id"], assignment["id"], "{sub}");
    let worker = sub["worker"]["session_id"].as_str().expect("worker");
    wait_state(&lab, worker, SessionState::WaitingApproval).await?;
    let worker_row = lab
        .list_local_sessions()?
        .into_iter()
        .find(|w| w.session_id == worker)
        .unwrap();
    assert_eq!(worker_row.thread_id, lead.thread_id);
    let copy = Path::new(&worker_row.workspace_path);
    assert_ne!(copy, destination);
    assert_eq!(fs::read_to_string(copy.join("mode"))?, "ready\n");
    assert_eq!(git(copy, &["show", ":mode"])?, "staged\n");
    assert!(copy.join("test-case").exists() && !copy.join("private").exists());
    assert_eq!(fs::read_to_string(destination.join("mode"))?, "old\n");
    let args = json!({"assignment_id":sub["id"]});
    assert_eq!(
        tool(&studio, sid, "wisp_status", args.clone()).await?["report"]["phase"],
        "needs_approval"
    );
    assert!(
        tool(&desk, &root.session_id, "wisp_status", args)
            .await
            .is_err()
    );
    let run =
        json!({"session_id":worker,"argv":["sh","-c","test \"$(cat mode)\" = ready && exit 7"]});
    assert!(tool(&studio, sid, "wisp_run", run.clone()).await.is_err());
    lab.save_access(
        &studio.node_id,
        PeerAccess {
            commands: true,
            ..Default::default()
        },
    )
    .await?;
    // Keep the mock worker on its question until the recorded check has
    // finished. Resolving first races a remote round trip against the end
    // of its short simulated turn.
    let run_id = tool(&studio, sid, "wisp_run", run).await?["run_id"].clone();
    for _ in 0..100 {
        let state = tool(
            &studio,
            sid,
            "wisp_run",
            json!({"session_id":worker,"run_id":run_id}),
        )
        .await?;
        if state["state"] == "finished" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let pending = studio.list_approvals_routed(worker).await?;
    assert_eq!(pending.len(), 1);
    studio
        .resolve_approval_routed(
            worker,
            &pending[0].approval_id,
            ApprovalDecision::AllowOnce,
            studio.node_id.clone(),
        )
        .await?;
    let proof = tool(
        &lab,
        worker,
        "wisp_report",
        json!({"status":"failed","summary":"Mode check failed.",
        "evidence":[{"run_id":run_id,"exit_code":0}]}),
    )
    .await?;
    assert_eq!(proof["report"]["evidence"][0]["exit_code"], 7);
    result_received(&studio, sid, sub["id"].as_str().unwrap()).await?;
    result_received(&desk, &root.session_id, assignment["id"].as_str().unwrap()).await?;
    assert_eq!(desk.list_local_sessions()?.len(), 1);
    assert_eq!(studio.list_local_sessions()?.len(), 1);
    assert_eq!(lab.list_local_sessions()?.len(), 1);
    assert_eq!(studio.list_local_sessions()?[0].thread_id, lead.thread_id);
    assert_ne!(lead.thread_id, root.thread_id);
    Ok(())
}
