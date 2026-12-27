//! Short-lived model discovery sessions. No prompt, thread creation, tools,
//! workspace files, or provider credentials are copied into the web client.
use serde_json::{Value, json};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;

pub(crate) enum Request {
    Codex,
    Claude,
    Pi,
}

pub(crate) async fn query(mut command: Command, request: Request) -> Option<Value> {
    let mut child = command
        .current_dir(crate::teleport::home_dir())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .ok()?;
    let mut stdin = child.stdin.take()?;
    // Bound both the lifetime and memory of a probe, including older tools
    // which do not implement this handshake.
    let mut lines = BufReader::new(child.stdout.take()?.take(8 * 1024 * 1024)).lines();
    let result = tokio::time::timeout(Duration::from_secs(6), async {
        let first = match request {
            Request::Claude => json!({
                "type":"control_request", "request_id":"models",
                "request":{"subtype":"initialize"}
            }),
            Request::Codex => json!({
                "id":1, "method":"initialize",
                "params":{"clientInfo":{"name":"wisp","version":env!("CARGO_PKG_VERSION")},
                          "capabilities":{"experimentalApi":true}}
            }),
            Request::Pi => json!({"type":"get_available_models","id":"models"}),
        };
        stdin
            .write_all(format!("{first}\n").as_bytes())
            .await
            .ok()?;
        let mut id = 1;
        let mut all = Vec::new();
        while let Ok(Some(line)) = lines.next_line().await {
            let Ok(msg) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            match request {
                Request::Claude
                    if msg["type"] == "control_response"
                        && msg["response"]["request_id"] == "models" =>
                {
                    return msg.pointer("/response/response/models").cloned();
                }
                Request::Pi
                    if msg["type"] == "response" && msg["command"] == "get_available_models" =>
                {
                    return msg.pointer("/data/models").cloned();
                }
                Request::Codex if msg["id"] == id => {
                    let result = msg.get("result")?;
                    if id == 1 {
                        stdin
                            .write_all(b"{\"method\":\"initialized\"}\n")
                            .await
                            .ok()?;
                    } else {
                        all.extend(result.get("data")?.as_array()?.iter().cloned());
                        if !result["nextCursor"].as_str().is_some_and(|s| !s.is_empty()) {
                            return Some(json!({"data": all}));
                        }
                    }
                    if id >= 21 {
                        return None;
                    }
                    id += 1;
                    let page = json!({"id":id,"method":"model/list","params":{
                        "includeHidden":false, "limit":100, "cursor":result["nextCursor"]
                    }});
                    stdin.write_all(format!("{page}\n").as_bytes()).await.ok()?;
                }
                _ => {}
            }
        }
        None
    })
    .await
    .ok()
    .flatten();
    drop(stdin);
    if tokio::time::timeout(Duration::from_millis(350), child.wait())
        .await
        .is_err()
    {
        let _ = child.kill().await;
    }
    result
}
