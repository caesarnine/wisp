import { lazy, Suspense, useState } from "react";
import {
  ArrowLeft,
  ArrowUpRight,
  Check,
  ChevronRight,
  GitFork,
  MessageCircleQuestion,
  MessagesSquare,
  RefreshCw,
  Send,
} from "lucide-react";
import type { SessionSummary } from "../types";
import { useStore } from "../store";
import { tabState } from "../utils/storage";
import { useWork } from "./context";
import {
  actionable,
  relatedAssignments,
  reportOrigin,
  reportOwner,
  reportState,
  type Assignment,
  type AssignmentRow,
  type Decision,
  type Participant,
} from "./assignments";
import { useDelivery } from "./delivery";

const AssignmentBoard = lazy(() => import("./SharedNotes").then((mod) => ({ default: mod.AssignmentNotes })));

function AssignmentNotes({ session, id }: { session: SessionSummary; id: string }) {
  const [visible, show] = useState(false);
  return (
    <details className="team-tools team-fold" onToggle={(e) => show(e.currentTarget.open)}>
      <summary>
        <MessagesSquare size={15} />
        Assignment notes
        <span />
        <ChevronRight size={15} />
      </summary>
      {visible && (
        <Suspense fallback={<p className="w-muted">Loading notes…</p>}>
          <AssignmentBoard session={session} id={id} />
        </Suspense>
      )}
    </details>
  );
}

export function Coverage() {
  const { hostPeers } = useStore();
  const { machines, errors } = useWork();
  const issues = hostPeers.flatMap((p) => {
    const m = machines.get(p.endpoint_id);
    const reason =
      errors.has(p.endpoint_id) || (!p.online && !p.is_local)
        ? "offline"
        : !m
          ? "checking"
          : m.access?.workspace === false
            ? "reports private"
            : m.report_error
              ? "reports unavailable"
              : !m.reports
                ? "update host for reports"
                : "";
    return reason ? [p.label + " · " + reason] : [];
  });
  return issues.length ? <p className="coverage-note">Partial view · {issues.join(" · ")}</p> : null;
}
function useParticipant() {
  const { machines, errors, open } = useWork();
  const { sessions, selectSession, closeWorkbench, setMobileNewSheetOpen } = useStore();
  return (a: Participant) => {
    const machine = machines.get(a.node);
    const s = sessions.get(a.session_id);
    const known = s?.owner_node === a.node && (!a.generation || a.generation === s.generation);
    const host = machine?.name || (known && s?.owner_name) || a.node.slice(0, 9);
    const name = machine?.agent_names?.[a.session_id] || (known && s?.title) || a.title;
    function visit() {
      if (!known) return;
      open(null);
      closeWorkbench();
      setMobileNewSheetOpen(false);
      void selectSession(a.session_id);
    }
    return { host, name, known, visit, available: known && !!machine && !errors.has(a.node) };
  };
}

function AgentLink({ agent, label }: { agent: Participant; label: string }) {
  const { host, name, known, available, visit } = useParticipant()(agent);
  return (
    <button className="report-contact" onClick={visit} disabled={!known}>
      <span>
        {label}
        <strong>
          {name} · {host}
        </strong>
        {!known ? "Conversation unavailable" : !available ? "Last known state" : ""}
      </span>
      {known && <ArrowUpRight size={15} />}
    </button>
  );
}

