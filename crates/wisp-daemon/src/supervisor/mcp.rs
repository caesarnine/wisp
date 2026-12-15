use super::*;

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

    /// A directory lookup never opens a transcript or contacts a session.
    async fn discover_sessions(&self, args: Value) -> Result<Value> {
        #[derive(Default, serde::Deserialize)]
        #[serde(default, deny_unknown_fields)]
        struct Filters {
            node: Option<String>,
            query: String,
            include_archived: bool,
            offset: usize,
            limit: Option<usize>,
        }
        let f: Filters = serde_json::from_value(args)?;
        let limit = f.limit.unwrap_or(25);
        if !(1..=100).contains(&limit) {
            bail!("limit must be from 1 to 100");
        }
        let owner = match f.node {
            Some(node) => Some(
                self.resolve_peer_query(&node)
                    .await?
                    .map(|p| p.endpoint_id)
                    .unwrap_or_else(|| self.node_id.clone()),
            ),
            None => None,
        };
        let query = f.query.trim().to_lowercase();
        let mut matches = self
            .list_sessions()?
            .into_iter()
            .filter(|s| {
                (f.include_archived || s.archived_at_ms.is_none())
                    && owner.as_ref().is_none_or(|id| id == &s.owner_node)
                    && (query.is_empty()
                        || [&s.title, &s.driver, &s.owner_name, &s.workspace_path]
                            .iter()
                            .any(|field| field.to_lowercase().contains(&query)))
            })
            .skip(f.offset);
        let sessions: Vec<_> = matches
            .by_ref()
            .take(limit)
            .map(|s| {
                json!({
                    "session_id":s.session_id, "title":s.title, "thread_id":s.thread_id,
                    "owner_name":s.owner_name, "owner_node":s.owner_node,
                    "driver":s.driver, "model":s.model, "state":s.state,
                    "workspace_path":s.workspace_path, "updated_at_ms":s.updated_at_ms,
                    "archived":s.archived_at_ms.is_some(),
                })
            })
            .collect();
        let next_offset = matches.next().map(|_| f.offset + sessions.len());
        Ok(json!({"sessions":sessions, "next_offset":next_offset}))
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
            "wisp_list_peers" => {
                #[derive(Default, serde::Deserialize)]
                #[serde(default, deny_unknown_fields)]
                struct Lookup {
                    node: Option<String>,
                    details: bool,
                }
                let lookup: Lookup = serde_json::from_value(args)?;
                let mut peers = self.list_peers().await?;
                peers.retain(|p| p.role.hosts_sessions());
                if let Some(name) = lookup.node {
                    let id = self
                        .resolve_peer_query(&name)
                        .await?
                        .map(|p| p.endpoint_id)
                        .unwrap_or_else(|| self.node_id.clone());
                    peers.retain(|p| p.endpoint_id == id);
                    if peers.is_empty() {
                        bail!("selected peer does not host sessions");
                    }
                }
                let mut profiles = self.online_profiles(&peers).await;
                for profile in &mut profiles {
                    // Older paired daemons may still include an address book.
                    if let Some(fields) = profile.as_object_mut() {
                        fields.remove("agents");
                    }
                    if !lookup.details {
                        if let Some(fields) = profile["profile"].as_object_mut() {
                            fields.remove("notes");
                        }
                    }
                }
                // Driver catalogs dominate the cost of a lookup. Keep the same
                // identifiers and health fields at both levels of detail.
                let machines: Vec<_> = peers
                    .iter()
                    .map(|peer| {
                        let drivers: Vec<_> = peer
                            .drivers
                            .iter()
                            .map(|driver| {
                                if lookup.details {
                                    json!(driver)
                                } else {
                                    json!({"name": driver.name, "health": driver.health})
                                }
                            })
                            .collect();
                        json!({
                            "endpoint_id": peer.endpoint_id, "label": peer.label,
                            "is_local": peer.is_local, "online": peer.online,
                            "role": peer.role, "drivers": drivers,
                        })
                    })
                    .collect();
                Ok(json!({
                    "profiles": profiles, "local_node": self.node_name, "peers": machines,
                }))
            }
            "wisp_list_sessions" => self.discover_sessions(args).await,
            "wisp_schedule"
            | "wisp_subscribe"
            | "wisp_publish"
            | "wisp_cancel"
            | "wisp_list_automations" => {
                let mut input = args.as_object().cloned().context("expected arguments")?;
                let node = input
                    .remove("node")
                    .map(serde_json::from_value::<String>)
                    .transpose()?
                    .unwrap_or_else(|| "local".into());
                let kind = match tool_name {
                    "wisp_list_automations" => "list",
                    _ => &tool_name[5..],
                };
                input.insert("kind".into(), json!(kind));
                if kind == "schedule" || kind == "subscribe" {
                    if let Some(id) = input.get("target") {
                        if id != "self" && id != session_id {
                            bail!("target must be self");
                        }
                    }
                    input.insert("target".into(), json!(session_id));
                }
                let request = serde_json::from_value(Value::Object(input))?;
                self.work_on(
                    &node,
                    wisp_proto::work::WorkOp::AgentControl {
                        session_id: session_id.into(),
                        request,
                    },
                )
                .await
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
                let prompt = args.get("prompt").and_then(Value::as_str).map(String::from);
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
                let message = args
                    .get("message")
                    .and_then(Value::as_str)
                    .ok_or_else(|| anyhow!("missing required argument 'message'"))?
                    .to_string();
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
