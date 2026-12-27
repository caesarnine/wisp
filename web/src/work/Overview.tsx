import { useMemo, useState, useSyncExternalStore } from "react";
import {
  ArrowUpRight,
  BookOpen,
  Boxes,
  ChevronRight,
  ClipboardList,
  History,
  ListChecks,
  PanelRight,
  Settings2,
  ShieldCheck,
  SquarePen,
  Timer,
  X,
} from "lucide-react";
import { useStore } from "../store";
import { deviceState } from "../utils/storage";
import { extractNativeSubagents } from "../utils/inbox";
import { useWork } from "./context";
import { managerRole } from "./Manager";
import { Branch, DecisionForm, Coverage } from "./Reports";
import { useOpenAttention } from "./Navigation";
import { reportOrigin, workerAssignment, type AssignmentRow } from "./assignments";
import { driverLabel, ProviderMark } from "./ModelFields";
import type { SessionSummary } from "../types";
import type { Overview } from "./model";

const room = matchMedia("(min-width:1090px)");
const listen = (fn: () => void) => {
  room.addEventListener("change", fn);
  return () => room.removeEventListener("change", fn);
};
const useRoom = () => useSyncExternalStore(listen, () => room.matches);
const widthKey = "wisp.manager-overview-width";
const busy = (row: AssignmentRow) =>
  ["queued", "running", "waiting", "preparing", "needs_approval", "stopping"].includes(row.report.phase);

export function OverviewToggle({ mobile = false }: { mobile?: boolean }) {
  const { overviewVisible, showOverview, open } = useWork();
  const { workbenchOpen, closeWorkbench } = useStore();
  const wide = useRoom() && !mobile;
  const visible = wide && overviewVisible && !workbenchOpen;
  return (
    <button
      className="w-btn w-btn-sm w-btn-ghost overview-toggle"
      aria-expanded={visible}
      aria-label="Manager overview"
      title="Manager overview"
      onClick={() => {
        if (!wide) open({ kind: "overview" });
        else {
          closeWorkbench();
          showOverview(!visible);
        }
      }}
    >
      <PanelRight size={16} />
      {!visible && <span>Overview</span>}
    </button>
  );
}

export function ManagerRail() {
  const { activeSession, workbenchOpen } = useStore();
  const { machines, overviewVisible, showOverview } = useWork();
  const wide = useRoom();
  const [width, resize] = useState(() =>
    Math.min(470, Math.max(264, Number(deviceState.getItem(widthKey)) || 320))
  );
  const manager = managerRole(
    activeSession ? machines.get(activeSession.owner_node) : undefined,
    activeSession
  );
  if (!manager || !activeSession || !wide || workbenchOpen || !overviewVisible) return null;
  function setWidth(n: number) {
    const next = Math.max(264, Math.min(470, Math.round(n)));
    resize(next);
    deviceState.setItem(widthKey, String(next));
  }
  return (
    <aside className="delegation-rail manager-rail" aria-label="Manager overview" style={{ width }}>
      <div
        role="separator"
        aria-label="Resize overview"
        aria-orientation="vertical"
        tabIndex={0}
        className="overview-resize"
        aria-valuemin={264}
        aria-valuemax={470}
        aria-valuenow={width}
        onKeyDown={(e) => {
          if (["ArrowRight", "ArrowLeft"].includes(e.key)) {
            e.preventDefault();
            setWidth(width + (e.key === "ArrowLeft" ? 20 : -20));
          }
        }}
        onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
        onPointerMove={(e) => {
          if (e.currentTarget.hasPointerCapture(e.pointerId)) setWidth(window.innerWidth - e.clientX);
        }}
      />
      <header>
        <h2>Overview</h2>
        <button className="nav-icon" aria-label="Close overview" onClick={() => showOverview(false)}>
          <X size={16} />
        </button>
      </header>
      <ManagerOverview key={activeSession.session_id} />
    </aside>
  );
}

function identityWork(
  current: SessionSummary,
  host: Overview | undefined,
  sessions: Map<string, SessionSummary>,
  rows: AssignmentRow[]
) {
  const manager = managerRole(host, current);
  const conversations = [...sessions.values()].filter(
    (s) =>
      s.owner_node === current.owner_node &&
      (s.session_id === current.session_id ||
        (manager && host?.addresses?.bindings[s.session_id] === manager.id))
  );
  const ids = new Set(conversations.map((s) => s.session_id));
  const roots = new Map<string, string>();
  const involved = new Set<string>();
  for (const a of rows) {
    const root = (a.parent_id && roots.get(a.parent_id)) || a.id;
    roots.set(a.id, root);
    if (
      (a.requester.node === current.owner_node && ids.has(a.requester.session_id)) ||
      (a.worker?.node === current.owner_node && ids.has(a.worker.session_id))
    )
      involved.add(root);
  }
  const related = rows.filter((a) => involved.has(roots.get(a.id)!));
  const byId = new Map(rows.map((a) => [a.id, a]));
  const work = new Set(
    related
      .filter(
        (a) =>
          busy(a) ||
          (!reportOrigin(a, byId).decision?.resolved &&
            ["failed", "blocked", "unknown"].includes(a.report.phase))
      )
      .map((a) => roots.get(a.id))
  );
  const active = related.filter((a) => work.has(roots.get(a.id)));
  const history = related.filter((a) => !work.has(roots.get(a.id)));
  return { conversations, ids, related, active, history };
}

