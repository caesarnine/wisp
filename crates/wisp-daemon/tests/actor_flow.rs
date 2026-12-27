use anyhow::Result;
use std::sync::Arc;
use std::time::Duration;
use wisp_daemon::Supervisor;
use wisp_drivers::DriverRegistry;
use wisp_proto::{
    ApprovalDecision, EventKind, PromptMode, SessionPolicy, SessionState, WorkspaceSpec,
};
use wisp_store::Store;

async fn wait_until<F>(mut check: F, timeout_ms: u64) -> bool
where
    F: FnMut() -> bool,
{
    let deadline = tokio::time::Instant::now() + Duration::from_millis(timeout_ms);
    while tokio::time::Instant::now() < deadline {
        if check() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    check()
}

#[tokio::test]
async fn approval_atomic_sync_and_cold_wake_envelope() -> Result<()> {
    let store = Arc::new(Store::open_in_memory()?);
    let drivers = Arc::new(DriverRegistry::default());
    let sup = Supervisor::new("nd_test".into(), "test-node".into(), store.clone(), drivers)?;

    // 1. Spawn Session A and send a prompt that triggers a blocking approval
    let ses_a = sup
        .spawn_session_on_opts(
            None,
            Some("Builder".into()),
            None,
            "mock".into(),
            None,
            None,
            Some("ask".into()),
            WorkspaceSpec {
                path: ".".into(),
                repo_url: None,
            },
            None,
            SessionPolicy::default(),
            None,
            false,
            None,
        )
        .await?;

    sup.send_prompt(
        &ses_a.session_id,
        "Run bash deploy check".into(),
        PromptMode::FollowUp,
        "web-ui".into(),
    )
    .await?;

    let reached_approval = wait_until(
        || {
            !sup.list_pending_approvals(Some(&ses_a.session_id))
                .unwrap_or_default()
                .is_empty()
        },
        4000,
    )
    .await;
    assert!(reached_approval, "expected mock driver to request approval");

    let pending = sup.list_pending_approvals(Some(&ses_a.session_id))?;
    assert_eq!(pending.len(), 1);
    let apr_id = pending[0].approval_id.clone();

    // First client resolves -> succeeds
    sup.resolve_approval(
        &ses_a.session_id,
        &apr_id,
        ApprovalDecision::AllowOnce,
        "mobile-1".into(),
    )
    .await?;

    // Racing second client -> fails atomically
    let race = sup
        .resolve_approval(
            &ses_a.session_id,
            &apr_id,
            ApprovalDecision::Deny { reason: None },
            "tui-1".into(),
        )
        .await;
    assert!(race.is_err(), "second approval resolution must fail");

    let finished = wait_until(
        || {
            store
                .get_session(&ses_a.session_id)
                .ok()
                .flatten()
                .map(|r| r.summary.state == SessionState::Idle)
                .unwrap_or(false)
        },
        4000,
    )
    .await;
    assert!(finished, "session A should finish turn and become idle");

    // 2. Spawn Session B, leave it cold, and wake it via an inter-agent envelope from Session A
    let ses_b = sup
        .spawn_session(
            Some("Reviewer".into()),
            Some(ses_a.thread_id.clone()),
            "mock".into(),
            WorkspaceSpec {
                path: ".".into(),
                repo_url: None,
            },
            None,
            SessionPolicy::default(),
        )
        .await?;
    assert_eq!(ses_b.state, SessionState::Cold);

    sup.send_inter_agent_message(
        &ses_a.session_id,
        &ses_b.session_id,
        "Please review my staging diff".into(),
    )
    .await?;

    // Session B must auto-wake from Cold, process the envelope, and emit TurnCompleted
    let woke_and_finished = wait_until(
        || {
            let events = sup
                .list_events_after(&ses_b.session_id, 0)
                .unwrap_or_default();
            let has_env = events
                .iter()
                .any(|e| matches!(e.kind, EventKind::EnvelopeReceived { .. }));
            let has_done = events
                .iter()
                .any(|e| matches!(e.kind, EventKind::TurnCompleted { .. }));
            has_env && has_done
        },
        4000,
    )
    .await;
    assert!(
        woke_and_finished,
        "cold session B should auto-wake on envelope and finish its turn"
    );

    // 3. Hibernate Session B back to Cold, then fork Session A onto codex driver
    let hib = sup.hibernate(&ses_b.session_id).await?;
    assert_eq!(hib.state, SessionState::Cold);

    let forked = sup
        .fork_session(&ses_a.session_id, None, Some("codex".into()), None)
        .await?;
    assert_eq!(forked.driver, "codex");
    assert_eq!(forked.thread_id, ses_a.thread_id);
    assert!(forked.last_seq > 2);

    Ok(())
}

#[tokio::test]
async fn stale_codex_default_failure_retry_and_streaming() -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    use wisp_daemon::supervisor::SupervisorRpc;
    use wisp_drivers::AgentDriver;
    use wisp_drivers::codex::CodexDriver;
    use wisp_net::RpcHandler;
    use wisp_proto::WsServerMessage;

    let home = std::env::temp_dir().join(format!("wisp-catalog-{}", ulid::Ulid::new()));
    std::fs::create_dir(&home)?;
    let bin = home.join("codex");
    let driver = CodexDriver {
        binary: bin.display().to_string(),
        config_dir: Some(home.clone()),
    };
    assert!(driver.refresh_catalog().unwrap().models.is_empty());
    let config = home.join("config.toml");
    std::fs::write(&config, "model = \"obsolete\"")?;
    std::fs::write(
        home.join("models_cache.json"),
        r#"{"models":[{"slug":"hidden","visibility":"hide","priority":0},
        {"slug":"second","priority":2},{"slug":"first","priority":1}]}"#,
    )?;
    let default = || {
        driver
            .refresh_catalog()
            .unwrap()
            .models
            .into_iter()
            .filter(|m| m.is_default)
            .map(|m| m.id)
            .collect::<Vec<_>>()
    };
    // An obsolete config and an unmarked cache cannot authorize a model
    // substitution. Priority sorts visible choices without selecting one.
    let cache = driver.refresh_catalog().unwrap();
    assert_eq!(
        cache
            .models
            .iter()
            .map(|m| m.id.as_str())
            .collect::<Vec<_>>(),
        ["first", "second"]
    );
    assert!(default().is_empty());
    std::fs::write(
        home.join("models_cache.json"),
        r#"{"models":[{"slug":"first","isDefault":true},{"slug":"second","isDefault":true}]}"#,
    )?;
    assert!(default().is_empty(), "two defaults are ambiguous");
    std::fs::write(
        home.join("models_cache.json"),
        r#"{"models":[{"slug":"second"},{"slug":"first","isDefault":true}]}"#,
    )?;
    assert_eq!(default(), ["first"]);
    std::fs::write(&config, "model = \"second\"")?;
    assert_eq!(default(), ["second"]);
    std::fs::write(&config, "model = \"custom\"\nmodel_provider = \"local\"")?;
    assert_eq!(default(), ["custom"]);
    std::fs::write(&config, "model = \"obsolete\"")?;

    // Model order and duplicated errors reflect the app-server responses that
    // previously left a failed session in the idle bucket.
    std::fs::write(
        &bin,
        r#"#!/usr/bin/env python3
import sys, json
def send(**obj): print(json.dumps(obj), flush=True)
for line in sys.stdin:
    msg = json.loads(line)
    if "id" not in msg: continue
    method, params = msg["method"], msg.get("params", {})
    if method == "model/list":
        send(id=msg["id"],result={"data":[{"id":"live","model":"live","isDefault":True},{"id":"second"}]})
    elif method == "thread/start":
        assert params["model"] == "live"
        send(id=msg["id"],result={"thread":{"id":"native"}})
    elif method == "turn/start":
        send(id=msg["id"], result={"turn":{"id":"turn"}})
        send(method="turn/started",params={"turn":{"id":"turn"}})
        if params["model"] == "live":
            err = {"message":"Account rejected model"}
            send(method="error",params={"error":err,"willRetry":False})
            send(method="turn/completed",params={"turn":{"status":"failed","error":err}})
        else:
            assert params["model"] == "second"
            for i in range(40):
                send(method="item/agentMessage/delta",params={"delta":"ok","itemId":"item"})
            send(method="turn/completed",params={"turn":{"status":"completed"}})
    else:
        send(id=msg["id"],result={})
"#,
    )?;
    std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o700))?;
    let mut registry = DriverRegistry::default();
    registry.register(Arc::new(driver));
    let store = Arc::new(Store::open_in_memory()?);
    let sup = Supervisor::new(
        "test".into(),
        "host".into(),
        store.clone(),
        Arc::new(registry),
    )?;
    let mut live = SupervisorRpc(sup.clone()).subscribe_local_bus();
    let session = sup
        .spawn_session(
            None,
            None,
            "codex".into(),
            WorkspaceSpec {
                path: home.display().to_string(),
                repo_url: None,
            },
            None,
            SessionPolicy::default(),
        )
        .await?;
    let id = &session.session_id;
    let send = || sup.send_prompt(id, "Review".into(), PromptMode::FollowUp, "operator".into());
    let state = || store.get_session(id).unwrap().unwrap().summary.state;
    send().await?;
    assert!(wait_until(|| state() == SessionState::Failed, 3000).await);
    let events = sup.list_events_after(id, 0)?;
    assert_eq!(
        events
            .iter()
            .filter(|e| matches!(e.kind, EventKind::Error { .. }))
            .count(),
        1
    );
    assert_eq!(
        store.get_session(id)?.unwrap().summary.turn_started_at_ms,
        None
    );
    sup.update_session_config(id, Some(Some("second".into())), None, None)
        .await?;
    assert_eq!(state(), SessionState::Failed);
    send().await?;
    assert!(wait_until(|| state() == SessionState::Idle, 3000).await);
    let mut deltas = 0;
    let mut summaries = 0;
    let mut last_seq = 0;
    while let Ok(msg) = live.try_recv() {
        match msg {
            WsServerMessage::Event { event } => {
                assert!(event.raw_payload.is_none());
                assert!(event.seq > last_seq);
                last_seq = event.seq;
                if matches!(event.kind, EventKind::MessageDelta { .. }) {
                    deltas += 1;
                }
            }
            WsServerMessage::SessionUpdated { .. } => summaries += 1,
            _ => {}
        }
    }
    assert_eq!(deltas, 40);
    assert!(
        summaries < 20,
        "sent {summaries} summaries for {deltas} deltas"
    );
    let history = sup.list_events_after(id, 0)?;
    assert!(history.iter().any(|e| e.raw_payload.is_some()));
    assert_eq!(last_seq, history.last().unwrap().seq);
    sup.hibernate(id).await?;
    std::fs::remove_dir_all(home)?;
    Ok(())
}
