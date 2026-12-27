import { Portrait } from "./Manager";
import { useState } from "react";
import {
  ChevronRight,
  CircleUserRound,
  Crown,
  Folder,
  FolderPlus,
  GitFork,
  MoreHorizontal,
  Plus,
  Settings2,
  X,
} from "lucide-react";
import { useStore } from "../store";
import { deviceState } from "../utils/storage";
import { useWork } from "./context";
import { assignment, inCollection, resolveLead, type Collection } from "./model";
import { AgentOptions, emptyChoice, FolderPicker, useChoice, type Destination } from "./WorkspacePicker";
import { useLaunch } from "./Launch";
import type { SessionSummary } from "../types";

const coordinatorKey = "wisp.coordinator-host";
export function rememberCoordinator(node: string) {
  deviceState.setItem(coordinatorKey, node);
}
export function useLead(project?: Collection, override?: string) {
  const { machines, groups, errors } = useWork();
  const { sessions, peers } = useStore();
  const scope = project ? "project:" + project.id : "personal";
  const candidates = [...machines.values()].filter((m) => m.addresses?.leads?.[scope]);
  const node =
    project?.owner ||
    override ||
    deviceState.getItem(coordinatorKey) ||
    (candidates.length === 1 ? candidates[0].node_id : "");
  const machine = machines.get(node);
  const route = resolveLead(machine, scope, sessions, groups);
  const peer = peers.get(node);
  const host = machine?.name || peer?.label || node.slice(0, 9);
  const offline = !!node && (!machine || errors.has(node));
  const state = offline
    ? "Offline"
    : project?.legacy
      ? "Connect project"
      : !node && candidates.length > 1
        ? "Choose coordinator"
        : route.candidates.length > 1
          ? "Choose conversation"
          : !route.session && route.identity
            ? "Choose conversation"
            : !route.session
              ? project
                ? "Choose lead"
                : "Set up"
              : "";
  return { ...route, node, host, offline, state, machine };
}

function useVisit() {
  const { closeWorkbench, selectSession, setMobileNewSheetOpen } = useStore();
  const { open } = useWork();
  return (session: SessionSummary) => {
    open(null);
    closeWorkbench();
    setMobileNewSheetOpen(false);
    void selectSession(session.session_id);
  };
}

