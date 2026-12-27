import { Coverage } from "./Reports";
import { AgentActivity } from "./Delegation";
import { useSaveTask } from "./Projects";
import { useEffect, useState, useRef, useLayoutEffect } from "react";
import {
  Bell,
  BellDot,
  Check,
  ChevronDown,
  ChevronRight,
  Users,
  ClipboardList,
  FolderPlus,
  Send,
  Settings2,
} from "lucide-react";
import { useStore } from "../store";
import type { PeerInfo } from "../types";
import { useWork } from "./context";
import { isTouchLayout } from "./viewport";
import { agentState, agentWorkspaces, job, progress, includesQuery, workspaceName, type Attention } from "./model";
import { useDelivery } from "./delivery";

export function AttentionButton({ compact = false }: { compact?: boolean }) {
  const { matching, attention, open } = useWork();
  const { filterQuery, filterMachine, filterRepo } = useStore();
  const filtered = !!(filterQuery || filterMachine || filterRepo) || matching.length !== attention.length;
  const count = filtered ? matching.length + " of " + attention.length : String(attention.length);
  const blockers = matching.filter((a) => a.kind !== "result").length;
  const title = "Needs attention · " + count + (filtered ? " matching" : "") + ". Press ! for the first match.";
  return (
    <button
      className={compact ? "nav-icon attention-mini" : "nav-link attention-link"}
      title={title}
      aria-label={title}
      data-attention={blockers > 0 ? "blocked" : "quiet"}
      onClick={() => open({ kind: "attention" })}
    >
      {blockers ? <BellDot size={17} /> : <Bell size={17} />}
      {!compact && <span>Needs attention</span>}
      {(!compact || attention.length > 0) && <span className="row-count">{count}</span>}
    </button>
  );
}

export function useOpenAttention() {
  const { open, setWorkspace } = useWork();
  const { check, dismissCheck } = useDelivery();
  const { closeWorkbench, openWorkbench, selectSession, setMobileNewSheetOpen } = useStore();
  return (item: Attention, advance = false) => {
    if (item.execution) {
      open({ kind: "execution", id: item.execution.id });
      return;
    }
    if (item.report) {
      open({ kind: "report", id: item.report.id });
      return;
    }
    if (item.approval) {
      open({ kind: "decision", id: item.id, advance });
      return;
    }
    const sid = item.session.session_id;
    open(null);
    setMobileNewSheetOpen(false);
    void selectSession(sid);
    if (item.source === "command" && item.workspace) check(item.workspace, item.id, sid);
    else if (item.source === "ci" && item.workspace) {
      dismissCheck();
      setWorkspace(item.workspace, sid);
      openWorkbench("diff");
    } else closeWorkbench();
  };
}

export function AttentionList() {
  const { matching, attention, setScope, open, assignments } = useWork();
  const checking = assignments.some((a) => a.checkingDecision);
  const jump = useOpenAttention();
  const { setFilterMachine, setFilterQuery, filterQuery, setFilterRepo } = useStore();
  return (
    <div className="w-work-body attention-list">
      <div className="flex items-center gap-2">
        <input
          type="search"
          value={filterQuery}
          placeholder="Search attention"
          aria-label="Search attention"
          onChange={(e) => setFilterQuery(e.target.value)}
          className="w-input flex-1"
        />
        {matching.length !== attention.length && (
          <button
            className="w-btn"
            onClick={() => {
              setFilterQuery("");
              setFilterMachine(null);
              setFilterRepo(null);
              setScope("home");
            }}
          >
            Show all {attention.length}
          </button>
        )}
      </div>
      <p className="w-muted" role="status">
        {matching.length} matching · {attention.length} total
      </p>
      <Coverage />
      {assignments.length > 0 && (
        <button className="w-btn w-btn-ghost" onClick={() => open({ kind: "work" })}>
          All assignments · {assignments.length}
        </button>
      )}
      {(["approval", "report", "failure", "review", "result"] as const).map((kind) => {
        const items = matching.filter((item) => item.kind === kind);
        if (!items.length) return null;
        return (
          <section key={kind}>
            <h3 className="w-work-heading">
              {kind === "result"
                ? "Unread updates"
                : kind === "review"
                  ? "Ready for review"
                  : kind === "failure"
                    ? "Failed"
                    : kind === "report"
                      ? "Blocked work"
                      : "Decisions"}{" "}
              · {items.length}
            </h3>
            {items.map((item) => {
              const { id, session, group, title, source, workspace } = item;
              const context = workspace || group.workspaces.find((w) => w.agents.includes(session));
              const location = item.targets
                ? [
                    ...item.targets.workspaces.map((w) => workspaceName(w, group.workspaces)),
                    ...(item.targets.other.length ? ["Outside attached workspaces"] : []),
                  ].join(", ") || "Scratch"
                : context
                  ? workspaceName(context, group.workspaces)
                  : "Scratch";
              const actor = source === "ci" ? "Hosted CI" : source === "command" ? "Command" : job(session, group);
              return (
                <button key={id} className="w-work-row" onClick={() => jump(item, true)}>
                  <span className="flex items-center gap-2">
                    <strong className="flex-1">
                      {item.report
                        ? (group.task.project || group.task.title) + " · " + item.report.role
                        : group.task.title}
                    </strong>
                    {kind === "result" ? <Check size={15} /> : <ChevronRight size={15} />}
                  </span>
                  <span className="block text-xs w-muted">
                    {actor} · {location} · {context?.host || session.owner_name}
                  </span>
                  <span className="line-clamp-2">{title}</span>
                </button>
              );
            })}
          </section>
        );
      })}
      {!matching.length && (
        <div className="nav-empty">
          {checking ? "Checking decisions…" : attention.length ? "No matching items" : "You’re all caught up"}
        </div>
      )}
    </div>
  );
}

