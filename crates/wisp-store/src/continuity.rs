//! The context snapshot is fingerprinted with the move preview, checked
//! again by begin_move, and imported in the same transaction as the session.
//! Never resolve a conflict by discarding either machine's history.
use super::*;
use wisp_proto::team::{Continuity, Directory, Entry};

fn directory(tx: &Connection) -> Result<Directory> {
    let stored: Option<String> = tx
        .query_row(
            "SELECT value_json FROM kv_settings WHERE key='agent_directory'",
            [],
            |r| r.get(0),
        )
        .optional()?;
    Ok(stored
        .map(|s| serde_json::from_str(&s))
        .transpose()?
        .unwrap_or_default())
}

pub(super) fn unlink(tx: &Connection, sid: &str) -> Result<()> {
    let mut d = directory(tx)?;
    if d.bindings.remove(sid).is_some() {
        d.revision += 1;
        save(tx, &d)?;
    }
    Ok(())
}

fn save(tx: &Connection, d: &Directory) -> Result<()> {
    tx.execute(
        "INSERT OR REPLACE INTO kv_settings(key,value_json) VALUES('agent_directory',?)",
        [serde_json::to_string(d)?],
    )?;
    Ok(())
}

fn entries(tx: &Connection, scope: &str) -> Result<Vec<Entry>> {
    let mut stmt =
        tx.prepare_cached("SELECT data FROM shared_entries WHERE scope=? ORDER BY cursor")?;
    let mut rows = stmt.query([scope])?;
    let mut data = Vec::new();
    while let Some(row) = rows.next()? {
        data.push(serde_json::from_str(&row.get::<_, String>(0)?)?)
    }
    Ok(data)
}

fn snapshot(tx: &Connection, s: &SessionSummary, anchor: bool) -> Result<Option<Continuity>> {
    let mut data = Continuity::default();
    let dir = directory(tx)?;
    if let Some(id) = dir.bindings.get(&s.session_id) {
        let profile = dir.people.get(id).context("Missing agent identity")?;
        data.identity = Some((id.clone(), profile.clone()));
        data.agent_notes = entries(tx, &format!("agent:{id}"))?;
    }
    if anchor {
        data.task_notes = entries(tx, &format!("task:{}", s.thread_id))?;
    }
    data.assignments =
        assignments::select(tx, "requester=?1 OR worker=?1", &s.session_id, u32::MAX)?;
    assignments::ensure_settled(tx, &s.session_id)?;
    Ok(
        (data.identity.is_some() || !data.task_notes.is_empty() || !data.assignments.is_empty())
            .then_some(data),
    )
}

impl Store {
    pub fn move_context(&self, s: &SessionSummary, anchor: bool) -> Result<Option<Continuity>> {
        snapshot(&self.lock_conn(), s, anchor)
    }
}

pub(super) fn confirm(tx: &Connection, b: &MigrationBundle) -> Result<()> {
    let anchor = b
        .task
        .as_ref()
        .map(|t| t.anchor == b.session.session_id)
        .unwrap_or(b.session.parent_session_id.is_none());
    let current = snapshot(tx, &b.session, anchor)?;
    if serde_json::to_vec(&current)? != serde_json::to_vec(&b.continuity)? {
        bail!("The agent or shared notes changed. Review the move again.")
    }
    Ok(())
}

fn import_entries(tx: &Connection, scope: &str, items: &[Entry]) -> Result<()> {
    for note in items {
        if !wisp_proto::is_safe_id(&note.id)
            || note.body.len() > 8192
            || note.revision == 0
            || note.cursor != 0
        {
            bail!("Invalid shared note in move.")
        }
        let revision = i64::try_from(note.revision)?;
        let data = serde_json::to_string(note)?;
        let exists: Option<String> = tx
            .query_row(
                "SELECT data FROM shared_entries WHERE scope=? AND id=? AND revision=?",
                params![scope, note.id, revision],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(previous) = exists {
            if previous != data {
                bail!("Note history differs between these hosts. Both copies were kept.")
            }
            continue;
        }
        if revision>1 && tx.execute("UPDATE shared_entries SET current=0 WHERE scope=? AND id=? AND current=1 AND revision=?",
            params![scope,note.id,revision-1])?!=1{bail!("Missing prior note revision.")}
        records::insert(
            tx,
            scope,
            note,
            &format!("import:{}:{revision}", note.id),
            "",
        )?;
    }
    Ok(())
}

pub(super) fn import(tx: &Connection, b: &MigrationBundle) -> Result<()> {
    let sid = &b.session.session_id;
    // A session can return after the operator unlinked it on the other host.
    if b.continuity.as_ref().is_none_or(|c| c.identity.is_none()) {
        unlink(tx, sid)?;
    }
    let Some(ctx) = &b.continuity else {
        return Ok(());
    };
    if let Some((id, profile)) = &ctx.identity {
        if !id.starts_with("agent_")
            || !wisp_proto::is_safe_id(id)
            || profile.name.trim().is_empty()
            || profile.name.chars().any(char::is_control)
            || profile.name.len() > 100
            || profile.instructions.len() > 4096
            || profile.purpose.len() > 500
        {
            bail!("Invalid identity in move.")
        }
        let mut d = directory(tx)?;
        // A guessed ID on another machine cannot join an existing profile
        // or silently inherit its private notes and lead designations.
        if let Some(old) = d.people.get(id) {
            if old != profile || d.bindings.get(sid) != Some(id) {
                bail!(
                    "This host already has a separate or changed identity. Unlink it before moving."
                )
            }
        } else if d
            .people
            .values()
            .any(|p| p.name.to_lowercase() == profile.name.to_lowercase())
        {
            bail!(
                "Another identity on this host uses that name. Rename or unlink it before moving."
            )
        }
        d.people.insert(id.clone(), profile.clone());
        d.bindings.insert(sid.clone(), id.clone());
        d.revision += 1;
        save(tx, &d)?;
        import_entries(tx, &format!("agent:{id}"), &ctx.agent_notes)?;
    }
    if !ctx.task_notes.is_empty() {
        if b.task.as_ref().is_some_and(|task| &task.anchor != sid)
            || b.session.parent_session_id.is_some()
        {
            bail!("Only the task owner can move its board.")
        }
        import_entries(
            tx,
            &format!("task:{}", b.session.thread_id),
            &ctx.task_notes,
        )?;
    }
    for a in &ctx.assignments {
        if a.report.phase.active()
            || !wisp_proto::is_safe_id(&a.id)
            || (&a.requester.session_id != sid
                && a.worker.as_ref().is_none_or(|w| &w.session_id != sid))
        {
            bail!("Invalid assignment history in move.")
        }
        if let Some(previous) = assignments::get(tx, &a.id)? {
            if &previous != a {
                bail!("An assignment has different outcomes on these hosts.")
            }
        } else {
            assignments::write(tx, a, false, false)?;
        }
    }
    Ok(())
}
