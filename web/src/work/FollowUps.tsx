import { useEffect, useRef, useState } from "react";
import { Bell, ChevronRight, Plus, RefreshCw } from "lucide-react";
import { useStore } from "../store";
import type { SessionSummary } from "../types";
import type { Assignment, Participant } from "./assignments";
import { useWork } from "./context";
import { uniqueId } from "./drafts";
import { useDelivery, stored, remember } from "./delivery";
import { checkName } from "./validation";
import { agentTitle, workspaceName, type Group } from "./model";

const events = {
  failures: "If a check fails",
  checks: "When a check finishes",
  revision: "When the code changes",
  assignments: "When workers report back",
  deadline: "After a delay",
  reply: "When a reply arrives",
  command: "When the command ends",
};
type EventName = keyof typeof events;
type Condition = {
  event: EventName;
  checkout_id?: string;
  assignment_ids?: string[];
  run_id?: string;
  run_ids?: string[];
  msg_id?: string;
  failures_only?: boolean;
};
export interface FollowUp {
  id: string;
  owner: Participant & { generation: number };
  request: { request_id: string; condition: Condition; purpose: string; max_wakes: number };
  state: "watching" | "sending" | "unknown" | "cancelled" | "completed" | "expired";
  agent_created: boolean;
  expires_at_ms: number;
  created_at_ms: number;
  last_reason: string;
  last_at_ms?: number;
  problem?: string;
  node: string;
  wakes: number;
  received?: number;
  revision?: string;
}

export const watchStates = {
  watching: "Waiting",
  sending: "Sending",
  unknown: "Delivery unknown",
  cancelled: "Cancelled",
  completed: "Delivered",
  expired: "Expired",
};
const when = (at: number) =>
  new Date(at).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
export const pending = (w: FollowUp) => w.state === "watching" || w.state === "sending";

