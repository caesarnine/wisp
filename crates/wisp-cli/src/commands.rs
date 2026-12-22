use crate::client::DaemonClient;
use anyhow::{Result, anyhow};
use futures_util::{SinkExt, StreamExt};
use std::io::{IsTerminal, Write};
use std::path::PathBuf;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use wisp_proto::{
    ApprovalDecision, DrainReport, DriverDescriptor, DriverHealth, EventKind, EventRecord,
    MigrationAck, NodeInfo, PeerInfo, PendingLanPairRequest, PortTunnelInfo, PromptMode,
    SessionSummary, WorkspaceCommitResult, WorkspaceDiffStatus, WorkspacePullResult,
    WsClientMessage, WsServerMessage,
};

fn resolve_cli_local_path(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "." {
        return std::env::current_dir()
            .map(|p| p.display().to_string())
            .unwrap_or_else(|_| ".".to_string());
    }
    let path = if trimmed == "~" {
        std::env::var("HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|_| PathBuf::from(trimmed))
    } else if let Some(rest) = trimmed.strip_prefix("~/") {
        std::env::var("HOME")
            .map(|h| PathBuf::from(h).join(rest))
            .unwrap_or_else(|_| PathBuf::from(trimmed))
    } else {
        PathBuf::from(trimmed)
    };
    let abs = if path.is_absolute() {
        path
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(path)
    };
    std::fs::canonicalize(&abs)
        .unwrap_or(abs)
        .display()
        .to_string()
}

pub fn pick_best_driver(drivers: &[DriverDescriptor]) -> String {
    const PREFERENCE: &[&str] = &["claude", "codex", "antigravity", "pi", "acp"];
    for name in PREFERENCE {
        if drivers
            .iter()
            .any(|d| d.name == *name && d.health == DriverHealth::Ready)
        {
            return (*name).to_string();
        }
    }
    if let Some(d) = drivers
        .iter()
        .find(|d| d.name != "mock" && d.health == DriverHealth::Ready)
    {
        return d.name.clone();
    }
    "mock".to_string()
}

pub async fn cmd_peers(client: &DaemonClient, revoke: Option<String>) -> Result<()> {
    if let Some(peer_id) = revoke {
        client.delete(&format!("/api/peers/{peer_id}")).await?;
        println!("Revoked peer {peer_id}");
        return Ok(());
    }
    let peers: Vec<PeerInfo> = client.get_json("/api/peers").await?;
    println!(
        "{:<18} {:<8} {:<8} {:<16} {}",
        "MACHINE / CLIENT", "STATUS", "ROLE", "ID", "AGENTS"
    );
    for p in peers {
        let status = if p.is_local {
            "local"
        } else if p.online {
            "online"
        } else {
            "offline"
        };
        let short_id = &p.endpoint_id[..p.endpoint_id.len().min(14)];
        let drv: Vec<&str> = p
            .drivers
            .iter()
            .filter(|d| d.available && d.name != "mock")
            .map(|d| d.name.as_str())
            .collect();
        let agents_str = if !p.role.hosts_sessions() {
            "remote client".to_string()
        } else if drv.is_empty() {
            "demo".to_string()
        } else {
            drv.join(", ")
        };
        println!(
            "{:<18} {:<8} {:<8} {:<16} {}",
            p.label,
            status,
            p.role.as_str(),
            short_id,
            agents_str
        );
    }
    Ok(())
}

// A cell is approximately twice as high as it is wide. Render two
// modules per row, with enough room for the full code and the prompt.
fn terminal_code(link: &str, columns: u16, rows: u16) -> Option<String> {
    let modules = wisp_daemon::auth::pairing_modules(link)?;
    if modules.len() >= usize::from(columns) || modules.len().div_ceil(2) + 3 > usize::from(rows) {
        return None;
    }
    let mut code = String::new();
    for pair in modules.chunks(2) {
        code.push_str("\x1b[0;30;107m");
        for (i, &upper) in pair[0].iter().enumerate() {
            let lower = pair.get(1).is_some_and(|row| row[i]);
            code.push(match (upper, lower) {
                (true, true) => '█',
                (true, false) => '▀',
                (false, true) => '▄',
                (false, false) => ' ',
            });
        }
        code.push_str("\x1b[0m\n");
    }
    Some(code)
}

pub async fn cmd_pair(
    client: &DaemonClient,
    ttl: u64,
    approve: Option<String>,
    web: bool,
    role: Option<String>,
    web_app_url: Option<String>,
) -> Result<()> {
    if let Some(code_or_id) = approve {
        let lan: serde_json::Value = client.get_json("/api/lan/peers").await?;
        let pending: Vec<PendingLanPairRequest> = serde_json::from_value(
            lan.get("pending_requests")
                .cloned()
                .unwrap_or_else(|| serde_json::json!([])),
        )
        .unwrap_or_default();
        let needle = code_or_id.replace([' ', '-'], "");
        let hit = pending
            .iter()
            .find(|r| {
                r.direction == "incoming"
                    && (r.request_id == code_or_id
                        || r.sas_code.replace([' ', '-'], "") == needle)
            })
            .ok_or_else(|| {
                anyhow!("no pending incoming LAN pairing request matching '{code_or_id}'")
            })?;
        let peer: PeerInfo = client
            .post_empty_json(&format!("/api/lan/pair/{}/approve", hit.request_id))
            .await?;
        println!("Paired with @{}!", peer.label);
        return Ok(());
    }

    if web {
        let chosen_role = role.unwrap_or_else(|| "client".to_string());
        let resp: serde_json::Value = client
            .post_json(
                "/api/pair/web",
                &serde_json::json!({
                    "ttl_secs": ttl,
                    "role": chosen_role,
                    "web_app_url": web_app_url,
                }),
            )
            .await?;
        let pair_url = resp["pair_url"].as_str().unwrap_or("");
        let ticket = resp["ticket"].as_str().unwrap_or("");
        let access = match resp["role"].as_str().unwrap_or(&chosen_role) {
            "viewer" => "View only",
            "client" => "Control",
            role => role,
        };
        println!("Pair a browser · {access} · valid for {ttl}s");
        println!("Keep this single-use link private. Open it on your phone.\n");
        println!("  {pair_url}\n");
        println!("Or paste this ticket into Wisp.\n\n  {ticket}\n");
        if std::io::stdout().is_terminal() {
            let qr = crossterm::terminal::size().ok().and_then(|(width, height)| {
                terminal_code(pair_url, width, height)
            });
            if let Some(code) = qr
                && std::env::var_os("NO_COLOR").is_none()
                && std::env::var("TERM").as_deref() != Ok("dumb")
            {
                println!("Scan to pair · {access}");
                print!("{code}");
            } else {
                println!("You can also choose Pair phone in the Wisp sidebar.");
            }
        }
        return Ok(());
    }

    let chosen_role = role.unwrap_or_else(|| "owner".to_string());
    let resp: serde_json::Value = client
        .post_json(
            "/api/pair",
            &serde_json::json!({ "ttl_secs": ttl, "role": chosen_role }),
        )
        .await?;
    let join_cmd = resp["join_command"]
        .as_str()
        .map(String::from)
        .unwrap_or_else(|| format!("wisp join {}", resp["ticket"].as_str().unwrap_or("")));
    let boot_cmd = resp["bootstrap_command"].as_str().unwrap_or("");
    println!("On a machine that already has wisp (valid {ttl}s):\n");
    println!("  {join_cmd}\n");
    if !boot_cmd.is_empty() {
        println!("On a fresh Linux/macOS server (installs + starts + joins in one shot):\n");
        println!("  {boot_cmd}\n");
    }
    println!("Tip: Use `wisp pair --web` for a browser Iroh link, or `wisp add-node user@server` over SSH.");
    Ok(())
}

pub async fn cmd_join(client: &DaemonClient, ticket: String) -> Result<()> {
    let peer: PeerInfo = client
        .post_json("/api/join", &serde_json::json!({ "ticket": ticket }))
        .await?;
    println!("Paired with @{}!", peer.label);
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub async fn cmd_spawn(
    client: &DaemonClient,
    node: Option<String>,
    driver: Option<String>,
    model: Option<String>,
    effort: Option<String>,
    permission_mode: Option<String>,
    workspace: String,
    title: Option<String>,
    prompt: Option<String>,
    worktree: bool,
    branch: Option<String>,
) -> Result<()> {
    let is_local_target = match node.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        None => true,
        Some(q) if q.eq_ignore_ascii_case("local") => true,
        Some(q) => client
            .get_json::<NodeInfo>("/api/info")
            .await
            .map(|info| q.eq_ignore_ascii_case(&info.node_name) || q == info.node_id)
            .unwrap_or(false),
    };

    let chosen_driver = match driver {
        Some(d) => d,
        None => {
            let drivers = if is_local_target {
                client
                    .get_json::<NodeInfo>("/api/info")
                    .await
                    .map(|i| i.drivers)
                    .unwrap_or_default()
            } else if let Some(ref target) = node {
                let q = target.to_lowercase();
                client
                    .get_json::<Vec<PeerInfo>>("/api/peers")
                    .await
                    .ok()
                    .and_then(|peers| {
                        peers
                            .into_iter()
                            .find(|p| {
                                p.label.to_lowercase() == q
                                    || p.endpoint_id.to_lowercase().starts_with(&q)
                            })
                            .map(|p| p.drivers)
                    })
                    .unwrap_or_default()
            } else {
                Vec::new()
            };
            let picked = pick_best_driver(&drivers);
            if picked == "mock" {
                eprintln!(
                    "Note: no coding agent ready yet — starting demo agent. Run `wisp setup` to configure Claude, Codex, or Antigravity."
                );
            }
            picked
        }
    };

    // Resolve local relative paths against the CLI's current directory, not the daemon's cwd.
    let resolved_workspace = if is_local_target {
        resolve_cli_local_path(&workspace)
    } else {
        workspace
    };

    let body = serde_json::json!({
        "node_id": node,
        "title": title,
        "driver": chosen_driver,
        "model": model,
        "effort": effort,
        "permission_mode": permission_mode,
        "workspace": { "path": resolved_workspace },
        "initial_prompt": prompt,
        "isolate_worktree": worktree,
        "branch": branch,
    });
    let resp: SessionSummary = client.post_json("/api/sessions", &body).await?;
    let mut cfg_parts = Vec::new();
    if let Some(ref m) = resp.model {
        cfg_parts.push(m.as_str());
    }
    if let Some(ref e) = resp.effort {
        cfg_parts.push(e.as_str());
    }
    if let Some(ref p) = resp.permission_mode {
        cfg_parts.push(p.as_str());
    }
    let cfg_suffix = if cfg_parts.is_empty() {
        String::new()
    } else {
        format!(" [{}]", cfg_parts.join(" · "))
    };
    println!(
        "Started {} on @{} ({}{}) · {} · {}",
        resp.session_id,
        resp.owner_name,
        resp.driver,
        cfg_suffix,
        resp.state.as_str(),
        resp.workspace_path
    );
    Ok(())
}

pub async fn cmd_ls(client: &DaemonClient) -> Result<()> {
    let sessions: Vec<SessionSummary> = client.get_json("/api/sessions").await?;
    if sessions.is_empty() {
        println!(
            "No sessions yet. Run `wisp spawn` or open {}/",
            client.base
        );
    } else {
        println!(
            "{:<32} {:<14} {:<12} {:<16} {:<5} {}",
            "SESSION ID", "MACHINE", "AGENT", "STATE", "WAIT", "TITLE"
        );
        for s in sessions {
            let apr = if s.pending_approvals > 0 {
                format!("!{}", s.pending_approvals)
            } else {
                "-".to_string()
            };
            println!(
                "{:<32} {:<14} {:<12} {:<16} {:<5} {}",
                s.session_id,
                if s.owner_name.is_empty() {
                    "local"
                } else {
                    &s.owner_name
                },
                s.driver,
                s.state.as_str(),
                apr,
                s.title
            );
        }
    }
    Ok(())
}

pub async fn cmd_rename(client: &DaemonClient, session_id: String, title: String) -> Result<()> {
    let updated: SessionSummary = client
        .patch_json(
            &format!("/api/sessions/{session_id}"),
            &serde_json::json!({ "title": title }),
        )
        .await?;
    println!("Renamed {} -> \"{}\"", updated.session_id, updated.title);
    Ok(())
}

pub async fn cmd_config(
    client: &DaemonClient,
    session_id: String,
    model: Option<String>,
    effort: Option<String>,
    permission_mode: Option<String>,
) -> Result<()> {
    if model.is_none() && effort.is_none() && permission_mode.is_none() {
        anyhow::bail!(
            "specify --model <MODEL>, --effort <EFFORT>, and/or --mode <MODE> (use `default` to reset)"
        );
    }
    let mut body = serde_json::Map::new();
    if let Some(m) = model {
        let trimmed = m.trim();
        if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("default") {
            body.insert("model".into(), serde_json::Value::Null);
        } else {
            body.insert("model".into(), serde_json::Value::String(trimmed.to_string()));
        }
    }
    if let Some(e) = effort {
        let trimmed = e.trim();
        if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("default") {
            body.insert("effort".into(), serde_json::Value::Null);
        } else {
            body.insert("effort".into(), serde_json::Value::String(trimmed.to_string()));
        }
    }
    if let Some(p) = permission_mode {
        let trimmed = p.trim();
        if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("default") {
            body.insert("permission_mode".into(), serde_json::Value::Null);
        } else {
            body.insert(
                "permission_mode".into(),
                serde_json::Value::String(trimmed.to_string()),
            );
        }
    }
    let updated: SessionSummary = client
        .patch_json(
            &format!("/api/sessions/{session_id}/config"),
            &serde_json::Value::Object(body),
        )
        .await?;
    println!(
        "Updated {} ({}) -> model: {}, effort: {}, mode: {}",
        updated.session_id,
        updated.driver,
        updated.model.as_deref().unwrap_or("default"),
        updated.effort.as_deref().unwrap_or("default"),
        updated.permission_mode.as_deref().unwrap_or("default"),
    );
    Ok(())
}

pub async fn cmd_rm(client: &DaemonClient, session_id: String) -> Result<()> {
    client
        .delete(&format!("/api/sessions/{session_id}"))
        .await?;
    println!("Deleted session {session_id}");
    Ok(())
}

pub async fn cmd_diff(client: &DaemonClient, session_id: String) -> Result<()> {
    let status: WorkspaceDiffStatus = client
        .get_json(&format!("/api/sessions/{session_id}/diff"))
        .await?;
    if !status.is_git {
        println!("Folder {} is not a git repository.", status.workspace_path);
    } else {
        println!(
            "Folder: {} (branch: {}, HEAD: {})",
            status.workspace_path,
            status.branch.as_deref().unwrap_or("detached"),
            status.head_commit.as_deref().unwrap_or("?")
        );
        if status.files.is_empty() {
            println!("Clean working tree.");
        } else {
            for f in &status.files {
                println!(
                    "  {:>9}  +{} -{}  {}",
                    f.status, f.insertions, f.deletions, f.path
                );
            }
            if !status.diff.is_empty() {
                println!("\n{}", status.diff);
            }
        }
    }
    Ok(())
}

pub async fn cmd_commit(
    client: &DaemonClient,
    session_id: String,
    message: String,
) -> Result<()> {
    let res: WorkspaceCommitResult = client
        .post_json(
            &format!("/api/sessions/{session_id}/commit"),
            &serde_json::json!({ "message": message }),
        )
        .await?;
    println!(
        "Committed {} on {} — {}",
        res.commit_hash,
        res.branch.as_deref().unwrap_or("HEAD"),
        res.summary
    );
    Ok(())
}

pub async fn cmd_pull(
    client: &DaemonClient,
    session_id: String,
    to: Option<String>,
) -> Result<()> {
    // Always resolve target directory against the CLI's cwd rather than the daemon's cwd.
    let resolved_target = resolve_cli_local_path(to.as_deref().unwrap_or("."));
    let res: WorkspacePullResult = client
        .post_json(
            &format!("/api/sessions/{session_id}/pull-back"),
            &serde_json::json!({ "target_path": resolved_target }),
        )
        .await?;
    println!(
        "Pulled {} file change(s) ({} B patch) into {} ({})",
        res.files_changed,
        res.patch_bytes,
        res.applied_to,
        res.branch.as_deref().unwrap_or("HEAD")
    );
    Ok(())
}

pub async fn cmd_send(
    client: &DaemonClient,
    session_id: String,
    prompt: String,
    steer: bool,
) -> Result<()> {
    let mode = if steer {
        PromptMode::Steer
    } else {
        PromptMode::FollowUp
    };
    let ev: EventRecord = client
        .post_json(
            &format!("/api/sessions/{session_id}/prompt"),
            &serde_json::json!({
                "text": prompt,
                "mode": mode,
                "source": "cli",
            }),
        )
        .await?;
    println!("Sent prompt (event #{})", ev.seq);
    Ok(())
}

pub async fn cmd_compact(
    client: &DaemonClient,
    session_id: String,
    instructions: Option<String>,
) -> Result<()> {
    client
        .post_json_no_content(
            &format!("/api/sessions/{session_id}/compact"),
            &serde_json::json!({ "instructions": instructions }),
        )
        .await?;
    println!("Requested context compaction for {session_id}");
    Ok(())
}

pub async fn cmd_msg(
    client: &DaemonClient,
    from_session: String,
    to_session: String,
    body: String,
    attach_workspace: bool,
) -> Result<()> {
    let resp: serde_json::Value = client
        .post_json(
            "/api/envelopes",
            &serde_json::json!({
                "from_session_id": from_session,
                "to_session_id": to_session,
                "body": body,
                "attach_workspace": attach_workspace,
            }),
        )
        .await?;
    let msg_id = resp.get("msg_id").and_then(|v| v.as_str()).unwrap_or("?");
    if let Some(delta) = resp.get("workspace_ref").filter(|v| !v.is_null()) {
        let bytes = delta.get("bytes").and_then(|v| v.as_u64()).unwrap_or(0);
        println!("Sent message {msg_id} -> {to_session} (with {bytes} B workspace changes)");
    } else {
        println!("Sent message {msg_id} -> {to_session}");
    }
    Ok(())
}

pub async fn cmd_share(client: &DaemonClient, session_id: String, path: String) -> Result<()> {
    let att: serde_json::Value = client
        .post_json(
            &format!("/api/sessions/{session_id}/artifacts"),
            &serde_json::json!({ "path": path }),
        )
        .await?;
    println!(
        "Shared '{}' ({} bytes)",
        att.get("name").and_then(|v| v.as_str()).unwrap_or("?"),
        att.get("bytes").and_then(|v| v.as_u64()).unwrap_or(0),
    );
    Ok(())
}

pub async fn cmd_approve(
    client: &DaemonClient,
    session_id: String,
    approval_id: String,
    session: bool,
    deny: bool,
    reason: Option<String>,
) -> Result<()> {
    let decision = if deny {
        ApprovalDecision::Deny { reason }
    } else if session {
        ApprovalDecision::AllowSession
    } else {
        ApprovalDecision::AllowOnce
    };
    let ev: EventRecord = client
        .post_json(
            &format!("/api/sessions/{session_id}/approvals/{approval_id}"),
            &serde_json::json!({
                "decision": decision,
                "resolved_by": "cli",
            }),
        )
        .await?;
    println!("Resolved approval (event #{})", ev.seq);
    Ok(())
}

pub async fn cmd_fork(
    client: &DaemonClient,
    session_id: String,
    driver: Option<String>,
    model: Option<String>,
    effort: Option<String>,
    permission_mode: Option<String>,
    title: Option<String>,
) -> Result<()> {
    let forked: SessionSummary = client
        .post_json(
            &format!("/api/sessions/{session_id}/fork"),
            &serde_json::json!({
                "override_driver": driver,
                "model": model,
                "effort": effort,
                "permission_mode": permission_mode,
                "title": title,
            }),
        )
        .await?;
    println!(
        "Forked {} -> {} (@{}, {})",
        session_id, forked.session_id, forked.owner_name, forked.driver
    );
    Ok(())
}

pub async fn cmd_move(
    client: &DaemonClient,
    session_id: String,
    to: String,
    workspace: Option<String>,
) -> Result<()> {
    let ack: MigrationAck = client
        .post_json(
            &format!("/api/sessions/{session_id}/move"),
            &serde_json::json!({
                "target_node": to,
                "workspace_hint": workspace,
            }),
        )
        .await?;
    let mode = if ack.tier1_teleported {
        "native resume"
    } else {
        "transcript"
    };
    println!(
        "Moved {} -> @{} ({mode})",
        ack.session_id, ack.target_node_name
    );
    Ok(())
}

pub async fn cmd_drain(
    client: &DaemonClient,
    to: String,
    workspace: Option<String>,
) -> Result<()> {
    let report: DrainReport = client
        .post_json(
            "/api/drain",
            &serde_json::json!({
                "target_node": to,
                "workspace_hint": workspace,
            }),
        )
        .await?;
    if report.moved.is_empty() && report.failed.is_empty() {
        println!(
            "No local sessions on @{} to move.",
            report.from_node_name
        );
    } else {
        for ack in &report.moved {
            let mode = if ack.tier1_teleported {
                "native resume"
            } else {
                "transcript"
            };
            println!(
                "  ✓ {} -> @{} ({mode})",
                ack.session_id, ack.target_node_name
            );
        }
        for f in &report.failed {
            eprintln!("  ✗ {} ({}): {}", f.session_id, f.title, f.error);
        }
        if report.failed.is_empty() {
            println!(
                "Moved {} session(s) from @{} -> @{}.",
                report.moved.len(),
                report.from_node_name,
                report.target_node_name
            );
        } else {
            anyhow::bail!(
                "Moved {} session(s), {} failed.",
                report.moved.len(),
                report.failed.len()
            );
        }
    }
    Ok(())
}

pub async fn cmd_hibernate(client: &DaemonClient, session_id: String) -> Result<()> {
    let sum: SessionSummary = client
        .post_empty_json(&format!("/api/sessions/{session_id}/hibernate"))
        .await?;
    println!("Paused {} (state: {})", sum.session_id, sum.state.as_str());
    Ok(())
}

pub async fn cmd_forward(
    client: &DaemonClient,
    node: String,
    remote_port: u16,
    local_port: Option<u16>,
    label: Option<String>,
) -> Result<()> {
    let info: PortTunnelInfo = client
        .post_json(
            "/api/tunnels",
            &serde_json::json!({
                "node": node,
                "remote_port": remote_port,
                "local_port": local_port,
                "label": label,
            }),
        )
        .await?;
    println!(
        "Forwarding {} -> @{}:{}  (Preview: {}{})",
        info.local_url, info.node_name, info.remote_port, client.base, info.preview_path
    );
    Ok(())
}

pub async fn cmd_tunnels(client: &DaemonClient, close: Option<String>) -> Result<()> {
    if let Some(id) = close {
        client.delete(&format!("/api/tunnels/{id}")).await?;
        println!("Closed port forward {id}");
    } else {
        let list: Vec<PortTunnelInfo> = client.get_json("/api/tunnels").await?;
        if list.is_empty() {
            println!("No active port forwards. Run `wisp forward <machine> <port>`.");
        } else {
            println!(
                "{:<32} {:<14} {:<10} {:<26} {}",
                "ID", "MACHINE", "REMOTE", "LOCAL URL", "WEB PREVIEW"
            );
            for t in list {
                println!(
                    "{:<32} {:<14} {:<10} {:<26} {}{}",
                    t.tunnel_id,
                    t.node_name,
                    t.remote_port,
                    t.local_url,
                    client.base,
                    t.preview_path
                );
            }
        }
    }
    Ok(())
}

pub async fn cmd_logs(
    client: &DaemonClient,
    session_id: String,
    after_seq: u64,
    follow: bool,
) -> Result<()> {
    if !follow {
        let events: Vec<EventRecord> = client
            .get_json(&format!(
                "/api/sessions/{session_id}/events?after_seq={after_seq}"
            ))
            .await?;
        for ev in events {
            print_event(&ev);
        }
    } else {
        let stream = client.connect_ws("/ws").await?;
        let (mut write, mut read) = stream.split();
        let sub = serde_json::to_string(&WsClientMessage::SubscribeSession {
            session_id,
            after_seq,
        })?;
        write.send(WsMessage::Text(sub.into())).await?;
        while let Some(Ok(WsMessage::Text(txt))) = read.next().await {
            if let Ok(WsServerMessage::Event { event }) = serde_json::from_str(&txt) {
                print_event(&event);
            }
        }
    }
    Ok(())
}

fn print_event(ev: &EventRecord) {
    match &ev.kind {
        EventKind::MessageDelta { text, .. } => {
            print!("{text}");
            let _ = std::io::stdout().flush();
        }
        EventKind::TurnCompleted { stop_reason, .. } => {
            println!("\n[#{} turn_completed: {stop_reason}]", ev.seq);
        }
        other => {
            println!(
                "[#{} {}] {}",
                ev.seq,
                other.event_type(),
                serde_json::to_string(other).unwrap_or_default()
            );
        }
    }
}
