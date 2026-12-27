import {
  fleetAssignments,
  readAssignments,
  reportOrigin,
  actionable,
  type AssignmentRow,
  type ReportPage,
} from "./assignments";
import type { MessageJump, MessageSearchPanel } from "./messages";
import { deviceState } from "../utils/storage";
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "../store";
import {
  attentionItems,
  collections,
  groupTasks,
  includesQuery,
  searchable,
  type Attention,
  type Collection,
  type Group,
  type Overview,
  type Suggestion,
  type Task,
  type Workspace,
} from "./model";
import type { PeerInfo, PendingApproval, SessionSummary, WorkbenchTab } from "../types";

export type Scope = "home" | "all" | "archive";
export type DestinationPage = "home" | "managers" | "more" | "inbox";
export type ExchangePanel = { kind: "exchange"; session: string; message: string };
type ExchangeReturn = {
  panel: ExchangePanel | { kind: "report"; id: string };
  checkout: string;
  session: string;
  origin?: string;
  workspace?: string;
  tool?: WorkbenchTab;
};
export type Panel =
  | ExchangePanel
  | MessageSearchPanel
  | { kind: "machine" | "rerun"; id: string }
  | { kind: "continue"; id: string; mode?: "move" | "clean" | "copy"; workspace?: string; file?: string }
  | { kind: "decision"; id: string; advance?: boolean }
  | { kind: "report"; id: string }
  | { kind: "lead"; project?: string; host?: string }
  | { kind: "environments"; node?: string; edit?: string }
  | { kind: "execution"; id: string }
  | { kind: "overview" }
  | { kind: "automations"; owner?: string }
  | { kind: "manager-tools"; tool: "instructions" | "knowledge" | "automations" }
  | { kind: "provider"; id: string }
  | { kind: "manager"; personal?: boolean; project?: string; previous?: string }
  | { kind: "direct"; id: string; target?: string; scope?: string; followup?: string }
  | { kind: "coordination"; id: string }
  | { kind: "work"; thread?: string }
  | { kind: "attention" | "machines" | "settings" | "agents" }
  | { kind: "attach"; suggestion?: Suggestion }
  | { kind: "project" | "organize"; id?: string }
  | { kind: "agent-folders"; id: string; suggested?: string }
  | { kind: "delegate"; id: string; reference?: string }
  | null;

interface WorkState {
  machines: Map<string, Overview>;
  projects: Collection[];
  visits: string[];
  visible: Group[];
  attention: Attention[];
  acknowledged: Attention[];
  assignments: AssignmentRow[];
  matching: Attention[];
  scope: Scope;
  overviewVisible: boolean;
  showOverview: (v: boolean) => void;
  page: DestinationPage;
  navigate: (page: DestinationPage) => void;
  setPage: (page: DestinationPage) => void;
  setScope: (scope: Scope) => void;
  newEnvironment?: { node: string; id: string; revision: number };
  start: (project?: string, recipe?: { node: string; id: string; revision: number }) => void;
  newProject: string;
  launchHosts: PeerInfo[];
  readOnly: (node: string) => boolean;
  workspace?: Workspace;
  setWorkspace: (ws: Workspace, session?: string) => void;
  pick: (group: Group) => void;
  save: (group: Group, update: Partial<Task>) => Promise<void>;
  errors: Map<string, string>;
  groups: Map<string, Group>;
  current?: Group;
  pending: { session: SessionSummary; approval: PendingApproval }[];
  exchangeReturn?: ExchangeReturn;
  returnToExchange: (panel?: ExchangeReturn) => void;
  jump?: MessageJump;
  setJump: (jump?: MessageJump) => void;
  panel: Panel;
  open: (panel: Panel) => void;
  refresh: (id: string) => Promise<void>;
}

const Context = createContext<WorkState | null>(null);
export function useWork() {
  const value = useContext(Context);
  if (!value) throw new Error("Missing WorkProvider");
  return value;
}

