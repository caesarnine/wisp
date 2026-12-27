import { notifyOnce } from "./utils/notices";
import { retainPendingResponses } from "./work/responses";
import { deviceState } from "./utils/storage";
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { peerHostsSessions, recordRecentFolder, sortPeers } from "./api";
import {
  getTransport,
  initTransport,
  IS_IROH_MODE,
  type PairedIrohNode,
  type SpawnSessionRequest,
  type WispTransport,
} from "./transport";
import type {
  ApprovalDecision,
  BlobAttachment,
  DiscoveredLanPeer,
  DriverDescriptor,
  EventRecord,
  InspectTarget,
  NodeInfo,
  PeerInfo,
  PendingApproval,
  PendingLanPairRequest,
  PortTunnelInfo,
  PromptMode,
  RemoteAuthStatus,
  SessionSummary,
  ToastItem,
  UserSettings,
  WorkbenchTab,
  WorkspaceDiffStatus,
  WsServerMessage,
} from "./types";

export type ActiveModal =
  | null
  | { kind: "drain"; sourceNodeId?: string }
  | { kind: "fork"; sessionId: string }
  | { kind: "rename"; sessionId: string }
  | { kind: "share"; sessionId: string }
  | { kind: "pr"; sessionId: string }
  | { kind: "custom_model"; sessionId: string }
  | { kind: "message"; fromSessionId: string; toSessionId?: string }
  | { kind: "shortcuts" };

export type ConnectModalState = null | { tab: "machines" | "agents" | "phone" };

interface StoreContextValue {
  // Transport & Control plane
  transport: WispTransport;
  transportReady: boolean;
  transportError: string | null;
  retryTransport: () => void;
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
  activeSessionId: string | null;
  activeSession: SessionSummary | null;
  unreadDoneIds: Set<string>;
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

  // Search, Modals, Toasts
  threadSearchOpen: boolean;
  threadSearchQuery: string;
  setThreadSearchOpen: (open: boolean) => void;
  setThreadSearchQuery: (q: string) => void;
  paletteOpen: boolean | "files";
  setPaletteOpen: (open: boolean | "files") => void;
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
  spawnSession: (req: SpawnSessionRequest) => Promise<SessionSummary>;
  sendPrompt: (
    sessionId: string,
    text: string,
    mode?: PromptMode,
    attachments?: BlobAttachment[]
  ) => Promise<void>;
  compactSession: (sessionId: string, instructions?: string | null) => Promise<void>;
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
  fireOsNotification: (
    title: string,
    body: string,
    tag: string,
    sid: string,
    link?: { assignment_id?: string; approval_id?: string },
    occurrence?: string
  ) => Promise<void>;
  reloadControlPlane: () => Promise<void>;
}

const StoreContext = createContext<StoreContextValue | null>(null);

function loadJsonSet(key: string): Set<string> {
  try {
    const raw = JSON.parse(deviceState.getItem(key) || "[]");
    return new Set(Array.isArray(raw) ? raw.filter((x) => typeof x === "string") : []);
  } catch {
    return new Set();
  }
}

function saveJsonSet(key: string, set: Set<string>) {
  try {
    deviceState.setItem(key, JSON.stringify(Array.from(set)));
  } catch {
    // ignore
  }
}

function loadLastSeenSeq(): Map<string, number> {
  const m = new Map<string, number>();
  try {
    const raw = JSON.parse(deviceState.getItem("wisp-last-seen-seq") || "{}");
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
    deviceState.setItem("wisp-last-seen-seq", JSON.stringify(obj));
  } catch {
    // ignore
  }
}

const MAX_TOOL_DELTA_CHARS = 16_000;

