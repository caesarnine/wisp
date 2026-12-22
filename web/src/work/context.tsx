import type { MessageJump, MessageSearchPanel } from "./messages";
import { deviceState } from "../utils/storage";
import { isTouchLayout } from "./viewport";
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
export type ExchangePanel = { kind: "exchange"; session: string; message: string };
type ExchangeReturn = {
  panel: ExchangePanel;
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
  | { kind: "attention" | "machines" | "settings" | "agents" }
  | { kind: "attach"; suggestion?: Suggestion }
  | { kind: "project" | "organize"; id?: string }
  | { kind: "agent-folders"; id: string }
  | { kind: "delegate"; id: string; reference?: string }
  | null;

interface WorkState {
  machines: Map<string, Overview>;
  projects: Collection[];
  visits: string[];
  visible: Group[];
  attention: Attention[];
  matching: Attention[];
  scope: Scope;
  setScope: (scope: Scope) => void;
  start: (project?: string) => void;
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
  const [newProject, setNewProject] = useState("");
  const [chosen, choose] = useState<{ id: string; session: string }>();
  const start = useCallback(
    (project = "") => {
      setNewProject(project);
      setFilterQuery("");
      setFilterMachine(null);
      setFilterRepo(null);
      setScope("home");
      closeWorkbench();
      void selectSession(null);
      setMobileNewSheetOpen(isTouchLayout());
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
  const requests = useRef(new Map<string, symbol>());
  const refresh = useCallback(
    async (id: string) => {
      const key = Symbol();
      requests.current.set(id, key);
      try {
        const result = await transport.work<Overview>(id, { op: "overview" });
        if (result?.node_id !== id) throw new Error("Machine did not confirm its identity");
        if (requests.current.get(id) !== key) return;
        setMachines((old) => updated(old, id, result));
        setErrors((old) => (old.has(id) ? updated(old, id) : old));
      } catch (e) {
        if (requests.current.get(id) === key) setErrors((old) => updated(old, id, (e as Error).message));
      } finally {
        if (requests.current.get(id) === key) requests.current.delete(id);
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
    setMachines((old) => new Map([...old].filter(([id]) => known.has(id))));
    setErrors((old) => new Map([...old].filter(([id]) => known.has(id))));
    const sync = () => {
      for (const [id, online] of known) if (online && !requests.current.has(id)) void refresh(id);
    };
    sync();
    const timer = window.setInterval(() => {
      if (!document.hidden) sync();
    }, 15000);
    window.addEventListener("focus", sync);
    const wake = () => {
      if (!document.hidden) sync();
    };
    document.addEventListener("visibilitychange", wake);
    return () => {
      requests.current.clear();
      window.clearInterval(timer);
      window.removeEventListener("focus", sync);
      document.removeEventListener("visibilitychange", wake);
    };
  }, [signature, authRequired, transportReady, refresh, wsConnected]);

  const previousSessions = useRef(sessions);
  useEffect(() => {
    const changed = new Set<string>();
    for (const [id, session] of sessions) {
      const previous = previousSessions.current.get(id)?.owner_node;
      if (previous !== session.owner_node) {
        if (previous) changed.add(previous);
        changed.add(session.owner_node);
      }
    }
    previousSessions.current = sessions;
    for (const id of changed) if (!requests.current.has(id)) void refresh(id);
  }, [sessions, refresh]);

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
  const attention = useMemo(
    () => attentionItems(groups, approvalsBySession, unreadDoneIds, machines),
    [groups, approvalsBySession, unreadDoneIds, machines]
  );
  const readOnly = useCallback(
    (node: string) =>
      !!machines.get(node)?.read_only || irohPairedNodes.some((p) => p.endpoint_id === node && p.role === "viewer"),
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
        map.get(item.group.id) + " " + [item.title, ...(item.targets?.other || [])].join(" ").toLowerCase()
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
    return attention.filter(({ group, session, title, workspace, targets }) => {
      if (!match.has(group.id) || (filterMachine && (workspace?.node || session.owner_node) !== filterMachine))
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
      return includesQuery(text + " " + title.toLowerCase(), filterQuery);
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
        matching,
        scope,
        setScope,
        visible,
        start,
        launchHosts,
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
