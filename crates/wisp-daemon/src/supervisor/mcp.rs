use super::*;

fn peer_overview(peer: &PeerInfo) -> Value {
    let drivers: Vec<_> = peer
        .drivers
        .iter()
        .map(|driver| {
            json!({
                "name": driver.name,
                "health": driver.health,
                "available": driver.available,
            })
        })
        .collect();
    json!({
        "label": peer.label, "endpoint_id": peer.endpoint_id, "role": peer.role,
        "is_local": peer.is_local, "online": peer.online, "drivers": drivers,
    })
}

fn session_overview(session: &SessionSummary) -> Value {
    json!({
        "session_id": session.session_id, "title": session.title, "state": session.state,
        "owner_name": session.owner_name, "owner_node": session.owner_node,
        "thread_id": session.thread_id, "parent_session_id": session.parent_session_id,
        "driver": session.driver, "workspace_path": session.workspace_path,
        "pending_approvals": session.pending_approvals,
    })
}

impl Supervisor {
    pub async fn issue_mcp_token(&self, session_id: &str) -> String {
        let mut map = self.mcp_tokens.lock().await;
        map.entry(session_id.to_string())
            .or_insert_with(|| format!("mcp_{}", ulid::Ulid::new().to_string().to_lowercase()))
            .clone()
    }

    pub(crate) async fn cleanup_mcp_session(&self, session_id: &str) {
        self.mcp_tokens.lock().await.remove(session_id);
        if is_safe_id(session_id) {
            let cfg_path = self.data_dir.join("mcp").join(format!("{session_id}.json"));
            let _ = std::fs::remove_file(cfg_path);
        }
    }

    pub(crate) async fn prepare_mcp_injection(
        &self,
        session_id: &str,
    ) -> Option<McpInjectionContext> {
        if !is_safe_id(session_id) {
            return None;
        }
        let daemon_url = self.local_http_url()?;
        let token = self.issue_mcp_token(session_id).await;
        let wisp_binary = std::env::current_exe()
            .map(|p| p.display().to_string())
            .unwrap_or_else(|_| "wisp".into());

        let mcp_dir = self.data_dir.join("mcp");
        let _ = std::fs::create_dir_all(&mcp_dir);
        let config_file_path = mcp_dir.join(format!("{session_id}.json"));
        let cfg_json =
            wisp_mcp::build_mcp_config_json(&wisp_binary, &daemon_url, session_id, &token);
        if let Ok(bytes) = serde_json::to_vec_pretty(&cfg_json) {
            if std::fs::write(&config_file_path, bytes).is_ok() {
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    let _ = std::fs::set_permissions(
                        &config_file_path,
                        std::fs::Permissions::from_mode(0o600),
                    );
                }
            }
        }

