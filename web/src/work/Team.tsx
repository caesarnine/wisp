import React, { useCallback, useEffect, useRef, useState } from "react";
import { ArrowRight, ChevronRight, ContactRound, GitFork, RefreshCw, Square } from "lucide-react";
import { useStore } from "../store";
import type { SessionSummary } from "../types";
import { useWork } from "./context";
import { agentTitle, type Group } from "./model";
import { FollowUps, pending, type FollowUp } from "./FollowUps";
import { ManagerOptions } from "./ManagerOptions";
import { SharedNotes } from "./SharedNotes";
import {
  orderedAssignments,
  relatedAssignments,
  reportOrigin,
  reportState,
  type Participant,
  type Assignment,
  type AssignmentRow,
} from "./assignments";
import "./team.css";

interface Profile {
  name: string;
  purpose: string;
  instructions: string;
}

interface Snapshot {
  node: string;
  directory: {
    revision: number;
    people: Record<string, Profile>;
    bindings: Record<string, string>;
    leads: Record<string, string>;
    inboxes?: Record<string, string>;
  };
  assignments: Assignment[];
  watches?: FollowUp[];
  scopes: Partial<Record<string, string>>;
}

const active = (item: Assignment) =>
  ["preparing", "queued", "running", "needs_approval", "waiting", "stopping"].includes(item.report.phase);
const reveal = (e: React.SyntheticEvent<HTMLDetailsElement>) => {
  const el = e.currentTarget;
  if (el.open)
    requestAnimationFrame(() => {
      if (el.isConnected) el.scrollIntoView({ block: "nearest" });
    });
};

function useTeamRequest() {
  const { transport } = useStore();
  return useCallback(
    <T,>(session: SessionSummary, command: Record<string, unknown>) =>
      transport.work<T>(session.owner_node, {
        op: "team",
        session_id: session.session_id,
        generation: session.generation,
        command,
      }),
    [transport]
  );
}

// Query once per participating host, while the overview is actually open.
// Reports may be mirrored on the requester and the worker. Show one version.
export default function Team({
  group,
  session,
  focus,
}: {
  group: Group;
  session: SessionSummary;
  focus?: "knowledge" | "instructions" | "automations";
}) {
  const request = useTeamRequest();
  const { machines, assignments: fleet, open } = useWork();
  const [snapshots, setSnapshots] = useState(new Map<string, Snapshot>());
  const [errors, setErrors] = useState<string[]>([]);
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => setTick((n) => n + 1), []);
  const owners = new Map<string, SessionSummary>();
  for (const s of [...group.active, group.root, session]) {
    const host = machines.get(s.owner_node);
    if (host?.agent_protocol && host.access?.workspace !== false) owners.set(s.owner_node, s);
  }
  // Streaming text does not invalidate the directory.
  const version = JSON.stringify([
    group.task.project_id,
    group.task.revision,
    session.session_id,
    ...[...owners.keys()].sort(),
    ...group.active.map((s) => [s.session_id, s.owner_node, s.generation, s.state, s.pending_approvals]),
  ]);
  const byHost = useRef(owners);
  byHost.current = owners;
  useEffect(() => {
    let disposed = false;
    const hosts = Array.from(byHost.current.values());
    void Promise.allSettled(hosts.map((s) => request<Snapshot>(s, { action: "snapshot" }))).then((rows) => {
      if (disposed) return;
      const next = new Map<string, Snapshot>();
      const errors: string[] = [];
      rows.forEach((r, i) => {
        if (r.status === "fulfilled") next.set(r.value.node, r.value);
        else errors.push(hosts[i].owner_name + " · " + String(r.reason?.message || "Could not load agents"));
      });
      setSnapshots(next);
      setErrors(errors);
    });
    return () => {
      disposed = true;
    };
  }, [version, request, tick]);
  const assignments = orderedAssignments([
    { assignments: relatedAssignments(fleet, { thread: group.id }) },
    ...snapshots.values(),
  ]);
  const watches = Array.from(snapshots.values())
    .flatMap((row) => row.watches || [])
    .sort((a, b) => b.created_at_ms - a.created_at_ms);
  const running = assignments.some(active) || watches.some(pending);
  useEffect(() => {
    if (!running) return;
    const update = () => {
      if (!document.hidden) reload();
    };
    const timer = window.setInterval(update, 8000);
    document.addEventListener("visibilitychange", update);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, [running, reload]);
  const data = snapshots.get(session.owner_node);
  if (!owners.size) return null;
  return (
    <div className="team-tools">
      {!focus && <LeadLinks group={group} session={session} snapshots={snapshots} />}
      {focus && !data && !errors.length && <p role="status">Checking the Manager…</p>}
      {!focus && assignments.length > 0 && (
        <>
          <button className="w-btn" onClick={() => open({ kind: "work", thread: group.id })}>
            <GitFork size={15} /> View delegation tree
          </button>
          <Assignments items={assignments} reload={reload} />
        </>
      )}
      {(!focus || focus === "automations") && data?.watches && (
        <FollowUps
          focused={!!focus}
          key={"follow-ups-" + session.session_id}
          session={session}
          group={group}
          items={watches}
          assignments={assignments}
          jobs={assignments.filter(active)}
          request={request}
          reload={reload}
        />
      )}
      {(!focus || focus === "instructions") && data && (
        <Identity
          focused={!!focus}
          key={session.session_id}
          data={data}
          session={session}
          group={group}
          reload={reload}
        />
      )}
      {focus === "instructions" && data && <ManagerOptions session={session} reload={reload} />}
      {(!focus || focus === "knowledge") && data && (
        <SharedNotes
          focused={!!focus}
          session={session}
          group={group}
          scopes={data.scopes}
          home={snapshots.get(group.root.owner_node)?.scopes}
          request={request}
        />
      )}
      {errors.length > 0 && (
        <div className="team-line">
          <span role="alert">{errors.join(" · ")}</span>
          <button className="w-btn w-btn-sm" onClick={reload}>
            Retry
          </button>
        </div>
      )}
    </div>
  );
}

