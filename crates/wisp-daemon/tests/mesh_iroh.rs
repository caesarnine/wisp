use anyhow::Result;
use iroh::SecretKey;
use std::sync::Arc;
use std::time::Duration;
use wisp_daemon::supervisor::SupervisorRpc;
use wisp_daemon::Supervisor;
use wisp_drivers::DriverRegistry;
use wisp_net::{NetMode, NetNode};
use wisp_proto::{
    ApprovalDecision, EventKind, PeerRole, PromptMode, RpcRequest, RpcResponse, SessionPolicy,
    SessionState, WorkspaceSpec, WsServerMessage,
};
use wisp_store::Store;

async fn spawn_test_node(name: &str) -> Result<(Arc<Supervisor>, Arc<Store>, Arc<NetNode>)> {
    let key = SecretKey::generate();
    let endpoint_id = key.public().to_string();
    let store = Arc::new(Store::open_in_memory()?);
    let drivers = Arc::new(DriverRegistry::default());
    let sup = Supervisor::new(endpoint_id, name.into(), store.clone(), drivers)?;
    let net = NetNode::start(
        key,
        NetMode::LocalOnly,
        Arc::new(SupervisorRpc(sup.clone())),
        sup.blob_store(),
    )
    .await?;
    sup.attach_net(net.clone()).await;
    Ok((sup, store, net))
}

