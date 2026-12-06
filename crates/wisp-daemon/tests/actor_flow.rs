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
        .spawn_session(
            Some("Builder".into()),
            None,
            "mock".into(),
            WorkspaceSpec {
                path: ".".into(),
                repo_url: None,
            },
            None,
            SessionPolicy::default(),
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
            let events = sup.list_events_after(&ses_b.session_id, 0).unwrap_or_default();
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