function updated<T>(old: Map<string, T>, id: string, data?: T) {
  const next = new Map(old);
  if (data === undefined) next.delete(id);
  else next.set(id, data);
  return next;
}

export function WorkProvider({ children }: { children: React.ReactNode }) {
  const {
    hostPeers,
    sessions,
    activeSession,
    approvalsBySession,
    transport,
    transportReady,
    authRequired,
    wsConnected,
    wsEverOpened,
    unreadDoneIds,
    selectSession,
    setMobileNewSheetOpen,
    filterQuery,
    filterMachine,
    filterRepo,
    setFilterQuery,
    setFilterMachine,
    setFilterRepo,
    closeWorkbench,
    irohPairedNodes,
  } = useStore();
  const [visits, rememberVisits] = useState<string[]>(() => {
    try {
      const ids = JSON.parse(deviceState.getItem("wisp.recent-tasks") || "[]");
      return Array.isArray(ids) ? ids.filter((id) => typeof id === "string").slice(0, 48) : [];
    } catch {
      return [];
    }
  });
  const [scope, setScope] = useState<Scope>("home");
  const [overviewVisible, displayOverview] = useState(
    () => deviceState.getItem("wisp.manager-overview") !== "off"
  );
  const showOverview = (v: boolean) => {
    deviceState.setItem("wisp.manager-overview", v ? "on" : "off");
    displayOverview(v);
  };
  const [page, setPage] = useState<DestinationPage>("home");
  const [newEnvironment, setNewEnvironment] = useState<{ node: string; id: string; revision: number }>();
  const [newProject, setNewProject] = useState("");
  const [chosen, choose] = useState<{ id: string; session: string }>();
  const start = useCallback(
    (project = "", recipe?: { node: string; id: string; revision: number }) => {
      setNewEnvironment(recipe);
      setNewProject(project);
      setFilterQuery("");
      setFilterMachine(null);
      setFilterRepo(null);
      setScope("home");
      closeWorkbench();
      void selectSession(null);
      setMobileNewSheetOpen(true);
      requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>("[data-objective]")?.focus());
    },
    [setFilterQuery, setFilterMachine, setFilterRepo, closeWorkbench, selectSession, setMobileNewSheetOpen]
  );
  const [machines, setMachines] = useState(new Map<string, Overview>());
  const [failures, setErrors] = useState(new Map<string, string>());
  const errors = useMemo(() => {
    const all = new Map(failures);
    for (const peer of hostPeers) {
      const paired = irohPairedNodes.find((node) => node.endpoint_id === peer.endpoint_id);
      const offline = paired
        ? !paired.connected && !!paired.last_error
        : (!peer.is_local && !peer.online) || (wsEverOpened && !wsConnected);
      if (offline) all.set(peer.endpoint_id, "Reconnect to " + peer.label + " to confirm the latest state.");
    }
    return all;
  }, [failures, hostPeers, irohPairedNodes, wsConnected, wsEverOpened]);
  const [exchangeReturn, returnToExchange] = useState<ExchangeReturn>();
  const [jump, setJump] = useState<MessageJump>();
  useEffect(() => {
    if (authRequired || (jump && jump.hit.session_id !== activeSession?.session_id)) setJump(undefined);
  }, [jump, activeSession?.session_id, authRequired]);
  const [panel, open] = useState<Panel>(null);
  const navigate = useCallback(
    (page: DestinationPage) => {
      open(null);
      setPage(page);
      setScope("home");
      setFilterQuery("");
      setFilterMachine(null);
      setFilterRepo(null);
      closeWorkbench();
      setMobileNewSheetOpen(false);
      void selectSession(null);
    },
    [setFilterQuery, setFilterMachine, setFilterRepo, closeWorkbench, selectSession, setMobileNewSheetOpen]
  );
  const requests = useRef(new Map<string, symbol>());
  const refreshAgain = useRef(new Set<string>());
  const reports = useRef(new Map<string, ReportPage>());
  const refresh = useCallback(
    async (id: string): Promise<void> => {
      refreshAgain.current.delete(id);
      const key = Symbol();
      requests.current.set(id, key);
      try {
        const result = await transport.work<Overview>(id, { op: "overview" });
        if (result?.node_id !== id) throw new Error("Machine did not confirm its identity");
        if (requests.current.get(id) !== key) return;
        // Only the authorized paged API can supply work. Discard stale data
        // immediately when access changes or a host is unpaired.
        delete result.reports;
        if (result.profile?.display_name) result.name = result.profile.display_name;
        if (result.access?.workspace && result.assignment_revision != null) {
          const existing = reports.current.get(id);
          try {
            result.reports =
              existing?.revision === result.assignment_revision
                ? existing
                : await readAssignments(transport, id);
            result.reports_checked_at_ms = Date.now();
            if (requests.current.get(id) === key) reports.current.set(id, result.reports);
          } catch (err) {
            result.report_error = (err as Error).message;
          }
        } else reports.current.delete(id);
        if (requests.current.get(id) !== key) return;
        setMachines((old) => updated(old, id, result));
        setErrors((old) => (old.has(id) ? updated(old, id) : old));
      } catch (e) {
        if (requests.current.get(id) === key) setErrors((old) => updated(old, id, (e as Error).message));
      } finally {
        if (requests.current.get(id) === key) {
          requests.current.delete(id);
          if (refreshAgain.current.delete(id)) void refresh(id);
        }
      }
    },
    [transport]
  );

  const hosts = hostPeers.map((p) => [p.endpoint_id, !!(p.is_local || p.online)] as const);
  const signature = JSON.stringify(hosts);
  useEffect(() => {
    const known = new Map<string, boolean>(JSON.parse(signature));
    if (authRequired || !transportReady) {
      known.clear();
      open(null);
    }
    for (const id of reports.current.keys()) if (!known.has(id)) reports.current.delete(id);
    setMachines((old) => new Map([...old].filter(([id]) => known.has(id))));
    setErrors((old) => new Map([...old].filter(([id]) => known.has(id))));
    const sync = () => {
      for (const [id, online] of known) if (online && !requests.current.has(id)) void refresh(id);
    };
    sync();
    const queued = new Map<string, number>();
    const changed = (e: Event) => {
      const id = (e as CustomEvent<string>).detail;
      if (!known.get(id) || queued.has(id)) return;
      queued.set(
        id,
        window.setTimeout(() => {
          queued.delete(id);
          if (requests.current.has(id)) refreshAgain.current.add(id);
          else void refresh(id);
        }, 85)
      );
    };
    window.addEventListener("wisp-work-changed", changed);
    const timer = window.setInterval(() => {
      if (!document.hidden) sync();
    }, 15000);
    window.addEventListener("focus", sync);
    const wake = () => {
      if (!document.hidden) sync();
    };
    document.addEventListener("visibilitychange", wake);
    return () => {
      window.removeEventListener("wisp-work-changed", changed);
      for (const timer of queued.values()) window.clearTimeout(timer);
      requests.current.clear();
      refreshAgain.current.clear();
      window.clearInterval(timer);
      window.removeEventListener("focus", sync);
      document.removeEventListener("visibilitychange", wake);
    };
  }, [signature, authRequired, transportReady, refresh, wsConnected]);

  const previousSessions = useRef(sessions);
  useEffect(() => {
    const changed = new Set<string>();
    for (const [id, session] of sessions) {
      const before = previousSessions.current.get(id);
      const previous = before?.owner_node;
      if (
        previous !== session.owner_node ||
        before?.state !== session.state ||
        before?.model !== session.model ||
        before?.effort !== session.effort ||
        before?.permission_mode !== session.permission_mode
      ) {
        if (previous) changed.add(previous);
        changed.add(session.owner_node);
      }
    }
    previousSessions.current = sessions;
    if (authRequired || !transportReady) return;
    // A worker may finish just after its overview was read. Coalesce state
    // changes into one more request instead of waiting for the next poll.
    for (const id of changed) {
      if (requests.current.has(id)) refreshAgain.current.add(id);
      else void refresh(id);
    }
  }, [sessions, refresh, authRequired, transportReady]);

  const groups = useMemo(() => groupTasks(sessions, machines), [sessions, machines]);
  const current = activeSession ? groups.get(activeSession.thread_id) : undefined;
  const pending = useMemo(
    () =>
      [...sessions.values()]
        .flatMap((session) =>
          (approvalsBySession.get(session.session_id) ?? []).map((approval) => ({ session, approval }))
        )
        .sort((a, b) => a.approval.created_at_ms - b.approval.created_at_ms),
    [sessions, approvalsBySession]
  );
  const projects = useMemo(() => collections(groups, machines), [groups, machines]);
  const assignments = useMemo(() => {
    const loading = new Set(
      hostPeers
        .filter((p) => (p.online || p.is_local) && !machines.has(p.endpoint_id) && !errors.has(p.endpoint_id))
        .map((p) => p.endpoint_id)
    );
    return fleetAssignments(machines, loading);
  }, [machines, errors, hostPeers]);
  const items = useMemo(() => {
    const byId = new Map(assignments.map((a) => [a.id, a]));
    const reports = assignments.filter((a) => actionable(a) || a.report.phase === "completed");
    const forwarded = new Set(
      reports.filter((row) => reportOrigin(row, byId).id !== row.id).map((row) => row.id)
    );
    return attentionItems(groups, approvalsBySession, unreadDoneIds, machines, reports, forwarded);
  }, [groups, approvalsBySession, unreadDoneIds, machines, assignments]);
  const attention = useMemo(() => items.filter((a) => !a.acknowledgment?.acknowledged), [items]);
  const acknowledged = useMemo(() => items.filter((a) => a.acknowledgment?.acknowledged), [items]);
  useInboxNotifications(attention, machines, errors, assignments);
  const readOnly = useCallback(
    (node: string) =>
      !!machines.get(node)?.read_only ||
      irohPairedNodes.some((p) => p.endpoint_id === node && p.role === "viewer"),
    [machines, irohPairedNodes]
  );

  const launchHosts = useMemo(
    () =>
      hostPeers.filter(
        (p) =>
          (p.is_local || p.online) &&
          !readOnly(p.endpoint_id) &&
          machines.get(p.endpoint_id)?.access?.spawn !== false &&
          machines.get(p.endpoint_id)?.access?.prompt !== false
      ),
    [hostPeers, readOnly, machines]
  );

  const texts = useMemo(() => {
    const map = new Map([...groups].map(([k, g]) => [k, searchable(g)]));
    for (const item of attention)
      map.set(
        item.group.id,
        map.get(item.group.id) +
          " " +
          [item.title, item.report?.role, item.report?.objective, ...(item.targets?.other || [])]
            .join(" ")
            .toLowerCase()
      );
    return map;
  }, [groups, attention]);
  const visible = useMemo(
    () =>
      Array.from(groups.values()).filter((g) => {
        if ((scope === "archive") !== !g.active.length) return false;
        if (
          filterMachine &&
          !g.members.some((s) => s.owner_node === filterMachine) &&
          !g.workspaces.some((w) => w.node === filterMachine)
        )
          return false;
        if (
          filterRepo &&
          !g.workspaces.some((w) => w.id === filterRepo && (!filterMachine || w.node === filterMachine))
        )
          return false;
        return includesQuery(texts.get(g.id) || "", filterQuery);
      }),
    [filterMachine, filterRepo, filterQuery, scope, texts, groups]
  );
  const matching = useMemo(() => {
    const match = new Set(visible.map((g) => g.id));
    return attention.filter(({ group, session, title, workspace, targets, report }) => {
      if (
        !match.has(group.id) ||
        (filterMachine && (workspace?.node || session.owner_node) !== filterMachine)
      )
        return false;
      const workspaces =
        targets?.workspaces ??
        (workspace ? [workspace] : group.workspaces.filter((w) => w.agents.includes(session)));
      if (filterRepo && !workspaces.some((w) => w.id === filterRepo)) return false;
      const subject =
        targets && !workspaces.some((w) => w.path === session.workspace_path)
          ? { ...session, workspace_path: targets.other.join(" "), repo_url: null }
          : session;
      const text = searchable({ ...group, members: [subject], workspaces });
      return includesQuery(
        [text, title, report?.role, report?.objective].join(" ").toLowerCase(),
        filterQuery
      );
    });
  }, [attention, visible, filterMachine, filterRepo, filterQuery]);

  const sid = activeSession?.session_id;
  const workspaceId = useMemo(
    () => (chosen?.session === sid ? chosen?.id : sid && deviceState.getItem("wisp.workspace." + sid)),
    [sid, chosen]
  );
  const workspace =
    current?.workspaces.find((w) => w.id === workspaceId) ||
    current?.workspaces.find(
      (w) => w.node === activeSession?.owner_node && w.path === activeSession.workspace_path
    ) ||
    current?.workspaces.find((w) => w.agents.some((s) => s.session_id === sid)) ||
    current?.workspaces[0];
  const setWorkspace = useCallback(
    (ws: Workspace, session = sid) => {
      if (session) {
        choose({ id: ws.id, session });
        deviceState.setItem("wisp.workspace." + session, ws.id);
      }
    },
    [sid]
  );
  useEffect(() => {
    if (!activeSession) return;
    setNewProject("");
    const id = activeSession.thread_id;
    try {
      deviceState.setItem("wisp-agent:" + id, activeSession.session_id);
    } catch {
      /* optional preference */
    }
    // Order Recent by deliberate visits. Agent messages and status updates
    // never move the row that the user is reading.
    rememberVisits((old) => (old[0] === id ? old : [id, ...old.filter((key) => key !== id)].slice(0, 48)));
  }, [sid]);
  useEffect(() => {
    try {
      deviceState.setItem("wisp.recent-tasks", JSON.stringify(visits));
    } catch {
      /* in-memory only */
    }
  }, [visits]);
  const pick = useCallback(
    (g: Group) => {
      const selected = deviceState.getItem("wisp-agent:" + g.id);
      const pool = g.active.length ? g.active : g.members;
      void selectSession((pool.find((s) => s.session_id === selected) ?? pool[0]).session_id);
    },
    [selectSession]
  );
  const save = useCallback(
    async (group: Group, update: Partial<Task>) => {
      const node = group.root.owner_node;
      if (group.missingOwner)
        throw new Error("Reconnect to the machine that started the task to edit its details.");
      if (readOnly(node)) throw new Error("This machine is read-only");
      if (!machines.has(node) || errors.has(node))
        throw new Error("Reconnect to " + group.root.owner_name + " to save");
      if (!machines.get(node)?.work_version && !!update.archived !== !!group.task.archived)
        throw new Error("Update Wisp on " + group.root.owner_name + " to archive a task.");
      try {
        await transport.work(node, {
          op: "save_task",
          session_id: group.root.session_id,
          task: { ...group.task, ...update },
        });
      } finally {
        await refresh(node);
      }
    },
    [machines, errors, refresh, transport, readOnly]
  );
  return (
    <Context.Provider
      value={{
        machines,
        errors,
        groups,
        current,
        pending,
        exchangeReturn,
        returnToExchange,
        jump,
        setJump,
        panel,
        open,
        refresh,
        projects,
        visits,
        attention,
        acknowledged,
        assignments,
        matching,
        scope,
        page,
        overviewVisible,
        showOverview,
        navigate,
        setPage,
        setScope,
        visible,
        start,
        launchHosts,
        newEnvironment,
        newProject,
        workspace,
        setWorkspace,
        pick,
        save,
        readOnly,
      }}
    >
      {children}
    </Context.Provider>
  );
}

