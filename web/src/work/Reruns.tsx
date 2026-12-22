import { checkName } from "./validation";
import { useCurrentView } from "./useCurrentView";
import { useEffect, useRef, useState } from "react";
import { Play, RefreshCw } from "lucide-react";
import { useStore } from "../store";
import { useWork } from "./context";
import { freshness, recentChecks, remember, stored, useDelivery, type Check } from "./delivery";
import { workspaceName, type Group, type Workspace } from "./model";
import { uniqueId } from "./drafts";

interface Receipt {
  request: string;
  id: string;
  name: string;
}
type Plan = { ws: Workspace; run: Check; revisions: string[] };
const key = (task: string) => "wisp.rechecks." + task;
const pending = (task: string) => stored<Receipt[]>(key(task), []);

export function pendingReview(task: string, id: string) {
  return pending(task).some((item) => item.id === id);
}

function usePlan(group: Group) {
  const { states } = useDelivery();
  const { machines, errors, readOnly } = useWork();
  const rows: Plan[] = [];
  for (const ws of group.workspaces) {
    const host = machines.get(ws.node);
    if (!host?.can_run || (host.work_version || 0) < 10 || readOnly(ws.node) || errors.has(ws.node)) continue;
    if (stored("wisp.command." + ws.id + ".pending", "")) continue;
    const data = states.get(ws.id)?.data;
    for (const run of recentChecks(data)) {
      if (
        run.name === "Start server" ||
        !["passed", "failed", "timed_out"].includes(run.status) ||
        freshness(run, states, errors) !== "Stale"
      )
        continue;
      const revisions = run.inputs.map((input) => {
        const source = states.get(input.id);
        const attached = group.workspaces.some(
          (w) => w.id === input.id && w.node === ws.node && input.path === w.path
        );
        return attached && !source?.error ? source?.data?.revision || "" : "";
      });
      if (revisions.length && revisions.every(Boolean)) rows.push({ ws, run, revisions });
    }
  }
  return rows;
}

export function RerunButton({ group }: { group: Group }) {
  const options = usePlan(group);
  const { states } = useDelivery();
  const { open, readOnly } = useWork();
  const waiting = pending(group.id);
  const missing = waiting.filter(
    (item) => !states.get(item.id)?.data?.validation?.items.some((r) => r.request_id === item.request)
  );
  useEffect(() => {
    if (waiting.length !== missing.length) remember(key(group.id), missing.length ? missing : null);
  }, [group.id, waiting.length, missing.length]);
  if (!missing.length && options.length < 2) return null;
  if (!group.workspaces.some((w) => !readOnly(w.node))) return null;
  return (
    <button className="w-btn" onClick={() => open({ kind: "rerun", id: group.id })}>
      <RefreshCw size={14} />
      {missing.length ? "Check outcomes" : "Rerun affected checks"}
    </button>
  );
}

