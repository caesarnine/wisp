//! Published review threads are separate from the operator's private notes.
//! A thread belongs to one checkout. A remote reviewer may see only the
//! lines and discussion explicitly sent to that session, never the checkout.
use super::*;
use serde::{Deserialize, Serialize};
use wisp_proto::work::{Checkout, DiscussionOp, GitScope, LineComment, WorkOp};
use wisp_workspace::changes;

#[derive(Default, Serialize, Deserialize)]
struct ReviewBook {
    version: u64,
    items: Vec<Discussion>,
}
#[derive(Clone, Serialize, Deserialize)]
struct ReviewOrigin {
    head: Option<String>,
    working_revision: Option<String>,
    comparison: String,
}

#[derive(Serialize, Deserialize)]
struct Discussion {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    origin: Option<ReviewOrigin>,
    id: String,
    agent: String,
    node: String,
    scope: GitScope,
    base: Option<String>,
    anchor: LineComment,
    resolved: bool,
    version: u64,
    entries: Vec<Entry>,
}
#[derive(Clone, Serialize, Deserialize)]
struct Entry {
    request_id: String,
    author: String,
    session_id: Option<String>,
    node: String,
    at_ms: i64,
    body: String,
    resolved: Option<bool>,
}

impl ReviewBook {
    fn result(mut self, session: Option<&SessionSummary>) -> Value {
        if let Some(s) = session {
            self.items
                .retain(|t| t.agent == s.session_id && t.node == s.owner_node);
            // Invitations share the selected lines and discussion only.
            for thread in &mut self.items {
                thread.origin = None;
            }
        }
        json!(self)
    }
    fn contains(&self, entry: &Entry) -> bool {
        self.items.iter().any(|item| {
            item.entries.iter().any(|old| {
                old.request_id == entry.request_id
                    && old.node == entry.node
                    && old.session_id == entry.session_id
            })
        })
    }
}
fn assigned(agent: &SessionSummary, ws: &Checkout) -> Result<()> {
    if agent.thread_id != ws.thread_id
        || matches!(agent.state, SessionState::Moved | SessionState::Migrating)
    {
        bail!("Choose an available agent from the same task.")
    }
    Ok(())
}
fn body(text: &str) -> Result<()> {
    if text.len() > 16200 || text.trim().is_empty() {
        bail!("Enter a comment of up to 16 KiB.")
    }
    Ok(())
}

