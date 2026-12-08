import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { api, recordRecentFolder, sortPeers } from "./api";
import type {
  ApprovalDecision,
  DiscoveredLanPeer,
  DriverDescriptor,
  DriverUpdateInfo,
  EventRecord,
  InlineDiffComment,
  InspectTarget,
  NodeInfo,
  PastedImage,
  PeerInfo,
  PendingApproval,
  PendingLanPairRequest,
  PortTunnelInfo,
  PromptMode,
  QueuedPromptItem,
  RemoteAuthStatus,
  RouteTarget,
  SessionSummary,
  ToastItem,
  UserSettings,
  WorkbenchTab,
  WorkspaceDiffStatus,
  WsServerMessage,
} from "./types";

export type ActiveModal =
  | null
  | { kind: "move"; sessionId: string }
  | { kind: "drain"; sourceNodeId?: string }
  | { kind: "fork"; sessionId: string }
  | { kind: "rename"; sessionId: string }
  | { kind: "share"; sessionId: string }
  | { kind: "pr"; sessionId: string }
  | { kind: "custom_model"; sessionId: string }
  | { kind: "message"; fromSessionId: string; toSessionId?: string }
  | { kind: "shortcuts" };

export type ConnectModalState =
  | null
  | { tab: "machines" | "agents" | "phone"; setupAction?: { driver: string; action: string; label: string; nodeId: string | null } };

interface StoreContextValue {
  // Core control plane
  info: NodeInfo | null;
  settings: UserSettings;
  auth: RemoteAuthStatus | null;
  authRequired: boolean;
  peers: Map<string, PeerInfo>;
  sortedPeers: PeerInfo[];
  sessions: Map<string, SessionSummary>;
  sessionsLoaded: boolean;
  eventsBySession: Map<string, EventRecord[]>;
  approvalsBySession: Map<string, PendingApproval[]>;
  tunnels: PortTunnelInfo[];
  lanPeers: DiscoveredLanPeer[];
  lanPendingRequests: PendingLanPairRequest[];
  driverUpdates: Map<string, string>;
  driverUpdatesLoading: boolean;
  diffBySession: Map<string, WorkspaceDiffStatus>;
  diffLoading: boolean;
  wsConnected: boolean;
  wsEverOpened: boolean;

  // Navigation & Inbox
  activeSessionId: string | null;
  activeSession: SessionSummary | null;
  unreadDoneIds: Set<string>;
  viewMode: "status" | "machine";
  setViewMode: (m: "status" | "machine") => void;
  filterQuery: string;
  setFilterQuery: (q: string) => void;
  filterRepo: string | null;
  setFilterRepo: (r: string | null) => void;
  filterMachine: string | null;
  setFilterMachine: (m: string | null) => void;
  sidebarCollapsed: boolean;
  setSidebarCollapsed: (c: boolean, manual?: boolean) => void;
  theme: "dark" | "light";
  toggleTheme: () => void;
  nowMs: number;

  // Alerts
  alertsEnabled: boolean;
  chimeEnabled: boolean;
  setAlertsEnabled: (v: boolean) => void;
  setChimeEnabled: (v: boolean) => void;
  playChime: () => void;

  // Workbench
  workbenchOpen: boolean;
  workbenchTab: WorkbenchTab;
  workbenchWidth: number;
  setWorkbenchWidth: (w: number) => void;
  workbenchPinned: boolean;
  setWorkbenchPinned: (p: boolean) => void;
  inspectTarget: InspectTarget | null;
  openWorkbench: (tab: WorkbenchTab, opts?: { inspect?: InspectTarget; focusFile?: string }) => void;
  toggleWorkbenchTab: (tab: WorkbenchTab) => void;
  closeWorkbench: () => void;
  diffScope: "working" | "branch";
  setDiffScope: (s: "working" | "branch") => void;
  diffViewMode: "unified" | "split";
  setDiffViewMode: (m: "unified" | "split") => void;
  diffWrap: boolean;
  setDiffWrap: (w: boolean) => void;
  diffReviewedFiles: Set<string>;
  toggleFileReviewed: (sessionId: string, file: string) => void;
  diffFocusFile: string | null;
  setDiffFocusFile: (f: string | null) => void;

  // Composer state
  promptMode: PromptMode;
  setPromptMode: (m: PromptMode) => void;
  draftsBySession: Map<string, string>;
  setSessionDraft: (sessionId: string, text: string) => void;
  queuedPromptsBySession: Map<string, QueuedPromptItem[]>;
  removeQueuedPrompt: (sessionId: string, id: string) => void;
  steerQueuedPromptNow: (sessionId: string, id: string) => Promise<void>;
  composerComments: InlineDiffComment[];
  addComposerComment: (c: Omit<InlineDiffComment, "id">) => void;
  removeComposerComment: (id: string) => void;
  composerImages: PastedImage[];
  addComposerImage: (img: Omit<PastedImage, "id">) => void;
  removeComposerImage: (id: string) => void;
  routeTarget: RouteTarget | null;
  routeKind: "direct" | "envelope";
  routeAttachWs: boolean;
  setRouteTarget: (t: RouteTarget | null) => void;
  setRouteKind: (k: "direct" | "envelope") => void;
  setRouteAttachWs: (b: boolean) => void;

  // Search, Modals, Toasts
  threadSearchOpen: boolean;
  threadSearchQuery: string;
  setThreadSearchOpen: (open: boolean) => void;
  setThreadSearchQuery: (q: string) => void;
  paletteOpen: boolean;
  setPaletteOpen: (open: boolean) => void;
  connectModal: ConnectModalState;
  setConnectModal: (s: ConnectModalState) => void;
  activeModal: ActiveModal;
  setActiveModal: (m: ActiveModal) => void;
  mobileNewSheetOpen: boolean;
  setMobileNewSheetOpen: (open: boolean) => void;
  toast: ToastItem | null;
  showToast: (message: string, action?: { label: string; onClick: () => void }) => void;
  dismissToast: () => void;

