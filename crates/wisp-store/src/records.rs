//! Append-only revisions. Every query is scoped *before* searching or
//! applying a cursor. Older wording remains available via explicit history.
use super::*;
use serde_json::{Value, json};
use wisp_proto::{
    ActorRef, is_safe_id, new_message_id,
    team::{Change, Entry, Kind, Read},
};

pub(super) const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS shared_entries(
    cursor INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, id TEXT NOT NULL,
    revision INTEGER NOT NULL, current INTEGER NOT NULL, kind TEXT NOT NULL,
    retired INTEGER NOT NULL, search_text TEXT NOT NULL,
    actor TEXT NOT NULL, request TEXT NOT NULL, change_json TEXT NOT NULL, data TEXT NOT NULL,
    UNIQUE(scope,id,revision), UNIQUE(scope,actor,request)
);
CREATE INDEX IF NOT EXISTS entries_current ON shared_entries(scope,current,cursor);
CREATE TABLE IF NOT EXISTS subscriptions(
    scope TEXT NOT NULL, actor TEXT NOT NULL, through INTEGER NOT NULL, PRIMARY KEY(scope,actor)
);";

fn entry(cursor: i64, data: String) -> Result<Entry> {
    let mut e: Entry = serde_json::from_str(&data)?;
    e.cursor = cursor;
    Ok(e)
}

