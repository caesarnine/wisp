//! Each host keeps just the assignments it requested or accepted. The
//! recipient owns execution. Reservation, scope checks and transitions use
//! the same SQLite write lock as the durable inbox and outbox.
use super::*;
use wisp_proto::assignments::{
    Assignment, AssignmentSignal, MAX_ACTIVE, Participant, Phase, Report,
};
use wisp_proto::team::{DelegationLimits, Directory};

pub(super) const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS assignments(
    id TEXT PRIMARY KEY,
    requester TEXT NOT NULL, thread TEXT NOT NULL, parent TEXT,
    worker TEXT, worker_thread TEXT,
    active INTEGER NOT NULL, slots INTEGER NOT NULL, updated INTEGER NOT NULL,
    local_worker INTEGER NOT NULL DEFAULT 0,
    announce INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS assignment_feed (id INTEGER PRIMARY KEY, revision INTEGER NOT NULL);
INSERT OR IGNORE INTO assignment_feed(id,revision) VALUES (1,1);
CREATE TRIGGER IF NOT EXISTS assignment_added AFTER INSERT ON assignments
    BEGIN UPDATE assignment_feed SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS assignment_changed AFTER UPDATE ON assignments
    BEGIN UPDATE assignment_feed SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS assignment_removed AFTER DELETE ON assignments
    BEGIN UPDATE assignment_feed SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS decision_changed AFTER INSERT ON kv_settings WHEN NEW.key LIKE 'decision:%'
    BEGIN UPDATE assignment_feed SET revision=revision+1 WHERE id=1; END;
CREATE INDEX IF NOT EXISTS assignments_sender ON assignments(requester,active,updated);
CREATE INDEX IF NOT EXISTS assignments_thread ON assignments(thread,active,updated);
CREATE INDEX IF NOT EXISTS assignments_parent ON assignments(parent,active);
CREATE INDEX IF NOT EXISTS assignments_worker ON assignments(worker,active,updated);
CREATE INDEX IF NOT EXISTS assignments_worker_thread ON assignments(worker_thread,active,updated);
CREATE INDEX IF NOT EXISTS assignments_active ON assignments(updated) WHERE active=1;
CREATE UNIQUE INDEX IF NOT EXISTS assignments_one_turn ON assignments(worker)
    WHERE active=1 AND local_worker=1;
CREATE INDEX IF NOT EXISTS assignments_notices ON assignments(announce) WHERE announce=1;
CREATE TABLE IF NOT EXISTS command_receipts(
    session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
    run_id TEXT NOT NULL, exit_code INTEGER, finished_at_ms INTEGER NOT NULL,
    PRIMARY KEY(session_id,run_id)
);
";

pub(super) fn get(conn: &Connection, id: &str) -> Result<Option<Assignment>> {
    let raw: Option<String> = conn
        .query_row("SELECT data FROM assignments WHERE id=?", [id], |r| {
            r.get(0)
        })
        .optional()?;
    raw.map(|v| Ok(serde_json::from_str(&v)?)).transpose()
}

pub(super) fn select(
    conn: &Connection,
    condition: &str,
    arg: impl rusqlite::ToSql,
    limit: u32,
) -> Result<Vec<Assignment>> {
    let mut stmt = conn.prepare_cached(&format!(
        "SELECT data FROM assignments WHERE {condition}
         ORDER BY active DESC, updated DESC, id LIMIT ?2"
    ))?;
    let mut rows = stmt.query(params![arg, limit])?;
    let mut results = Vec::new();
    while let Some(row) = rows.next()? {
        results.push(serde_json::from_str(&row.get::<_, String>(0)?)?);
    }
    Ok(results)
}

pub(super) fn write(
    conn: &Connection,
    a: &Assignment,
    local_worker: bool,
    announce: bool,
) -> Result<()> {
    let w = a.worker.as_ref();
    conn.execute("INSERT INTO assignments(id,requester,thread,parent,worker,worker_thread,active,slots,updated,local_worker,announce,data)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
        worker=excluded.worker,worker_thread=excluded.worker_thread,active=excluded.active,updated=excluded.updated,
        local_worker=max(assignments.local_worker,excluded.local_worker),announce=max(assignments.announce,excluded.announce),
        data=excluded.data",
        params![a.id,a.requester.session_id,a.requester.thread_id,a.parent_id,w.map(|p|&p.session_id),w.map(|p|&p.thread_id),
            a.report.phase.active(),a.slots,a.report.updated_at_ms,local_worker,announce,serde_json::to_string(a)?])?;
    Ok(())
}

fn active_for(conn: &Connection, sid: &str) -> Result<Option<Assignment>> {
    Ok(select(conn, "active=1 AND local_worker=1 AND worker=?1", sid, 1)?.pop())
}

fn has_children(conn: &Connection, id: &str) -> Result<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM assignments WHERE parent=? AND active=1)",
        [id],
        |r| r.get(0),
    )?)
}

