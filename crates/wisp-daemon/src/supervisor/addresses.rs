//! Resolve exact local names at their owner. Discovery is read-only. A
//! partial fleet, a closed inbox, or competing names never triggers a send.
use super::collaboration::{compact, required};
use super::*;
use wisp_proto::collaboration::AgentOp;
use wisp_proto::team::{Address, Scope};
use wisp_proto::work::Task;

#[derive(serde::Serialize, serde::Deserialize, Clone)]
struct Choice {
    address: Address,
    session_id: String,
    title: String,
    driver: String,
    state: SessionState,
    replies_only: bool,
    #[serde(default)]
    node: String,
    #[serde(default)]
    host: String,
}

#[derive(serde::Serialize, serde::Deserialize, Default)]
struct Selection {
    choices: Vec<Choice>,
    // No fallback to another profile when the matching profile is unlinked.
    unavailable: Vec<String>,
}

impl Supervisor {
    pub(super) fn resolve_local(&self, target: &str, thread: &str) -> Result<Value> {
        if target.len() > 256 || target.is_empty() || !is_safe_id(thread) {
            bail!("Choose an exact agent name, project or lead.")
        }
        let dir = self.directory()?;
        let mut result = Selection::default();
        let mut names = std::collections::BTreeMap::new();
        let mut add_lead = |key: String| {
            if let Some(id) = dir.leads.get(&key) {
                names.insert(id.clone(), Some(key));
            } else {
                result
                    .unavailable
                    .push(format!("No lead for {key}. Choose one in Overview."));
            }
        };
        match target {
            "lead:personal" => add_lead("personal".into()),
            "lead:task" => add_lead(format!("task:{thread}")),
            "lead:project" => add_lead(self.board_key(thread, "", Scope::Project)?),
            _ if target.starts_with("project-id:") => {
                let id = target.trim_start_matches("project-id:");
                add_lead(self.project_key(id)?);
            }
            _ => {
                let label = target.strip_prefix("project:").unwrap_or(target);
                if !target.starts_with("agent:") {
                    for p in self.projects()?.items {
                        if p.name.to_lowercase() == label.to_lowercase() || p.id == label {
                            let key = format!("project:{}", p.id);
                            if target.starts_with("project:") || dir.leads.contains_key(&key) {
                                add_lead(key);
                            }
                        }
                    }
                }
                if !target.starts_with("project:") {
                    let key = target.strip_prefix("agent:").unwrap_or(target);
                    for (id, p) in &dir.people {
                        if id == key || p.name.to_lowercase() == key.to_lowercase() {
                            names.entry(id.clone()).or_insert(None);
                        }
                    }
                }
            }
        }
        for (id, scope) in names {
            let Some(profile) = dir.people.get(&id) else {
                result
                    .unavailable
                    .push("Missing identity. Review the directory.".into());
                continue;
            };
            let preferred = dir.inboxes.get(&id);
            let start = result.choices.len();
            for (sid, identity) in &dir.bindings {
                if identity != &id || preferred.is_some_and(|key| key != sid) {
                    continue;
                }
                let Some(row) = self.store.get_session(sid)? else {
                    continue;
                };
                let s = row.summary;
                if self.inactive_recipient(&s)? {
                    continue;
                }
                result.choices.push(Choice {
                    address: Address {
                        identity_id: id.clone(),
                        name: profile.name.clone(),
                        generation: s.generation,
                        scope: scope.clone(),
                        preferred: preferred.is_some(),
                    },
                    session_id: sid.clone(),
                    title: compact(&s.title, 120),
                    driver: s.driver,
                    state: s.state,
                    replies_only: row.policy.replies_only,
                    node: self.node_id.clone(),
                    host: self.node_name.clone(),
                });
                if result.choices.len() >= 24 {
                    result.unavailable.push(
                        "Too many matches. Choose a specific session with wisp_agents.".into(),
                    );
                    return Ok(json!(result));
                }
            }
            if result.choices.len() == start {
                result.unavailable.push(format!(
                    "{} has no active delivery conversation here. Check its links or archive.",
                    profile.name
                ));
            }
        }
        Ok(json!(result))
    }

    fn inactive_recipient(&self, s: &SessionSummary) -> Result<bool> {
        Ok(
            matches!(s.state, SessionState::Migrating | SessionState::Moved)
                || s.archived_at_ms.is_some()
                || self
                    .store
                    .work_value::<Task>(&format!("task:{}", s.thread_id))?
                    .is_some_and(|t| t.archived),
        )
    }

    pub(super) fn check_address(&self, s: &SessionSummary, a: &Address) -> Result<()> {
        let dir = self.directory()?;
        let id = &a.identity_id;
        if s.generation != a.generation
            || dir.bindings.get(&s.session_id) != Some(id)
            || dir.people.get(id).is_none_or(|p| p.name != a.name)
            || (a.preferred && dir.inboxes.get(id) != Some(&s.session_id))
            || a.scope
                .as_ref()
                .is_some_and(|key| dir.leads.get(key) != Some(id))
            || self.inactive_recipient(s)?
        {
            bail!("That address changed. Resolve the agent or project again.")
        }
        if let Some(project) = a.scope.as_deref().and_then(|s| s.strip_prefix("project:"))
            && !self.projects()?.items.iter().any(|p| p.id == project)
        {
            bail!("That project is no longer available.")
        }
        Ok(())
    }

