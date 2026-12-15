import { decisionTitle } from "../utils/messages";
import React, { useEffect } from "react";
import { ChevronRight, ClipboardList, Pin, Plus, BellDot, Settings2 } from "lucide-react";
import { formatRepoName } from "../api";
import { useStore } from "../store";
import type { PeerInfo } from "../types";
import { useWork } from "./context";
import type { Group } from "./model";
import { useSessionFilters, useVisibleDecisions } from "./useInbox";
import { matchesSession, hasFilters } from "../utils/inbox";

export function Decisions({ decisions }: { decisions: ReturnType<typeof useVisibleDecisions> }) {
  const { open } = useWork();
  const { sessions } = useStore();
  if (!decisions.length) return null;
  return <section aria-label="Pending decisions" className="w-decisions">
    <h3 className="w-work-heading flex items-center justify-between">
      <span>Decisions · {decisions.length}</span><kbd title="Review oldest decision">!</kbd>
    </h3>
    {decisions.map(({ session, approval }) =>
      <button key={session.session_id + approval.approval_id} className="w-work-row"
        onClick={() => open({ kind: "decision", id: approval.approval_id })}>
        <span className="line-clamp-2 font-medium" title={decisionTitle(approval, sessions)}>{decisionTitle(approval, sessions)}</span>
        <span className="flex gap-1.5 w-muted text-xs">
          <span className="truncate">{session.title}</span><span className="truncate shrink-0 max-w-1/2">@{session.owner_name}</span>
        </span>
      </button>)}
  </section>;
}

export function Projects() {
  const { groups, current } = useWork();
  const { selectSession, info, unreadDoneIds } = useStore();
  const filters = useSessionFilters();
  const projects = new Map<string, Group[]>();
  for (const group of groups.values()) {
    const { task } = group;
    const active = group.active.filter(s =>
      matchesSession(s, formatRepoName(s.workspace_path, s.repo_url, info?.node_id === s.owner_node ? info?.cwd : null), filters)
    );
    if (!active.length) continue;
    const name = task.project.trim() || "Unassigned";
    projects.set(name, [...(projects.get(name) ?? []), { ...group, active }]);
  }
  if (!projects.size) return <p className="p-4 text-xs w-muted">
    {hasFilters(filters) ? "No tasks match your filters." : "Start a session to create a task."}
  </p>;
  return <div className="space-y-3">
    {[...projects.keys()].sort((a,b) => Number(a === "Unassigned") - Number(b === "Unassigned") || a.localeCompare(b))
      .map(name => <section key={name}>
        <h3 className="w-work-heading truncate" title={name}>{name}</h3>
        {projects.get(name)!.sort((a,b) => Number(b.task.pinned) - Number(a.task.pinned) ||
          a.task.title.localeCompare(b.task.title)).map(({ id, task, active, root }) => {
          const blocked = active.find(s => s.pending_approvals || s.state === "waiting_approval");
          const failed = active.find(s => s.state === "failed");
          const result = active.find(s => unreadDoneIds.has(s.session_id));
          const running = active.some(s => s.state === "running");
          const target = blocked ?? failed ?? result ?? (active.includes(root) ? root : active[0]);
          const color = blocked ? "amber" : failed ? "red" : result ? "blue" : running ? "green" : "muted";
          return <button className="w-work-row" key={id} data-selected={current?.id === id}
            onClick={() => selectSession(target.session_id)}>
            <span className="flex items-center gap-1.5">
              <span className="w-2 h-2 shrink-0 rounded-full" style={{background: "var(--w-" + color + ")"}} />
              <span className="truncate font-medium">{task.title || root.title}</span>
              {task.pinned && <Pin className="ml-auto shrink-0" size={12} />}
            </span>
            {hasFilters(filters) && target !== root && <span className="block text-xs truncate pl-3.5">↳ {target.title}</span>}
            <span className="block text-xs w-muted truncate pl-3.5">
              {blocked ? "Decision needed" : failed ? "Failed" : result ? "Ready" : running ? "Working" :
                active.length + (active.length === 1 ? " agent" : " agents")} · {[...new Set(active.map(s => "@" + s.owner_name))].join(", ")}
            </span>
          </button>;
        })}
      </section>)}
    {!Array.from(groups.values()).some(g => g.task.revision) && <p className="w-muted text-xs px-2">Open Task to name, group or pin your work.</p>}
  </div>;
}

