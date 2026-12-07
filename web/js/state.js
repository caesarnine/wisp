// Core state, shared utilities, layout controls, and cross-module hook registry.

export const hooks = {
  selectSession: async () => {},
  openRemotePreview: async () => {},
  openConnectModal: async () => {},
  openNewSessionForNode: () => {},
  openDrainModal: async () => {},
  openRenameModal: () => {},
  deleteActiveSession: async () => {},
  updateActiveSessionConfig: async () => {},
  refreshPeers: async () => {},
  refreshLanPeers: async () => {},
  refreshSessionChanges: async () => {},
  refreshAuthStatus: async () => {},
  generateMobilePairQr: async () => {},
  flashClientPairedBanner: () => {},
  renderDrivers: () => {},
  renderPeers: () => {},
  renderSessionList: () => {},
  renderActiveHeader: () => {},
  renderEmptyState: () => {},
  renderHarnessesPanel: () => {},
  checkDriverUpdates: async () => {},
  renderLanPeers: () => {},
  renderLanPendingRequests: () => {},
  renderAttentionInbox: () => {},
  renderApprovals: () => {},
  refreshApprovals: async () => {},
  renderTimeline: () => {},
  scheduleTimelineRender: () => {},
  renderThreadStrip: () => {},
  updatePreviewButtonBadge: () => {},
  updateComposerState: () => {},
  renderComposerChips: () => {},
  openComposerPicker: () => {},
  closeComposerPicker: () => {},
  openMobileConfigSheet: () => {},
  updateAgentsBadgeDot: () => {},
  openWorkbenchDrawer: () => {},
  toggleWorkbenchTab: () => {},
  openFileInChanges: () => {},
  openPrModal: () => {},
  pushActiveBranch: async () => {},
  reviewDiffWithAgent: () => {},
  openThreadSearch: () => {},
  closeThreadSearch: () => {},
  openShortcutsModal: () => {},
  disconnectWorkbenchTerminal: () => {},
  clearComposerRoute: () => {},
  mergeEvents: () => {},
  spawnSession: async () => {},
  loadControlPlane: async () => {},
};

