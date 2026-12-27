import { InboxSettings, AgentActivity } from "./Delegation";
import { deviceState, tabState } from "../utils/storage";
import { RerunButton } from "./Reruns";
import { checkName, hostedSummary, pullRevision } from "./validation";
import { CheckRows } from "./Checks";
import { PullRow } from "./GitForms";
import { failedCI, freshness, recentChecks, short, stored, remember, supported, useDelivery } from "./delivery";
import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  AlertCircle,
  ChevronRight,
  FileDiff,
  Folder,
  FolderPlus,
  GitBranch,
  Clock,
  Pencil,
  Plus,
  Send,
  RefreshCw,
  Unlink,
} from "lucide-react";
import { ArtifactLink } from "../components/Timeline";
import { useStore } from "../store";
import type { BlobAttachment, SessionSummary, WorkspaceDeltaRef } from "../types";
import { useWork } from "./context";
import {
  assignment,
  taskProject,
  job,
  agentState,
  progress,
  agentWorkspaces,
  canShareFolders,
  workspaceName,
  type Group,
  type Task,
  type Workspace,
} from "./model";

const Team = React.lazy(() => import("./Team"));

export function TaskPanel() {
  const { current, open, machines, errors, attention, readOnly } = useWork();
  const { activeSession, selectSession, closeWorkbench } = useStore();
  if (!current || !activeSession) return null;
  const s = activeSession;
  const host = machines.get(s.owner_node);
  const locked = readOnly(s.owner_node);
  const blockers = attention.filter((a) => a.group.id === current.id && a.kind !== "result" && !a.source);
  return (
    <Overview key={current.id} id={current.id}>
      <Brief key={current.id} group={current} />
      <JumpLinks group={current} session={s} />
      {!!blockers.length && (
        <section>
          <h3 className="w-work-heading">Needs attention · {blockers.length}</h3>
          {blockers.map((item) => (
            <button
              className="w-work-row"
              key={item.id}
              onClick={() => {
                if (item.report) open({ kind: "report", id: item.id });
                else if (item.approval) open({ kind: "decision", id: item.id });
                else {
                  closeWorkbench();
                  void selectSession(item.session.session_id);
                }
              }}
            >
              <span className="flex items-center gap-2">
                <AlertCircle size={15} color="var(--w-amber)" />
                {item.session.title}
              </span>
              <span className="task-sub">{item.title}</span>
            </button>
          ))}
        </section>
      )}
      <Suggestions group={current} />
      <Workspaces group={current} />
      <section className="space-y-1" data-overview="agents">
        <h3 className="w-work-heading flex items-center justify-between">
          Agents · {current.active.length}
          <button
            className="w-btn w-btn-sm"
            disabled={locked}
            onClick={() => open({ kind: "continue", id: s.session_id })}
          >
            <Send size={13} /> Hand off work
          </button>
        </h3>
        {current.active.length > 1 && <AgentActivity agents={current.active} />}
        {current.active.map((member) => (
          <button
            key={member.session_id}
            className="w-work-row"
            data-selected={member.session_id === s.session_id}
            onClick={() => {
              if (window.innerWidth < 768) closeWorkbench();
              void selectSession(member.session_id);
            }}
          >
            <span className="flex justify-between items-center gap-2">
              <strong className="truncate">{job(member, current)}</strong>
              <span className="w-muted text-xs">{agentState(member)}</span>
            </span>
            <span className="text-xs w-muted">
              {[
                member.driver,
                member.owner_name,
                ...agentWorkspaces(current, member).map((w) => workspaceName(w, current.workspaces)),
              ].join(" · ")}
            </span>
            {progress(member) !== member.state && <span className="line-clamp-3">{progress(member)}</span>}
          </button>
        ))}
        {host?.agent_protocol && (
          <React.Suspense fallback={null}>
            <Team key={s.session_id + ":" + s.generation} group={current} session={s} />
          </React.Suspense>
        )}
        <InboxSettings key={s.session_id} session={s} />
        {canShareFolders(host, s.driver) &&
          (host?.agent_workspaces?.[s.session_id]?.checkout_ids.length ||
            ((!host?.executions?.[s.session_id] || host.executions[s.session_id].share_writes) &&
              current.workspaces.some((w) => w.node === s.owner_node && w.path !== s.workspace_path))) && (
            <button className="w-btn" onClick={() => open({ kind: "agent-folders", id: s.session_id })}>
              <FolderPlus size={15} />
              Agent workspaces
            </button>
          )}
      </section>
      <PullRequests group={current} />
      <Artifacts key={"files-" + current.id} group={current} source={s} />
      <section className="w-work-form">
        <div>
          <h3 className="w-work-heading">Workspace · @{s.owner_name}</h3>
          <span className="w-mono w-muted text-xs break-all">{s.workspace_path}</span>
        </div>
        {errors.has(s.owner_node) && <p role="alert">{errors.get(s.owner_node)}</p>}
        {!locked && host?.can_run && (!current.workspaces.length || (host.work_version ?? 0) < 4) && (
          <Run key={"run-" + s.session_id} session={s} />
        )}
        <ReviewPanel key={s.session_id + ":" + s.generation} session={s} group={current} />
      </section>
    </Overview>
  );
}