// A child may have finished but its result can still be waiting to cross
// the driver's acceptance boundary. Once delivered it must never hold up
// the parent just because an ACK is still in flight.
pub(super) fn waiting_for_result(conn: &Connection, id: &str) -> Result<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM assignments a WHERE a.parent=? AND (
         a.active=1 OR a.announce=1
         OR EXISTS(SELECT 1 FROM outbox o WHERE o.msg_id='res_' || a.id AND o.status='queued'
             AND NOT EXISTS(SELECT 1 FROM inbox i WHERE i.msg_id=o.msg_id))
         OR EXISTS(SELECT 1 FROM inbox i WHERE i.msg_id='res_' || a.id AND i.session_id=a.requester
             AND i.status IN ('pending','delivering','grouped'))))
         OR EXISTS(SELECT 1 FROM watches WHERE active=1 AND json_extract(data,'$.parent_id')=?1
             AND json_extract(data,'$.state')='watching')",
        [id],
        |r| r.get(0),
    )?)
}

fn policy_limits(
    conn: &Connection,
    sid: &str,
    parent: Option<&Assignment>,
) -> Result<(DelegationLimits, Option<String>)> {
    let dir: Directory = conn
        .query_row(
            "SELECT value_json FROM kv_settings WHERE key='agent_directory'",
            [],
            |row| row.get::<_, String>(0),
        )
        .optional()?
        .map(|s| serde_json::from_str(&s))
        .transpose()?
        .unwrap_or_default();
    let identity = dir
        .bindings
        .get(sid)
        .filter(|id| dir.managers.contains_key(*id));
    let mut limits = identity
        .and_then(|id| dir.managers.get(id))
        .map(|p| p.limits.clone())
        .unwrap_or_default();
    if let Some(inherited) = parent.and_then(|job| job.limits.as_ref()) {
        limits = limits.intersect(inherited);
    }
    if !limits.valid() {
        bail!("Invalid delegation limits. Ask the operator to review them.");
    }
    Ok((limits, identity.cloned()))
}

/// Share the same allowance across every conversation of a Manager. The
/// existing per-thread and reserved parent slot limits still apply.
fn budget(
    conn: &Connection,
    owner: &str,
    sid: &str,
    thread: &str,
    parent: Option<&Assignment>,
    can_spawn: bool,
) -> Result<(u32, u8, DelegationLimits)> {
    let (used, base) = base_budget(conn, owner, thread, parent, can_spawn)?;
    let (limits, identity) = policy_limits(conn, sid, parent)?;
    let limit = if limits.depth == 0 {
        0
    } else {
        base.min(limits.workers)
    };
    let identity_used = if let Some(id) = identity {
        conn.query_row(
            "SELECT coalesce(sum(1+slots),0) FROM assignments
          WHERE active=1 AND json_extract(data,'$.requester.node')=?1 AND requester IN (
            SELECT b.key FROM kv_settings k, json_each(k.value_json,'$.bindings') b
            WHERE k.key='agent_directory' AND b.value=?2)",
            params![owner, id],
            |r| r.get::<_, u32>(0),
        )?
    } else {
        0
    };
    let available = u32::from(limit)
        .saturating_sub(used)
        .min(u32::from(limits.workers).saturating_sub(identity_used));
    Ok((u32::from(limit) - available, limit, limits))
}

fn base_budget(
    conn: &Connection,
    owner: &str,
    thread: &str,
    parent: Option<&Assignment>,
    can_spawn: bool,
) -> Result<(u32, u8)> {
    if let Some(p) = parent {
        let limit = if p.report.phase == Phase::Running {
            p.slots
        } else {
            0
        };
        Ok((
            conn.query_row(
                "SELECT coalesce(sum(1+slots),0) FROM assignments WHERE active=1 AND parent=?",
                [&p.id],
                |r| r.get(0),
            )?,
            limit,
        ))
    } else {
        let used = conn.query_row(
            "SELECT coalesce(sum(1+slots),0) FROM assignments
             WHERE active=1 AND parent IS NULL AND thread=? AND json_extract(data,'$.requester.node')=?",
            params![thread,owner],
            |r| r.get(0),
        )?;
        Ok((used, if can_spawn { MAX_ACTIVE } else { 0 }))
    }
}