  // Actions
  selectSession: (sessionId: string | null) => Promise<void>;
  getPeerDrivers: (nodeId?: string | null) => DriverDescriptor[];
  spawnSession: (req: {
    node_id?: string | null;
    title?: string | null;
    driver: string;
    model?: string | null;
    effort?: string | null;
    permission_mode?: string | null;
    workspace: { path: string; repo_url?: string | null };
    initial_prompt?: string | null;
    isolate_worktree?: boolean;
    branch?: string | null;
    parent_session_id?: string | null;
  }) => Promise<SessionSummary>;
  sendPrompt: (sessionId: string, text: string, mode?: PromptMode) => Promise<void>;
  interruptSession: (sessionId: string) => Promise<void>;
  hibernateSession: (sessionId: string) => Promise<void>;
  archiveSession: (sessionId: string, archived: boolean) => Promise<void>;
  deleteSession: (sessionId: string) => Promise<void>;
  renameSession: (sessionId: string, title: string) => Promise<void>;
  updateSessionConfig: (
    sessionId: string,
    patch: { model?: string | null; effort?: string | null; permission_mode?: string | null }
  ) => Promise<void>;
  updateGlobalSettings: (patch: Partial<UserSettings>) => Promise<void>;
  resolveApproval: (sessionId: string, approvalId: string, decision: ApprovalDecision) => Promise<void>;
  openInEditor: (sessionId: string, editor?: string) => Promise<void>;
  refreshDiff: (sessionId: string, scope?: "working" | "branch") => Promise<WorkspaceDiffStatus | null>;
  refreshPeers: () => Promise<void>;
  refreshLanPeers: () => Promise<void>;
  refreshAuth: () => Promise<void>;
  refreshTunnels: () => Promise<void>;
  refreshDrivers: (nodeId?: string | null) => Promise<void>;
  checkDriverUpdates: (force?: boolean) => Promise<void>;
  approveLanPair: (requestId: string) => Promise<void>;
  declineLanPair: (requestId: string) => Promise<void>;
  loginWithToken: (token: string) => Promise<void>;
  logoutRemote: () => Promise<void>;
  reloadControlPlane: () => Promise<void>;
}

const StoreContext = createContext<StoreContextValue | null>(null);

function loadJsonSet(key: string): Set<string> {
  try {
    const raw = JSON.parse(localStorage.getItem(key) || "[]");
    return new Set(Array.isArray(raw) ? raw.filter((x) => typeof x === "string") : []);
  } catch {
    return new Set();
  }
}

function saveJsonSet(key: string, set: Set<string>) {
  try {
    localStorage.setItem(key, JSON.stringify(Array.from(set)));
  } catch {
    // ignore
  }
}

function loadLastSeenSeq(): Map<string, number> {
  const m = new Map<string, number>();
  try {
    const raw = JSON.parse(localStorage.getItem("wisp-last-seen-seq") || "{}");
    if (raw && typeof raw === "object") {
      for (const [k, v] of Object.entries(raw)) {
        const n = Number(v);
        if (Number.isFinite(n)) m.set(k, n);
      }
    }
  } catch {
    // ignore
  }
  return m;
}

function saveLastSeenSeq(m: Map<string, number>) {
  try {
    const obj: Record<string, number> = {};
    for (const [k, v] of m.entries()) obj[k] = v;
    localStorage.setItem("wisp-last-seen-seq", JSON.stringify(obj));
  } catch {
    // ignore
  }
}

