use crate::Supervisor;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, Query, State};
use axum::response::IntoResponse;
use futures_util::stream::{SplitSink, SplitStream};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use std::collections::HashSet;
use std::sync::Arc;
use tokio::sync::broadcast::error::RecvError;
use tokio::sync::mpsc;
use wisp_net::PtyFrame;
use wisp_proto::{SessionId, WsClientMessage, WsServerMessage};

pub(super) async fn ws_handler(
    ws: WebSocketUpgrade,
    State(sup): State<Arc<Supervisor>>,
) -> impl IntoResponse {
    ws.on_upgrade(move |socket| handle_ws(socket, sup))
}

async fn handle_ws(socket: WebSocket, sup: Arc<Supervisor>) {
    let (mut sender, mut receiver) = socket.split();
    let mut rx = sup.subscribe_bus();

    let mut subscribe_all = false;
    let mut subscribed_sessions: HashSet<SessionId> = HashSet::new();

    loop {
        tokio::select! {
            incoming = receiver.next() => {
                let Some(Ok(msg)) = incoming else { break; };
                if let Message::Text(text) = msg {
                    let Ok(cmd) = serde_json::from_str::<WsClientMessage>(&text) else {
                        continue;
                    };
                    match cmd {
                        WsClientMessage::Ping => {
                            let _ = send_ws(&mut sender, &WsServerMessage::Pong).await;
                        }
                        WsClientMessage::SubscribeAll => {
                            subscribe_all = true;
                        }
                        WsClientMessage::SubscribeSession { session_id, after_seq } => {
                            subscribed_sessions.insert(session_id.clone());
                            if let Ok(events) = sup.list_events_routed(&session_id, after_seq).await {
                                let mut last_seq = after_seq;
                                for ev in events {
                                    last_seq = ev.seq;
                                    if send_ws(&mut sender, &WsServerMessage::Event { event: ev }).await.is_err() {
                                        return;
                                    }
                                }
                                let _ = send_ws(
                                    &mut sender,
                                    &WsServerMessage::ReplayComplete { session_id, last_seq }
                                ).await;
                            }
                        }
                    }
                } else if matches!(msg, Message::Close(_)) {
                    break;
                }
            }
            bus_msg = rx.recv() => {
                match bus_msg {
                    Ok(frame) => {
                        let should_send = match &frame {
                            WsServerMessage::SessionUpdated { .. }
                            | WsServerMessage::SessionDeleted { .. }
                            | WsServerMessage::PeerUpdated { .. } => true,
                            WsServerMessage::Event { event } => {
                                subscribe_all || subscribed_sessions.contains(&event.session_id)
                            }
                            _ => true,
                        };
                        if should_send && send_ws(&mut sender, &frame).await.is_err() {
                            break;
                        }
                    }
                    // A subscriber that fell behind must replay from its last
                    // contiguous sequence. Reconnect instead of leaving a gap.
                    Err(RecvError::Lagged(_)) => break,
                    Err(RecvError::Closed) => break,
                }
            }
        }
    }
}

async fn send_ws(
    sender: &mut SplitSink<WebSocket, Message>,
    msg: &WsServerMessage,
) -> Result<(), axum::Error> {
    let payload = serde_json::to_string(msg).unwrap_or_default();
    sender.send(Message::Text(payload.into())).await
}

#[derive(Deserialize)]
pub(super) struct TerminalQuery {
    terminal_id: Option<String>,
    node_id: Option<String>,
    view_id: Option<String>,
    #[serde(default)]
    take_control: bool,
    #[serde(default = "default_term_cols")]
    cols: u16,
    #[serde(default = "default_term_rows")]
    rows: u16,
}