function loadLastSeenMap() {
  const m = new Map();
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

export function persistLastSeenMap() {
  try {
    const obj = {};
    for (const [k, v] of state.lastSeenSeq.entries()) {
      obj[k] = v;
    }
    localStorage.setItem("wisp-last-seen-seq", JSON.stringify(obj));
  } catch {
    // ignore
  }
}

export const state = {
  info: null,
  peers: new Map(),
  sessions: new Map(),
  sessionsLoaded: false,
  activeSessionId: null,
  eventsBySession: new Map(),
  approvalsBySession: new Map(),
  loadingApprovals: new Set(),
  resolvingApprovals: new Set(),
  promptMode: "follow_up",
  groupMode: localStorage.getItem("wisp-group-mode") || "node",
  filter: "",
  ws: null,
  wsConnected: false,
  wsRetryDelayMs: 1000,
  wsRetryTimer: null,
  wsEverOpened: false,

  // Layout & Responsive State
  sidebarCollapsed: localStorage.getItem("wisp-sidebar-collapsed") === "1",
  sidebarAutoCollapsedByPreview: false,
  mobileDrawerOpen: false,
  mobileShowPreview: false,
  attentionCollapsed: false,
  previewWidth: Number(localStorage.getItem("wisp-preview-width")) || 460,

  // Incremental Timeline Reconciliation
  timelineSessionId: null,
  timelineRaf: null,
  diffCache: new Map(),

  // 4-State Attention & Unread-Done Tracking + Sidebar Diff Badges
  lastSeenSeq: loadLastSeenMap(),
  unreadDoneIds: new Set(),
  diffSummaryBySession: new Map(), // sessionId -> { branch, insertions, deletions, fileCount }

  // Inline @session / @file / /slash composer routing & pickers
  routeTarget: null,
  routeKind: "direct", // "direct" | "envelope"
  sendingPrompt: false,
  mention: {
    open: false,
    mode: "mention", // "mention" | "file" | "slash"
    tokenStart: 0,
    tokenEnd: 0,
    items: [],
    selectedIdx: 0,
  },
  composerPicker: {
    open: false,
    kind: null, // "model" | "effort" | "permission"
    items: [],
    selectedIdx: 0,
  },
  composerComments: [], // [{ id, file, line, side, snippet, note }]
  composerImages: [], // [{ id, name, dataUrl, width, height, bytes }]
  workspaceFilesCache: new Map(), // sessionId -> { ts, files }

  // Scoped In-Thread / Diff Search (⌘F)
  threadSearch: {
    open: false,
    query: "",
    matches: [],
    activeIdx: 0,
  },

  // ⌘K Command Palette
  palette: {
    items: [],
    selectedIdx: 0,
  },

  // Workbench split-pane: Changes | Terminal | Preview
  workbenchTab: "preview",
  tunnels: [],
  preview: {
    open: false,
    mode: "proxy", // "proxy" | "direct"
    nodeId: null,
    nodeName: null,
    port: null,
    subpath: "/",
    tunnel: null,
  },

  // Live Git Changes (Studio Diff v2)
  changes: {
    sessionId: null,
    scope: "working", // "working" | "branch"
    viewMode: localStorage.getItem("wisp-diff-mode") || "unified", // "unified" | "split"
    wrap: localStorage.getItem("wisp-diff-wrap") !== "0",
    collapsedFiles: new Set(),
    activeCommentKey: null,
    data: null,
    selectedFile: null,
    commitScope: "all", // "all" | "selected"
    loading: false,
  },

  // Interactive Workbench Terminal
  terminalSessionId: null,

  // Remote Auth & OS/Browser Approval Alerts
  auth: null,
  alerts: {
    enabled: localStorage.getItem("wisp-os-alerts") !== "0",
    chime: localStorage.getItem("wisp-chime") === "1",
  },
  seenApprovalIds: new Set(),

  // Unified Connect & Setup Modal State
  connectTab: "nodes",
  selectedAgentNodeId: null,
  driverUpdates: new Map(),
  driverUpdatesChecked: false,
  driverUpdatesLoading: false,
  lanPeers: [],
  lanPendingRequests: [],
  selectedOrigin: null,
};

export const el = (id) => document.getElementById(id);

export function showToast(msg, action = null) {
  const toast = el("toast");
  if (!toast) return;
  toast.innerHTML = "";
  const span = document.createElement("span");
  span.textContent = msg;
  toast.appendChild(span);
  if (action && action.label && action.onClick) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "toast-action";
    btn.textContent = action.label;
    btn.onclick = () => {
      toast.classList.add("hidden");
      action.onClick();
    };
    toast.appendChild(btn);
  }
  toast.classList.remove("hidden");
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => toast.classList.add("hidden"), action ? 5200 : 3200);
}

export async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options,
  });
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const body = await res.json();
      if (body.error) msg = body.error;
    } catch {
      // ignore non-json error body
    }
    throw new Error(msg);
  }
  if (res.status === 204) return null;
  return res.json();
}

export function escapeHtml(s) {
  return String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function formatStateLabel(st) {
  switch (st) {
    case "cold":
      return "paused";
    case "waiting_approval":
      return "needs approval";
    case "migrating":
      return "moving";
    case "failed":
      return "failed";
    default:
      return String(st || "").replace("_", " ");
  }
}

export function formatTime(ms) {
  if (!ms) return "";
  const d = new Date(ms);
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

export function formatRelativeTime(ms) {
  if (!ms) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - Number(ms)) / 1000));
  if (diffSec < 45) return "now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h`;
  const days = Math.floor(hrs / 24);
  if (days < 14) return `${days}d`;
  return `${Math.floor(days / 7)}w`;
}

export function formatTokensCompact(n) {
  const v = Number(n || 0);
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
  return String(v);
}

export function computeSessionUsage(sessionId) {
  const events = state.eventsBySession.get(sessionId) || [];
  let input = 0;
  let output = 0;
  let cost = 0;
  let hasUsage = false;
  for (const ev of events) {
    if (ev.kind && ev.kind.type === "turn_completed" && ev.kind.usage) {
      hasUsage = true;
      input += Number(ev.kind.usage.input_tokens || 0);
      output += Number(ev.kind.usage.output_tokens || 0);
      if (typeof ev.kind.usage.cost_usd === "number" && Number.isFinite(ev.kind.usage.cost_usd)) {
        cost += ev.kind.usage.cost_usd;
      }
    }
  }
  return { input, output, total: input + output, cost, hasUsage };
}