export function Branch({
  rows,
  selected,
  foldable = false,
}: {
  rows: AssignmentRow[];
  selected?: string;
  foldable?: boolean;
}) {
  const [folded, fold] = useState(new Set<string>());
  const parents = new Set(rows.map((row) => row.parent_id));
  const hidden = new Set<string>();
  const participant = useParticipant();
  const { open, assignments } = useWork();
  const byId = new Map(assignments.map((row) => [row.id, row]));
  const roots = rows.filter((row) => !row.depth);
  return (
    <div className="report-branch">
      {rows.map((row) => {
        if (row.parent_id && (hidden.has(row.parent_id) || folded.has(row.parent_id))) {
          hidden.add(row.id);
          return null;
        }
        const owner = row.worker && participant(row.worker);
        const root = !row.depth && participant(row.requester);
        const origin = reportOrigin(row, byId);
        const blocked = actionable(origin) && !origin.checkingDecision && !origin.decision?.resolved;
        return (
          <div
            key={row.id}
            className="branch-step"
            style={{ "--branch-level": Math.min(row.depth, 5) } as React.CSSProperties}
          >
            {root && (
              <>
                {row.parent_id && <div className="coverage-note">Parent assignment unavailable</div>}
                <button className="branch-contact" disabled={!root.known} onClick={root.visit}>
                  <span className="branch-dot" />
                  <span>
                    {root.name} · {root.host}
                  </span>
                  {root.known && <ArrowUpRight size={13} />}
                </button>
              </>
            )}
            {foldable && parents.has(row.id) && (
              <button
                className="branch-fold nav-icon"
                aria-label={(folded.has(row.id) ? "Expand " : "Collapse ") + row.role}
                aria-expanded={!folded.has(row.id)}
                onClick={() =>
                  fold((old) => {
                    const next = new Set(old);
                    if (next.has(row.id)) next.delete(row.id);
                    else next.add(row.id);
                    return next;
                  })
                }
              >
                <ChevronRight size={13} />
              </button>
            )}
            <button
              className="branch-item"
              data-current={selected === row.id}
              data-blocked={blocked && origin.id === row.id}
              onClick={() => open({ kind: "report", id: row.id })}
            >
              <span className="branch-dot" />
              <span className="branch-copy">
                <span className="sr-only">Inspect </span>
                <strong>{row.role}</strong>
                <span>
                  {owner
                    ? owner.name === row.role
                      ? owner.host
                      : owner.name + " · " + owner.host
                    : "No worker confirmed"}
                </span>
                {owner && !owner.available && <span>Worker unavailable</span>}
                <small>
                  {reportState(row, origin)}
                  {row.slots &&
                  ["preparing", "queued", "running", "needs_approval", "waiting", "stopping"].includes(
                    row.report.phase
                  )
                    ? " · " + row.slots + " extra reserved"
                    : ""}
                </small>
              </span>
              <ChevronRight size={14} />
            </button>
          </div>
        );
      })}
      {!roots.length && <p className="w-muted">No assignments in this view.</p>}
    </div>
  );
}

export function WorkList({ thread }: { thread?: string }) {
  const { assignments, refresh, machines, open, groups } = useWork();
  const [all, showAll] = useState(!thread);
  const [limit, setLimit] = useState(30);
  const [busy, wait] = useState(false);
  const rows = !all && thread ? relatedAssignments(assignments, { thread }) : assignments;
  const checked = [...machines.values()].flatMap((m) =>
    m.reports && m.reports_checked_at_ms ? [m.reports_checked_at_ms] : []
  );
  return (
    <div className="w-work-body work-list">
      <div className="report-actions">
        {thread && (
          <button className="w-btn" onClick={() => showAll(!all)}>
            {all ? "This task" : "All projects"}
          </button>
        )}
        <button
          className="w-btn w-btn-ghost"
          disabled={busy}
          onClick={async () => {
            wait(true);
            try {
              await Promise.all([...machines.keys()].map(refresh));
            } finally {
              wait(false);
            }
          }}
        >
          <RefreshCw size={14} /> Refresh work
        </button>
      </div>
      <Coverage />
      {checked.length > 0 && (
        <span className="w-muted">Last checked · {new Date(Math.min(...checked)).toLocaleString()}</span>
      )}
      <h3 className="w-work-heading">
        {!all && thread ? groups.get(thread)?.task.title : "All projects"} · {rows.length} assignments
      </h3>
      <Branch rows={rows.slice(0, limit)} />
      {rows.length > limit && (
        <button className="w-btn" onClick={() => setLimit(limit + 30)}>
          Show more assignments
        </button>
      )}
      <button className="w-btn w-btn-ghost" onClick={() => open({ kind: "attention" })}>
        Needs attention
      </button>
    </div>
  );
}