pub(super) fn ensure_settled(conn: &Connection, sid: &str) -> Result<()> {
    let pending: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM assignments a
        WHERE (a.requester=?1 OR a.worker=?1) AND
        (a.active=1 OR a.announce=1 OR EXISTS(SELECT 1 FROM outbox o
        WHERE o.msg_id='res_' || a.id AND o.status='queued')))",
        [sid],
        |r| r.get(0),
    )?;
    if pending {
        bail!(
            "Finish outstanding assignments and wait for result delivery before moving or deleting this session."
        )
    }
    Ok(())
}

fn check_worker(a: &Assignment, sid: &str, generation: u64) -> Result<()> {
    if a.worker
        .as_ref()
        .is_none_or(|w| w.session_id != sid || w.generation != generation)
    {
        bail!("Assignment belongs to a different session or generation.")
    }
    Ok(())
}

/// Do this inside receive_message so even two simultaneous deliveries have
/// exactly one effect. Strings in the message body are never interpreted.
pub(super) fn receive(
    conn: &Connection,
    target: &SessionSummary,
    env: &AgentEnvelope,
) -> Result<()> {
    let sid = &target.session_id;
    let from = |p: &Participant| {
        env.from.node == p.node
            && env.from.session_id.as_ref() == Some(&p.session_id)
            && env.thread_id == p.thread_id
    };
    if (env.msg_id.starts_with("res_asn_")
        || env
            .correlation_id
            .as_deref()
            .is_some_and(|id| id.starts_with("asn_")))
        && !matches!(env.assignment, Some(AssignmentSignal::Result { .. }))
    {
        bail!("Only a tracked result can answer an assignment.")
    }
    if env.assignment.is_some() || env.msg_id.starts_with("asn_") {
        if env.workspace_ref.is_some() || !env.attachments.is_empty() {
            bail!("Assignment notices may only contain text.")
        }
    }
    match &env.assignment {
        Some(AssignmentSignal::Result { report }) => {
            let id = env
                .correlation_id
                .as_deref()
                .context("Missing assignment ID")?;
            let mut a = get(conn, id)?.context("Unknown assignment")?;
            if env.msg_id != format!("res_{id}")
                || !a.worker.as_ref().is_some_and(from)
                || a.requester.session_id != *sid
                || a.requester.generation != target.generation
                || a.requester.thread_id != target.thread_id
                || report.phase.active()
                || report.summary.len() > 8192
                || report.evidence.len() > 12
                || env.priority != wisp_proto::DeliveryPriority::Normal
                || env.workspace_ref.is_some()
            {
                bail!("Report does not match the requested work.")
            }
            if a.report.phase.active() && report.version > a.report.version {
                a.report = report.clone();
                write(conn, &a, false, false)?;
            } else if &a.report != report {
                bail!("The assignment already has a different result.")
            }
        }
        Some(AssignmentSignal::Steer { id, turn }) => {
            let a = active_for(conn, sid)?.context("No active assignment here.")?;
            check_worker(&a, sid, target.generation)?;
            if a.id != *id
                || a.report.turn != *turn
                || !from(&a.requester)
                || a.report.phase != Phase::Running
                || env.correlation_id.is_some()
                || env.priority != wisp_proto::DeliveryPriority::Interrupt
            {
                bail!("Steer no longer targets this turn.")
            }
        }
        None if env.msg_id.starts_with("asn_") => {
            let a = active_for(conn, sid)?.context("This assignment is no longer queued.")?;
            check_worker(&a, sid, target.generation)?;
            if a.id != env.msg_id
                || !from(&a.requester)
                || env.correlation_id.is_some()
                || env.body != a.message()
                || a.report.phase != Phase::Queued
                || env.priority != wisp_proto::DeliveryPriority::Normal
                || env.workspace_ref.is_some()
            {
                bail!("This assignment changed before delivery.")
            }
        }
        None if env.priority == wisp_proto::DeliveryPriority::Interrupt
            && active_for(conn, sid)?.is_some() =>
        {
            bail!("Use wisp_steer with the current assignment ID.")
        }
        None => {}
    }
    Ok(())
}