// Freeze the exact command and ordered inputs shown when opening the
// review. The host compares their fingerprints before starting each run.
export function Reruns({ group }: { group: Group }) {
  const { transport, showToast } = useStore();
  const { open } = useWork();
  const { reload, states, dismissCheck, checkView } = useDelivery();
  const latest = usePlan(group);
  const [plan] = useState(latest);
  const [selection, select] = useState(new Set(plan.map((p) => p.run.id)));
  const [waiting, save] = useState(() => pending(group.id));
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState("");
  const active = useRef(false);
  const live = useCurrentView(group.id);
  const chosen = plan.filter((p) => selection.has(p.run.id));
  const valid = (p: Plan) =>
    latest.some((item) => p.run.id === item.run.id && item.revisions.join() === p.revisions.join());
  const tooMany = chosen.some(({ ws }) => chosen.filter((c) => c.ws.node === ws.node).length > 8);
  const changed = chosen.some((p) => !valid(p));
  const blocked = tooMany || changed || !chosen.length;
  const update = (value: Receipt[]) => {
    save(value);
    remember(key(group.id), value.length ? value : null);
  };
  async function resolve(items: Receipt[]) {
    const summaries = new Map(
      await Promise.all(
        group.workspaces
          .filter((w) => items.some((item) => item.id === w.id))
          .map(async (w) => [w.id, await reload(w)] as const)
      )
    );
    const unresolved = items.filter(
      (i) => !summaries.get(i.id)?.validation?.items.some((r) => r.request_id === i.request)
    );
    if (!live.current) return;
    update(unresolved);
    if (!unresolved.length) {
      if (items.some((i) => i.id === checkView?.id)) dismissCheck();
      open(null);
      showToast("Host confirmed " + items.length + (items.length === 1 ? " check" : " checks"));
    }
  }
  async function run() {
    if (active.current || waiting.length || blocked || pending(group.id).length) return;
    const jobs = chosen.map((p) => ({ ...p, request: uniqueId() }));
    const items = jobs.map(({ request, ws, run }) => ({
      request,
      id: ws.id,
      name: checkName(run) + " · " + workspaceName(ws, group.workspaces) + " · " + ws.host,
    }));
    setBusy(true);
    active.current = true;
    update(items);
    const outcomes = await Promise.allSettled(
      jobs.map(({ ws, run, request, revisions }) =>
        transport.work(ws.node, {
          op: "check",
          checkout_id: ws.id,
          command: {
            action: "start",
            request_id: request,
            name: run.name,
            command: run.command,
            inputs: run.inputs.slice(1).map((i) => i.id),
            expected_revisions: revisions,
            artifact: run.artifact_path || null,
          },
        })
      )
    );
    fail(
      outcomes
        .flatMap((r, i) => (r.status === "rejected" ? [items[i].name + " · " + r.reason.message] : []))
        .join("\n")
    );
    await resolve(items);
    active.current = false;
    setBusy(false);
  }
  if (waiting.length)
    return (
      <div className="w-work-body">
        <p role="status">
          {busy ? "Checking with the host…" : "Confirm each outcome on the host before running again."}
        </p>
        {error && <p role="alert">{error}</p>}
        {waiting.map((i) => (
          <p key={i.request}>{i.name}</p>
        ))}
        {!busy && (
          <div className="dialog-actions">
            <button
              className="w-btn"
              onClick={() => {
                update([]);
                open(null);
              }}
            >
              I checked the host
            </button>
            <button
              className="w-btn w-btn-primary"
              onClick={async () => {
                setBusy(true);
                await resolve(waiting);
                setBusy(false);
              }}
            >
              Check outcomes
            </button>
          </div>
        )}
      </div>
    );
  return (
    <div className="rerun-plan">
      <div className="w-work-body">
        <strong>{group.task.title || group.root.title}</strong>
        <p>Review the commands and their inputs. Selected checks run in parallel on their hosts.</p>
        {plan.map((item) => {
          const { ws, run, revisions } = item;
          return (
            <section className="rerun-item" key={run.id}>
              <label className="w-work-check">
                <input
                  type="checkbox"
                  aria-label={checkName(run) + " in " + workspaceName(ws, group.workspaces) + " on " + ws.host}
                  checked={selection.has(run.id)}
                  onChange={(e) => {
                    const next = new Set(selection);
                    if (e.target.checked) next.add(run.id);
                    else next.delete(run.id);
                    select(next);
                  }}
                />
                <strong>
                  {checkName(run)} · {workspaceName(ws, group.workspaces)} · {ws.host}
                </strong>
              </label>
              <code className="run-script w-mono">{run.command}</code>
              {run.inputs.map((input, i) => {
                const w = group.workspaces.find((w) => w.id === input.id);
                const branch = states.get(input.id)?.data?.branch;
                return (
                  <details className="task-sub" key={input.id}>
                    <summary>
                      $WISP_INPUT_{i + 1} · {w ? workspaceName(w, group.workspaces) : input.id}
                      {branch && " · " + branch} · {revisions[i].slice(0, 10)}
                    </summary>
                    <p className="w-mono">{input.path}</p>
                  </details>
                );
              })}
              {run.artifact_path && <span className="task-sub">Collect {run.artifact_path}</span>}
              {!valid(item) && <span role="alert">Input changed or unavailable. Reopen to refresh.</span>}
            </section>
          );
        })}
      </div>
      <footer className="dialog-actions">
        {tooMany && <span role="alert">Select up to eight per host.</span>}
        <button className="w-btn" onClick={() => open(null)}>
          Cancel
        </button>
        <button className="w-btn w-btn-primary" disabled={busy || blocked} onClick={run}>
          <Play size={14} />
          Run {chosen.length} {chosen.length === 1 ? "check" : "checks"}
        </button>
      </footer>
    </div>
  );
}