/** Multi-token fuzzy matcher returning a numeric score (lower = better) or null if unmatched. */
export function fuzzyScore(haystack, rawQuery) {
  const q = String(rawQuery || "").trim().toLowerCase();
  if (!q) return 0;
  const hay = String(haystack || "").toLowerCase();
  const tokens = q.split(/\s+/).filter(Boolean);
  let score = 0;
  for (const tok of tokens) {
    const idx = hay.indexOf(tok);
    if (idx !== -1) {
      const boundary = idx === 0 || /[\s/._@-]/.test(hay[idx - 1]);
      score += boundary ? idx * 0.5 : 12 + idx * 0.5;
      continue;
    }
    // Ordered subsequence fallback
    let hi = 0;
    let first = -1;
    let prev = -1;
    let gaps = 0;
    let matched = true;
    for (let ti = 0; ti < tok.length; ti++) {
      const found = hay.indexOf(tok[ti], hi);
      if (found === -1) {
        matched = false;
        break;
      }
      if (first === -1) first = found;
      if (prev !== -1) gaps += found - prev - 1;
      prev = found;
      hi = found + 1;
    }
    if (!matched) return null;
    score += 45 + gaps * 2 + first * 0.25;
  }
  return score;
}

export function formatBytes(n) {
  const bytes = Number(n || 0);
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatWorkspaceTail(rawPath) {
  if (!rawPath) return "";
  const cleaned = String(rawPath)
    .replace(/\/+\.$/, "")
    .replace(/\/+$/, "");
  if (!cleaned || cleaned === ".") return ".";
  const parts = cleaned.split("/").filter(Boolean);
  if (parts.length <= 2) return cleaned;
  return `…/${parts.slice(-1)[0]}`;
}

export async function copyText(text, label = "Copied to clipboard", { silent = false } = {}) {
  try {
    await navigator.clipboard.writeText(text);
    if (!silent) showToast(label);
    return true;
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
      if (ok && !silent) showToast(label);
      else if (!ok) showToast(`Copy failed: ${text}`);
    } catch {
      showToast(`Copy failed: ${text}`);
    }
    ta.remove();
    return ok;
  }
}

export function isNarrowDesktop() {
  return window.innerWidth <= 1320 && window.innerWidth > 820;
}

export function isMobileViewport() {
  return window.innerWidth <= 820;
}

export function isTouchPrimary() {
  return Boolean(window.matchMedia && window.matchMedia("(pointer: coarse)").matches);
}

export function isLocalhostOrigin() {
  return (
    location.hostname === "127.0.0.1" ||
    location.hostname === "localhost" ||
    location.hostname === "::1" ||
    location.hostname === "[::1]"
  );
}

export function isEditableFocused() {
  const a = document.activeElement;
  if (!a) return false;
  if (a.id === "term-screen" || a.id === "setup-term-screen") return true;
  const tag = a.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || a.isContentEditable;
}

export function anyModalOpen() {
  return (
    Boolean(document.querySelector("dialog[open]")) ||
    !el("auth-gate")?.classList.contains("hidden")
  );
}

export function syncThemeColor() {
  const dark = document.documentElement.dataset.theme === "dark";
  const meta = el("meta-theme-color");
  if (meta) meta.setAttribute("content", dark ? "#121418" : "#f5f6f8");
}

export function applyLayoutClasses() {
  const shell = el("app");
  if (!shell) return;
  shell.classList.toggle("sidebar-collapsed", state.sidebarCollapsed);
  shell.classList.toggle("mobile-drawer-open", state.mobileDrawerOpen);
  shell.classList.toggle("mobile-show-preview", state.mobileShowPreview && state.preview.open);

  const backdrop = el("sidebar-backdrop");
  if (backdrop) backdrop.classList.toggle("hidden", !state.mobileDrawerOpen);

  const reopenBtn = el("btn-expand-sidebar");
  if (reopenBtn) {
    reopenBtn.classList.toggle("hidden", !state.sidebarCollapsed);
  }

  const pane = el("preview-pane");
  if (pane) {
    pane.style.setProperty("--preview-width", `${state.previewWidth}px`);
  }

  const sw = el("mobile-view-switch");
  if (sw) {
    sw.classList.toggle("hidden", !state.preview.open);
    const mobWb = el("btn-mobile-workbench");
    if (mobWb) {
      const labels = { changes: "Changes", terminal: "Term", preview: "Preview" };
      mobWb.textContent = labels[state.workbenchTab] || "Tools";
    }
    sw.querySelectorAll("[data-mobile-view]").forEach((btn) => {
      const target = btn.dataset.mobileView;
      const isAct = (target === "preview") === state.mobileShowPreview;
      btn.classList.toggle("active", isAct);
    });
  }
}