export function LeadRow({
  project,
  expanded,
  toggle,
  count = 0,
  disabled,
}: {
  project?: Collection;
  expanded?: boolean;
  toggle?: () => void;
  count?: number;
  disabled?: boolean;
}) {
  const { attention, open, start, assignments } = useWork();
  const { activeSession } = useStore();
  const lead = useLead(project);
  const visit = useVisit();
  const s = lead.session;
  const id = project?.key || project?.id;
  const title = project?.label || project?.name || "Coordinator";
  const label = lead.name || (project ? title : "Personal Manager");
  const settings = lead.identity && lead.machine?.addresses?.managers?.[lead.identity];
  const here = s && activeSession?.session_id === s.session_id;
  const linked = new Set(
    Object.entries(lead.machine?.addresses?.bindings || {})
      .filter(([, identity]) => identity === lead.identity)
      .map(([id]) => id)
  );
  const jobs = assignments.filter(
    (a) =>
      linked.has(a.requester.session_id) ||
      a.ancestors?.some((id) => linked.has(id)) ||
      (!!a.worker && linked.has(a.worker.session_id))
  );
  const waiting = attention.filter(
    (a) =>
      a.kind !== "result" &&
      (linked.has(a.session.session_id) ||
        (project && inCollection(a.group.task, project)) ||
        (a.report && jobs.some((j) => j.id === a.report?.id)))
  ).length;
  const busy =
    s?.state === "running" ||
    jobs.some((a) => ["running", "preparing", "waiting", "queued"].includes(a.report.phase));
  const status =
    lead.state || (waiting ? "Needs you" : busy ? "Working" : s?.state === "failed" ? "Failed" : "Ready");
  const detail = [lead.name, lead.host, status !== "Ready" && status].filter(Boolean).join(" · ");
  const setup = () =>
    project?.legacy ? open({ kind: "project", id }) : open({ kind: "lead", project: id, host: lead.node });
  const contact = () => {
    if (!s && !lead.identity && !project?.legacy && (lead.state === "Set up" || lead.state === "Choose lead"))
      return open({ kind: "manager", personal: !project, project: id });
    if (!s || lead.state) return setup();
    if (!project) rememberCoordinator(lead.node);
    visit(s);
  };
  return (
    <div className={"lead-line " + (project ? "project-line" : "coordinator-line")} data-current={!!here}>
      {project && toggle && count > 0 && (
        <button
          className="nav-icon project-disclosure"
          aria-expanded={expanded}
          aria-label={(expanded ? "Collapse " : "Expand ") + title + " conversations"}
          onClick={toggle}
        >
          <ChevronRight size={13} />
        </button>
      )}
      <button
        className="nav-link lead-link"
        onClick={contact}
        title={title + " · " + detail}
        aria-current={here ? "page" : undefined}
      >
        {s ? (
          <Portrait index={settings ? settings.avatar : project ? 1 : 0} size={20} />
        ) : project ? (
          <Folder size={16} />
        ) : (
          <CircleUserRound size={17} />
        )}
        <span className="lead-label">
          <strong className="truncate">{label}</strong>
          {(lead.state || (project && title !== label)) && (
            <small className="truncate">{lead.state || title}</small>
          )}
        </span>
        {waiting > 0 ? (
          <span className="row-count" title="Needs you">
            {waiting}
          </span>
        ) : (
          <span
            className="lead-status"
            title={status}
            data-tone={lead.state ? "muted" : waiting ? "waiting" : busy ? "running" : "idle"}
          />
        )}
        <span className="sr-only">
          {[waiting > 0 && "need attention", lead.host, !lead.state && !waiting && status]
            .filter(Boolean)
            .join(" · ")}
        </span>
      </button>
      {project ? (
        <>
          <button
            type="button"
            className="nav-icon"
            aria-label={"Edit project " + title}
            title="Project and lead settings"
            onClick={() => open({ kind: "project", id })}
          >
            <MoreHorizontal size={16} />
          </button>
          <button
            type="button"
            className="nav-icon"
            aria-label={"New task in " + title}
            title="New conversation in this project"
            disabled={disabled}
            onClick={() => start(id)}
          >
            <Plus size={15} />
          </button>
        </>
      ) : (
        <button type="button" className="nav-icon" aria-label="Coordinator settings" onClick={setup}>
          <Settings2 size={16} />
        </button>
      )}
    </div>
  );
}

export function LeadSettings({ project, initial }: { project?: Collection; initial?: string }) {
  const { hostPeers, info } = useStore();
  const { machines } = useWork();
  const preferred = useLead(project, initial);
  const [chosen, select] = useState(
    preferred.node || hostPeers.find((p) => p.is_local)?.endpoint_id || info?.node_id || ""
  );
  const node =
    chosen ||
    preferred.node ||
    hostPeers.find((p) => p.is_local)?.endpoint_id ||
    hostPeers[0]?.endpoint_id ||
    "";
  return (
    <div className="w-work-body">
      {!project && hostPeers.length > 1 ? (
        <label>
          Coordinator machine
          <select className="w-input" value={node} onChange={(e) => select(e.target.value)}>
            {!hostPeers.find((p) => p.endpoint_id === node) && (
              <option value={node}>Unavailable machine</option>
            )}
            {hostPeers.map((p) => (
              <option key={p.endpoint_id} value={p.endpoint_id}>
                {p.label}
                {machines.get(p.endpoint_id)?.addresses?.leads?.personal ? " · Coordinator" : ""}
              </option>
            ))}
          </select>
        </label>
      ) : (
        <p className="w-muted">
          {project?.name || "Coordinator"} · {machines.get(node)?.name || "Machine unavailable"}
        </p>
      )}
      <LeadSetup key={node} node={node} project={project} />
    </div>
  );
}