export function StoreProvider({ children }: { children: React.ReactNode }) {
  const [transport, setTransport] = useState<WispTransport>(() => getTransport());
  const [transportError, setTransportError] = useState<string | null>(null);
  const [initAttempt, setInitAttempt] = useState(0);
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
  useEffect(() => retainPendingResponses(approvalsBySession), [approvalsBySession]);
  const approvalsRef = useRef(approvalsBySession);
  approvalsRef.current = approvalsBySession;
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
  const [filterQuery, setFilterQuery] = useState("");
  const [filterRepo, setFilterRepo] = useState<string | null>(null);
  const [filterMachine, setFilterMachine] = useState<string | null>(null);
  const [sidebarCollapsed, setSidebarCollapsedState] = useState(
    () => deviceState.getItem("wisp-sidebar-collapsed") === "1"
  );
  const sidebarAutoCollapsedRef = useRef(false);

  const [theme, setTheme] = useState<"dark" | "light">(() => {
    const saved = deviceState.getItem("wisp-theme");
    if (saved === "light" || saved === "dark") return saved;
    return window.matchMedia?.("(prefers-color-scheme: light)").matches ? "light" : "dark";
  });

  const [alertsEnabled, setAlertsEnabledState] = useState(
    () =>
      deviceState.getItem("wisp-os-alerts") !== "0" &&
      typeof Notification !== "undefined" &&
      Notification.permission === "granted"
  );
  const [chimeEnabled, setChimeEnabledState] = useState(() => deviceState.getItem("wisp-chime") === "1");

  const [workbenchOpen, setWorkbenchOpen] = useState(false);
  const [workbenchTab, setWorkbenchTab] = useState<WorkbenchTab>("diff");
  const [workbenchWidth, setWorkbenchWidthState] = useState(
    () => Number(deviceState.getItem("wisp-workbench-width")) || 480
  );
  const [workbenchPinned, setWorkbenchPinned] = useState(false);
  const [inspectTarget, setInspectTarget] = useState<InspectTarget | null>(null);
  const [diffScope, setDiffScope] = useState<"working" | "branch">("working");
  const [diffViewMode, setDiffViewModeState] = useState<"unified" | "split">(() =>
    deviceState.getItem("wisp-diff-mode") === "split" ? "split" : "unified"
  );
  const [diffWrap, setDiffWrapState] = useState(() => deviceState.getItem("wisp-diff-wrap") !== "0");
  const [diffReviewedFiles, setDiffReviewedFiles] = useState<Set<string>>(() => new Set());
  const [diffFocusFile, setDiffFocusFile] = useState<string | null>(null);

  const [promptMode, setPromptMode] = useState<PromptMode>("follow_up");

  const [threadSearchOpen, setThreadSearchOpen] = useState(false);
  const [threadSearchQuery, setThreadSearchQuery] = useState("");
  const [paletteOpen, setPaletteOpen] = useState<boolean | "files">(false);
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
    deviceState.setItem("wisp-theme", theme);
    document
      .querySelector('meta[name="theme-color"]')
      ?.setAttribute("content", theme === "light" ? "#fefefe" : "#111416");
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
    const tick = () => {
      if (!document.hidden) setNowMs(Date.now());
    };
    const id = window.setInterval(tick, interval);
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", tick);
    };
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

  const fireOsNotification = useCallback(
    async (
      title: string,
      body: string,
      tag: string,
      sid: string,
      link?: { assignment_id?: string; approval_id?: string },
      occurrence = ""
    ) => {
      if (
        !alertsRef.current.enabled ||
        typeof Notification === "undefined" ||
        Notification.permission !== "granted"
      )
        return;
      if (!document.hidden && document.hasFocus()) return;
      const data = { session_id: sid, thread_id: sessionsRef.current.get(sid)?.thread_id, ...link };
      const options = { body, tag, icon: "/assets/wisp-192.png", data };
      await notifyOnce(JSON.stringify([sid, tag, occurrence]), async () => {
        if (!alertsRef.current.enabled || (!document.hidden && document.hasFocus())) return false;
        try {
          const sw = await navigator.serviceWorker?.getRegistration();
          if (sw?.active) {
            await sw.showNotification(title, options);
            return true;
          }
        } catch {
          /* Try a window notification on desktop. */
        }
        try {
          const n = new Notification(title, options);
          n.onclick = () => {
            window.focus();
            window.dispatchEvent(new CustomEvent("wisp-notification", { detail: data }));
            n.close();
          };
          return true;
        } catch {
          return false;
        }
      });
    },
    []
  );

  const setSidebarCollapsed = useCallback((c: boolean, manual = true) => {
    setSidebarCollapsedState(c);
    if (manual) {
      sidebarAutoCollapsedRef.current = false;
      deviceState.setItem("wisp-sidebar-collapsed", c ? "1" : "0");
    }
  }, []);

  const toggleTheme = useCallback(() => {
    setTheme((t) => (t === "dark" ? "light" : "dark"));
  }, []);

  const setAlertsEnabled = useCallback(
    async (v: boolean) => {
      if (v) {
        try {
          if (typeof Notification === "undefined")
            throw new Error("Notifications are unavailable here. Try installing Wisp on the home screen.");
          const permission =
            Notification.permission === "default"
              ? await Notification.requestPermission()
              : Notification.permission;
          if (permission !== "granted") throw new Error("Allow notifications for Wisp in browser settings.");
        } catch (err) {
          showToast((err as Error).message);
          return;
        }
      }
      setAlertsEnabledState(v);
      deviceState.setItem("wisp-os-alerts", v ? "1" : "0");
    },
    [showToast]
  );

  const setChimeEnabled = useCallback((v: boolean) => {
    setChimeEnabledState(v);
    deviceState.setItem("wisp-chime", v ? "1" : "0");
  }, []);

  const setWorkbenchWidth = useCallback((w: number) => {
    const clamped = Math.max(320, Math.min(820, Math.round(w)));
    setWorkbenchWidthState(clamped);
    deviceState.setItem("wisp-workbench-width", String(clamped));
  }, []);

  const setDiffViewMode = useCallback((m: "unified" | "split") => {
    setDiffViewModeState(m);
    deviceState.setItem("wisp-diff-mode", m);
  }, []);

  const setDiffWrap = useCallback((w: boolean) => {
    setDiffWrapState(w);
    deviceState.setItem("wisp-diff-wrap", w ? "1" : "0");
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
      // Most traffic is a contiguous append. A replay can overlap live
      // events or close an earlier gap, which needs the full merge below.
      const last = existing.at(-1)?.seq || 0;
      if (durable[0].seq > last && durable.every((ev, i) => !i || ev.seq > durable[i - 1].seq)) {
        return new Map(prev).set(sessionId, existing.concat(durable));
      }
      if (durable.length === 1 && last === durable[0].seq) return prev;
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
      if (approvalLoads.current.get(sessionId) !== version) return list;
      setApprovalsBySession((prev) => {
        const next = new Map(prev);
        next.set(sessionId, Array.isArray(list) ? list : []);
        return next;
      });
      return list;
    } catch {
      return undefined;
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
    },
    [sidebarCollapsed]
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
    async (sessionId: string | null) => {
      const prevId = activeSessionIdRef.current;
      if (prevId && prevId !== sessionId) {
        markSessionSeen(prevId);
      }

      activeSessionIdRef.current = sessionId;
      setActiveSessionId(sessionId);
      if (sessionId) setMobileNewSheetOpen(false);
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

    },
    [catchUp, markSessionSeen, refreshApprovals, workbenchTab]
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

  const controlVersion = useRef(0);
  // Retain a tiny baseline while asleep, without storing message content.
  // It lets a snapshot account for completions whose events were missed.
  const away = useRef(new Map<string, { seq: number; state: SessionSummary["state"] }>());
  const rememberPlace = useCallback((node?: string) => {
    for (const [id, s] of sessionsRef.current) {
      if ((!node || node === s.owner_node) && !away.current.has(id))
        away.current.set(id, { seq: s.last_seq, state: s.state });
    }
  }, []);
  const reloadControlPlane = useCallback(async () => {
    const request = ++controlVersion.current;
    const t = transportRef.current;
    if (IS_IROH_MODE && !t.iroh) return;
    const authRes = await t.getAuthStatus().catch(() => null);
    if (request !== controlVersion.current) return;
    if (authRes) {
      setAuth(authRes);
      if (!authRes.authenticated) {
        setAuthRequired(true);
        return;
      }
      setAuthRequired(false);
    }

    const before = sessionsRef.current;
    const [nodeInfo, peerList, sessionList, tunnelList] = await Promise.all([
      t.getInfo().catch(() => null),
      t.listPeers().catch(() => null),
      t.listSessions().catch(() => null),
      t.listTunnels().catch(() => null),
    ]);

    if (request !== controlVersion.current) return;
    if (nodeInfo) {
      setInfo(nodeInfo);
      if (nodeInfo.settings) setSettings(nodeInfo.settings);
    }
    if (peerList)
      setPeers(() => {
        const m = new Map<string, PeerInfo>();
        for (const p of peerList) m.set(p.endpoint_id, p);
        return m;
      });
    if (tunnelList) setTunnels(tunnelList);
    // A failed snapshot isn't a deletion. Keep in-flight sessions, views and
    // local drafts until an authenticated host gives an authoritative answer.
    if (!sessionList) return;
    const links = t.iroh?.getPairedNodes();
    const offline = new Set(links?.filter((n) => !n.connected).map((n) => n.endpoint_id));
    if (!document.hidden && away.current.size) {
      const updates: SessionSummary[] = [];
      const completed: string[] = [];
      for (const s of sessionList) {
        const previous = away.current.get(s.session_id);
        if (!previous || offline.has(s.owner_node)) continue;
        away.current.delete(s.session_id);
        if (s.archived_at_ms || (s.last_seq <= previous.seq && s.state === previous.state)) continue;
        updates.push(s);
        if (
          s.state === "idle" &&
          (previous.state === "running" || previous.state === "waiting_approval") &&
          (lastSeenSeqRef.current.get(s.session_id) ?? 0) < s.last_seq
        )
          completed.push(s.session_id);
      }
      if (completed.length)
        setUnreadDoneIds((old) => {
          const next = new Set([...old, ...completed]);
          saveJsonSet("wisp-unread-done", next);
          return next;
        });
      if (updates.length) {
        const waiting = updates.reduce((n, s) => n + s.pending_approvals, 0);
        const failures = updates.filter((s) => s.state === "failed").length;
        const counts = [
          updates.length + (updates.length === 1 ? " agent updated" : " agents updated"),
          waiting && waiting + " waiting",
          failures && failures + " failed",
        ].filter(Boolean);
        const first = updates.find((s) => s.pending_approvals || s.state === "failed") || updates[0];
        showToast("While away · " + counts.join(" · "), {
          label: "View",
          onClick: () => {
            setMobileNewSheetOpen(false);
            closeWorkbench();
            void selectSession(first.session_id);
          },
        });
      }
    }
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
      if (!offline.has(s.owner_node) && (s.pending_approvals || approvalsRef.current.get(s.session_id)?.length))
        void refreshApprovals(s.session_id);
    }
    setSessionsLoaded(true);
    refreshLanPeers();
    checkDriverUpdates(false);
  }, [checkDriverUpdates, refreshLanPeers, refreshApprovals, showToast, closeWorkbench, selectSession]);

  useEffect(() => {
    const onVisChange = () => {
      const t = transportRef.current;
      void t.iroh?.setVisible(!document.hidden).catch(() => {});
      const sid = activeSessionIdRef.current;
      if (document.hidden) {
        rememberPlace();
        if (sid) markSessionSeen(sid);
      } else {
        void reloadControlPlane();
        if (sid) {
          catchUp(sid);
          void refreshApprovals(sid);
        }
      }
    };
    document.addEventListener("visibilitychange", onVisChange);
    window.addEventListener("online", onVisChange);
    return () => {
      document.removeEventListener("visibilitychange", onVisChange);
      window.removeEventListener("online", onVisChange);
    };
  }, [markSessionSeen, catchUp, refreshApprovals, reloadControlPlane, rememberPlace]);

  const handleServerMessage = useCallback(
    (msg: WsServerMessage) => {
      switch (msg.type) {
        case "session_updated": {
          const updated = msg.session;
          if (msg.work_changed)
            window.dispatchEvent(new CustomEvent("wisp-work-changed", { detail: updated.owner_node }));
          const prev = sessionsRef.current.get(updated.session_id);
          if (
            prev &&
            (updated.generation < prev.generation ||
              (updated.generation === prev.generation && updated.last_seq < prev.last_seq))
          )
            return;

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
              // Notify from the reconciled Inbox so an escalated blocker
              // is not followed by a generic completion for every parent.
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
              if (seenApprovalsRef.current.size > 2048)
                seenApprovalsRef.current.delete(seenApprovalsRef.current.values().next().value!);
              if (alertsRef.current.chime) playChime();
              void fireOsNotification(
                "Decision needed",
                "Review the request in Wisp.",
                `appr:${ev.kind.approval_id}`,
                ev.session_id,
                { approval_id: ev.kind.approval_id }
              );
            }
          } else if (ev.kind.type === "approval_resolved") {
            refreshApprovals(ev.session_id);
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
        if (connectedOnce.current && !transportRef.current.iroh) void reloadControlPlane();
        connectedOnce.current = true;
        const sid = activeSessionIdRef.current;
        if (sid) {
          catchUp(sid);
          void refreshApprovals(sid);
        }
      },
      onClose: () => {
        rememberPlace();
        setWsConnected(false);
      },
      onMessage: handleServerMessage,
    });
  }, [handleServerMessage, reloadControlPlane, refreshApprovals, catchUp]);

  useEffect(() => {
    let cancelled = false;
    let unsubIrohNodes: (() => void) | null = null;

    setTransportError(null);
    initTransport()
      .then(async (t) => {
        if (cancelled) return;
        transportRef.current = t;
        setTransport(t);
        setTransportReady(true);

        if (t.iroh) {
          let previous = t.iroh.getPairedNodes();
          unsubIrohNodes = t.iroh.onPairedNodesChange((nodes) => {
            setIrohPairedNodes(nodes);
            const prior = new Map(previous.map((n) => [n.endpoint_id, n.connected]));
            previous = nodes;
            if (nodes.length === prior.size && nodes.every((n) => prior.get(n.endpoint_id) === n.connected)) return;
            for (const node of nodes) {
              if (!node.connected && prior.get(node.endpoint_id)) rememberPlace(node.endpoint_id);
              if (node.connected && prior.get(node.endpoint_id) === false) {
                const sid = activeSessionIdRef.current;
                if (sid && sessionsRef.current.get(sid)?.owner_node === node.endpoint_id) catchUp(sid);
              }
            }
            void reloadControlPlane().catch(() => {});
          });
        }

        await reloadControlPlane().catch(() => {});
        if (!cancelled) connectEvents();
      })
      .catch((err) => {
        if (!cancelled) {
          setTransportReady(false);
          setTransportError((err as Error).message || "Connection unavailable.");
        }
      });

    return () => {
      cancelled = true;
      unsubIrohNodes?.();
      eventsDisconnectRef.current?.();
      eventsDisconnectRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initAttempt]);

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
    async (req: SpawnSessionRequest) => {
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
      await selectSession(created.session_id);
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
      await transportRef.current.sendPrompt(sessionId, text, mode, attachments);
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
    async (sessionId: string, archived: boolean) => {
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

  const sendingApprovals = useRef(new Set<string>());
  const resolveApproval = useCallback(
    async (sessionId: string, approvalId: string, decision: ApprovalDecision) => {
      if (sendingApprovals.current.has(approvalId)) return;
      sendingApprovals.current.add(approvalId);
      try {
        await transportRef.current.resolveApproval(sessionId, approvalId, decision);
        // Acknowledged decisions stay resolved even when the next read fails.
        setApprovalsBySession((old) => {
          const next = new Map(old);
          next.set(
            sessionId,
            (old.get(sessionId) || []).filter((a) => a.approval_id !== approvalId)
          );
          return next;
        });
        await refreshApprovals(sessionId);
      } catch (error) {
        const pending = await refreshApprovals(sessionId);
        if (!pending) throw new Error("Delivery unconfirmed. Check the conversation after reconnecting.");
        if (pending.some((a) => a.approval_id === approvalId))
          throw new Error("The host is still waiting. " + (error as Error).message);
        showToast("Decision no longer pending. Check the conversation for the result.");
      } finally {
        sendingApprovals.current.delete(approvalId);
      }
    },
    [refreshApprovals, showToast]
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

  const activeSession = activeSessionId ? sessions.get(activeSessionId) || null : null;

  const value: StoreContextValue = {
    transport,
    transportReady,
    transportError,
    retryTransport: () => setInitAttempt((n) => n + 1),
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
    fireOsNotification,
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
    activeSessionId,
    activeSession,
    unreadDoneIds,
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