async fn wait_until<F>(mut check: F, timeout_ms: u64) -> bool
where
    F: FnMut() -> bool,
{
    let deadline = tokio::time::Instant::now() + Duration::from_millis(timeout_ms);
    while tokio::time::Instant::now() < deadline {
        if check() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
    check()
}

#[tokio::test]
async fn iroh_mesh_pair_remote_spawn_envelope_and_live_migration() -> Result<()> {
    let (laptop, laptop_store, laptop_net) = spawn_test_node("laptop").await?;
    let (server, server_store, server_net) = spawn_test_node("server-1").await?;
    let (_intruder, _intruder_store, intruder_net) = spawn_test_node("intruder").await?;

    // 1. Unauthorized peer must be rejected over Iroh RPC
    let unauth_resp = intruder_net
        .call_addr(&laptop_net.addr_json()?, RpcRequest::NodeStatus)
        .await?;
    assert!(
        matches!(unauth_resp, RpcResponse::Error { ref message } if message.contains("unauthorized")),
        "expected unauthorized error, got {unauth_resp:?}"
    );

    // 2. Pair server-1 with laptop via one-time PairingTicket over real Iroh QUIC
    let (ticket, _meta) = laptop.create_pairing_ticket(PeerRole::Server, 300).await?;
    let paired = server.join_pairing_ticket(&ticket).await?;
    assert_eq!(paired.label, "laptop");

    // Wait for mutual watchers to mark both peers online
    tokio::time::timeout(Duration::from_secs(6), async {
        while !laptop
            .list_peers()
            .await
            .unwrap()
            .iter()
            .any(|p| p.endpoint_id == server.node_id && p.online)
            || !server
                .list_peers()
                .await
                .unwrap()
                .iter()
                .any(|p| p.endpoint_id == laptop.node_id && p.online)
        {
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    })
    .await?;

    // Subscribe to laptop's live bus to verify remote streaming events arrive from server-1
    let mut laptop_bus = laptop.subscribe_bus();

    // 3. From laptop, remotely spawn a session on server-1 that triggers an approval
    let remote_ses = laptop
        .spawn_session_on_opts(
            Some("server-1".into()),
            Some("Remote Deploy".into()),
            None,
            "mock".into(),
            None,
            None,
            Some("ask".into()),
            WorkspaceSpec {
                path: ".".into(),
                repo_url: None,
            },
            Some("Run bash deploy check on server-1".into()),
            SessionPolicy::default(),
            None,
            false,
            None,
        )
        .await?;
    assert_eq!(remote_ses.owner_node, server.node_id);
    assert_eq!(remote_ses.owner_name, "server-1");

    // Wait for server-1 to hit WaitingApproval
    let got_approval = wait_until(
        || {
            !server
                .list_pending_approvals(Some(&remote_ses.session_id))
                .unwrap_or_default()
                .is_empty()
        },
        4000,
    )
    .await;
    assert!(
        got_approval,
        "remote session should request approval on server-1"
    );
    assert!(server
        .archive_session(&remote_ses.session_id, true)
        .is_err());
    assert!(server.hibernate(&remote_ses.session_id).await.is_err());
    assert!(server
        .move_session(&remote_ses.session_id, "laptop", None)
        .await
        .is_err());

    // Query & resolve the remote approval from laptop transparently over Iroh
    let approvals = laptop.list_approvals_routed(&remote_ses.session_id).await?;
    assert_eq!(approvals.len(), 1);
    laptop
        .resolve_approval_routed(
            &remote_ses.session_id,
            &approvals[0].approval_id,
            ApprovalDecision::AllowOnce,
            laptop.node_id.clone(),
        )
        .await?;

    let remote_finished = wait_until(
        || {
            server_store
                .get_session(&remote_ses.session_id)
                .ok()
                .flatten()
                .map(|r| r.summary.state == SessionState::Idle)
                .unwrap_or(false)
        },
        4000,
    )
    .await;
    assert!(
        remote_finished,
        "remote session should complete after remote approval"
    );

    // Confirm laptop received at least one pushed remote Event over the Iroh subscribe stream
    let mut saw_remote_push = false;
    while let Ok(Ok(msg)) = tokio::time::timeout(Duration::from_secs(2), laptop_bus.recv()).await {
        if let WsServerMessage::Event { event } = msg {
            if event.session_id == remote_ses.session_id {
                saw_remote_push = true;
                break;
            }
        }
    }
    assert!(
        saw_remote_push,
        "laptop bus should receive live pushed events from server-1 over Iroh"
    );

    // 4. Cross-node inter-agent envelope: laptop session wakes a cold reviewer session on server-1
    // Never migrate the developer's checkout or register worktrees in it.
    let fixture = std::env::temp_dir().join(format!("wisp-mesh-{}", ulid::Ulid::new()));
    std::fs::create_dir(&fixture)?;
    std::fs::write(fixture.join("note.txt"), "portable")?;
    let laptop_ses = laptop
        .spawn_session(
            Some("Laptop Coder".into()),
            None,
            "mock".into(),
            WorkspaceSpec {
                path: fixture.to_string_lossy().into_owned(),
                repo_url: None,
            },
            None,
            SessionPolicy::default(),
        )
        .await?;
    let server_reviewer = laptop
        .spawn_session_on(
            Some("server-1".into()),
            Some("Server Reviewer".into()),
            Some(laptop_ses.thread_id.clone()),
            "mock".into(),
            WorkspaceSpec {
                path: ".".into(),
                repo_url: None,
            },
            None,
            SessionPolicy::default(),
        )
        .await?;
    assert_eq!(server_reviewer.state, SessionState::Cold);

    laptop
        .send_inter_agent_message(
            &laptop_ses.session_id,
            &server_reviewer.session_id,
            "Please review my API changes".into(),
        )
        .await?;

    let reviewer_woke = wait_until(
        || {
            let evs = server
                .list_events_after(&server_reviewer.session_id, 0)
                .unwrap_or_default();
            evs.iter()
                .any(|e| matches!(e.kind, EventKind::EnvelopeReceived { .. }))
                && evs
                    .iter()
                    .any(|e| matches!(e.kind, EventKind::TurnCompleted { .. }))
        },
        4000,
    )
    .await;
    assert!(
        reviewer_woke,
        "cold session on server-1 must auto-wake when messaged by laptop over Iroh"
    );

    // 5. Live Session Migration: move `laptop_ses` from laptop -> server-1
    laptop
        .send_prompt(
            &laptop_ses.session_id,
            "Draft initial design before closing laptop lid".into(),
            PromptMode::FollowUp,
            "laptop-cli".into(),
        )
        .await?;
    let laptop_turn_done = wait_until(
        || {
            laptop_store
                .get_session(&laptop_ses.session_id)
                .ok()
                .flatten()
                .map(|r| r.summary.state == SessionState::Idle)
                .unwrap_or(false)
        },
        4000,
    )
    .await;
    assert!(laptop_turn_done);

    let ack = laptop
        .move_session(&laptop_ses.session_id, "server-1", None)
        .await?;
    assert_eq!(ack.new_generation, 2);
    assert_eq!(ack.target_node, server.node_id);

    // Laptop copy must be tombstoned as Moved
    let tombstone = laptop_store
        .get_session(&laptop_ses.session_id)?
        .expect("tombstone exists");
    assert_eq!(tombstone.summary.state, SessionState::Moved);
    assert_eq!(
        tombstone.summary.moved_to_endpoint.as_deref(),
        Some(server.node_id.as_str())
    );

    // Server copy must exist at generation 2 with SessionMigrated event
    let server_events = server.list_events_after(&laptop_ses.session_id, 0)?;
    assert!(server_events.iter().any(|e| matches!(
        e.kind,
        EventKind::SessionMigrated {
            new_generation: 2,
            ..
        }
    )));

    // Continuing the same session ID from laptop transparently routes over Iroh to server-1!
    let next_ev = laptop
        .send_prompt_routed(
            &laptop_ses.session_id,
            "Continue working now that you live on server-1".into(),
            PromptMode::FollowUp,
            "laptop-after-move".into(),
        )
        .await?;
    assert_eq!(next_ev.generation, 2);

    let migrated_turn_done = wait_until(
        || {
            server_store
                .get_session(&laptop_ses.session_id)
                .ok()
                .flatten()
                .map(|r| r.summary.state == SessionState::Idle && r.summary.last_seq > next_ev.seq)
                .unwrap_or(false)
        },
        4000,
    )
    .await;
    assert!(
        migrated_turn_done,
        "migrated session should run seamlessly on server-1"
    );

    // 7. Bidirectional move: pull the session BACK from server-1 to laptop via routed move!
    let back_ack = laptop
        .move_session_routed(&laptop_ses.session_id, "laptop", None)
        .await?;
    assert_eq!(back_ack.new_generation, 3);
    assert_eq!(back_ack.target_node, laptop.node_id);

    // 8. Batch drain ("Shut my laptop"): hand off all local sessions on laptop -> server-1!
    let drain = laptop.drain_local_sessions("server-1", None).await?;
    assert!(drain.failed.is_empty(), "drain should have zero failures");
    assert!(
        drain
            .moved
            .iter()
            .any(|a| a.session_id == laptop_ses.session_id && a.new_generation == 4),
        "drain should migrate laptop session back to server-1 at gen 4"
    );

    let _ = laptop_net.shutdown().await;
    let _ = server_net.shutdown().await;
    let _ = intruder_net.shutdown().await;
    let final_folder = std::path::Path::new(&drain.moved[0].workspace);
    assert_eq!(
        std::fs::read_to_string(final_folder.join("note.txt"))?,
        "portable"
    );
    std::fs::remove_dir_all(fixture)?;
    Ok(())
}

#[tokio::test]
async fn lost_handoff_ack_reuses_receipt_after_restart_reconciliation() -> Result<()> {
    use wisp_proto::{work::WorkOp, MigrationBundle};

    let (source, store, source_net) = spawn_test_node("source").await?;
    let (target, _, target_net) = spawn_test_node("target").await?;
    let (ticket, _) = source.create_pairing_ticket(PeerRole::Server, 300).await?;
    target.join_pairing_ticket(&ticket).await?;
    let fixture = std::env::temp_dir().join(format!("wisp-mesh-{}", ulid::Ulid::new()));
    std::fs::create_dir(&fixture)?;
    std::fs::write(fixture.join("project.txt"), "unsaved")?;
    let session = source
        .spawn_session(
            Some("Recovery".into()),
            None,
            "mock".into(),
            WorkspaceSpec {
                path: fixture.to_string_lossy().into_owned(),
                repo_url: None,
            },
            None,
            SessionPolicy::default(),
        )
        .await?;
    let id = session.session_id.clone();
    let delta = source
        .work_on(
            "local",
            WorkOp::Revision {
                session_id: id.clone(),
            },
        )
        .await?;
    let (row, events, pending_inbox) = store.export_session_for_migration(&id)?;
    let bundle = MigrationBundle {
        continuity: None,
        scratch: false,
        source_key: None,
        draft: None,
        task: None,
        reviews: vec![],
        from_node: source.node_id.clone(),
        from_node_name: source.node_name.clone(),
        session,
        policy: row.policy,
        events,
        pending_inbox,
        target_workspace_hint: None,
        workspace_delta: Some(serde_json::from_value(delta)?),
        native_state: None,
    };

    // Deliver the request, then simulate the source exiting before recording the reply.
    store.begin_move(&target.node_id, &bundle)?;
    let response = source_net
        .call_addr(
            &target_net.addr_json()?,
            RpcRequest::MigrateSession { bundle },
        )
        .await?;
    let RpcResponse::Migrated { ack } = response else {
        anyhow::bail!("migration failed: {response:?}");
    };
    store.reconcile_after_restart()?;
    assert_eq!(
        store.get_session(&id)?.unwrap().summary.state,
        SessionState::Migrating
    );
    assert!(source
        .send_prompt_routed(
            &id,
            "must stay frozen".into(),
            PromptMode::FollowUp,
            "test".into()
        )
        .await
        .is_err());

    // The source can finish even when the original workspace no longer exists.
    std::fs::remove_dir_all(fixture)?;
    let recovered = source
        .move_session_routed(&id, &target.node_id, None)
        .await?;
    assert_eq!(recovered.workspace, ack.workspace);
    assert_eq!(recovered.new_generation, 2);
    assert_eq!(
        store.get_session(&id)?.unwrap().summary.state,
        SessionState::Moved
    );
    let migrations = target
        .list_events_after(&id, 0)?
        .into_iter()
        .filter(|e| matches!(e.kind, EventKind::SessionMigrated { .. }))
        .count();
    assert_eq!(migrations, 1);
    source.shutdown().await;
    target.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn lan_pair_sas_handshake_mutually_authorizes_peers() -> Result<()> {
    let (macbook, macbook_store, mac_net) = spawn_test_node("macbook").await?;
    let (studio, studio_store, studio_net) = spawn_test_node("studio").await?;

    // Simulate UDP multicast beacon having discovered `studio` on the LAN
    macbook
        .register_lan_peer(wisp_proto::DiscoveredLanPeer {
            endpoint_id: studio.node_id.clone(),
            node_name: studio.node_name.clone(),
            addr_json: studio_net.addr_json()?,
            lan_ip: "192.168.1.42".into(),
            http_port: 7420,
            drivers_ready: vec!["mock".into()],
            already_paired: false,
            last_seen_ms: wisp_proto::now_ms(),
        })
        .await;

    // Step 1: MacBook proposes LAN pairing -> receives 6-digit SAS code
    let outgoing = macbook.propose_lan_pair(&studio.node_id).await?;
    assert_eq!(outgoing.direction, "outgoing");
    assert_eq!(outgoing.sas_code.len(), 7);

    // Step 2: Studio must now hold an incoming request with the EXACT same SAS code
    let incoming_list = studio.list_pending_lan_pairs().await;
    assert_eq!(incoming_list.len(), 1);
    assert_eq!(incoming_list[0].direction, "incoming");
    assert_eq!(incoming_list[0].sas_code, outgoing.sas_code);

    // Step 3: Studio approves by typing the SAS code (even with a hyphen instead of space)
    let hyphenated_code = outgoing.sas_code.replace(' ', "-");
    let paired_mac = studio.approve_lan_pair(&hyphenated_code).await?;
    assert_eq!(paired_mac.endpoint_id, macbook.node_id);

    // Step 4: Both sides must now be mutually authorized in SQLite!
    assert!(studio_store.is_peer_authorized(&macbook.node_id)?);
    assert!(macbook_store.is_peer_authorized(&studio.node_id)?);

    let _ = mac_net.shutdown().await;
    let _ = studio_net.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn iroh_remote_driver_refresh_and_setup_pty_security() -> Result<()> {
    let (laptop, laptop_store, laptop_net) = spawn_test_node("laptop").await?;
    let (server, _server_store, server_net) = spawn_test_node("server").await?;
    let (viewer, _viewer_store, viewer_net) = spawn_test_node("viewer").await?;
    let (_stranger, _stranger_store, stranger_net) = spawn_test_node("stranger").await?;

    // Pair server (Server role) with laptop, and pair viewer (Viewer role) with server
    let (ticket_s, _) = laptop.create_pairing_ticket(PeerRole::Server, 300).await?;
    server.join_pairing_ticket(&ticket_s).await?;

    let (ticket_v, _) = server.create_pairing_ticket(PeerRole::Viewer, 300).await?;
    viewer.join_pairing_ticket(&ticket_v).await?;

    let paired_ok = wait_until(
        || {
            laptop_store
                .is_peer_authorized(&server.node_id)
                .unwrap_or(false)
        },
        3000,
    )
    .await;
    assert!(paired_ok);

    // 1. Remote RefreshDrivers RPC from laptop -> server
    let remote_drivers = laptop.refresh_drivers_on(Some("server")).await?;
    assert!(
        remote_drivers.iter().any(|d| d.name == "mock"),
        "expected mock driver in remote descriptors"
    );
    let claude_desc = remote_drivers
        .iter()
        .find(|d| d.name == "claude")
        .expect("claude descriptor present");
    assert!(
        claude_desc.upgrade_command.is_some(),
        "claude descriptor should carry upgrade_command"
    );

    // 2. Live DriversUpdated propagation when server refreshes locally
    let mut laptop_bus = laptop.subscribe_bus();
    let _ = server.refresh_drivers().await;
    let saw_peer_update = tokio::time::timeout(Duration::from_secs(3), async {
        while let Ok(msg) = laptop_bus.recv().await {
            if let WsServerMessage::PeerUpdated { peer } = msg {
                if peer.endpoint_id == server.node_id && !peer.drivers.is_empty() {
                    return true;
                }
            }
        }
        false
    })
    .await
    .unwrap_or(false);
    assert!(
        saw_peer_update,
        "laptop should receive live PeerUpdated when server broadcasts DriversUpdated"
    );

    // 3. Disallowed setup action is rejected locally & remotely
    let bad_action = laptop
        .open_setup_pty(Some("server"), "claude", "rm -rf /", 80, 24)
        .await;
    assert!(
        bad_action.is_err(),
        "arbitrary setup action must be rejected"
    );

    // 4. Viewer peer is blocked from opening a remote setup/upgrade PTY on server
    let viewer_attempt = viewer_net
        .open_remote_setup_pty(
            &server.node_id,
            Some(&server_net.addr_json()?),
            "codex",
            "upgrade",
            80,
            24,
        )
        .await;
    match viewer_attempt {
        Err(err) => assert!(
            err.to_string().contains("viewer peers cannot run"),
            "expected viewer rejection, got: {err}"
        ),
        Ok(_) => panic!("viewer peer must not be allowed to run remote setup PTY"),
    }

    // 5. Unpaired stranger is blocked from opening a remote setup PTY on server
    let stranger_attempt = stranger_net
        .open_remote_setup_pty(
            &server.node_id,
            Some(&server_net.addr_json()?),
            "codex",
            "upgrade",
            80,
            24,
        )
        .await;
    match stranger_attempt {
        Err(err) => assert!(
            err.to_string().contains("unauthorized"),
            "expected unauthorized rejection, got: {err}"
        ),
        Ok(_) => panic!("unpaired peer must not be allowed to run remote setup PTY"),
    }

    let _ = laptop_net.shutdown().await;
    let _ = server_net.shutdown().await;
    let _ = viewer_net.shutdown().await;
    let _ = stranger_net.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn browser_client_and_viewer_role_acl_and_immediate_revocation() -> Result<()> {
    let (host, _host_store, host_net) = spawn_test_node("host").await?;
    let (client, _client_store, client_net) = spawn_test_node("browser-client").await?;
    let (viewer, _viewer_store, viewer_net) = spawn_test_node("browser-viewer").await?;

    let host_addr = host_net.addr_json()?;

    // Pair a Browser Client (PeerRole::Client) and a Browser Viewer (PeerRole::Viewer)
    let (ticket_c, _) = host.create_pairing_ticket(PeerRole::Client, 300).await?;
    client.join_pairing_ticket(&ticket_c).await?;

    let (ticket_v, _) = host.create_pairing_ticket(PeerRole::Viewer, 300).await?;
    viewer.join_pairing_ticket(&ticket_v).await?;

    // 1. Viewer CAN execute read RPCs (NodeStatus, ListSessions)
    let v_info = viewer_net
        .call_peer(
            &host.node_id,
            Some(&host_addr),
            wisp_proto::RpcRequest::NodeStatus,
        )
        .await?;
    assert!(matches!(v_info, wisp_proto::RpcResponse::NodeStatus { .. }));

    // 2. Viewer is DENIED mutating RPCs (SpawnSession)
    let v_spawn = viewer_net
        .call_peer(
            &host.node_id,
            Some(&host_addr),
            wisp_proto::RpcRequest::SpawnSession {
                title: Some("Should Fail".into()),
                thread_id: None,
                driver: "mock".into(),
                model: None,
                effort: None,
                permission_mode: None,
                workspace: WorkspaceSpec {
                    path: ".".into(),
                    repo_url: None,
                },
                policy: SessionPolicy::default(),
                workspace_delta: None,
                initial_prompt: None,
                isolate_worktree: false,
                branch: None,
                parent_session_id: None,
            },
        )
        .await?;
    assert!(
        matches!(v_spawn, wisp_proto::RpcResponse::Error { ref message } if message.to_lowercase().contains("viewer") || message.to_lowercase().contains("read-only")),
        "expected viewer rejection on SpawnSession, got: {v_spawn:?}"
    );

    // 3. Client CAN execute mutating RPCs (SpawnSession)
    let c_spawn = client_net
        .call_peer(
            &host.node_id,
            Some(&host_addr),
            wisp_proto::RpcRequest::SpawnSession {
                title: Some("Client Spawned".into()),
                thread_id: None,
                driver: "mock".into(),
                model: None,
                effort: None,
                permission_mode: None,
                workspace: WorkspaceSpec {
                    path: ".".into(),
                    repo_url: None,
                },
                policy: SessionPolicy::default(),
                workspace_delta: None,
                initial_prompt: None,
                isolate_worktree: false,
                branch: None,
                parent_session_id: None,
            },
        )
        .await?;
    let RpcResponse::Session { session } = c_spawn else {
        panic!("expected a session")
    };
    let team = |command| -> Result<RpcRequest> {
        Ok(RpcRequest::Work {
            action: serde_json::from_value(serde_json::json!({
                "op":"team","session_id":session.session_id,"generation":session.generation,"command":command
            }))?,
        })
    };
    let profile = serde_json::json!({"action":"bind","expected":0,"profile":{"name":"Kim","instructions":"Operator only"}});
    let saved = client_net
        .call_peer(&host.node_id, Some(&host_addr), team(profile.clone())?)
        .await?;
    assert!(
        matches!(saved,RpcResponse::Work{ref result} if result.to_string().contains("Operator only"))
    );
    let view = viewer_net
        .call_peer(
            &host.node_id,
            Some(&host_addr),
            team(serde_json::json!({"action":"snapshot"}))?,
        )
        .await?;
    assert!(
        matches!(view,RpcResponse::Work{ref result} if result.to_string().contains("Kim") && !result.to_string().contains("Operator only"))
    );
    for command in [
        profile,
        serde_json::json!({"action":"records","scope":"task","operation":{"action":"write","request_id":"oops","body":"denied"}}),
        serde_json::json!({"action":"stop","assignment_id":"asn_example"}),
    ] {
        let request = team(command)?;
        assert!(request.is_mutating());
        let attempted = viewer_net
            .call_peer(&host.node_id, Some(&host_addr), request)
            .await?;
        assert!(
            matches!(attempted,RpcResponse::Error{ref message} if message.contains("viewer")),
            "{attempted:?}"
        );
    }
    let forged = RpcRequest::Agent {
        action: Box::new(wisp_proto::collaboration::AgentOp::History {
            session: session.session_id,
            thread: None,
            before: None,
            limit: 1,
        }),
    };
    assert!(matches!(
        client_net
            .call_peer(&host.node_id, Some(&host_addr), forged)
            .await?,
        RpcResponse::Error { .. }
    ));

    // 4. Revoking the Client peer immediately removes authorization and disconnects it
    let revoked = host.revoke_peer(&client.node_id).await?;
    assert!(revoked, "revoke_peer should return true for paired client");

    let after_revoke = client_net
        .call_peer(
            &host.node_id,
            Some(&host_addr),
            wisp_proto::RpcRequest::ListSessions,
        )
        .await;
    match after_revoke {
        Err(_) => {}
        Ok(wisp_proto::RpcResponse::Error { message }) => {
            assert!(
                message.to_lowercase().contains("unauthorized")
                    || message.to_lowercase().contains("not authorized"),
                "expected unauthorized error after revoke, got: {message}"
            );
        }
        Ok(other) => panic!("revoked client must not succeed on RPCs, got: {other:?}"),
    }

    let _ = host_net.shutdown().await;
    let _ = client_net.shutdown().await;
    let _ = viewer_net.shutdown().await;
    Ok(())
}