export function DelegationRail() {
  const { workbenchOpen } = useStore();
  const { assignments, current, open } = useWork();
  if (workbenchOpen || !current || !assignments.length) return null;
  const rows = relatedAssignments(assignments, { thread: current.id });
  if (!rows.length) return null;
  const byId = new Map(assignments.map((row) => [row.id, row]));
  const issues = rows.filter(
    (a) => actionable(a) && !a.checkingDecision && !a.decision?.resolved && reportOrigin(a, byId).id === a.id
  );
  return (
    <aside className="delegation-rail" aria-label="Delegation">
      <header>
        <GitFork size={16} />
        <h2>Delegation</h2>
        <button
          className="w-btn w-btn-xs w-btn-ghost"
          onClick={() => open({ kind: "work", thread: current.id })}
        >
          View all
        </button>
      </header>
      <Coverage />
      {issues.slice(0, 2).map((a) => (
        <button key={a.id} className="report-prompt" onClick={() => open({ kind: "report", id: a.id })}>
          <span>
            <MessageCircleQuestion size={15} /> Needs you
          </span>
          <strong>{a.report.summary || a.objective}</strong>
          <small>
            Review report <ChevronRight size={13} />
          </small>
        </button>
      ))}
      <Branch rows={rows.slice(0, 12)} />
      {rows.length > 12 && (
        <button className="w-btn" onClick={() => open({ kind: "work", thread: current.id })}>
          All {rows.length} assignments
        </button>
      )}
    </aside>
  );
}

export function DecisionForm({ job, inline = false }: { job: Assignment; inline?: boolean }) {
  const { showToast, transport } = useStore();
  const { readOnly, machines, refresh, errors, open, navigate } = useWork();
  const review = job.report.phase === "completed";
  const source = reportOwner(job);
  const target = useParticipant()(source);
  const host = machines.get(source.node);
  const decision = job.decision;
  const allowed = host?.reports && !readOnly(source.node) && host.access?.manage && !errors.has(source.node);
  const canReply = !review && !!job.worker && !!host?.access?.prompt && target.available;
  const key = "wisp.decision." + source.node + "." + job.id + "." + job.report.version;
  const [text, write] = useState(() => tabState.getItem(key) || "");
  const [busy, wait] = useState(false);
  const [error, fail] = useState("");
  const [writing, compose] = useState(!inline || !!text);
  const [result, setResult] = useState<Decision>();
  const current = result && result.revision > (decision?.revision || 0) ? result : decision;
  const canWrite = !current?.resolved && canReply && allowed && current?.delivery !== "sending";
  function clearDraft() {
    write("");
    tabState.removeItem(key);
  }
  async function update(action: "reply" | "resolve" | "reopen", reply = text) {
    if (!allowed || busy) return;
    wait(true);
    fail("");
    try {
      const next = await transport.work<Decision>(source.node, {
        op: "decision",
        assignment_id: job.id,
        version: job.report.version,
        expected: current?.revision || 0,
        action,
        ...(action === "reply" ? { text: reply.trim() } : {}),
      });
      setResult(next);
      if (next.delivery === "failed" && action === "reply")
        fail(next.message || "The worker did not accept this reply.");
      else {
        if (action === "reply") clearDraft();
        showToast(
          action === "reply"
            ? "Reply accepted by " + target.name
            : next.resolved
              ? review
                ? "Marked reviewed"
                : "Marked resolved"
              : "Reopened"
        );
      }
    } catch (err) {
      fail((err as Error).message + " Check the report before trying again.");
    } finally {
      await refresh(source.node);
      wait(false);
    }
  }
  if (review)
    return (
      <section className="report-decision">
        <div className="report-status" role="status">
          {current?.resolved ? (
            <>
              <Check size={15} />
              Reviewed · {new Date(current.at_ms).toLocaleString()}
            </>
          ) : (
            <>
              Reported done by {target.name} · {target.host}
            </>
          )}
        </div>
        {allowed && (host?.work_version || 0) >= 14 ? (
          <button
            className="w-btn"
            disabled={busy}
            onClick={() => update(current?.resolved ? "reopen" : "resolve")}
          >
            {current?.resolved ? "Reopen review" : "Mark reviewed"}
          </button>
        ) : (
          <p className="w-muted">
            Review receipts require management access on an updated reporting machine.
          </p>
        )}
        {error && <p role="alert">{error}</p>}
      </section>
    );
  const suggestions =
    canWrite && !text
      ? job.report.choices?.map((choice, index) => (
          <button
            className="w-btn decision-choice"
            key={index}
            disabled={busy}
            title={"Reply to " + target.name}
            onClick={() => update("reply", choice)}
          >
            <bdi>{choice}</bdi>
          </button>
        ))
      : undefined;
  if (inline && !writing)
    return (
      <div className="inline-decision">
        {suggestions}
        {canWrite && (
          <button className="w-btn" onClick={() => compose(true)}>
            Reply
          </button>
        )}
        <button className="w-btn w-btn-ghost" onClick={() => open({ kind: "report", id: job.id })}>
          {canWrite ? "Details" : "Review report"} <ChevronRight size={14} />
        </button>
        {current?.delivery === "sending" && (
          <span role="status">Delivery unconfirmed · check the conversation</span>
        )}
        {error && <p role="alert">{error}</p>}
      </div>
    );
  return (
    <section className="report-decision">
      <div className="report-status" role="status">
        {current?.resolved ? (
          <>
            <Check size={15} /> {current.delivery === "accepted" ? "Reply accepted · " : ""}Resolved
          </>
        ) : (
          <>
            Reported by {target.name} · {target.host}
          </>
        )}
      </div>
      {current?.delivery === "sending" && (
        <p role="alert">A reply may have arrived. Check the conversation before marking this resolved.</p>
      )}
      {!canWrite && !!text && (
        <label>
          Your saved reply
          <textarea className="w-input" readOnly value={text} rows={3} />
          <button className="w-btn w-btn-ghost" disabled={busy} onClick={clearDraft}>
            Discard draft
          </button>
        </label>
      )}
      {!!suggestions?.length && <div className="inline-decision">{suggestions}</div>}
      {canWrite && (
        <label>
          Reply as yourself to {target.name}
          <textarea
            className="w-input"
            value={text}
            rows={3}
            disabled={busy}
            autoFocus={inline}
            placeholder="Give the worker your answer…"
            onChange={(e) => {
              write(e.target.value);
              tabState.setItem(key, e.target.value);
            }}
          />
          <span className="w-muted">Starts a turn in this conversation. No tool approval is granted.</span>
        </label>
      )}
      {!current?.resolved && !canReply && allowed && job.worker && (
        <p className="w-muted">
          A reply requires prompt access to the original worker. Open its conversation to check the recipient.
        </p>
      )}
      {error && <p role="alert">{error}</p>}
      {allowed ? (
        <div className="report-actions">
          {current?.resolved ? (
            <>
              <button className="w-btn" disabled={busy} onClick={() => update("reopen")}>
                Reopen
              </button>
              <button className="w-btn w-btn-primary" onClick={() => navigate("inbox")}>
                Back to inbox
              </button>
            </>
          ) : (
            <>
              {canReply && current?.delivery !== "sending" && (
                <button
                  className="w-btn w-btn-primary"
                  disabled={!text.trim() || busy}
                  onClick={() => update("reply")}
                >
                  <Send size={14} /> Reply &amp; resolve
                </button>
              )}
              <button className="w-btn" disabled={busy || !!text.trim()} onClick={() => update("resolve")}>
                Mark resolved
              </button>
              {inline && (
                <button className="w-btn w-btn-ghost" onClick={() => compose(false)}>
                  Close
                </button>
              )}
            </>
          )}
        </div>
      ) : (
        <p className="w-muted">Connect to {target.host} with workspace and management access to resolve.</p>
      )}
    </section>
  );
}