export function MachineInfo({ peer }: { peer: PeerInfo }) {
  const { machines, errors, open, readOnly } = useWork();
  const machine = machines.get(peer.endpoint_id);
  const profile = machine?.profile;
  return (
    <button className="w-work-row w-profile" onClick={() => open({ kind: "machine", id: peer.endpoint_id })}>
      <span className="flex items-center gap-2">
        <Settings2 size={15} />
        <strong className="flex-1">{profile?.display_name || peer.label}</strong>
        {readOnly(peer.endpoint_id) ? "Read only" : peer.is_local || peer.online ? "Online" : "Offline"}{" "}
        <ChevronRight size={13} />
      </span>
      <span className="block w-muted text-xs mt-1">
        {errors.get(peer.endpoint_id) ||
          [profile?.display_name && "@" + peer.label, profile?.description, ...(profile?.capabilities ?? [])]
            .filter(Boolean)
            .join(" · ") ||
          "Profile and access"}
      </span>
    </button>
  );
}

export function WorkShortcuts() {
  const { current, matching, open, panel, readOnly } = useWork();
  const saveTask = useSaveTask();
  const jump = useOpenAttention();
  const { showToast } = useStore();
  const {
    activeSession,
    activeModal,
    paletteOpen,
    connectModal,
    selectSession,
    mobileNewSheetOpen,
    closeWorkbench,
  } = useStore();
  useEffect(() => {
    if (activeModal || paletteOpen || connectModal || mobileNewSheetOpen || (panel && panel.kind !== "attention"))
      return;
    function key(e: KeyboardEvent) {
      if (
        e.defaultPrevented ||
        e.metaKey ||
        e.ctrlKey ||
        e.isComposing ||
        (e.target as HTMLElement)?.closest("input, textarea, select, [contenteditable=true], .xterm")
      )
        return;
      if (e.key === "e" && !panel && current && !readOnly(current.root.owner_node) && !e.repeat && !e.altKey) {
        e.preventDefault();
        void saveTask(current, current.task, true).catch((err) => showToast(err.message));
        return;
      }
      if (e.key === "!") {
        e.preventDefault();
        const item = matching[0];
        if (!item) open({ kind: "attention" });
        else jump(item);
      }
      if (!panel && current && e.altKey && (e.code === "BracketLeft" || e.code === "BracketRight")) {
        const members = current.active;
        if (!members.length) return;
        e.preventDefault();
        const index = members.findIndex((s) => s.session_id === activeSession?.session_id);
        const offset = e.code === "BracketLeft" ? -1 : 1;
        void selectSession(members[(index + offset + members.length) % members.length].session_id);
      }
    }
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [
    activeModal,
    paletteOpen,
    connectModal,
    mobileNewSheetOpen,
    panel,
    current,
    jump,
    saveTask,
    readOnly,
    showToast,
    matching,
    open,
    selectSession,
    activeSession,
    closeWorkbench,
  ]);
  return null;
}

export function AgentPicker() {
  const { current, open } = useWork();
  const { activeSessionId, selectSession } = useStore();
  const [query, search] = useState("");
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (isTouchLayout()) return;
    const frame = requestAnimationFrame(() => field.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, []);
  if (!current) return null;
  const agents = current.active;
  return (
    <div
      className="w-work-body pick-agent"
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        const rows = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button.w-work-row"));
        const focus = rows.findIndex((row) => row === event.target);
        if (event.key === "Enter" && event.target === field.current && rows.length) {
          event.preventDefault();
          rows[0].click();
        } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          const i = focus + (event.key === "ArrowDown" ? 1 : -1);
          if (i === -1 && field.current) field.current.focus();
          else (rows[i] || (i < 0 ? rows.at(-1) : rows[0]))?.focus();
        }
      }}
    >
      {agents.length > 1 && <AgentActivity agents={agents} />}
      {agents.length > 5 && (
        <input
          ref={field}
          type="search"
          aria-label="Search task agents"
          placeholder="Agent, workspace or host"
          className="w-input"
          value={query}
          onChange={(e) => search(e.target.value)}
        />
      )}
      <div className="pick-agent-list">
        {agents.map((s) => {
          const name = job(s, current);
          const folders = agentWorkspaces(current, s).map((w) => workspaceName(w, current.workspaces));
          const where = [s.driver, s.owner_name, ...folders].join(" · ");
          if (!includesQuery((name + " " + where + " " + agentState(s) + " " + s.state).toLowerCase(), query))
            return null;
          const selected = s.session_id === activeSessionId;
          return (
            <button
              key={s.session_id}
              className="w-work-row"
              aria-current={selected}
              data-selected={selected}
              onClick={() => {
                open(null);
                void selectSession(s.session_id);
              }}
            >
              <span className="flex gap-2 items-center">
                <strong className="flex-1">{name}</strong>
                <small>{agentState(s)}</small>
                {selected && <Check size={15} />}
              </span>
              <span className="block task-sub">{where}</span>
              {progress(s) !== s.state && <span className="line-clamp-2">{progress(s)}</span>}
            </button>
          );
        })}
        <p className="nav-empty" role="status">
          No matching agents
        </p>
      </div>
    </div>
  );
}