// Delay generic turn alerts until assignment receipts arrive. Use stable
// report IDs for decisions, even if a parent repeats the question verbatim.
// Reconciliation after suspension is independent of notification support.
function useInboxNotifications(
  items: Attention[],
  machines: Map<string, Overview>,
  errors: Map<string, string>,
  jobs: AssignmentRow[]
) {
  const { fireOsNotification, sessionsLoaded } = useStore();
  const started = useRef(new Set<string>());
  const seen = useRef(new Set<string>());
  const timers = useRef(new Map<string, number>());
  useEffect(
    () => () => {
      timers.current.forEach((id) => window.clearTimeout(id));
      timers.current.clear();
      started.current.clear();
    },
    []
  );
  useEffect(() => {
    if (!sessionsLoaded) return;
    const keys = new Set<string>();
    const participants = new Set<string>();
    for (const job of jobs) {
      if (!["blocked", "completed", "failed", "unknown"].includes(job.report.phase)) continue;
      const s = job.worker || job.requester;
      participants.add(s.session_id);
      if (job.report.phase === "blocked") participants.add(job.requester.session_id);
    }
    for (const item of items) {
      // A host may only deliver a new pending count while the session is
      // closed. Also cover approvals learned from reconciliation. Live events
      // and snapshots use the exact same delivery key.
      const { session, report } = item;
      const source = report && (report.worker || report.requester);
      const node = source?.node || item.workspace?.node || session.owner_node;
      const machine = machines.get(node);
      if (!machine || errors.has(node)) continue;
      if (
        report &&
        (!machine.reports ||
          machine.report_error ||
          report.report.forwarded_from ||
          !machine.reports.assignments.some(
            (a) => a.id === report.id && a.report.version === report.report.version
          ))
      )
        continue;
      if (item.kind === "result" && participants.has(session.session_id)) continue;
      const approval = item.approval;
      const tag = approval ? "appr:" + approval.approval_id : item.kind + ":" + item.id;
      const occurrence = approval
        ? ""
        : report
          ? report.report.version + "." + (report.decision?.revision || 0)
          : item.execution
            ? item.execution.generation + "." + item.execution.revision
            : String(item.at);
      const key = node + "." + tag + "." + occurrence;
      if (!started.current.has(node)) seen.current.add(key);
      if (seen.current.has(key)) continue;
      keys.add(key);
      if (timers.current.has(key)) continue;
      const title =
        item.kind === "review"
          ? "Ready for review"
          : item.kind === "result"
            ? "Turn ended"
            : item.kind === "failure" || report?.report.phase === "failed"
              ? "Work needs attention"
              : "Decision needed";
      timers.current.set(
        key,
        window.setTimeout(
          () => {
            timers.current.delete(key);
            seen.current.add(key);
            if (seen.current.size > 2048) seen.current.delete(seen.current.values().next().value!);
            void fireOsNotification(
              title,
              "Open Wisp for details from " + machine.name + ".",
              tag,
              source?.session_id || session.session_id,
              report
                ? { assignment_id: report.id }
                : approval
                  ? { approval_id: approval.approval_id }
                  : undefined,
              occurrence
            );
          },
          item.kind === "result" ? 900 : 120
        )
      );
    }
    for (const [id, host] of machines) if (!errors.has(id) && !host.report_error) started.current.add(id);
    for (const [key, id] of timers.current)
      if (!keys.has(key)) {
        window.clearTimeout(id);
        timers.current.delete(key);
      }
  }, [items, jobs, machines, errors, sessionsLoaded, fireOsNotification]);
}
