import { deviceState } from "../utils/storage";
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Archive,
  ArrowLeft,
  Command,
  ChevronRight,
  Circle,
  CircleAlert,
  CircleCheck,
  Clock3,
  Folder,
  Inbox,
  ListFilter,
  ListTodo,
  MessagesSquare,
  LoaderCircle,
  Monitor,
  Moon,
  MoreHorizontal,
  PanelLeftClose,
  Pin,
  Plus,
  Search,
  Smartphone,
  SquarePen,
  Sun,
  X,
} from "lucide-react";
import { useStore } from "../store";
import { useWork } from "../work/context";
import { shortcut } from "../utils/shortcuts";
import { inCollection, job, wasInterrupted, workspaceName, type Group } from "../work/model";
import { AttentionButton } from "../work/Navigation";
import { WispLogo } from "./Icons";
import type { SessionSummary } from "../types";

export function Status({ sessions, failures = 0 }: { sessions: SessionSummary[]; failures?: number }) {
  const { unreadDoneIds } = useStore();
  const { machines } = useWork();
  const [Icon, label, tone] = sessions.some((s) => s.pending_approvals || s.state === "waiting_approval")
    ? ([CircleAlert, "Decision needed", "amber"] as const)
    : sessions.some((s) => wasInterrupted(s, machines))
      ? ([CircleAlert, "Interrupted", "red"] as const)
      : sessions.some((s) => s.state === "failed")
        ? ([CircleAlert, "Failed", "red"] as const)
        : failures
          ? ([CircleAlert, "Check needs review", "red"] as const)
          : sessions.some((s) => s.state === "running")
            ? ([LoaderCircle, "Working", "accent"] as const)
            : sessions.some((s) => s.state === "migrating")
              ? ([Clock3, "Moving", "blue"] as const)
              : sessions.some((s) => unreadDoneIds.has(s.session_id))
                ? ([CircleCheck, "Ready for review", "green"] as const)
                : ([Circle, "Open", "muted"] as const);
  return (
    <span className="task-status" title={label}>
      <Icon
        size={Icon === Circle ? 11 : 15}
        strokeWidth={Icon === Circle ? 2.5 : 2}
        className={Icon === LoaderCircle ? "w-spin" : ""}
        style={{ color: "var(--w-" + tone + ")" }}
        aria-hidden
      />
      <span className="sr-only">{label}</span>
    </span>
  );
}