export function TaskBar({ mobile = false }: { mobile?: boolean }) {
  const { current, open, readOnly } = useWork();
  const { activeSession, toggleWorkbenchTab, selectSession, workbenchTab, workbenchOpen } = useStore();
  const strip = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const area = strip.current;
    if (!area) return;
    const reveal = () => {
      const child = area.querySelector<HTMLElement>("[aria-current=true]");
      if (!child) return;
      // Keep complete agent tabs between the fixed actions. Workbench
      // resizing changes the number that fit, but keeps selection in view.
      const width = area.clientWidth;
      const gap = parseFloat(getComputedStyle(area).columnGap) || 0;
      const slots = Math.max(1, Math.floor((width + gap) / 184));
      const overflow = area.childElementCount > slots;
      area.toggleAttribute("data-paged", overflow);
      area.style.setProperty("--agent-tab", overflow ? Math.max(0, (width + gap) / slots - gap) + "px" : "auto");
      const start = child.offsetLeft;
      const end = start + child.offsetWidth;
      const step = (width + gap) / slots;
      const current = overflow ? Math.round(area.scrollLeft / step) * step : 0;
      area.scrollLeft = start < current ? start : end > current + width ? Math.min(start, end - width) : current;
    };
    reveal();
    const resize = new ResizeObserver(reveal);
    resize.observe(area);
    return () => resize.disconnect();
  }, [activeSession?.session_id, current?.active.length]);
  if (!activeSession || !current) return null;
  const multi = current.active.length > 1;
  const locked = readOnly(activeSession.owner_node);
  const activeName = job(activeSession, current);
  return (
    <nav className="w-task-bar" aria-label="Task agents" data-multi={multi}>
      <button
        className="w-btn w-btn-ghost w-btn-sm shrink-0"
        title="Task overview"
        aria-label="Overview"
        aria-pressed={workbenchOpen && workbenchTab === "task"}
        onClick={() => toggleWorkbenchTab("task")}
      >
        <ClipboardList size={15} />
        <span>Overview</span>
      </button>
      {multi && !mobile && (
        <div className="w-agents" ref={strip}>
          {current.active.map((s) => (
            <button
              key={s.session_id}
              title={s.title + " · " + s.driver + " · " + s.owner_name + " · " + s.state}
              aria-current={s.session_id === activeSession.session_id}
              onClick={() => selectSession(s.session_id)}
            >
              {!!s.pending_approvals && <BellDot size={13} style={{ color: "var(--w-amber)" }} />}
              <span className="truncate">{job(s, current)}</span>
              <small>{s.owner_name}</small>
            </button>
          ))}
        </div>
      )}
      {multi && (
        <button
          className="w-btn w-btn-ghost w-btn-sm switch-agent"
          aria-haspopup="dialog"
          title={"Switch agent · " + current.active.length + " on this task"}
          onClick={() => open({ kind: "agents" })}
        >
          <span className="sr-only">Switch agent · </span>
          {mobile ? (
            <>
              <span className="switch-identity">
                <span className="truncate">{activeName}</span>
                <AgentActivity compact agents={current.active} />
              </span>
              <ChevronDown size={15} />
            </>
          ) : (
            <>
              <Users size={15} />
              <AgentActivity agents={current.active} compact />
            </>
          )}
        </button>
      )}
      {!locked && (
        <button
          className="w-btn w-btn-ghost w-btn-sm shrink-0"
          aria-label="Add workspace"
          title="Add workspace"
          onClick={() => open({ kind: "attach" })}
        >
          <FolderPlus size={15} />
          {!multi && <span>Add workspace</span>}
        </button>
      )}
      {!locked && (
        <button
          aria-label="Hand off work"
          title="Start clean, send changes or move this session"
          className="w-btn w-btn-ghost w-btn-sm shrink-0"
          onClick={() => open({ kind: "continue", id: activeSession.session_id })}
        >
          <Send size={15} />
          {!multi && <span className="add-agent-text">Hand off</span>}
        </button>
      )}
    </nav>
  );
}