export function MachineInfo({peer}: {peer: PeerInfo}) {
  const { machines, errors, open } = useWork();
  const machine = machines.get(peer.endpoint_id);
  const profile = machine?.profile;
  return <button className="w-work-row w-profile" onClick={() => open({kind: "machine", id: peer.endpoint_id})}>
    <span className="flex items-center gap-2 text-xs w-muted">
      <Settings2 size={13} className="shrink-0" />
      <span className="flex-1 truncate">{errors.has(peer.endpoint_id) ? "Profile unavailable" :
        profile?.description || "Machine profile"}</span>
      <ChevronRight size={12} />
    </span>
    {!!profile?.capabilities.length && <span className="w-work-tags mt-1">
      {profile.capabilities.map(label => <span key={label}>{label}</span>)}
    </span>}
  </button>;
}

export function WorkShortcuts() {
  const { current, open, panel } = useWork();
  const pending = useVisibleDecisions();
  const { activeSession, activeModal, paletteOpen, connectModal, selectSession, mobileNewSheetOpen } = useStore();
  useEffect(() => {
    if (activeModal || paletteOpen || connectModal || mobileNewSheetOpen || panel) return;
    function key(e: KeyboardEvent) {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.isComposing ||
        (e.target as HTMLElement)?.closest("input, textarea, select, [contenteditable=true], .xterm, dialog")) return;
      if (e.key === "!" && pending.length) {
        e.preventDefault();
        open({kind: "decision", id: pending[0].approval.approval_id});
      }
      if (current && e.altKey && (e.code === "BracketLeft" || e.code === "BracketRight")) {
        const members = current.active;
        if (!members.length) return;
        e.preventDefault();
        const index = members.findIndex(s => s.session_id === activeSession?.session_id);
        const offset = e.code === "BracketLeft" ? -1 : 1;
        void selectSession(members[(index + offset + members.length) % members.length].session_id);
      }
    }
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [activeModal, paletteOpen, connectModal, mobileNewSheetOpen, panel, current, pending, open, selectSession, activeSession]);
  return null;
}

export function TaskBar({ inlineApprovals }: { inlineApprovals: string[] }) {
  const { current, pending, open } = useWork();
  const { activeSession, toggleWorkbenchTab, selectSession, workbenchTab, workbenchOpen, unreadDoneIds } = useStore();
  const taskDecisions = pending.filter(({ session, approval }) =>
    session.thread_id === current?.id && session.session_id !== activeSession?.session_id &&
    !inlineApprovals.includes(approval.approval_id));
  useEffect(() => {
    document.querySelector(".w-agents [aria-current=true]")?.scrollIntoView({block: "nearest", inline: "nearest"});
  }, [activeSession?.session_id]);
  if (!activeSession || !current) return null;
  return <nav className="w-task-bar" aria-label="Task agents">
    <button className="w-btn w-btn-ghost w-btn-sm shrink-0 max-w-[35%]" title="Task overview"
      aria-pressed={workbenchOpen && workbenchTab === "task"} onClick={() => toggleWorkbenchTab("task")}>
      <ClipboardList size={14} className="shrink-0" />
      <span className="truncate">Task</span>
    </button>
    <div className="w-agents">
      {current.active.map(s => <button key={s.session_id} title={s.title + " · " + s.state}
        aria-current={s.session_id === activeSession.session_id}
        onClick={() => selectSession(s.session_id)}>
        {unreadDoneIds.has(s.session_id) && <span className="w-activity-dot" aria-label="Unread result" style={{color:"var(--w-blue)"}} />}
        <span className="truncate max-w-44 font-medium">{current.active.length===1?s.driver:s.title}</span>
        <span className="opacity-80">{current.active.length>1 && s.driver+" · "}{s.owner_name}</span>
      </button>)}
    </div>
    <button className="w-mobile-switch w-btn w-btn-ghost min-w-0" onClick={()=>open({kind:"switcher"})}>
      <span className="truncate">{activeSession.driver} · {activeSession.owner_name}</span>
      {current.active.length>1 && <><span className="w-muted">· {current.active.length}</span><ChevronRight size={14}/></>}
    </button>
    <button aria-label="Continue with another agent" title="Continue with another agent"
      className="w-btn w-btn-ghost w-btn-icon shrink-0" onClick={() => open({kind:"continue", id: activeSession.session_id})}>
      <Plus size={15} />
    </button>
    {!!taskDecisions.length && <button title="Review decision in this task" className="w-btn w-btn-sm shrink-0"
      style={{color:"var(--w-amber)"}} onClick={() => open({kind:"decision", id:taskDecisions[0].approval.approval_id})}>
      <BellDot size={13} />Review {taskDecisions.length}
    </button>}
  </nav>;
}