    pub(super) async fn resolve_address(
        self: &Arc<Self>,
        caller: &wisp_store::SessionRow,
        args: &Value,
    ) -> Result<Value> {
        let target = required(args, "target", 256)?
            .trim_start_matches('@')
            .trim();
        if target.is_empty() || !args["target_session"].is_null() {
            bail!("Choose target or target_session, not both.")
        }
        let mut selected = match args.get("node") {
            Some(v) if !v.is_null() => Some(
                self.resolve_peer_query(required(args, "node", 256)?)
                    .await?
                    .map(|p| p.endpoint_id)
                    .unwrap_or_else(|| self.node_id.clone()),
            ),
            _ => None,
        };
        let mut resolved_target = target.to_string();
        if matches!(target, "lead:task" | "lead:project") {
            let source = self.tag_local(caller.summary.clone());
            let home = self.task_home(&source)?;
            let owner = if target == "lead:project" {
                match self.project_reference(&source, &home).await {
                    Ok((owner, id)) => {
                        resolved_target = format!("project-id:{id}");
                        owner
                    }
                    Err(err) => {
                        return Ok(
                            json!({"target":target,"status":"incomplete","recipient":null,"choices":[],
                            "unavailable":[{"node":home,"reason":compact(&err.to_string(),240)}]}),
                        );
                    }
                }
            } else {
                home
            };
            if selected.as_ref().is_some_and(|n| n != &owner) {
                bail!("Resolve this lead on its owning host.");
            }
            selected = Some(owner);
        } else if target == "lead:personal" && selected.is_none() {
            selected = Some(self.node_id.clone());
        }
        let action = AgentOp::Resolve {
            target: resolved_target,
            thread: caller.summary.thread_id.clone(),
        };
        let peers = self.list_peers().await?;
        let rows = futures_util::future::join_all(
            peers
                .iter()
                .filter(|p| {
                    p.role.hosts_sessions()
                        && selected.as_ref().is_none_or(|id| id == &p.endpoint_id)
                })
                .map(|p| {
                    let action = action.clone();
                    let explicit = selected.is_some();
                    async move {
                        let query = async {
                            if !p.online && !explicit {
                                bail!("offline")
                            }
                            let raw = self.agent_on(&p.endpoint_id, action).await?;
                            Ok::<_, anyhow::Error>(serde_json::from_value::<Selection>(raw)?)
                        };
                        (p, tokio::time::timeout(Duration::from_secs(4), query).await)
                    }
                }),
        )
        .await;
        let mut choices = Vec::new();
        let mut unavailable = Vec::new();
        for (p, row) in rows {
            let mut blocked = |reason: String| {
                unavailable.push(json!({"host":p.label,"node":p.endpoint_id,"reason":reason}))
            };
            match row {
                Ok(Ok(matches)) => {
                    for mut item in matches.choices {
                        // Never trust a responding host to redirect delivery to a third host.
                        item.node = p.endpoint_id.clone();
                        item.host = p.label.clone();
                        choices.push(item);
                    }
                    for reason in matches.unavailable {
                        blocked(compact(&reason, 200));
                    }
                }
                Ok(Err(e)) => blocked(compact(&e.to_string(), 240)),
                Err(_) => blocked("timeout or older peer".into()),
            }
        }
        if let Some(ref node) = selected
            && !peers
                .iter()
                .any(|p| p.role.hosts_sessions() && &p.endpoint_id == node)
        {
            unavailable.push(json!({"node":node,"reason":"The owning host is not paired. No replacement was selected."}));
        }
        let status = if !unavailable.is_empty() {
            "incomplete"
        } else if choices.is_empty() {
            "not_found"
        } else if choices.len() != 1 {
            "ambiguous"
        } else if choices[0].session_id == caller.summary.session_id {
            "self"
        } else if choices[0].replies_only {
            "replies_only"
        } else {
            "resolved"
        };
        let recipient = if status == "resolved" {
            choices.first()
        } else {
            None
        };
        Ok(
            json!({"target":target,"status":status,"recipient":recipient,"choices":choices,"unavailable":unavailable}),
        )
    }

    pub(super) async fn named_recipient(
        self: &Arc<Self>,
        caller: &wisp_store::SessionRow,
        args: &Value,
    ) -> Result<(SessionSummary, Address)> {
        let resolution = self.resolve_address(caller, args).await?;
        if resolution["status"] != "resolved" {
            bail!(
                "Address {}. Nothing sent. Check wisp_resolve and choose a host or exact target_session. Never guess a recipient.",
                resolution["status"]
            )
        }
        let c: Choice = serde_json::from_value(resolution["recipient"].clone())?;
        let summary = self
            .list_sessions()?
            .into_iter()
            .find(|s| {
                s.session_id == c.session_id
                    && s.owner_node == c.node
                    && s.generation == c.address.generation
            })
            .context("The selected conversation moved or hasn't synced. Refresh wisp_agents.")?;
        Ok((summary, c.address))
    }
}