export function setSidebarCollapsed(collapsed, { manual = true } = {}) {
  state.sidebarCollapsed = Boolean(collapsed);
  if (manual) {
    state.sidebarAutoCollapsedByPreview = false;
    localStorage.setItem("wisp-sidebar-collapsed", state.sidebarCollapsed ? "1" : "0");
  }
  applyLayoutClasses();
}

export function setMobileDrawer(open) {
  state.mobileDrawerOpen = Boolean(open);
  applyLayoutClasses();
}

export function wireSplitResizer() {
  const resizer = el("split-resizer");
  const shell = el("app");
  if (!resizer || !shell) return;

  let dragging = false;

  const updateWidth = (clientX) => {
    const view = el("session-view");
    if (!view) return;
    const rect = view.getBoundingClientRect();
    const maxW = Math.max(320, Math.floor(rect.width * 0.65));
    const desired = Math.round(rect.right - clientX);
    const clamped = Math.max(300, Math.min(maxW, desired));
    state.previewWidth = clamped;
    const pane = el("preview-pane");
    if (pane) pane.style.setProperty("--preview-width", `${clamped}px`);
  };

  resizer.addEventListener("pointerdown", (e) => {
    if (isMobileViewport()) return;
    dragging = true;
    resizer.classList.add("dragging");
    shell.classList.add("resizing-split");
    resizer.setPointerCapture(e.pointerId);
    e.preventDefault();
  });

  resizer.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    updateWidth(e.clientX);
  });

  const endDrag = (e) => {
    if (!dragging) return;
    dragging = false;
    resizer.classList.remove("dragging");
    shell.classList.remove("resizing-split");
    try {
      resizer.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    localStorage.setItem("wisp-preview-width", String(state.previewWidth));
  };

  resizer.addEventListener("pointerup", endDrag);
  resizer.addEventListener("pointercancel", endDrag);
  resizer.addEventListener("keydown", (e) => {
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      const delta = e.key === "ArrowLeft" ? 32 : -32;
      state.previewWidth = Math.max(300, Math.min(820, state.previewWidth + delta));
      localStorage.setItem("wisp-preview-width", String(state.previewWidth));
      applyLayoutClasses();
    }
  });
}

// ── Fleet & Folder Helpers ──────────────────────────────────────────────────

export function getSortedPeers() {
  return Array.from(state.peers.values()).sort((a, b) => {
    if (a.is_local !== b.is_local) return a.is_local ? -1 : 1;
    if (a.online !== b.online) return a.online ? -1 : 1;
    return a.label.localeCompare(b.label);
  });
}

