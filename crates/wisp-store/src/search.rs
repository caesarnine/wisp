//! A rebuildable, host-local projection of visible conversation text. Never
//! index raw driver payloads, tool output, drafts, reasoning or child calls.
//! Catch up on demand, in bounded transactions, off the streaming write path.
use super::*;
use serde_json::{Value, json};
use wisp_proto::DeltaChannel;

pub(super) const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS message_cursor (
    session_id TEXT PRIMARY KEY REFERENCES sessions(session_id) ON DELETE CASCADE,
    last_seq INTEGER NOT NULL,
    assistant_seq INTEGER
);
CREATE TABLE IF NOT EXISTS message_text (
    id INTEGER PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    at_ms INTEGER NOT NULL,
    role TEXT NOT NULL,
    author TEXT,
    body TEXT NOT NULL,
    UNIQUE (session_id, seq)
);
CREATE INDEX IF NOT EXISTS message_time ON message_text(at_ms DESC,id DESC);
CREATE VIRTUAL TABLE IF NOT EXISTS message_fts USING fts5(
    body, content='message_text', content_rowid='id', tokenize='trigram'
);
CREATE TRIGGER IF NOT EXISTS message_insert AFTER INSERT ON message_text BEGIN
    INSERT INTO message_fts(rowid, body) VALUES(new.id, new.body);
END;
CREATE TRIGGER IF NOT EXISTS message_delete AFTER DELETE ON message_text BEGIN
    INSERT INTO message_fts(message_fts, rowid, body) VALUES('delete', old.id, old.body);
END;
CREATE TRIGGER IF NOT EXISTS message_update AFTER UPDATE OF body ON message_text BEGIN
    INSERT INTO message_fts(message_fts, rowid, body) VALUES('delete', old.id, old.body);
    INSERT INTO message_fts(rowid, body) VALUES(new.id, new.body);
END;
"#;

const PAGE: usize = 30;

struct Text {
    seq: i64,
    at: i64,
    role: &'static str,
    author: Option<String>,
    body: String,
}

