//! Persist delivery and the matching timeline event together. A second
//! delivery is an acknowledgment, never a second chance to wake an agent.
use super::*;
use serde_json::{Value, json};
use wisp_proto::{DeliveryPriority, TargetRef};

fn recipient(env: &AgentEnvelope) -> Option<&str> {
    match &env.to {
        TargetRef::Session { session_id } => Some(session_id),
        _ => None,
    }
}

fn matches_inbox(conn: &Connection, env: &AgentEnvelope) -> Result<bool> {
    let previous: Option<String> = conn
        .query_row(
            "SELECT envelope_json FROM inbox WHERE msg_id=?",
            [&env.msg_id],
            |r| r.get(0),
        )
        .optional()?;
    let Some(previous) = previous else {
        return Ok(false);
    };
    if serde_json::to_string(&serde_json::from_str::<AgentEnvelope>(&previous)?)?
        != serde_json::to_string(env)?
    {
        bail!("Message ID was already used.")
    }
    Ok(true)
}

fn permit_reply(tx: &Connection, sid: &str, env: &AgentEnvelope) -> Result<()> {
    let Some(id) = env.correlation_id.as_deref() else {
        bail!("This agent only accepts replies to its own messages.")
    };
    if env.workspace_ref.is_some()
        || !env.attachments.is_empty()
        || env.priority != DeliveryPriority::Normal
    {
        bail!("This agent only accepts a single text reply. Remove attachments and interrupt.")
    }
    let question:Option<String>=tx.query_row(
        "SELECT envelope_json FROM outbox WHERE msg_id=?1 AND target_endpoint=?2 AND target_session=?3
          AND expires_at_ms>=?4 AND status IN ('queued','acked')",
        params![id,env.from.node,env.from.session_id,now_ms()],|r|r.get(0)).optional()?;
    if let Some(question) = question {
        let request: AgentEnvelope = serde_json::from_str(&question)?;
        if request.from.session_id.as_deref() == Some(sid)
            && recipient(&request) == env.from.session_id.as_deref()
        {
            let used: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM inbox WHERE session_id=?1
                AND json_extract(envelope_json,'$.correlation_id')=?2
                AND json_extract(envelope_json,'$.from.node')=?3
                AND json_extract(envelope_json,'$.from.session_id')=?4)",
                params![sid, id, env.from.node, env.from.session_id],
                |r| r.get(0),
            )?;
            if !used {
                return Ok(());
            }
            bail!("This agent already received a reply to that message.")
        }
    }
    bail!("A reply requires an unexpired question addressed to this agent on this machine.")
}