export function parseSemver(raw) {
  if (!raw) return null;
  const tokens = String(raw).split(/\s+/);
  for (const token of tokens) {
    const cleaned = token.replace(/^[([{"',;:]+|[)\]}"',;:]+$/g, "");
    const stripped = cleaned.replace(/^[vV]/, "").split("+")[0];
    const dashIdx = stripped.indexOf("-");
    const core = dashIdx >= 0 ? stripped.slice(0, dashIdx) : stripped;
    const preRaw = dashIdx >= 0 ? stripped.slice(dashIdx + 1) : "";
    const parts = core.split(".");
    if (parts.length !== 3) continue;
    if (!parts.every((p) => /^\d+$/.test(p))) continue;
    const major = Number(parts[0]);
    const minor = Number(parts[1]);
    const patch = Number(parts[2]);
    const pre = preRaw
      ? preRaw
          .split(".")
          .filter(Boolean)
          .map((seg) => (/^\d+$/.test(seg) ? Number(seg) : seg))
      : [];
    return { major, minor, patch, pre };
  }
  return null;
}

export function extractSemverStr(raw) {
  const p = parseSemver(raw);
  if (!p) return null;
  const base = `${p.major}.${p.minor}.${p.patch}`;
  return p.pre.length > 0 ? `${base}-${p.pre.join(".")}` : base;
}

export function isNewerVersion(installed, latest) {
  const cur = parseSemver(installed);
  const lat = parseSemver(latest);
  if (!cur || !lat) return false;
  if (lat.major !== cur.major) return lat.major > cur.major;
  if (lat.minor !== cur.minor) return lat.minor > cur.minor;
  if (lat.patch !== cur.patch) return lat.patch > cur.patch;
  if (cur.pre.length === 0 && lat.pre.length === 0) return false;
  if (cur.pre.length === 0) return false;
  if (lat.pre.length === 0) return true;
  const len = Math.max(cur.pre.length, lat.pre.length);
  for (let i = 0; i < len; i++) {
    if (i >= cur.pre.length) return true;
    if (i >= lat.pre.length) return false;
    const a = cur.pre[i];
    const b = lat.pre[i];
    if (a === b) continue;
    const aNum = typeof a === "number";
    const bNum = typeof b === "number";
    if (aNum && bNum) return b > a;
    if (aNum !== bNum) return !bNum; // numeric < non-numeric per SemVer 2.0
    return String(b) > String(a);
  }
  return false;
}

export function getPeerDrivers(endpointId) {
  const peer = endpointId ? state.peers.get(endpointId) : null;
  if (peer && Array.isArray(peer.drivers) && peer.drivers.length > 0) {
    return peer.drivers;
  }
  return (state.info && state.info.drivers) || [];
}

export function getDriverDescriptor(endpointId, driverName) {
  const drivers = getPeerDrivers(endpointId);
  const hit = drivers.find((d) => d.name === driverName);
  if (hit) return hit;
  return ((state.info && state.info.drivers) || []).find((d) => d.name === driverName) || null;
}

const EFFORT_LABELS = {
  off: "Off",
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
  ultra: "Ultra",
};

export function formatEffortLabel(level) {
  if (!level) return "Default";
  const key = String(level).trim().toLowerCase();
  return EFFORT_LABELS[key] || key.charAt(0).toUpperCase() + key.slice(1);
}

export function getEffortOptionsFor(driverDesc, modelId) {
  const models = (driverDesc && Array.isArray(driverDesc.models) && driverDesc.models) || [];
  const driverEfforts =
    (driverDesc && Array.isArray(driverDesc.effort_levels) && driverDesc.effort_levels) || [];
  const matched = modelId
    ? models.find((m) => m.id === modelId)
    : models.find((m) => m.is_default) || null;
  const levels =
    matched && Array.isArray(matched.effort_levels) && matched.effort_levels.length > 0
      ? matched.effort_levels
      : driverEfforts;
  const defaultEffort = (matched && matched.default_effort) || null;
  return { levels, defaultEffort };
}

export function formatModelDisplay(driverDesc, modelId) {
  if (!modelId) return "Default";
  const models = (driverDesc && Array.isArray(driverDesc.models) && driverDesc.models) || [];
  const hit = models.find((m) => m.id === modelId);
  return hit ? hit.label : modelId;
}

const PERMISSION_MODE_LABELS = {
  ask: "Ask",
  manual: "Ask",
  accept_edits: "Accept Edits",
  auto: "Auto",
  bypass: "No Restrictions",
  plan: "Plan",
};

const PERMISSION_MODE_DESCS = {
  ask: "Prompt before running tools or commands",
  manual: "Prompt before running tools or commands",
  accept_edits: "Auto-approve file edits; ask before commands",
  auto: "Let the agent review & auto-approve safe actions",
  bypass: "Skip all permission prompts and sandbox restrictions",
  plan: "Read-only planning mode",
};

export function formatPermissionModeLabel(mode) {
  if (!mode) return "Default";
  const key = String(mode).trim().toLowerCase();
  return PERMISSION_MODE_LABELS[key] || key.charAt(0).toUpperCase() + key.slice(1);
}

export function formatPermissionModeDesc(mode) {
  if (!mode) return "";
  const key = String(mode).trim().toLowerCase();
  return PERMISSION_MODE_DESCS[key] || "";
}

export function getPermissionModesFor(driverDesc) {
  return (
    (driverDesc &&
      Array.isArray(driverDesc.permission_modes) &&
      driverDesc.permission_modes) ||
    []
  );
}

export function pickDefaultDriverForNode(endpointId) {
  const drivers = getPeerDrivers(endpointId);
  const preferred = ["claude", "codex", "pi", "acp", "mock"];
  for (const name of preferred) {
    const hit = drivers.find((d) => d.name === name && d.health === "ready");
    if (hit) return hit.name;
  }
  for (const name of preferred) {
    const hit = drivers.find((d) => d.name === name && d.available);
    if (hit) return hit.name;
  }
  const anyAvail = drivers.find((d) => d.available);
  return anyAvail ? anyAvail.name : "mock";
}

export function getLocalSessions() {
  if (!state.info) return [];
  return Array.from(state.sessions.values()).filter(
    (s) => s.owner_node === state.info.node_id && s.state !== "moved"
  );
}

export function getOnlineRemotePeers() {
  return getSortedPeers().filter((p) => !p.is_local && p.online);
}

export function seedLastSeenIfAbsent(session) {
  if (!session || !session.session_id) return;
  if (!state.lastSeenSeq.has(session.session_id)) {
    state.lastSeenSeq.set(session.session_id, Number(session.last_seq || 0));
  }
}

export function markSessionSeen(sessionId, seqOverride = null) {
  if (!sessionId) return;
  const s = state.sessions.get(sessionId);
  const events = state.eventsBySession.get(sessionId) || [];
  const latestEvSeq = events.length ? events[events.length - 1].seq : 0;
  const nextSeq = Math.max(
    Number(state.lastSeenSeq.get(sessionId) || 0),
    Number(s ? s.last_seq : 0),
    Number(latestEvSeq || 0),
    Number(seqOverride || 0)
  );
  const changed =
    state.lastSeenSeq.get(sessionId) !== nextSeq || state.unreadDoneIds.has(sessionId);
  state.lastSeenSeq.set(sessionId, nextSeq);
  state.unreadDoneIds.delete(sessionId);
  if (changed) {
    persistLastSeenMap();
  }
}

export function isSessionUnreadDone(s) {
  if (!s || s.state !== "idle" || s.pending_approvals > 0) return false;
  if (s.session_id === state.activeSessionId && document.visibilityState === "visible") {
    return false;
  }
  if (state.unreadDoneIds.has(s.session_id)) return true;
  if (state.lastSeenSeq.has(s.session_id)) {
    return Number(s.last_seq || 0) > Number(state.lastSeenSeq.get(s.session_id) || 0);
  }
  return false;
}

export function getAttentionTier(s) {
  if (!s || s.state === "moved") return null;
  if (s.pending_approvals > 0 || s.state === "waiting_approval") return 0; // approval
  if (s.state === "failed") return 1; // failed
  if (isSessionUnreadDone(s)) return 2; // done (unread)
  return null;
}

export function getAttentionSessions() {
  return Array.from(state.sessions.values())
    .filter((s) => getAttentionTier(s) !== null)
    .sort((a, b) => {
      const ta = getAttentionTier(a);
      const tb = getAttentionTier(b);
      if (ta !== tb) return ta - tb;
      return b.updated_at_ms - a.updated_at_ms;
    });
}

export function updateDocumentTitleBadge() {
  const attention = getAttentionSessions();
  const urgentCount = attention.filter((s) => getAttentionTier(s) <= 1).length;
  const unreadCount = attention.length;
  document.title =
    urgentCount > 0 ? `(${urgentCount}) wisp` : unreadCount > 0 ? `• wisp` : "wisp";
}

export function getRecentFolders() {
  const seen = new Set();
  const out = [];
  const push = (p) => {
    const clean = String(p || "").trim();
    if (!clean || clean === "." || seen.has(clean)) return;
    seen.add(clean);
    out.push(clean);
  };
  if (state.info && state.info.cwd) push(state.info.cwd);
  try {
    const saved = JSON.parse(localStorage.getItem("wisp-recent-folders") || "[]");
    if (Array.isArray(saved)) saved.forEach(push);
  } catch {
    // ignore
  }
  for (const s of Array.from(state.sessions.values()).sort(
    (a, b) => b.updated_at_ms - a.updated_at_ms
  )) {
    if (!state.info || s.owner_node === state.info.node_id) {
      push(s.workspace_path);
    }
  }
  return out.slice(0, 6);
}

export function recordRecentFolder(folder) {
  const clean = String(folder || "").trim();
  if (!clean || clean === ".") return;
  let saved = [];
  try {
    saved = JSON.parse(localStorage.getItem("wisp-recent-folders") || "[]");
    if (!Array.isArray(saved)) saved = [];
  } catch {
    saved = [];
  }
  const next = [clean, ...saved.filter((p) => p !== clean)].slice(0, 6);
  try {
    localStorage.setItem("wisp-recent-folders", JSON.stringify(next));
  } catch {
    // ignore
  }
}
