use anyhow::{Context, Result, anyhow, bail};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use std::path::Path;
use std::sync::{Mutex, MutexGuard};
use wisp_proto::{
    AgentEnvelope, ApprovalDecision, ApprovalId, DriverDescriptor, EndpointId, EventKind,
    EventRecord, InteractivePromptKind, MessageId, MigrationAck, MigrationBundle, PeerInfo,
    PeerRole, PendingApproval, PlanSummary, SessionId, SessionPolicy, SessionState, SessionSummary,
    ThreadId, TokenUsage, UserSettings, WorkspaceSpec, new_session_id, new_thread_id,
    normalize_config_value, now_ms,
};

mod assignments;
mod continuity;
mod exchanges;
mod records;
mod search;
mod watches;

const SCHEMA_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS sessions (
    session_id          TEXT PRIMARY KEY,
    thread_id           TEXT NOT NULL,
    title               TEXT NOT NULL,
    generation          INTEGER NOT NULL DEFAULT 1,
    driver              TEXT NOT NULL,
    native_session_id   TEXT,
    model               TEXT,
    effort              TEXT,
    workspace_path      TEXT NOT NULL,
    repo_url            TEXT,
    state               TEXT NOT NULL,
    moved_to_endpoint   TEXT,
    policy_json         TEXT NOT NULL,
    last_seq            INTEGER NOT NULL DEFAULT 0,
    updated_at_ms       INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
    session_id      TEXT NOT NULL,
    seq             INTEGER NOT NULL,
    generation      INTEGER NOT NULL,
    thread_id       TEXT NOT NULL,
    timestamp_ms    INTEGER NOT NULL,
    event_type      TEXT NOT NULL,
    payload_json    TEXT NOT NULL,
    raw_json        TEXT,
    PRIMARY KEY (session_id, seq)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_events_thread ON events (thread_id, timestamp_ms);
CREATE INDEX IF NOT EXISTS idx_notices ON events (timestamp_ms DESC) WHERE event_type='system_notice';

CREATE TABLE IF NOT EXISTS inbox (
    msg_id          TEXT PRIMARY KEY,
    session_id      TEXT NOT NULL,
    thread_id       TEXT NOT NULL,
    envelope_json   TEXT NOT NULL,
    status          TEXT NOT NULL,
    received_at_ms  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_inbox_pending ON inbox (session_id, status, received_at_ms);
CREATE INDEX IF NOT EXISTS idx_inbox_thread_time ON inbox(thread_id,received_at_ms);
CREATE TABLE IF NOT EXISTS opening_messages (
    session_id      TEXT PRIMARY KEY REFERENCES sessions(session_id) ON DELETE CASCADE,
    sender          TEXT NOT NULL,
    node            TEXT NOT NULL,
    msg_id          TEXT NOT NULL,
    body            TEXT NOT NULL,
    expires_at_ms   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_operator_prompts ON events(thread_id,timestamp_ms DESC) WHERE event_type='prompt_accepted';

CREATE TABLE IF NOT EXISTS outbox (
    msg_id          TEXT PRIMARY KEY,
    target_endpoint TEXT NOT NULL,
    target_session  TEXT,
    envelope_json   TEXT NOT NULL,
    status          TEXT NOT NULL,
    attempts        INTEGER NOT NULL DEFAULT 0,
    next_retry_ms   INTEGER NOT NULL,
    expires_at_ms   INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_inbox_replies ON inbox(session_id, json_extract(envelope_json,'$.correlation_id'));
CREATE INDEX IF NOT EXISTS idx_exchange ON events(session_id,json_extract(payload_json,'$.envelope.msg_id'))
    WHERE event_type IN ('envelope_sent','envelope_received');
CREATE INDEX IF NOT EXISTS idx_exchange_replies ON events(session_id,json_extract(payload_json,'$.envelope.correlation_id'))
    WHERE event_type IN ('envelope_sent','envelope_received');

CREATE TABLE IF NOT EXISTS approvals (
    approval_id       TEXT PRIMARY KEY,
    session_id        TEXT NOT NULL,
    vendor_request_id TEXT NOT NULL,
    tool              TEXT NOT NULL,
    summary           TEXT NOT NULL,
    args_json         TEXT NOT NULL,
    event_seq         INTEGER NOT NULL,
    status            TEXT NOT NULL,
    decision_json     TEXT,
    resolved_by       TEXT,
    created_at_ms     INTEGER NOT NULL,
    resolved_at_ms    INTEGER
);
CREATE INDEX IF NOT EXISTS idx_approvals_session_status ON approvals (session_id, status);

CREATE TABLE IF NOT EXISTS peers (
    endpoint_id       TEXT PRIMARY KEY,
    label             TEXT NOT NULL,
    role              TEXT NOT NULL,
    addr_json         TEXT,
    capabilities_json TEXT,
    last_seen_ms      INTEGER
);

CREATE TABLE IF NOT EXISTS session_directory (
    session_id      TEXT PRIMARY KEY,
    owner_endpoint  TEXT NOT NULL,
    generation      INTEGER NOT NULL,
    thread_id       TEXT NOT NULL,
    driver          TEXT NOT NULL,
    state           TEXT NOT NULL,
    summary_json    TEXT,
    updated_at_ms   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS kv_settings (
    key             TEXT PRIMARY KEY,
    value_json      TEXT NOT NULL
);
"#;

#[derive(Debug, Clone)]
pub struct OutboxEntry {
    pub msg_id: MessageId,
    pub target_endpoint: EndpointId,
    pub target_session: Option<SessionId>,
    pub envelope: AgentEnvelope,
    pub attempts: u32,
    pub expires_at_ms: i64,
}

#[derive(Debug, Clone)]
pub struct SessionRow {
    pub summary: SessionSummary,
    pub policy: SessionPolicy,
}

#[derive(Debug, Clone)]
pub struct ResolvedApprovalResult {
    pub approval_id: ApprovalId,
    pub session_id: SessionId,
    pub vendor_request_id: String,
    pub event: EventRecord,
    pub summary: SessionSummary,
}

#[derive(Debug)]
pub enum ApprovalResolveOutcome {
    Resolved(ResolvedApprovalResult),
    AlreadyResolved,
    NotFound,
}

/// Durable SQLite WAL store for a single wisp node.
pub struct Store {
    conn: Mutex<Connection>,
}

impl Store {
    pub fn open(path: &Path) -> Result<Self> {
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)
                    .with_context(|| format!("creating store directory {}", parent.display()))?;
            }
        }
        let conn = Connection::open(path)
            .with_context(|| format!("opening sqlite database at {}", path.display()))?;
        Self::init(conn)
    }

    pub fn open_in_memory() -> Result<Self> {
        let conn = Connection::open_in_memory().context("opening in-memory sqlite database")?;
        Self::init(conn)
    }

    fn init(conn: Connection) -> Result<Self> {
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA foreign_keys = ON;
             PRAGMA busy_timeout = 5000;",
        )
        .context("configuring sqlite pragmas")?;
        conn.execute_batch(SCHEMA_SQL)
            .context("applying wisp sqlite schema")?;
        conn.execute_batch(search::SCHEMA)
            .context("creating conversation index")?;
        conn.execute_batch(assignments::SCHEMA)
            .context("creating assignment ledger")?;
        conn.execute_batch(watches::SCHEMA)
            .context("creating follow-up ledger")?;
        conn.execute_batch(records::SCHEMA)
            .context("creating shared notes")?;
        // Idempotent upgrades for existing SQLite files.
        let _ = conn.execute("ALTER TABLE peers ADD COLUMN addr_json TEXT", []);
        let _ = conn.execute(
            "ALTER TABLE session_directory ADD COLUMN summary_json TEXT",
            [],
        );
        let _ = conn.execute("ALTER TABLE sessions ADD COLUMN model TEXT", []);
        let _ = conn.execute("ALTER TABLE sessions ADD COLUMN effort TEXT", []);
        let _ = conn.execute("ALTER TABLE sessions ADD COLUMN permission_mode TEXT", []);
        let _ = conn.execute("ALTER TABLE sessions ADD COLUMN parent_session_id TEXT", []);
        let _ = conn.execute("ALTER TABLE sessions ADD COLUMN archived_at_ms INTEGER", []);
        let _ = conn.execute("ALTER TABLE sessions ADD COLUMN last_summary TEXT", []);
        let _ = conn.execute(
            "ALTER TABLE sessions ADD COLUMN turn_started_at_ms INTEGER",
            [],
        );
        let _ = conn.execute("ALTER TABLE sessions ADD COLUMN context_tokens INTEGER", []);
        let _ = conn.execute("ALTER TABLE sessions ADD COLUMN context_window INTEGER", []);
        let _ = conn.execute("ALTER TABLE sessions ADD COLUMN total_cost_usd REAL", []);
        let _ = conn.execute("ALTER TABLE sessions ADD COLUMN plan_summary_json TEXT", []);
        let _ = conn.execute("ALTER TABLE approvals ADD COLUMN prompt_kind_json TEXT", []);
        // Older forks recorded their source only in the first event. Restore
        // the explicit relationship within that thread, without guessing
        // from names or paths, and never replace an existing parent.
        let restored: bool = conn.query_row(
            "SELECT EXISTS (SELECT 1 FROM kv_settings WHERE key='migration:fork-parents-v1')",
            [],
            |row| row.get(0),
        )?;
        if !restored {
            conn.execute_batch(
                "BEGIN IMMEDIATE;
                 UPDATE sessions AS child SET parent_session_id = parent.session_id
                 FROM events AS created JOIN sessions AS parent ON parent.session_id =
                    CASE WHEN json_valid(created.payload_json)
                         THEN json_extract(created.payload_json, '$.forked_from') END
                 WHERE child.parent_session_id IS NULL
                   AND created.session_id=child.session_id AND created.seq=1
                   AND created.event_type='session_created'
                   AND parent.thread_id=child.thread_id AND parent.session_id != child.session_id;
                 INSERT OR IGNORE INTO kv_settings(key,value_json) VALUES('migration:fork-parents-v1','true');
                 COMMIT;",
            ).context("restoring explicit fork relationships")?;
        }
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    fn lock_conn(&self) -> MutexGuard<'_, Connection> {
        self.conn.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn update_session_telemetry(
        &self,
        session_id: &str,
        usage: &TokenUsage,
        add_cost: bool,
    ) -> Result<Option<SessionSummary>> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let ts = now_ms();
        let ctx_tokens = usage.context_tokens.map(|v| v as i64);
        let ctx_window = usage.context_window.map(|v| v as i64);
        let cost_delta = if add_cost { usage.cost_usd } else { None };
        let changed = tx.execute(
            "UPDATE sessions
             SET context_tokens = COALESCE(?1, context_tokens),
                 context_window = COALESCE(?2, context_window),
                 total_cost_usd = CASE
                     WHEN ?3 IS NOT NULL THEN COALESCE(total_cost_usd, 0.0) + ?3
                     ELSE total_cost_usd
                 END,
                 updated_at_ms = ?4
             WHERE session_id = ?5",
            params![ctx_tokens, ctx_window, cost_delta, ts, session_id],
        )?;
        if changed == 0 {
            return Ok(None);
        }
        let summary = fetch_summary_tx(&tx, session_id)?;
        tx.commit()?;
        Ok(summary)
    }

    pub fn update_session_plan(
        &self,
        session_id: &str,
        plan_summary: Option<&PlanSummary>,
    ) -> Result<Option<SessionSummary>> {
        let json = plan_summary.map(serde_json::to_string).transpose()?;
        let mut conn = self.lock_conn();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let ts = now_ms();
        let changed = tx.execute(
            "UPDATE sessions SET plan_summary_json = ?1, updated_at_ms = ?2 WHERE session_id = ?3",
            params![json, ts, session_id],
        )?;
        if changed == 0 {
            return Ok(None);
        }
        let summary = fetch_summary_tx(&tx, session_id)?;
        tx.commit()?;
        Ok(summary)
    }

    /// Read/write versioned work records in the same WAL as the session data.
    pub fn work_value<T: serde::de::DeserializeOwned>(&self, key: &str) -> Result<Option<T>> {
        let v: Option<String> = self
            .lock_conn()
            .query_row(
                "SELECT value_json FROM kv_settings WHERE key=?1",
                [key],
                |r| r.get(0),
            )
            .optional()?;
        Ok(v.map(|s| serde_json::from_str(&s)).transpose()?)
    }

    /// Change a task and its directory entry as a single transaction. If
    /// either revision is stale, neither change becomes visible.
    pub fn edit_work_with_task<T, F>(&self, key: &str, thread: &str, edit: F) -> Result<T>
    where
        T: Default + serde::Serialize + serde::de::DeserializeOwned,
        F: FnOnce(&mut T, &mut wisp_proto::work::Task) -> Result<()>,
    {
        let mut conn = self.lock_conn();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let value = Self::edit_work_tx(&tx, key, |value| {
            Self::edit_work_tx(&tx, &format!("task:{thread}"), |task| edit(value, task))?;
            Ok(())
        })?;
        tx.commit()?;
        Ok(value)
    }

    /// Publish a Manager's project, identity, default conversation and
    /// initial brief together. A stale edit leaves all three records alone.
    pub fn edit_manager<F>(&self, thread: &str, edit: F) -> Result<()>
    where
        F: FnOnce(
            &mut wisp_proto::team::Directory,
            &mut wisp_proto::work::Projects,
            &mut wisp_proto::work::Task,
        ) -> Result<()>,
    {
        let mut conn = self.lock_conn();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        Self::edit_work_tx(&tx, "agent_directory", |directory| {
            Self::edit_work_tx(&tx, "project_catalog", |projects| {
                Self::edit_work_tx(&tx, &format!("task:{thread}"), |task| {
                    edit(directory, projects, task)
                })?;
                Ok(())
            })?;
            Ok(())
        })?;
        tx.commit()?;
        Ok(())
    }

    pub fn edit_work<T, F>(&self, key: &str, edit: F) -> Result<T>
    where
        T: Default + serde::Serialize + serde::de::DeserializeOwned,
        F: FnOnce(&mut T) -> Result<()>,
    {
        let mut conn = self.lock_conn();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let value = Self::edit_work_tx(&tx, key, edit)?;
        tx.commit()?;
        Ok(value)
    }

    fn edit_work_tx<T, F>(tx: &rusqlite::Transaction<'_>, key: &str, edit: F) -> Result<T>
    where
        T: Default + serde::Serialize + serde::de::DeserializeOwned,
        F: FnOnce(&mut T) -> Result<()>,
    {
        let prev: Option<String> = tx
            .query_row(
                "SELECT value_json FROM kv_settings WHERE key=?1",
                [key],
                |r| r.get(0),
            )
            .optional()?;
        let mut value = prev
            .map(|s| serde_json::from_str(&s))
            .transpose()?
            .unwrap_or_default();
        edit(&mut value)?;
        tx.execute(
            "INSERT OR REPLACE INTO kv_settings(key,value_json) VALUES(?1,?2)",
            params![key, serde_json::to_string(&value)?],
        )?;
        Ok(value)
    }

    pub fn get_settings(&self) -> Result<UserSettings> {
        let conn = self.lock_conn();
        let raw: Option<String> = conn
            .query_row(
                "SELECT value_json FROM kv_settings WHERE key = 'user_settings'",
                [],
                |r| r.get(0),
            )
            .optional()?;
        match raw {
            Some(s) => Ok(serde_json::from_str(&s).unwrap_or_default()),
            None => Ok(UserSettings::default()),
        }
    }

    pub fn save_settings(&self, settings: &UserSettings) -> Result<UserSettings> {
        let mut clean = settings.clone();
        clean.default_permission_mode = normalize_config_value(Some(clean.default_permission_mode))
            .unwrap_or_else(|| "auto".into());
        let json = serde_json::to_string(&clean)?;
        let conn = self.lock_conn();
        conn.execute(
            "INSERT INTO kv_settings (key, value_json) VALUES ('user_settings', ?1)
             ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json",
            params![json],
        )?;
        Ok(clean)
    }

    pub fn set_archived(&self, session_id: &str, archived: bool) -> Result<SessionSummary> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let ts = now_ms();
        if archived
            && tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM approvals WHERE session_id=?1 AND status='pending')",
                [session_id],
                |r| r.get::<_, bool>(0),
            )?
        {
            bail!("Resolve pending decisions before archiving this session");
        }
        let arch_val: Option<i64> = if archived { Some(ts) } else { None };
        let changed = tx.execute(
            "UPDATE sessions SET archived_at_ms = ?1, updated_at_ms = ?2 WHERE session_id = ?3 AND state NOT IN ('migrating','moved')",
            params![arch_val, ts, session_id],
        )?;
        if changed == 0 {
            bail!("session '{session_id}' not found");
        }
        let row = fetch_session_row_tx(&tx, session_id)?
            .ok_or_else(|| anyhow!("session '{session_id}' not found"))?;
        tx.commit()?;
        Ok(row.summary)
    }

    pub fn set_last_summary(
        &self,
        session_id: &str,
        summary_text: Option<&str>,
    ) -> Result<Option<SessionSummary>> {
        let clean = summary_text
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .map(|s| s.chars().take(200).collect::<String>());
        let mut conn = self.lock_conn();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let changed = tx.execute(
            "UPDATE sessions SET last_summary = ?1 WHERE session_id = ?2",
            params![clean, session_id],
        )?;
        if changed == 0 {
            return Ok(None);
        }
        let sum = fetch_summary_tx(&tx, session_id)?;
        tx.commit()?;
        Ok(sum)
    }

    pub fn rename_session(&self, session_id: &str, new_title: &str) -> Result<SessionSummary> {
        let title = new_title.trim();
        if title.is_empty() {
            bail!("session title cannot be empty");
        }
        let mut conn = self.lock_conn();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let ts = now_ms();
        let changed = tx.execute(
            "UPDATE sessions SET title = ?1, updated_at_ms = ?2 WHERE session_id = ?3 AND state NOT IN ('migrating','moved')",
            params![title, ts, session_id],
        )?;
        if changed == 0 {
            bail!("session '{session_id}' not found");
        }
        let row = fetch_session_row_tx(&tx, session_id)?
            .ok_or_else(|| anyhow!("session '{session_id}' not found"))?;
        tx.commit()?;
        Ok(row.summary)
    }

    pub fn update_session_config(
        &self,
        session_id: &str,
        model_patch: Option<Option<String>>,
        effort_patch: Option<Option<String>>,
        permission_mode_patch: Option<Option<String>>,
    ) -> Result<(EventRecord, SessionSummary)> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;

        let existing = fetch_session_row_tx(&tx, session_id)?
            .ok_or_else(|| anyhow!("session '{session_id}' not found"))?;
        if existing.summary.state == SessionState::Moved {
            bail!("session {session_id} has moved to another node (read-only tombstone)");
        }

        let new_model = match model_patch {
            Some(m) => normalize_config_value(m),
            None => existing.summary.model.clone(),
        };
        let new_effort = match effort_patch {
            Some(e) => normalize_config_value(e),
            None => existing.summary.effort.clone(),
        };
        let new_permission_mode = match permission_mode_patch {
            Some(p) => normalize_config_value(p),
            None => existing.summary.permission_mode.clone(),
        };

        let ts = now_ms();
        tx.execute(
            "UPDATE sessions SET model = ?1, effort = ?2, permission_mode = ?3, updated_at_ms = ?4 WHERE session_id = ?5",
            params![new_model, new_effort, new_permission_mode, ts, session_id],
        )?;

        let res = append_event_tx(
            &tx,
            session_id,
            EventKind::SessionConfigUpdated {
                model: new_model,
                effort: new_effort,
                permission_mode: new_permission_mode,
            },
            None,
        )?;
        tx.commit()?;
        Ok(res)
    }

    pub fn delete_session(&self, session_id: &str) -> Result<bool> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        assignments::ensure_settled(&tx, session_id)?;
        continuity::unlink(&tx, session_id)?;
        let deleted = tx.execute(
            "DELETE FROM sessions WHERE session_id = ?1",
            params![session_id],
        )?;
        let dir_deleted = tx.execute(
            "DELETE FROM session_directory WHERE session_id = ?1",
            params![session_id],
        )?;
        tx.commit()?;
        Ok(deleted > 0 || dir_deleted > 0)
    }

    pub fn create_session(
        &self,
        title: String,
        thread_id: Option<ThreadId>,
        driver: String,
        workspace: WorkspaceSpec,
        policy: SessionPolicy,
        forked_from: Option<SessionId>,
    ) -> Result<(SessionSummary, EventRecord)> {
        self.create_session_with_config(
            title,
            thread_id,
            driver,
            None,
            None,
            None,
            workspace,
            policy,
            forked_from,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn create_session_with_config(
        &self,
        title: String,
        thread_id: Option<ThreadId>,
        driver: String,
        model: Option<String>,
        effort: Option<String>,
        permission_mode: Option<String>,
        workspace: WorkspaceSpec,
        policy: SessionPolicy,
        forked_from: Option<SessionId>,
    ) -> Result<(SessionSummary, EventRecord)> {
        self.create_session_with_parent(
            title,
            thread_id,
            driver,
            model,
            effort,
            permission_mode,
            workspace,
            policy,
            forked_from,
            None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn create_session_with_parent(
        &self,
        title: String,
        thread_id: Option<ThreadId>,
        driver: String,
        model: Option<String>,
        effort: Option<String>,
        permission_mode: Option<String>,
        workspace: WorkspaceSpec,
        mut policy: SessionPolicy,
        forked_from: Option<SessionId>,
        parent_session_id: Option<SessionId>,
    ) -> Result<(SessionSummary, EventRecord)> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;

        let session_id = new_session_id();
        let thread_id = thread_id.unwrap_or_else(new_thread_id);
        let ts = now_ms();
        // Keep the one-time exception out of the timeline, saved policy,
        // forks and migration snapshots.
        let opening = policy.opening_message.take();
        let policy_json = serde_json::to_string(&policy)?;
        let model = normalize_config_value(model);
        let effort = normalize_config_value(effort);
        let permission_mode = normalize_config_value(permission_mode);

        tx.execute(
            "INSERT INTO sessions (
                session_id, thread_id, title, generation, driver, native_session_id, model, effort, permission_mode,
                workspace_path, repo_url, state, moved_to_endpoint, policy_json, last_seq, updated_at_ms,
                parent_session_id, archived_at_ms, last_summary, turn_started_at_ms
             ) VALUES (?1, ?2, ?3, 1, ?4, NULL, ?5, ?6, ?7, ?8, ?9, 'cold', NULL, ?10, 1, ?11, ?12, NULL, NULL, NULL)",
            params![
                session_id,
                thread_id,
                title,
                driver,
                model,
                effort,
                permission_mode,
                workspace.path,
                workspace.repo_url,
                policy_json,
                ts,
                parent_session_id,
            ],
        )?;

        if let Some(m) = opening {
            if !policy.replies_only
                || m.body.trim().is_empty()
                || m.body.len() > 256 * 1024
                || !wisp_proto::is_safe_id(&m.msg_id)
                || !wisp_proto::is_safe_id(&m.sender)
                || !wisp_proto::is_safe_id(&m.node)
            {
                bail!("Invalid opening message for a restricted agent.")
            }
            tx.execute(
                "INSERT INTO opening_messages(session_id,sender,node,msg_id,body,expires_at_ms)
                VALUES(?,?,?,?,?,?)",
                params![session_id, m.sender, m.node, m.msg_id, m.body, ts + 300_000],
            )?;
        }

        let kind = EventKind::SessionCreated {
            title: title.clone(),
            driver: driver.clone(),
            workspace: workspace.clone(),
            policy: policy.clone(),
            forked_from,
            model,
            effort,
            permission_mode,
        };
        let payload_json = serde_json::to_string(&kind)?;

        tx.execute(
            "INSERT INTO events (
                session_id, seq, generation, thread_id, timestamp_ms, event_type, payload_json, raw_json
             ) VALUES (?1, 1, 1, ?2, ?3, ?4, ?5, NULL)",
            params![session_id, thread_id, ts, kind.event_type(), payload_json],
        )?;

        let summary = fetch_summary_tx(&tx, &session_id)?
            .ok_or_else(|| anyhow!("newly created session missing"))?;
        tx.commit()?;

        let record = EventRecord {
            session_id,
            thread_id,
            generation: 1,
            seq: 1,
            timestamp_ms: ts,
            kind,
            raw_payload: None,
        };
        Ok((summary, record))
    }

    pub fn get_session(&self, session_id: &str) -> Result<Option<SessionRow>> {
        let conn = self.lock_conn();
        fetch_session_row(&conn, session_id)
    }

    pub fn list_sessions(&self) -> Result<Vec<SessionSummary>> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT
                s.session_id, s.thread_id, s.title, s.generation, s.driver, s.native_session_id,
                s.workspace_path, s.repo_url, s.state, s.moved_to_endpoint, s.last_seq, s.updated_at_ms,
                (SELECT COUNT(*) FROM approvals a WHERE a.session_id = s.session_id AND a.status = 'pending'),
                s.model, s.effort, s.permission_mode,
                s.parent_session_id, s.archived_at_ms, s.last_summary, s.turn_started_at_ms,
                s.context_tokens, s.context_window, s.total_cost_usd, s.plan_summary_json
             FROM sessions s
             ORDER BY s.updated_at_ms DESC",
        )?;
        let rows = stmt
            .query_map([], row_to_summary)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    pub fn append_event(
        &self,
        session_id: &str,
        kind: EventKind,
        raw_payload: Option<serde_json::Value>,
    ) -> Result<(EventRecord, SessionSummary)> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (record, summary) = append_event_tx(&tx, session_id, kind, raw_payload)?;
        tx.commit()?;
        Ok((record, summary))
    }

    pub fn set_state(
        &self,
        session_id: &str,
        state: SessionState,
        reason: Option<String>,
    ) -> Result<(EventRecord, SessionSummary)> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let ts = now_ms();
        let updated = match state {
            SessionState::Running => tx.execute(
                "UPDATE sessions
                 SET state = ?1,
                     turn_started_at_ms = COALESCE(turn_started_at_ms, ?2),
                     archived_at_ms = NULL,
                     updated_at_ms = ?2
                 WHERE session_id = ?3 AND state NOT IN ('moved','migrating')",
                params![state.as_str(), ts, session_id],
            )?,
            SessionState::Idle | SessionState::Cold | SessionState::Failed | SessionState::Moved => {
                tx.execute(
                    "UPDATE sessions
                     SET state = ?1,
                         turn_started_at_ms = NULL,
                         updated_at_ms = ?2
                     WHERE session_id = ?3 AND state NOT IN ('moved','migrating')",
                    params![state.as_str(), ts, session_id],
                )?
            }
            _ => tx.execute(
                "UPDATE sessions SET state = ?1, updated_at_ms = ?2 WHERE session_id = ?3 AND state NOT IN ('moved','migrating')",
                params![state.as_str(), ts, session_id],
            )?,
        };
        if updated == 0 {
            bail!("session {session_id} not found or already moved (tombstoned)");
        }
        let res = append_event_tx(
            &tx,
            session_id,
            EventKind::SessionStateChanged { state, reason },
            None,
        )?;
        tx.commit()?;
        Ok(res)
    }

    pub fn bind_native_session(
        &self,
        session_id: &str,
        driver: String,
        native_id: String,
    ) -> Result<(EventRecord, SessionSummary)> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let ts = now_ms();
        tx.execute(
            "UPDATE sessions SET native_session_id = ?1, updated_at_ms = ?2 WHERE session_id = ?3",
            params![native_id, ts, session_id],
        )?;
        let res = append_event_tx(
            &tx,
            session_id,
            EventKind::NativeSessionBound { driver, native_id },
            None,
        )?;
        tx.commit()?;
        Ok(res)
    }

    pub fn command_result(
        &self,
        session_id: &str,
        run_id: &str,
    ) -> Result<Option<serde_json::Value>> {
        let raw: Option<String> = self.lock_conn().query_row(
            "SELECT payload_json FROM events WHERE session_id=?1 AND event_type='tool_call_output'
             AND json_extract(payload_json,'$.call_id')=?2 ORDER BY seq DESC LIMIT 1",
            params![session_id,run_id], |r|r.get(0)
        ).optional()?;
        match raw
            .map(|s| serde_json::from_str::<EventKind>(&s))
            .transpose()?
        {
            Some(EventKind::ToolCallOutput { output, .. }) => Ok(Some(output)),
            _ => Ok(None),
        }
    }

    pub fn workspace_suggestions(&self) -> Result<Vec<serde_json::Value>> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT e.session_id, e.seq, json_extract(e.payload_json, '$.title'),
                json_extract(e.payload_json, '$.body')
             FROM events e JOIN sessions s ON e.session_id=s.session_id
             WHERE e.event_type='system_notice'
                AND json_extract(e.payload_json, '$.category')='workspace_suggestion'
                AND s.state!='moved'
             ORDER BY e.timestamp_ms DESC LIMIT 200",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(serde_json::json!({
                "session_id":row.get::<_,String>(0)?,
                "seq":row.get::<_,i64>(1)?,
                "name":row.get::<_,Option<String>>(2)?.unwrap_or_default(),
                "reason":row.get::<_,String>(3)?,
            }))
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn task_artifacts(&self, thread_id: &str) -> Result<Vec<(String, EventKind)>> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT e.session_id, e.payload_json FROM events e JOIN sessions s ON s.session_id=e.session_id
             WHERE e.thread_id=?1 AND e.event_type='artifact_published' AND s.state!='moved'
             ORDER BY e.timestamp_ms DESC LIMIT 200"
        )?;
        let mut rows = stmt.query([thread_id])?;
        let mut artifacts = Vec::new();
        while let Some(row) = rows.next()? {
            artifacts.push((
                row.get(0)?,
                serde_json::from_str(&row.get::<_, String>(1)?)?,
            ));
        }
        Ok(artifacts)
    }

    pub fn list_events_after(&self, session_id: &str, after_seq: u64) -> Result<Vec<EventRecord>> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT session_id, seq, generation, thread_id, timestamp_ms, payload_json, raw_json
             FROM events
             WHERE session_id = ?1 AND seq > ?2
             ORDER BY seq ASC",
        )?;
        let mut out = Vec::new();
        let mut rows = stmt.query(params![session_id, after_seq as i64])?;
        while let Some(row) = rows.next()? {
            let payload_str: String = row.get(5)?;
            let raw_str: Option<String> = row.get(6)?;
            let kind: EventKind = serde_json::from_str(&payload_str)?;
            let raw_payload = raw_str.map(|s| serde_json::from_str(&s)).transpose()?;
            out.push(EventRecord {
                session_id: row.get(0)?,
                seq: row.get::<_, i64>(1)? as u64,
                generation: row.get::<_, i64>(2)? as u64,
                thread_id: row.get(3)?,
                timestamp_ms: row.get(4)?,
                kind,
                raw_payload,
            });
        }
        Ok(out)
    }

    pub fn record_approval_request(
        &self,
        session_id: &str,
        approval_id: ApprovalId,
        vendor_request_id: String,
        tool: String,
        summary_text: String,
        args: serde_json::Value,
    ) -> Result<(PendingApproval, EventRecord, SessionSummary)> {
        self.record_approval_request_with_kind(
            session_id,
            approval_id,
            vendor_request_id,
            tool,
            summary_text,
            args,
            None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn record_approval_request_with_kind(
        &self,
        session_id: &str,
        approval_id: ApprovalId,
        vendor_request_id: String,
        tool: String,
        summary_text: String,
        args: serde_json::Value,
        prompt_kind: Option<InteractivePromptKind>,
    ) -> Result<(PendingApproval, EventRecord, SessionSummary)> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let ts = now_ms();

        tx.execute(
            "UPDATE sessions SET state = 'waiting_approval', updated_at_ms = ?1 WHERE session_id = ?2",
            params![ts, session_id],
        )?;

        let (event, _) = append_event_tx(
            &tx,
            session_id,
            EventKind::ApprovalRequested {
                approval_id: approval_id.clone(),
                vendor_request_id: vendor_request_id.clone(),
                tool: tool.clone(),
                summary: summary_text.clone(),
                args: args.clone(),
                prompt_kind: prompt_kind.clone(),
            },
            None,
        )?;

        let args_json = serde_json::to_string(&args)?;
        let prompt_kind_json = prompt_kind
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        tx.execute(
            "INSERT INTO approvals (
                approval_id, session_id, vendor_request_id, tool, summary, args_json,
                prompt_kind_json, event_seq, status, created_at_ms
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'pending', ?9)",
            params![
                approval_id,
                session_id,
                vendor_request_id,
                tool,
                summary_text,
                args_json,
                prompt_kind_json,
                event.seq as i64,
                ts,
            ],
        )?;

        let summary = fetch_summary_tx(&tx, session_id)?
            .ok_or_else(|| anyhow!("session missing during approval creation"))?;
        tx.commit()?;

        let pending = PendingApproval {
            approval_id,
            session_id: session_id.to_string(),
            vendor_request_id,
            tool,
            summary: summary_text,
            args,
            prompt_kind,
            event_seq: event.seq,
            created_at_ms: ts,
        };
        Ok((pending, event, summary))
    }

    /// Atomic single-writer check-and-set for tool approval resolution.
    pub fn resolve_approval_atomic(
        &self,
        session_id: &str,
        approval_id: &str,
        decision: ApprovalDecision,
        resolved_by: EndpointId,
    ) -> Result<ApprovalResolveOutcome> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;

        let existing: Option<(String, String)> = tx
            .query_row(
                "SELECT status, vendor_request_id FROM approvals WHERE approval_id = ?1 AND session_id = ?2",
                params![approval_id, session_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;

        let Some((status, vendor_request_id)) = existing else {
            return Ok(ApprovalResolveOutcome::NotFound);
        };
        if status != "pending" {
            return Ok(ApprovalResolveOutcome::AlreadyResolved);
        }

        let new_status = match &decision {
            ApprovalDecision::AllowOnce
            | ApprovalDecision::AllowSession
            | ApprovalDecision::Submit { .. } => "allowed",
            ApprovalDecision::Deny { .. } => "denied",
        };
        let ts = now_ms();
        let decision_json = serde_json::to_string(&decision)?;

        let changed = tx.execute(
            "UPDATE approvals
             SET status = ?1, decision_json = ?2, resolved_by = ?3, resolved_at_ms = ?4
             WHERE approval_id = ?5 AND status = 'pending'",
            params![new_status, decision_json, resolved_by, ts, approval_id],
        )?;
        if changed == 0 {
            return Ok(ApprovalResolveOutcome::AlreadyResolved);
        }

        let (event, summary) = append_event_tx(
            &tx,
            session_id,
            EventKind::ApprovalResolved {
                approval_id: approval_id.to_string(),
                decision,
                resolved_by,
            },
            None,
        )?;
        tx.commit()?;

        Ok(ApprovalResolveOutcome::Resolved(ResolvedApprovalResult {
            approval_id: approval_id.to_string(),
            session_id: session_id.to_string(),
            vendor_request_id,
            event,
            summary,
        }))
    }

    pub fn list_pending_approvals(&self, session_id: Option<&str>) -> Result<Vec<PendingApproval>> {
        let conn = self.lock_conn();
        let mut out = Vec::new();
        let sql = if session_id.is_some() {
            "SELECT approval_id, session_id, vendor_request_id, tool, summary, args_json, prompt_kind_json, event_seq, created_at_ms
             FROM approvals WHERE status = 'pending' AND session_id = ?1 ORDER BY created_at_ms ASC"
        } else {
            "SELECT approval_id, session_id, vendor_request_id, tool, summary, args_json, prompt_kind_json, event_seq, created_at_ms
             FROM approvals WHERE status = 'pending' ORDER BY created_at_ms ASC"
        };
        let mut stmt = conn.prepare(sql)?;
        let mut rows = if let Some(sid) = session_id {
            stmt.query(params![sid])?
        } else {
            stmt.query([])?
        };
        while let Some(row) = rows.next()? {
            let args_json: String = row.get(5)?;
            let prompt_kind_json: Option<String> = row.get(6)?;
            let prompt_kind = prompt_kind_json
                .and_then(|s| serde_json::from_str::<InteractivePromptKind>(&s).ok());
            out.push(PendingApproval {
                approval_id: row.get(0)?,
                session_id: row.get(1)?,
                vendor_request_id: row.get(2)?,
                tool: row.get(3)?,
                summary: row.get(4)?,
                args: serde_json::from_str(&args_json)?,
                prompt_kind,
                event_seq: row.get::<_, i64>(7)? as u64,
                created_at_ms: row.get(8)?,
            });
        }
        Ok(out)
    }

    #[cfg(test)]
    fn enqueue_inbox(&self, sid: &str, envelope: &AgentEnvelope) -> Result<bool> {
        Ok(self.receive_message(sid, envelope)?.is_some())
    }

    /// Atomically claim the oldest pending inbox envelope for `session_id`, transitioning its status
    /// from `'pending'` to `'delivering'` so concurrent callers cannot double-deliver the same message.
    pub fn claim_next_pending_inbox(&self, session_id: &str) -> Result<Option<AgentEnvelope>> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let found: Option<(String, String)> = tx
            .query_row(
                "SELECT msg_id, envelope_json FROM inbox
                 WHERE session_id = ?1 AND status = 'pending'
                 ORDER BY received_at_ms ASC,rowid
                 LIMIT 1",
                params![session_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let Some((msg_id, env_json)) = found else {
            return Ok(None);
        };
        tx.execute(
            "UPDATE inbox SET status = 'delivering' WHERE msg_id = ?1",
            params![msg_id],
        )?;
        tx.commit()?;
        let env: AgentEnvelope = serde_json::from_str(&env_json)?;
        Ok(Some(env))
    }

    pub fn next_pending_inbox(&self, session_id: &str) -> Result<Option<AgentEnvelope>> {
        let conn = self.lock_conn();
        let row: Option<String> = conn
            .query_row(
                "SELECT envelope_json FROM inbox
                 WHERE session_id = ?1 AND status = 'pending'
                 ORDER BY received_at_ms ASC
                 LIMIT 1",
                params![session_id],
                |r| r.get(0),
            )
            .optional()?;
        row.map(|s| serde_json::from_str(&s).map_err(anyhow::Error::from))
            .transpose()
    }

    pub fn mark_inbox_status(&self, msg_id: &str, status: &str) -> Result<()> {
        let conn = self.lock_conn();
        conn.execute(
            "UPDATE inbox SET status = ?1 WHERE msg_id = ?2",
            params![status, msg_id],
        )?;
        Ok(())
    }

    /// Fork an existing session at `at_seq` (or latest seq), optionally switching drivers.
    pub fn fork_session(
        &self,
        source_session_id: &str,
        at_seq: Option<u64>,
        override_driver: Option<String>,
        title: Option<String>,
    ) -> Result<(SessionSummary, Vec<EventRecord>)> {
        self.fork_session_with_config(
            source_session_id,
            at_seq,
            override_driver,
            title,
            None,
            None,
            None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn fork_session_with_config(
        &self,
        source_session_id: &str,
        at_seq: Option<u64>,
        override_driver: Option<String>,
        title: Option<String>,
        override_model: Option<String>,
        override_effort: Option<String>,
        override_permission_mode: Option<String>,
    ) -> Result<(SessionSummary, Vec<EventRecord>)> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;

        let source = fetch_session_row_tx(&tx, source_session_id)?
            .ok_or_else(|| anyhow!("source session {source_session_id} not found"))?;
        let cutoff = at_seq.unwrap_or(source.summary.last_seq);

        let new_id = new_session_id();
        let driver = override_driver.unwrap_or_else(|| source.summary.driver.clone());
        let same_driver = driver == source.summary.driver;
        let model = match override_model {
            Some(m) => normalize_config_value(Some(m)),
            None if same_driver => source.summary.model.clone(),
            None => None,
        };
        let effort = match override_effort {
            Some(e) => normalize_config_value(Some(e)),
            None if same_driver => source.summary.effort.clone(),
            None => None,
        };
        let permission_mode = match override_permission_mode {
            Some(p) => normalize_config_value(Some(p)),
            None => source.summary.permission_mode.clone(),
        };
        let new_title = title.unwrap_or_else(|| format!("{} (fork)", source.summary.title));
        let ts = now_ms();
        let policy_json = serde_json::to_string(&source.policy)?;

        // Gather source events up to cutoff
        let mut stmt = tx.prepare(
            "SELECT timestamp_ms, payload_json, raw_json
             FROM events
             WHERE session_id = ?1 AND seq <= ?2
             ORDER BY seq ASC",
        )?;
        let copied_raw: Vec<(i64, String, Option<String>)> = stmt
            .query_map(params![source_session_id, cutoff as i64], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        drop(stmt);

        tx.execute(
            "INSERT INTO sessions (
                session_id, thread_id, title, generation, driver, native_session_id, model, effort, permission_mode,
                workspace_path, repo_url, state, moved_to_endpoint, policy_json, last_seq, updated_at_ms,
                parent_session_id
             ) VALUES (?1, ?2, ?3, 1, ?4, NULL, ?5, ?6, ?7, ?8, ?9, 'cold', NULL, ?10, 0, ?11, ?12)",
            params![
                new_id,
                source.summary.thread_id,
                new_title,
                driver,
                model,
                effort,
                permission_mode,
                source.summary.workspace_path,
                source.summary.repo_url,
                policy_json,
                ts,
                source_session_id,
            ],
        )?;

        let mut emitted = Vec::new();
        let (created_ev, _) = append_event_tx(
            &tx,
            &new_id,
            EventKind::SessionCreated {
                title: new_title,
                driver: driver.clone(),
                workspace: WorkspaceSpec {
                    path: source.summary.workspace_path.clone(),
                    repo_url: source.summary.repo_url.clone(),
                },
                policy: source.policy.clone(),
                forked_from: Some(source_session_id.to_string()),
                model,
                effort,
                permission_mode,
            },
            None,
        )?;
        emitted.push(created_ev);

        for (_orig_ts, payload_json, raw_json) in copied_raw {
            let kind: EventKind = serde_json::from_str(&payload_json)?;
            // Skip original SessionCreated and NativeSessionBound so the fork binds cleanly.
            if matches!(
                kind,
                EventKind::SessionCreated { .. } | EventKind::NativeSessionBound { .. }
            ) {
                continue;
            }
            let raw = raw_json.map(|s| serde_json::from_str(&s)).transpose()?;
            let (ev, _) = append_event_tx(&tx, &new_id, kind, raw)?;
            emitted.push(ev);
        }

        let (note_ev, summary) = append_event_tx(
            &tx,
            &new_id,
            EventKind::MigrationNote {
                text: format!(
                    "Forked from session {} at seq {} using driver '{}'.",
                    source_session_id, cutoff, driver
                ),
            },
            None,
        )?;
        emitted.push(note_ev);

        tx.commit()?;
        Ok((summary, emitted))
    }

    /// Cold sessions can be idle or interrupted. Only the last event for each
    /// cold session is needed, including sessions restored by earlier daemons.
    pub fn interrupted_turns(&self) -> Result<std::collections::HashMap<SessionId, u64>> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT s.session_id, s.last_seq FROM sessions s
             JOIN events e ON s.session_id=e.session_id AND s.last_seq=e.seq
             WHERE s.state='cold' AND e.event_type='session_state_changed'
             AND json_extract(e.payload_json, '$.reason')='daemon_restarted_mid_turn'",
        )?;
        let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get::<_, i64>(1)? as u64)))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Reconcile sessions that were left active when a previous daemon exited.
    pub fn reconcile_after_restart(&self) -> Result<Vec<(EventRecord, SessionSummary)>> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;

        let mut stmt = tx.prepare(
            "SELECT session_id, state FROM sessions WHERE state IN ('running', 'idle', 'waiting_approval', 'migrating') AND NOT EXISTS (SELECT 1 FROM kv_settings WHERE key='move:' || sessions.session_id)",
        )?;
        let stale: Vec<(String, String)> = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        drop(stmt);

        let ts = now_ms();
        let mut reconciled = Vec::new();
        for (sid, prev_state) in stale {
            tx.execute(
                "UPDATE approvals SET status = 'expired', resolved_at_ms = ?1
                 WHERE session_id = ?2 AND status = 'pending'",
                params![ts, sid],
            )?;
            tx.execute(
                "UPDATE sessions SET state = 'cold', updated_at_ms = ?1 WHERE session_id = ?2",
                params![ts, sid],
            )?;
            let reason = if prev_state == "running" || prev_state == "waiting_approval" {
                "daemon_restarted_mid_turn"
            } else {
                "daemon_restarted"
            };
            let res = append_event_tx(
                &tx,
                &sid,
                EventKind::SessionStateChanged {
                    state: SessionState::Cold,
                    reason: Some(reason.to_string()),
                },
                None,
            )?;
            reconciled.push(res);
        }

        // Reset any envelopes stuck in 'delivering' from a crash back to 'pending'
        tx.execute(
            "UPDATE inbox SET status = 'pending' WHERE status = 'delivering'",
            [],
        )?;

        tx.commit()?;
        Ok(reconciled)
    }

    pub fn count_thread_envelopes(&self, thread_id: &str) -> Result<u32> {
        exchanges::recent_messages(&self.lock_conn(), thread_id)
    }

    pub fn outgoing_message(&self, id: &str) -> Result<Option<(String, AgentEnvelope)>> {
        let conn = self.lock_conn();
        let result = conn
            .query_row(
                "SELECT status,envelope_json FROM outbox WHERE msg_id=?",
                [id],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )
            .optional()?;
        result
            .map(|(state, value)| Ok((state, serde_json::from_str(&value)?)))
            .transpose()
    }

    pub fn mark_outbox_acked(&self, msg_id: &MessageId) -> Result<()> {
        let conn = self.lock_conn();
        conn.execute(
            "UPDATE outbox SET status = 'acked' WHERE msg_id = ?1 AND status != 'withdrawn'",
            params![msg_id],
        )?;
        Ok(())
    }

    pub fn list_due_outbox(&self, now: i64) -> Result<Vec<OutboxEntry>> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT msg_id, target_endpoint, target_session, envelope_json, attempts, expires_at_ms
             FROM outbox
             WHERE status = 'queued' AND next_retry_ms <= ?1
             ORDER BY next_retry_ms ASC
             LIMIT 32",
        )?;
        let mut out = Vec::new();
        let mut rows = stmt.query(params![now])?;
        while let Some(r) = rows.next()? {
            let env_str: String = r.get(3)?;
            out.push(OutboxEntry {
                msg_id: r.get(0)?,
                target_endpoint: r.get(1)?,
                target_session: r.get(2)?,
                envelope: serde_json::from_str(&env_str)?,
                attempts: r.get::<_, i64>(4)? as u32,
                expires_at_ms: r.get(5)?,
            });
        }
        Ok(out)
    }

    pub fn schedule_outbox_retry(
        &self,
        msg_id: &str,
        attempts: u32,
        next_retry_ms: i64,
    ) -> Result<()> {
        let conn = self.lock_conn();
        conn.execute(
            "UPDATE outbox SET attempts = ?1, next_retry_ms = ?2 WHERE msg_id = ?3",
            params![attempts as i64, next_retry_ms, msg_id],
        )?;
        Ok(())
    }

    pub fn mark_outbox_expired(&self, msg_id: &str) -> Result<()> {
        let conn = self.lock_conn();
        conn.execute(
            "UPDATE outbox SET status = 'expired' WHERE msg_id = ?1 AND status = 'queued'",
            params![msg_id],
        )?;
        Ok(())
    }

    // ── Peers (Zero-Account Authorized Mesh) ─────────────────────────────────

    pub fn upsert_peer(&self, peer: &PeerInfo) -> Result<()> {
        let conn = self.lock_conn();
        let caps_json = serde_json::to_string(&peer.drivers)?;
        let ts = peer.last_seen_ms.unwrap_or_else(now_ms);
        conn.execute(
            "INSERT INTO peers (endpoint_id, label, role, addr_json, capabilities_json, last_seen_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(endpoint_id) DO UPDATE SET
                label = excluded.label,
                role = excluded.role,
                addr_json = COALESCE(excluded.addr_json, peers.addr_json),
                capabilities_json = excluded.capabilities_json,
                last_seen_ms = excluded.last_seen_ms",
            params![
                peer.endpoint_id,
                peer.label,
                peer.role.as_str(),
                peer.addr_json,
                caps_json,
                ts,
            ],
        )?;
        Ok(())
    }

    pub fn is_peer_authorized(&self, endpoint_id: &str) -> Result<bool> {
        let conn = self.lock_conn();
        let found: Option<i64> = conn
            .query_row(
                "SELECT 1 FROM peers WHERE endpoint_id = ?1",
                params![endpoint_id],
                |r| r.get(0),
            )
            .optional()?;
        Ok(found.is_some())
    }

    pub fn get_peer(&self, endpoint_id: &str) -> Result<Option<PeerInfo>> {
        let conn = self.lock_conn();
        conn.query_row(
            "SELECT endpoint_id, label, role, addr_json, capabilities_json, last_seen_ms
             FROM peers WHERE endpoint_id = ?1",
            params![endpoint_id],
            row_to_peer,
        )
        .optional()
        .map_err(anyhow::Error::from)
    }

    pub fn find_peer_by_name_or_id(&self, query: &str) -> Result<Option<PeerInfo>> {
        let q = query.trim();
        if q.is_empty() {
            return Ok(None);
        }
        let escaped = q
            .replace('\\', "\\\\")
            .replace('%', "\\%")
            .replace('_', "\\_");
        let prefix = format!("{escaped}%");
        let conn = self.lock_conn();
        conn.query_row(
            "SELECT endpoint_id, label, role, addr_json, capabilities_json, last_seen_ms
             FROM peers
             WHERE endpoint_id = ?1 OR LOWER(label) = LOWER(?1) OR endpoint_id LIKE ?2 ESCAPE '\\'
             LIMIT 1",
            params![q, prefix],
            row_to_peer,
        )
        .optional()
        .map_err(anyhow::Error::from)
    }

    pub fn list_peers(&self) -> Result<Vec<PeerInfo>> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT endpoint_id, label, role, addr_json, capabilities_json, last_seen_ms
             FROM peers ORDER BY label ASC",
        )?;
        let rows = stmt
            .query_map([], row_to_peer)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    pub fn get_peer_role(&self, endpoint_id: &str) -> Result<Option<PeerRole>> {
        let conn = self.lock_conn();
        let role_str: Option<String> = conn
            .query_row(
                "SELECT role FROM peers WHERE endpoint_id = ?1",
                params![endpoint_id],
                |r| r.get(0),
            )
            .optional()?;
        Ok(role_str.as_deref().map(PeerRole::from_db))
    }

    pub fn delete_peer(&self, endpoint_id: &str) -> Result<bool> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let deleted = tx.execute(
            "DELETE FROM peers WHERE endpoint_id = ?1",
            params![endpoint_id],
        )?;
        if deleted > 0 {
            tx.execute(
                "DELETE FROM kv_settings WHERE key=?1",
                [format!("access:{endpoint_id}")],
            )?;
            let _ = tx.execute(
                "DELETE FROM session_directory WHERE owner_endpoint = ?1",
                params![endpoint_id],
            );
        }
        tx.commit()?;
        Ok(deleted > 0)
    }

    // ── Session Directory (Multi-Node Location & Generation Routing) ─────────

    /// Only remove a session still owned by the peer that announced its deletion.
    pub fn forget_remote(&self, session_id: &str, owner: &str) -> Result<bool> {
        Ok(self.lock_conn().execute(
            "DELETE FROM session_directory WHERE session_id=?1 AND owner_endpoint=?2",
            params![session_id, owner],
        )? != 0)
    }

    pub fn upsert_directory_summary(&self, summary: &SessionSummary) -> Result<()> {
        if summary.owner_node.is_empty() || summary.state == SessionState::Moved {
            return Ok(());
        }
        let conn = self.lock_conn();
        let summary_json = serde_json::to_string(summary)?;
        let previous: Option<(i64,i64,String)> = conn.query_row(
            "SELECT generation, COALESCE(json_extract(summary_json,'$.last_seq'),0), owner_endpoint FROM session_directory WHERE session_id = ?1",
            params![summary.session_id], |r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))
        ).optional()?;
        if let Some((generation, seq, owner)) = previous {
            if (summary.generation as i64) < generation
                || (summary.generation as i64 == generation
                    && (summary.owner_node != owner || (summary.last_seq as i64) < seq))
            {
                return Ok(());
            }
        }

        conn.execute(
            "INSERT INTO session_directory (
                session_id, owner_endpoint, generation, thread_id, driver, state, summary_json, updated_at_ms
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(session_id) DO UPDATE SET
                owner_endpoint = excluded.owner_endpoint,
                generation = excluded.generation,
                thread_id = excluded.thread_id,
                driver = excluded.driver,
                state = excluded.state,
                summary_json = excluded.summary_json,
                updated_at_ms = excluded.updated_at_ms",
            params![
                summary.session_id,
                summary.owner_node,
                summary.generation as i64,
                summary.thread_id,
                summary.driver,
                summary.state.as_str(),
                summary_json,
                summary.updated_at_ms,
            ],
        )?;
        Ok(())
    }

    pub fn get_directory_owner(&self, session_id: &str) -> Result<Option<(EndpointId, u64)>> {
        let conn = self.lock_conn();
        conn.query_row(
            "SELECT owner_endpoint, generation FROM session_directory WHERE session_id = ?1",
            params![session_id],
            |r| Ok((r.get(0)?, r.get::<_, i64>(1)? as u64)),
        )
        .optional()
        .map_err(anyhow::Error::from)
    }

    pub fn list_remote_directory_summaries(
        &self,
        local_node_id: &str,
    ) -> Result<Vec<SessionSummary>> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT summary_json FROM session_directory
             WHERE owner_endpoint != ?1 AND summary_json IS NOT NULL
             ORDER BY updated_at_ms DESC",
        )?;
        let mut out = Vec::new();
        let mut rows = stmt.query(params![local_node_id])?;
        while let Some(r) = rows.next()? {
            let s: String = r.get(0)?;
            if let Ok(sum) = serde_json::from_str::<SessionSummary>(&s) {
                out.push(sum);
            }
        }
        Ok(out)
    }

    // ── Live Session Migration (Freeze -> Export -> Commit -> Tombstone) ─────

    pub fn export_session_for_migration(
        &self,
        session_id: &str,
    ) -> Result<(SessionRow, Vec<EventRecord>, Vec<AgentEnvelope>)> {
        let conn = self.lock_conn();
        let row = fetch_session_row(&conn, session_id)?
            .ok_or_else(|| anyhow!("session {session_id} not found"))?;
        if row.summary.state == SessionState::Moved {
            bail!(
                "session {session_id} was already moved to {:?}",
                row.summary.moved_to_endpoint
            );
        }

        let mut ev_stmt = conn.prepare(
            "SELECT session_id, seq, generation, thread_id, timestamp_ms, payload_json, raw_json
             FROM events WHERE session_id = ?1 ORDER BY seq ASC",
        )?;
        let mut events = Vec::new();
        let mut ev_rows = ev_stmt.query(params![session_id])?;
        while let Some(r) = ev_rows.next()? {
            let payload_str: String = r.get(5)?;
            let raw_str: Option<String> = r.get(6)?;
            events.push(EventRecord {
                session_id: r.get(0)?,
                seq: r.get::<_, i64>(1)? as u64,
                generation: r.get::<_, i64>(2)? as u64,
                thread_id: r.get(3)?,
                timestamp_ms: r.get(4)?,
                kind: serde_json::from_str(&payload_str)?,
                raw_payload: raw_str.map(|s| serde_json::from_str(&s)).transpose()?,
            });
        }

        let mut in_stmt = conn.prepare(
            "SELECT envelope_json FROM inbox WHERE session_id = ?1 AND status = 'pending' ORDER BY received_at_ms ASC",
        )?;
        let mut pending_inbox = Vec::new();
        let mut in_rows = in_stmt.query(params![session_id])?;
        while let Some(r) = in_rows.next()? {
            let s: String = r.get(0)?;
            pending_inbox.push(serde_json::from_str(&s)?);
        }

        Ok((row, events, pending_inbox))
    }

    pub fn begin_move(&self, target: &str, bundle: &MigrationBundle) -> Result<()> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let s = &bundle.session;
        continuity::confirm(&tx, bundle)?;
        if tx.execute(
            "UPDATE sessions SET state='migrating' WHERE session_id=?1 AND generation=?2
            AND last_seq=?3 AND updated_at_ms=?4 AND state IN ('idle','cold','failed')
            AND NOT EXISTS(SELECT 1 FROM inbox WHERE session_id=?1 AND status='delivering')
            AND NOT EXISTS(SELECT 1 FROM approvals WHERE session_id=?1 AND status='pending')",
            params![
                s.session_id,
                s.generation as i64,
                s.last_seq as i64,
                s.updated_at_ms
            ],
        )? != 1
        {
            bail!("session changed during preflight, retry when idle");
        }
        tx.execute(
            "INSERT INTO kv_settings(key,value_json) VALUES(?1,?2)",
            params![
                format!("move:{}", s.session_id),
                serde_json::to_string(&(target, bundle))?
            ],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn abort_move(&self, id: &str) -> Result<()> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute(
            "DELETE FROM kv_settings WHERE key=?1",
            [format!("move:{id}")],
        )?;
        tx.execute(
            "UPDATE sessions SET state='cold' WHERE session_id=?1 AND state='migrating'",
            [id],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn tombstone_moved_session(
        &self,
        session_id: &str,
        target_node: &str,
        new_generation: u64,
    ) -> Result<SessionSummary> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let ts = now_ms();
        tx.execute(
            "UPDATE sessions
             SET state = 'moved', moved_to_endpoint = ?1, generation = ?2, updated_at_ms = ?3
             WHERE session_id = ?4",
            params![target_node, new_generation as i64, ts, session_id],
        )?;
        tx.execute(
            "DELETE FROM kv_settings WHERE key=?1",
            [format!("move:{session_id}")],
        )?;
        tx.execute(
            "DELETE FROM inbox WHERE session_id=?1 AND status='pending'",
            [session_id],
        )?;
        let sum = fetch_summary_tx(&tx, session_id)?
            .ok_or_else(|| anyhow!("session {session_id} missing when tombstoning"))?;
        tx.commit()?;
        Ok(sum)
    }

    pub fn import_migrated_session(
        &self,
        bundle: &MigrationBundle,
        target_node_id: &str,
        target_node_name: &str,
        resolved_workspace: &str,
        imported_native_id: Option<&str>,
        extra_note: Option<&str>,
    ) -> Result<(MigrationAck, SessionSummary, Vec<EventRecord>)> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;

        let new_generation = bundle.session.generation + 1;
        continuity::import(&tx, bundle)?;
        let max_seq = bundle.events.iter().map(|e| e.seq).max().unwrap_or(0);
        let ts = now_ms();
        let policy_json = serde_json::to_string(&bundle.policy)?;

        // Check if this node previously held an older generation of the same session (e.g. bounce back)
        let existing_gen: Option<i64> = tx
            .query_row(
                "SELECT generation FROM sessions WHERE session_id = ?1",
                params![bundle.session.session_id],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(g) = existing_gen {
            let previous: String = tx.query_row(
                "SELECT state FROM sessions WHERE session_id=?1",
                [&bundle.session.session_id],
                |r| r.get(0),
            )?;
            if previous != "moved" {
                bail!("destination already owns this session");
            }
            if (new_generation as i64) <= g {
                bail!(
                    "stale migration rejected: incoming gen {} <= existing gen {}",
                    new_generation,
                    g
                );
            }
        }

        tx.execute(
            "INSERT INTO sessions (
                session_id, thread_id, title, generation, driver, native_session_id, model, effort, permission_mode,
                workspace_path, repo_url, state, moved_to_endpoint, policy_json, last_seq, updated_at_ms,
                parent_session_id, archived_at_ms, last_summary, turn_started_at_ms
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 'cold', NULL, ?12, ?13, ?14, ?15, ?16, ?17, NULL)
             ON CONFLICT(session_id) DO UPDATE SET
                generation = excluded.generation,
                title = excluded.title, thread_id = excluded.thread_id, driver = excluded.driver,
                native_session_id = excluded.native_session_id,
                model = excluded.model,
                effort = excluded.effort,
                permission_mode = excluded.permission_mode,
                workspace_path = excluded.workspace_path,
                state = 'cold',
                moved_to_endpoint = NULL,
                policy_json = excluded.policy_json,
                last_seq = excluded.last_seq,
                updated_at_ms = excluded.updated_at_ms,
                parent_session_id = COALESCE(excluded.parent_session_id, sessions.parent_session_id),
                archived_at_ms = excluded.archived_at_ms,
                last_summary = COALESCE(excluded.last_summary, sessions.last_summary),
                turn_started_at_ms = NULL",
            params![
                bundle.session.session_id,
                bundle.session.thread_id,
                bundle.session.title,
                new_generation as i64,
                bundle.session.driver,
                imported_native_id,
                bundle.session.model,
                bundle.session.effort,
                bundle.session.permission_mode,
                resolved_workspace,
                bundle.session.repo_url,
                policy_json,
                max_seq as i64,
                ts,
                bundle.session.parent_session_id,
                bundle.session.archived_at_ms,
                bundle.session.last_summary,
            ],
        )?;

        for ev in &bundle.events {
            let payload_json = serde_json::to_string(&ev.kind)?;
            let raw_json = ev
                .raw_payload
                .as_ref()
                .map(serde_json::to_string)
                .transpose()?;
            tx.execute(
                "INSERT OR IGNORE INTO events (
                    session_id, seq, generation, thread_id, timestamp_ms, event_type, payload_json, raw_json
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                params![
                    ev.session_id,
                    ev.seq as i64,
                    ev.generation as i64,
                    ev.thread_id,
                    ev.timestamp_ms,
                    ev.kind.event_type(),
                    payload_json,
                    raw_json,
                ],
            )?;
        }

        for env in &bundle.pending_inbox {
            let env_json = serde_json::to_string(env)?;
            tx.execute(
                "INSERT OR IGNORE INTO inbox (msg_id, session_id, thread_id, envelope_json, status, received_at_ms)
                 VALUES (?1, ?2, ?3, ?4, 'pending', ?5)",
                params![env.msg_id, bundle.session.session_id, env.thread_id, env_json, ts],
            )?;
        }

        let mut emitted = Vec::new();
        let (mig_ev, _) = append_event_tx(
            &tx,
            &bundle.session.session_id,
            EventKind::SessionMigrated {
                from_node: bundle.from_node.clone(),
                to_node: target_node_id.to_string(),
                new_generation,
            },
            None,
        )?;
        emitted.push(mig_ev);

        let patch_note = if bundle.workspace_delta.is_some() {
            " Uncommitted workspace changes were transferred."
        } else {
            ""
        };
        let extra = extra_note
            .filter(|s| !s.is_empty())
            .map(|s| format!(" {s}"))
            .unwrap_or_default();
        let (note_ev, mut summary) = append_event_tx(
            &tx,
            &bundle.session.session_id,
            EventKind::MigrationNote {
                text: format!(
                    "Session migrated from '{}' to '{}' (gen {}) at {}. Terminal processes stay on the source machine.{patch_note}{extra}",
                    bundle.from_node_name, target_node_name, new_generation, resolved_workspace
                ),
            },
            None,
        )?;
        emitted.push(note_ev);
        summary.owner_node = target_node_id.to_string();
        summary.owner_name = target_node_name.to_string();

        if let Some(draft) = &bundle.draft {
            tx.execute(
                "INSERT OR REPLACE INTO kv_settings(key,value_json) VALUES(?1,?2)",
                params![
                    format!("draft:{}", summary.session_id),
                    serde_json::to_string(draft)?
                ],
            )?;
        }
        if let Some(task) = &bundle.task {
            if task.anchor == summary.session_id {
                tx.execute(
                    "INSERT OR REPLACE INTO kv_settings(key,value_json) VALUES(?1,?2)",
                    params![
                        format!("task:{}", summary.thread_id),
                        serde_json::to_string(task)?
                    ],
                )?;
            }
        }
        tx.execute(
            "INSERT OR REPLACE INTO kv_settings(key,value_json) VALUES(?1,?2)",
            params![
                format!("reviews:{}", summary.session_id),
                serde_json::to_string(&bundle.reviews)?
            ],
        )?;
        let ack = MigrationAck {
            workspace: resolved_workspace.to_owned(),
            session_id: summary.session_id.clone(),
            new_generation,
            last_seq: summary.last_seq,
            target_node: target_node_id.to_string(),
            target_node_name: target_node_name.to_string(),
            tier1_teleported: imported_native_id.is_some(),
        };
        tx.execute(
            "INSERT OR REPLACE INTO kv_settings(key,value_json) VALUES(?1,?2)",
            params![
                format!("receipt:{}:{new_generation}", summary.session_id),
                serde_json::to_string(&ack)?
            ],
        )?;
        tx.commit()?;
        Ok((ack, summary, emitted))
    }
}