// Keep the overview's reading position when drilling into a file or check.
// The checkout summaries can arrive after the rest of the pane.
function Overview({ id, children }: { id: string; children: React.ReactNode }) {
  const pane = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = pane.current;
    if (!el) return;
    const key = "wisp.overview." + id;
    let top = 0;
    try {
      top = Number(tabState.getItem(key)) || 0;
    } catch {}
    let observer: ResizeObserver | undefined;
    const restore = () => {
      el.scrollTop = top;
      if (Math.abs(el.scrollTop - top) < 2) observer?.disconnect();
    };
    const stop = () => observer?.disconnect();
    if (top > 0) {
      observer = new ResizeObserver(restore);
      for (const child of el.children) observer.observe(child);
      restore();
      el.addEventListener("pointerdown", stop);
      el.addEventListener("wheel", stop);
      el.addEventListener("keydown", stop);
    }
    return () => {
      stop();
      el.removeEventListener("pointerdown", stop);
      el.removeEventListener("wheel", stop);
      el.removeEventListener("keydown", stop);
      try {
        tabState.setItem(key, String(el.scrollTop));
      } catch {}
    };
  }, [id]);
  return (
    <div ref={pane} className="w-task-panel w-work-body">
      {children}
    </div>
  );
}

function JumpLinks({ group, session }: { group: Group; session: SessionSummary }) {
  const { states } = useDelivery();
  const { machines, open } = useWork();
  const host = machines.get(session.owner_node);
  if (group.active.length <= 2 && group.workspaces.length <= 2) return null;
  const pulls = group.workspaces.reduce((sum, w) => sum + (states.get(w.id)?.data?.pulls?.length || 0), 0);
  return (
    <nav className="task-jumps" aria-label="Jump within overview">
      {host?.automations && (
        <button
          type="button"
          onClick={(e) => {
            const panel = e.currentTarget.closest(".w-task-panel");
            const follow = panel?.querySelector<HTMLDetailsElement>(".team-follow-ups");
            if (!follow) {
              open({ kind: "automations", owner: session.session_id });
              return;
            }
            follow.open = true;
            follow.querySelector("summary")?.focus({ preventScroll: true });
            follow.scrollIntoView({ block: "start" });
          }}
        >
          Follow-ups
        </button>
      )}
      {(
        [
          ["agents", "agents", group.active.length],
          ["workspaces", "workspaces", group.workspaces.length],
          ["pulls", pulls === 1 ? "PR" : "PRs", pulls],
        ] as const
      ).map(([section, name, count]) =>
        count > 0 ? (
          <button
            key={section}
            type="button"
            onClick={(e) => {
              const panel = e.currentTarget.closest(".w-task-panel");
              const target = panel?.querySelector<HTMLElement>('[data-overview="' + section + '"]');
              if (!target || !panel) return;
              target.tabIndex = -1;
              target.focus({ preventScroll: true });
              panel.scrollTop += target.getBoundingClientRect().top - panel.getBoundingClientRect().top;
            }}
          >
            {count} {count === 1 && section !== "pulls" ? name.slice(0, -1) : name}
          </button>
        ) : null
      )}
    </nav>
  );
}

function PullRequests({ group }: { group: Group }) {
  const { states } = useDelivery();
  const pulls = group.workspaces.flatMap((w) => (states.get(w.id)?.data?.pulls || []).map((pr) => ({ pr, w })));
  if (!pulls.length) return null;
  return (
    <section className="task-pulls" data-overview="pulls">
      <h3 className="w-work-heading">Pull requests · {pulls.length}</h3>
      {pulls.map(({ pr, w }) => (
        <div key={w.id + pr.url}>
          <p className="task-sub">
            {workspaceName(w, group.workspaces)} · {w.host}
          </p>
          <PullRow ws={w} pr={pr} />
        </div>
      ))}
    </section>
  );
}

