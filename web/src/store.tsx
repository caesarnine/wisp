import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { reviewLabel } from "./work/model";
import { peerHostsSessions, recordRecentFolder, sortPeers } from "./api";
import { getTransport, initTransport, type PairedIrohNode, type SpawnSessionRequest, type WispTransport } from "./transport";
import type {
  ApprovalDecision,
  BlobAttachment,
  DiscoveredLanPeer,
  DriverDescriptor,
  EventRecord,
  InlineDiffComment,
  InspectTarget,
  NodeInfo,
  DraftFile,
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
  | { kind: "archive"; sessionId: string; terminals: string[] }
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
  // Transport & Control plane
  transport: WispTransport;
  transportReady: boolean;
  irohPairedNodes: PairedIrohNode[];
  info: NodeInfo | null;
  settings: UserSettings;
  auth: RemoteAuthStatus | null;
  authRequired: boolean;
  peers: Map<string, PeerInfo>;
  sortedPeers: PeerInfo[];
  hostPeers: PeerInfo[];
  clientPeers: PeerInfo[];
  sessions: Map<string, SessionSummary>;
  sessionsLoaded: boolean;
  eventsBySession: Map<string, EventRecord[]>;
  toolDeltasBySession: Map<string, Map<string, string>>;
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
  chatHome: boolean;
  activeSessionId: string | null;
  activeSession: SessionSummary | null;
  unreadDoneIds: Set<string>;
  viewMode: "status" | "machine" | "project";
  setViewMode: (m: "status" | "machine" | "project") => void;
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
  setSessionDraft: (sessionId: string, text: string, expected?: string) => void;
  queuedPromptsBySession: Map<string, QueuedPromptItem[]>;
  removeQueuedPrompt: (sessionId: string, id: string) => void;
  steerQueuedPromptNow: (sessionId: string, id: string) => Promise<void>;
  composerComments: InlineDiffComment[];
  addComposerComment: (c: Omit<InlineDiffComment, "id">) => void;
  removeComposerComment: (id: string) => void;
  composerFiles: DraftFile[];
  addComposerFiles: (files: File[]) => void;
  removeComposerFile: (id: string) => void;
  moveComposerFiles: (files: DraftFile[], destination?: string, source?: string) => void;
  draftError: string;
  setDraftError: (value: string, sessionId?: string) => void;
  sendingDraft: boolean;
  setSendingDraft: (value: boolean, sessionId?: string) => void;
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
  showToast: (message: string, action?: ToastItem["action"]) => void;
  dismissToast: () => void;

  // Actions
  selectSession: (sessionId: string | null, chatHome?: boolean) => Promise<void>;
  getPeerDrivers: (nodeId?: string | null) => DriverDescriptor[];
  spawnSession: (req: SpawnSessionRequest, destination?: "workspace" | "home" | "background") => Promise<SessionSummary>;
  sendPrompt: (
    sessionId: string,
    text: string,
    mode?: PromptMode,
    attachments?: BlobAttachment[]
  ) => Promise<void>;
  compactSession: (sessionId: string, instructions?: string | null) => Promise<void>;
  interruptSession: (sessionId: string) => Promise<void>;
  hibernateSession: (sessionId: string) => Promise<void>;
  archiveSession: (sessionId: string, archived: boolean, confirmed?: boolean) => Promise<void>;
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
  revokePeer: (endpointId: string, label?: string) => Promise<void>;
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

const MAX_TOOL_DELTA_CHARS = 16_000;

// Capture the session key in each setter, including callbacks that finish after navigation.
function useSessionValue<T>(key: string | null, initial: T) {
  const [values, setValues] = useState(new Map<string | null, T>());
  const set = useCallback(
    (update: React.SetStateAction<T>, target = key) => {
      setValues((old) => {
        const value =
          typeof update === "function" ? (update as (previous: T) => T)(old.get(target) ?? initial) : update;
        return new Map(old).set(target, value);
      });
    },
    [key],
  );
  return [values.get(key) ?? initial, set] as const;
}

export function StoreProvider({ children }: { children: React.ReactNode }) {
  const [transport, setTransport] = useState<WispTransport>(() => getTransport());
  const [transportReady, setTransportReady] = useState(false);
  const [irohPairedNodes, setIrohPairedNodes] = useState<PairedIrohNode[]>([]);
  const transportRef = useRef<WispTransport>(transport);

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
  const [toolDeltasBySession, setToolDeltasBySession] = useState<Map<string, Map<string, string>>>(
    () => new Map()
  );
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

  // Preserve an explicitly opened workspace on refresh, while fresh tabs
  // and newly paired devices start in the main conversation.
  const [chatHome, setChatHome] = useState(() => {
    try {
      return sessionStorage.getItem("wisp-surface") !== "workspace";
    } catch {
      return true;
    }
  });
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [unreadDoneIds, setUnreadDoneIds] = useState<Set<string>>(() => loadJsonSet("wisp-unread-done"));
  const [viewMode, setViewModeState] = useState<"status" | "machine" | "project">(() =>
    localStorage.getItem("wisp-view-mode") === "machine" ? "machine" : localStorage.getItem("wisp-view-mode") === "project" ? "project" : "status"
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
  const [composerComments, setComposerComments] = useSessionValue<InlineDiffComment[]>(activeSessionId, []);
  const [composerFiles, setComposerFiles] = useSessionValue<DraftFile[]>(activeSessionId, []);
  const [draftError, setDraftError] = useSessionValue(activeSessionId, "");
  const [sendingDraft, setSendingDraft] = useSessionValue(activeSessionId, false);
  const [routeTarget, setTarget] = useSessionValue<RouteTarget | null>(activeSessionId, null);
  const [routeKind, setRouteKind] = useSessionValue<"direct" | "envelope">(activeSessionId, "direct");
  const [routeAttachWs, setRouteAttachWs] = useSessionValue(activeSessionId, false);
  const setRouteTarget = useCallback((target: RouteTarget | null) => {
    setTarget(target);
    setDraftError("");
    setRouteKind("direct");
    setRouteAttachWs(false);
  }, [setTarget, setRouteKind, setRouteAttachWs, setDraftError]);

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
  const eventsDisconnectRef = useRef<(() => void) | null>(null);
  const activeSessionIdRef = useRef<string | null>(null);
  const sessionsRef = useRef<Map<string, SessionSummary>>(sessions);
  const lastSeenSeqRef = useRef<Map<string, number>>(loadLastSeenSeq());
  const seenApprovalsRef = useRef<Set<string>>(new Set());
  const alertsRef = useRef({ enabled: alertsEnabled, chime: chimeEnabled });
  const workbenchPinnedRef = useRef(workbenchPinned);

  useEffect(() => {
    transportRef.current = transport;
  }, [transport]);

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

  const showToast = useCallback((message: string, action?: ToastItem["action"]) => {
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

  const fireOsNotification = useCallback((title: string, body: string, tag: string, onClick?: () => void) => {
    if (!alertsRef.current.enabled) return;
    if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
    if (document.visibilityState === "visible" && document.hasFocus()) return;
    try {
      const n = new Notification(title, { body, tag, icon: "/icon.svg" });
      n.onclick = () => {
        window.focus();
        n.close();
        onClick?.();
      };
    } catch {
      // ignore
    }
  }, []);

  const setViewMode = useCallback((m: "status" | "machine" | "project") => {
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

    // Route ephemeral ToolCallDelta (seq === 0) into live delta buffers; persist seq > 0 in eventsBySession
    const durable: EventRecord[] = [];
    const deltas: Array<{ callId: string; chunk: string; replace: boolean }> = [];
    const completedCalls: string[] = [];

    for (const ev of incoming) {
      if (ev.session_id !== sessionId) continue;
      if (ev.kind.type === "tool_call_delta") {
        deltas.push({
          callId: ev.kind.call_id,
          chunk: ev.kind.chunk,
          replace: Boolean(ev.kind.replace),
        });
        continue;
      }
      if (ev.kind.type === "tool_call_output") {
        completedCalls.push(ev.kind.call_id);
      }
      if (ev.seq > 0) {
        durable.push(ev);
      }
    }

    if (deltas.length > 0 || completedCalls.length > 0) {
      setToolDeltasBySession((prev) => {
        const curMap = prev.get(sessionId);
        let nextMap: Map<string, string> | undefined;
        const getOrClone = (): Map<string, string> => {
          if (!nextMap) nextMap = new Map(curMap || []);
          return nextMap;
        };
        for (const d of deltas) {
          const m = getOrClone();
          const prevTxt = d.replace ? "" : m.get(d.callId) || "";
          const combined = prevTxt + d.chunk;
          m.set(
            d.callId,
            combined.length > MAX_TOOL_DELTA_CHARS
              ? combined.slice(combined.length - MAX_TOOL_DELTA_CHARS)
              : combined
          );
        }
        for (const cid of completedCalls) {
          const active = nextMap ?? curMap;
          if (active?.has(cid)) {
            getOrClone().delete(cid);
          }
        }
        if (!nextMap) return prev;
        const out = new Map(prev);
        out.set(sessionId, nextMap);
        return out;
      });
    }

    if (durable.length === 0) return;
    setEventsBySession((prev) => {
      const existing = prev.get(sessionId) || [];
      const bySeq = new Map<number, EventRecord>();
      for (const ev of existing) bySeq.set(ev.seq, ev);
      let changed = false;
      for (const ev of durable) {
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

  const approvalLoads = useRef(new Map<string, number>());
  const refreshApprovals = useCallback(async (sessionId: string) => {
    const version = (approvalLoads.current.get(sessionId) ?? 0) + 1;
    approvalLoads.current.set(sessionId, version);
    try {
      const list = await transportRef.current.listApprovals(sessionId);
      if (approvalLoads.current.get(sessionId) !== version) return;
      setApprovalsBySession((prev) => {
        const next = new Map(prev);
        next.set(sessionId, Array.isArray(list) ? list : []);
        return next;
      });
    } catch {
      // ignore
    }
  }, []);

  const diffLoads = useRef(new Map<string, number>());
  const refreshDiff = useCallback(
    async (sessionId: string, scopeOverride?: "working" | "branch") => {
      const sc = scopeOverride || diffScope;
      const version = (diffLoads.current.get(sessionId) ?? 0) + 1;
      diffLoads.current.set(sessionId, version);
      if (activeSessionIdRef.current === sessionId) setDiffLoading(true);
      try {
        const res = await transportRef.current.getDiff(sessionId, sc);
        if (diffLoads.current.get(sessionId) !== version) return null;
        setDiffBySession((prev) => {
          const next = new Map(prev);
          next.set(sessionId, res);
          return next;
        });
        return res;
      } catch {
        return null;
      } finally {
        if (activeSessionIdRef.current === sessionId && diffLoads.current.get(sessionId) === version) {
          setDiffLoading(false);
        }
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

  // Both transports already subscribe to all live events. Fetch only the
  // missing suffix once, including on reconnect, without a second WS replay.
  const historyRef = useRef(eventsBySession);
  useEffect(() => { historyRef.current = eventsBySession; }, [eventsBySession]);
  const catchUp = useCallback((id: string) => {
    let afterSeq = 0;
    for (const event of historyRef.current.get(id) ?? []) {
      if (event.seq !== afterSeq + 1) break;
      afterSeq = event.seq;
    }
    void transportRef.current.listEvents(id, afterSeq)
      .then(items => mergeEvents(id, items))
      .catch(() => {});
  }, [mergeEvents]);

  const selectSession = useCallback(
    async (sessionId: string | null, home = false) => {
      setChatHome(home);
      try {
        sessionStorage.setItem("wisp-surface", home ? "chat" : "workspace");
      } catch {
        // Navigation still works when browser storage is disabled.
      }
      const prevId = activeSessionIdRef.current;
      if (prevId && prevId !== sessionId) {
        markSessionSeen(prevId);
      }

      activeSessionIdRef.current = sessionId;
      setActiveSessionId(sessionId);
      setPromptMode("follow_up");
      setDiffFocusFile(null);
      setThreadSearchOpen(false);
      setThreadSearchQuery("");

      if (!sessionId) {
        setInspectTarget(null);
        return;
      }

      setInspectTarget(null);
      if (workbenchTab === "inspect") {
        setWorkbenchTab("diff");
      }

      catchUp(sessionId);
      refreshApprovals(sessionId);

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
    [catchUp, markSessionSeen, refreshApprovals, refreshDiff, workbenchOpen, workbenchTab]
  );

  const refreshPeers = useCallback(async () => {
    try {
      const list = await transportRef.current.listPeers();
      setPeers(() => {
        const m = new Map<string, PeerInfo>();
        for (const p of list || []) m.set(p.endpoint_id, p);
        return m;
      });
    } catch {
      // non-fatal
    }
  }, []);

  const revokePeer = useCallback(
    async (endpointId: string, label?: string) => {
      await transportRef.current.revokePeer(endpointId);
      setPeers((prev) => {
        if (!prev.has(endpointId)) return prev;
        const next = new Map(prev);
        next.delete(endpointId);
        return next;
      });
      showToast(`Revoked ${label ? `@${label}` : endpointId.slice(0, 12)}`);
    },
    [showToast]
  );

  const refreshLanPeers = useCallback(async () => {
    try {
      const res = await transportRef.current.listLanPeers();
      setLanPeers(Array.isArray(res?.peers) ? res.peers : []);
      setLanPendingRequests(Array.isArray(res?.pending_requests) ? res.pending_requests : []);
    } catch {
      // non-fatal
    }
  }, []);

  const refreshAuth = useCallback(async () => {
    try {
      const status = await transportRef.current.getAuthStatus();
      setAuth(status);
      setAuthRequired(Boolean(status && !status.authenticated));
    } catch {
      // ignore
    }
  }, []);

  const refreshTunnels = useCallback(async () => {
    try {
      const list = await transportRef.current.listTunnels();
      setTunnels(Array.isArray(list) ? list : []);
    } catch {
      // ignore
    }
  }, []);

  const refreshDrivers = useCallback(
    async (nodeId?: string | null) => {
      try {
        const drivers = await transportRef.current.refreshDrivers(nodeId);
        if (!nodeId) {
          setInfo((prev) => (prev ? { ...prev, drivers } : prev));
        }
        await refreshPeers();
      } catch (err) {
        showToast(`Refresh failed: ${(err as Error).message}`);
      }
    },
    [refreshPeers, showToast]
  );

  const checkDriverUpdates = useCallback(async (force = false) => {
    setDriverUpdatesLoading(true);
    try {
      const list = await transportRef.current.checkDriverUpdates(force);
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
    const t = transportRef.current;
    const authRes = await t.getAuthStatus().catch(() => null);
    if (authRes) {
      setAuth(authRes);
      if (!authRes.authenticated) {
        setAuthRequired(true);
        return;
      }
      setAuthRequired(false);
    } else {
      setAuthRequired(false);
    }

    const before = sessionsRef.current;
    const [nodeInfo, peerList, sessionList, tunnelList] = await Promise.all([
      t.getInfo().catch(() => null),
      t.listPeers().catch(() => [] as PeerInfo[]),
      t.listSessions().catch(() => [] as SessionSummary[]),
      t.listTunnels().catch(() => [] as PortTunnelInfo[]),
    ]);

    if (nodeInfo) {
      setInfo(nodeInfo);
      if (nodeInfo.settings) setSettings(nodeInfo.settings);
    }
    setPeers(() => {
      const m = new Map<string, PeerInfo>();
      for (const p of peerList) m.set(p.endpoint_id, p);
      return m;
    });
    setSessions(old => {
      const m = new Map(sessionList.map(s => [s.session_id,s]));
      // Preserve events and deletions received while the snapshot was in flight.
      for (const [id, current] of old) {
        const incoming = m.get(id);
        if (before.get(id) !== current && (!incoming || current.generation > incoming.generation ||
          (current.generation === incoming.generation && current.last_seq >= incoming.last_seq))) m.set(id, current);
      }
      for (const id of before.keys()) if (!old.has(id)) m.delete(id);
      return m;
    });
    for (const s of sessionList) {
      if (s.pending_approvals || approvalLoads.current.has(s.session_id)) void refreshApprovals(s.session_id);
    }
    setSessionsLoaded(true);
    setTunnels(tunnelList);
    refreshLanPeers();
    checkDriverUpdates(false);
  }, [checkDriverUpdates, refreshLanPeers, refreshApprovals]);

  // Also demote unread Ready session on tab hide & catch up Iroh connections on foreground
  useEffect(() => {
    const onVisChange = () => {
      if (document.visibilityState === "hidden" && activeSessionIdRef.current) {
        markSessionSeen(activeSessionIdRef.current);
      } else if (document.visibilityState === "visible" && transportRef.current.mode === "iroh") {
        transportRef.current.iroh?.reconnectAll().catch(() => {});
        const sid = activeSessionIdRef.current;
        if (sid) {
          catchUp(sid);
          refreshApprovals(sid);
        }
      }
    };
    document.addEventListener("visibilitychange", onVisChange);
    return () => document.removeEventListener("visibilitychange", onVisChange);
  }, [markSessionSeen, catchUp, refreshApprovals]);

  const handleServerMessage = useCallback(
    (msg: WsServerMessage) => {
      switch (msg.type) {
        case "session_updated": {
          const updated = msg.session;
          const prev = sessionsRef.current.get(updated.session_id);
          if (prev && (updated.generation < prev.generation ||
            (updated.generation === prev.generation && updated.last_seq < prev.last_seq))) return;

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
            if (activeSessionIdRef.current === updated.session_id) {
              refreshDiff(updated.session_id);
            }
          }

          if (updated.state === "running") {
            setUnreadDoneIds((old) => {
              if (!old.has(updated.session_id)) return old;
              const next = new Set(old);
              next.delete(updated.session_id);
              saveJsonSet("wisp-unread-done", next);
              return next;
            });
          }

          if (updated.pending_approvals !== (prev?.pending_approvals || 0)) {
            refreshApprovals(updated.session_id);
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
              const owner = sessionsRef.current.get(ev.session_id);
              const id = ev.kind.approval_id;
              fireOsNotification(
                reviewLabel(ev.kind),
                owner ? owner.title + " · @" + owner.owner_name : "Open in Wisp",
                `appr:${id}`,
                () => window.dispatchEvent(new CustomEvent("wisp-review", { detail: id })),
              );
            }
          } else if (ev.kind.type === "approval_resolved") {
            refreshApprovals(ev.session_id);
          } else if (ev.kind.type === "prompt_accepted") {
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
        case "peer_removed": {
          setSessions(old => new Map([...old].filter(([,s]) => s.owner_node !== msg.endpoint_id)));
          setPeers((old) => {
            if (!old.has(msg.endpoint_id)) return old;
            const next = new Map(old);
            next.delete(msg.endpoint_id);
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
    },
    [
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
    ]
  );

  const connectedOnce = useRef(false);
  const connectEvents = useCallback(() => {
    eventsDisconnectRef.current?.();
    eventsDisconnectRef.current = transportRef.current.connectEvents({
      onOpen: () => {
        setWsConnected(true);
        setWsEverOpened(true);
        if (connectedOnce.current) void reloadControlPlane();
        connectedOnce.current = true;
        const sid = activeSessionIdRef.current;
        if (sid) {
          catchUp(sid);
          void refreshApprovals(sid);
        }
      },
      onClose: () => {
        setWsConnected(false);
      },
      onMessage: handleServerMessage,
    });
  }, [handleServerMessage, reloadControlPlane, refreshApprovals, catchUp]);

  useEffect(() => {
    let cancelled = false;
    let unsubIrohNodes: (() => void) | null = null;

    initTransport()
      .then(async (t) => {
        if (cancelled) return;
        transportRef.current = t;
        setTransport(t);
        setTransportReady(true);

        if (t.iroh) {
          setIrohPairedNodes(t.iroh.getPairedNodes());
          unsubIrohNodes = t.iroh.onPairedNodesChange((nodes) => {
            setIrohPairedNodes(nodes);
            if (nodes.length > 0) {
              reloadControlPlane().catch(() => {});
            }
          });
        }

        await reloadControlPlane().catch(() => {});
        if (!cancelled) connectEvents();
      })
      .catch((err) => {
        if (!cancelled) {
          setTransportReady(true);
          showToast(`Transport init failed: ${(err as Error).message}`);
        }
      });

    return () => {
      cancelled = true;
      unsubIrohNodes?.();
      eventsDisconnectRef.current?.();
      eventsDisconnectRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const sortedPeers = useMemo(() => sortPeers(peers.values()), [peers]);
  const hostPeers = useMemo(() => sortedPeers.filter((p) => peerHostsSessions(p)), [sortedPeers]);
  const clientPeers = useMemo(() => sortedPeers.filter((p) => !peerHostsSessions(p)), [sortedPeers]);

  const getPeerDrivers = useCallback(
    (nodeId?: string | null): DriverDescriptor[] => {
      if (nodeId) {
        const p = peers.get(nodeId);
        if (p?.drivers && p.drivers.length > 0) return p.drivers;
        if (nodeId !== info?.node_id) return [];
      }
      return info?.drivers || [];
    },
    [info, peers]
  );

  const spawnSession = useCallback(
    async (req: SpawnSessionRequest, destination: "workspace" | "home" | "background" = "workspace") => {
      const created = await transportRef.current.spawnSession({
        node_id: req.node_id || null,
        thread_id: req.thread_id,
        workspace_delta: req.workspace_delta,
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
      });
      recordRecentFolder(req.workspace.path);
      setSessions((old) => {
        const next = new Map(old);
        // A fast remote launch can fail or finish before its spawn RPC returns.
        const current = old.get(created.session_id);
        if (current && (current.generation > created.generation ||
          (current.generation === created.generation && current.last_seq > created.last_seq))) return old;
        next.set(created.session_id, created);
        return next;
      });
      if (destination !== "background") await selectSession(created.session_id, destination === "home");
      return created;
    },
    [selectSession, settings.default_permission_mode, settings.default_worktree]
  );

  const sendPrompt = useCallback(
    async (
      sessionId: string,
      text: string,
      modeOverride?: PromptMode,
      attachments?: BlobAttachment[]
    ) => {
      const mode = modeOverride || promptMode;
      const targetSession = sessionsRef.current.get(sessionId);
      const isQueued = Boolean(targetSession?.state === "running" && mode === "follow_up");
      const qId = `q_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      if (isQueued) {
        setQueuedPromptsBySession((prev) => {
          const next = new Map(prev);
          const list = next.get(sessionId) || [];
          next.set(sessionId, [...list, { id: qId, text, attachments, createdAtMs: Date.now() }]);
          return next;
        });
      }
      try {
        await transportRef.current.sendPrompt(sessionId, text, mode, attachments);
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

  const compactSession = useCallback(
    async (sessionId: string, instructions?: string | null) => {
      await transportRef.current.compactSession(sessionId, instructions);
      showToast("Compacting session context…");
    },
    [showToast]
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
      try {
        await transportRef.current.sendPrompt(sessionId, item.text, "steer", item.attachments);
        removeQueuedPrompt(sessionId, id);
        showToast("Steered agent with queued message");
      } catch (err) {
        showToast(`Steer failed: ${(err as Error).message}`);
      }
    },
    [queuedPromptsBySession, removeQueuedPrompt, showToast]
  );

  const interruptSession = useCallback(
    async (sessionId: string) => {
      await transportRef.current.interruptSession(sessionId);
      showToast("Stop requested");
    },
    [showToast]
  );

  const hibernateSession = useCallback(
    async (sessionId: string) => {
      const updated = await transportRef.current.hibernateSession(sessionId);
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
    async (sessionId: string, archived: boolean, confirmed = false) => {
      const session = sessionsRef.current.get(sessionId);
      if (archived && !confirmed && session) {
        // Undo can restore a session, but it cannot revive its processes.
        const result = await transportRef.current.work<{terminals: {running: boolean; name: string}[]}>(
          session.owner_node, { op: "terminal", command: { action: "list", session_id: sessionId } },
        ).catch(() => null);
        const running = result?.terminals?.filter(t => t.running).map(t => t.name);
        if (running?.length) {
          setActiveModal({ kind:"archive", sessionId, terminals:running });
          return;
        }
      }
      const updated = await transportRef.current.archiveSession(sessionId, archived).catch(err => {
        showToast((err as Error).message);
        return null;
      });
      if (!updated) return;
      setSessions((old) => {
        const next = new Map(old);
        next.set(updated.session_id, updated);
        return next;
      });
      if (archived) {
        markSessionSeen(sessionId);
        if (activeSessionIdRef.current === sessionId) {
          const candidates = Array.from(sessionsRef.current.values())
            .filter((s) => s.session_id !== sessionId && !s.archived_at_ms && !s.parent_session_id)
            .sort((a, b) => b.updated_at_ms - a.updated_at_ms);
          await selectSession(candidates[0]?.session_id || null);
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
    [markSessionSeen, showToast, selectSession]
  );

  const deleteSession = useCallback(
    async (sessionId: string) => {
      await transportRef.current.deleteSession(sessionId);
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
      const updated = await transportRef.current.renameSession(sessionId, title);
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
      const updated = await transportRef.current.updateSessionConfig(sessionId, patch);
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
      const saved = await transportRef.current.updateGlobalSettings(patch);
      setSettings(saved);
      setInfo((prev) => (prev ? { ...prev, settings: saved } : prev));
      showToast("Default settings saved");
    },
    [showToast]
  );

  const resolveApproval = useCallback(
    async (sessionId: string, approvalId: string, decision: ApprovalDecision) => {
      try {
        await transportRef.current.resolveApproval(sessionId, approvalId, decision);
      } finally {
        await refreshApprovals(sessionId);
      }
    },
    [refreshApprovals]
  );

  const openInEditor = useCallback(
    async (sessionId: string, editor?: string) => {
      try {
        const res = await transportRef.current.openInEditor(sessionId, editor);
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
        const peer = await transportRef.current.approveLanPair(requestId);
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
      await transportRef.current.declineLanPair(requestId);
    } catch {
      // ignore
    }
    setLanPendingRequests((prev) => prev.filter((r) => r.request_id !== requestId));
  }, []);

  const loginWithToken = useCallback(
    async (token: string) => {
      const status = await transportRef.current.loginWithToken(token);
      setAuth(status);
      setAuthRequired(false);
      await reloadControlPlane();
      connectEvents();
    },
    [connectEvents, reloadControlPlane]
  );

  const logoutRemote = useCallback(async () => {
    await transportRef.current.logoutRemote().catch(() => {});
    await refreshAuth();
  }, [refreshAuth]);

  const setSessionDraft = useCallback((sessionId: string, text: string, expected?: string) => {
    setDraftsBySession((prev) => {
      if (expected !== undefined && (prev.get(sessionId) || "") !== expected) return prev;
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
    [showToast, setComposerComments]
  );

  const removeComposerComment = useCallback((id: string) => {
    setComposerComments((prev) => prev.filter((c) => c.id !== id));
  }, [setComposerComments]);

  // A draft belongs to this session even when the user navigates away.
  // Keep File objects in memory. Nothing is uploaded until Send.
  const addComposerFiles = useCallback(
    (files: File[]) => {
      const accepted = files.filter((file) => file.size <= 15 * 1024 * 1024);
      const rejected = files.length - accepted.length;
      if (rejected)
        showToast(
          rejected === 1 ? "One file exceeds the 15 MB limit." : `${rejected} files exceed the 15 MB limit.`,
        );
      if (!accepted.length) return;
      const staged = accepted.map((file) => ({
        id: "file_" + crypto.getRandomValues(new Uint32Array(4)).join("-"),
        file,
      }));
      setComposerFiles((prev) => [...prev, ...staged]);
    },
    [setComposerFiles, showToast],
  );

  const removeComposerFile = useCallback(
    (id: string) => {
      setComposerFiles((prev) => prev.filter((entry) => entry.id !== id));
      setDraftError("");
    },
    [setComposerFiles, setDraftError],
  );

  // The first message has no session yet. Move only the captured files
  // to the chosen lead, including when a first send needs to be retried.
  const moveComposerFiles = useCallback(
    (files: DraftFile[], destination?: string, source?: string) => {
      if (!files.length) return;
      const ids = new Set(files.map((file) => file.id));
      setComposerFiles((prev) => prev.filter((entry) => !ids.has(entry.id)), source);
      if (destination) setComposerFiles((prev) => [...prev, ...files], destination);
    },
    [setComposerFiles],
  );

  const activeSession = activeSessionId ? sessions.get(activeSessionId) || null : null;

  const value: StoreContextValue = {
    transport,
    transportReady,
    irohPairedNodes,
    info,
    settings,
    auth,
    authRequired,
    peers,
    sortedPeers,
    hostPeers,
    clientPeers,
    sessions,
    sessionsLoaded,
    eventsBySession,
    toolDeltasBySession,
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
    chatHome,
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
    composerFiles,
    addComposerFiles,
    removeComposerFile,
    moveComposerFiles,
    draftError,
    setDraftError,
    sendingDraft,
    setSendingDraft,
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
    compactSession,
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
    revokePeer,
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