impl Store {
    // Re-read the cursor under the lock. Concurrent searches can share indexing
    // progress, and a host that has since lost ownership contributes no hits.
    fn index_batch(&self, id: &str, until: i64) -> Result<bool> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction()?;
        let Some((mut last, mut assistant)) = tx.query_row(
            "SELECT coalesce(c.last_seq, 0), c.assistant_seq FROM sessions s
             LEFT JOIN message_cursor c USING(session_id) WHERE s.session_id=? AND s.state!='moved'",
            [id], |row| Ok((row.get::<_,i64>(0)?, row.get::<_,Option<i64>>(1)?))
        ).optional()? else {return Ok(false)};
        if last >= until {
            return Ok(false);
        }
        let mut texts: Vec<Text> = Vec::new();
        // Select just the data needed for grouping. A tool result can be very large.
        {
            let mut query = tx.prepare_cached(
                "SELECT seq, timestamp_ms, event_type,
                    CASE WHEN event_type IN ('message_delta','prompt_accepted','envelope_sent','envelope_received')
                         THEN payload_json END,
                    CASE WHEN event_type='tool_call_started'
                         THEN json_extract(payload_json, '$.parent_call_id')
                         WHEN event_type='session_state_changed' THEN json_extract(payload_json, '$.reason') END
                 FROM events WHERE session_id=? AND seq>? AND seq<=? ORDER BY seq LIMIT 512"
            )?;
            let mut rows = query.query(params![id, last, until])?;
            let mut size = 0;
            let start = last;
            while size < 512 * 1024 {
                let Some(row) = rows.next()? else { break };
                last = row.get(0)?;
                let at = row.get(1)?;
                if let Some(payload) = row.get::<_, Option<String>>(3)? {
                    size += payload.len();
                    let (role, author, body) = match serde_json::from_str::<EventKind>(&payload)? {
                        EventKind::MessageDelta {
                            parent_call_id: Some(_),
                            ..
                        } => continue,
                        EventKind::MessageDelta {
                            channel: DeltaChannel::Assistant,
                            text,
                            ..
                        } => {
                            let seq = *assistant.get_or_insert(last);
                            if let Some(current) = texts.last_mut().filter(|m| m.seq == seq) {
                                current.body.push_str(&text);
                            } else {
                                texts.push(Text {
                                    seq,
                                    at,
                                    role: "assistant",
                                    author: None,
                                    body: text,
                                });
                            }
                            continue;
                        }
                        EventKind::PromptAccepted { text, source, .. } => {
                            // An envelope is displayed once. Its injected prompt can
                            // also contain internal routing and materialization paths.
                            if text.starts_with("[Message from ") && text.contains("(msg_id: ") {
                                continue;
                            }
                            if source.label == "Wisp follow-up" {
                                // Only index the instructions and reason shown in the conversation.
                                // Never attribute an automatic reminder to a human.
                                let body = text.split_once('\n').map(|(_, s)| s).unwrap_or(&text);
                                let body = body
                                    .rsplit_once("\n[Follow-up details]\n")
                                    .or_else(|| body.split_once("\n{"))
                                    .map(|(s, _)| s)
                                    .unwrap_or(body);
                                ("follow_up", None, body.to_owned())
                            } else if source.session_id.is_some() {
                                ("received", source.session_id, text)
                            } else {
                                ("user", None, text)
                            }
                        }
                        EventKind::EnvelopeSent { envelope } => ("sent", None, envelope.body),
                        EventKind::EnvelopeReceived { envelope } => {
                            ("received", envelope.from.session_id, envelope.body)
                        }
                        _ => {
                            assistant = None;
                            continue;
                        }
                    };
                    assistant = None;
                    if !body.trim().is_empty() {
                        texts.push(Text {
                            seq: last,
                            at,
                            role,
                            author,
                            body,
                        });
                    }
                } else {
                    match row.get::<_, String>(2)?.as_str() {
                        "tool_call_started" if row.get::<_, Option<String>>(4)?.is_none() => {
                            assistant = None
                        }
                        "compaction_event" | "system_notice" | "artifact_published"
                        | "port_exposed" | "error" | "migration_note" | "rate_limit_notice" => {
                            assistant = None
                        }
                        "session_state_changed"
                            if row.get::<_, Option<String>>(4)?.as_deref()
                                == Some("daemon_restarted_mid_turn") =>
                        {
                            assistant = None
                        }
                        _ => {}
                    }
                }
            }
            if start == last {
                return Ok(false);
            }
        }
        {
            let mut insert = tx.prepare_cached(
                "INSERT INTO message_text(session_id,seq,at_ms,role,author,body)
                 VALUES(?,?,?,?,?,?) ON CONFLICT(session_id,seq)
                 DO UPDATE SET body=body || excluded.body",
            )?;
            for m in texts {
                insert.execute(params![id, m.seq, m.at, m.role, m.author, m.body])?;
            }
        }
        tx.execute(
            "INSERT INTO message_cursor VALUES(?,?,?) ON CONFLICT(session_id)
                    DO UPDATE SET last_seq=excluded.last_seq, assistant_seq=excluded.assistant_seq",
            params![id, last, assistant],
        )?;
        tx.commit()?;
        Ok(last < until)
    }

    pub fn search_messages(&self, query: &str, before: Option<(i64, i64)>) -> Result<Value> {
        self.search_visible(query, before, None, PAGE)
    }

    /// Page within the authorized task before applying the limit. Keep the
    /// browser's original pagination and text projection unchanged.
    pub fn search_visible(
        &self,
        query: &str,
        before: Option<(i64, i64)>,
        thread: Option<&str>,
        limit: usize,
    ) -> Result<Value> {
        let query = query.trim();
        if query.is_empty() || query.len() > 256 || query.contains('\0') {
            bail!("Enter up to 256 bytes of message text");
        }
        let pending = {
            let conn = self.lock_conn();
            let mut stmt=conn.prepare_cached(
                "SELECT s.session_id,s.last_seq FROM sessions s LEFT JOIN message_cursor c USING(session_id)
                 WHERE s.state!='moved' AND s.last_seq > coalesce(c.last_seq,0)
                 AND (?1 IS NULL OR s.thread_id=?1)"
            )?;
            stmt.query_map([thread], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?
        };
        for (id, until) in pending {
            while self.index_batch(&id, until)? {}
        }
        // Quoted FTS phrases are literal, even for source code and operators.
        // One- and two-character searches need a scan (no trigram yet).
        let indexed = query.chars().count() >= 3;
        let filter = if indexed {
            "JOIN message_fts f ON f.rowid=m.id AND message_fts MATCH ?3"
        } else {
            ""
        };
        let sql = format!(
            "SELECT m.id,m.session_id,m.seq,m.at_ms,m.role,m.author,m.body,
                    json_extract(e.payload_json,'$.envelope.msg_id')
             FROM message_text m JOIN sessions s ON s.session_id=m.session_id {filter}
             LEFT JOIN events e ON m.role IN ('sent','received')
                 AND e.session_id=m.session_id AND e.seq=m.seq
             WHERE s.state!='moved' AND (m.at_ms,m.id)<(?1,?2) AND (?4 IS NULL OR s.thread_id=?4)
             ORDER BY m.at_ms DESC,m.id DESC"
        );
        let (time, id) = before.unwrap_or((i64::MAX, i64::MAX));
        let conn = self.lock_conn();
        let mut stmt = conn.prepare_cached(&sql)?;
        stmt.raw_bind_parameter(1, time)?;
        stmt.raw_bind_parameter(2, id)?;
        stmt.raw_bind_parameter(4, thread)?;
        if indexed {
            stmt.raw_bind_parameter(3, format!("\"{}\"", query.replace('"', "\"\"")))?
        }
        let mut rows = stmt.raw_query();
        let term = query.to_lowercase();
        let mut items = Vec::new();
        let mut cursor = None;
        while let Some(r) = rows.next()? {
            let text = r.get::<_, String>(6)?;
            let Some(excerpt) = excerpt(&text, &term) else {
                continue;
            };
            if items.len() == limit.clamp(1, PAGE) {
                return Ok(json!({"items":items,"before":cursor}));
            }
            let at_ms = r.get::<_, i64>(3)?;
            cursor = Some((at_ms, r.get::<_, i64>(0)?));
            items.push(json!({
                "session_id":r.get::<_,String>(1)?, "seq":r.get::<_,i64>(2)?,
                "at_ms":at_ms, "role":r.get::<_,String>(4)?,
                "author":r.get::<_,Option<String>>(5)?, "excerpt":excerpt, "msg_id":r.get::<_,Option<String>>(7)?
            }));
        }
        Ok(json!({"items":items}))
    }

    /// Bounded, chronological excerpts from the same visible text as search.
    /// Raw timelines include credentials, reasoning, and tool payloads.
    pub fn visible_history(
        &self,
        session: &str,
        thread: Option<&str>,
        before: Option<u64>,
        limit: usize,
    ) -> Result<Value> {
        let limit = limit.clamp(1, 20);
        let until: i64 = self.lock_conn().query_row(
            "SELECT last_seq FROM sessions WHERE session_id=?1 AND state NOT IN ('moved','migrating')
             AND (?2 IS NULL OR thread_id=?2)",params![session,thread],|r|r.get(0))
            .optional()?.context("Session unavailable in this scope")?;
        while self.index_batch(session, until)? {}
        let conn = self.lock_conn();
        let mut stmt = conn.prepare_cached(
            "SELECT m.seq,m.at_ms,m.role,m.author,substr(m.body,1,1200),length(m.body)>1200,
             json_extract(e.payload_json,'$.envelope.msg_id'), json_extract(e.payload_json,'$.envelope.correlation_id')
             FROM message_text m JOIN sessions s USING(session_id)
             LEFT JOIN events e ON m.role IN ('sent','received') AND e.session_id=m.session_id AND e.seq=m.seq
             WHERE s.state NOT IN ('moved','migrating') AND m.session_id=?1 AND m.seq<?2
             ORDER BY m.seq DESC LIMIT ?3",
        )?;
        let cursor = before
            .and_then(|v| i64::try_from(v).ok())
            .unwrap_or(i64::MAX);
        let mut items = stmt.query_map(params![session,cursor,limit as i64+1],|r|Ok(json!({
            "seq":r.get::<_,i64>(0)?,"at_ms":r.get::<_,i64>(1)?,"role":r.get::<_,String>(2)?,
            "author":r.get::<_,Option<String>>(3)?,"text":r.get::<_,String>(4)?,"truncated":r.get::<_,bool>(5)?,
            "msg_id":r.get::<_,Option<String>>(6)?,"correlation_id":r.get::<_,Option<String>>(7)?
        })))?.collect::<rusqlite::Result<Vec<_>>>()?;
        let more = items.len() > limit;
        items.truncate(limit);
        items.reverse();
        Ok(
            json!({"session_id":session,"items":items,"before":more.then(||items[0]["seq"].clone())}),
        )
    }
}

fn excerpt(text: &str, term: &str) -> Option<String> {
    let lower = text.to_lowercase();
    let at = lower.find(term)?;
    // Case folding can change byte offsets. Always slice the original using
    // character boundaries, including around emoji and non-Latin scripts.
    let take = term.chars().count() + 176;
    if text.chars().nth(take).is_none() {
        return Some(text.to_owned());
    }
    // Leave a short lead-in. Avoid cutting off the first few characters
    // of an otherwise complete sentence and keep the entire match intact.
    let mut skip = 0;
    let mut prefix = 0;
    for c in text.chars() {
        prefix += c.to_lowercase().map(char::len_utf8).sum::<usize>();
        if prefix > at {
            break;
        }
        skip += 1usize;
    }
    skip = skip.saturating_sub(72);
    if skip < 24 {
        skip = 0;
    }
    let mut chars = text.chars().skip(skip);
    let mut result = String::new();
    if skip > 0 {
        result.push('…')
    }
    result.extend(chars.by_ref().take(take));
    if chars.next().is_some() {
        result.push('…')
    }
    Some(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use wisp_proto::{ActorRef, PromptMode};
    fn session(store: &Store) -> Result<String> {
        Ok(store
            .create_session(
                "Billing".into(),
                None,
                "mock".into(),
                WorkspaceSpec {
                    path: "/tmp/sample".into(),
                    repo_url: None,
                },
                SessionPolicy::default(),
                None,
            )?
            .0
            .session_id)
    }
    fn delta(text: &str) -> EventKind {
        EventKind::MessageDelta {
            turn_id: "t".into(),
            channel: DeltaChannel::Assistant,
            text: text.into(),
            parent_call_id: None,
        }
    }
    fn prompt(text: &str) -> EventKind {
        EventKind::PromptAccepted {
            source: ActorRef {
                node: "local".into(),
                session_id: None,
                label: "web".into(),
            },
            text: text.into(),
            mode: PromptMode::FollowUp,
            attachments: vec![],
        }
    }
    #[test]
    fn search_coalesces_streams_and_is_literal_and_incremental() -> Result<()> {
        let store = Store::open_in_memory()?;
        let sid = session(&store)?;
        let (anchor, _) =
            store.append_event(&sid, delta("The 🧾 for"), Some(json!("raw needle")))?;
        store.search_messages("for", None)?;
        store.append_event(&sid, delta("matter uses \"UTC\" 100% 🗓 明日"), None)?;
        for q in ["FORmatter", "\"UTC\"", "100%", "🗓", "明日"] {
            let items = store.search_messages(q, None)?["items"].clone();
            assert_eq!(items[0]["seq"], anchor.seq, "{q} {items}");
            assert_eq!(
                items[0]["excerpt"],
                "The 🧾 formatter uses \"UTC\" 100% 🗓 明日"
            );
        }
        store.append_event(
            &sid,
            EventKind::MessageDelta {
                turn_id: "t".into(),
                channel: DeltaChannel::Reasoning,
                text: "needle".into(),
                parent_call_id: None,
            },
            None,
        )?;
        store.append_event(
            &sid,
            EventKind::MessageDelta {
                turn_id: "t".into(),
                channel: DeltaChannel::Assistant,
                text: "needle".into(),
                parent_call_id: Some("child".into()),
            },
            None,
        )?;
        store.append_event(
            &sid,
            EventKind::ToolCallOutput {
                call_id: "tool".into(),
                output: json!("needle"),
                is_error: false,
                parent_call_id: None,
            },
            None,
        )?;
        store.append_event(
            &sid,
            prompt("[Message from example (msg_id: id)]\nneedle"),
            None,
        )?;
        for q in ["needle", "UTC OR example", "%_"] {
            assert_eq!(store.search_messages(q, None)?["items"], json!([]));
        }
        store.append_event(&sid, prompt("follow up on the formatter"), None)?;
        assert_eq!(
            store.search_messages("formatter", None)?["items"][0]["role"],
            "user"
        );
        store.delete_session(&sid)?;
        assert_eq!(
            store.search_messages("formatter", None)?["items"],
            json!([])
        );
        let remain: i64 =
            store
                .lock_conn()
                .query_row("SELECT count(*) FROM message_text", [], |r| r.get(0))?;
        assert_eq!(remain, 0);
        Ok(())
    }
    #[test]
    fn excerpts_include_short_sentences_and_non_ascii_matches() {
        let short = "The formatter now uses UTC for calendar dates. Both checks show March 1. The fix and test are ready for review.";
        assert_eq!(excerpt(short, "march 1").as_deref(), Some(short));
        let wide = format!("{}⚑ March 1 {}", "İ".repeat(500), "明".repeat(400));
        let result = excerpt(&wide, "march 1").unwrap();
        assert!(result.contains("⚑ March 1"));
        assert!(result.starts_with('…') && result.ends_with('…'));
    }
    #[test]
    fn search_pages_exclude_old_owners_even_after_indexing() -> Result<()> {
        let store = Store::open_in_memory()?;
        let old = session(&store)?;
        let sid = session(&store)?;
        for i in 0..PAGE + 2 {
            store.append_event(&sid, prompt(&format!("request {i}")), None)?;
        }
        store.append_event(&old, prompt("request old"), None)?;
        let page = store.search_messages("request", None)?;
        assert_eq!(page["items"].as_array().unwrap().len(), PAGE);
        let before = serde_json::from_value(page["before"].clone())?;
        let older = store.search_messages("request", Some(before))?;
        assert_eq!(older["items"].as_array().unwrap().len(), 3);
        assert_ne!(page["items"][PAGE - 1]["seq"], older["items"][0]["seq"]);
        store.lock_conn().execute(
            "UPDATE sessions SET state='moved' WHERE session_id=?",
            [old],
        )?;
        assert_eq!(
            store.search_messages("request old", None)?["items"],
            json!([])
        );
        Ok(())
    }
}