function ValidationSummary({ group }: { group: Group }) {
  const { states, check, dismissCheck } = useDelivery();
  const { errors, setWorkspace } = useWork();
  const { openWorkbench } = useStore();
  const checks = group.workspaces.flatMap((ws) =>
    recentChecks(states.get(ws.id)?.data).map((run) => ({ ws, run, state: freshness(run, states, errors) }))
  );
  const failures = checks.filter((c) => c.state === "Current" && ["failed", "timed_out"].includes(c.run.status));
  const stale = checks.filter((c) => c.state === "Stale");
  const uncertain = checks.filter((c) => c.state === "Unverified");
  const interrupted = checks.filter((c) => c.state === "Current" && c.run.status === "interrupted");
  const stopped = checks.filter((c) => c.state === "Current" && c.run.status === "stopped").length;
  const passed = checks.filter((c) => c.state === "Current" && c.run.status === "passed").length;
  const running = checks.filter((c) => c.state === "Running").length;
  const verifying = checks.filter((c) => c.state === "Checking").length;
  const reports = group.workspaces.flatMap((ws) =>
    (states.get(ws.id)?.data?.pulls || []).filter((pr) => pr.state === "OPEN").map((pr) => ({ ws, pr }))
  );
  const ci = reports.flatMap(({ ws, pr }) => pr.checks.filter(failedCI).map((f) => ({ ws, name: f.name })));
  if (!checks.length && !reports.length) return null;
  const inputs = new Set(checks.flatMap((c) => c.run.inputs.map((i) => i.id)));
  const unchecked = group.workspaces.filter((w) => !inputs.has(w.id) && states.get(w.id)?.data?.validation).length;
  const missing = reports.filter((r) => !r.pr.checks.length).length;
  const revisions = reports.map(({ pr, ws }) => pullRevision(pr, states.get(ws.id), errors.has(ws.node)));
  const different = revisions.filter((r) => r === "Different").length;
  const unknown = revisions.filter((r) => r === "Unverified").length;
  const hostedChecks = reports.flatMap((r) => r.pr.checks);
  const summary = [
    failures.length && failures.length + " failed",
    passed && passed + " passed",
    running && running + " running",
    verifying && verifying + " checking",
    stale.length && stale.length + " stale",
    interrupted.length && interrupted.length + " interrupted",
    uncertain.length && uncertain.length + " unverified",
    stopped && stopped + " stopped",
    unchecked && unchecked + (unchecked === 1 ? " workspace unchecked" : " workspaces unchecked"),
  ]
    .filter(Boolean)
    .join(" · ");
  const first = failures[0] || interrupted[0] || stale[0] || uncertain[0];
  const status = failures.length ? "Failed" : interrupted.length ? "Interrupted" : first?.state;
  const hosted = !failures.length && ci[0];
  const ws = hosted ? hosted.ws : first?.ws;
  const target =
    ws && !hosted && first?.run.inputs.length > 1
      ? first.run.inputs
          .map((input) => {
            const member = group.workspaces.find((w) => w.id === input.id);
            return member ? workspaceName(member, group.workspaces) : "Unavailable input";
          })
          .join(" + ")
      : ws && workspaceName(ws, group.workspaces);
  return (
    <div className="validation-summary">
      {!!checks.length && <span className="task-sub">Checks · {summary || "Stopped"}</span>}
      {!!reports.length && (
        <span className="task-sub">
          Hosted CI · {hostedSummary(hostedChecks)}
          {missing > 0 && hostedChecks.length > 0
            ? " · " + missing + (missing === 1 ? " PR without checks" : " PRs without checks")
            : ""}
        </span>
      )}
      {(!!different || !!unknown || revisions.includes("Checking")) && (
        <span className="task-sub">
          {[
            different &&
              (different === 1 ? "1 checkout differs from its PR" : different + " checkouts differ from their PRs"),
            unknown && unknown + " unverified",
            revisions.includes("Checking") && "Checking PR revisions…",
          ]
            .filter(Boolean)
            .join(" · ")}
        </span>
      )}
      <RerunButton group={group} />
      {ws && (
        <button
          className="w-work-row"
          data-danger={!!(failures.length || hosted)}
          onClick={() => {
            if (hosted) {
              dismissCheck();
              setWorkspace(ws);
              openWorkbench("diff");
            } else check(ws, first.run.id);
          }}
        >
          {failures.length || hosted ? <AlertCircle size={16} /> : <Clock size={16} />}
          <strong>
            {hosted ? "Hosted CI · " + hosted.name : status + " · " + checkName(first.run)} · {target} · {ws.host}
          </strong>
          <ChevronRight size={16} />
        </button>
      )}
    </div>
  );
}