function LeadLinks({
  group,
  session,
  snapshots,
}: {
  group: Group;
  session: SessionSummary;
  snapshots: Map<string, Snapshot>;
}) {
  const { sessions, closeWorkbench, selectSession } = useStore();
  const { groups } = useWork();
  const leads: React.ReactNode[] = [];
  for (const scope of ["task", "project", "personal"]) {
    const home = snapshots.get(scope === "personal" ? session.owner_node : group.root.owner_node);
    const key = home?.scopes[scope];
    if (!key || !home) continue;
    const id = home.directory.leads[key];
    const name = home.directory.people[id]?.name;
    if (!name) continue;
    const targets = Array.from(sessions.values()).filter(
      (s) =>
        s.owner_node === home.node &&
        s.session_id !== session.session_id &&
        home.directory.bindings[s.session_id] === id &&
        !s.archived_at_ms &&
        !groups.get(s.thread_id)?.task.archived
    );
    if (!targets.length) continue;
    const label = scope === "personal" ? "Personal lead" : scope === "task" ? "Task lead" : "Project lead";
    const links = targets.map((s) => (
      <button
        className="team-link"
        key={s.session_id}
        onClick={() => {
          closeWorkbench();
          void selectSession(s.session_id);
        }}
      >
        {targets.length === 1 ? label + " · " + name : groups.get(s.thread_id)?.task.title || s.title} ·{" "}
        {s.owner_name}
      </button>
    ));
    leads.push(
      targets.length === 1 ? (
        <div key={scope}>{links}</div>
      ) : (
        <details key={scope} className="team-fold">
          <summary>
            {label}
            <span>{name}</span>
            <ChevronRight size={15} />
          </summary>
          {links}
        </details>
      )
    );
  }
  return <>{leads}</>;
}