export function ManagerOverview() {
  const { activeSession: s, sessions, selectSession, openWorkbench, eventsBySession } = useStore();
  const { machines, open, assignments, attention, readOnly, errors } = useWork();
  const host = s ? machines.get(s.owner_node) : undefined;
  const manager = managerRole(host, s);
  const graph = useMemo(
    () => s && identityWork(s, host, sessions, assignments),
    [s, host, sessions, assignments]
  );
  const inspect = useOpenAttention();
  const [more, showMore] = useState(false);
  if (!manager || !s || !graph) return <p className="w-muted">This Manager is unavailable.</p>;
  const jobs = new Set(graph.related.map((a) => a.id));
  const all = new Set([
    ...graph.ids,
    ...graph.related.flatMap((a) => (a.worker ? [a.worker.session_id] : [])),
  ]);
  const needs = attention.filter(
    (a) => a.kind !== "result" && (a.report ? jobs.has(a.id) : all.has(a.session.session_id))
  );
  const traces = extractNativeSubagents(s.session_id, eventsBySession.get(s.session_id) || []);
  const previous = graph.conversations
    .filter((agent) => agent.session_id !== s.session_id)
    .sort((a, b) => b.updated_at_ms - a.updated_at_ms);
  const locked = readOnly(s.owner_node) || errors.has(s.owner_node);
  const canCreate = !locked && (host?.work_version || 0) >= 14 && host?.access?.manage;
  return (
    <div className="manager-overview">
      <Coverage />
      {needs.length > 0 && (
        <section className="manager-needs">
          <h3>
            Needs you <span>{needs.length}</span>
          </h3>
          {needs.map((item) => (
            <div key={item.kind + item.id} className="manager-question">
              <button className="report-prompt" onClick={() => inspect(item)}>
                <small>
                  {item.report?.worker?.title || item.session.title}
                  <ChevronRight size={14} />
                </small>
                <strong>{item.title}</strong>
              </button>
              {item.kind === "review" ? (
                <button className="w-btn" onClick={() => inspect(item)}>
                  Review result
                </button>
              ) : item.report ? (
                <DecisionForm inline key={item.id + ":" + item.report.report.version} job={item.report} />
              ) : (
                <button className="w-btn" onClick={() => inspect(item)}>
                  Review
                </button>
              )}
            </div>
          ))}
        </section>
      )}
      <section className="manager-graph">
        <h3>
          Assignments <span>{graph.related.length}</span>
          {graph.related.length > 0 && (
            <button
              className="w-btn w-btn-ghost w-btn-xs"
              onClick={() => open({ kind: "work", thread: s.thread_id })}
            >
              View all
            </button>
          )}
        </h3>
        {graph.active.length > 0 ? (
          <Branch foldable rows={more ? graph.active : graph.active.slice(0, 20)} />
        ) : (
          <p className="w-muted">No active assignments</p>
        )}
        {graph.active.length > 20 && (
          <button className="w-btn w-btn-ghost" onClick={() => showMore(!more)}>
            {more ? "Show less" : "All active work"}
          </button>
        )}
        {graph.history.length > 0 && (
          <details open={(!graph.active.length && graph.history.length <= 4) || undefined}>
            <summary>Earlier work · {graph.history.length}</summary>
            <Branch foldable rows={graph.history} />
          </details>
        )}
        {traces.length > 0 && (
          <details>
            <summary>
              {driverLabel(s.driver)} activity · {traces.length}
            </summary>
            {traces.map((a) => (
              <button
                key={a.id}
                className="nav-link"
                onClick={() => {
                  open(null);
                  openWorkbench("inspect", {
                    inspect: {
                      kind: "subagent",
                      parentSessionId: s.session_id,
                      callId: a.callId,
                      threadId: a.threadId,
                    },
                  });
                }}
              >
                <ProviderMark driver={s.driver} />
                <span>
                  {a.title}
                  <small className="block w-muted">
                    {a.threadId ? "Native subagent" : "Execution trace"} · {a.status}
                  </small>
                </span>
              </button>
            ))}
          </details>
        )}
      </section>
      <section className="manager-links">
        {manager.settings?.supervisor && (
          <p className="responsibility">
            Reports to{" "}
            {machines.get(manager.settings.supervisor.node)?.addresses?.names?.[
              manager.settings.supervisor.id
            ] || "unavailable Manager"}
          </p>
        )}
        {manager.purpose && <p className="responsibility">{manager.purpose}</p>}
        {canCreate && (
          <button className="nav-link" onClick={() => open({ kind: "manager", previous: s.session_id })}>
            <SquarePen size={16} />
            New conversation
          </button>
        )}
        {previous.length > 0 && (
          <details>
            <summary>
              <History size={15} />
              Conversations · {previous.length}
            </summary>
            {previous.map((old) => (
              <button
                className="nav-link previous-chat"
                key={old.session_id}
                onClick={() => {
                  open(null);
                  void selectSession(old.session_id);
                }}
              >
                <ProviderMark driver={old.driver} />
                <span>
                  {old.title}
                  <small className="block w-muted">
                    {driverLabel(old.driver)} · {new Date(old.updated_at_ms).toLocaleDateString()}
                    {old.archived_at_ms ? " · Archived" : ""}
                  </small>
                </span>
              </button>
            ))}
          </details>
        )}
        <button className="nav-link" onClick={() => open({ kind: "manager-tools", tool: "knowledge" })}>
          <BookOpen size={16} />
          Knowledge
        </button>
        <button className="nav-link" onClick={() => open({ kind: "manager-tools", tool: "instructions" })}>
          <ClipboardList size={16} />
          Instructions & identity
        </button>
        <button className="nav-link" onClick={() => open({ kind: "environments", node: s.owner_node })}>
          <Boxes size={16} />
          Environments
        </button>
        {manager.settings?.environments.map((e) => {
          const host = machines.get(e.node);
          const env = host?.environments?.items.find((item) => item.id === e.id);
          return (
            <button
              key={e.id + e.node}
              className="nav-link associated-env"
              disabled={!env}
              onClick={() => open({ kind: "environments", node: e.node, edit: e.id })}
            >
              {env?.name || "Unavailable"} · {host?.name || e.node.slice(0, 7)}
            </button>
          );
        })}
        <button className="nav-link" onClick={() => open({ kind: "automations", owner: s.session_id })}>
          <Timer size={16} />
          Automations
        </button>
        {(host?.work_version || 0) >= 13 && (
          <button className="nav-link" onClick={() => open({ kind: "coordination", id: s.session_id })}>
            <ShieldCheck size={16} />
            Agent permissions
          </button>
        )}
        <button
          className="nav-link"
          aria-label="Overview · Task details"
          onClick={() => {
            open(null);
            openWorkbench("task");
          }}
        >
          <ListChecks size={16} />
          Task details <ArrowUpRight size={14} />
        </button>
      </section>
    </div>
  );
}