export function FollowUps({
  focused,
  session,
  group,
  items,
  jobs,
  assignments,
  request,
  reload,
}: {
  session: SessionSummary;
  group: Group;
  focused?: boolean;
  items: FollowUp[];
  jobs: Assignment[];
  assignments: Assignment[];
  request: <T>(session: SessionSummary, command: Record<string, unknown>) => Promise<T>;
  reload: () => void;
}) {
  const { machines, readOnly, refresh } = useWork();
  const { states: delivery } = useDelivery();
  const checksFor = (id: string) => delivery.get(id)?.data?.validation?.items || [];
  const { sessions, closeWorkbench, selectSession } = useStore();
  const local = group.workspaces.filter((ws) => ws.node === session.owner_node);
  const label = (id: string, node: string) => {
    const ws = group.workspaces.find((w) => w.id === id && w.node === node);
    return (
      (ws ? workspaceName(ws, group.workspaces) : id) + " · " + (machines.get(node)?.name || node.slice(0, 9))
    );
  };
  const canManage = (node: string) => {
    const access = machines.get(node)?.access;
    return (
      !readOnly(node) && access?.manage !== false && access?.prompt !== false && access?.workspace !== false
    );
  };
  const assigned = jobs.find((j) => j.worker?.session_id === session.session_id);
  const claimed = new Set(items.filter(pending).flatMap((w) => w.request.condition.assignment_ids || []));
  const tasks = jobs.filter(
    (j) =>
      j.requester.session_id === session.session_id &&
      j.worker &&
      !claimed.has(j.id) &&
      (j.parent_id || undefined) === assigned?.id
  );
  const busyWorker = !!assigned && !tasks.length;
  const active = items.filter(pending);
  const past = items.filter((w) => !pending(w));
  const key = "wisp.follow-up." + session.owner_node + "." + session.session_id + "." + session.generation;
  const [draft] = useState(() =>
    stored<{
      purpose: string;
      event: EventName;
      target: string;
      batch: string[];
      runs: string[];
      duration: number;
      maximum: number;
      id: string;
    } | null>(key, null)
  );
  const [editing, edit] = useState(!!draft);
  const [event, choose] = useState<EventName>(draft?.event ?? "deadline");
  const [purpose, setPurpose] = useState(draft?.purpose ?? "");
  const [target, setTarget] = useState(draft?.target ?? "");
  const [batch, setBatch] = useState<string[]>(draft?.batch || []);
  const [runs, setRuns] = useState<string[]>(draft?.runs || []);
  const [duration, setDuration] = useState(draft?.duration ?? 3600);
  const [maximum, setMaximum] = useState(draft?.maximum ?? 1);
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState("");
  const [show, setShow] = useState(3);
  const requestId = useRef(draft?.id ?? "");
  useEffect(() => {
    if (editing)
      remember(key, { event, purpose, target, batch, runs, duration, maximum, id: requestId.current });
  }, [key, editing, event, purpose, target, batch, runs, duration, maximum]);
  const heading = useRef<HTMLElement>(null);
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (!editing || !form.current) return;
    const details = form.current.closest("details");
    if (details) details.open = true;
    if (!draft) form.current.querySelector("select")?.focus({ preventScroll: true });
    form.current.scrollIntoView({ block: "nearest" });
  }, [editing]);
  function done() {
    remember(key, null);
    edit(false);
    heading.current?.focus({ preventScroll: true });
    heading.current?.scrollIntoView({ block: "nearest" });
  }
  const workspaceEvent = event === "checks" || event === "failures" || event === "revision";
  // Keep selected runs visible if they finish while the user is composing.
  const checks =
    event === "checks"
      ? checksFor(target).filter(
          (r) => runs.includes(r.id) || (r.status === "running" && !r.preview && r.name !== "Start server")
        )
      : [];
  const selected = event === "checks" && runs.length > 0;
  const repeat = workspaceEvent && !selected;
  const canSave =
    (!selected || runs.every((id) => checks.some((r) => r.id === id))) &&
    (!assigned || event === "assignments") &&
    purpose.trim() &&
    (!workspaceEvent || local.some((w) => w.id === target)) &&
    (event !== "assignments" || (batch.length > 0 && batch.every((id) => tasks.some((j) => j.id === id))));
  function begin() {
    requestId.current = uniqueId();
    choose(tasks.length ? "assignments" : local.length ? "failures" : "deadline");
    setBatch(tasks.map((a) => a.id));
    setRuns([]);
    setTarget(local.find((w) => w.path === session.workspace_path)?.id || local[0]?.id || "");
    setPurpose("");
    setMaximum(1);
    setDuration(3600);
    fail("");
    edit(true);
  }
  async function change(owner: SessionSummary, command: Record<string, unknown>) {
    if (busy) return;
    fail("");
    setBusy(true);
    try {
      const result = await request<FollowUp>(owner, command);
      if (command.action === "watch") {
        done();
      } else if (result.state !== "cancelled") {
        fail("Delivery already started. Check the conversation.");
      }
    } catch (err) {
      fail((err as Error).message + " Refresh to check the current state.");
    } finally {
      reload();
      void refresh(owner.owner_node);
      setBusy(false);
    }
  }
  function save() {
    const condition: Condition =
      event === "assignments"
        ? { event, assignment_ids: batch }
        : event === "failures" || event === "checks"
          ? {
              event: "checks",
              checkout_id: target,
              failures_only: event === "failures",
              ...(selected ? { run_ids: runs } : {}),
            }
          : event === "revision"
            ? { event, checkout_id: target }
            : { event: "deadline" };
    void change(session, {
      action: "watch",
      request: {
        request_id: requestId.current,
        purpose: purpose.trim(),
        condition,
        timeout_seconds: duration,
        max_wakes: repeat ? maximum : 1,
      },
    });
  }
  if (!items.length && !canManage(session.owner_node)) return null;
  return (
    <details
      open={focused || undefined}
      className="team-fold team-follow-ups"
      onToggle={(e) => {
        const el = e.currentTarget;
        if (el.open) {
          reload();
          requestAnimationFrame(() => el.scrollIntoView({ block: "nearest" }));
        }
      }}
    >
      <summary ref={heading}>
        <Bell size={15} /> Follow-ups
        <span>{active.length ? active.length + " active" : ""}</span>
        <ChevronRight size={15} />
      </summary>
      <div className="team-stack">
        {!editing && (
          <div className="team-line">
            {canManage(session.owner_node) && !busyWorker && (
              <button className="w-btn w-btn-sm" onClick={begin} disabled={busy}>
                <Plus size={14} /> Add follow-up
              </button>
            )}
            <button className="w-btn w-btn-sm" aria-label="Refresh follow-ups" onClick={reload}>
              <RefreshCw size={14} />
            </button>
          </div>
        )}
        {error && <p role="alert">{error}</p>}
        {!editing && !active.length && !error && (
          <p className="w-muted">
            {busyWorker
              ? "Set a follow-up from the requesting agent while this agent is assigned."
              : "Let an agent return to this task when something changes, even with Wisp closed in your browser."}
          </p>
        )}
        {editing && (
          <form
            ref={form}
            className="team-stack"
            onSubmit={(e) => {
              e.preventDefault();
              if (canSave && !busy) save();
            }}
          >
            <strong>
              {agentTitle(session, machines.get(session.owner_node))} · {session.owner_name}
            </strong>
            <select
              aria-label="Follow up when"
              className="w-input"
              value={event}
              onChange={(e) => {
                setRuns([]);
                choose(e.target.value as EventName);
              }}
              disabled={busy}
            >
              {(Object.keys(events) as EventName[])
                .filter((key) =>
                  key === "assignments"
                    ? tasks.length > 0
                    : !assigned &&
                      (key === "deadline" ||
                        (local.length > 0 && ["checks", "revision", "failures"].includes(key)))
                )
                .map((key) => (
                  <option key={key} value={key}>
                    {events[key]}
                  </option>
                ))}
            </select>
            {workspaceEvent && (
              <select
                aria-label="Follow-up workspace"
                value={target}
                onChange={(e) => {
                  setRuns([]);
                  setTarget(e.target.value);
                }}
                className="w-input"
                disabled={busy}
              >
                {local.map((w) => (
                  <option key={w.id} value={w.id}>
                    {label(w.id, w.node)}
                  </option>
                ))}
              </select>
            )}
            {checks.length > 0 && (
              <fieldset className="team-checks">
                <legend>Wait for specific checks</legend>
                <p className="w-muted">Choose up to four, or leave blank for the next result.</p>
                {checks.map((run) => (
                  <label className="w-work-check" key={run.id}>
                    <input
                      type="checkbox"
                      checked={runs.includes(run.id)}
                      disabled={busy || (!runs.includes(run.id) && runs.length >= 4)}
                      onChange={(e) =>
                        setRuns(e.target.checked ? [...runs, run.id] : runs.filter((id) => id !== run.id))
                      }
                    />
                    <span>
                      {checkName(run)} · {when(run.started_at_ms)}
                      <span className="w-muted block">{run.command}</span>
                    </span>
                  </label>
                ))}
              </fieldset>
            )}
            {event === "assignments" &&
              tasks.map((job) => (
                <label className="w-work-check" key={job.id}>
                  <input
                    type="checkbox"
                    checked={batch.includes(job.id)}
                    disabled={busy}
                    onChange={(e) =>
                      setBatch(e.target.checked ? [...batch, job.id] : batch.filter((id) => id !== job.id))
                    }
                  />
                  {job.role} · {job.worker?.title}
                </label>
              ))}
            <textarea
              className="w-input"
              rows={3}
              maxLength={2000}
              aria-label="Follow-up instructions"
              placeholder="What should the agent do then?"
              required
              value={purpose}
              disabled={busy}
              onChange={(e) => setPurpose(e.target.value)}
            />
            <label className="team-line">
              {event === "deadline" ? "Resume in" : "Wait up to"}
              <select
                className="w-input"
                value={duration}
                onChange={(e) => setDuration(Number(e.target.value))}
                disabled={busy}
              >
                {[
                  [300, "5 minutes"],
                  [900, "15 minutes"],
                  [3600, "1 hour"],
                  [14400, "4 hours"],
                  [86400, "1 day"],
                  [604800, "7 days"],
                ].map(([n, t]) => (
                  <option key={n} value={n}>
                    {t}
                  </option>
                ))}
              </select>
            </label>
            {repeat && (
              <label className="team-line">
                Resume
                <select
                  className="w-input"
                  value={maximum}
                  disabled={busy}
                  onChange={(e) => setMaximum(Number(e.target.value))}
                >
                  <option value="1">Once</option>
                  <option value="3">Up to 3 times</option>
                  <option value="12">Up to 12 times</option>
                </select>
              </label>
            )}
            <p className="w-muted">
              {event === "assignments" &&
                "Waits for the selected reports together. A blocker or failure returns early. "}
              {selected && runs.length > 1 && "Returns once when all finish or a check fails or stops. "}
              {event !== "deadline" &&
                (repeat && maximum > 1
                  ? "Stops quietly at the deadline. "
                  : "Also checks in if the deadline passes first. ")}
              Starts a turn when idle using this agent’s existing permissions.
            </p>
            <div className="team-line">
              <button className="w-btn" type="button" onClick={done} disabled={busy}>
                Cancel
              </button>
              <button className="w-btn w-btn-primary" disabled={busy || !canSave}>
                {busy ? "Saving…" : "Set follow-up"}
              </button>
            </div>
          </form>
        )}
        {[...active, ...past.slice(0, show)].map((item) => {
          const c = item.request.condition;
          const owner = sessions.get(item.owner.session_id);
          const host = machines.get(item.owner.node);
          const here = owner?.owner_node === item.owner.node && owner.generation === item.owner.generation;
          const canCancel = here && canManage(item.owner.node);
          const who =
            (here ? agentTitle(owner, host) : item.owner.title) +
            " · " +
            (host?.name || item.owner.node.slice(0, 9));
          return (
            <article className="team-note" key={item.id}>
              <header>
                <strong>
                  {c.run_ids?.length ? "Selected checks" : events[c.failures_only ? "failures" : c.event]}
                </strong>
                <span>{watchStates[item.state]}</span>
              </header>
              <p>{item.request.purpose}</p>
              <div className="team-route w-muted">
                {here && owner.session_id !== session.session_id ? (
                  <button
                    className="team-link"
                    onClick={() => {
                      closeWorkbench();
                      void selectSession(owner.session_id);
                    }}
                  >
                    {who}
                  </button>
                ) : (
                  <span>{who}</span>
                )}
                <span>{item.agent_created ? "Requested by agent" : "Set by operator"}</span>
              </div>
              {c.checkout_id && (
                <p className="w-muted">
                  {label(c.checkout_id, item.node)}
                  {item.revision && " · " + item.revision.slice(0, 10)}
                </p>
              )}
              {c.run_ids && c.checkout_id && (
                <p className="w-muted">
                  {pending(item) && (item.received || 0) + " of " + c.run_ids.length + " finished · "}
                  {c.run_ids
                    .map((id) => {
                      const r = checksFor(c.checkout_id!).find(
                        (run) => run.id === id && run.node === item.node
                      );
                      return r ? checkName(r) : id;
                    })
                    .join(" · ")}
                </p>
              )}
              {c.assignment_ids && (
                <p className="w-muted">
                  {item.received != null && item.received + " of " + c.assignment_ids.length + " received · "}
                  {c.assignment_ids.map((id) => assignments.find((a) => a.id === id)?.role || id).join(" · ")}
                </p>
              )}
              {(c.msg_id || c.run_id) && <p className="w-muted">{c.msg_id || c.run_id}</p>}
              {item.last_reason && (
                <p>
                  {item.last_reason}
                  {item.last_at_ms && " · " + when(item.last_at_ms)}
                </p>
              )}
              {item.problem && <p role="status">{item.problem}</p>}
              {pending(item) && (
                <p className="w-muted">
                  {item.request.max_wakes > 1 ? "Until" : "Due"} {when(item.expires_at_ms)} ·{" "}
                  {item.request.max_wakes === 1
                    ? "Once"
                    : item.wakes + " of " + item.request.max_wakes + " turns used"}
                </p>
              )}
              {item.state === "watching" && canCancel && (
                <button
                  className="w-btn w-btn-sm"
                  disabled={busy}
                  onClick={() => void change(owner, { action: "unwatch", id: item.id })}
                >
                  Cancel follow-up
                </button>
              )}
            </article>
          );
        })}
        {past.length > show && (
          <button className="w-btn" onClick={() => setShow((n) => n + 8)}>
            Earlier follow-ups
          </button>
        )}
      </div>
    </details>
  );
}