function Assignments({ items, reload }: { items: AssignmentRow[]; reload: () => void }) {
  const { open, machines, readOnly, attention } = useWork();
  const { sessions, selectSession, closeWorkbench } = useStore();
  const request = useTeamRequest();
  const [stopping, setStopping] = useState<{ id: string; turn: number }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [expanded, setExpanded] = useState(false);
  const host = (p: Participant) =>
    machines.get(p.node)?.name || sessions.get(p.session_id)?.owner_name || p.node.slice(0, 10);
  async function stop(s: SessionSummary, id: string, turn: number) {
    setError("");
    setBusy(true);
    try {
      await request(s, { action: "stop", assignment_id: id, expected_turn: turn });
    } catch (e) {
      setError((e as Error).message + " Check current activity before trying again.");
    } finally {
      setBusy(false);
      setStopping(undefined);
      reload();
    }
  }
  function jump(p: Participant) {
    closeWorkbench();
    void selectSession(p.session_id);
  }
  function link(p: Participant) {
    const label = agentTitle(p, machines.get(p.node));
    return sessions.has(p.session_id) ? (
      <button className="team-link" onClick={() => jump(p)}>
        {label} · {host(p)}
      </button>
    ) : (
      <span>
        {label} · {host(p)}
      </span>
    );
  }
  const byId = new Map(items.map((row) => [row.id, row]));
  const visible = expanded ? items : items.filter((a, i) => i < 3 || active(a));
  const hidden = items.length - visible.length;
  return (
    <div className="assignment-list">
      <div className="team-line">
        <h4 className="w-work-heading">Assignments · {items.length}</h4>
        <button className="w-btn w-btn-xs" aria-label="Refresh assignments" onClick={reload}>
          <RefreshCw size={14} />
        </button>
      </div>
      {visible.map((a) => {
        const origin = reportOrigin(a, byId);
        const decision = attention.find((d) => d.approval && d.session.session_id === a.worker?.session_id);
        const from = sessions.get(a.requester.session_id);
        const access = machines.get(a.requester.node)?.access;
        const confirming = stopping?.id === a.id && stopping.turn === a.report.turn;
        const canStop =
          from &&
          !readOnly(a.requester.node) &&
          access?.prompt !== false &&
          access?.manage !== false &&
          !items.some((other) => other.parent_id === a.id && active(other)) &&
          ["queued", "running"].includes(a.report.phase);
        return (
          <details
            key={a.id}
            className="team-fold assignment"
            data-nested={a.depth > 0}
            style={a.depth ? { marginInlineStart: Math.min(3, a.depth) * 11 } : undefined}
            data-phase={origin.decision?.resolved ? "completed" : a.report.phase}
            onToggle={reveal}
          >
            <summary>
              <GitFork size={14} />
              <strong>{a.role}</strong>
              <span>{reportState(a, origin)}</span>
              <ChevronRight size={15} />
            </summary>
            <div className="team-stack">
              <div className="team-route assignment-route">
                {link(a.requester)} <ArrowRight size={14} />{" "}
                {a.worker ? link(a.worker) : "No confirmed worker"}
              </div>
              <p>{a.objective}</p>
              {a.acceptance && (
                <p>
                  <strong>Expected outcome</strong>
                  <br />
                  {a.acceptance}
                </p>
              )}
              {a.report.summary && <blockquote>{a.report.summary}</blockquote>}
              {a.report.evidence.length > 0 && (
                <p className="w-muted">
                  Recorded results at the time of this report. Check the current revision before relying on
                  them.
                </p>
              )}
              {a.report.evidence.map((e) => (
                <span className="w-mono" key={e.run_id}>
                  {e.exit_code == null ? "No exit code" : "Exit " + e.exit_code} ·{" "}
                  {machines.get(e.node)?.name || e.node.slice(0, 10)}
                  {e.revision && " · " + e.revision.slice(0, 10)} · {e.run_id.slice(0, 15)}
                </span>
              ))}
              {a.report.phase === "completed" && !a.report.evidence.length && (
                <p className="w-muted">Agent report only. No recorded check attached.</p>
              )}
              <div className="team-line">
                {machines.get((origin.worker || origin.requester).node)?.reports && (
                  <button
                    type="button"
                    className="w-btn w-btn-sm"
                    onClick={() => open({ kind: "report", id: origin.id })}
                  >
                    {origin.id === a.id ? "Open report" : "Original question"}
                  </button>
                )}
                {decision && (
                  <button
                    className="w-btn w-btn-sm"
                    onClick={() => open({ kind: "decision", id: decision.id })}
                  >
                    Review decision
                  </button>
                )}
                {from && a.worker && (
                  <button
                    className="w-btn w-btn-sm"
                    onClick={() => open({ kind: "exchange", session: from.session_id, message: a.id })}
                  >
                    View exchange
                  </button>
                )}
                {canStop && !confirming && (
                  <button
                    className="w-btn w-btn-sm"
                    disabled={busy}
                    onClick={() => setStopping({ id: a.id, turn: a.report.turn })}
                  >
                    <Square size={12} /> Stop assignment
                  </button>
                )}
              </div>
              {canStop && confirming && (
                <div className="team-stack">
                  <p>
                    Stop {a.worker?.title} on {a.worker && host(a.worker)}? Existing edits stay in place.
                  </p>
                  <div className="team-line">
                    <button className="w-btn" disabled={busy} onClick={() => setStopping(undefined)}>
                      Cancel
                    </button>
                    <button
                      className="w-btn team-danger"
                      disabled={busy}
                      onClick={() => void stop(from, a.id, a.report.turn)}
                    >
                      Confirm stop
                    </button>
                  </div>
                </div>
              )}
            </div>
          </details>
        );
      })}
      {hidden > 0 && (
        <button className="team-link" onClick={() => setExpanded(true)}>
          Show {hidden} earlier {hidden === 1 ? "assignment" : "assignments"}
        </button>
      )}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}

const empty: Profile = { name: "", purpose: "", instructions: "" };
function Identity({
  focused,
  session: s,
  group,
  data,
  reload,
}: {
  session: SessionSummary;
  group: Group;
  data: Snapshot;
  focused?: boolean;
  reload: () => void;
}) {
  const { readOnly, machines, refresh } = useWork();
  const { sessions, closeWorkbench, selectSession } = useStore();
  const request = useTeamRequest();
  const [form, setForm] = useState<Profile | null>(null);
  const [editing, setEditing] = useState("");
  const [base, setBase] = useState(0);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const d = data.directory;
  const id = d.bindings[s.session_id];
  const p = d.people[id];
  const allowed = !readOnly(s.owner_node) && machines.get(s.owner_node)?.access?.manage !== false;
  const changed = !!form && base !== d.revision;
  const other = Object.entries(d.bindings).filter(
    ([key, identity]) => identity === id && key !== s.session_id && sessions.has(key)
  );
  const lead = Object.entries(data.scopes)
    .filter(([scope, key]) => scope !== "agent" && key && id && d.leads[key] === id)
    .map(([scope]) => scope);
  function begin(update: boolean) {
    setBase(d.revision);
    setForm(update ? p : empty);
    setEditing(update ? id : "");
    setError("");
  }
  async function save(command: Record<string, unknown>) {
    setBusy(true);
    setError("");
    try {
      await request(s, { expected: d.revision, ...command });
      setForm(null);
      await refresh(s.owner_node);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
      reload();
    }
  }
  return (
    <details className="team-fold" open={focused || undefined} onToggle={reveal}>
      <summary>
        <ContactRound size={15} />
        Agent identity
        <span>
          {p?.name || (allowed ? "Set up" : "Unnamed")}
          {lead.length > 0 && " · Lead"}
        </span>
        <ChevronRight size={15} />
      </summary>
      <div className="team-stack">
        <strong>
          {s.title} · {s.owner_name}
        </strong>
        {p?.purpose && !form && <p>{p.purpose}</p>}
        {!p && !form && (
          <p className="w-muted">
            Give this agent a name and notes it can use in future conversations on this host.
          </p>
        )}
        {allowed && !form && (
          <div className="team-line">
            <button className="w-btn w-btn-sm" onClick={() => begin(!!p)} disabled={busy}>
              {p ? "Edit identity" : "Create identity"}
            </button>
            {Object.keys(d.people).length > 0 && (
              <select
                className="w-input"
                value={id || ""}
                aria-label="Use an existing identity"
                disabled={busy}
                onChange={(e) => void save({ action: "bind", identity_id: e.target.value || null })}
              >
                <option value="">{p ? "Unlink identity" : "Use existing…"}</option>
                {Object.entries(d.people).map(([key, profile]) => (
                  <option key={key} value={key}>
                    {profile.name}
                  </option>
                ))}
              </select>
            )}
          </div>
        )}
        {allowed && form && (
          <form
            className="team-stack"
            onSubmit={(e) => {
              e.preventDefault();
              if (changed || busy) return;
              void save({ action: "bind", identity_id: editing || null, profile: form, expected: base });
            }}
          >
            {changed && (
              <div className="team-stack" role="alert">
                <strong>The directory changed. Your draft is still here.</strong>
                {p ? (
                  <blockquote>{[p.name, p.purpose, p.instructions].filter(Boolean).join("\n")}</blockquote>
                ) : (
                  <p>This conversation has no linked identity.</p>
                )}
                {(id || "") === editing ? (
                  <button
                    type="button"
                    className="w-btn"
                    onClick={() => {
                      setBase(d.revision);
                      setError("");
                    }}
                  >
                    Keep my draft and review
                  </button>
                ) : (
                  <p>The linked identity changed. Copy your draft before closing this form.</p>
                )}
              </div>
            )}
            <label>
              Agent name
              <input
                className="w-input"
                autoComplete="off"
                required
                value={form.name}
                maxLength={100}
                disabled={busy}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
              />
            </label>
            <label>
              What to ask this agent
              <textarea
                className="w-input"
                rows={2}
                value={form.purpose}
                disabled={busy}
                onChange={(e) => setForm({ ...form, purpose: e.target.value })}
              />
            </label>
            <label>
              Standing instructions
              <textarea
                className="w-input"
                rows={3}
                value={form.instructions}
                disabled={busy}
                onChange={(e) => setForm({ ...form, instructions: e.target.value })}
              />
            </label>
            <p className="w-muted">
              Applies to every conversation linked to this identity. Permissions stay with each session.
            </p>
            <div className="team-line">
              <button
                className="w-btn"
                type="button"
                disabled={busy}
                onClick={() => {
                  setForm(null);
                  setError("");
                }}
              >
                Cancel
              </button>
              <button className="w-btn w-btn-primary" disabled={changed || busy || !form.name.trim()}>
                Save identity
              </button>
            </div>
          </form>
        )}
        {p && !form && (
          <>
            <div>
              <h3 className="w-work-heading">Lead for</h3>
              {(["task", "project", "personal"] as const).map((scope) => {
                const key = data.scopes[scope];
                if (!key || (scope !== "personal" && s.owner_node !== group.root.owner_node)) return null;
                const prior = d.leads[key];
                return (
                  <label className="w-work-check" key={scope}>
                    <input
                      type="checkbox"
                      disabled={!allowed || busy}
                      checked={prior === id}
                      onChange={(e) =>
                        void save({ action: "lead", scope, expected_scope: key, enabled: e.target.checked })
                      }
                    />
                    {scope === "personal"
                      ? "Personal work on " + s.owner_name
                      : scope === "project"
                        ? "Project · " + group.task.project
                        : "This task"}
                    {prior && prior !== id && (
                      <span className="w-muted">Replaces {d.people[prior]?.name}</span>
                    )}
                  </label>
                );
              })}
              <p className="w-muted">
                Type @{p.name} at the start of a message to reach this agent. Leads can also be reached by
                project name.
              </p>
            </div>
            {d.inboxes && (other.length > 0 || d.inboxes[id]) && (
              <div className="team-stack">
                <label className="w-work-check">
                  <input
                    type="checkbox"
                    disabled={!allowed || busy}
                    checked={d.inboxes[id] === s.session_id}
                    onChange={(e) => void save({ action: "inbox", enabled: e.target.checked })}
                  />
                  Default conversation for @{p.name}
                </label>
                <p className="w-muted">
                  {d.inboxes[id]
                    ? "Messages by name go to " +
                      (sessions.get(d.inboxes[id])?.title || "an unavailable conversation") +
                      "."
                    : "With several conversations, the sender must choose one."}
                </p>
              </div>
            )}
            {other.length > 0 && (
              <div>
                <h3 className="w-work-heading">Other conversations</h3>
                {other.map(([sid]) => (
                  <button
                    key={sid}
                    className="team-link"
                    onClick={() => {
                      closeWorkbench();
                      void selectSession(sid);
                    }}
                  >
                    {sessions.get(sid)?.title}
                  </button>
                ))}
              </div>
            )}
          </>
        )}
        {error && !changed && <p role="alert">{error}</p>}
      </div>
    </details>
  );
}