impl Store {
    /// Show a session only its own unanswered messages. A sender's host
    /// checks the actual authorization again when a reply arrives.
    pub fn reply_options(&self, sid: &str) -> Result<Vec<Value>> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare_cached(
            "SELECT i.msg_id, json_extract(i.envelope_json,'$.from.node'),
                    json_extract(i.envelope_json,'$.from.session_id'),
                    json_extract(i.envelope_json,'$.expires_at_ms')
             FROM inbox i WHERE i.session_id=?1 AND json_extract(i.envelope_json,'$.expires_at_ms')>=?2
             AND json_extract(i.envelope_json,'$.from.session_id') IS NOT NULL
             AND NOT EXISTS(SELECT 1 FROM outbox o
                  WHERE o.target_session=json_extract(i.envelope_json,'$.from.session_id')
                    AND o.target_endpoint=json_extract(i.envelope_json,'$.from.node')
                    AND o.status IN ('queued','acked')
                    AND json_extract(o.envelope_json,'$.from.session_id')=?1
                    AND json_extract(o.envelope_json,'$.correlation_id')=i.msg_id)
             ORDER BY i.received_at_ms DESC LIMIT 100"
        )?;
        let items = stmt.query_map(params![sid, now_ms()], |row| {
            Ok(json!({"correlation_id": row.get::<_, String>(0)?,
                      "endpoint":row.get::<_, String>(1)?,
                      "target_session":row.get::<_, String>(2)?,
                      "expires_at_ms":row.get::<_,i64>(3)?}))
        })?;
        Ok(items.collect::<rusqlite::Result<_>>()?)
    }
    pub fn restricted_inboxes(&self) -> Result<Vec<String>> {
        let conn = self.lock_conn();
        let mut stmt=conn.prepare_cached("SELECT session_id FROM sessions WHERE json_extract(policy_json,'$.replies_only')=1 AND state!='moved'")?;
        Ok(stmt
            .query_map([], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?)
    }
    pub fn inbox_policy(
        &self,
        sid: &str,
        generation: u64,
        expected: bool,
        replies_only: bool,
    ) -> Result<()> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let session = fetch_session_row(&tx, sid)?.context("Unknown session")?;
        if matches!(
            session.summary.state,
            SessionState::Migrating | SessionState::Moved
        ) || session.summary.generation != generation
        {
            bail!("This session has moved. Refresh before changing its inbox.")
        }
        if session.policy.replies_only != expected {
            bail!("Inbox settings changed. Check the latest policy.")
        }
        let mut policy = session.policy;
        policy.replies_only = replies_only;
        tx.execute(
            "UPDATE sessions SET policy_json=?1 WHERE session_id=?2",
            params![serde_json::to_string(&policy)?, sid],
        )?;
        tx.commit()?;
        Ok(())
    }
    pub fn post_message(
        &self,
        endpoint: &str,
        sid: &str,
        env: &AgentEnvelope,
    ) -> Result<(EventRecord, SessionSummary)> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let target = recipient(env).context("Destination required")?;
        if env.from.session_id.as_deref() != Some(sid) {
            bail!("Invalid sender")
        }
        tx.execute("INSERT INTO outbox (msg_id,target_endpoint,target_session,envelope_json,status,attempts,next_retry_ms,expires_at_ms)
            VALUES (?,?,?,?,'queued',0,?,?)",params![env.msg_id,endpoint,target,serde_json::to_string(env)?,now_ms()+10_000,env.expires_at_ms])?;
        let event = append_event_tx(
            &tx,
            sid,
            EventKind::EnvelopeSent {
                envelope: env.clone(),
            },
            None,
        )?;
        tx.commit()?;
        Ok(event)
    }
    pub fn fail_outbox(&self, id: &str, reason: &str) -> Result<()> {
        self.edit_work(&format!("outbox-error:{id}"), |message: &mut String| {
            *message = reason.chars().take(512).collect();
            Ok(())
        })?;
        self.lock_conn().execute(
            "UPDATE outbox SET status='failed' WHERE msg_id=? AND status='queued'",
            [id],
        )?;
        Ok(())
    }
    pub fn has_received(&self, envelope: &AgentEnvelope) -> Result<bool> {
        matches_inbox(&self.lock_conn(), envelope)
    }
    pub fn receive_message(
        &self,
        sid: &str,
        env: &AgentEnvelope,
    ) -> Result<Option<(EventRecord, SessionSummary)>> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if matches_inbox(&tx, env)? {
            return Ok(None);
        }
        let payload = serde_json::to_string(env)?;
        let target = fetch_session_row(&tx, sid)?.context("Unknown recipient")?;
        if recipient(env) != Some(sid) {
            bail!("Recipient mismatch")
        }
        if env.expires_at_ms < now_ms() {
            bail!("Message expired before delivery.")
        }
        if target.policy.replies_only {
            permit_reply(&tx, sid, env)?
        }
        tx.execute(
            "INSERT INTO inbox(msg_id,session_id,thread_id,envelope_json,status,received_at_ms)
               VALUES (?,?,?,?,'pending',?)",
            params![env.msg_id, sid, env.thread_id, payload, now_ms()],
        )?;
        let event = append_event_tx(
            &tx,
            sid,
            EventKind::EnvelopeReceived {
                envelope: env.clone(),
            },
            None,
        )?;
        tx.commit()?;
        Ok(Some(event))
    }

    /// Locate the question and its direct replies in the *same* timeline.
    /// Don't trust a correlation ID by itself as evidence of a relationship.
    pub fn exchange(&self, sid: &str, msg_id: &str) -> Result<Value> {
        let conn = self.lock_conn();
        let read = |by_reply: bool, id: &str| -> Result<Vec<(i64, i64, bool, AgentEnvelope)>> {
            let field = if by_reply { "correlation_id" } else { "msg_id" };
            let mut stmt=conn.prepare_cached(&format!(
              "SELECT seq,timestamp_ms,event_type,json_extract(payload_json,'$.envelope') FROM events
                WHERE session_id=?1 AND event_type IN ('envelope_sent','envelope_received')
                AND json_extract(payload_json,'$.envelope.{field}')=?2 ORDER BY seq LIMIT 64"))?;
            let mut rows = stmt.query(params![sid, id])?;
            let mut result = vec![];
            while let Some(r) = rows.next()? {
                result.push((
                    r.get(0)?,
                    r.get(1)?,
                    r.get::<_, String>(2)? == "envelope_sent",
                    serde_json::from_str(&r.get::<_, String>(3)?)?,
                ));
            }
            Ok(result)
        };
        let linked = |a: &AgentEnvelope, b: &AgentEnvelope| {
            recipient(a) == b.from.session_id.as_deref()
                && recipient(b) == a.from.session_id.as_deref()
        };
        let selected = read(false, msg_id)?
            .pop()
            .context("Message not found in this session")?;
        let mut root = selected.clone();
        let mut parent_entry = None;
        if let Some(parent) = selected.3.correlation_id.as_deref() {
            if let Some(q) = read(false, parent)?
                .pop()
                .filter(|q| q.2 != selected.2 && linked(&q.3, &selected.3))
            {
                // A reply can carry a separate patch. Its own destination,
                // worktree and checks must never be attributed to the request.
                if selected.3.workspace_ref.is_some() {
                    parent_entry = Some(q);
                } else {
                    root = q;
                }
            }
        }
        let to_json = |(seq, at, sent, env): &(i64, i64, bool, AgentEnvelope)| -> Result<Value> {
            let table = if *sent { "outbox" } else { "inbox" };
            let state: Option<String> = conn
                .query_row(
                    &format!("SELECT status FROM {table} WHERE msg_id=?"),
                    [&env.msg_id],
                    |r| r.get(0),
                )
                .optional()?;
            Ok(json!({"seq":seq,"at_ms":at,"sent":sent,"status":state,"envelope":env}))
        };
        let replies = read(true, &root.3.msg_id)?
            .iter()
            .filter(|r| r.2 != root.2 && linked(&root.3, &r.3))
            .map(to_json)
            .collect::<Result<Vec<_>>>()?;
        Ok(
            json!({"question":to_json(&root)?, "replies":replies, "parent":parent_entry.as_ref().map(to_json).transpose()?}),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use wisp_proto::{ActorRef, new_message_id};

    #[test]
    fn replies_are_for_one_asked_agent_on_one_host_and_once() -> Result<()> {
        let store = Store::open_in_memory()?;
        let (owner, _) = store.create_session(
            "First".into(),
            None,
            "mock".into(),
            WorkspaceSpec {
                path: "/tmp".into(),
                repo_url: None,
            },
            SessionPolicy::default(),
            None,
        )?;
        let sid = &owner.session_id;
        let actor = |id: &str, node: &str| ActorRef {
            node: node.into(),
            session_id: Some(id.into()),
            label: id.into(),
        };
        let question = AgentEnvelope {
            msg_id: new_message_id(),
            thread_id: owner.thread_id.clone(),
            from: actor(sid, "source"),
            to: TargetRef::Session {
                session_id: "reviewer".into(),
            },
            body: "Do we keep UTC?".into(),
            correlation_id: None,
            priority: DeliveryPriority::Normal,
            workspace_ref: None,
            attachments: vec![],
            hop_count: 1,
            expires_at_ms: now_ms() + 60_000,
        };
        store.post_message("studio", sid, &question)?;
        let mut reply = AgentEnvelope {
            msg_id: new_message_id(),
            from: actor("reviewer", "studio"),
            to: TargetRef::Session {
                session_id: sid.clone(),
            },
            body: "Yes".into(),
            ..question.clone()
        };
        store.inbox_policy(sid, owner.generation, false, true)?;
        assert!(store.receive_message(sid, &reply).is_err());
        reply.correlation_id = Some(question.msg_id.clone());
        for invalid in [
            AgentEnvelope {
                from: actor("someone", "studio"),
                ..reply.clone()
            },
            AgentEnvelope {
                from: actor("reviewer", "elsewhere"),
                ..reply.clone()
            },
            AgentEnvelope {
                priority: DeliveryPriority::Interrupt,
                ..reply.clone()
            },
            AgentEnvelope {
                correlation_id: Some("other".into()),
                ..reply.clone()
            },
            AgentEnvelope {
                attachments: vec![wisp_proto::BlobAttachment {
                    name: "patch".into(),
                    blob_hash: "abc".into(),
                    mime: "text/plain".into(),
                    bytes: 3,
                }],
                ..reply.clone()
            },
        ] {
            assert!(store.receive_message(sid, &invalid).is_err())
        }
        assert!(store.receive_message(sid, &reply)?.is_some());
        assert!(store.receive_message(sid, &reply)?.is_none());
        assert!(
            store
                .inbox_policy(sid, owner.generation, false, true)
                .is_err()
        );
        assert!(store.has_received(&reply)?);
        assert!(
            store
                .has_received(&AgentEnvelope {
                    body: "Different".into(),
                    ..reply.clone()
                })
                .is_err()
        );
        assert_eq!(store.reply_options(sid)?[0]["correlation_id"], reply.msg_id);
        assert!(store.reply_options("another")?.is_empty());
        let answer = AgentEnvelope {
            msg_id: new_message_id(),
            correlation_id: Some(reply.msg_id.clone()),
            ..question.clone()
        };
        store.post_message("studio", sid, &answer)?;
        assert!(store.reply_options(sid)?.is_empty());
        let data = store.exchange(sid, &reply.msg_id)?;
        assert_eq!(data["question"]["envelope"]["msg_id"], question.msg_id);
        assert_eq!(data["replies"][0]["envelope"]["msg_id"], reply.msg_id);
        reply.msg_id = new_message_id();
        assert!(store.receive_message(sid, &reply).is_err());
        assert_eq!(store.count_thread_envelopes(&owner.thread_id)?, 1);
        store.inbox_policy(sid, owner.generation, true, false)?;
        assert!(store.receive_message(sid, &reply)?.is_some());
        Ok(())
    }
}