fn default_term_cols() -> u16 {
    100
}
fn default_term_rows() -> u16 {
    28
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum WsTermClientMsg {
    Input { data: String },
    Resize { cols: u16, rows: u16 },
}

async fn bridge_ws_pty(
    mut ws_tx: SplitSink<WebSocket, Message>,
    mut ws_rx: SplitStream<WebSocket>,
    pty_tx: mpsc::Sender<PtyFrame>,
    mut pty_rx: mpsc::Receiver<PtyFrame>,
    refresh_on_exit: Option<(Arc<Supervisor>, Option<String>)>,
) {
    let ws_to_pty = async {
        while let Some(Ok(msg)) = ws_rx.next().await {
            match msg {
                Message::Text(txt) => {
                    if let Ok(parsed) = serde_json::from_str::<WsTermClientMsg>(&txt) {
                        let frame = match parsed {
                            WsTermClientMsg::Input { data } => PtyFrame::Input {
                                data: data.into_bytes(),
                            },
                            WsTermClientMsg::Resize { cols, rows } => {
                                PtyFrame::Resize { cols, rows }
                            }
                        };
                        if pty_tx.send(frame).await.is_err() {
                            break;
                        }
                    }
                }
                Message::Binary(bin) => {
                    if pty_tx
                        .send(PtyFrame::Input { data: bin.to_vec() })
                        .await
                        .is_err()
                    {
                        break;
                    }
                }
                Message::Close(_) => break,
                _ => {}
            }
        }
    };

    let pty_to_ws = async {
        let mut output = wisp_proto::wire::PtyText::default();
        while let Some(frame) = pty_rx.recv().await {
            let (payload, done) = match frame {
                PtyFrame::Control { writable } => (
                    serde_json::json!({ "type": "control", "writable": writable }),
                    false,
                ),
                PtyFrame::Output { data } => (
                    serde_json::json!({
                        "type": "output",
                        "data": output.decode(&data),
                    }),
                    false,
                ),
                PtyFrame::Exited { code } => (
                    serde_json::json!({
                        "type": "exited",
                        "code": code,
                    }),
                    true,
                ),
                _ => continue,
            };
            if ws_tx
                .send(Message::Text(payload.to_string().into()))
                .await
                .is_err()
            {
                break;
            }
            if done {
                if let Some((ref sup, ref node)) = refresh_on_exit {
                    let _ = sup.refresh_drivers_on(node.as_deref()).await;
                }
                break;
            }
        }
    };

    tokio::select! {
        _ = ws_to_pty => {}
        _ = pty_to_ws => {}
    }
    // Flush the WebSocket close handshake on both detach and exit. Dropping
    // the socket here used to surface a connection failure on WebKit.
    let _ = ws_tx.close().await;
}

pub(super) async fn ws_terminal_handler(
    ws: WebSocketUpgrade,
    State(sup): State<Arc<Supervisor>>,
    Path(id): Path<SessionId>,
    Query(q): Query<TerminalQuery>,
) -> impl IntoResponse {
    ws.on_upgrade(move |socket| handle_ws_terminal(socket, sup, id, q))
}

async fn handle_ws_terminal(
    socket: WebSocket,
    sup: Arc<Supervisor>,
    session_id: SessionId,
    q: TerminalQuery,
) {
    let (mut ws_tx, ws_rx) = socket.split();
    let (pty_tx, pty_rx) = match sup
        .attach_session_pty(
            wisp_proto::wire::PtyOpenRequest {
                session_id,
                terminal_id: q.terminal_id,
                view_id: q.view_id,
                cols: q.cols,
                rows: q.rows,
                take_control: q.take_control,
                ..Default::default()
            },
            q.node_id,
        )
        .await
    {
        Ok(pair) => pair,
        Err(err) => {
            let msg = serde_json::json!({
                "type": "error",
                "message": err.to_string(),
            })
            .to_string();
            let _ = ws_tx.send(Message::Text(msg.into())).await;
            return;
        }
    };
    bridge_ws_pty(ws_tx, ws_rx, pty_tx, pty_rx, None).await;
}

#[derive(Deserialize)]
pub(super) struct SetupShellQuery {
    driver: String,
    action: String,
    #[serde(default)]
    node: Option<String>,
    #[serde(default = "default_term_cols")]
    cols: u16,
    #[serde(default = "default_term_rows")]
    rows: u16,
}

pub(super) async fn ws_setup_shell_handler(
    ws: WebSocketUpgrade,
    State(sup): State<Arc<Supervisor>>,
    Query(q): Query<SetupShellQuery>,
) -> impl IntoResponse {
    ws.on_upgrade(move |socket| handle_ws_setup_shell(socket, sup, q))
}

async fn handle_ws_setup_shell(socket: WebSocket, sup: Arc<Supervisor>, q: SetupShellQuery) {
    let (mut ws_tx, ws_rx) = socket.split();
    let (target_node_name, label, shell_cmd, pty_tx, pty_rx) = match sup
        .open_setup_pty(q.node.as_deref(), &q.driver, &q.action, q.cols, q.rows)
        .await
    {
        Ok(tuple) => tuple,
        Err(err) => {
            let msg = serde_json::json!({
                "type": "error",
                "message": err.to_string(),
            })
            .to_string();
            let _ = ws_tx.send(Message::Text(msg.into())).await;
            return;
        }
    };

    let banner_text = if shell_cmd.len() > 72 || shell_cmd.contains(';') {
        format!("\x1b[90m# [@{target_node_name}] {label}\x1b[0m\r\n")
    } else {
        format!("\x1b[90m# [@{target_node_name}] {label}: {shell_cmd}\x1b[0m\r\n")
    };
    let banner = serde_json::json!({
        "type": "output",
        "data": banner_text,
    })
    .to_string();
    let _ = ws_tx.send(Message::Text(banner.into())).await;

    bridge_ws_pty(ws_tx, ws_rx, pty_tx, pty_rx, Some((sup, q.node))).await;
}
