use anyhow::Result;
use axum::{Router, routing::get};
use base64::{Engine, engine::general_purpose::STANDARD};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::{path::PathBuf, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    time::timeout,
};
use wisp_daemon::{DaemonConfig, Supervisor, start_daemon_with_drivers};
use wisp_drivers::DriverRegistry;
use wisp_net::NetMode;
use wisp_proto::{PeerRole, SessionPolicy, WorkspaceSpec, work::WorkOp};

struct Fixture(PathBuf);
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
impl Fixture {
    async fn start(&self, name: &str) -> Result<Arc<Supervisor>> {
        let dir = self.0.join(name);
        std::fs::create_dir_all(&dir)?;
        let cfg = DaemonConfig {
            node_name: name.into(),
            data_dir: dir.clone(),
            db_path: dir.join("test.db"),
            key_path: dir.join("test.key"),
            net_mode: NetMode::LocalOnly,
            ..DaemonConfig::default_with_bind("127.0.0.1:0".parse()?)
        };
        Ok(
            start_daemon_with_drivers(cfg, Arc::new(DriverRegistry::default()))
                .await?
                .1,
        )
    }
}

fn op(cmd: Value) -> WorkOp {
    serde_json::from_value(json!({"op":"portal","command":cmd})).unwrap()
}