export function StoreProvider({ children }: { children: React.ReactNode }) {
  const [info, setInfo] = useState<NodeInfo | null>(null);
  const [settings, setSettings] = useState<UserSettings>({
    default_permission_mode: "auto",
    default_worktree: true,
  });
  const [auth, setAuth] = useState<RemoteAuthStatus | null>(null);
  const [authRequired, setAuthRequired] = useState(false);
  const [peers, setPeers] = useState<Map<string, PeerInfo>>(() => new Map());
  const [sessions, setSessions] = useState<Map<string, SessionSummary>>(() => new Map());
  const [sessionsLoaded, setSessionsLoaded] = useState(false);
  const [eventsBySession, setEventsBySession] = useState<Map<string, EventRecord[]>>(() => new Map());
  const [approvalsBySession, setApprovalsBySession] = useState<Map<string, PendingApproval[]>>(() => new Map());
  const [tunnels, setTunnels] = useState<PortTunnelInfo[]>([]);
  const [lanPeers, setLanPeers] = useState<DiscoveredLanPeer[]>([]);
  const [lanPendingRequests, setLanPendingRequests] = useState<PendingLanPairRequest[]>([]);
  const [driverUpdates, setDriverUpdates] = useState<Map<string, string>>(() => new Map());
  const [driverUpdatesLoading, setDriverUpdatesLoading] = useState(false);
  const [diffBySession, setDiffBySession] = useState<Map<string, WorkspaceDiffStatus>>(() => new Map());
  const [diffLoading, setDiffLoading] = useState(false);
  const [wsConnected, setWsConnected] = useState(false);
  const [wsEverOpened, setWsEverOpened] = useState(false);

  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [unreadDoneIds, setUnreadDoneIds] = useState<Set<string>>(() => loadJsonSet("wisp-unread-done"));
  const [viewMode, setViewModeState] = useState<"status" | "machine">(() =>
    localStorage.getItem("wisp-view-mode") === "machine" ? "machine" : "status"
  );
  const [filterQuery, setFilterQuery] = useState("");
  const [filterRepo, setFilterRepo] = useState<string | null>(null);
  const [filterMachine, setFilterMachine] = useState<string | null>(null);
  const [sidebarCollapsed, setSidebarCollapsedState] = useState(
    () => localStorage.getItem("wisp-sidebar-collapsed") === "1"
  );
  const sidebarAutoCollapsedRef = useRef(false);

  const [theme, setTheme] = useState<"dark" | "light">(() => {
    const saved = localStorage.getItem("wisp-theme");
    if (saved === "light" || saved === "dark") return saved;
    return window.matchMedia?.("(prefers-color-scheme: light)").matches ? "light" : "dark";
  });

  const [alertsEnabled, setAlertsEnabledState] = useState(
    () => localStorage.getItem("wisp-os-alerts") !== "0"
  );
  const [chimeEnabled, setChimeEnabledState] = useState(
    () => localStorage.getItem("wisp-chime") === "1"
  );

  const [workbenchOpen, setWorkbenchOpen] = useState(false);
  const [workbenchTab, setWorkbenchTab] = useState<WorkbenchTab>("diff");
  const [workbenchWidth, setWorkbenchWidthState] = useState(
    () => Number(localStorage.getItem("wisp-workbench-width")) || 480
  );
  const [workbenchPinned, setWorkbenchPinned] = useState(false);
  const [inspectTarget, setInspectTarget] = useState<InspectTarget | null>(null);
  const [diffScope, setDiffScope] = useState<"working" | "branch">("working");
  const [diffViewMode, setDiffViewModeState] = useState<"unified" | "split">(() =>
    localStorage.getItem("wisp-diff-mode") === "split" ? "split" : "unified"
  );
  const [diffWrap, setDiffWrapState] = useState(() => localStorage.getItem("wisp-diff-wrap") !== "0");
  const [diffReviewedFiles, setDiffReviewedFiles] = useState<Set<string>>(() => new Set());
  const [diffFocusFile, setDiffFocusFile] = useState<string | null>(null);

  const [promptMode, setPromptMode] = useState<PromptMode>("follow_up");
  const [draftsBySession, setDraftsBySession] = useState<Map<string, string>>(() => new Map());
  const [queuedPromptsBySession, setQueuedPromptsBySession] = useState<Map<string, QueuedPromptItem[]>>(
    () => new Map()
  );
  const [composerComments, setComposerComments] = useState<InlineDiffComment[]>([]);
  const [composerImages, setComposerImages] = useState<PastedImage[]>([]);
  const [routeTarget, setRouteTarget] = useState<RouteTarget | null>(null);
  const [routeKind, setRouteKind] = useState<"direct" | "envelope">("direct");
  const [routeAttachWs, setRouteAttachWs] = useState(false);

  const [threadSearchOpen, setThreadSearchOpen] = useState(false);
  const [threadSearchQuery, setThreadSearchQuery] = useState("");
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [connectModal, setConnectModal] = useState<ConnectModalState>(null);
  const [activeModal, setActiveModal] = useState<ActiveModal>(null);
  const [mobileNewSheetOpen, setMobileNewSheetOpen] = useState(false);
  const [toast, setToast] = useState<ToastItem | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const toastTimerRef = useRef<number | null>(null);
  const toastIdRef = useRef(0);
  const wsRef = useRef<WebSocket | null>(null);
  const wsRetryRef = useRef<number | null>(null);
  const wsRetryDelayRef = useRef(1000);
  const activeSessionIdRef = useRef<string | null>(null);
  const sessionsRef = useRef<Map<string, SessionSummary>>(sessions);
  const lastSeenSeqRef = useRef<Map<string, number>>(loadLastSeenSeq());
  const seenApprovalsRef = useRef<Set<string>>(new Set());
  const alertsRef = useRef({ enabled: alertsEnabled, chime: chimeEnabled });
  const workbenchPinnedRef = useRef(workbenchPinned);

  useEffect(() => {
    activeSessionIdRef.current = activeSessionId;
  }, [activeSessionId]);

  useEffect(() => {
    sessionsRef.current = sessions;
  }, [sessions]);

  useEffect(() => {
    alertsRef.current = { enabled: alertsEnabled, chime: chimeEnabled };
  }, [alertsEnabled, chimeEnabled]);

  useEffect(() => {
    workbenchPinnedRef.current = workbenchPinned;
  }, [workbenchPinned]);

  // Apply theme attribute to documentElement
  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    localStorage.setItem("wisp-theme", theme);
  }, [theme]);

  // 1-second ticker when any session is working so live timers tick smoothly
  const hasRunning = useMemo(() => {
    for (const s of sessions.values()) {
      if (s.state === "running" || s.state === "migrating") return true;
    }
    return false;
  }, [sessions]);

  useEffect(() => {
    const interval = hasRunning ? 1000 : 30_000;
    const id = window.setInterval(() => setNowMs(Date.now()), interval);
    return () => window.clearInterval(id);
  }, [hasRunning]);

  const showToast = useCallback((message: string, action?: { label: string; onClick: () => void }) => {
    const id = ++toastIdRef.current;
    setToast({ id, message, action });
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => {
      setToast((cur) => (cur && cur.id === id ? null : cur));
    }, action ? 6000 : 3400);
  }, []);

  const dismissToast = useCallback(() => {
    setToast(null);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
  }, []);

  const playChime = useCallback(() => {
    try {
      const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctx) return;
      const ctx = new Ctx();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(587.33, ctx.currentTime);
      osc.frequency.exponentialRampToValueAtTime(880, ctx.currentTime + 0.14);
      gain.gain.setValueAtTime(0.08, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.35);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.36);
    } catch {
      // ignore autoplay restriction
    }
  }, []);

  const fireOsNotification = useCallback((title: string, body: string, tag: string) => {
    if (!alertsRef.current.enabled) return;
    if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
    if (document.visibilityState === "visible" && document.hasFocus()) return;
    try {
      const n = new Notification(title, { body, tag, icon: "/icon.svg" });
      n.onclick = () => {
        window.focus();
        n.close();
      };
    } catch {
      // ignore
    }
  }, []);

  const setViewMode = useCallback((m: "status" | "machine") => {
    setViewModeState(m);
    localStorage.setItem("wisp-view-mode", m);
  }, []);

  const setSidebarCollapsed = useCallback((c: boolean, manual = true) => {
    setSidebarCollapsedState(c);
    if (manual) {
      sidebarAutoCollapsedRef.current = false;
      localStorage.setItem("wisp-sidebar-collapsed", c ? "1" : "0");
    }
  }, []);

  const toggleTheme = useCallback(() => {
    setTheme((t) => (t === "dark" ? "light" : "dark"));
  }, []);

  const setAlertsEnabled = useCallback((v: boolean) => {
    setAlertsEnabledState(v);
    localStorage.setItem("wisp-os-alerts", v ? "1" : "0");
    if (v && typeof Notification !== "undefined" && Notification.permission === "default") {
      Notification.requestPermission().catch(() => {});
    }
  }, []);

  const setChimeEnabled = useCallback((v: boolean) => {
    setChimeEnabledState(v);
    localStorage.setItem("wisp-chime", v ? "1" : "0");
  }, []);

  const setWorkbenchWidth = useCallback((w: number) => {
    const clamped = Math.max(320, Math.min(820, Math.round(w)));
    setWorkbenchWidthState(clamped);
    localStorage.setItem("wisp-workbench-width", String(clamped));
  }, []);

  const setDiffViewMode = useCallback((m: "unified" | "split") => {
    setDiffViewModeState(m);
    localStorage.setItem("wisp-diff-mode", m);
  }, []);

  const setDiffWrap = useCallback((w: boolean) => {
    setDiffWrapState(w);
    localStorage.setItem("wisp-diff-wrap", w ? "1" : "0");
  }, []);

  const toggleFileReviewed = useCallback((sessionId: string, file: string) => {
    const key = `${sessionId}::${file}`;
    setDiffReviewedFiles((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const mergeEvents = useCallback((sessionId: string, incoming: EventRecord[]) => {
    if (incoming.length === 0) return;
    setEventsBySession((prev) => {
      const existing = prev.get(sessionId) || [];
      const bySeq = new Map<number, EventRecord>();
      for (const ev of existing) bySeq.set(ev.seq, ev);
      let changed = false;
      for (const ev of incoming) {
        if (!bySeq.has(ev.seq)) {
          bySeq.set(ev.seq, ev);
          changed = true;
        }
      }
      if (!changed) return prev;
      const merged = Array.from(bySeq.values()).sort((a, b) => a.seq - b.seq);
      const next = new Map(prev);
      next.set(sessionId, merged);
      return next;
    });
  }, []);

  const refreshApprovals = useCallback(async (sessionId: string) => {
    try {
      const list = await api<PendingApproval[]>(`/api/sessions/${encodeURIComponent(sessionId)}/approvals`);
      setApprovalsBySession((prev) => {
        const next = new Map(prev);
        next.set(sessionId, Array.isArray(list) ? list : []);
        return next;
      });
    } catch {
      // ignore
    }
  }, []);

  const refreshDiff = useCallback(
    async (sessionId: string, scopeOverride?: "working" | "branch") => {
      const sc = scopeOverride || diffScope;
      setDiffLoading(true);
      try {
        const res = await api<WorkspaceDiffStatus>(
          `/api/sessions/${encodeURIComponent(sessionId)}/diff?scope=${encodeURIComponent(sc)}`
        );
        setDiffBySession((prev) => {
          const next = new Map(prev);
          next.set(sessionId, res);
          return next;
        });
        return res;
      } catch {
        return null;
      } finally {
        setDiffLoading(false);
      }
    },
    [diffScope]
  );

  const openWorkbench = useCallback(
    (tab: WorkbenchTab, opts?: { inspect?: InspectTarget; focusFile?: string }) => {
      if (window.innerWidth < 1320 && window.innerWidth >= 768 && !sidebarCollapsed) {
        sidebarAutoCollapsedRef.current = true;
        setSidebarCollapsedState(true);
      }
      if (opts?.inspect) setInspectTarget(opts.inspect);
      if (opts?.focusFile) setDiffFocusFile(opts.focusFile);
      setWorkbenchTab(tab);
      setWorkbenchOpen(true);
      const sid = activeSessionIdRef.current;
      if (tab === "diff" && sid) {
        refreshDiff(sid);
      }
    },
    [sidebarCollapsed, refreshDiff]
  );

  const closeWorkbench = useCallback(() => {
    setWorkbenchOpen(false);
    if (sidebarAutoCollapsedRef.current) {
      sidebarAutoCollapsedRef.current = false;
      setSidebarCollapsedState(false);
    }
  }, []);

  const toggleWorkbenchTab = useCallback(
    (tab: WorkbenchTab) => {
      if (workbenchOpen && workbenchTab === tab) {
        closeWorkbench();
      } else {
        openWorkbench(tab);
      }
    },
    [workbenchOpen, workbenchTab, closeWorkbench, openWorkbench]
  );

  const markSessionSeen = useCallback((sessionId: string) => {
    const s = sessionsRef.current.get(sessionId);
    if (s) {
      lastSeenSeqRef.current.set(sessionId, s.last_seq);
      saveLastSeenSeq(lastSeenSeqRef.current);
    }
    setUnreadDoneIds((prev) => {
      if (!prev.has(sessionId)) return prev;
      const next = new Set(prev);
      next.delete(sessionId);
      saveJsonSet("wisp-unread-done", next);
      return next;
    });
  }, []);

  const selectSession = useCallback(
    async (sessionId: string | null) => {
      // Smooth UX rule: demote PREVIOUS session from "Ready" -> "Open" on switch-away,
      // NOT the clicked session mid-click so rows never jump under the cursor!
      const prevId = activeSessionIdRef.current;
      if (prevId && prevId !== sessionId) {
        markSessionSeen(prevId);
      }

      setActiveSessionId(sessionId);
      setRouteTarget(null);
      setDiffFocusFile(null);
      setThreadSearchOpen(false);
      setThreadSearchQuery("");

      if (!sessionId) {
        setInspectTarget(null);
        return;
      }

      // Close inspect tab if switching sessions
      setInspectTarget(null);
      if (workbenchTab === "inspect") {
        setWorkbenchTab("diff");
      }

      // Subscribe over WS + fetch events & approvals & diff summary
      const existing = eventsBySession.get(sessionId) || [];
      const afterSeq = existing.length > 0 ? existing[existing.length - 1].seq : 0;
      if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
        wsRef.current.send(
          JSON.stringify({ type: "subscribe_session", session_id: sessionId, after_seq: afterSeq })
        );
      } else {
        api<EventRecord[]>(
          `/api/sessions/${encodeURIComponent(sessionId)}/events?after_seq=${afterSeq}`
        )
          .then((evs) => mergeEvents(sessionId, evs))
          .catch(() => {});
      }

      refreshApprovals(sessionId);

      // Fetch diff status; auto-close diff drawer on clean sessions unless pinned
      refreshDiff(sessionId).then((diff) => {
        if (
          activeSessionIdRef.current === sessionId &&
          workbenchOpen &&
          workbenchTab === "diff" &&
          !workbenchPinnedRef.current &&
          diff &&
          diff.files.length === 0
        ) {
          setWorkbenchOpen(false);
        }
      });
    },
    [eventsBySession, markSessionSeen, mergeEvents, refreshApprovals, refreshDiff, workbenchOpen, workbenchTab]
  );

  // Also demote unread Ready session if user archives or opens New canvas
  useEffect(() => {
    const onVisChange = () => {
      if (document.visibilityState === "hidden" && activeSessionIdRef.current) {
        markSessionSeen(activeSessionIdRef.current);
      }
    };
    document.addEventListener("visibilitychange", onVisChange);
    return () => document.removeEventListener("visibilitychange", onVisChange);
  }, [markSessionSeen]);

  const refreshPeers = useCallback(async () => {
    try {
      const list = await api<PeerInfo[]>("/api/peers");
      setPeers(() => {
        const m = new Map<string, PeerInfo>();
        for (const p of list || []) m.set(p.endpoint_id, p);
        return m;
      });
    } catch {
      // non-fatal
    }
  }, []);

  const refreshLanPeers = useCallback(async () => {
    try {
      const res = await api<{ peers: DiscoveredLanPeer[]; pending_requests: PendingLanPairRequest[] }>(
        "/api/lan/peers"
      );
      setLanPeers(Array.isArray(res?.peers) ? res.peers : []);
      setLanPendingRequests(Array.isArray(res?.pending_requests) ? res.pending_requests : []);
    } catch {
      // non-fatal
    }
  }, []);

  const refreshAuth = useCallback(async () => {
    try {
      const status = await api<RemoteAuthStatus>("/api/auth/status");
      setAuth(status);
      setAuthRequired(Boolean(status && !status.authenticated));
    } catch {
      // ignore
    }
  }, []);

  const refreshTunnels = useCallback(async () => {
    try {
      const list = await api<PortTunnelInfo[]>("/api/tunnels");
      setTunnels(Array.isArray(list) ? list : []);
    } catch {
      // ignore
    }
  }, []);

  const refreshDrivers = useCallback(async (nodeId?: string | null) => {
    try {
      const drivers = await api<DriverDescriptor[]>("/api/drivers/refresh", {
        method: "POST",
        body: JSON.stringify(nodeId ? { node_id: nodeId } : {}),
      });
      if (!nodeId) {
        setInfo((prev) => (prev ? { ...prev, drivers } : prev));
      }
      await refreshPeers();
    } catch (err) {
      showToast(`Refresh failed: ${(err as Error).message}`);
    }
  }, [refreshPeers, showToast]);

  const checkDriverUpdates = useCallback(async (force = false) => {
    setDriverUpdatesLoading(true);
    try {
      const list = await api<DriverUpdateInfo[]>("/api/drivers/updates", {
        method: force ? "POST" : "GET",
      });
      setDriverUpdates(() => {
        const m = new Map<string, string>();
        for (const item of list || []) {
          if (item.latest_version) m.set(item.driver, item.latest_version);
        }
        return m;
      });
    } catch {
      // ignore
    } finally {
      setDriverUpdatesLoading(false);
    }
  }, []);

  const reloadControlPlane = useCallback(async () => {
    const authRes = await api<RemoteAuthStatus>("/api/auth/status").catch(() => null);
    if (authRes) {
      setAuth(authRes);
      if (!authRes.authenticated) {
        setAuthRequired(true);
        return;
      }
      setAuthRequired(false);
    }

    const [nodeInfo, peerList, sessionList, tunnelList] = await Promise.all([
      api<NodeInfo>("/api/info"),
      api<PeerInfo[]>("/api/peers").catch(() => [] as PeerInfo[]),
      api<SessionSummary[]>("/api/sessions").catch(() => [] as SessionSummary[]),
      api<PortTunnelInfo[]>("/api/tunnels").catch(() => [] as PortTunnelInfo[]),
    ]);

    setInfo(nodeInfo);
    if (nodeInfo?.settings) setSettings(nodeInfo.settings);
    setPeers(() => {
      const m = new Map<string, PeerInfo>();
      for (const p of peerList) m.set(p.endpoint_id, p);
      return m;
    });
    setSessions(() => {
      const m = new Map<string, SessionSummary>();
      for (const s of sessionList) m.set(s.session_id, s);
      return m;
    });
    setSessionsLoaded(true);
    setTunnels(tunnelList);
    refreshLanPeers();
    checkDriverUpdates(false);
  }, [checkDriverUpdates, refreshLanPeers]);

  // WebSocket lifecycle
  const connectWs = useCallback(() => {
    if (wsRef.current) {
      try {
        wsRef.current.close();
      } catch {
        // ignore
      }
    }
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(`${proto}//${window.location.host}/ws`);
    wsRef.current = ws;

    ws.onopen = () => {
      setWsConnected(true);
      setWsEverOpened(true);
      wsRetryDelayRef.current = 1000;
      ws.send(JSON.stringify({ type: "subscribe_all" }));
      const sid = activeSessionIdRef.current;
      if (sid) {
        ws.send(JSON.stringify({ type: "subscribe_session", session_id: sid, after_seq: 0 }));
      }
    };

    ws.onclose = () => {
      setWsConnected(false);
      if (wsRetryRef.current) window.clearTimeout(wsRetryRef.current);
      const delay = wsRetryDelayRef.current;
      wsRetryDelayRef.current = Math.min(10_000, Math.round(delay * 1.6));
      wsRetryRef.current = window.setTimeout(() => {
        if (!authRequired) connectWs();
      }, delay);
    };

    ws.onmessage = (evt) => {
      let msg: WsServerMessage;
      try {
        msg = JSON.parse(String(evt.data));
      } catch {
        return;
      }

      switch (msg.type) {
        case "session_updated": {
          const updated = msg.session;
          const prev = sessionsRef.current.get(updated.session_id);

          // Detect transition from Running -> Idle/Cold for Ready inbox bucket
          if (
            prev &&
            (prev.state === "running" || prev.state === "migrating") &&
            (updated.state === "idle" || updated.state === "cold") &&
            !updated.archived_at_ms
          ) {
            if (activeSessionIdRef.current !== updated.session_id || document.visibilityState !== "visible") {
              setUnreadDoneIds((old) => {
                const next = new Set(old);
                next.add(updated.session_id);
                saveJsonSet("wisp-unread-done", next);
                return next;
              });
              fireOsNotification(
                `${updated.title} is ready`,
                updated.last_summary || `${updated.driver} finished on @${updated.owner_name}`,
                `done:${updated.session_id}`
              );
            }
            // Refresh diff when active session completes a turn
            if (activeSessionIdRef.current === updated.session_id) {
              refreshDiff(updated.session_id);
            }
          }

          if (updated.state === "running") {
            // Clear queued prompts once agent moves on or accepts follow-ups
            setUnreadDoneIds((old) => {
              if (!old.has(updated.session_id)) return old;
              const next = new Set(old);
              next.delete(updated.session_id);
              saveJsonSet("wisp-unread-done", next);
              return next;
            });
          }

          if (updated.pending_approvals > (prev?.pending_approvals || 0)) {
            refreshApprovals(updated.session_id);
            if (alertsRef.current.chime) playChime();
            fireOsNotification(
              `Approval needed · ${updated.title}`,
              `${updated.driver} on @${updated.owner_name} is waiting for your decision`,
              `appr:${updated.session_id}`
            );
          }

          setSessions((old) => {
            const next = new Map(old);
            next.set(updated.session_id, updated);
            return next;
          });
          break;
        }
        case "session_deleted": {
          setSessions((old) => {
            if (!old.has(msg.session_id)) return old;
            const next = new Map(old);
            next.delete(msg.session_id);
            return next;
          });
          if (activeSessionIdRef.current === msg.session_id) {
            setActiveSessionId(null);
          }
          break;
        }
        case "event": {
          const ev = msg.event;
          mergeEvents(ev.session_id, [ev]);
          if (ev.kind.type === "approval_requested") {
            refreshApprovals(ev.session_id);
            if (!seenApprovalsRef.current.has(ev.kind.approval_id)) {
              seenApprovalsRef.current.add(ev.kind.approval_id);
              if (alertsRef.current.chime) playChime();
              fireOsNotification(
                `Approval: ${ev.kind.tool}`,
                ev.kind.summary,
                `appr:${ev.kind.approval_id}`
              );
            }
          } else if (ev.kind.type === "approval_resolved") {
            refreshApprovals(ev.session_id);
          } else if (ev.kind.type === "prompt_accepted") {
            // Pop matching item from visual queue strip when accepted into timeline
            const acceptedText = ev.kind.text.trim();
            setQueuedPromptsBySession((prev) => {
              const list = prev.get(ev.session_id);
              if (!list || list.length === 0) return prev;
              const idx = list.findIndex((q) => q.text.trim() === acceptedText);
              if (idx === -1) return prev;
              const next = new Map(prev);
              next.set(
                ev.session_id,
                list.filter((_, i) => i !== idx)
              );
              return next;
            });
          } else if (ev.kind.type === "turn_completed") {
            setQueuedPromptsBySession((prev) => {
              if (!prev.has(ev.session_id)) return prev;
              const next = new Map(prev);
              next.delete(ev.session_id);
              return next;
            });
          }
          break;
        }
        case "peer_updated": {
          setPeers((old) => {
            const next = new Map(old);
            next.set(msg.peer.endpoint_id, msg.peer);
            return next;
          });
          break;
        }
        case "drivers_updated": {
          setInfo((prev) => (prev ? { ...prev, drivers: msg.drivers } : prev));
          refreshPeers();
          break;
        }
        case "settings_updated": {
          setSettings(msg.settings);
          setInfo((prev) => (prev ? { ...prev, settings: msg.settings } : prev));
          break;
        }
        case "client_paired": {
          refreshAuth();
          showToast(`Paired ${msg.client.label}`);
          break;
        }
        case "lan_peer_discovered": {
          setLanPeers((prev) => {
            const filtered = prev.filter((p) => p.endpoint_id !== msg.peer.endpoint_id);
            return [...filtered, msg.peer];
          });
          break;
        }
        case "lan_pair_requested": {
          setLanPendingRequests((prev) => {
            const filtered = prev.filter((r) => r.request_id !== msg.request.request_id);
            return [...filtered, msg.request];
          });
          if (msg.request.direction === "incoming") {
            showToast(`@${msg.request.remote_name} wants to pair · code ${msg.request.sas_code}`);
          }
          break;
        }
        case "lan_pair_resolved": {
          setLanPendingRequests((prev) => prev.filter((r) => r.request_id !== msg.request_id));
          if (msg.approved) {
            refreshPeers();
            refreshLanPeers();
            reloadControlPlane().catch(() => {});
            if (msg.peer_label) showToast(`Paired with @${msg.peer_label}`);
          }
          break;
        }
        default:
          break;
      }
    };
  }, [
    authRequired,
    fireOsNotification,
    mergeEvents,
    playChime,
    refreshApprovals,
    refreshAuth,
    refreshDiff,
    refreshLanPeers,
    refreshPeers,
    reloadControlPlane,
    showToast,
  ]);

  useEffect(() => {
    reloadControlPlane()
      .then(() => connectWs())
      .catch(() => {});
    return () => {
      if (wsRetryRef.current) window.clearTimeout(wsRetryRef.current);
      if (wsRef.current) {
        try {
          wsRef.current.close();
        } catch {
          // ignore
        }
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const sortedPeers = useMemo(() => sortPeers(peers.values()), [peers]);

  const getPeerDrivers = useCallback(
    (nodeId?: string | null): DriverDescriptor[] => {
      if (nodeId) {
        const p = peers.get(nodeId);
        if (p?.drivers && p.drivers.length > 0) return p.drivers;
      }
      return info?.drivers || [];
    },
    [info, peers]
  );

  const spawnSession = useCallback(
    async (req: {
      node_id?: string | null;
      title?: string | null;
      driver: string;
      model?: string | null;
      effort?: string | null;
      permission_mode?: string | null;
      workspace: { path: string; repo_url?: string | null };
      initial_prompt?: string | null;
      isolate_worktree?: boolean;
      branch?: string | null;
      parent_session_id?: string | null;
    }) => {
      const created = await api<SessionSummary>("/api/sessions", {
        method: "POST",
        body: JSON.stringify({
          node_id: req.node_id || null,
          title: req.title || null,
          driver: req.driver,
          model: req.model || null,
          effort: req.effort || null,
          permission_mode: req.permission_mode ?? settings.default_permission_mode,
          workspace: req.workspace,
          initial_prompt: req.initial_prompt || null,
          isolate_worktree: req.isolate_worktree ?? settings.default_worktree,
          branch: req.branch || null,
          parent_session_id: req.parent_session_id || null,
        }),
      });
      recordRecentFolder(req.workspace.path);
      setSessions((old) => {
        const next = new Map(old);
        next.set(created.session_id, created);
        return next;
      });
      await selectSession(created.session_id);
      return created;
    },
    [selectSession, settings.default_permission_mode, settings.default_worktree]
  );

  const sendPrompt = useCallback(
    async (sessionId: string, text: string, modeOverride?: PromptMode) => {
      const mode = modeOverride || promptMode;
      const targetSession = sessionsRef.current.get(sessionId);
      const isQueued = Boolean(targetSession?.state === "running" && mode === "follow_up");
      const qId = `q_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      if (isQueued) {
        setQueuedPromptsBySession((prev) => {
          const next = new Map(prev);
          const list = next.get(sessionId) || [];
          next.set(sessionId, [...list, { id: qId, text, createdAtMs: Date.now() }]);
          return next;
        });
      }
      try {
        await api(`/api/sessions/${encodeURIComponent(sessionId)}/prompt`, {
          method: "POST",
          body: JSON.stringify({ text, mode }),
        });
      } catch (err) {
        if (isQueued) {
          setQueuedPromptsBySession((prev) => {
            const next = new Map(prev);
            next.set(
              sessionId,
              (next.get(sessionId) || []).filter((q) => q.id !== qId)
            );
            return next;
          });
        }
        throw err;
      }
    },
    [promptMode]
  );

  const removeQueuedPrompt = useCallback((sessionId: string, id: string) => {
    setQueuedPromptsBySession((prev) => {
      const list = prev.get(sessionId);
      if (!list) return prev;
      const next = new Map(prev);
      next.set(
        sessionId,
        list.filter((q) => q.id !== id)
      );
      return next;
    });
  }, []);

  const steerQueuedPromptNow = useCallback(
    async (sessionId: string, id: string) => {
      const item = (queuedPromptsBySession.get(sessionId) || []).find((q) => q.id === id);
      if (!item) return;
      removeQueuedPrompt(sessionId, id);
      try {
        await api(`/api/sessions/${encodeURIComponent(sessionId)}/prompt`, {
          method: "POST",
          body: JSON.stringify({ text: item.text, mode: "steer" }),
        });
        showToast("Steered agent with queued message");
      } catch (err) {
        showToast(`Steer failed: ${(err as Error).message}`);
      }
    },
    [queuedPromptsBySession, removeQueuedPrompt, showToast]
  );

  const interruptSession = useCallback(
    async (sessionId: string) => {
      await api(`/api/sessions/${encodeURIComponent(sessionId)}/interrupt`, { method: "POST" });
      showToast("Stop requested");
    },
    [showToast]
  );

  const hibernateSession = useCallback(
    async (sessionId: string) => {
      const updated = await api<SessionSummary>(
        `/api/sessions/${encodeURIComponent(sessionId)}/hibernate`,
        { method: "POST" }
      );
      setSessions((old) => {
        const next = new Map(old);
        next.set(updated.session_id, updated);
        return next;
      });
      showToast("Session paused");
    },
    [showToast]
  );

  const archiveSession = useCallback(
    async (sessionId: string, archived: boolean) => {
      const updated = await api<SessionSummary>(
        `/api/sessions/${encodeURIComponent(sessionId)}/archive`,
        {
          method: "POST",
          body: JSON.stringify({ archived }),
        }
      );
      setSessions((old) => {
        const next = new Map(old);
        next.set(updated.session_id, updated);
        return next;
      });
      if (archived) {
        markSessionSeen(sessionId);
        if (activeSessionIdRef.current === sessionId) {
          // Smoothly advance to next unread Ready or Needs You session, or back to launcher
          const candidates = Array.from(sessionsRef.current.values())
            .filter((s) => s.session_id !== sessionId && !s.archived_at_ms && !s.parent_session_id)
            .sort((a, b) => b.updated_at_ms - a.updated_at_ms);
          setActiveSessionId(candidates[0]?.session_id || null);
        }
        showToast(`Archived "${updated.title}"`, {
          label: "Undo",
          onClick: () => {
            archiveSession(sessionId, false).catch(() => {});
          },
        });
      } else {
        showToast(`Restored "${updated.title}"`);
      }
    },
    [markSessionSeen, showToast]
  );

  const deleteSession = useCallback(
    async (sessionId: string) => {
      await api(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" });
      setSessions((old) => {
        const next = new Map(old);
        next.delete(sessionId);
        return next;
      });
      if (activeSessionIdRef.current === sessionId) {
        setActiveSessionId(null);
      }
      showToast("Session deleted");
    },
    [showToast]
  );

  const renameSession = useCallback(
    async (sessionId: string, title: string) => {
      const updated = await api<SessionSummary>(`/api/sessions/${encodeURIComponent(sessionId)}`, {
        method: "PATCH",
        body: JSON.stringify({ title }),
      });
      setSessions((old) => {
        const next = new Map(old);
        next.set(updated.session_id, updated);
        return next;
      });
      showToast(`Renamed to "${updated.title}"`);
    },
    [showToast]
  );

  const updateSessionConfig = useCallback(
    async (
      sessionId: string,
      patch: { model?: string | null; effort?: string | null; permission_mode?: string | null }
    ) => {
      const updated = await api<SessionSummary>(
        `/api/sessions/${encodeURIComponent(sessionId)}/config`,
        {
          method: "PATCH",
          body: JSON.stringify(patch),
        }
      );
      setSessions((old) => {
        const next = new Map(old);
        next.set(updated.session_id, updated);
        return next;
      });
      showToast("Session settings updated");
    },
    [showToast]
  );

  const updateGlobalSettings = useCallback(
    async (patch: Partial<UserSettings>) => {
      const saved = await api<UserSettings>("/api/settings", {
        method: "PATCH",
        body: JSON.stringify(patch),
      });
      setSettings(saved);
      setInfo((prev) => (prev ? { ...prev, settings: saved } : prev));
      showToast("Default settings saved");
    },
    [showToast]
  );

  const resolveApproval = useCallback(
    async (sessionId: string, approvalId: string, decision: ApprovalDecision) => {
      await api(
        `/api/sessions/${encodeURIComponent(sessionId)}/approvals/${encodeURIComponent(approvalId)}`,
        {
          method: "POST",
          body: JSON.stringify({ decision }),
        }
      );
      await refreshApprovals(sessionId);
    },
    [refreshApprovals]
  );

  const openInEditor = useCallback(
    async (sessionId: string, editor?: string) => {
      try {
        const res = await api<{ editor: string }>(
          `/api/sessions/${encodeURIComponent(sessionId)}/open-editor`,
          {
            method: "POST",
            body: JSON.stringify(editor ? { editor } : {}),
          }
        );
        showToast(`Opened in ${res.editor}`);
      } catch (err) {
        showToast(`Open in editor failed: ${(err as Error).message}`);
      }
    },
    [showToast]
  );

  const approveLanPair = useCallback(
    async (requestId: string) => {
      try {
        const peer = await api<PeerInfo>(`/api/lan/pair/${encodeURIComponent(requestId)}/approve`, {
          method: "POST",
        });
        setLanPendingRequests((prev) => prev.filter((r) => r.request_id !== requestId));
        await Promise.all([refreshPeers(), refreshLanPeers(), reloadControlPlane()]);
        showToast(`Paired with @${peer.label}`);
      } catch (err) {
        showToast(`Approve failed: ${(err as Error).message}`);
      }
    },
    [refreshLanPeers, refreshPeers, reloadControlPlane, showToast]
  );

  const declineLanPair = useCallback(async (requestId: string) => {
    try {
      await api(`/api/lan/pair/${encodeURIComponent(requestId)}/decline`, { method: "POST" });
    } catch {
      // ignore
    }
    setLanPendingRequests((prev) => prev.filter((r) => r.request_id !== requestId));
  }, []);

  const loginWithToken = useCallback(
    async (token: string) => {
      const status = await api<RemoteAuthStatus>("/api/auth/login", {
        method: "POST",
        body: JSON.stringify({ token }),
      });
      setAuth(status);
      setAuthRequired(false);
      await reloadControlPlane();
      connectWs();
    },
    [connectWs, reloadControlPlane]
  );

  const logoutRemote = useCallback(async () => {
    await api("/api/auth/logout", { method: "POST" }).catch(() => {});
    await refreshAuth();
  }, [refreshAuth]);

  const setSessionDraft = useCallback((sessionId: string, text: string) => {
    setDraftsBySession((prev) => {
      const next = new Map(prev);
      if (text) next.set(sessionId, text);
      else next.delete(sessionId);
      return next;
    });
  }, []);

  const addComposerComment = useCallback(
    (c: Omit<InlineDiffComment, "id">) => {
      const id = `cmt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      setComposerComments((prev) => [...prev, { ...c, id }]);
      showToast(`Added comment on ${c.file.split("/").pop()}:${c.line}`);
    },
    [showToast]
  );

  const removeComposerComment = useCallback((id: string) => {
    setComposerComments((prev) => prev.filter((c) => c.id !== id));
  }, []);

  const addComposerImage = useCallback((img: Omit<PastedImage, "id">) => {
    const id = `img_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    setComposerImages((prev) => [...prev, { ...img, id }]);
  }, []);

  const removeComposerImage = useCallback((id: string) => {
    setComposerImages((prev) => prev.filter((img) => img.id !== id));
  }, []);

  const activeSession = activeSessionId ? sessions.get(activeSessionId) || null : null;

  const value: StoreContextValue = {
    info,
    settings,
    auth,
    authRequired,
    peers,
    sortedPeers,
    sessions,
    sessionsLoaded,
    eventsBySession,
    approvalsBySession,
    tunnels,
    lanPeers,
    lanPendingRequests,
    driverUpdates,
    driverUpdatesLoading,
    diffBySession,
    diffLoading,
    wsConnected,
    wsEverOpened,
    activeSessionId,
    activeSession,
    unreadDoneIds,
    viewMode,
    setViewMode,
    filterQuery,
    setFilterQuery,
    filterRepo,
    setFilterRepo,
    filterMachine,
    setFilterMachine,
    sidebarCollapsed,
    setSidebarCollapsed,
    theme,
    toggleTheme,
    nowMs,
    alertsEnabled,
    chimeEnabled,
    setAlertsEnabled,
    setChimeEnabled,
    playChime,
    workbenchOpen,
    workbenchTab,
    workbenchWidth,
    setWorkbenchWidth,
    workbenchPinned,
    setWorkbenchPinned,
    inspectTarget,
    openWorkbench,
    toggleWorkbenchTab,
    closeWorkbench,
    diffScope,
    setDiffScope,
    diffViewMode,
    setDiffViewMode,
    diffWrap,
    setDiffWrap,
    diffReviewedFiles,
    toggleFileReviewed,
    diffFocusFile,
    setDiffFocusFile,
    promptMode,
    setPromptMode,
    draftsBySession,
    setSessionDraft,
    queuedPromptsBySession,
    removeQueuedPrompt,
    steerQueuedPromptNow,
    composerComments,
    addComposerComment,
    removeComposerComment,
    composerImages,
    addComposerImage,
    removeComposerImage,
    routeTarget,
    routeKind,
    routeAttachWs,
    setRouteTarget,
    setRouteKind,
    setRouteAttachWs,
    threadSearchOpen,
    threadSearchQuery,
    setThreadSearchOpen,
    setThreadSearchQuery,
    paletteOpen,
    setPaletteOpen,
    connectModal,
    setConnectModal,
    activeModal,
    setActiveModal,
    mobileNewSheetOpen,
    setMobileNewSheetOpen,
    toast,
    showToast,
    dismissToast,
    selectSession,
    getPeerDrivers,
    spawnSession,
    sendPrompt,
    interruptSession,
    hibernateSession,
    archiveSession,
    deleteSession,
    renameSession,
    updateSessionConfig,
    updateGlobalSettings,
    resolveApproval,
    openInEditor,
    refreshDiff,
    refreshPeers,
    refreshLanPeers,
    refreshAuth,
    refreshTunnels,
    refreshDrivers,
    checkDriverUpdates,
    approveLanPair,
    declineLanPair,
    loginWithToken,
    logoutRemote,
    reloadControlPlane,
  };

  return <StoreContext.Provider value={value}>{children}</StoreContext.Provider>;
}

export function useStore(): StoreContextValue {
  const ctx = useContext(StoreContext);
  if (!ctx) throw new Error("useStore must be used inside StoreProvider");
  return ctx;
}