function TaskRow({
  group,
  expanded,
  toggle,
  mobile,
  failures,
}: {
  group: Group;
  failures: number;
  expanded: boolean;
  toggle: () => void;
  mobile: boolean;
}) {
  const { current, pick, open, machines } = useWork();
  const { activeSessionId, selectSession } = useStore();
  const pool = group.active.length ? group.active : group.members;
  const multi = pool.length > 1;
  const count = group.workspaces.length;
  const title = group.task.title || group.root.title;
  const blocked = pool.reduce((n, s) => n + s.pending_approvals, 0);
  const progress = pool.find((s) => s.state === "running")?.plan_summary?.active;
  const picked = current?.id === group.id;
  const scratch = pool.every((s) => machines.get(s.owner_node)?.scratch?.includes(s.session_id));
  const context =
    count === 1
      ? workspaceName(group.workspaces[0])
      : count
        ? count + " workspaces"
        : scratch
          ? "Scratch"
          : "No workspace";
  const state = blocked
    ? blocked + " waiting"
    : failures
      ? failures + (failures === 1 ? " check needs review" : " checks need review")
      : pool.some((s) => s.state === "failed")
        ? "Failed"
        : progress || (pool.some((s) => s.state === "running") ? "Working" : "");
  const detail = multi ? [pool.length + " agents", context] : [context, pool[0].owner_name];
  return (
    <li className="task-entry" data-task-id={group.id}>
      <div className="task-row" data-selected={picked}>
        <button
          className="task-link"
          title={title}
          aria-current={picked ? "page" : undefined}
          onClick={() => pick(group)}
        >
          <Status sessions={pool} failures={failures} />
          <span className="task-label">
            <span className="truncate">{title}</span>
            {mobile && <span className="task-sub truncate">{[state, ...detail].filter(Boolean).join(" · ")}</span>}
          </span>
        </button>
        {multi && (
          <button
            className="nav-icon disclosure"
            aria-expanded={expanded}
            aria-label={(expanded ? "Collapse " : "Expand ") + title}
            onClick={toggle}
          >
            {!mobile && <span className="row-count">{pool.length}</span>}
            <ChevronRight size={14} />
          </button>
        )}
        <button
          className="nav-icon row-actions"
          title="Organize task"
          aria-label={"Organize " + title}
          onClick={() => open({ kind: "organize", id: group.id })}
        >
          <MoreHorizontal size={16} />
        </button>
      </div>
      {expanded && multi && (
        <ul className="agent-list">
          {pool.map((s) => (
            <li key={s.session_id}>
              <button
                className="task-link"
                data-agent={s.session_id}
                aria-current={s.session_id === activeSessionId}
                onClick={() => selectSession(s.session_id)}
              >
                <Status sessions={[s]} />
                <span className="task-label">
                  <span className="truncate">{job(s, group)}</span>
                  <span className="task-sub truncate">
                    {s.driver} · {s.owner_name}
                  </span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

function useDisclosure() {
  const [state, set] = useState<Record<string, boolean>>(() => {
    try {
      return JSON.parse(deviceState.getItem("wisp.disclosure") || "{}");
    } catch {
      return {};
    }
  });
  const toggle = (key: string) =>
    set((old) => {
      const next = { ...old, [key]: !old[key] };
      try {
        deviceState.setItem("wisp.disclosure", JSON.stringify(next));
      } catch {
        /* private mode */
      }
      return next;
    });
  return { state, toggle };
}

// Keep list position through unmounts (a phone opens the task full screen).
// Bound this to the current tab and retain only the most recent search.
const listPlaces = new Map<string, { filter: string; top: number }>();

let returnTo: { task: string; agent?: string; section: string | null; keyboard: boolean } | undefined;

function rememberLink(event: React.MouseEvent) {
  const link = (event.target as HTMLElement).closest<HTMLElement>(".task-link");
  const task = link?.closest<HTMLElement>("[data-task-id]")?.dataset.taskId;
  if (!link || !task) return;
  returnTo = {
    task,
    agent: link.dataset.agent,
    section: link.closest("ul[aria-label]")?.getAttribute("aria-label") ?? null,
    keyboard: event.detail === 0,
  };
}

function useTaskList(mobile: boolean, scope: string, filter: string, ready: boolean, agent: string | null) {
  const list = useRef<HTMLDivElement>(null);
  const previous = useRef(agent);
  useLayoutEffect(() => {
    const node = list.current;
    if (!ready || !node) return;
    const key = (mobile ? "touch." : "desktop.") + scope + (filter ? ".search" : "");
    const place = listPlaces.get(key);
    node.scrollTop = place?.filter === filter ? place.top : 0;
    if (mobile && returnTo) {
      const requested = returnTo;
      returnTo = undefined;
      const rows = Array.from(node.querySelectorAll<HTMLElement>("[data-task-id]")).filter(
        (row) => row.dataset.taskId === requested.task
      );
      const row =
        rows.find((r) => r.closest("ul[aria-label]")?.getAttribute("aria-label") === requested.section) ?? rows[0];
      const link =
        Array.from(row?.querySelectorAll<HTMLElement>(".task-link") || []).find(
          (button) => button.dataset.agent === requested.agent
        ) ?? row?.querySelector<HTMLElement>(".task-link");
      link?.focus({ preventScroll: true });
      if (requested.keyboard) link?.scrollIntoView({ block: "nearest" });
    }
    // React may remove or reorder rows before detaching the ref.
    let top = node.scrollTop;
    const save = () => {
      top = node.scrollTop;
    };
    node.addEventListener("scroll", save, { passive: true });
    return () => {
      node.removeEventListener("scroll", save);
      listPlaces.set(key, { filter, top });
    };
  }, [ready, mobile, scope, filter]);
  useLayoutEffect(() => {
    const node = list.current;
    const old = previous.current;
    previous.current = agent;
    if (mobile || !node || !agent || agent === old) return;
    // If the task occurs in Recent and a project, prefer the visible row.
    const rows = Array.from(node.querySelectorAll<HTMLElement>(".agent-list [aria-current=true]"));
    if (!rows.length) return;
    const { top, bottom } = node.getBoundingClientRect();
    const nearest = rows
      .map((row) => {
        const r = row.getBoundingClientRect();
        return r.top < top ? r.top - top : r.bottom > bottom ? r.bottom - bottom : 0;
      })
      .sort((a, b) => Math.abs(a) - Math.abs(b))[0];
    if (nearest) node.scrollTop += nearest;
  }, [agent, mobile]);
  return list;
}

export function Sidebar({ mobile = false }: { mobile?: boolean }) {
  const {
    filterQuery,
    setFilterQuery,
    setSidebarCollapsed,
    hostPeers,
    setConnectModal,
    setPaletteOpen,
    toggleTheme,
    theme,
    sessionsLoaded,
    filterMachine,
    setFilterMachine,
    filterRepo,
    setFilterRepo,
  } = useStore();
  const { projects, groups, open, scope, setScope, start, launchHosts, visible, readOnly, visits, attention } =
    useWork();
  const { state, toggle } = useDisclosure();
  const [filters, showFilters] = useState(false);
  const search = useRef<HTMLInputElement>(null);
  const { activeSessionId } = useStore();
  const filter =
    filterQuery || filterMachine || filterRepo ? JSON.stringify([filterQuery, filterMachine, filterRepo]) : "";
  const list = useTaskList(mobile, scope, filter, sessionsLoaded, activeSessionId);
  const all = useMemo(
    () => [...visible].sort((a, b) => b.root.session_id.localeCompare(a.root.session_id)),
    [visible]
  );
  const failures = useMemo(() => {
    const counts = new Map<string, number>();
    for (const a of attention) if (a.source) counts.set(a.group.id, (counts.get(a.group.id) || 0) + 1);
    return counts;
  }, [attention]);
  const pinned = all.filter((g) => g.task.pinned);
  const recent = useMemo(() => {
    const rank = new Map(visits.map((id, i) => [id, i]));
    return all
      .filter((g) => !g.task.pinned)
      .sort((a, b) => (rank.get(a.id) ?? visits.length) - (rank.get(b.id) ?? visits.length))
      .slice(0, 8);
  }, [all, visits]);
  const activeCount = [...groups.values()].filter((g) => g.active.length).length;
  const filtered = !!(filterQuery || filterMachine || filterRepo);
  const online = hostPeers.filter((p) => p.online || p.is_local);
  const locked = !!hostPeers.length && hostPeers.every((p) => readOnly(p.endpoint_id));
  const folders = [...groups.values()]
    .flatMap((g) =>
      g.workspaces.map((w) => ({
        id: w.id,
        label: g.task.title + " · " + w.host + " · " + w.source + (w.isolated ? " · " + w.path.slice(-6) : ""),
      }))
    )
    .sort((a, b) => a.label.localeCompare(b.label));
  const clear = () => {
    setFilterMachine(null);
    setFilterRepo(null);
    setFilterQuery("");
    showFilters(false);
  };
  useEffect(() => {
    if (mobile) return;
    const focus = (e: KeyboardEvent) => {
      if (
        e.key === "/" &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        !document.querySelector("dialog[open]") &&
        !(e.target as HTMLElement)?.closest("input,textarea,select,[contenteditable]")
      ) {
        e.preventDefault();
        search.current?.focus();
      }
    };
    window.addEventListener("keydown", focus);
    return () => window.removeEventListener("keydown", focus);
  }, [mobile]);

  function rows(items: Group[], section: string) {
    return (
      <ul aria-label={section}>
        {items.map((g) => (
          <TaskRow
            key={g.id}
            group={g}
            mobile={mobile}
            failures={failures.get(g.id) || 0}
            expanded={!!state["task:" + g.id]}
            toggle={() => toggle("task:" + g.id)}
          />
        ))}
      </ul>
    );
  }
  function section(title: string, items: Group[], icon: React.ReactNode) {
    if (!items.length) return null;
    return (
      <section>
        <button className="section-label" aria-expanded={!state[title]} onClick={() => toggle(title)}>
          {icon}
          {title}
          <ChevronRight size={12} />
        </button>
        {!state[title] && rows(items, title)}
      </section>
    );
  }
  const disabledReason = locked
    ? "Read only"
    : online.length
      ? "No machine allows starting agents"
      : "Connect a machine to start";
  const newTask = (
    <button
      className="new-task w-btn w-btn-primary"
      aria-label="New task"
      onClick={() => start()}
      disabled={!launchHosts.length}
      title={!launchHosts.length ? disabledReason : undefined}
    >
      <SquarePen size={16} />
      New task{!mobile && <kbd aria-hidden>N</kbd>}
    </button>
  );
  function listKeys(e: React.KeyboardEvent) {
    if (e.metaKey || e.altKey || e.ctrlKey || e.target instanceof HTMLSelectElement) return;
    const entries = Array.from(list.current?.querySelectorAll<HTMLButtonElement>(".task-link") || []);
    if (e.key === "Escape" && filtered) {
      clear();
      search.current?.focus();
      return;
    }
    if (!entries.length) {
      if (filterQuery.trim() && e.key === "Enter" && e.target === search.current) {
        e.preventDefault();
        open({ kind: "messages", query: filterQuery, host: filterMachine || undefined });
      }
      return;
    }
    if (e.key === "Enter" && e.target === search.current) {
      e.preventDefault();
      entries[0].click();
      return;
    }
    if (!["ArrowUp", "ArrowDown"].includes(e.key)) return;
    e.preventDefault();
    const i = entries.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "ArrowUp" && i === 0) search.current?.focus();
    else
      entries[
        i < 0
          ? e.key === "ArrowUp"
            ? entries.length - 1
            : 0
          : (i + (e.key === "ArrowUp" ? -1 : 1) + entries.length) % entries.length
      ].focus();
  }
  return (
    <nav aria-label="Tasks" className={"task-nav" + (mobile ? " mobile-home" : "")} onKeyDown={listKeys}>
      <header className="brand-row">
        <WispLogo size={mobile ? 29 : 25} />
        <strong>Wisp</strong>
        {locked && <span className="task-sub">Read only</span>}
        <span className="flex-1" />
        {mobile && (
          <button className="nav-icon" aria-label="Command palette" onClick={() => setPaletteOpen(true)}>
            <Command size={18} />
          </button>
        )}
        {mobile ? (
          <button className="nav-icon" aria-label="Toggle theme" onClick={toggleTheme}>
            {theme === "dark" ? <Sun size={18} /> : <Moon size={18} />}
          </button>
        ) : (
          <button
            className="nav-icon"
            aria-label="Collapse sidebar"
            title="Collapse sidebar"
            onClick={() => setSidebarCollapsed(true)}
          >
            <PanelLeftClose size={16} />
          </button>
        )}
      </header>
      {!mobile && newTask}
      <div className="task-search">
        <Search size={16} aria-hidden />
        <input
          ref={search}
          placeholder="Search tasks"
          type="search"
          aria-label="Search tasks"
          value={filterQuery}
          onChange={(e) => setFilterQuery(e.target.value)}
        />
        {filtered ? (
          <button className="nav-icon" aria-label="Clear search and filters" onClick={clear}>
            <X size={15} />
          </button>
        ) : (
          !mobile && (
            <button onClick={() => setPaletteOpen(true)} title="Command palette" aria-label="Command palette">
              <kbd>{shortcut("K")}</kbd>
            </button>
          )
        )}
        <button
          className="nav-icon"
          aria-label="Filter tasks"
          title="Filter tasks"
          aria-expanded={filters}
          onClick={() => showFilters(!filters)}
        >
          <ListFilter size={16} />
        </button>
      </div>
      {filterQuery.trim() && (
        <button
          className="nav-link message-lookup"
          aria-label="Search messages"
          onClick={() => open({ kind: "messages", query: filterQuery, host: filterMachine || undefined })}
        >
          <MessagesSquare size={16} />
          <span className="truncate">Search messages for “{filterQuery.trim()}”</span>
          {!mobile && <kbd>{shortcut("F", true)}</kbd>}
        </button>
      )}
      {(filters || filterRepo || filterMachine) && (
        <div className="task-filters">
          <select
            aria-label="Filter by machine"
            className="w-input"
            value={filterMachine ?? ""}
            onChange={(e) => setFilterMachine(e.target.value || null)}
          >
            <option value="">All machines</option>
            {hostPeers.map((p) => (
              <option key={p.endpoint_id} value={p.endpoint_id}>
                {p.label}
              </option>
            ))}
          </select>
          <select
            aria-label="Filter by workspace"
            className="w-input"
            value={filterRepo ?? ""}
            onChange={(e) => setFilterRepo(e.target.value || null)}
          >
            <option value="">All workspaces</option>
            {folders.map((f) => (
              <option key={f.id} value={f.id}>
                {f.label}
              </option>
            ))}
          </select>
        </div>
      )}
      <AttentionButton />
      <div className="task-scroll" ref={list} onClickCapture={mobile ? rememberLink : undefined}>
        {scope !== "home" && (
          <button
            className="nav-link"
            onClick={() => {
              setScope("home");
              clear();
            }}
          >
            <ArrowLeft size={15} />
            Back to tasks
          </button>
        )}
        {scope === "home" && !filtered && (
          <button className="nav-link" onClick={() => setScope("all")}>
            <ListTodo size={16} />
            All tasks <span className="row-count">{activeCount}</span>
          </button>
        )}
        {!sessionsLoaded ? (
          <div className="nav-empty" role="status">
            Connecting to your machines…
          </div>
        ) : scope !== "home" || filtered ? (
          <section>
            <div className="section-label">
              {scope === "archive" ? "Archive" : filtered ? "Matches" : "All tasks"} · {all.length}
            </div>
            {rows(all, "Task results")}
            {!all.length && <p className="nav-empty">{filtered ? "No matching tasks" : "Nothing here yet"}</p>}
          </section>
        ) : (
          <>
            {section("Pinned", pinned, <Pin size={13} />)}
            {section("Recent", recent, <Clock3 size={13} />)}
            {!all.length && (
              <div className="nav-empty">
                <Inbox size={22} />
                <strong>No tasks yet</strong>
                <p>Start with a question or describe a change. You can add code later.</p>
              </div>
            )}
            <section>
              <div className="section-line">
                <button
                  className="section-label"
                  aria-expanded={!state.projects}
                  onClick={() => toggle("projects")}
                >
                  Projects <ChevronRight size={12} />
                </button>
                <button
                  className="nav-icon"
                  title="New project"
                  aria-label="New project"
                  disabled={locked}
                  onClick={() => open({ kind: "project" })}
                >
                  <Plus size={16} />
                </button>
              </div>
              {!state.projects &&
                projects.map((p) => {
                  const members = all.filter((g) => inCollection(g.task, p));
                  const label = p.label || p.name;
                  const closed = state["proj:" + p.id];
                  return (
                    <div className="collection" key={p.id}>
                      <div className="project-line">
                        <button className="nav-link" aria-expanded={!closed} onClick={() => toggle("proj:" + p.id)}>
                          <ChevronRight size={13} />
                          <Folder size={15} />
                          <span className="truncate" title={label}>
                            {label}
                          </span>
                          <span className="row-count">{members.length}</span>
                        </button>
                        <button
                          className="nav-icon"
                          title="Edit project"
                          aria-label={"Edit project " + label}
                          onClick={() => open({ kind: "project", id: p.id })}
                        >
                          <MoreHorizontal size={16} />
                        </button>
                        <button
                          className="nav-icon"
                          disabled={!launchHosts.length}
                          title="Start in project"
                          aria-label={"New task in " + label}
                          onClick={() => start(p.id)}
                        >
                          <Plus size={15} />
                        </button>
                      </div>
                      {!closed && rows(members, label)}
                    </div>
                  );
                })}
              {!state.projects && !projects.length && (
                <button className="project-add" onClick={() => open({ kind: "project" })} disabled={locked}>
                  Create a project
                </button>
              )}
            </section>
          </>
        )}
        {scope !== "archive" && (
          <button className="nav-link archive-link" onClick={() => setScope("archive")}>
            <Archive size={15} />
            Archive <span className="row-count">{groups.size - activeCount || ""}</span>
          </button>
        )}
      </div>
      <footer className="nav-tools">
        <button
          className="nav-link"
          title="Machines"
          aria-label="Machines"
          onClick={() => open({ kind: "machines" })}
        >
          <Monitor size={16} />
          <span className="truncate">
            {online.length || "No"} {online.length === 1 ? "machine" : "machines"}
          </span>
          <i className={online.length ? "online" : ""} />
        </button>
        {mobile ? (
          newTask
        ) : (
          <>
            <button
              className="nav-icon"
              aria-label="Pair phone"
              title="Pair phone"
              onClick={() => setConnectModal({ tab: "phone" })}
            >
              <Smartphone size={16} />
            </button>
            <button className="nav-icon" aria-label="Toggle theme" onClick={toggleTheme} title="Toggle theme">
              {theme === "dark" ? <Sun size={16} /> : <Moon size={16} />}
            </button>
          </>
        )}
      </footer>
    </nav>
  );
}