#[tokio::test]
async fn paired_portal_permissions_lifetime_and_browser_roundtrip() -> Result<()> {
    let dir = Fixture(std::env::temp_dir().join(format!("portals-{}", ulid::Ulid::new())));
    let laptop = dir.start("laptop").await?;
    let cluster = dir.start("cluster").await?;
    let phone = dir.start("phone").await?;
    let viewer = dir.start("viewer").await?;
    for (peer, role) in [
        (&cluster, PeerRole::Server),
        (&phone, PeerRole::Client),
        (&viewer, PeerRole::Viewer),
    ] {
        peer.join_pairing_ticket(&laptop.create_pairing_ticket(role, 300).await?.0)
            .await?;
    }
    let session = laptop
        .spawn_session(
            Some("Lead".into()),
            None,
            "mock".into(),
            WorkspaceSpec {
                path: dir.0.display().to_string(),
                repo_url: None,
            },
            None,
            SessionPolicy::default(),
        )
        .await?;
    let sid = session.session_id.as_str();
    let token = laptop.issue_mcp_token(sid).await;
    let tool = |args| Box::pin(laptop.execute_mcp_tool(sid, &token, "wisp_portal", args));
    assert!(tool(json!({"action":"list"})).await.is_err());
    laptop
        .work_on(
            "local",
            WorkOp::SetLead {
                session_id: Some(sid.to_owned()),
            },
        )
        .await?;
    assert_eq!(
        phone.work_on("laptop", WorkOp::Overview).await?["lead"]["session_id"],
        sid
    );
    let list = || op(json!({"action":"list"}));
    assert!(viewer.work_on("laptop", list()).await.is_err());
    assert!(tool(json!({"action":"catalog"})).await.is_err());

    let tcp = TcpListener::bind("127.0.0.1:0").await?;
    let definitions = dir.0.join("cluster/portal-services.json");
    let grant = |peer: &str| -> Result<()> {
        std::fs::write(
            &definitions,
            json!({"stage":{"host":"127.0.0.1","label":"Staging DB",
            "port":tcp.local_addr()?.port(),"allow":[peer]}})
            .to_string(),
        )?;
        Ok(())
    };
    let config = json!({"node_id":cluster.node_id, "service":"stage"});
    let open = json!({"action":"open","name":"Store","source":config});
    grant(&phone.node_id)?;
    assert!(tool(open.clone()).await.is_err());
    grant(&laptop.node_id)?;
    let available = tool(json!({"action":"sources"})).await?;
    assert_eq!(
        available["sources"][0]["services"][0]["label"],
        "Staging DB"
    );
    assert!(!available.to_string().contains("127.0.0.1"));
    let portal = tool(open.clone()).await?;
    let id = &portal["id"];
    assert_eq!(tool(open).await?["id"], *id, "reuse the existing listener");
    let port = portal["binding"]["source"]["local_port"].as_u64().unwrap() as u16;
    let _probe = tcp.accept().await?;
    let mut conn = TcpStream::connect(("127.0.0.1", port)).await?;
    let mut remote = timeout(Duration::from_secs(4), tcp.accept()).await??.0;
    conn.write_all(b"price").await?;
    let mut buf = [0; 5];
    timeout(Duration::from_secs(2), remote.read_exact(&mut buf)).await??;
    assert_eq!(&buf, b"price");
    remote.write_all(b"42.00").await?;
    timeout(Duration::from_secs(2), conn.read_exact(&mut buf)).await??;
    assert_eq!(&buf, b"42.00");
    // A grant removed on disk must take effect even on a pooled connection.
    grant(&phone.node_id)?;
    let mut denied = TcpStream::connect(("127.0.0.1", port)).await?;
    assert_eq!(
        timeout(Duration::from_secs(3), denied.read(&mut buf)).await??,
        0
    );
    grant(&laptop.node_id)?;

    let instruction = |p| json!({"action":"preview","portal_id":id,"app_port":p});
    assert!(tool(instruction(port)).await.is_err());
    assert!(tool(instruction(laptop.http_port())).await.is_err());
    let web = TcpListener::bind("127.0.0.1:0").await?;
    let web_port = web.local_addr()?.port();
    let app = Router::new().route("/price", get(|| async { "42.00" }));
    let app_task = tokio::spawn(async move { axum::serve(web, app).await.unwrap() });
    // A printed URL does not grant the session agent or another paired
    // operator access to a new private view, even with its exact identity.
    let click = json!({"action":"open_local","session_id":sid,"name":"Local","app_port":web_port});
    let private = laptop.work_on("local", op(click.clone())).await?;
    let private_id = &private["id"];
    let share = json!({"action":"share_local","portal_id":private_id});
    assert_eq!(private["operator_only"], true);
    assert_eq!(
        laptop.work_on("local", op(click.clone())).await?["id"],
        *private_id
    );
    assert_eq!(
        phone.work_on("laptop", WorkOp::Overview).await?["portal_count"],
        1
    );
    assert!(
        !phone
            .work_on("laptop", list())
            .await?
            .to_string()
            .contains(private_id.as_str().unwrap())
    );
    assert!(
        !tool(json!({"action":"list"}))
            .await?
            .to_string()
            .contains(private_id.as_str().unwrap())
    );
    assert!(tool(click.clone()).await.is_err());
    assert!(tool(share.clone()).await.is_err());
    assert!(
        tool(json!({"action":"close","portal_id":private_id}))
            .await
            .is_err()
    );
    let private_fetch = json!({"action":"fetch","portal_id":private_id,"version":private["version"],
        "request":{"method":"GET","path":"/price"}});
    laptop.work_on("local", op(private_fetch.clone())).await?;
    assert!(
        phone
            .work_on("laptop", op(private_fetch.clone()))
            .await
            .is_err()
    );
    assert!(phone.work_on("laptop", op(share.clone())).await.is_err());
    let socket = json!({"action":"socket","portal_id":private_id,"version":private["version"],
        "view_id":"phone","socket":{"op":"open","path":"/ws"}});
    let hidden_socket = phone.work_on("laptop", op(socket)).await?;
    assert_eq!(hidden_socket["event"], "close");
    let shared = laptop.work_on("local", op(share)).await?;
    assert_eq!(shared["operator_only"], false);
    assert_eq!(shared["version"], private["version"]);
    phone.work_on("laptop", op(private_fetch)).await?;
    tool(json!({"action":"close","portal_id":private_id})).await?;
    // A lead can discover the DB port, start a server, then publish the app
    // and logs in one step. A rejected link must not publish half the result.
    let mut permissions = laptop.access(&laptop.node_id)?;
    permissions.commands = true;
    laptop.save_access(&laptop.node_id, permissions).await?;
    let logs = laptop
        .execute_mcp_tool(
            sid,
            &token,
            "wisp_terminal",
            json!({"action":"start","name":"Server","argv":["/bin/sleep","60"]}),
        )
        .await?;
    let pair = |terminal: &Value| {
        json!({"action":"preview","portal_id":id,
        "app_port":web_port,"terminal_id":terminal})
    };
    assert!(tool(pair(&json!("foreign"))).await.is_err());
    assert!(
        tool(json!({"action":"preview","portal_id":id,"app_port":null,
        "terminal_id":logs["id"]}))
        .await
        .is_err()
    );
    assert_eq!(
        tool(json!({"action":"list"})).await?["portals"][0]["sharing"],
        false
    );
    let paired = tool(pair(&logs["id"])).await?;
    assert_eq!(paired["id"], *id);
    assert_eq!(paired["terminal_id"], logs["id"]);
    assert_eq!(
        paired["pair_link"],
        format!("wisp://portal/{}/logs", id.as_str().unwrap())
    );
    assert_eq!(paired["binding"]["source"]["local_port"], port);
    tool(json!({"action":"link_terminal","portal_id":id,"terminal_id":null})).await?;
    let relinked = tool(pair(&logs["id"])).await?;
    assert_eq!(relinked["version"], paired["version"]);
    assert_eq!(relinked["pair_link"], paired["pair_link"]);
    assert!(tool(pair(&json!("foreign"))).await.is_err());
    let portal =
        tool(json!({"action":"open","name":"Store checkout","source":config,"app_port":web_port}))
            .await?;
    assert_eq!(
        portal["id"], *id,
        "adding an app must reuse the service portal"
    );
    assert_eq!(portal["binding"]["source"]["local_port"], port);
    assert_eq!(portal["terminal_id"], logs["id"]);
    let version = &portal["version"];
    assert_eq!(tool(instruction(web_port)).await?["version"], *version);
    let fetch = json!({"action":"fetch","portal_id":id,"version":version,
        "request":{"method":"GET","path":"/price?private=secret"}});
    assert!(tool(fetch.clone()).await.is_err());
    let result = phone.work_on("laptop", op(fetch.clone())).await?;
    assert_eq!(STANDARD.decode(result["body"].as_str().unwrap())?, b"42.00");
    let visit = json!({"action":"visit","portal_id":id,"version":version,
        "view_id":"device1","event":"tap","device":"phone"});
    phone.work_on("laptop", op(visit)).await?;
    let report = json!({"action":"report","portal_id":id,"version":version,
        "view_id":"device1","card":{"title":"Total matches","options":[{"id":"a","label":"Try A"}]}});
    let snap = phone.work_on("laptop", op(report)).await?;
    let choose = |option| {
        op(json!({"action":"choose","portal_id":id,"version":version,
        "card_id":snap["report"]["id"],"option_id":option}))
    };
    assert!(laptop.work_on("local", choose("invalid")).await.is_err());
    let visibility = |event| {
        op(json!({"action":"visit","portal_id":id,"version":version,
        "view_id":"device1","event":event,"device":"phone"}))
    };
    phone.work_on("laptop", visibility("background")).await?;
    assert!(laptop.work_on("local", choose("a")).await.is_err());
    phone.work_on("laptop", visibility("ping")).await?;
    laptop.work_on("local", choose("a")).await?;
    let state = phone.work_on("laptop", list()).await?;
    assert_eq!(state["portals"][0]["choice"]["option_id"], "a");
    // A second viewer keeps its own report. A choice for one view never
    // arrives at the other and a different peer cannot forge its reports.
    let on_desktop = json!({"action":"visit","portal_id":id,"version":version,
        "view_id":"desktop","event":"open","device":"desktop"});
    laptop.work_on("local", op(on_desktop)).await?;
    let problem = json!({"action":"report","portal_id":id,"version":version,
        "view_id":"device1","card":{"title":"Phone discrepancy","tone":"warning"}});
    assert!(laptop.work_on("local", op(problem.clone())).await.is_err());
    phone.work_on("laptop", op(problem)).await?;
    let ok = json!({"action":"report","portal_id":id,"version":version,
        "view_id":"desktop","card":{"title":"Desktop OK"}});
    let combined = laptop.work_on("local", op(ok)).await?;
    assert_eq!(combined["report"]["data"]["title"], "Phone discrepancy");
    assert_eq!(
        combined["views"][1]["report"]["data"]["title"],
        "Desktop OK"
    );
    assert!(combined["views"][1]["choice"].is_null());
    assert!(tool(json!({"action":"list"})).await?["portals"][0]["views"].is_null());
    tool(json!({"action":"component","portal_id":id,
        "card":{"title":"Try a quantity","options":[{"id":"three","label":"3 tickets"}]}}))
    .await?;
    let display = phone.work_on("laptop", list()).await?;
    assert_eq!(
        display["portals"][0]["component"]["data"]["title"],
        "Try a quantity"
    );
    assert!(
        tool(json!({"action":"component","portal_id":id,
        "card":{"title":"Invalid","options":[{"id":"a","label":"1"},{"id":"a","label":"2"}]}}))
        .await
        .is_err()
    );
    assert!(!state.to_string().contains("private=secret"));
    assert!(!state.to_string().contains("42.00"));
    assert!(
        !tool(json!({"action":"list"}))
            .await?
            .to_string()
            .contains("Total matches")
    );
    let stop = tool(json!({"action":"disconnect","portal_id":id})).await?;
    assert_eq!(stop["sharing"], true);
    assert_eq!(
        timeout(Duration::from_secs(3), conn.read(&mut buf)).await??,
        0
    );
    assert!(TcpStream::connect(("127.0.0.1", port)).await.is_err());
    let mut access = laptop.access(&phone.node_id)?;
    access.tunnel = false;
    laptop.save_access(&phone.node_id, access).await?;
    assert!(phone.work_on("laptop", op(fetch.clone())).await.is_err());
    assert!(laptop.work_on("local", op(fetch.clone())).await.is_ok());
    tool(json!({"action":"reload","portal_id":id})).await?;
    assert!(laptop.work_on("local", op(fetch.clone())).await.is_err());
    let late = json!({"action":"visit","portal_id":id,"version":version,
        "view_id":"device1","event":"leave","device":"phone"});
    assert!(laptop.work_on("local", op(late)).await.is_ok());
    assert!(laptop.work_on("local", list()).await?["portals"][0]["report"].is_null());
    tool(json!({"action":"preview","portal_id":id,"app_port":null})).await?;
    let restarted = tool(json!({"action":"connect","portal_id":id,"source":config})).await?;
    assert_eq!(restarted["sharing"], false);
    let link = laptop.work_on("local", op(click)).await?;
    assert_eq!(link["id"], *id);
    assert_eq!(
        link["sharing"], false,
        "click must not resume a shared port"
    );
    let reopened = tool(json!({"action":"open","name":"Checkout","app_port":web_port})).await?;
    assert_eq!(reopened["id"], *id);
    assert_eq!(reopened["sharing"], true);
    laptop.archive_session(sid, true)?;
    assert!(
        laptop.work_on("local", list()).await?["portals"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    assert!(tool(json!({"action":"list"})).await.is_err());
    app_task.abort();
    for node in [phone, viewer, cluster, laptop] {
        node.shutdown().await;
    }
    Ok(())
}

#[tokio::test]
async fn delegation_and_preview_sockets_are_scoped() -> Result<()> {
    let dir = Fixture(std::env::temp_dir().join(format!("portals-{}", ulid::Ulid::new())));
    let laptop = dir.start("laptop").await?;
    let phone = dir.start("phone").await?;
    phone
        .join_pairing_ticket(&laptop.create_pairing_ticket(PeerRole::Client, 300).await?.0)
        .await?;
    let lead = laptop
        .spawn_session(
            None,
            None,
            "mock".into(),
            WorkspaceSpec {
                path: dir.0.display().to_string(),
                repo_url: None,
            },
            None,
            SessionPolicy::default(),
        )
        .await?;
    let sid = &lead.session_id;
    laptop
        .work_on(
            "local",
            WorkOp::SetLead {
                session_id: Some(sid.clone()),
            },
        )
        .await?;
    let token = laptop.issue_mcp_token(sid).await;
    let child = laptop
        .execute_mcp_tool(
            sid,
            &token,
            "wisp_spawn",
            json!({"driver":"mock","workspace":dir.0,"prompt":"Check the app"}),
        )
        .await?;
    let cid = child["session_id"].as_str().unwrap();
    assert_eq!(child["thread_id"], lead.thread_id);
    // The spawn RPC returns before the actor starts consuming the brief.
    timeout(Duration::from_secs(4),async {
        loop {
            if laptop.list_events_after(cid,0).unwrap().iter().any(|ev| matches!(&ev.kind,
                wisp_proto::EventKind::PromptAccepted{text,..} if text.contains("wisp_send") && text.contains(sid))) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }).await?;
    let child_token = laptop.issue_mcp_token(cid).await;
    assert!(
        laptop
            .execute_mcp_tool(cid, &child_token, "wisp_portal", json!({"action":"list"}))
            .await
            .is_err()
    );
    assert!(
        laptop
            .work_on(
                "local",
                WorkOp::SetLead {
                    session_id: Some(cid.into())
                }
            )
            .await
            .is_err()
    );

    let app = TcpListener::bind("127.0.0.1:0").await?;
    let port = app.local_addr()?.port();
    let preview = laptop
        .work_on(
            "local",
            op(json!({"action":"open","session_id":sid,"name":"App","app_port":port})),
        )
        .await?;
    let id = &preview["id"];
    let _probe = app.accept().await?;
    let server = tokio::spawn(async move {
        let mut socket = tokio_tungstenite::accept_async(app.accept().await.unwrap().0)
            .await
            .unwrap();
        let frame = socket.next().await.unwrap().unwrap();
        socket.send(frame).await.unwrap();
        let _ = socket.next().await;
    });
    let socket = |view, cmd| {
        op(
            json!({"action":"socket","portal_id":id,"version":preview["version"],
        "view_id":view,"socket":cmd}),
        )
    };
    assert!(
        phone
            .work_on(
                "laptop",
                socket("phone", json!({"op":"open","path":"//other"}))
            )
            .await
            .is_err()
    );
    let channel = phone
        .work_on(
            "laptop",
            socket("phone", json!({"op":"open","path":"/socket"})),
        )
        .await?;
    let key = &channel["id"];
    let read = |view| socket(view, json!({"op":"read","id":key}));
    phone
        .work_on(
            "laptop",
            socket(
                "phone",
                json!({"op":"send","id":key,"binary":true,"data":"AQID"}),
            ),
        )
        .await?;
    assert_eq!(
        phone.work_on("laptop", read("other")).await?["event"],
        "close"
    );
    assert_eq!(
        laptop.work_on("local", read("phone")).await?["event"],
        "close"
    );
    assert_eq!(
        phone.work_on("laptop", read("phone")).await?["data"],
        "AQID"
    );
    let close = op(json!({"action":"close","portal_id":id}));
    let waiting = phone.work_on("laptop", read("phone"));
    let stop = async {
        tokio::time::sleep(Duration::from_millis(50)).await;
        laptop.work_on("local", close).await
    };
    let (end, closed) = timeout(Duration::from_secs(2), async {
        tokio::join!(waiting, stop)
    })
    .await?;
    assert_eq!(end?["event"], "close");
    assert_eq!(closed?["closed"], true);
    let retry = socket("phone", json!({"op":"open","path":"/socket"}));
    assert_eq!(phone.work_on("laptop", retry).await?["event"], "close");
    timeout(Duration::from_secs(2), server).await??;
    phone.shutdown().await;
    laptop.shutdown().await;
    Ok(())
}

fn terminal(command: Value) -> WorkOp {
    serde_json::from_value(json!({"op":"terminal","command":command})).unwrap()
}

#[tokio::test]
async fn terminal_lifecycle_replay_and_control() -> Result<()> {
    use tokio::sync::mpsc::Receiver;
    use wisp_net::PtyFrame;
    async fn read(rx: &mut Receiver<PtyFrame>, marker: &str) -> Result<String> {
        timeout(Duration::from_secs(6), async move {
            let mut text = String::new();
            while let Some(frame) = rx.recv().await {
                if let PtyFrame::Output { data } = frame {
                    text.push_str(&String::from_utf8_lossy(&data));
                    if text.contains(marker) {
                        return Ok(text);
                    }
                }
            }
            anyhow::bail!("missing output {marker:?}, saw {text:?}")
        })
        .await?
    }
    let dir = Fixture(std::env::temp_dir().join(format!("wisp-pty-{}", ulid::Ulid::new())));
    let host = dir.start("host").await?;
    let observer = dir.start("viewer").await?;
    observer
        .join_pairing_ticket(&host.create_pairing_ticket(PeerRole::Viewer, 300).await?.0)
        .await?;
    let session = host
        .spawn_session(
            Some("Terminal test".into()),
            None,
            "mock".into(),
            WorkspaceSpec {
                path: dir.0.display().to_string(),
                repo_url: None,
            },
            None,
            SessionPolicy::default(),
        )
        .await?;
    let sid = &session.session_id;
    let open = || terminal(json!({"action":"open","session_id":sid}));
    assert!(observer.work_on("host", open()).await.is_err());
    let first = host.work_on("local", open()).await?;
    assert_eq!(host.work_on("local", open()).await?["id"], first["id"]);
    assert_eq!(
        observer.work_on("host", WorkOp::Overview).await?["terminals"],
        json!([])
    );
    let create = || terminal(json!({"action":"open","session_id":sid,"request_id":"another"}));
    let second = host.work_on("local", create()).await?;
    assert_ne!(second["id"], first["id"]);
    assert_eq!(host.work_on("local", create()).await?["id"], second["id"]);
    let attach = |take| {
        host.attach_session_pty(
            sid,
            Some(first["id"].as_str().unwrap().into()),
            80,
            24,
            take,
        )
    };
    let (tx, mut rx) = attach(false).await?;
    assert!(matches!(
        rx.recv().await,
        Some(PtyFrame::Control { writable: true })
    ));
    let input = |s: &str| PtyFrame::Input {
        data: format!("{s}\r").into_bytes(),
    };
    tx.send(input(
        "export WISP_SENTINEL=31415; echo marker-$WISP_SENTINEL",
    ))
    .await?;
    read(&mut rx, "marker-31415").await?;
    drop(tx);
    drop(rx);
    let (tx, mut rx) = attach(true).await?;
    let replay = read(&mut rx, "marker-31415").await?;
    assert_eq!(replay.matches("marker-31415").count(), 1);
    let (readonly, mut viewer) = attach(false).await?;
    assert!(matches!(
        viewer.recv().await,
        Some(PtyFrame::Control { writable: false })
    ));
    readonly.send(input("export WISP_SENTINEL=wrong")).await?;
    tokio::time::sleep(Duration::from_millis(50)).await;
    tx.send(input("echo returned-$WISP_SENTINEL")).await?;
    read(&mut rx, "returned-31415").await?;
    let (new, mut new_rx) = attach(true).await?;
    assert!(matches!(
        new_rx.recv().await,
        Some(PtyFrame::Control { writable: true })
    ));
    timeout(Duration::from_secs(3), async {
        loop {
            match rx.recv().await {
                Some(PtyFrame::Control { writable: false }) => break,
                Some(_) => {}
                None => panic!("lost first view"),
            }
        }
    })
    .await?;
    tx.send(input("exit 4")).await?;
    new.send(input("exit 7")).await?;
    timeout(Duration::from_secs(4), async {
        while let Some(frame) = new_rx.recv().await {
            if let PtyFrame::Exited { code } = frame {
                assert_eq!(code, 7);
                return;
            }
        }
        panic!("missing exit");
    })
    .await?;
    let (_in_tx, mut replay) = attach(false).await?;
    read(&mut replay, "returned-31415").await?;
    assert_eq!(
        host.work_on("local", open()).await?["id"],
        second["id"],
        "the workspace must resume a running shell created through Jump to"
    );
    assert_eq!(
        host.work_on("local", WorkOp::Overview).await?["terminals"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    // Stop targets the foreground process group too. A shell with a blocked
    // write and an uncooperative child must still terminate promptly.
    let (blocked, mut output) = host
        .attach_session_pty(
            sid,
            Some(second["id"].as_str().unwrap().into()),
            80,
            24,
            false,
        )
        .await?;
    blocked
        .send(input(
            "sh -c 'trap \"\" HUP; stty -echo; printf \"child-%s\\n\" ready; exec sleep 20'",
        ))
        .await?;
    read(&mut output, "child-ready").await?;
    tokio::time::sleep(Duration::from_millis(150)).await;
    blocked
        .send(PtyFrame::Input {
            data: vec![b'x'; 128 * 1024],
        })
        .await?;
    tokio::time::sleep(Duration::from_millis(100)).await;
    host.work_on(
        "local",
        terminal(json!({"action":"stop","session_id":sid,"terminal_id":second["id"]})),
    )
    .await?;
    timeout(Duration::from_secs(4), async {
        loop {
            let snapshot = host.work_on("local", WorkOp::Overview).await.unwrap();
            let second = snapshot["terminals"]
                .as_array()
                .unwrap()
                .iter()
                .find(|t| t["id"] == second["id"])
                .unwrap();
            if second["exit_code"].is_number() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    })
    .await?;
    host.archive_session(sid, true)?;
    assert!(attach(true).await.is_err());
    assert!(host.work_on("local", open()).await.is_err());
    assert!(
        host.work_on("local", WorkOp::Overview).await?["terminals"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    observer.shutdown().await;
    host.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn lead_command_terminal_is_scoped_and_survives_without_a_view() -> Result<()> {
    use wisp_net::PtyFrame;
    let dir = Fixture(std::env::temp_dir().join(format!("wisp-lead-pty-{}", ulid::Ulid::new())));
    let host = dir.start("mac").await?;
    let session = host
        .spawn_session(
            None,
            None,
            "mock".into(),
            WorkspaceSpec {
                path: dir.0.display().to_string(),
                repo_url: None,
            },
            None,
            SessionPolicy::default(),
        )
        .await?;
    let sid = &session.session_id;
    let token = host.issue_mcp_token(sid).await;
    let tool = |args| host.execute_mcp_tool(sid, &token, "wisp_terminal", args);
    let start = json!({"action":"start","name":"Dev server","argv":["/bin/sh","-c","echo server_ready; exec sleep 60"]});
    assert!(tool(start.clone()).await.is_err());
    host.work_on(
        "local",
        WorkOp::SetLead {
            session_id: Some(sid.clone()),
        },
    )
    .await?;
    assert!(tool(start.clone()).await.is_err());
    let mut access = host.access(&host.node_id)?;
    access.commands = true;
    host.save_access(&host.node_id, access).await?;
    let created = tool(start.clone()).await?;
    assert_eq!(tool(start).await?["id"], created["id"]);
    assert!(
        tool(json!({"action":"start","name":"Dev server","argv":["false"]}))
            .await
            .is_err()
    );
    let id = created["id"].as_str().unwrap();
    let read = || tool(json!({"action":"read","terminal_id":id}));
    timeout(Duration::from_secs(4), async {
        while !read().await.unwrap()["output"]
            .as_str()
            .unwrap()
            .contains("server_ready")
        {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await?;
    let user = host
        .work_on("local", terminal(json!({"action":"open","session_id":sid})))
        .await?;
    assert!(
        tool(json!({"action":"read","terminal_id":user["id"]}))
            .await
            .is_err()
    );
    assert!(
        tool(json!({"action":"stop","terminal_id":user["id"]}))
            .await
            .is_err()
    );
    assert_eq!(
        tool(json!({"action":"list"})).await?["terminals"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let (watch, mut out) = host
        .attach_session_pty(sid, Some(id.into()), 80, 24, false)
        .await?;
    assert!(matches!(
        out.recv().await,
        Some(PtyFrame::Control { writable: false })
    ));
    drop(watch);
    let (_write, mut out) = host
        .attach_session_pty(sid, Some(id.into()), 80, 24, true)
        .await?;
    assert!(matches!(
        out.recv().await,
        Some(PtyFrame::Control { writable: true })
    ));
    assert!(read().await.is_err());
    assert!(
        tool(json!({"action":"stop","terminal_id":id}))
            .await
            .is_err()
    );
    host.work_on(
        "local",
        terminal(json!({"action":"stop","terminal_id":id,"session_id":sid})),
    )
    .await?;
    timeout(Duration::from_secs(4), async {
        while let Some(frame) = out.recv().await {
            if matches!(frame, PtyFrame::Exited { .. }) {
                return;
            }
        }
        panic!("did not exit after stop");
    })
    .await?;
    host.shutdown().await;
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn delegated_app_and_logs_keep_the_worker_identity() -> Result<()> {
    let dir = Fixture(std::env::temp_dir().join(format!("app-handoff-{}", ulid::Ulid::new())));
    let lead_host = dir.start("laptop").await?;
    let worker_host = dir.start("cluster").await?;
    worker_host
        .join_pairing_ticket(
            &lead_host
                .create_pairing_ticket(PeerRole::Server, 300)
                .await?
                .0,
        )
        .await?;
    let lead = lead_host
        .spawn_session(
            None,
            None,
            "mock".into(),
            WorkspaceSpec {
                path: dir.0.display().to_string(),
                repo_url: None,
            },
            None,
            SessionPolicy::default(),
        )
        .await?;
    let sid = &lead.session_id;
    lead_host
        .work_on(
            "local",
            WorkOp::SetLead {
                session_id: Some(sid.clone()),
            },
        )
        .await?;
    let token = lead_host.issue_mcp_token(sid).await;
    let child = lead_host
        .execute_mcp_tool(
            sid,
            &token,
            "wisp_spawn",
            json!({"node":"cluster","driver":"mock","workspace":dir.0,"title":"Check checkout"}),
        )
        .await?;
    let worker = child["session_id"].as_str().unwrap();
    let terminal = |args| lead_host.execute_mcp_tool(sid, &token, "wisp_terminal", args);
    let portal = |args| lead_host.execute_mcp_tool(sid, &token, "wisp_portal", args);
    let mut grants = worker_host.access(&lead_host.node_id)?;
    grants.commands = true;
    worker_host
        .save_access(&lead_host.node_id, grants.clone())
        .await?;
    let cmd = terminal(
        json!({"action":"start","session_id":worker,"name":"Checkout",
        "argv":["/bin/sh","-c","echo checkout; exec sleep 60"]}),
    )
    .await?;
    let web = TcpListener::bind("127.0.0.1:0").await?;
    let port = web.local_addr()?.port();
    let app_task = tokio::spawn(async move {
        axum::serve(
            web,
            Router::new().route("/", get(|| async { "Worker checkout" })),
        )
        .await
        .unwrap()
    });
    let request = json!({"action":"open","session_id":worker,"name":"Checkout","app_port":port,"terminal_id":cmd["id"]});
    assert!(
        portal(
            json!({"action":"open","name":"Wrong host","app_port":port,"terminal_id":cmd["id"]})
        )
        .await
        .is_err()
    );
    assert!(
        portal(json!({"action":"sources","session_id":worker}))
            .await
            .is_err()
    );
    assert!(portal(json!({"action":"open","session_id":worker,"name":"Wrong logs","app_port":port,"terminal_id":"foreign"})).await.is_err());
    assert!(
        portal(json!({"action":"list","session_id":"unrelated"}))
            .await
            .is_err()
    );
    assert_eq!(
        worker_host
            .work_on("local", op(json!({"action":"list"})))
            .await?["portals"],
        json!([])
    );
    let result = portal(request.clone()).await?;
    let id = &result["id"];
    assert_eq!(result["session_id"], worker);
    assert_eq!(result["presented_by"], *sid);
    assert_eq!(result["terminal_id"], cmd["id"]);
    assert_eq!(
        result["pair_link"],
        format!("{}/logs", result["link"].as_str().unwrap())
    );
    assert_eq!(portal(request).await?["id"], *id);
    assert_eq!(
        portal(json!({"action":"list"})).await?["portals"],
        json!([])
    );
    let remote = portal(json!({"action":"list","session_id":worker})).await?;
    assert_eq!(remote["node_id"], worker_host.node_id);
    assert_eq!(remote["portals"][0]["id"], *id);
    assert!(remote["portals"][0].get("views").is_none());
    let reload = json!({"action":"reload","session_id":worker,"portal_id":id});
    assert!(portal(reload.clone()).await?["version"].as_u64().unwrap() > 1);
    let worker_token = worker_host.issue_mcp_token(worker).await;
    assert!(
        worker_host
            .execute_mcp_tool(worker, &worker_token, "wisp_portal", reload.clone())
            .await
            .is_err()
    );
    let send = |to: &str, p| {
        worker_host.execute_mcp_tool(
            worker,
            &worker_token,
            "wisp_send",
            json!({"target_session":to,"message":"Checkout is ready.","app_port":p}),
        )
    };
    assert!(send(worker, port).await.is_err());
    assert!(send(sid, 0).await.is_err());
    send(sid, port).await?;
    let link = format!("wisp://session/{worker}/app/{port}");
    assert!(lead_host.list_events_after(sid,0)?.iter().any(|e|
        matches!(&e.kind,wisp_proto::EventKind::EnvelopeReceived{envelope} if envelope.body.contains(&link))));
    grants.manage = false;
    worker_host.save_access(&lead_host.node_id, grants).await?;
    assert!(portal(reload).await.is_err());
    app_task.abort();
    worker_host.shutdown().await;
    lead_host.shutdown().await;
    Ok(())
}