impl Supervisor {
    pub(super) async fn discussion(
        &self,
        actor: &str,
        as_session: Option<&SessionSummary>,
        id: &str,
        mut command: DiscussionOp,
    ) -> Result<Value> {
        let ws = self.checkout(id)?;
        if let Some(s) = as_session {
            assigned(s, &ws)?;
            if s.owner_node != actor {
                bail!("The agent has moved to another machine.")
            }
        }
        let key = format!("discussion:{id}");
        let current = self
            .store
            .work_value::<ReviewBook>(&key)?
            .unwrap_or_default();
        let request_id = match &command {
            DiscussionOp::List { since } => {
                if *since == Some(current.version) {
                    return Ok(json!({"version":current.version,"unchanged":true}));
                }
                return Ok(current.result(as_session));
            }
            DiscussionOp::Start { request_id, .. } | DiscussionOp::Update { request_id, .. } => {
                request_id.clone()
            }
        };
        if !is_safe_id(&request_id) {
            bail!("Invalid review request ID.")
        }
        let entry = Entry {
            request_id,
            author: as_session
                .map(|s| s.title.clone())
                .unwrap_or_else(|| "Developer".into()),
            session_id: as_session.map(|s| s.session_id.clone()),
            node: actor.into(),
            at_ms: now_ms(),
            body: String::new(),
            resolved: None,
        };
        if current.contains(&entry) {
            return Ok(current.result(as_session));
        }
        let mut origin = None;
        if let DiscussionOp::Start {
            agent,
            node,
            scope,
            base,
            notes,
            ..
        } = &mut command
        {
            let recipient = self
                .list_sessions()?
                .into_iter()
                .find(|s| s.session_id == *agent && s.owner_node == *node)
                .context("Review agent unavailable. Refresh and choose an agent.")?;
            assigned(&recipient, &ws)?;
            if let Some(s) = as_session {
                if s.session_id != *agent
                    || actor != self.node_id
                    || !self.owns_review_checkout(s, &ws)?
                {
                    bail!("Agents can start a discussion only on their own authorized checkout.")
                }
            }
            if *scope != GitScope::Branch {
                *base = None
            }
            if notes.is_empty() || notes.len() > 32 {
                bail!("Choose between 1 and 32 notes.")
            }
            for n in notes.iter() {
                if !is_safe_id(&n.id) || n.version.is_empty() {
                    bail!("Refresh and select lines from a versioned diff.")
                }
                body(&n.note)?
            }
            let mut pending = std::mem::take(notes);
            let path = PathBuf::from(&ws.path);
            let scope = *scope;
            let base = base.clone();
            let (verified, snapshot) = tokio::task::spawn_blocking(move || -> Result<_> {
                let state = changes::review_lines(&path, scope, base.as_deref(), &mut pending)?;
                Ok((
                    pending,
                    ReviewOrigin {
                        head: state.head,
                        working_revision: state.revision,
                        comparison: state.target,
                    },
                ))
            })
            .await??;
            origin = Some(snapshot);
            *notes = verified;
        }

        let book = self.store.edit_work(&key, |book: &mut ReviewBook| {
            if book.contains(&entry) {
                return Ok(());
            }
            match command {
                DiscussionOp::Start {
                    agent,
                    node,
                    scope,
                    base,
                    notes,
                    ..
                } => {
                    for mut anchor in notes {
                        let mut post = entry.clone();
                        post.body = std::mem::take(&mut anchor.note);
                        book.items.push(Discussion {
                            id: new_message_id(),
                            origin: origin.clone(),
                            scope,
                            base: base.clone(),
                            agent: agent.clone(),
                            node: node.clone(),
                            anchor,
                            resolved: false,
                            version: 1,
                            entries: vec![post],
                        })
                    }
                }
                DiscussionOp::Update {
                    thread_id,
                    expected,
                    body: text,
                    resolved,
                    ..
                } => {
                    let thread = book
                        .items
                        .iter_mut()
                        .find(|t| {
                            t.id == thread_id
                                && as_session.is_none_or(|s| {
                                    t.agent == s.session_id && t.node == s.owner_node
                                })
                        })
                        .context("This discussion isn’t assigned to the requesting session.")?;
                    if thread.version != expected {
                        bail!(
                            "This thread has new replies. Refresh and review them before posting."
                        )
                    }
                    if resolved.is_none() || !text.is_empty() {
                        body(&text)?
                    }
                    if let Some(value) = resolved {
                        if value == thread.resolved {
                            bail!("The thread already has this state.")
                        }
                        thread.resolved = value;
                    } else if thread.resolved {
                        bail!("Reopen the thread before replying.")
                    }
                    thread.entries.push(Entry {
                        body: text,
                        resolved,
                        ..entry
                    });
                    thread.version += 1;
                }
                DiscussionOp::List { .. } => unreachable!(),
            }
            book.version += 1;
            if serde_json::to_vec(&book)?.len() > 2 * 1024 * 1024 {
                bail!(
                    "Review history reached 2 MiB for this checkout. Continue in the conversation."
                )
            }
            Ok(())
        })?;
        Ok(book.result(as_session))
    }

    fn owns_review_checkout(&self, s: &SessionSummary, ws: &Checkout) -> Result<bool> {
        Ok(s.owner_node == self.node_id
            && ws.thread_id == s.thread_id
            && (ws.path == s.workspace_path
                || self.workspace_grant(s)?.checkout_ids.contains(&ws.id)))
    }