        Some(McpInjectionContext {
            wisp_binary,
            daemon_url,
            session_id: session_id.to_string(),
            token,
            config_file_path,
        })
    }

    // ── Scoped MCP Tool Execution (Called by `wisp mcp-bridge`) ──────────────

    async fn online_profiles(self: &Arc<Self>, peers: &[PeerInfo]) -> Vec<Value> {
        futures_util::future::join_all(
            peers
                .iter()
                .filter(|p| p.online && p.role.hosts_sessions())
                .map(|peer| async move {
                    tokio::time::timeout(
                        Duration::from_secs(3),
                        self.work_on(&peer.endpoint_id, wisp_proto::work::WorkOp::Describe),
                    )
                    .await
                    .ok()?
                    .ok()
                }),
        )
        .await
        .into_iter()
        .flatten()
        .collect()
    }

    pub async fn execute_mcp_tool(
        self: &Arc<Self>,
        session_id: &str,
        token: &str,
        tool_name: &str,
        args: Value,
    ) -> Result<Value> {
        // Authenticate ephemeral per-session MCP token
        {
            let tokens = self.mcp_tokens.lock().await;
            let expected = tokens.get(session_id);
            if expected.map(String::as_str) != Some(token) {
                bail!("unauthorized MCP token for session '{session_id}'");
            }
        }

        let caller = self
            .store
            .get_session(session_id)?
            .ok_or_else(|| anyhow!("caller session '{session_id}' not found"))?;

        match tool_name {
            "wisp_terminal" => {
                use wisp_proto::work::{TerminalCommand, WorkOp};
                if !caller.policy.can_spawn || !self.is_lead(session_id)? {
                    bail!("only the selected lead can manage command terminals")
                }
                let sid = args["session_id"].as_str().unwrap_or(session_id);
                let target = self
                    .list_sessions()?
                    .into_iter()
                    .find(|s| {
                        s.session_id == sid
                            && s.thread_id == caller.summary.thread_id
                            && s.archived_at_ms.is_none()
                    })
                    .context("select an active session in the same task")?;
                let terminal_id = || {
                    args["terminal_id"]
                        .as_str()
                        .map(str::to_owned)
                        .context("terminal_id required")
                };
                let command = match args["action"].as_str() {
                    Some("list") => TerminalCommand::List {
                        session_id: Some(sid.into()),
                        agent_id: Some(session_id.into()),
                    },
                    Some("start") => TerminalCommand::Start {
                        session_id: sid.into(),
                        agent_id: session_id.into(),
                        name: args["name"].as_str().context("name required")?.into(),
                        argv: serde_json::from_value(args["argv"].clone())?,
                    },
                    Some("read") => TerminalCommand::Read {
                        session_id: sid.into(),
                        agent_id: session_id.into(),
                        terminal_id: terminal_id()?,
                    },
                    Some("stop") => TerminalCommand::Stop {
                        session_id: sid.into(),
                        agent_id: Some(session_id.into()),
                        terminal_id: terminal_id()?,
                    },
                    _ => bail!("expected list, start, read or stop"),
                };
                self.work_on(&target.owner_node, WorkOp::Terminal { command })
                    .await
            }
            "wisp_portal" => {
                if !caller.policy.can_spawn || !self.is_lead(session_id)? {
                    bail!("only the selected lead can manage portals");
                }
                let mut args = args;
                let sid = args
                    .as_object_mut()
                    .and_then(|a| a.remove("session_id"))
                    .map(serde_json::from_value::<String>)
                    .transpose()?
                    .unwrap_or_else(|| session_id.to_owned());
                let command = serde_json::from_value(args)?;
                if sid == session_id {
                    let agent = portals::Presenter {
                        lead: session_id,
                        session: session_id,
                    };
                    return self
                        .portal_command(&self.node_id, Some(agent), command)
                        .await;
                }
                let worker = self
                    .list_sessions()?
                    .into_iter()
                    .find(|s| {
                        s.session_id == sid
                            && s.thread_id == caller.summary.thread_id
                            && s.parent_session_id.as_deref() == Some(session_id)
                            && s.archived_at_ms.is_none()
                    })
                    .context("choose an active worker delegated by this lead")?;
                self.work_on(
                    &worker.owner_node,
                    wisp_proto::work::WorkOp::AgentPreview {
                        lead_id: session_id.into(),
                        session_id: sid,
                        command,
                    },
                )
                .await
            }
            "wisp_list_peers" => {
                let peers = self.list_peers().await?;
                let sessions = self.list_sessions()?;
                let profiles = self.online_profiles(&peers).await;
                // A full model catalog per host can push the profiles that
                // explain where to delegate past a harness's output limit.
                // Keep transport details and setup commands out of discovery.
                let details = args["details"].as_bool().unwrap_or(false);
                let (peers, sessions) = if details {
                    (
                        serde_json::to_value(peers)?,
                        serde_json::to_value(sessions)?,
                    )
                } else {
                    let active = sessions.iter().filter(|s| s.archived_at_ms.is_none());
                    (
                        Value::Array(peers.iter().map(peer_overview).collect()),
                        Value::Array(active.map(session_overview).collect()),
                    )
                };
                Ok(json!({
                    "profiles":profiles,
                    "session_id":session_id,
                    "is_lead":self.is_lead(session_id)?,
                    "local_node": self.node_name,
                    "peers": peers,
                    "sessions": sessions,
                }))
            }
            "wisp_update_knowledge" => Ok(json!(self.learn(
                &caller.summary,
                args["text"].as_str().context("text required")?
            )?)),
            "wisp_run" => {
                if !caller.policy.can_spawn {
                    bail!("this session cannot start peer commands");
                }
                let sid = args["session_id"]
                    .as_str()
                    .context("target session_id required")?;
                let target = self
                    .list_sessions()?
                    .into_iter()
                    .find(|s| s.session_id == sid && s.thread_id == caller.summary.thread_id)
                    .context("select a session in the same task")?;
                if let Some(id) = args["run_id"].as_str() {
                    return self
                        .work_on(
                            &target.owner_node,
                            wisp_proto::work::WorkOp::RunStatus {
                                session_id: sid.into(),
                                run_id: id.into(),
                            },
                        )
                        .await;
                }
                let argv = serde_json::from_value(args["argv"].clone())?;
                self.work_on(
                    &target.owner_node,
                    wisp_proto::work::WorkOp::Run {
                        session_id: sid.into(),
                        argv,
                    },
                )
                .await
            }
            "wisp_spawn" => {
                if !caller.policy.can_spawn {
                    bail!("session policy forbids spawning peer sessions (`can_spawn = false`)");
                }
                let mut node = args.get("node").and_then(Value::as_str).map(String::from);
                let driver = args
                    .get("driver")
                    .and_then(Value::as_str)
                    .ok_or_else(|| anyhow!("missing required argument 'driver'"))?
                    .to_string();
                let required: Vec<String> = args
                    .get("required_capabilities")
                    .cloned()
                    .map(serde_json::from_value)
                    .transpose()?
                    .unwrap_or_default();
                if !required.is_empty() {
                    let requested = match node.as_deref() {
                        Some(n) => Some(
                            self.resolve_peer_query(n)
                                .await?
                                .map(|p| p.endpoint_id)
                                .unwrap_or_else(|| self.node_id.clone()),
                        ),
                        None => None,
                    };
                    let peers = self.list_peers().await?;
                    let profiles = self.online_profiles(&peers).await;
                    let mut matches = peers.iter().filter(|p| {
                        requested.as_ref().is_none_or(|id| id == &p.endpoint_id)
                            && p.drivers
                                .iter()
                                .any(|d| d.name == driver && d.health == DriverHealth::Ready)
                            && profiles.iter().any(|m| {
                                m["endpoint_id"] == p.endpoint_id
                                    && m["profile"]["capabilities"].as_array().is_some_and(
                                        |labels| {
                                            required
                                                .iter()
                                                .all(|tag| labels.iter().any(|l| l == tag))
                                        },
                                    )
                            })
                    });
                    node = Some(
                        matches
                            .next()
                            .context("no online machine matches those capabilities and driver")?
                            .endpoint_id
                            .clone(),
                    );
                    if matches.next().is_some() {
                        bail!("multiple matching machines; specify node explicitly");
                    }
                }
                let title = args.get("title").and_then(Value::as_str).map(String::from);
                let model = args.get("model").and_then(Value::as_str).map(String::from);
                let effort = args.get("effort").and_then(Value::as_str).map(String::from);
                let permission_mode = args
                    .get("permission_mode")
                    .and_then(Value::as_str)
                    .map(String::from);
                let workspace_path = args
                    .get("workspace")
                    .and_then(Value::as_str)
                    .unwrap_or(".")
                    .to_string();
                let mut prompt = args.get("prompt").and_then(Value::as_str).map(String::from);
                // An explicit delegation gets a return address. The worker
                // chooses a summary to send via the normal durable inbox.
                // Never copy its transcript, tool output or credentials.
                if let Some(brief) = prompt.as_mut().filter(|p| !p.trim().is_empty()) {
                    if self.is_lead(session_id)? && args["report_back"].as_bool() != Some(false) {
                        brief.push_str(&format!(
                            "\n\n[Delegated by Wisp] When finished or blocked, use wisp_send once with \
                             target_session=\"{session_id}\" to report your result or blocker to the lead. \
                             Keep it brief. Omit secrets and private data. Do not attach the workspace. \
                             For a running web app include app_port in wisp_send."
                        ));
                    }
                }
                let attach_ws = args
                    .get("attach_workspace")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);

                let delta = if attach_ws {
                    Some(
                        self.pack_local_workspace(Path::new(&caller.summary.workspace_path))
                            .await?,
                    )
                } else {
                    None
                };

                // Spawned children inherit safe policy (reduced spawn permission by default).
                let mut child_policy = caller.policy.clone();
                child_policy.can_spawn = false;

                let spawned = self
                    .spawn_session_on_opts_with_parent(
                        node,
                        title,
                        Some(caller.summary.thread_id.clone()),
                        driver,
                        model,
                        effort,
                        permission_mode.or_else(|| caller.summary.permission_mode.clone()),
                        WorkspaceSpec {
                            path: workspace_path,
                            repo_url: caller.summary.repo_url.clone(),
                        },
                        prompt,
                        child_policy,
                        delta.clone(),
                        false,
                        None,
                        Some(session_id.to_string()),
                    )
                    .await?;

                Ok(json!({
                    "status": "dispatched",
                    "session_id": spawned.session_id,
                    "link": format!("wisp://session/{}", spawned.session_id),
                    "thread_id": spawned.thread_id,
                    "owner_node": spawned.owner_node,
                    "owner_name": spawned.owner_name,
                    "driver": spawned.driver,
                    "model": spawned.model,
                    "effort": spawned.effort,
                    "permission_mode": spawned.permission_mode,
                    "workspace_path": spawned.workspace_path,
                    "workspace_blob": delta.map(|d| d.blob_hash),
                }))
            }
            "wisp_send" | "wisp_reply" => {
                let target_session = args
                    .get("target_session")
                    .and_then(Value::as_str)
                    .ok_or_else(|| anyhow!("missing required argument 'target_session'"))?;
                let mut message = args
                    .get("message")
                    .and_then(Value::as_str)
                    .ok_or_else(|| anyhow!("missing required argument 'message'"))?
                    .to_string();
                if let Some(port) = args.get("app_port") {
                    let port = port
                        .as_u64()
                        .filter(|p| (1..=65535).contains(p))
                        .context("use an HTTP app port between 1 and 65535")?;
                    if caller.summary.parent_session_id.as_deref() != Some(target_session) {
                        bail!("send an app link to the delegating session only")
                    }
                    message.push_str(&format!(
                        "\n\n[Open worker app](wisp://session/{session_id}/app/{port})"
                    ));
                }
                let correlation_id = args
                    .get("correlation_id")
                    .and_then(Value::as_str)
                    .map(String::from);
                if tool_name == "wisp_reply" && correlation_id.is_none() {
                    bail!("wisp_reply requires 'correlation_id'");
                }
                let attach_workspace = args
                    .get("attach_workspace")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let priority = if args
                    .get("interrupt")
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
                {
                    DeliveryPriority::Interrupt
                } else {
                    DeliveryPriority::Normal
                };

                let env = self
                    .send_inter_agent_message_opts(
                        session_id,
                        target_session,
                        message,
                        EnvelopeOptions {
                            correlation_id,
                            attach_workspace,
                            priority,
                        },
                    )
                    .await?;

                Ok(json!({
                    "status": "dispatched",
                    "msg_id": env.msg_id,
                    "thread_id": env.thread_id,
                    "target_session": target_session,
                    "workspace_blob": env.workspace_ref.map(|w| w.blob_hash),
                }))
            }
            "wisp_share_artifact" => {
                let path = args
                    .get("path")
                    .and_then(Value::as_str)
                    .ok_or_else(|| anyhow!("missing required argument 'path'"))?;
                let attachment = self.publish_artifact_scoped(session_id, path, true).await?;
                Ok(serde_json::to_value(attachment)?)
            }
            "wisp_expose_port" => {
                let port = args
                    .get("port")
                    .and_then(Value::as_u64)
                    .and_then(|p| u16::try_from(p).ok())
                    .filter(|&p| p > 0)
                    .ok_or_else(|| anyhow!("missing or invalid 'port' (1..=65535)"))?;
                let label = args.get("label").and_then(Value::as_str).map(String::from);
                let ev = self.expose_session_port(session_id, port, label.clone())?;
                Ok(json!({
                    "status": "exposed",
                    "port": port,
                    "label": label,
                    "node_id": self.node_id,
                    "node_name": self.node_name,
                    "preview_path": format!("/preview/{}/{}/", self.node_id, port),
                    "event_seq": ev.seq,
                }))
            }
            "wisp_thread_status" => {
                let all = self.list_sessions()?;
                let thread_sessions: Vec<SessionSummary> = all
                    .into_iter()
                    .filter(|s| s.thread_id == caller.summary.thread_id)
                    .collect();
                let used_turns = self
                    .store
                    .count_thread_envelopes(&caller.summary.thread_id)?;
                let status = ThreadStatus {
                    thread_id: caller.summary.thread_id,
                    session_id: caller.summary.session_id,
                    sessions: thread_sessions,
                    used_turns,
                    max_thread_turns: caller.policy.max_thread_turns,
                    max_hops: caller.policy.max_hops,
                    can_spawn: caller.policy.can_spawn,
                };
                let mut response = serde_json::to_value(&status)?;
                response["is_lead"] = json!(self.is_lead(session_id)?);
                let mut owners = HashSet::new();
                let mut reviews = vec![];
                for session in &status.sessions {
                    if !owners.insert(&session.owner_node) {
                        continue;
                    }
                    if let Ok(Ok(data)) = tokio::time::timeout(
                        Duration::from_secs(3),
                        self.work_on(&session.owner_node, wisp_proto::work::WorkOp::Overview),
                    )
                    .await
                    {
                        if !data["tasks"][&status.thread_id].is_null() {
                            response["task"] = data["tasks"][&status.thread_id].clone();
                        }
                        for s in status
                            .sessions
                            .iter()
                            .filter(|s| s.owner_node == session.owner_node)
                        {
                            if let Some(list) = data["reviews"][&s.session_id].as_array() {
                                reviews.extend(list.iter().take(3).cloned());
                            }
                        }
                    }
                }
                response["reviews"] = json!(reviews);
                Ok(response)
            }
            other => bail!("unknown MCP tool '{other}'"),
        }
    }
}