export function WorkerTrail() {
  const { activeSession: s, sessions, selectSession, closeWorkbench } = useStore();
  const { assignments, open, machines } = useWork();
  if (!s || managerRole(machines.get(s.owner_node), s)) return null;
  const current = workerAssignment(assignments, s);
  const byId = new Map(assignments.map((a) => [a.id, a]));
  const chain: AssignmentRow[] = [];
  for (let a = current; a && !chain.includes(a); a = a.parent_id ? byId.get(a.parent_id) : undefined)
    chain.unshift(a);
  const parentId = chain[0]?.requester.session_id || s.parent_session_id;
  const parent = parentId && sessions.get(parentId);
  if (!chain.length && !parent) return null;
  function visit(id: string) {
    closeWorkbench();
    void selectSession(id);
  }
  return (
    <nav className="worker-trail" aria-label="Assignment path">
      <button disabled={!parent} onClick={() => parent && visit(parent.session_id)}>
        {(parent && machines.get(parent.owner_node)?.agent_names?.[parent.session_id]) ||
          (parent && parent.title) ||
          chain[0]?.requester.title ||
          "Requester unavailable"}
      </button>
      {chain.map((a) => (
        <span key={a.id}>
          <ChevronRight size={13} />
          <button
            title={a.role}
            aria-current={a === current ? "page" : undefined}
            onClick={() =>
              a !== current && a.worker && sessions.has(a.worker.session_id)
                ? visit(a.worker.session_id)
                : open({ kind: "report", id: a.id })
            }
          >
            {a.role}
          </button>
        </span>
      ))}
      {!current && (
        <span>
          <ChevronRight size={13} />
          {s.title}
        </span>
      )}
    </nav>
  );
}
