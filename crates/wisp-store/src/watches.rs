//! Follow-ups and their inbox claims live in the same WAL as the reports.
//! The current owner serializes changes, the transaction is the final guard
//! against a stale evaluator winning a race with cancellation or another turn.
use super::*;
use wisp_proto::assignments::Phase;
use wisp_proto::watches::{Condition, Watch, WatchState};

pub(super) const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS watches (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL, thread_id TEXT NOT NULL,
    active INTEGER NOT NULL, created INTEGER NOT NULL, data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS watches_session ON watches(session_id,active,created DESC);
CREATE INDEX IF NOT EXISTS watches_thread ON watches(thread_id,active,created DESC);
CREATE INDEX IF NOT EXISTS watches_active ON watches(active) WHERE active=1;
CREATE TABLE IF NOT EXISTS watch_messages (
    question TEXT PRIMARY KEY, watch_id TEXT NOT NULL REFERENCES watches(id),
    recipient TEXT NOT NULL, endpoint TEXT NOT NULL, sender TEXT NOT NULL, reply TEXT UNIQUE
);
CREATE INDEX IF NOT EXISTS watch_group ON watch_messages(watch_id);
CREATE TABLE IF NOT EXISTS watch_turns (
    session_id TEXT NOT NULL, at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS watch_limit ON watch_turns(session_id,at_ms);
"#;

fn get(conn: &Connection, id: &str) -> Result<Option<Watch>> {
    let data: Option<String> = conn
        .query_row("SELECT data FROM watches WHERE id=?", [id], |r| r.get(0))
        .optional()?;
    data.map(|s| Ok(serde_json::from_str(&s)?)).transpose()
}

fn list(conn: &Connection, filter: &str, args: impl rusqlite::Params) -> Result<Vec<Watch>> {
    let mut stmt = conn.prepare(&format!("SELECT data FROM watches WHERE {filter}"))?;
    let rows = stmt.query_map(args, |r| r.get::<_, String>(0))?;
    rows.map(|r| Ok(serde_json::from_str(&r?)?)).collect()
}

// Called *after* normal inbox permissions, envelope budgets and assignment
// validation. A guessed correlation ID from another sender cannot claim a slot.
// Attachments still go through the regular materialization path.
pub(super) fn group_message(conn: &Connection, sid: &str, env: &AgentEnvelope) -> Result<bool> {
    let Some(question) = &env.correlation_id else {
        return Ok(false);
    };
    if env.priority != wisp_proto::DeliveryPriority::Normal
        || env.workspace_ref.is_some()
        || !env.attachments.is_empty()
    {
        return Ok(false);
    }
    Ok(conn.execute("UPDATE watch_messages SET reply=? WHERE question=? AND recipient=? AND endpoint=? AND sender=? AND reply IS NULL",
        params![env.msg_id,question,sid,env.from.node,env.from.session_id])?==1)
}

fn link(conn: &Connection, w: &Watch, id: &str) -> Result<()> {
    let sid = &w.owner.session_id;
    let (host,sender):(String,String) = conn.query_row(
        "SELECT target_endpoint,target_session FROM outbox WHERE msg_id=? AND json_extract(envelope_json,'$.from.session_id')=? AND status IN ('acked','queued')",
        params![id,sid],|r|Ok((r.get(0)?,r.get(1)?))).optional()?.context("Only your own outstanding requests can be watched.")?;
    if conn.execute("INSERT OR IGNORE INTO watch_messages(question,watch_id,recipient,endpoint,sender) VALUES(?,?,?,?,?)",
        params![id,w.id,sid,host,sender])?!=1 {
        bail!("That request already has a follow-up.")
    }
    // A fast worker can answer while its requester is still setting up the group.
    let earlier:Option<(String,String)> = conn.query_row("SELECT status,envelope_json FROM inbox WHERE session_id=? AND json_extract(envelope_json,'$.correlation_id')=? AND json_extract(envelope_json,'$.from.node')=? AND json_extract(envelope_json,'$.from.session_id')=? ORDER BY rowid LIMIT 1",
        params![sid,id,host,sender],|r|Ok((r.get(0)?,r.get(1)?))).optional()?;
    if let Some((status, data)) = earlier {
        let env: AgentEnvelope = serde_json::from_str(&data)?;
        if status != "pending" || !group_message(conn, sid, &env)? {
            bail!(
                "A reply is already being handled separately. Check wisp_status before setting a follow-up."
            )
        }
        conn.execute(
            "UPDATE inbox SET status='grouped' WHERE msg_id=?",
            [env.msg_id],
        )?;
    }
    Ok(())
}

impl Store {
    pub fn watch(&self, id: &str) -> Result<Option<Watch>> {
        get(&self.lock_conn(), id)
    }
    pub fn active_watches(&self) -> Result<Vec<Watch>> {
        list(&self.lock_conn(), "active=1", [])
    }
    pub fn session_watches(&self, sid: &str) -> Result<Vec<Watch>> {
        list(
            &self.lock_conn(),
            "session_id=? ORDER BY active DESC,created DESC LIMIT 20",
            [sid],
        )
    }
    /// Active watches have an independent host quota. Bound the history
    /// loaded by the fleet view, even on long-lived installations.
    pub fn recent_watches(&self) -> Result<Vec<Watch>> {
        list(
            &self.lock_conn(),
            "active=1 OR id IN (SELECT id FROM watches WHERE active=0 ORDER BY created DESC LIMIT 24)
             ORDER BY active DESC,created DESC",
            [],
        )
    }
    pub fn task_watches(&self, thread: &str) -> Result<Vec<Watch>> {
        list(
            &self.lock_conn(),
            "thread_id=?1 AND (active=1 OR id IN
            (SELECT id FROM watches WHERE thread_id=?1 AND active=0 ORDER BY created DESC LIMIT 24))
            ORDER BY active DESC,created DESC",
            [thread],
        )
    }
    pub fn collected_replies(&self, id: &str) -> Result<u32> {
        Ok(self.lock_conn().query_row(
            "SELECT count(reply) FROM watch_messages WHERE watch_id=?",
            [id],
            |r| r.get(0),
        )?)
    }

    pub fn watch_replies(&self, id: &str) -> Result<Vec<AgentEnvelope>> {
        let conn = self.lock_conn();
        let mut stmt=conn.prepare_cached("SELECT i.envelope_json FROM watch_messages w JOIN inbox i ON i.msg_id=w.reply WHERE watch_id=? AND i.status='grouped' ORDER BY i.rowid")?;
        let rows = stmt.query_map([id], |r| r.get::<_, String>(0))?;
        rows.map(|r| Ok(serde_json::from_str(&r?)?)).collect()
    }

    pub fn insert_watch(&self, w: &Watch) -> Result<()> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let sid = &w.owner.session_id;
        let count: i64 = tx.query_row(
            "SELECT count(*) FROM watches WHERE session_id=? AND active=1",
            [sid],
            |r| r.get(0),
        )?;
        if count >= 8 {
            bail!("This agent already has eight active follow-ups. Cancel one first.")
        }
        tx.execute(
            "INSERT INTO watches(id,session_id,thread_id,active,created,data) VALUES(?,?,?,1,?,?)",
            params![
                w.id,
                sid,
                w.owner.thread_id,
                w.created_at_ms,
                serde_json::to_string(w)?
            ],
        )?;
        match &w.request.condition {
            Condition::Assignments { assignment_ids } => {
                for id in assignment_ids {
                    let a = assignments::get(&tx, id)?.context("Unknown assignment.")?;
                    if a.requester.session_id != *sid
                        || a.requester.generation != w.owner.generation
                        || a.worker.is_none()
                        || a.parent_id != w.parent_id
                    {
                        bail!("Select your own confirmed assignments.")
                    }
                    link(&tx, w, id)?;
                }
            }
            Condition::Reply { msg_id } => link(&tx, w, msg_id)?,
            _ => {}
        }
        tx.commit()?;
        Ok(())
    }

    /// Claim before entering a driver. Never treat a crash, cancellation or
    /// timeout after this point as permission to send the same prompt again.
    pub fn save_watch(&self, previous: &Watch, w: &Watch) -> Result<()> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if get(&tx, &w.id)?.as_ref() != Some(previous) || !previous.state.active() {
            bail!("Follow-up changed. Refresh its status.")
        }
        if w.state == WatchState::Sending {
            // The parent resumes under the original reservation, exactly as
            // when one of its child reports starts a regular inbox turn.
            if let Some(id) = &w.parent_id {
                let mut a =
                    assignments::get(&tx, id)?.context("Assignment no longer available.")?;
                if a.report.phase != Phase::Waiting
                    || a.worker.as_ref().is_none_or(|p| {
                        p.session_id != w.owner.session_id || p.generation != w.owner.generation
                    })
                {
                    bail!("The assignment is no longer waiting for these results.")
                }
                a.report.turn += 1;
                a.update(Phase::Running, String::new());
                assignments::write(&tx, &a, true, false)?;
            }
            let now = now_ms();
            tx.execute("DELETE FROM watch_turns WHERE at_ms<?", [now - 3_600_000])?;
            let count: i64 = tx.query_row(
                "SELECT count(*) FROM watch_turns WHERE session_id=?",
                [&w.owner.session_id],
                |r| r.get(0),
            )?;
            if count >= 12 {
                bail!("Follow-up limit reached (12 turns per hour).")
            }
            tx.execute(
                "INSERT INTO watch_turns VALUES(?,?)",
                params![w.owner.session_id, now],
            )?;
        }
        if !w.state.active() || w.state == WatchState::Sending {
            let status = match w.state {
                WatchState::Sending | WatchState::Unknown => "unknown",
                WatchState::Completed => "delivered",
                _ => "recorded",
            };
            tx.execute("UPDATE inbox SET status=? WHERE msg_id IN (SELECT reply FROM watch_messages WHERE watch_id=?) AND status IN ('grouped','unknown')",
                params![status,w.id])?;
            if !w.state.active() {
                tx.execute("DELETE FROM watch_messages WHERE watch_id=?", [&w.id])?;
            }
        }
        tx.execute(
            "UPDATE watches SET data=?,active=? WHERE id=?",
            params![serde_json::to_string(w)?, w.state.active(), w.id],
        )?;
        // Cancellation must neither replay held messages nor strand a
        // waiting coordinator with no more results to resume it.
        if matches!(w.state, WatchState::Cancelled | WatchState::Expired)
            && let Some(id) = &w.parent_id
            && let Some(mut a) = assignments::get(&tx, id)?
            && a.report.phase == Phase::Waiting
            && !assignments::waiting_for_result(&tx, id)?
        {
            a.update(
                Phase::Unknown,
                "Follow-up ended before this coordinator resumed. Inspect the collected reports."
                    .into(),
            );
            assignments::write(&tx, &a, true, true)?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn reconcile_watches(&self) -> Result<()> {
        for w in self.active_watches()? {
            if w.state == WatchState::Sending {
                let mut next = w.clone();
                next.state = WatchState::Unknown;
                next.problem = Some(
                    "Wisp restarted during delivery. Inspect the conversation before asking again."
                        .into(),
                );
                self.save_watch(&w, &next)?;
            }
        }
        Ok(())
    }
}