function Suggestions({ group }: { group: Group }) {
  const { machines, open, readOnly } = useWork();
  const [hidden, hide] = useState(new Set<string>());
  const items = group.active
    .flatMap((s) =>
      (machines.get(s.owner_node)?.suggestions || [])
        .filter((hint) => hint.session_id === s.session_id)
        .map((hint) => ({ s, hint, key: "wisp.suggestion." + s.session_id + "." + hint.seq }))
    )
    .filter((item) => !hidden.has(item.key) && !deviceState.getItem(item.key));
  if (!items.length) return null;
  return (
    <section className="space-y-2">
      <h3 className="w-work-heading">Suggested workspaces</h3>
      {items.map(({ s, hint, key }) => (
        <div key={key} className="workspace-hint">
          <strong>{hint.name}</strong>
          <small>
            Suggested by {job(s, group)} on {s.owner_name}
          </small>
          <p>{hint.reason}</p>
          <div className="inline-actions">
            {!readOnly(s.owner_node) && (
              <button className="w-btn" onClick={() => open({ kind: "attach", suggestion: hint })}>
                Choose folder
              </button>
            )}
            <button
              className="w-btn w-btn-ghost"
              onClick={() => {
                hide((old) => new Set([...old, key]));
                deviceState.setItem(key, "1");
              }}
            >
              Hide here
            </button>
          </div>
        </div>
      ))}
    </section>
  );
}