fn latest(conn: &Connection, scope: &str, id: &str) -> Result<Entry> {
    let (cursor, data) = conn
        .query_row(
            "SELECT cursor,data FROM shared_entries WHERE scope=? AND id=? AND current=1",
            params![scope, id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?
        .context("No such entry in this scope.")?;
    entry(cursor, data)
}

fn actor(a: &ActorRef) -> Result<String> {
    Ok(serde_json::to_string(&(&a.node, &a.session_id))?)
}

fn end(conn: &Connection, scope: &str) -> Result<i64> {
    Ok(conn.query_row(
        "SELECT coalesce(max(cursor),0) FROM shared_entries WHERE scope=? AND current=1",
        [scope],
        |r| r.get(0),
    )?)
}

pub(super) fn insert(
    tx: &Connection,
    scope: &str,
    item: &Entry,
    request_id: &str,
    request: &str,
) -> Result<i64> {
    let search = format!(
        "{} {} {} {}",
        item.body,
        item.evidence,
        item.author.label,
        item.references.join(" ")
    )
    .to_lowercase();
    tx.execute("INSERT INTO shared_entries(scope,id,revision,current,kind,retired,search_text,actor,request,change_json,data)
        VALUES (?,?,?,1,?,?,?,?,?,?,?)",params![scope,item.id,i64::try_from(item.revision)?,serde_json::to_string(&item.kind)?,item.retired,
        search,actor(&item.author)?,request_id,request,serde_json::to_string(item)?])?;
    Ok(tx.last_insert_rowid())
}

impl Store {
    pub fn write_entry(
        &self,
        scope: &str,
        author: ActorRef,
        source_seq: Option<u64>,
        mut change: Change,
        operator: bool,
    ) -> Result<Entry> {
        change.body = change.body.trim().into();
        change.reason = change.reason.trim().into();
        if !is_safe_id(&change.request_id)
            || change.body.len() > 8192
            || change.reason.len() > 1024
            || change.evidence.len() > 2048
            || change.references.len() > 12
            || change.references.iter().any(|id| !is_safe_id(id))
            || (!change.retired && change.body.is_empty())
        {
            bail!(
                "Use a unique request ID, 1–8192 bytes of text and at most 12 session references."
            )
        }
        if change.expected_scope.as_deref().is_some_and(|s| s != scope) {
            bail!("The project or identity changed. Reopen its notes before writing.")
        }
        let key = actor(&author)?;
        let request = serde_json::to_string(&change)?;
        let mut conn = self.lock_conn();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let prior:Option<(i64,String,String)>=tx.query_row(
            "SELECT cursor,data,change_json FROM shared_entries WHERE scope=? AND actor=? AND request=?",
            params![scope,key,change.request_id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional()?;
        if let Some((cur, data, old)) = prior {
            if old != request {
                bail!("request_id already used for different text.")
            }
            return entry(cur, data);
        }
        if let Some(thread) = scope.strip_prefix("task:") {
            let frozen:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM sessions
                WHERE thread_id=? AND parent_session_id IS NULL AND state IN ('migrating','moved'))",
                [thread],|r|r.get(0))?;
            if frozen {
                bail!("This task is moving or moved. Reopen the task on its current host.")
            }
        }
        let (id, revision) = if let Some(id) = &change.id {
            let prior = latest(&tx, scope, id)?;
            if Some(prior.revision) != change.expected {
                bail!("This entry changed. Read the latest revision before editing.")
            }
            if change.reason.is_empty() {
                bail!("Explain why this entry is changing.")
            }
            if !operator
                && (prior.author.session_id.is_none()
                    || (prior.kind == Kind::Post && actor(&prior.author)? != key))
            {
                bail!(
                    "Reply with a correction instead of editing another author’s post or an operator’s note."
                )
            }
            if prior.kind != change.kind || prior.reply_to != change.reply_to {
                bail!("Keep the original entry kind and reply target.")
            }
            if change.retired {
                change.body = prior.body;
                change.evidence = prior.evidence;
                change.references = prior.references;
            }
            tx.execute(
                "UPDATE shared_entries SET current=0 WHERE scope=? AND id=? AND current=1",
                params![scope, id],
            )?;
            (id.clone(), prior.revision + 1)
        } else {
            if change.expected.is_some() || change.retired {
                bail!("Only an existing entry can be revised or retired.")
            }
            if let Some(parent) = &change.reply_to {
                if latest(&tx, scope, parent)?.retired {
                    bail!("That discussion was retired.")
                }
            }
            (format!("note_{}", new_message_id()), 1)
        };
        let mut item = Entry {
            id,
            revision,
            cursor: 0,
            kind: change.kind,
            body: change.body,
            evidence: change.evidence,
            reason: change.reason,
            retired: change.retired,
            reply_to: change.reply_to,
            references: change.references,
            author,
            source_seq,
            at_ms: now_ms(),
        };
        item.cursor = insert(&tx, scope, &item, &change.request_id, &request)?;
        tx.commit()?;
        Ok(item)
    }

    pub fn read_entries(&self, scope: &str, filter: &Read) -> Result<Value> {
        if filter.query.len() > 256 || filter.after.is_some() && filter.before.is_some() {
            bail!("Use a short search and at most one cursor.")
        }
        let conn = self.lock_conn();
        let limit = filter.limit.unwrap_or(12).clamp(1, 40);
        let kind = filter.kind.map(|k| serde_json::to_string(&k)).transpose()?;
        let query = filter.query.trim().to_lowercase();
        let order = if filter.after.is_some() {
            "ASC"
        } else {
            "DESC"
        };
        let mut stmt = conn.prepare_cached(&format!(
            "SELECT cursor,data FROM shared_entries WHERE scope=?1 AND
            ((?2 IS NULL AND current=1) OR id=?2) AND (?3 OR retired=0 OR ?2 IS NOT NULL) AND
            (?4 IS NULL OR kind=?4) AND (?5='' OR instr(search_text,?5)>0) AND
            cursor>?6 AND cursor<?7 ORDER BY cursor {order} LIMIT ?8"
        ))?;
        let mut rows = stmt.query(params![
            scope,
            filter.history,
            filter.include_retired,
            kind,
            query,
            filter.after.unwrap_or(0),
            filter.before.unwrap_or(i64::MAX),
            limit + 1
        ])?;
        let mut items = vec![];
        while let Some(r) = rows.next()? {
            items.push(entry(r.get(0)?, r.get(1)?)?);
        }
        let more = items.len() > limit as usize;
        items.truncate(limit as usize);
        let cursor = items.last().map(|r| r.cursor);
        Ok(
            json!({"scope":scope,"items":items,"latest":end(&conn,scope)?,"more":more,"cursor":cursor}),
        )
    }

    pub fn follow(
        &self,
        scope: &str,
        author: &ActorRef,
        enabled: bool,
        through: Option<i64>,
    ) -> Result<()> {
        let conn = self.lock_conn();
        let key = actor(author)?;
        if enabled {
            let Some(through) = through else {
                // A retried subscribe must not mark intervening posts read.
                // Only an explicit cursor can advance an existing follow.
                conn.execute(
                    "INSERT INTO subscriptions VALUES(?,?,?) ON CONFLICT(scope,actor) DO NOTHING",
                    params![scope, key, end(&conn, scope)?],
                )?;
                return Ok(());
            };
            if through != 0
                && !conn.query_row(
                    "SELECT EXISTS(SELECT 1 FROM shared_entries WHERE scope=? AND cursor=?)",
                    params![scope, through],
                    |r| r.get::<_, bool>(0),
                )?
            {
                bail!("Use a cursor from this board.")
            }
            conn.execute(
                "INSERT INTO subscriptions VALUES(?,?,?) ON CONFLICT(scope,actor)
                DO UPDATE SET through=max(through,excluded.through)",
                params![scope, key, through],
            )?;
        } else {
            conn.execute(
                "DELETE FROM subscriptions WHERE scope=? AND actor=?",
                params![scope, key],
            )?;
        }
        Ok(())
    }

    pub fn subscription(&self, scope: &str, author: &ActorRef) -> Result<Option<Value>> {
        let conn = self.lock_conn();
        let key = actor(author)?;
        let Some(through) = conn
            .query_row(
                "SELECT through FROM subscriptions WHERE scope=? AND actor=?",
                params![scope, key],
                |r| r.get::<_, i64>(0),
            )
            .optional()?
        else {
            return Ok(None);
        };
        let count:i64=conn.query_row("SELECT count(*) FROM shared_entries WHERE scope=? AND current=1 AND cursor>? AND actor!=?",
            params![scope,through,key],|r|r.get(0))?;
        Ok(Some(
            json!({"scope":scope,"through":through,"unread":count}),
        ))
    }
}