export function ReportView({ id }: { id: string }) {
  const { assignments, open, groups, machines, refresh, workspace, readOnly, navigate, returnToExchange } =
    useWork();
  const { check } = useDelivery();
  const {
    sessions,
    selectSession,
    setMobileNewSheetOpen,
    closeWorkbench,
    activeSession,
    workbenchOpen,
    workbenchTab,
  } = useStore();
  const byId = new Map(assignments.map((row) => [row.id, row]));
  const selected = byId.get(id);
  if (!selected)
    return (
      <div className="w-work-body">
        Report unavailable. Check machine access.
        <Coverage />
      </div>
    );
  const origin = reportOrigin(selected, byId);
  const owner = reportOwner(selected);
  const group = groups.get(owner.thread_id);
  const rows = relatedAssignments(assignments, { id });
  return (
    <div className="w-work-body report-view">
      <div className="report-actions">
        <button className="w-btn w-btn-ghost" onClick={() => navigate("inbox")}>
          <ArrowLeft size={13} /> Inbox
        </button>
        <button
          className="w-btn w-btn-ghost"
          onClick={() => void Promise.all([...new Set(rows.map((r) => reportOwner(r).node))].map(refresh))}
        >
          <RefreshCw size={14} /> Refresh report
        </button>
      </div>
      <div>
        <p className="w-muted">
          {[group?.task.project || group?.task.title, selected.role, reportState(selected, origin)]
            .filter(Boolean)
            .join(" · ")}
        </p>
        <h3>{selected.report.summary || selected.objective}</h3>
        {origin.id !== id && (
          <button className="w-btn" onClick={() => open({ kind: "report", id: origin.id })}>
            Original blocker · {origin.role}
          </button>
        )}
      </div>
      {actionable(origin) && !origin.checkingDecision && (
        <DecisionForm key={origin.id + "." + origin.report.version} job={origin} />
      )}
      {selected.worker && sessions.get(owner.session_id)?.owner_node === owner.node && (
        <button
          className="w-btn w-btn-primary"
          onClick={() => {
            open(null);
            closeWorkbench();
            void selectSession(owner.session_id);
          }}
        >
          Open full workspace <ArrowUpRight size={15} />
        </button>
      )}
      <div className="report-contacts">
        <AgentLink label="Requested by" agent={selected.requester} />
        {selected.worker && <AgentLink label="Assigned to" agent={selected.worker} />}
      </div>
      {selected.report.summary && (
        <p>
          <strong>Objective</strong>
          <br />
          {selected.objective}
        </p>
      )}
      {selected.acceptance && (
        <p>
          <strong>Expected result</strong>
          <br />
          {selected.acceptance}
        </p>
      )}
      {selected.report.evidence.length > 0 ? (
        <section>
          <h4 className="w-work-heading">Recorded checks</h4>
          {selected.report.evidence.map((e) => {
            const session = sessions.get(e.session_id || owner.session_id);
            const known =
              session?.owner_node === e.node &&
              session.thread_id === owner.thread_id &&
              session.state !== "moved";
            const ws = group?.workspaces.find((w) => w.node === e.node && w.id === e.checkout_id);
            function visit() {
              if (!session || !known) return;
              open(null);
              setMobileNewSheetOpen(false);
              if (ws)
                returnToExchange({
                  panel: { kind: "report", id },
                  checkout: ws.id,
                  session: session.session_id,
                  origin: activeSession?.session_id,
                  workspace: workspace?.id,
                  tool: workbenchOpen ? workbenchTab : undefined,
                });
              else closeWorkbench();
              void selectSession(session.session_id);
              if (ws) check(ws, e.run_id, session.session_id);
            }
            return (
              <button key={e.run_id} className="w-work-row" disabled={!known} onClick={visit}>
                {e.exit_code == null ? "No exit code" : "Exit " + e.exit_code} ·{" "}
                {machines.get(e.node)?.name || e.node.slice(0, 9)} ·{" "}
                {e.revision?.slice(0, 10) || "No revision"}
                <br />
                <span className="w-mono">{e.run_id}</span>
                <small>
                  {e.finished_at_ms ? new Date(e.finished_at_ms).toLocaleString() + " · " : ""}
                  {!known ? "Conversation unavailable" : ws ? "Open check" : "Open conversation"}
                </small>
              </button>
            );
          })}
        </section>
      ) : (
        <p className="w-muted">Agent report · No recorded checks attached</p>
      )}
      {selected.report.phase === "completed" && !selected.checkingDecision && (
        <DecisionForm key={id + selected.report.version} job={selected} />
      )}
      {["completed", "returned", "blocked", "failed", "stopped", "unknown"].includes(selected.report.phase) &&
        sessions.get(selected.requester.session_id)?.owner_node === selected.requester.node &&
        !readOnly(selected.requester.node) &&
        (machines.get(selected.requester.node)?.work_version || 0) >= 13 && (
          <button
            className="w-btn"
            onClick={() => open({ kind: "direct", id: selected.requester.session_id, followup: id })}
          >
            <GitFork size={15} />
            Assign follow-up
          </button>
        )}
      {sessions.get(selected.requester.session_id)?.owner_node === selected.requester.node &&
        machines.get(selected.requester.node)?.delegation_version && (
          <AssignmentNotes key={id} session={sessions.get(selected.requester.session_id)!} id={id} />
        )}
      <h4 className="w-work-heading">Delegation · {rows.length}</h4>
      <Coverage />
      <Branch rows={rows} selected={id} />
    </div>
  );
}