function Workspaces({ group }: { group: Group }) {
  const { open, refresh, setWorkspace, readOnly, machines, errors } = useWork();
  const { states, dismissCheck } = useDelivery();
  const { transport, showToast, openWorkbench } = useStore();
  const [detaching, confirm] = useState("");
  const [failure, fail] = useState("");
  async function detach(ws: Workspace) {
    try {
      await transport.work(ws.node, { op: "detach", checkout_id: ws.id });
      await refresh(ws.node);
      confirm("");
      showToast("Workspace detached. Files and agents are unchanged.", {
        label: "Undo",
        onClick: () =>
          transport
            .work(ws.node, { op: "attach", thread_id: group.id, path: ws.path, isolated: false })
            .then(() => refresh(ws.node))
            .catch((e) => showToast(e.message)),
      });
    } catch (err) {
      fail((err as Error).message);
    }
  }
  return (
    <section className="task-checkouts task-changes" data-overview="workspaces">
      <ValidationSummary group={group} />
      <div className="inline-actions">
        <h3 className="w-work-heading">Workspaces · {group.workspaces.length}</h3>
        <button
          className="w-btn w-btn-sm"
          onClick={() => open({ kind: "attach" })}
          disabled={readOnly(group.root.owner_node)}
        >
          <FolderPlus size={15} />
          Add workspace
        </button>
      </div>
      {!group.workspaces.length && (
        <p className="task-sub">No workspace attached. Add one when you’re ready to work with files.</p>
      )}
      {group.workspaces.map((w) => {
        const label = workspaceName(w, group.workspaces);
        const state = states.get(w.id);
        const data = state?.data;
        const error = errors.get(w.node) || state?.error;
        const conflicts = data?.files.filter((f) => f.conflict).length || 0;
        const staged = data?.files.filter((f) => f.staged && !f.conflict).length || 0;
        const count = data?.files.length || 0;
        const branch = data?.is_git ? data.branch || short(data.head) : "";
        const changes = error
          ? "Reconnect"
          : !supported(machines.get(w.node)?.work_version)
            ? "Update host"
            : !data
              ? "Checking…"
              : !data.is_git
                ? "No Git"
                : (count ? count + " changed" : "Clean") + (staged ? " · " + staged + " staged" : "");
        return (
          <div key={w.id} className="checkout-row">
            <div className="inline-actions">
              <button
                className="checkout-name"
                title={w.path}
                onClick={() => {
                  setWorkspace(w);
                  openWorkbench("files");
                }}
              >
                {w.isolated ? <GitBranch size={16} /> : <Folder size={16} />}
                <span>
                  <span className="sr-only">Open files in </span>
                  <strong>{label}</strong>
                  <small>
                    on {w.host} · {w.isolated ? "Isolated" : "Shared folder"}
                  </small>
                </span>
              </button>
              {!readOnly(w.node) && (
                <div className="flex">
                  <button
                    className="nav-icon"
                    title="Add agent"
                    aria-label={"Add agent to " + label}
                    onClick={() => open({ kind: "delegate", id: w.id })}
                  >
                    <Plus size={16} />
                  </button>
                  {!!machines.get(w.node)?.work_version && (
                    <button
                      className="nav-icon"
                      aria-label={"Detach " + label}
                      title="Detach workspace"
                      onClick={() => confirm(w.id)}
                    >
                      <Unlink size={14} />
                    </button>
                  )}
                </div>
              )}
            </div>
            <div className="checkout-context">
              <details>
                <summary title={"Show location · " + w.path}>{branch || "Location"}</summary>
                <code className="task-sub break-all">{w.path}</code>
              </details>
              <button
                type="button"
                className="checkout-diff"
                aria-label={"Changes in " + label + " on " + w.host + " · " + changes}
                onClick={() => {
                  dismissCheck();
                  setWorkspace(w);
                  openWorkbench("diff");
                }}
              >
                <FileDiff size={14} />
                {changes}
                <ChevronRight size={14} />
              </button>
            </div>
            {error && <span className="task-sub">{error}</span>}
            {!error && (data?.operation || !!conflicts) && (
              <span className="git-warning">
                {[data?.operation && data.operation + " in progress", conflicts ? conflicts + " unmerged" : ""]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            )}
            {data && <CheckRows ws={w} summary={data} compact />}
            {w.id === detaching && (
              <div>
                <p>Detach {label} from this task? Files, access and running agents stay as they are.</p>
                <div className="inline-actions">
                  <button className="w-btn" onClick={() => confirm("")}>
                    Cancel
                  </button>
                  <button className="w-btn" onClick={() => detach(w)}>
                    Detach workspace
                  </button>
                </div>
              </div>
            )}
          </div>
        );
      })}
      {failure && <p role="alert">{failure}</p>}
    </section>
  );
}

function Brief({ group }: { group: Group }) {
  const { machines, refresh, errors, projects: catalog, readOnly } = useWork();
  const { transport } = useStore();
  const { task, root } = group;
  const key = "wisp.brief." + group.id;
  const [draft, setDraft] = useState<(Task & { projectInput?: string }) | undefined>(() => {
    try {
      return JSON.parse(tabState.getItem(key) || "null") || undefined;
    } catch {
      return;
    }
  });
  const [expanded, expand] = useState(false);
  useEffect(() => {
    try {
      if (draft) tabState.setItem(key, JSON.stringify(draft));
      else tabState.removeItem(key);
    } catch {}
  }, [draft, key]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const project = taskProject(task, catalog);
  const unavailable = !machines.has(root.owner_node) || errors.has(root.owner_node);
  const locked =
    group.missingOwner || readOnly(root.owner_node) || machines.get(root.owner_node)?.access?.prompt === false;
  const objective = task.objective.trim().split("\n");
  if (objective[0].trim() === (task.title || root.title).trim()) objective.shift();
  const brief = objective.join("\n").trim();
  return (
    <section>
      {!draft || locked ? (
        <>
          <div className="flex gap-2 justify-between items-center">
            <div>
              <h2 className="font-semibold">{brief ? "Objective" : "Task brief"}</h2>
              {(task.project || task.pinned) && (
                <p className="task-sub">{[project, task.pinned && "Pinned"].filter(Boolean).join(" · ")}</p>
              )}
            </div>
            <button
              className="w-btn w-btn-ghost w-btn-sm"
              disabled={unavailable || locked}
              onClick={() => setDraft(task)}
            >
              <Pencil size={13} /> Edit task
            </button>
          </div>
          {group.missingOwner ? (
            <p className="task-sub">
              Connect to the machine that started this task to see its brief. You can keep working with connected
              agents.
            </p>
          ) : (
            unavailable && <p className="text-xs w-muted">Waiting for task owner @{root.owner_name}</p>
          )}
          {(["objective", "next", "summary", "decisions"] as const).map((k) => {
            const text = k === "objective" ? brief : task[k];
            if (!text) return null;
            const long = text.length > 180 || text.split("\n").length > 4;
            return (
              <div key={k} className="mt-2">
                {k !== "objective" && (
                  <h3 className="w-work-heading">
                    {k === "next" ? "Next steps" : k[0].toUpperCase() + k.slice(1)}
                  </h3>
                )}
                <p className={"whitespace-pre-wrap" + (long && !expanded ? " line-clamp-3" : "")}>{text}</p>
                {long && (
                  <button className="w-btn w-btn-ghost" onClick={() => expand(!expanded)}>
                    {expanded ? "Show less" : "Read full brief"}
                  </button>
                )}
              </div>
            );
          })}
          {!task.revision && !group.missingOwner && (
            <p className="w-muted text-xs mt-2">
              Add an objective, decisions or next steps to share with the next agent.
            </p>
          )}
        </>
      ) : (
        <form
          className="w-work-form"
          onSubmit={async (e) => {
            e.preventDefault();
            if (busy) return;
            setBusy(true);
            try {
              // Leave the saved ID intact on an unrelated brief edit, even if
              // its catalog was renamed or went offline while the form was open.
              const { projectInput, ...value } = draft;
              if (projectInput !== undefined) {
                const name = projectInput.trim();
                const matches = catalog.filter((p) => (p.label || p.name) === name);
                if (matches.length > 1 || (!matches.length && catalog.some((p) => p.name === name)))
                  throw new Error("Several projects have this name. Choose the intended project from the list.");
                const selected = matches[0];
                Object.assign(value, selected ? assignment(selected) : { project: name, project_id: null });
              }
              await transport.work(root.owner_node, {
                op: "save_task",
                session_id: root.session_id,
                task: { ...value, title: draft.title.trim() || root.title },
              });
              await refresh(root.owner_node);
              setDraft(undefined);
              setError("");
            } catch (err) {
              setError((err as Error).message);
              await refresh(root.owner_node);
            } finally {
              setBusy(false);
            }
          }}
        >
          <label>
            Task name
            <input
              className="w-input"
              value={draft.title}
              onChange={(e) => setDraft({ ...draft, title: e.target.value })}
            />
          </label>
          <label>
            Project
            <input
              className="w-input"
              list="work-projects"
              placeholder="Optional"
              value={draft.projectInput ?? taskProject(draft, catalog)}
              onChange={(e) => setDraft({ ...draft, projectInput: e.target.value })}
            />
          </label>
          <datalist id="work-projects">
            {catalog.map((p) => (
              <option key={p.id} value={p.label || p.name} />
            ))}
          </datalist>
          <label className="w-work-check">
            <input
              type="checkbox"
              checked={draft.pinned}
              onChange={(e) => setDraft({ ...draft, pinned: e.target.checked })}
            />
            Pin task
          </label>
          {(["objective", "summary", "decisions", "next"] as const).map((k) => (
            <label key={k}>
              {k === "next" ? "Next steps" : k[0].toUpperCase() + k.slice(1)}
              <textarea
                rows={k === "summary" ? 4 : 2}
                className="w-input normal-case"
                value={draft[k]}
                onChange={(e) => setDraft({ ...draft, [k]: e.target.value })}
              />
            </label>
          ))}
          {error && <p role="alert">{error}</p>}
          {task.revision !== draft.revision && (
            <button type="button" className="w-btn" onClick={() => setDraft(task)}>
              Load latest version
            </button>
          )}
          <div className="flex items-center gap-2">
            <button className="w-btn w-btn-primary" disabled={busy || unavailable}>
              Save task
            </button>
            <button
              type="button"
              className="w-btn w-btn-ghost"
              onClick={() => {
                setDraft(undefined);
                setError("");
              }}
            >
              Cancel
            </button>
          </div>
        </form>
      )}
    </section>
  );
}

function Artifacts({ group, source }: { group: Group; source: SessionSummary }) {
  const { transport, showToast } = useStore();
  const { readOnly, machines } = useWork();
  const { states } = useDelivery();
  const writable = !readOnly(source.owner_node) && machines.get(source.owner_node)?.access?.workspace !== false;
  const [path, setPath] = useState("");
  const [busy, setBusy] = useState(false);
  const [version, reload] = useState(0);
  const [files, setFiles] = useState<[string, BlobAttachment][]>([]);
  const [error, setError] = useState("");
  const nodes = [...new Set(group.members.map((s) => s.owner_node))].sort().join(",");
  useEffect(() => {
    setPath("");
  }, [source.session_id]);
  useEffect(() => {
    let live = true;
    void Promise.allSettled(
      nodes
        .split(",")
        .map((id) => transport.work<[string, BlobAttachment][]>(id, { op: "artifacts", thread_id: group.id }))
    ).then((results) => {
      if (!live) return;
      setFiles(results.flatMap((r) => (r.status === "fulfilled" ? r.value : [])));
      setError(results.some((r) => r.status === "rejected") ? "Some machines could not be reached." : "");
    });
    return () => {
      live = false;
    };
  }, [group.id, nodes, version, transport]);
  const attachments = new Map<string, { node: string; label: string; file: BlobAttachment }>();
  // A command may run in an attached checkout without an agent. It won't
  // have a session event. Prefer the exact checkout when one is known.
  for (const [id, file] of files) {
    const s = group.members.find((m) => m.session_id === id);
    if (!s) continue;
    attachments.set(id + "." + file.name + "." + file.blob_hash, {
      node: s.owner_node,
      label: job(s, group) + " · " + s.owner_name,
      file,
    });
  }
  for (const w of group.workspaces) {
    for (const item of states.get(w.id)?.data?.validation?.items || []) {
      if (!item.artifact) continue;
      const label = workspaceName(w, group.workspaces) + " · " + w.host;
      if (item.session_id)
        attachments.delete(item.session_id + "." + item.artifact.name + "." + item.artifact.blob_hash);
      attachments.set(w.id + "." + item.artifact.name + "." + item.artifact.blob_hash, {
        node: w.node,
        label,
        file: item.artifact,
      });
    }
  }
  return (
    <section className="w-work-form">
      <h3 className="w-work-heading flex justify-between items-center">
        Artifacts · {attachments.size}
        <button
          className="w-btn w-btn-ghost w-btn-icon"
          aria-label="Refresh artifacts"
          onClick={() => reload((n) => n + 1)}
        >
          <RefreshCw size={13} />
        </button>
      </h3>
      {[...attachments].map(([id, { node, label, file: f }]) => (
        <div key={id}>
          <ArtifactLink ownerNode={node} blobHash={f.blob_hash} mime={f.mime} bytes={f.bytes} name={f.name} />
          <span className="w-muted text-xs ml-2">{label}</span>
        </div>
      ))}
      {error && <p className="text-xs w-muted">{error}</p>}
      {writable && (
        <form
          className="flex gap-2"
          onSubmit={async (e) => {
            e.preventDefault();
            if (busy || !path.trim()) return;
            setBusy(true);
            try {
              await transport.publishArtifact(source.session_id, path.trim());
              setPath("");
              reload((n) => n + 1);
            } catch (err) {
              showToast((err as Error).message);
            } finally {
              setBusy(false);
            }
          }}
        >
          <input
            className="w-input min-w-0"
            aria-label="Artifact file"
            placeholder={"File in @" + source.owner_name + " workspace"}
            value={path}
            onChange={(e) => setPath(e.target.value)}
          />
          <button className="w-btn" disabled={!path.trim() || busy}>
            Publish
          </button>
        </form>
      )}
    </section>
  );
}

function ReviewPanel({ session, group }: { session: SessionSummary; group: Group }) {
  const { transport, openWorkbench } = useStore();
  const { machines, refresh, readOnly, setWorkspace } = useWork();
  const ws = agentWorkspaces(group, session).find((w) => w.path === session.workspace_path);
  const locked = readOnly(session.owner_node) || machines.get(session.owner_node)?.access?.workspace === false;
  const key = "wisp.review-notes." + session.session_id + "." + session.generation;
  const [snapshot, setSnapshot] = useState<WorkspaceDeltaRef>();
  const [notes, setNotes] = useState(() => stored(key, ""));
  const [result, setResult] = useState("reviewed");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const id = session.session_id;
  const owner = session.owner_node;
  const history = group.members
    .flatMap((s) => (machines.get(s.owner_node)?.reviews[s.session_id] ?? []).map((review) => ({ review, s })))
    .sort((a, b) => b.review.at_ms - a.review.at_ms);
  async function perform(save: boolean) {
    setError("");
    setBusy(true);
    try {
      if (save && snapshot) {
        await transport.work(owner, { op: "review", session_id: id, revision: snapshot.revision, result, notes });
        await refresh(owner);
        setNotes("");
        remember(key, null);
      } else {
        setSnapshot(await transport.work<WorkspaceDeltaRef>(owner, { op: "revision", session_id: id }));
      }
    } catch (err) {
      setError((err as Error).message);
      setSnapshot(undefined);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      {!locked && (
        <div className="flex items-center gap-2 flex-wrap">
          <button className="w-btn" disabled={busy} onClick={() => perform(false)}>
            {snapshot ? "Refresh revision" : "Capture revision"}
          </button>
          {ws && (
            <button
              className="w-btn w-btn-ghost"
              onClick={() => {
                setWorkspace(ws);
                openWorkbench("diff");
              }}
            >
              See changes
            </button>
          )}
        </div>
      )}
      {!locked && snapshot && (
        <>
          <p className="text-xs w-muted">
            Captured {snapshot.revision.slice(0, 12)} · {(snapshot.bytes / 1024).toFixed(1)} KiB. Saving checks that
            the workspace still matches.
          </p>
          <label>
            Human report
            <select className="w-input" value={result} onChange={(e) => setResult(e.target.value)}>
              <option value="reviewed">Reviewed</option>
              <option value="changes_requested">Changes requested</option>
              <option value="verified">Validation passed</option>
              <option value="failed">Validation failed</option>
            </select>
          </label>
          <textarea
            aria-label="Review notes"
            className="w-input"
            placeholder="What did you check?"
            rows={2}
            value={notes}
            onChange={(e) => {
              setNotes(e.target.value);
              remember(key, e.target.value || null);
            }}
          />
          <button className="w-btn" disabled={busy} onClick={() => perform(true)}>
            Record result
          </button>
        </>
      )}
      {error && <p role="alert">{error}</p>}
      {!!history.length && (
        <details open>
          <summary>Task review history · {history.length}</summary>
          {history.map(({ review, s }, i) => (
            <div key={i} className="w-work-block mt-2">
              <strong className="capitalize">{review.result.replaceAll("_", " ")}</strong> · Human report ·{" "}
              {job(s, group)} on {s.owner_name}
              <p>{review.notes}</p>
              <p className="w-muted text-xs" title={"Recorded by " + review.actor}>
                {new Date(review.at_ms).toLocaleString()} · {review.revision.slice(0, 12)}
                {snapshot &&
                  (snapshot.revision === review.revision ? " · Matches capture" : " · Different revision")}
              </p>
            </div>
          ))}
        </details>
      )}
    </>
  );
}

function Run({ session }: { session: SessionSummary }) {
  const { transport, showToast, eventsBySession } = useStore();
  const { machines, refresh } = useWork();
  const [command, setCommand] = useState("");
  const [busy, setBusy] = useState(false);
  const id = session.session_id;
  const owner = session.owner_node;
  const runs = Object.entries(machines.get(owner)?.runs ?? {}).filter(([, sid]) => sid === id);
  const output = eventsBySession
    .get(id)
    ?.filter((e) => e.kind.type === "tool_call_output" && e.kind.call_id.startsWith("run_"))
    .at(-1);
  useEffect(() => {
    if (output) void refresh(owner);
  }, [output?.seq, owner, refresh]);
  async function send(action: Record<string, unknown>) {
    setBusy(true);
    try {
      await transport.work(owner, action);
      await refresh(owner);
    } catch (err) {
      showToast((err as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <details>
      <summary>One-off command</summary>
      <form
        className="w-work-form pt-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (!command.trim() || busy) return;
          try {
            const argv = command.trim().startsWith("[") ? JSON.parse(command) : command.trim().split(/\s+/);
            void send({ op: "run", session_id: id, argv });
          } catch {
            showToast("Use a JSON array of argument strings.");
          }
        }}
      >
        <input
          className="w-input w-mono"
          aria-label="Command"
          placeholder="cargo test"
          value={command}
          onChange={(e) => setCommand(e.target.value)}
        />
        <p className="text-xs w-muted">
          Arguments split on spaces. Use a JSON array for quoted arguments. Commands and output are saved to the
          timeline. Five-minute limit.
        </p>
        <button className="w-btn" disabled={busy || !command.trim()}>
          Run on @{session.owner_name}
        </button>
        {runs.map(([run_id]) => (
          <button
            type="button"
            className="w-btn"
            key={run_id}
            disabled={busy}
            onClick={() => send({ op: "cancel", run_id })}
          >
            Stop {run_id.slice(-6)}
          </button>
        ))}
        {output?.kind.type === "tool_call_output" && (
          <pre className="w-work-block overflow-auto max-h-48 text-xs whitespace-pre-wrap">
            {JSON.stringify(output.kind.output, null, 2)}
          </pre>
        )}
      </form>
    </details>
  );
}