fn row_to_peer(r: &rusqlite::Row<'_>) -> rusqlite::Result<PeerInfo> {
    let role_str: String = r.get(2)?;
    let caps_str: Option<String> = r.get(4)?;
    let drivers: Vec<DriverDescriptor> = caps_str
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    Ok(PeerInfo {
        endpoint_id: r.get(0)?,
        label: r.get(1)?,
        role: PeerRole::from_db(&role_str),
        is_local: false,
        online: false,
        addr_json: r.get(3)?,
        drivers,
        last_seen_ms: r.get(5)?,
    })
}

fn append_event_tx(
    tx: &rusqlite::Transaction<'_>,
    session_id: &str,
    kind: EventKind,
    raw_payload: Option<serde_json::Value>,
) -> Result<(EventRecord, SessionSummary)> {
    let row: Option<(String, i64, i64, String)> = tx
        .query_row(
            "SELECT thread_id, generation, last_seq, state FROM sessions WHERE session_id = ?1",
            params![session_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()?;

    let Some((thread_id, generation, last_seq, state)) = row else {
        bail!("session {session_id} not found");
    };
    if state == "migrating" {
        bail!("session {session_id} has a pending handoff");
    }
    if state == "moved" {
        bail!("session {session_id} has moved to another node (read-only tombstone)");
    }

    let next_seq = (last_seq as u64) + 1;
    let ts = now_ms();
    let payload_json = serde_json::to_string(&kind)?;
    let raw_json = raw_payload
        .as_ref()
        .map(serde_json::to_string)
        .transpose()?;

    tx.execute(
        "INSERT INTO events (
            session_id, seq, generation, thread_id, timestamp_ms, event_type, payload_json, raw_json
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![
            session_id,
            next_seq as i64,
            generation,
            thread_id,
            ts,
            kind.event_type(),
            payload_json,
            raw_json,
        ],
    )?;

    tx.execute(
        "UPDATE sessions SET last_seq = ?1, updated_at_ms = ?2 WHERE session_id = ?3",
        params![next_seq as i64, ts, session_id],
    )?;

    let summary = fetch_summary_tx(tx, session_id)?
        .ok_or_else(|| anyhow!("session missing after event insert"))?;

    let record = EventRecord {
        session_id: session_id.to_string(),
        thread_id,
        generation: generation as u64,
        seq: next_seq,
        timestamp_ms: ts,
        kind,
        raw_payload,
    };
    Ok((record, summary))
}

fn fetch_summary_tx(conn: &Connection, session_id: &str) -> Result<Option<SessionSummary>> {
    conn.query_row(
        "SELECT
            s.session_id, s.thread_id, s.title, s.generation, s.driver, s.native_session_id,
            s.workspace_path, s.repo_url, s.state, s.moved_to_endpoint, s.last_seq, s.updated_at_ms,
            (SELECT COUNT(*) FROM approvals a WHERE a.session_id = s.session_id AND a.status = 'pending'),
            s.model, s.effort, s.permission_mode,
            s.parent_session_id, s.archived_at_ms, s.last_summary, s.turn_started_at_ms,
            s.context_tokens, s.context_window, s.total_cost_usd, s.plan_summary_json
         FROM sessions s
         WHERE s.session_id = ?1",
        params![session_id],
        row_to_summary,
    )
    .optional()
    .map_err(anyhow::Error::from)
}

fn fetch_session_row(conn: &Connection, session_id: &str) -> Result<Option<SessionRow>> {
    fetch_session_row_tx(conn, session_id)
}

fn fetch_session_row_tx(conn: &Connection, session_id: &str) -> Result<Option<SessionRow>> {
    let row: Option<(SessionSummary, String)> = conn
        .query_row(
            "SELECT
                s.session_id, s.thread_id, s.title, s.generation, s.driver, s.native_session_id,
                s.workspace_path, s.repo_url, s.state, s.moved_to_endpoint, s.last_seq, s.updated_at_ms,
                (SELECT COUNT(*) FROM approvals a WHERE a.session_id = s.session_id AND a.status = 'pending'),
                s.model, s.effort, s.permission_mode,
                s.parent_session_id, s.archived_at_ms, s.last_summary, s.turn_started_at_ms,
                s.context_tokens, s.context_window, s.total_cost_usd, s.plan_summary_json,
                s.policy_json
             FROM sessions s
             WHERE s.session_id = ?1",
            params![session_id],
            |r| Ok((row_to_summary(r)?, r.get(24)?)),
        )
        .optional()?;

    row.map(|(summary, policy_json)| {
        let policy: SessionPolicy = serde_json::from_str(&policy_json)?;
        Ok(SessionRow { summary, policy })
    })
    .transpose()
}

fn row_to_summary(r: &rusqlite::Row<'_>) -> rusqlite::Result<SessionSummary> {
    let state_str: String = r.get(8)?;
    let plan_summary_json: Option<String> = r.get(23)?;
    let plan_summary = plan_summary_json.and_then(|s| serde_json::from_str::<PlanSummary>(&s).ok());
    Ok(SessionSummary {
        session_id: r.get(0)?,
        thread_id: r.get(1)?,
        title: r.get(2)?,
        generation: r.get::<_, i64>(3)? as u64,
        driver: r.get(4)?,
        native_session_id: r.get(5)?,
        model: r.get(13)?,
        effort: r.get(14)?,
        permission_mode: r.get(15)?,
        workspace_path: r.get(6)?,
        repo_url: r.get(7)?,
        state: SessionState::from_db(&state_str),
        moved_to_endpoint: r.get(9)?,
        last_seq: r.get::<_, i64>(10)? as u64,
        updated_at_ms: r.get(11)?,
        pending_approvals: r.get::<_, i64>(12)? as usize,
        owner_node: String::new(),
        owner_name: String::new(),
        parent_session_id: r.get(16)?,
        archived_at_ms: r.get(17)?,
        last_summary: r.get(18)?,
        turn_started_at_ms: r.get(19)?,
        context_tokens: r.get::<_, Option<i64>>(20)?.map(|v| v as u64),
        context_window: r.get::<_, Option<i64>>(21)?.map(|v| v as u64),
        total_cost_usd: r.get(22)?,
        plan_summary,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use wisp_proto::{
        ActorRef, DeliveryPriority, DeltaChannel, TargetRef, new_approval_id, new_message_id,
    };

    #[test]
    fn monotonic_events_and_cursor_replay() -> Result<()> {
        let store = Store::open_in_memory()?;
        let (summary, first) = store.create_session(
            "Refactor API".into(),
            None,
            "mock".into(),
            WorkspaceSpec {
                path: "/tmp/repo".into(),
                repo_url: None,
            },
            SessionPolicy::default(),
            None,
        )?;
        assert_eq!(first.seq, 1);
        assert_eq!(summary.last_seq, 1);

        let (e2, _) = store.append_event(
            &summary.session_id,
            EventKind::MessageDelta {
                turn_id: "t1".into(),
                channel: DeltaChannel::Assistant,
                text: "Hello ".into(),
                parent_call_id: None,
            },
            None,
        )?;
        let (e3, s3) = store.append_event(
            &summary.session_id,
            EventKind::MessageDelta {
                turn_id: "t1".into(),
                channel: DeltaChannel::Assistant,
                text: "world".into(),
                parent_call_id: None,
            },
            None,
        )?;
        assert_eq!(e2.seq, 2);
        assert_eq!(e3.seq, 3);
        assert_eq!(s3.last_seq, 3);

        let replayed = store.list_events_after(&summary.session_id, 1)?;
        assert_eq!(replayed.len(), 2);
        assert_eq!(replayed[0].seq, 2);
        assert_eq!(replayed[1].seq, 3);
        Ok(())
    }

    #[test]
    fn atomic_approval_first_writer_wins() -> Result<()> {
        let store = Store::open_in_memory()?;
        let (summary, _) = store.create_session(
            "Deploy check".into(),
            None,
            "mock".into(),
            WorkspaceSpec {
                path: "/tmp/repo".into(),
                repo_url: None,
            },
            SessionPolicy::default(),
            None,
        )?;
        let apr_id = new_approval_id();
        let (_pending, _ev, s) = store.record_approval_request(
            &summary.session_id,
            apr_id.clone(),
            "vendor_1".into(),
            "bash".into(),
            "Run deploy script".into(),
            serde_json::json!({"cmd": "./deploy.sh"}),
        )?;
        assert_eq!(s.pending_approvals, 1);
        assert_eq!(s.state, SessionState::WaitingApproval);

        let first = store.resolve_approval_atomic(
            &summary.session_id,
            &apr_id,
            ApprovalDecision::AllowOnce,
            "phone-1".into(),
        )?;
        assert!(matches!(first, ApprovalResolveOutcome::Resolved(_)));

        let second = store.resolve_approval_atomic(
            &summary.session_id,
            &apr_id,
            ApprovalDecision::Deny {
                reason: Some("late".into()),
            },
            "laptop-1".into(),
        )?;
        assert!(matches!(second, ApprovalResolveOutcome::AlreadyResolved));
        Ok(())
    }

    #[test]
    fn inbox_deduplication_and_crash_reconciliation() -> Result<()> {
        let store = Store::open_in_memory()?;
        let (summary, _) = store.create_session(
            "Worker".into(),
            None,
            "mock".into(),
            WorkspaceSpec {
                path: "/tmp/repo".into(),
                repo_url: None,
            },
            SessionPolicy::default(),
            None,
        )?;
        store.set_state(&summary.session_id, SessionState::Running, None)?;

        let env = AgentEnvelope {
            assignment: None,
            address: None,
            msg_id: new_message_id(),
            thread_id: summary.thread_id.clone(),
            correlation_id: None,
            from: ActorRef {
                node: "node-a".into(),
                session_id: Some("ses_sender".into()),
                label: "claude".into(),
            },
            to: TargetRef::Session {
                session_id: summary.session_id.clone(),
            },
            priority: DeliveryPriority::Normal,
            body: "Please review diff".into(),
            workspace_ref: None,
            attachments: vec![],
            hop_count: 1,
            expires_at_ms: now_ms() + 60_000,
        };
        assert!(store.enqueue_inbox(&summary.session_id, &env)?);
        assert!(!store.enqueue_inbox(&summary.session_id, &env)?);

        let reconciled = store.reconcile_after_restart()?;
        assert_eq!(reconciled.len(), 1);
        assert_eq!(reconciled[0].1.state, SessionState::Cold);

        let (forked, events) =
            store.fork_session(&summary.session_id, None, Some("codex".into()), None)?;
        assert_eq!(forked.driver, "codex");
        assert_eq!(forked.thread_id, summary.thread_id);
        assert!(events.len() >= 2);
        Ok(())
    }

    #[test]
    fn reconcile_resets_waiting_approval_and_delivering_inbox() -> Result<()> {
        let store = Store::open_in_memory()?;
        let (summary, _) = store.create_session(
            "Approval Worker".into(),
            None,
            "mock".into(),
            WorkspaceSpec {
                path: "/tmp/repo".into(),
                repo_url: None,
            },
            SessionPolicy::default(),
            None,
        )?;
        store.record_approval_request(
            &summary.session_id,
            new_approval_id(),
            "v1".into(),
            "bash".into(),
            "Run script".into(),
            serde_json::json!({"command": "echo hi"}),
        )?;
        let env = AgentEnvelope {
            assignment: None,
            address: None,
            msg_id: new_message_id(),
            thread_id: summary.thread_id.clone(),
            correlation_id: None,
            from: ActorRef {
                node: "node-a".into(),
                session_id: None,
                label: "sender".into(),
            },
            to: TargetRef::Session {
                session_id: summary.session_id.clone(),
            },
            priority: DeliveryPriority::Normal,
            body: "hello".into(),
            workspace_ref: None,
            attachments: vec![],
            hop_count: 1,
            expires_at_ms: now_ms() + 60_000,
        };
        assert!(store.enqueue_inbox(&summary.session_id, &env)?);
        let claimed = store.claim_next_pending_inbox(&summary.session_id)?;
        assert!(claimed.is_some());
        // Second concurrent claim must return None while status is 'delivering'
        assert!(
            store
                .claim_next_pending_inbox(&summary.session_id)?
                .is_none()
        );

        let reconciled = store.reconcile_after_restart()?;
        assert_eq!(reconciled.len(), 1);
        assert_eq!(reconciled[0].1.state, SessionState::Cold);
        assert_eq!(
            store.interrupted_turns()?[&summary.session_id],
            reconciled[0].0.seq
        );
        store.set_state(&summary.session_id, SessionState::Idle, None)?;
        assert!(store.interrupted_turns()?.is_empty());
        store.reconcile_after_restart()?;
        assert!(store.interrupted_turns()?.is_empty());
        assert!(
            store
                .list_pending_approvals(Some(&summary.session_id))?
                .is_empty()
        );
        // 'delivering' inbox entry is reset back to 'pending' and reclaimable after restart
        assert!(
            store
                .claim_next_pending_inbox(&summary.session_id)?
                .is_some()
        );
        Ok(())
    }

    #[test]
    fn find_peer_escapes_sql_like_wildcards() -> Result<()> {
        let store = Store::open_in_memory()?;
        store.upsert_peer(&PeerInfo {
            endpoint_id: "abcdef1234567890".into(),
            label: "gpu-box".into(),
            role: PeerRole::Server,
            is_local: false,
            online: true,
            addr_json: None,
            drivers: vec![],
            last_seen_ms: Some(now_ms()),
        })?;
        assert!(store.find_peer_by_name_or_id("%")?.is_none());
        assert!(store.find_peer_by_name_or_id("______")?.is_none());
        assert!(store.find_peer_by_name_or_id("gpu-box")?.is_some());
        assert!(store.find_peer_by_name_or_id("abcdef")?.is_some());
        Ok(())
    }

    #[test]
    fn rename_and_delete_session_updates_store() -> Result<()> {
        let store = Store::open_in_memory()?;
        let (summary, _) = store.create_session(
            "Initial".into(),
            None,
            "mock".into(),
            WorkspaceSpec {
                path: "/tmp/repo".into(),
                repo_url: None,
            },
            SessionPolicy::default(),
            None,
        )?;
        assert!(store.rename_session(&summary.session_id, "   ").is_err());
        let renamed = store.rename_session(&summary.session_id, "Renamed Session")?;
        assert_eq!(renamed.title, "Renamed Session");
        assert!(store.delete_session(&summary.session_id)?);
        assert!(store.get_session(&summary.session_id)?.is_none());
        assert!(!store.delete_session(&summary.session_id)?);
        Ok(())
    }

    #[test]
    fn model_and_effort_persist_across_update_and_fork() -> Result<()> {
        let store = Store::open_in_memory()?;
        let (summary, first_ev) = store.create_session_with_config(
            "Deep Refactor".into(),
            None,
            "claude".into(),
            Some("opus".into()),
            Some("high".into()),
            Some("auto".into()),
            WorkspaceSpec {
                path: "/tmp/repo".into(),
                repo_url: None,
            },
            SessionPolicy::default(),
            None,
        )?;
        assert_eq!(summary.model.as_deref(), Some("opus"));
        assert_eq!(summary.effort.as_deref(), Some("high"));
        assert_eq!(summary.permission_mode.as_deref(), Some("auto"));
        assert!(matches!(
            first_ev.kind,
            EventKind::SessionCreated {
                model: Some(ref m),
                effort: Some(ref e),
                permission_mode: Some(ref p),
                ..
            } if m == "opus" && e == "high" && p == "auto"
        ));

        // Update effort and permission_mode, keep model untouched
        let (_ev, updated) = store.update_session_config(
            &summary.session_id,
            None,
            Some(Some("max".into())),
            Some(Some("bypass".into())),
        )?;
        assert_eq!(updated.model.as_deref(), Some("opus"));
        assert_eq!(updated.effort.as_deref(), Some("max"));
        assert_eq!(updated.permission_mode.as_deref(), Some("bypass"));

        // Clear model back to default, keep effort & permission_mode
        let (_ev2, updated2) =
            store.update_session_config(&summary.session_id, Some(None), None, None)?;
        assert_eq!(updated2.model, None);
        assert_eq!(updated2.effort.as_deref(), Some("max"));
        assert_eq!(updated2.permission_mode.as_deref(), Some("bypass"));

        // Fork inherits effort & permission_mode
        let (same_fork, _) = store.fork_session_with_config(
            &summary.session_id,
            None,
            None,
            None,
            None,
            None,
            None,
        )?;
        assert_eq!(
            same_fork.parent_session_id.as_deref(),
            Some(summary.session_id.as_str())
        );
        assert_eq!(same_fork.effort.as_deref(), Some("max"));
        assert_eq!(same_fork.permission_mode.as_deref(), Some("bypass"));

        let (cross_fork, _) = store.fork_session_with_config(
            &summary.session_id,
            None,
            Some("codex".into()),
            None,
            Some("gpt-5.4".into()),
            Some("xhigh".into()),
            Some("ask".into()),
        )?;
        assert_eq!(cross_fork.driver, "codex");
        assert_eq!(cross_fork.model.as_deref(), Some("gpt-5.4"));
        assert_eq!(cross_fork.effort.as_deref(), Some("xhigh"));
        assert_eq!(cross_fork.permission_mode.as_deref(), Some("ask"));
        Ok(())
    }

    #[test]
    fn archive_parent_summary_turn_timer_and_settings_roundtrip() -> Result<()> {
        let store = Store::open_in_memory()?;

        // Default user settings are auto-approve + isolated worktree
        let defaults = store.get_settings()?;
        assert_eq!(defaults.default_permission_mode, "auto");
        assert!(defaults.default_worktree);

        let updated_settings = store.save_settings(&UserSettings {
            default_permission_mode: "ask".into(),
            default_worktree: false,
        })?;
        assert_eq!(updated_settings.default_permission_mode, "ask");
        assert!(!updated_settings.default_worktree);
        assert_eq!(store.get_settings()?, updated_settings);

        let (parent, _) = store.create_session_with_parent(
            "Parent task".into(),
            None,
            "claude".into(),
            None,
            None,
            Some("auto".into()),
            WorkspaceSpec {
                path: "/tmp/repo".into(),
                repo_url: None,
            },
            SessionPolicy::default(),
            None,
            None,
        )?;
        let (child, _) = store.create_session_with_parent(
            "Codex audit".into(),
            Some(parent.thread_id.clone()),
            "codex".into(),
            None,
            None,
            Some("auto".into()),
            WorkspaceSpec {
                path: "/tmp/repo".into(),
                repo_url: None,
            },
            SessionPolicy::default(),
            None,
            Some(parent.session_id.clone()),
        )?;
        assert_eq!(
            child.parent_session_id.as_deref(),
            Some(parent.session_id.as_str())
        );

        // Running sets turn_started_at_ms; Idle clears it
        let (_, running) = store.set_state(&parent.session_id, SessionState::Running, None)?;
        assert!(running.turn_started_at_ms.is_some());
        let sum_with_snippet = store
            .set_last_summary(&parent.session_id, Some("Fixed EOF bug and added tests"))?
            .expect("summary");
        assert_eq!(
            sum_with_snippet.last_summary.as_deref(),
            Some("Fixed EOF bug and added tests")
        );
        let (_, idle) = store.set_state(&parent.session_id, SessionState::Idle, None)?;
        assert!(idle.turn_started_at_ms.is_none());

        // Archive & unarchive
        let archived = store.set_archived(&parent.session_id, true)?;
        assert!(archived.archived_at_ms.is_some());
        let restored = store.set_archived(&parent.session_id, false)?;
        assert!(restored.archived_at_ms.is_none());
        Ok(())
    }
}
