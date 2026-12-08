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

    pub(crate) async fn prepare_mcp_injection(&self, session_id: &str) -> Option<McpInjectionContext> {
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
                let peers = self.list_peers().await?;
                let sessions = self.list_sessions()?;
                Ok(json!({
                    "local_node": self.node_name,
                    "peers": peers,
                    "sessions": sessions,
                }))
            }
            "wisp_spawn" => {
                if !caller.policy.can_spawn {
                    bail!("session policy forbids spawning peer sessions (`can_spawn = false`)");
                }
                let node = args.get("node").and_then(Value::as_str).map(String::from);
                let driver = args
                    .get("driver")
                    .and_then(Value::as_str)
                    .ok_or_else(|| anyhow!("missing required argument 'driver'"))?
                    .to_string();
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
                let priority = if args.get("interrupt").and_then(Value::as_bool).unwrap_or(false) {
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
                let label = args
                    .get("label")
                    .and_then(Value::as_str)
                    .map(String::from);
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
                let used_turns = self.store.count_thread_envelopes(&caller.summary.thread_id)?;
                let status = ThreadStatus {
                    thread_id: caller.summary.thread_id,
                    session_id: caller.summary.session_id,
                    sessions: thread_sessions,
                    used_turns,
                    max_thread_turns: caller.policy.max_thread_turns,
                    max_hops: caller.policy.max_hops,
                    can_spawn: caller.policy.can_spawn,
                };
                Ok(serde_json::to_value(status)?)
            }
            other => bail!("unknown MCP tool '{other}'"),
        }
    }

}