function LeadSetup({ node, project }: { node: string; project?: Collection }) {
  const lead = useLead(project, node);
  const { session, machine, identity, host } = lead;
  const { transport, sessions, showToast } = useStore();
  const { groups, refresh, open, errors, readOnly } = useWork();
  const visit = useVisit();
  const directory = machine?.addresses;
  const [version, reset] = useState(directory?.revision);
  const [creating, create] = useState(false);
  const [sid, select] = useState(session?.session_id || "");
  const [reuse, link] = useState(!!identity);
  const [fileTask, setFileTask] = useState(true);
  const [name, rename] = useState(project?.name || "Coordinator");
  const [title, setTitle] = useState("");
  const [choice, change] = useState(emptyChoice);
  const [workspace, pick] = useState<Destination>();
  const [picking, browse] = useState(false);
  const [busy, wait] = useState(false);
  const [error, fail] = useState("");
  const { agent, mode } = useChoice(node, choice, project?.driver);
  const request = useLaunch("lead." + node + "." + lead.scope, () => {
    if (!project) rememberCoordinator(node);
  });
  const selected = !creating ? sessions.get(sid) : undefined;
  const task = selected && groups.get(selected.thread_id)?.task;
  const outside = !!(project && task && !inCollection(task, project));
  const canFile = !!(
    outside &&
    selected &&
    task &&
    !selected.parent_session_id &&
    task.anchor === selected.session_id &&
    !task.project &&
    !task.project_id
  );
  const bound = selected && directory?.bindings?.[selected.session_id];
  const existing = bound || (identity && reuse ? identity : undefined);
  const known = existing && directory?.names?.[existing];
  const label = project ? "lead" : "coordinator";
  const active = [...sessions.values()].filter(
    (s) =>
      s.owner_node === node &&
      !s.archived_at_ms &&
      s.state !== "moved" &&
      s.state !== "migrating" &&
      !groups.get(s.thread_id)?.task.archived
  );
  const members = (s: SessionSummary) =>
    Number(!!project && !!groups.get(s.thread_id) && inCollection(groups.get(s.thread_id)!.task, project));
  active.sort((a, b) => members(b) - members(a) || b.updated_at_ms - a.updated_at_ms);
  const stale = version !== undefined && version !== directory?.revision;
  const expected = version ?? directory?.revision;
  const canEdit = !!machine?.access?.manage && !readOnly(node) && !lead.offline && expected != null;
  if (request.notice) return request.notice;
  if (picking)
    return (
      <FolderPicker
        initial={node}
        existing={workspace}
        fixedHost
        forAgent
        suggestions={project?.folders}
        onBack={() => browse(false)}
        onPick={(d) => {
          pick(d);
          browse(false);
        }}
      />
    );
  async function save() {
    if (!canEdit || busy || stale || expected == null) return;
    const leadSelection = {
      expected,
      ...(existing
        ? { identity_id: existing }
        : { profile: { name: name.trim(), purpose: "", instructions: "" } }),
    };
    wait(true);
    fail("");
    try {
      if (creating && agent) {
        await request.launch(node, {
          lead: leadSelection,
          ...assignment(project),
          title: title.trim() || project?.name || "Coordinator",
          folders: workspace ? [workspace] : [],
          driver: agent.name,
          model: choice.model || null,
          effort: choice.effort || null,
          permission_mode: mode,
          prompt: "",
        });
      } else if (selected) {
        await transport.work(node, {
          op: "team",
          session_id: selected.session_id,
          generation: selected.generation,
          command: {
            action: "appoint",
            project_id: project?.id,
            lead: leadSelection,
            file_task_revision: canFile && fileTask ? task?.revision : undefined,
          },
        });
        if (!project) rememberCoordinator(node);
        await refresh(node);
        showToast("Default conversation updated");
        visit(selected);
      }
    } catch (err) {
      fail((err as Error).message);
      await refresh(node);
    } finally {
      wait(false);
    }
  }
  return (
    <>
      {session && (
        <div className="lead-current">
          <CircleUserRound size={19} />
          <span>
            <strong>{lead.name}</strong>
            <small>
              {session.title} · {host}
            </small>
          </span>
          <button
            className="w-btn"
            onClick={() => {
              if (!project) rememberCoordinator(node);
              visit(session);
            }}
          >
            Open
          </button>
        </div>
      )}
      {session && canEdit && (
        <div className="report-actions">
          <button className="w-btn" onClick={() => open({ kind: "coordination", id: session.session_id })}>
            Agent permissions
          </button>
          <button className="w-btn" onClick={() => open({ kind: "direct", id: session.session_id })}>
            <GitFork size={14} /> Direct work
          </button>
        </div>
      )}
      {lead.candidates.length > 1 && (
        <p role="status">{lead.name} has more than one conversation. Pick the one to receive messages.</p>
      )}
      {errors.has(node) && <p role="alert">{errors.get(node)}</p>}
      {!canEdit ? (
        <p className="w-muted">
          A current, connected project machine with workspace and management access is required to change the{" "}
          {label}.
        </p>
      ) : (
        <>
          <div className="lead-tabs">
            <button className="w-btn" aria-pressed={!creating} onClick={() => create(false)}>
              Use existing agent
            </button>
            <button
              className="w-btn"
              aria-pressed={creating}
              disabled={!machine?.access?.spawn || !machine?.access?.prompt}
              onClick={() => create(true)}
            >
              {session ? "Fresh conversation" : "Create " + label}
            </button>
          </div>
          {creating ? (
            <>
              <label>
                Conversation title
                <input
                  className="w-input"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder={project?.name || "Coordinator"}
                />
              </label>
              <div className="report-actions">
                <button className="w-btn" onClick={() => browse(true)}>
                  <FolderPlus size={14} />
                  {workspace ? "Change folder" : "Choose folder"}
                </button>
                {workspace && (
                  <button className="w-btn w-btn-ghost" onClick={() => pick(undefined)}>
                    <X size={14} /> Use scratch
                  </button>
                )}
              </div>
              <p className="task-sub">
                {workspace
                  ? (workspace.isolated ? "New worktree · " : "Direct edits · ") + workspace.path
                  : "Scratch · No project files shared"}
              </p>
              <AgentOptions node={node} value={choice} onChange={change} preferred={project?.driver} />
            </>
          ) : (
            <label>
              Default conversation
              <select
                aria-label="Default conversation"
                value={sid}
                className="w-input"
                onChange={(e) => select(e.target.value)}
              >
                <option value="">
                  {active.length ? "Choose a conversation" : "No active conversations"}
                </option>
                {active.map((s) => (
                  <option key={s.session_id} value={s.session_id}>
                    {[machine?.agent_names?.[s.session_id], s.title, s.driver].filter(Boolean).join(" · ")}
                  </option>
                ))}
              </select>
            </label>
          )}
          {canFile && project && (
            <label className="w-work-check">
              <input type="checkbox" checked={fileTask} onChange={(e) => setFileTask(e.target.checked)} />
              <span>
                File this task in {project.name}
                <small className="block w-muted">
                  Include this project’s shared notes in the task’s context.
                </small>
              </span>
            </label>
          )}
          {outside && !(canFile && fileTask) && (
            <p className="w-muted">
              This conversation stays {task?.project ? "in " + task.project : "outside the project"}. Its
              current task still determines which project notes it receives.
            </p>
          )}
          {!bound && identity && (
            <label className="w-work-check">
              <input type="checkbox" checked={reuse} onChange={(e) => link(e.target.checked)} /> Keep{" "}
              {lead.name || "the current identity"} and its instructions
            </label>
          )}
          {!existing && (
            <label>
              Agent name
              <input
                className="w-input"
                value={name}
                onChange={(e) => rename(e.target.value)}
                maxLength={100}
              />
            </label>
          )}
          <p className="w-muted">
            {existing && (
              <>
                Messages for {known || lead.name} will go to this conversation, including other lead roles for
                this identity.{" "}
              </>
            )}
            {creating && <>Earlier history stays searchable. No prompt runs until you send one. </>}
            Choosing a {label} grants no extra permissions.
          </p>
          {error && <p role="alert">{error}</p>}
          {stale ? (
            <button
              className="w-btn"
              onClick={() => {
                reset(directory?.revision);
                select("");
                link(false);
                fail("");
              }}
            >
              Review changed directory
            </button>
          ) : (
            <button
              className="w-btn w-btn-primary"
              onClick={save}
              disabled={busy || (creating ? !agent : !selected) || (!existing && !name.trim())}
            >
              {busy ? "Saving…" : creating ? "Create and set as " + label : "Set as " + label}
            </button>
          )}
        </>
      )}
    </>
  );
}