impl Store {
    pub fn ensure_assignments_settled(&self, sid: &str) -> Result<()> {
        ensure_settled(&self.lock_conn(), sid)
    }

    /// Only the host's command runner writes this receipt. Provider tool
    /// outputs have the same event shape and are never proof of execution.
    pub fn finish_command(
        &self,
        session_id: &str,
        run_id: &str,
        output: serde_json::Value,
    ) -> Result<(EventRecord, SessionSummary)> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let exit = output["exit_code"].as_i64();
        let (ev, s) = append_event_tx(
            &tx,
            session_id,
            EventKind::ToolCallOutput {
                call_id: run_id.into(),
                output,
                is_error: exit != Some(0),
                parent_call_id: None,
            },
            None,
        )?;
        tx.execute("INSERT INTO command_receipts(session_id,run_id,exit_code,finished_at_ms) VALUES(?,?,?,?)",
            params![session_id,run_id,exit,ev.timestamp_ms])?;
        tx.commit()?;
        Ok((ev, s))
    }

    pub fn command_receipt(&self, sid: &str, run: &str) -> Result<Option<(Option<i64>, i64)>> {
        Ok(self.lock_conn().query_row("SELECT exit_code,finished_at_ms FROM command_receipts WHERE session_id=? AND run_id=?",
            params![sid,run],|r|Ok((r.get(0)?,r.get(1)?))).optional()?)
    }

    pub fn assignment(&self, id: &str) -> Result<Option<Assignment>> {
        get(&self.lock_conn(), id)
    }

    pub fn active_assignment(&self, sid: &str) -> Result<Option<Assignment>> {
        active_for(&self.lock_conn(), sid)
    }

    pub fn delegation_limits(&self, sid: &str) -> Result<DelegationLimits> {
        let conn = self.lock_conn();
        let parent = active_for(&conn, sid)?;
        Ok(policy_limits(&conn, sid, parent.as_ref())?.0)
    }

    pub fn delegation_budget(&self, owner: &str, sid: &str) -> Result<serde_json::Value> {
        let conn = self.lock_conn();
        let row = fetch_session_row(&conn, sid)?.context("Unknown session")?;
        let parent = active_for(&conn, sid)?;
        let (used, limit, limits) = budget(
            &conn,
            owner,
            sid,
            &row.summary.thread_id,
            parent.as_ref(),
            row.policy.can_spawn,
        )?;
        let access = row.policy.coordination();
        let available = if access.assign || access.spawn {
            u32::from(limit).saturating_sub(used)
        } else {
            0
        };
        Ok(
            serde_json::json!({"assignment_id":parent.as_ref().map(|p|&p.id),"limit":limit,
            "available":available,"may_reserve_slots":access.spawn && available>1 && limits.depth>1, "limits":limits}),
        )
    }

    pub fn assignment_revision(&self) -> Result<i64> {
        Ok(self.lock_conn().query_row(
            "SELECT revision FROM assignment_feed WHERE id=1",
            [],
            |r| r.get(0),
        )?)
    }

    /// Cursor by immutable ID. In-flight reports can change while paging.
    pub fn assignment_page(&self, after: &str, limit: u32) -> Result<Vec<Assignment>> {
        let conn = self.lock_conn();
        let mut stmt =
            conn.prepare_cached("SELECT data FROM assignments WHERE id > ?1 ORDER BY id LIMIT ?2")?;
        let mut rows = stmt.query(params![after, limit.min(100)])?;
        let mut results = Vec::new();
        while let Some(row) = rows.next()? {
            results.push(serde_json::from_str(&row.get::<_, String>(0)?)?);
        }
        Ok(results)
    }

    /// The worker owns its report. A reservation with no confirmed worker
    /// belongs to its requester. Prefer unresolved work to routine history.
    pub fn briefing_assignments(
        &self,
        owner: &str,
        since: i64,
        limit: u32,
    ) -> Result<Vec<Assignment>> {
        let conn = self.lock_conn();
        let mut stmt=conn.prepare_cached(
            "SELECT a.data FROM assignments a LEFT JOIN kv_settings d ON d.key='decision:'||a.id
             WHERE coalesce(json_extract(a.data,'$.worker.node'),json_extract(a.data,'$.requester.node'))=?1
             AND (a.active=1 OR a.updated>=?2 OR (json_extract(a.data,'$.report.phase') IN ('blocked','failed','unknown','completed')
             AND NOT (coalesce(json_extract(d.value_json,'$.resolved'),0)=1 AND json_extract(d.value_json,'$.version')=json_extract(a.data,'$.report.version'))))
             ORDER BY (json_extract(a.data,'$.report.phase') IN ('blocked','failed','unknown') AND coalesce(json_extract(d.value_json,'$.resolved'),0)=0) DESC,
                a.active DESC,a.updated DESC,a.id LIMIT ?3")?;
        let rows = stmt.query_map(params![owner, since, limit.clamp(1, 201)], |r| {
            r.get::<_, String>(0)
        })?;
        rows.map(|row| Ok(serde_json::from_str(&row?)?)).collect()
    }

    pub fn session_assignments(&self, sid: &str) -> Result<Vec<Assignment>> {
        select(&self.lock_conn(), "requester=?1 OR worker=?1", sid, 40)
    }

    pub fn task_assignments(&self, thread: &str) -> Result<Vec<Assignment>> {
        select(
            &self.lock_conn(),
            "thread=?1 OR worker_thread=?1",
            thread,
            100,
        )
    }

    /// Reserve the parent's share before any network call. A newly launched
    /// coordinator can subdivide only the slots explicitly reserved for it.
    /// This also works on peers that have no connection to the root host.
    pub fn reserve_assignment(&self, a: &Assignment) -> Result<Option<Assignment>> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(prior) = get(&tx, &a.id)? {
            if prior.fingerprint != a.fingerprint
                || prior.requester.session_id != a.requester.session_id
            {
                bail!("request_id already used for different work")
            }
            return Ok(Some(prior));
        }
        let sid = &a.requester.session_id;
        let row = fetch_session_row(&tx, sid)?.context("Unknown requester")?;
        if row.summary.generation != a.requester.generation
            || row.summary.thread_id != a.requester.thread_id
            || matches!(
                row.summary.state,
                SessionState::Moved | SessionState::Migrating
            )
        {
            bail!("Requester moved. Check its current owner.")
        }
        let parent = active_for(&tx, sid)?;
        if parent.as_ref().map(|p| &p.id) != a.parent_id.as_ref() {
            bail!("Delegation changed. Check wisp_context again.")
        }
        if parent
            .as_ref()
            .map(Assignment::child_ancestors)
            .unwrap_or_default()
            != a.ancestors
        {
            bail!("The delegation chain changed.")
        }
        let (used, limit, limits) = budget(
            &tx,
            &a.requester.node,
            sid,
            &a.requester.thread_id,
            parent.as_ref(),
            row.policy.can_spawn,
        )?;
        if a.limits != limits.child() || !limits.permits(&a.destination) {
            bail!("Delegation limits changed. Review the allowed machines and environments.")
        }
        if a.slots > 0 && limits.depth < 2 {
            bail!("No further delegation depth for this assignment.");
        }
        if limit == 0 {
            bail!("No further delegation slots for this session.")
        }
        if used + 1 + u32::from(a.slots) > u32::from(limit) {
            bail!(
                "Delegation limit reached ({used}/{limit} slots in use). Wait for a result or use fewer slots."
            )
        }
        write(&tx, a, false, false)?;
        tx.commit()?;
        Ok(None)
    }

    /// Prepare both sides before the normal, durable assignment message is
    /// posted. Binding a worker does not itself wake a subprocess.
    pub fn bind_worker(
        &self,
        mut a: Assignment,
        worker: Participant,
        local: bool,
    ) -> Result<Assignment> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(current) = get(&tx, &a.id)? {
            if current.requester != a.requester
                || current.fingerprint != a.fingerprint
                || current.destination != worker.node
                || current.worker.as_ref().is_some_and(|w| w != &worker)
            {
                bail!("Conflicting assignment")
            }
            if current.report.phase != Phase::Preparing {
                return Ok(current);
            }
            a = current;
        }
        if local {
            let row = fetch_session_row(&tx, &worker.session_id)?.context("Unknown worker")?;
            let archived: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM kv_settings
                 WHERE key=? AND json_extract(value_json,'$.archived')=1)",
                [format!("task:{}", row.summary.thread_id)],
                |r| r.get(0),
            )?;
            if archived || row.summary.archived_at_ms.is_some() {
                bail!("Restore the archived task or agent before assigning work.")
            }
            if !matches!(row.summary.state, SessionState::Idle | SessionState::Cold)
                || row.summary.pending_approvals > 0
                || row.summary.generation != worker.generation
                || row.summary.thread_id != worker.thread_id
                || (row.policy.replies_only
                    && (worker.generation != 1
                        || !exchanges::permits_opening(
                            &tx,
                            &worker.session_id,
                            &a.requester.node,
                            &a.requester.session_id,
                            &a.id,
                            &a.message(),
                        )?))
                || active_for(&tx, &worker.session_id)?.is_some()
            {
                bail!("Choose a free agent with an open inbox.")
            }
        }
        a.worker = Some(worker);
        a.update(Phase::Queued, String::new());
        write(&tx, &a, local, false)?;
        tx.commit()?;
        Ok(a)
    }

    /// Crossing into a driver and recording which turn belongs to the
    /// assignment must agree, even if the daemon stops right afterwards.
    pub fn begin_message(&self, sid: &str, env: &AgentEnvelope) -> Result<Option<String>> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut started = None;
        if let Some(mut a) = active_for(&tx, sid)? {
            let first = a.report.phase == Phase::Queued && a.id == env.msg_id;
            let child = matches!(env.assignment, Some(AssignmentSignal::Result { .. }))
                && a.report.phase == Phase::Waiting
                && env
                    .correlation_id
                    .as_deref()
                    .map(|id| get(&tx, id))
                    .transpose()?
                    .flatten()
                    .is_some_and(|sub| sub.parent_id.as_ref() == Some(&a.id));
            if first || child {
                a.report.turn += 1;
                a.update(Phase::Running, String::new());
                write(&tx, &a, true, false)?;
                started = Some(a.id);
            }
        }
        if started.is_none() && env.msg_id.starts_with("asn_") {
            tx.execute(
                "UPDATE inbox SET status='cancelled' WHERE msg_id=?",
                [&env.msg_id],
            )?;
            tx.commit()?;
            bail!("Assignment withdrawn before starting.")
        }
        tx.execute(
            "UPDATE inbox SET status='unknown' WHERE msg_id=?",
            [&env.msg_id],
        )?;
        tx.commit()?;
        Ok(started)
    }

    /// Optimistic updates also prevent a delayed stop or old status response
    /// from relabeling work completed in the meantime.
    pub fn update_assignment(
        &self,
        previous: &Assignment,
        report: Report,
        announce: bool,
    ) -> Result<Assignment> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut a = get(&tx, &previous.id)?.context("Unknown assignment")?;
        if a != *previous || !a.report.phase.active() || report.version <= a.report.version {
            bail!("Assignment changed. Refresh before acting.")
        }
        if (!report.phase.active() || report.phase == Phase::Stopping) && has_children(&tx, &a.id)?
        {
            bail!("There is still delegated work in progress.")
        }
        a.report = report;
        if !a.report.phase.active() {
            tx.execute(
                "UPDATE inbox SET status='cancelled' WHERE msg_id=? AND status='pending'",
                [&a.id],
            )?;
        }
        write(&tx, &a, false, announce)?;
        tx.commit()?;
        Ok(a)
    }

    pub fn awaiting_children(&self, id: &str) -> Result<bool> {
        waiting_for_result(&self.lock_conn(), id)
    }

    pub fn pending_results(&self) -> Result<Vec<Assignment>> {
        select(&self.lock_conn(), "announce=1 AND local_worker=1", "", 32)
    }

    pub fn result_posted(&self, id: &str) -> Result<()> {
        self.lock_conn()
            .execute("UPDATE assignments SET announce=0 WHERE id=?", [id])?;
        Ok(())
    }

    /// Only work still on the safe side of the driver boundary is eligible.
    /// Never skip over a previous message or replay an unknown acceptance.
    pub fn pending_assignment_sessions(&self) -> Result<Vec<String>> {
        let conn = self.lock_conn();
        let mut stmt=conn.prepare("SELECT s.session_id FROM sessions s JOIN inbox i
          ON i.rowid=(SELECT rowid FROM inbox WHERE session_id=s.session_id AND status='pending'
             ORDER BY received_at_ms,rowid LIMIT 1)
          WHERE s.state='cold' AND (i.msg_id GLOB 'asn_*' OR json_extract(i.envelope_json,'$.assignment.kind')='result')")?;
        Ok(stmt
            .query_map([], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?)
    }

    /// If a requester went away before sending the dispatch, a cold worker
    /// must not remain reserved forever. A late dispatch will be rejected.
    pub fn expire_reservations(&self, now: i64) -> Result<()> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute(
            "DELETE FROM opening_messages WHERE expires_at_ms < ?",
            [now],
        )?;
        let cutoff = now.saturating_sub(300_000);
        let stale = select(
            &tx,
            "active=1 AND json_extract(data,'$.report.phase')='queued' AND (
            (local_worker=1 AND updated < ?1 AND NOT EXISTS(SELECT 1 FROM inbox WHERE msg_id=assignments.id))
            OR EXISTS(SELECT 1 FROM outbox WHERE msg_id=assignments.id AND status IN ('failed','expired')))",
            cutoff, 64,
        )?;
        for mut a in stale {
            a.update(
                Phase::Unknown,
                "The assignment was not confirmed. Check the destination before retrying.".into(),
            );
            write(&tx, &a, false, false)?;
        }
        // A declined dispatch or expired result can otherwise leave a
        // coordinator waiting forever for a turn that cannot start.
        let waiting = select(
            &tx,
            "active=1 AND local_worker=1 AND json_extract(data,'$.report.phase')='waiting'
             AND updated < ?1 AND NOT EXISTS(
                SELECT 1 FROM assignments child WHERE child.parent=assignments.id AND child.active=1)",
            cutoff, 64,
        )?;
        for mut a in waiting {
            if !waiting_for_result(&tx, &a.id)? {
                a.update(Phase::Unknown, "No further replies were confirmed. Inspect the delegated work before continuing.".into());
                write(&tx, &a, false, true)?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    pub fn reconcile_assignments(&self, node: &str) -> Result<()> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let active = select(
            &tx,
            "active=1 AND (local_worker=1 OR worker IS NULL OR
             (json_extract(data,'$.requester.node')=?1 AND NOT EXISTS(SELECT 1 FROM outbox WHERE msg_id=assignments.id)))",
            node, u32::MAX,
        )?;
        for mut a in active {
            if a.report.phase == Phase::Waiting {
                continue;
            }
            if a.report.phase == Phase::Queued
                && (a.requester.node != node
                    || tx.query_row(
                        "SELECT EXISTS(SELECT 1 FROM outbox WHERE msg_id=?)",
                        [&a.id],
                        |r| r.get::<_, bool>(0),
                    )?)
            {
                continue;
            }
            // A pull request monitor needs only an idempotent read after
            // restart. Keep its reservation until CI, review, stop or expiry.
            // Never resume an interrupted agent turn, check or publication.
            if a.report.phase == Phase::Running
                && let Some(worker) = &a.worker
                && worker.node == node
                && tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM sessions s JOIN kv_settings k
                      ON k.key='execution:'||s.session_id
                      WHERE s.session_id=?1 AND s.generation=?2 AND s.thread_id=?3
                      AND json_extract(k.value_json,'$.session')=s.session_id
                      AND json_extract(k.value_json,'$.generation')=s.generation
                      AND json_extract(k.value_json,'$.state')='monitoring'
                      AND json_extract(k.value_json,'$.assignment')=?4
                      AND json_type(k.value_json,'$.pr')='object')",
                    params![
                        worker.session_id,
                        i64::try_from(worker.generation).ok(),
                        worker.thread_id,
                        a.id
                    ],
                    |r| r.get::<_, bool>(0),
                )?
            {
                continue;
            }
            if waiting_for_result(&tx, &a.id)? {
                a.update(
                    Phase::Waiting,
                    "Interrupted while awaiting other agents.".into(),
                );
            } else {
                a.update(Phase::Unknown,"Host restarted before a result was recorded. Inspect the work before retrying.".into());
            }
            let notify = a.worker.is_some()
                && a.destination == node
                && !a.report.phase.active()
                && tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM inbox WHERE msg_id=?)",
                    [&a.id],
                    |r| r.get::<_, bool>(0),
                )?;
            write(&tx, &a, false, notify)?;
        }
        tx.commit()?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use wisp_proto::{ActorRef, DeliveryPriority, TargetRef};

    // The requester can disappear before dispatch, after inserting the
    // message, or during the worker's first turn. Only the middle state
    // is safe to resume. This simulates the worker's database on its own.
    #[test]
    fn recover_only_received_unstarted_assignments() -> Result<()> {
        let store = Store::open_in_memory()?;
        let (mut session, _) = store.create_session(
            "Reviewer".into(),
            None,
            "mock".into(),
            WorkspaceSpec {
                path: "/tmp".into(),
                repo_url: None,
            },
            SessionPolicy::default(),
            None,
        )?;
        session.owner_node = "studio".into();
        let sid = &session.session_id;
        let bind = |id: &str| {
            let a = Assignment {
                limits: None,
                environment: None,
                id: id.into(),
                fingerprint: id.into(),
                requester: Participant {
                    node: "laptop".into(),
                    session_id: "author".into(),
                    thread_id: "source".into(),
                    title: "Author".into(),
                    generation: 1,
                },
                destination: "studio".into(),
                task_home: "laptop".into(),
                parent_id: None,
                ancestors: vec![],
                worker: None,
                role: "Review".into(),
                objective: "Check the patch.".into(),
                acceptance: String::new(),
                slots: 0,
                created_at_ms: now_ms(),
                report: Report {
                    version: 0,
                    turn: 0,
                    phase: Phase::Preparing,
                    forwarded_from: None,
                    choices: vec![],
                    updated_at_ms: now_ms(),
                    summary: String::new(),
                    evidence: vec![],
                },
            };
            store.bind_worker(a, Participant::from(&session), true)
        };
        let message = |a: &Assignment| AgentEnvelope {
            msg_id: a.id.clone(),
            correlation_id: None,
            assignment: None,
            address: None,
            thread_id: a.requester.thread_id.clone(),
            from: ActorRef {
                node: a.requester.node.clone(),
                session_id: Some(a.requester.session_id.clone()),
                label: a.requester.title.clone(),
            },
            to: TargetRef::Session {
                session_id: sid.clone(),
            },
            priority: DeliveryPriority::Normal,
            body: a.message(),
            workspace_ref: None,
            attachments: vec![],
            hop_count: 1,
            expires_at_ms: now_ms() + 3_600_000,
        };

        let missing = bind("asn_missing")?;
        store.reconcile_assignments("studio")?;
        store.expire_reservations(missing.report.updated_at_ms + 299_999)?;
        assert_eq!(store.active_assignment(sid)?, Some(missing.clone()));
        store.expire_reservations(missing.report.updated_at_ms + 300_001)?;
        assert!(store.active_assignment(sid)?.is_none());
        let expired = store.assignment(&missing.id)?.unwrap();
        assert_eq!(expired.report.phase, Phase::Unknown);
        assert!(store.pending_results()?.is_empty());

        let queued = bind("asn_stopped")?;
        store.receive_message(sid, &message(&queued))?;
        let mut stopped = queued.clone();
        stopped.update(Phase::Stopped, "Cancelled before dispatch.".into());
        store.update_assignment(&queued, stopped.report, true)?;
        assert!(store.pending_assignment_sessions()?.is_empty());
        assert_eq!(store.reply_hops(sid, &queued.id, "laptop", "author")?, 2);
        assert_eq!(store.pending_results()?[0].id, queued.id);
        store.result_posted(&queued.id)?;

        let next = bind("asn_received")?;
        assert!(store.receive_message(sid, &message(&missing)).is_err());
        let env = message(&next);
        assert!(store.receive_message(sid, &env)?.is_some());
        store.reconcile_assignments("studio")?;
        store.expire_reservations(next.report.updated_at_ms + 300_001)?;
        assert_eq!(store.active_assignment(sid)?, Some(next.clone()));
        assert_eq!(store.pending_assignment_sessions()?, vec![sid.clone()]);
        let claimed = store.claim_next_pending_inbox(sid)?.unwrap();
        assert_eq!(store.begin_message(sid, &claimed)?, Some(next.id.clone()));

        for _ in 0..2 {
            store.reconcile_after_restart()?;
            store.reconcile_assignments("studio")?;
            assert!(store.pending_assignment_sessions()?.is_empty());
            assert!(store.receive_message(sid, &env)?.is_none());
            assert!(store.claim_next_pending_inbox(sid)?.is_none());
        }
        let notices = store.pending_results()?;
        assert_eq!(notices.len(), 1);
        assert_eq!(notices[0].id, next.id);
        assert_eq!(notices[0].report.phase, Phase::Unknown);
        store.result_posted(&next.id)?;
        assert!(store.pending_results()?.is_empty());
        Ok(())
    }
}