    pub(super) async fn peer_review(
        &self,
        actor: &str,
        id: &str,
        sid: &str,
        command: DiscussionOp,
    ) -> Result<Value> {
        if actor == self.node_id || matches!(command, DiscussionOp::Start { .. }) {
            bail!("Only an invited remote reviewer may reply.")
        }
        let s = self
            .list_sessions()?
            .into_iter()
            .find(|s| s.session_id == sid && s.owner_node == actor)
            .context("The paired host must own the invited reviewer.")?;
        self.discussion(actor, Some(&s), id, command).await
    }

    pub(super) async fn review_tool(&self, sid: &str, args: Value) -> Result<Value> {
        let mut s = self.local_work_session(sid)?;
        s.owner_node = self.node_id.clone();
        let arg = |name: &str| args[name].as_str().unwrap_or("");
        let action = arg("action");
        let remote = !arg("host").is_empty() && arg("host") != self.node_id;
        let id = if !arg("checkout_id").is_empty() {
            arg("checkout_id").to_owned()
        } else if remote {
            bail!("Include the checkout ID from the discussion invitation.")
        } else {
            self.checkouts(std::slice::from_ref(&s))?
                .into_values()
                .find(|ws| {
                    ws.thread_id == s.thread_id && ws.path == s.workspace_path && !ws.detached
                })
                .context("No primary checkout. Include a checkout ID from the invitation.")?
                .id
        };
        let scope = serde_json::from_value::<GitScope>(
            args.get("scope").cloned().unwrap_or(json!("working")),
        )?;
        let base = args["base"].as_str().map(str::to_owned);
        let command = match action {
            "list" => DiscussionOp::List { since: None },
            "start" => {
                if remote {
                    bail!("Start a review on a local authorized checkout.")
                }
                let line = serde_json::from_value::<u32>(args["line"].clone())?;
                let note = LineComment {
                    id: new_message_id(),
                    file: arg("file").into(),
                    version: arg("version").into(),
                    start: serde_json::from_value(args["start"].clone())?,
                    line,
                    side: args["side"].as_str().unwrap_or("new").into(),
                    note: arg("message").into(),
                    snippet: String::new(),
                };
                DiscussionOp::Start {
                    request_id: new_message_id(),
                    scope,
                    base: base.clone(),
                    agent: sid.into(),
                    node: self.node_id.clone(),
                    notes: vec![note],
                }
            }
            "reply" | "resolve" | "reopen" => DiscussionOp::Update {
                request_id: new_message_id(),
                thread_id: arg("thread_id").into(),
                expected: args["expected"]
                    .as_u64()
                    .context("Include the latest thread version as expected.")?,
                body: arg("message").into(),
                resolved: (action != "reply").then_some(action == "resolve"),
            },
            _ => bail!("Use list, start, reply, resolve or reopen."),
        };
        if remote {
            let call = RpcRequest::Work {
                action: WorkOp::ReviewAgent {
                    session_id: sid.into(),
                    checkout_id: id,
                    command,
                },
            };
            let RpcResponse::Work { result } = self.call_remote(arg("host"), call).await? else {
                bail!("Review unavailable on the peer. Update Wisp.")
            };
            return Ok(result);
        }
        let mut result = self
            .discussion(&self.node_id, Some(&s), &id, command)
            .await?;
        result["checkout_id"] = json!(id);
        if action == "list" {
            let ws = self.checkout(&id)?;
            if self.owns_review_checkout(&s, &ws)? {
                let path = PathBuf::from(ws.path);
                let files = tokio::task::spawn_blocking(move || {
                    changes::inspect(&path, scope, base.as_deref())
                })
                .await?;
                if let Ok(summary) = files {
                    let files = summary
                        .files
                        .iter()
                        .filter(|f| !f.binary && !f.version.is_empty())
                        .filter(|f| arg("file").is_empty() || f.path == arg("file"))
                        .take(100)
                        .map(|f| json!({"file":f.path,"version":f.version}))
                        .collect::<Vec<_>>();
                    result["files"] = json!(files);
                }
            }
        }
        Ok(result)
    }
}
