/* ═══════════════════════════════════════════════════════════════════════════
   wisp Web UI — Neutral Studio Client (Zero Dependencies)
   Keyed incremental rendering · Markdown/Diff engine · Structured Approvals
   Resizable Iroh Preview Drawer · Hand Off & Laptop Drain · Mobile Slide-Over
   ═══════════════════════════════════════════════════════════════════════════ */

const state = {
  info: null,
  peers: new Map(),
  sessions: new Map(),
  activeSessionId: null,
  eventsBySession: new Map(),
  approvalsBySession: new Map(),
  loadingApprovals: new Set(),
  promptMode: "follow_up",
  groupMode: localStorage.getItem("wisp-group-mode") || "node",
  filter: "",
  ws: null,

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
  diffCache: new Map(), // blob_hash -> { manifest, patch, untracked } | { text }

  // Inline @node/agent composer routing
  routeTarget: null, // { type: "session", sessionId, title, ownerName } | { type: "spawn", endpointId, nodeLabel }
  routeKind: "direct", // "direct" | "envelope"
  mention: {
    open: false,
    items: [],
    selectedIdx: 0,
  },

  // ⌘K Fleet Command Palette
  palette: {
    items: [],
    selectedIdx: 0,
  },

  // Remote Port Preview & Studio Workbench split-pane
  workbenchTab: "preview", // "changes" | "terminal" | "preview"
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

  // Live Git Changes / Diff -> Commit / Pull-Back
  changes: {
    sessionId: null,
    data: null,
    selectedFile: null,
    loading: false,
  },

  // Embedded Interactive Shell / Remote PTY
  terminal: {
    ws: null,
    sessionId: null,
    connected: false,
    raw: "",
  },

  // Remote Auth & OS/Browser Approval Alerts
  auth: null,
  alerts: {
    enabled: localStorage.getItem("wisp-os-alerts") !== "0",
    chime: localStorage.getItem("wisp-chime") === "1",
  },
  seenApprovalIds: new Set(),

  // Unified Connect Device & Harnesses Modal State
  connectTab: "nodes", // "nodes" | "phone" | "harnesses"
  lanPeers: [],
  lanPendingRequests: [],
  selectedOrigin: null,
  setupTerm: {
    ws: null,
    raw: "",
    running: false,
    driver: null,
    action: null,
  },
};

const el = (id) => document.getElementById(id);

function showToast(msg, action = null) {
  const toast = el("toast");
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

async function api(path, options = {}) {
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

function escapeHtml(s) {
  return String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function formatStateLabel(st) {
  switch (st) {
    case "cold":
      return "paused";
    case "waiting_approval":
      return "needs approval";
    case "migrating":
      return "moving";
    default:
      return String(st || "").replace("_", " ");
  }
}

function formatTime(ms) {
  if (!ms) return "";
  const d = new Date(ms);
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function formatBytes(n) {
  const bytes = Number(n || 0);
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Display smart tail of a workspace path (`/home/antigravity/wisp/.` -> `…/wisp`). */
function formatWorkspaceTail(rawPath) {
  if (!rawPath) return "";
  const cleaned = String(rawPath)
    .replace(/\/+\.$/, "")
    .replace(/\/+$/, "");
  if (!cleaned || cleaned === ".") return ".";
  const parts = cleaned.split("/").filter(Boolean);
  if (parts.length <= 2) return cleaned;
  return `…/${parts.slice(-1)[0]}`;
}

async function copyText(text, label = "Copied to clipboard") {
  try {
    await navigator.clipboard.writeText(text);
    showToast(label);
  } catch {
    // Fallback for restricted contexts
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand("copy");
      showToast(label);
    } catch {
      showToast(`Copy failed: ${text}`);
    }
    ta.remove();
  }
}

function isNarrowDesktop() {
  return window.innerWidth <= 1320 && window.innerWidth > 820;
}

function isMobileViewport() {
  return window.innerWidth <= 820;
}

function isEditableFocused() {
  const a = document.activeElement;
  if (!a) return false;
  if (a.id === "term-screen" || a.id === "setup-term-screen") return true;
  const tag = a.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || a.isContentEditable;
}

function anyModalOpen() {
  return Boolean(document.querySelector("dialog[open]")) || !el("auth-gate")?.classList.contains("hidden");
}

// ── Layout Controls (Sidebar Collapse, Split Resizer, Mobile Drawer/Tabs) ────

function applyLayoutClasses() {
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

  // Mobile Chat | Workbench switcher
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

function setSidebarCollapsed(collapsed, { manual = true } = {}) {
  state.sidebarCollapsed = Boolean(collapsed);
  if (manual) {
    state.sidebarAutoCollapsedByPreview = false;
    localStorage.setItem("wisp-sidebar-collapsed", state.sidebarCollapsed ? "1" : "0");
  }
  applyLayoutClasses();
}

function setMobileDrawer(open) {
  state.mobileDrawerOpen = Boolean(open);
  applyLayoutClasses();
}

function wireSplitResizer() {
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

// ── Zero-Dependency Safe Markdown, Code & Diff Renderer ──────────────────────

function renderDiffLinesHtml(rawDiff) {
  return String(rawDiff || "")
    .split("\n")
    .map((line) => {
      const esc = escapeHtml(line);
      if (line.startsWith("+") && !line.startsWith("+++")) {
        return `<span class="diff-line diff-line-add">${esc}</span>`;
      }
      if (line.startsWith("-") && !line.startsWith("---")) {
        return `<span class="diff-line diff-line-del">${esc}</span>`;
      }
      if (line.startsWith("@@") || line.startsWith("diff --git")) {
        return `<span class="diff-line diff-line-hunk">${esc}</span>`;
      }
      return `<span class="diff-line">${esc}</span>`;
    })
    .join("\n");
}

function renderInlineMarkdown(text) {
  // Stash inline code spans first so bold/italic/links don't mangle code
  const codeSlots = [];
  let s = escapeHtml(text).replace(/`([^`\n]+)`/g, (_, inner) => {
    const idx = codeSlots.length;
    codeSlots.push(`<code>${inner}</code>`);
    return `\u0000CODE${idx}\u0000`;
  });

  // Safe links [label](https://...)
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) => {
    return `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`;
  });
  // Bold **text**
  s = s.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  // Italic *text*
  s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");

  // Restore inline code spans
  s = s.replace(/\u0000CODE(\d+)\u0000/g, (_, idx) => codeSlots[Number(idx)] || "");
  return s;
}

function renderMarkdown(rawSrc) {
  const src = String(rawSrc || "").replace(/\r\n/g, "\n");
  if (!src.trim()) return "";

  // Extract fenced code blocks first
  const blocks = [];
  const tokenSrc = src.replace(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g, (_, lang, code) => {
    const idx = blocks.length;
    const cleanLang = (lang || "").trim().toLowerCase();
    const trimmed = code.replace(/\n$/, "");
    const bodyHtml =
      cleanLang === "diff" || cleanLang === "patch"
        ? renderDiffLinesHtml(trimmed)
        : escapeHtml(trimmed);
    blocks.push(
      `<div class="code-block">` +
        `<div class="code-block-header">` +
        `<span>${escapeHtml(cleanLang || "code")}</span>` +
        `<button type="button" class="text-btn btn-copy-code" data-code="${escapeHtml(trimmed)}">Copy</button>` +
        `</div>` +
        `<pre><code>${bodyHtml}</code></pre>` +
        `</div>`
    );
    return `\n\u0000BLOCK${idx}\u0000\n`;
  });

  const lines = tokenSrc.split("\n");
  const out = [];
  let inUl = false;
  let inOl = false;
  let para = [];

  const flushPara = () => {
    if (para.length > 0) {
      out.push(`<p>${renderInlineMarkdown(para.join("\n")).replace(/\n/g, "<br/>")}</p>`);
      para = [];
    }
  };
  const closeLists = () => {
    if (inUl) {
      out.push("</ul>");
      inUl = false;
    }
    if (inOl) {
      out.push("</ol>");
      inOl = false;
    }
  };

  for (const line of lines) {
    const blockMatch = line.match(/^\u0000BLOCK(\d+)\u0000$/);
    if (blockMatch) {
      flushPara();
      closeLists();
      out.push(blocks[Number(blockMatch[1])] || "");
      continue;
    }
    if (!line.trim()) {
      flushPara();
      closeLists();
      continue;
    }
    if (/^---+$/.test(line.trim())) {
      flushPara();
      closeLists();
      out.push("<hr/>");
      continue;
    }
    const hMatch = line.match(/^(#{1,3})\s+(.+)$/);
    if (hMatch) {
      flushPara();
      closeLists();
      const lvl = hMatch[1].length;
      out.push(`<h${lvl}>${renderInlineMarkdown(hMatch[2])}</h${lvl}>`);
      continue;
    }
    const bqMatch = line.match(/^>\s?(.*)$/);
    if (bqMatch) {
      flushPara();
      closeLists();
      out.push(`<blockquote>${renderInlineMarkdown(bqMatch[1])}</blockquote>`);
      continue;
    }
    const ulMatch = line.match(/^\s*[-*]\s+(.+)$/);
    if (ulMatch) {
      flushPara();
      if (inOl) {
        out.push("</ol>");
        inOl = false;
      }
      if (!inUl) {
        out.push("<ul>");
        inUl = true;
      }
      out.push(`<li>${renderInlineMarkdown(ulMatch[1])}</li>`);
      continue;
    }
    const olMatch = line.match(/^\s*\d+\.\s+(.+)$/);
    if (olMatch) {
      flushPara();
      if (inUl) {
        out.push("</ul>");
        inUl = false;
      }
      if (!inOl) {
        out.push("<ol>");
        inOl = true;
      }
      out.push(`<li>${renderInlineMarkdown(olMatch[1])}</li>`);
      continue;
    }
    closeLists();
    para.push(line);
  }
  flushPara();
  closeLists();
  return out.join("");
}

/** Decompress a gzipped tar archive (workspace_delta blob) in-browser and extract manifest + diff.patch. */
async function inspectWorkspaceBlob(blobHash, sourceNode) {
  if (state.diffCache.has(blobHash)) {
    return state.diffCache.get(blobHash);
  }
  const url = `/api/blobs/${encodeURIComponent(blobHash)}?node=${encodeURIComponent(sourceNode || "")}`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Failed loading blob (HTTP ${res.status})`);
  }
  const buf = await res.arrayBuffer();
  const bytes = new Uint8Array(buf);

  // Detect gzip magic bytes (0x1f 0x8b) and decompress via native DecompressionStream
  let tarBytes = bytes;
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b && typeof DecompressionStream !== "undefined") {
    const ds = new DecompressionStream("gzip");
    const decompressed = await new Response(new Blob([bytes]).stream().pipeThrough(ds)).arrayBuffer();
    tarBytes = new Uint8Array(decompressed);
  }

  // Parse POSIX tar 512-byte blocks
  const files = new Map();
  const dec = new TextDecoder("utf-8", { fatal: false });
  let offset = 0;
  while (offset + 512 <= tarBytes.length) {
    const header = tarBytes.subarray(offset, offset + 512);
    // All-zero block signals end of tar archive
    let nonZero = false;
    for (let i = 0; i < 512; i++) {
      if (header[i] !== 0) {
        nonZero = true;
        break;
      }
    }
    if (!nonZero) break;

    const name = dec.decode(header.subarray(0, 100)).replace(/\0.*$/, "").trim();
    const sizeOctal = dec.decode(header.subarray(124, 136)).replace(/\0.*$/, "").trim();
    const size = parseInt(sizeOctal, 8);
    offset += 512;
    if (!Number.isFinite(size) || size < 0 || offset + size > tarBytes.length) break;

    const content = tarBytes.subarray(offset, offset + size);
    if (name === "manifest.json" || name === "diff.patch") {
      files.set(name, dec.decode(content));
    }
    offset += Math.ceil(size / 512) * 512;
  }

  let parsed;
  if (files.has("manifest.json") || files.has("diff.patch")) {
    let manifest = null;
    try {
      manifest = files.has("manifest.json") ? JSON.parse(files.get("manifest.json")) : null;
    } catch {
      manifest = null;
    }
    parsed = {
      manifest,
      patch: files.get("diff.patch") || "",
      untracked: (manifest && manifest.untracked_files) || [],
    };
  } else {
    parsed = { text: dec.decode(tarBytes).slice(0, 16000) };
  }

  state.diffCache.set(blobHash, parsed);
  return parsed;
}

// ── Peers, Drivers & Fleet Helpers ──────────────────────────────────────────

function getSortedPeers() {
  return Array.from(state.peers.values()).sort((a, b) => {
    if (a.is_local !== b.is_local) return a.is_local ? -1 : 1;
    if (a.online !== b.online) return a.online ? -1 : 1;
    return a.label.localeCompare(b.label);
  });
}

function getPeerDrivers(endpointId) {
  const peer = endpointId ? state.peers.get(endpointId) : null;
  if (peer && Array.isArray(peer.drivers) && peer.drivers.length > 0) {
    return peer.drivers;
  }
  return (state.info && state.info.drivers) || [];
}

function pickDefaultDriverForNode(endpointId) {
  const drivers = getPeerDrivers(endpointId);
  const preferred = ["claude", "codex", "pi", "mock"];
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

function getLocalSessions() {
  if (!state.info) return [];
  return Array.from(state.sessions.values()).filter(
    (s) => s.owner_node === state.info.node_id && s.state !== "moved"
  );
}

function getOnlineRemotePeers() {
  return getSortedPeers().filter((p) => !p.is_local && p.online);
}

function populateDriverSelect(selectEl, drivers, selectedValue = null) {
  if (!selectEl) return;
  const current = selectedValue || selectEl.value;
  selectEl.innerHTML = "";
  for (const d of drivers) {
    const opt = document.createElement("option");
    opt.value = d.name;
    let statusSuffix = "";
    if (!d.available) {
      statusSuffix = d.health === "broken" ? " (broken)" : " (not installed)";
    } else if (d.health === "needs_auth") {
      statusSuffix = " (sign in needed)";
    }
    opt.textContent = `${d.name}${statusSuffix}`;
    opt.disabled = !d.available;
    selectEl.appendChild(opt);
  }
  if (current && Array.from(selectEl.options).some((o) => o.value === current && !o.disabled)) {
    selectEl.value = current;
  } else {
    const firstReady = drivers.find((d) => d.available && d.health === "ready" && d.name !== "mock");
    if (firstReady) {
      selectEl.value = firstReady.name;
    } else {
      const firstEnabled = Array.from(selectEl.options).find((o) => !o.disabled);
      if (firstEnabled) selectEl.value = firstEnabled.value;
    }
  }
}

function renderDrivers() {
  if (!state.info) return;
  const nodeNameEl = el("node-name");
  if (nodeNameEl) {
    nodeNameEl.textContent = state.info.node_name;
    nodeNameEl.title = `${state.info.node_name} · ${state.info.node_id}`;
  }

  populateDriverSelect(el("fork-driver"), state.info.drivers || []);
  const selectedNewNode = el("new-node") && el("new-node").value;
  populateDriverSelect(el("new-driver"), getPeerDrivers(selectedNewNode));
}

function renderPeers() {
  const peers = getSortedPeers();
  const onlineCount = peers.filter((p) => p.is_local || p.online).length;
  const peerLabel = el("peer-count-label");
  if (peerLabel) {
    const localName = (state.info && state.info.node_name) || "local";
    peerLabel.textContent =
      peers.length <= 1 ? localName : `${onlineCount}/${peers.length} machines`;
    peerLabel.title = peers.length <= 1 ? `${localName} (this machine)` : `${onlineCount} of ${peers.length} machines online`;
  }

  const dot = el("fleet-health-dot");
  if (dot) {
    dot.classList.toggle("online", onlineCount > 0);
  }

  // Populate New Session target node selector
  const newNodeSel = el("new-node");
  if (newNodeSel) {
    const prev = newNodeSel.value;
    newNodeSel.innerHTML = "";
    for (const p of peers) {
      const opt = document.createElement("option");
      opt.value = p.endpoint_id;
      const tag = p.is_local ? "local" : p.online ? "online" : "offline";
      opt.textContent = `@${p.label} (${tag})`;
      newNodeSel.appendChild(opt);
    }
    if (prev && peers.some((p) => p.endpoint_id === prev)) {
      newNodeSel.value = prev;
    }
    populateDriverSelect(el("new-driver"), getPeerDrivers(newNodeSel.value));
  }

  // Populate Peers & Drivers modal with rich per-node driver capabilities
  const peersList = el("peers-list");
  if (peersList) {
    peersList.innerHTML = "";
    for (const p of peers) {
      const card = document.createElement("div");
      card.className = "peer-card";
      const statusText = p.is_local ? "local" : p.online ? "online" : "offline";
      const dotClass = p.is_local || p.online ? "dot-running" : "dot-cold";
      const drivers = Array.isArray(p.drivers) ? p.drivers : [];
      const driversHtml = drivers.length
        ? drivers
            .filter((d) => d.name !== "mock")
            .map(
              (d) =>
                `<span class="driver-tag ${d.available ? "" : "unavailable"}" title="${escapeHtml(d.status_detail || d.description || d.name)}">${escapeHtml(d.name)}</span>`
            )
            .join("")
        : `<span class="mono-subtle">No agents detected</span>`;

      card.innerHTML = `
        <div class="peer-card-top">
          <span style="display:inline-flex;align-items:center;gap:6px;font-weight:500;font-size:12.5px;">
            <span class="dot-state ${dotClass}"></span>
            <span>@${escapeHtml(p.label)}</span>
          </span>
          <span class="mono-subtle">${statusText} · ${escapeHtml(p.endpoint_id.slice(0, 12))}</span>
        </div>
        <div class="peer-drivers-row">${driversHtml}</div>
      `;
      peersList.appendChild(card);
    }
  }

  renderSessionList();
}

// ── Deduplicated Needs Attention Fleet Strip ────────────────────────────────

function getAttentionSessions() {
  return Array.from(state.sessions.values())
    .filter((s) => s.pending_approvals > 0 || s.state === "waiting_approval")
    .sort((a, b) => b.updated_at_ms - a.updated_at_ms);
}

function renderAttentionInbox() {
  const box = el("attention-inbox");
  const listEl = el("attention-list");
  const countEl = el("attention-count");
  const allUrgent = getAttentionSessions();

  // Mobile attention shortcut + browser tab title reflect total fleet pending approvals
  updateDocumentTitleBadge();
  const mobBtn = el("btn-mobile-attention");
  if (mobBtn) {
    mobBtn.classList.toggle("hidden", allUrgent.length === 0);
    el("mobile-attention-count").textContent = String(allUrgent.length);
  }

  // Deduplicate: do NOT duplicate the active session's approval card inside the sidebar
  // since its Approval Dock is already open front-and-center.
  const otherUrgent = allUrgent.filter((s) => s.session_id !== state.activeSessionId);

  if (otherUrgent.length === 0) {
    box.classList.add("hidden");
    listEl.innerHTML = "";
    return;
  }

  box.classList.remove("hidden");
  box.classList.toggle("collapsed", state.attentionCollapsed);
  const toggleBtn = el("btn-toggle-attention");
  if (toggleBtn) toggleBtn.setAttribute("aria-expanded", String(!state.attentionCollapsed));
  el("attention-summary-text").textContent =
    otherUrgent.length === 1 ? "1 other approval" : `${otherUrgent.length} other approvals`;
  countEl.textContent = String(otherUrgent.length);
  listEl.innerHTML = "";

  for (const s of otherUrgent) {
    const cached = state.approvalsBySession.get(s.session_id);
    if (!cached && !state.loadingApprovals.has(s.session_id)) {
      state.loadingApprovals.add(s.session_id);
      api(`/api/sessions/${s.session_id}/approvals`)
        .then((aprs) => {
          state.approvalsBySession.set(s.session_id, aprs);
          renderAttentionInbox();
        })
        .catch(() => {})
        .finally(() => state.loadingApprovals.delete(s.session_id));
    }

    const firstApr = cached && cached.length > 0 ? cached[0] : null;
    const card = document.createElement("div");
    card.className = "attention-item";
    const summaryText = firstApr
      ? formatApprovalCompactLine(firstApr)
      : `${s.pending_approvals || 1} approval waiting`;

    card.innerHTML = `
      <div class="attention-item-top">
        <span class="truncate">${escapeHtml(s.title)}</span>
        <span class="mono-subtle nowrap">@${escapeHtml(s.owner_name || "local")}</span>
      </div>
      <div class="attention-item-summary" title="${escapeHtml(summaryText)}">${escapeHtml(summaryText)}</div>
      <div class="attention-item-actions"></div>
    `;

    const actions = card.querySelector(".attention-item-actions");
    if (firstApr) {
      const allowBtn = document.createElement("button");
      allowBtn.type = "button";
      allowBtn.className = "btn btn-allow btn-xs";
      allowBtn.textContent = "Allow";
      allowBtn.onclick = () => resolveApproval(s.session_id, firstApr.approval_id, "allow_once");

      const denyBtn = document.createElement("button");
      denyBtn.type = "button";
      denyBtn.className = "btn btn-danger-ghost btn-xs";
      denyBtn.textContent = "Deny";
      denyBtn.onclick = () => resolveApproval(s.session_id, firstApr.approval_id, "deny");

      actions.appendChild(allowBtn);
      actions.appendChild(denyBtn);
    }

    const inspectBtn = document.createElement("button");
    inspectBtn.type = "button";
    inspectBtn.className = "text-btn";
    inspectBtn.textContent = "Inspect →";
    inspectBtn.onclick = () => selectSession(s.session_id);
    actions.appendChild(inspectBtn);

    listEl.appendChild(card);
  }
}

// ── Session List (By Node | By Thread | All) ────────────────────────────────

function createSessionButton(s, { showOwner = false } = {}) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = `session-item ${s.session_id === state.activeSessionId ? "active" : ""}`;
  btn.onclick = () => {
    selectSession(s.session_id);
    if (isMobileViewport()) setMobileDrawer(false);
  };

  const apr = s.pending_approvals > 0 ? `<span class="apr-count">${s.pending_approvals} apr</span>` : "";
  const ownerPrefix = showOwner ? `@${s.owner_name || "local"} · ` : "";
  btn.innerHTML = `
    <div class="session-item-top">
      <span class="session-item-title">${escapeHtml(s.title)}</span>
      ${apr}
    </div>
    <div class="session-item-meta">
      <span class="dot-state dot-${s.state}"></span>
      <span>${escapeHtml(ownerPrefix)}${escapeHtml(s.driver)} · ${escapeHtml(formatStateLabel(s.state))}</span>
    </div>
  `;
  return btn;
}

function openNewSessionForNode(endpointId) {
  const sel = el("new-node");
  if (sel && endpointId) sel.value = endpointId;
  populateDriverSelect(el("new-driver"), getPeerDrivers(sel ? sel.value : null));
  el("modal-new").showModal();
  setTimeout(() => el("new-title").focus(), 20);
}

function renderSessionList() {
  const list = el("session-list");
  if (!list) return;
  const filter = state.filter.trim().toLowerCase();
  const items = Array.from(state.sessions.values())
    .filter((s) => {
      if (!filter) return true;
      const owner = (s.owner_name || "local").toLowerCase();
      return (
        s.title.toLowerCase().includes(filter) ||
        s.driver.toLowerCase().includes(filter) ||
        s.session_id.toLowerCase().includes(filter) ||
        owner.includes(filter) ||
        `@${owner}`.includes(filter)
      );
    })
    .sort((a, b) => b.updated_at_ms - a.updated_at_ms);

  list.innerHTML = "";

  if (state.groupMode === "node") {
    const peers = getSortedPeers();
    const groups = new Map();
    for (const p of peers) {
      groups.set(p.endpoint_id, {
        endpoint_id: p.endpoint_id,
        label: p.label,
        is_local: p.is_local,
        online: p.is_local || p.online,
        sessions: [],
      });
    }
    for (const s of items) {
      const key = s.owner_node || (state.info && state.info.node_id) || "local";
      if (!groups.has(key)) {
        groups.set(key, {
          endpoint_id: key,
          label: s.owner_name || "local",
          is_local: state.info && key === state.info.node_id,
          online: true,
          sessions: [],
        });
      }
      groups.get(key).sessions.push(s);
    }

    const hasRemoteOnline = getOnlineRemotePeers().length > 0;

    for (const g of groups.values()) {
      if (filter && g.sessions.length === 0) continue;
      const sec = document.createElement("div");
      sec.className = "group-section";

      const hdr = document.createElement("div");
      hdr.className = "group-header";
      const dotClass = g.online ? "dot-running" : "dot-cold";
      const statusTag = g.is_local ? "local" : g.online ? "online" : "offline";
      hdr.innerHTML = `
        <div class="group-header-left">
          <span class="dot-state ${dotClass}"></span>
          <span class="group-header-title">@${escapeHtml(g.label)}</span>
          <span class="group-header-meta">${statusTag} · ${g.sessions.length}</span>
        </div>
        <div class="group-header-actions"></div>
      `;

      const actions = hdr.querySelector(".group-header-actions");
      // Local node gets signature "Hand Off All (Shut Laptop)" shortcut when sessions + remote server exist
      if (g.is_local && g.sessions.length > 0 && hasRemoteOnline) {
        const drainBtn = document.createElement("button");
        drainBtn.type = "button";
        drainBtn.className = "group-action-btn";
        drainBtn.title = `Hand off all @${g.label} sessions to a remote server (Shut laptop)`;
        drainBtn.textContent = "↗";
        drainBtn.onclick = (e) => {
          e.stopPropagation();
          openDrainModal();
        };
        actions.appendChild(drainBtn);
      }

      const addBtn = document.createElement("button");
      addBtn.type = "button";
      addBtn.className = "group-action-btn";
      addBtn.title = `Spawn new session on @${g.label}`;
      addBtn.textContent = "+";
      addBtn.onclick = (e) => {
        e.stopPropagation();
        openNewSessionForNode(g.endpoint_id);
      };
      actions.appendChild(addBtn);

      sec.appendChild(hdr);

      const box = document.createElement("div");
      box.className = "group-items";
      if (g.sessions.length === 0) {
        const empty = document.createElement("div");
        empty.className = "group-empty";
        empty.textContent = g.online ? "No active sessions" : "Node offline";
        box.appendChild(empty);
      } else {
        for (const s of g.sessions) {
          box.appendChild(createSessionButton(s, { showOwner: false }));
        }
      }
      sec.appendChild(box);
      list.appendChild(sec);
    }
    return;
  }

  if (state.groupMode === "thread") {
    if (items.length === 0) {
      const p = document.createElement("div");
      p.className = "group-empty";
      p.textContent = filter ? "No matching threads." : "No sessions yet.";
      list.appendChild(p);
      return;
    }

    const byThread = new Map();
    for (const s of items) {
      const tid = s.thread_id || s.session_id;
      if (!byThread.has(tid)) byThread.set(tid, []);
      byThread.get(tid).push(s);
    }

    const threads = Array.from(byThread.entries()).sort((a, b) => {
      const aMax = Math.max(...a[1].map((s) => s.updated_at_ms));
      const bMax = Math.max(...b[1].map((s) => s.updated_at_ms));
      return bMax - aMax;
    });

    for (const [tid, members] of threads) {
      const nodes = Array.from(new Set(members.map((m) => m.owner_name || "local")));
      const sec = document.createElement("div");
      sec.className = "group-section";

      const hdr = document.createElement("div");
      hdr.className = "group-header";
      const nodeChain = nodes.map((n) => `@${n}`).join(" ↔ ");
      hdr.innerHTML = `
        <div class="group-header-left">
          <span class="group-header-title">${escapeHtml(nodeChain)}</span>
          <span class="group-header-meta">${members.length} ${members.length === 1 ? "agent" : "agents"}</span>
        </div>
        <span class="group-header-meta">${escapeHtml(tid.slice(0, 10))}</span>
      `;
      sec.appendChild(hdr);

      const box = document.createElement("div");
      box.className = members.length > 1 ? "group-items group-items-indented" : "group-items";
      for (const s of members) {
        box.appendChild(createSessionButton(s, { showOwner: true }));
      }
      sec.appendChild(box);
      list.appendChild(sec);
    }
    return;
  }

  if (items.length === 0) {
    const p = document.createElement("div");
    p.className = "group-empty";
    p.textContent = filter ? "No matching sessions." : "No sessions yet.";
    list.appendChild(p);
    return;
  }
  for (const s of items) {
    list.appendChild(createSessionButton(s, { showOwner: true }));
  }
}

// ── Remote Port Preview & Tunnel Lifecycle ──────────────────────────────────

function extractLoopbackPorts(text) {
  if (!text) return [];
  const regex = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0):(\d{2,5})(\/[^\s)`"'<>]*)?/gi;
  const seen = new Map();
  let match;
  while ((match = regex.exec(text)) !== null) {
    const port = Number(match[1]);
    if (port >= 1 && port <= 65535 && !seen.has(port)) {
      seen.set(port, { port, subpath: match[2] || "/", label: null });
    }
  }
  return Array.from(seen.values());
}

function collectSessionPorts(sessionId) {
  const events = state.eventsBySession.get(sessionId) || [];
  const session = state.sessions.get(sessionId);
  const byPort = new Map();

  if (session && Array.isArray(state.tunnels)) {
    for (const t of state.tunnels) {
      if (
        t.node_id === session.owner_node ||
        (session.owner_name && t.node_name === session.owner_name)
      ) {
        byPort.set(t.remote_port, {
          port: t.remote_port,
          subpath: "/",
          label: t.label || null,
          activeTunnel: true,
        });
      }
    }
  }

  let accAssistant = "";
  for (const ev of events) {
    const k = ev.kind;
    if (k.type === "port_exposed") {
      const prev = byPort.get(k.port);
      byPort.set(k.port, {
        port: k.port,
        subpath: "/",
        label: k.label || (prev && prev.label) || null,
        explicit: true,
        activeTunnel: prev ? prev.activeTunnel : false,
      });
    } else if (k.type === "message_delta" && k.channel === "assistant") {
      accAssistant += k.text;
    } else if (k.type === "turn_completed") {
      for (const hit of extractLoopbackPorts(accAssistant)) {
        if (!byPort.has(hit.port)) byPort.set(hit.port, hit);
      }
      accAssistant = "";
    }
  }
  for (const hit of extractLoopbackPorts(accAssistant)) {
    if (!byPort.has(hit.port)) byPort.set(hit.port, hit);
  }
  return Array.from(byPort.values());
}

async function refreshTunnels() {
  try {
    const list = await api("/api/tunnels");
    state.tunnels = Array.isArray(list) ? list : [];
    updatePreviewButtonBadge();
  } catch {
    // non-fatal
  }
}

function updatePreviewButtonBadge() {
  const btn = el("btn-preview");
  if (!btn || !state.activeSessionId) return;
  const ports = collectSessionPorts(state.activeSessionId);
  btn.textContent = ports.length > 0 ? `Preview (${ports.length})` : "Preview";
  btn.classList.toggle("is-active", state.preview.open && state.workbenchTab === "preview");
  renderPreviewDetectedChips(ports);
}

function updateChangesButtonBadge() {
  const btn = el("btn-changes");
  const tabBadge = el("wb-changes-count");
  const sameSession = state.changes.sessionId === state.activeSessionId;
  const count =
    sameSession && state.changes.data && Array.isArray(state.changes.data.files)
      ? state.changes.data.files.length
      : 0;
  if (btn) {
    btn.textContent = count > 0 ? `Changes (${count})` : "Changes";
    btn.classList.toggle("is-active", state.preview.open && state.workbenchTab === "changes");
  }
  if (tabBadge) {
    tabBadge.textContent = String(count);
    tabBadge.classList.toggle("hidden", count === 0);
  }
}

function syncWorkbenchUI() {
  const tab = state.workbenchTab;
  const isOpen = state.preview.open;

  const pane = el("preview-pane");
  const resizer = el("split-resizer");
  if (pane) pane.classList.toggle("hidden", !isOpen);
  if (resizer) resizer.classList.toggle("hidden", !isOpen);

  document.querySelectorAll("[data-wb-tab]").forEach((btn) => {
    const active = btn.dataset.wbTab === tab;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", String(active));
  });

  if (el("panel-changes")) el("panel-changes").classList.toggle("hidden", tab !== "changes");
  if (el("panel-terminal")) el("panel-terminal").classList.toggle("hidden", tab !== "terminal");
  if (el("panel-preview")) el("panel-preview").classList.toggle("hidden", tab !== "preview");

  if (el("btn-changes")) el("btn-changes").classList.toggle("is-active", isOpen && tab === "changes");
  if (el("btn-terminal")) el("btn-terminal").classList.toggle("is-active", isOpen && tab === "terminal");
  if (el("btn-preview")) el("btn-preview").classList.toggle("is-active", isOpen && tab === "preview");

  applyLayoutClasses();
}

function openWorkbenchDrawer(tab) {
  if (!state.activeSessionId) return;
  if (isNarrowDesktop() && !state.sidebarCollapsed) {
    state.sidebarAutoCollapsedByPreview = true;
    setSidebarCollapsed(true, { manual: false });
  }
  if (isMobileViewport()) {
    state.mobileShowPreview = true;
  }
  state.preview.open = true;
  state.workbenchTab = tab;
  syncWorkbenchUI();

  if (tab === "changes") {
    refreshSessionChanges(state.activeSessionId);
  } else if (tab === "terminal") {
    if (state.terminal.sessionId !== state.activeSessionId || !state.terminal.connected) {
      connectTerminal(state.activeSessionId);
    }
    setTimeout(() => el("term-screen")?.focus(), 40);
  } else if (tab === "preview") {
    const active = state.sessions.get(state.activeSessionId);
    if (
      !state.preview.tunnel ||
      (active && state.preview.nodeId !== active.owner_node)
    ) {
      const ports = collectSessionPorts(state.activeSessionId);
      const initialPort = ports.length > 0 ? ports[0].port : null;
      const initialSubpath = ports.length > 0 ? ports[0].subpath : "/";
      openRemotePreview(
        active ? active.owner_node : null,
        active ? active.owner_name : null,
        initialPort,
        initialSubpath
      );
    }
  }
}

function toggleWorkbenchTab(tab) {
  if (!state.activeSessionId) return;
  if (state.preview.open && state.workbenchTab === tab) {
    closeRemotePreview();
  } else {
    openWorkbenchDrawer(tab);
  }
}

// ── Pillar 1: Live Git Changes / Diff -> Commit / Revert / Pull-Back ────────

function statusGlyph(st) {
  switch (st) {
    case "added":
      return "A";
    case "deleted":
      return "D";
    case "renamed":
      return "R";
    case "untracked":
      return "?";
    default:
      return "M";
  }
}

function extractFileDiffSection(fullDiff, filePath) {
  if (!fullDiff || !filePath) return fullDiff || "";
  const sections = String(fullDiff).split(/(?=^diff --git )/m);
  const needleA = `a/${filePath}`;
  const needleB = `b/${filePath}`;
  const matched = sections.filter(
    (sec) => sec.includes(needleB) || sec.includes(needleA)
  );
  return matched.length > 0 ? matched.join("\n") : fullDiff;
}

function renderChangesPanel() {
  const data = state.changes.data;
  const active = state.sessions.get(state.activeSessionId);
  const branchEl = el("changes-branch-pill");
  const headEl = el("changes-head-pill");
  const pullBtn = el("btn-changes-pull");
  const filesEl = el("changes-files");
  const diffPre = el("changes-diff-pre");
  const commitInput = el("commit-message-input");
  const commitBtn = el("btn-commit-submit");

  updateChangesButtonBadge();

  if (!filesEl || !diffPre) return;

  if (state.changes.loading && !data) {
    filesEl.innerHTML = `<div class="changes-empty">Inspecting workspace git status…</div>`;
    diffPre.textContent = "";
    return;
  }

  if (!data || !data.is_git) {
    if (branchEl) branchEl.textContent = "not git";
    if (headEl) headEl.textContent = active ? formatWorkspaceTail(active.workspace_path) : "";
    if (pullBtn) pullBtn.classList.add("hidden");
    filesEl.innerHTML = `<div class="changes-empty">This session workspace is not a git repository.</div>`;
    diffPre.textContent = "";
    if (commitInput) commitInput.disabled = true;
    if (commitBtn) commitBtn.disabled = true;
    return;
  }

  const branchLabel = data.branch || "HEAD";
  const headShort = data.head_commit ? data.head_commit.slice(0, 8) : "unborn";
  const aheadBehind =
    data.ahead || data.behind ? ` ↑${data.ahead} ↓${data.behind}` : "";
  if (branchEl) branchEl.textContent = `⎇ ${branchLabel}`;
  if (headEl) headEl.textContent = `${headShort}${aheadBehind}`;

  const files = Array.isArray(data.files) ? data.files : [];
  const isRemote = Boolean(active && state.info && active.owner_node !== state.info.node_id);
  const isWorktree = Boolean(
    active &&
      (String(active.workspace_path || "").includes("worktree") ||
        String(active.workspace_path || "").includes(".wisp"))
  );
  if (pullBtn) {
    pullBtn.classList.toggle("hidden", !(files.length > 0 && (isRemote || isWorktree)));
  }

  if (commitInput) commitInput.disabled = files.length === 0;
  if (commitBtn) commitBtn.disabled = files.length === 0;

  filesEl.innerHTML = "";
  if (files.length === 0) {
    filesEl.innerHTML = `<div class="changes-empty">Working tree clean — no uncommitted changes.</div>`;
    diffPre.textContent = "(Working tree clean)";
    return;
  }

  if (
    state.changes.selectedFile &&
    !files.some((f) => f.path === state.changes.selectedFile)
  ) {
    state.changes.selectedFile = null;
  }

  // "All files" aggregate row
  const allRow = document.createElement("div");
  allRow.className = `change-file-row ${state.changes.selectedFile === null ? "active" : ""}`;
  allRow.innerHTML = `
    <span class="change-file-left">
      <span class="change-status-tag change-status-renamed">*</span>
      <span class="change-file-path">All changed files (${files.length})</span>
    </span>
  `;
  allRow.onclick = () => {
    state.changes.selectedFile = null;
    renderChangesPanel();
  };
  filesEl.appendChild(allRow);

  for (const f of files) {
    const row = document.createElement("div");
    row.className = `change-file-row ${state.changes.selectedFile === f.path ? "active" : ""}`;
    const glyph = statusGlyph(f.status);
    const insHtml = f.insertions > 0 ? `<span class="stat-ins">+${f.insertions}</span>` : "";
    const delHtml = f.deletions > 0 ? `<span class="stat-del">-${f.deletions}</span>` : "";
    row.innerHTML = `
      <span class="change-file-left" title="${escapeHtml(f.path)}">
        <span class="change-status-tag change-status-${escapeHtml(f.status)}">${glyph}</span>
        <span class="change-file-path">${escapeHtml(f.path)}</span>
      </span>
      <span class="change-file-right">
        <span class="change-stats">${insHtml}${delHtml}</span>
      </span>
    `;
    const revBtn = document.createElement("button");
    revBtn.type = "button";
    revBtn.className = "btn btn-danger-ghost btn-xs";
    revBtn.textContent = "Revert";
    revBtn.title = `Discard changes to ${f.path}`;
    revBtn.onclick = async (e) => {
      e.stopPropagation();
      await revertWorkspaceFile(f.path);
    };
    row.querySelector(".change-file-right").appendChild(revBtn);

    row.onclick = () => {
      state.changes.selectedFile = f.path;
      renderChangesPanel();
    };
    filesEl.appendChild(row);
  }

  const diffText = state.changes.selectedFile
    ? extractFileDiffSection(data.diff, state.changes.selectedFile)
    : data.diff;
  if (diffText && diffText.trim()) {
    diffPre.innerHTML = renderDiffLinesHtml(diffText);
  } else {
    diffPre.textContent = "(Binary or empty diff)";
  }
}

async function refreshSessionChanges(sessionId, { silent = false } = {}) {
  if (!sessionId) return;
  if (!silent) {
    state.changes.loading = true;
    if (state.changes.sessionId !== sessionId) {
      state.changes.data = null;
      state.changes.selectedFile = null;
    }
    state.changes.sessionId = sessionId;
    renderChangesPanel();
  }
  try {
    const data = await api(`/api/sessions/${sessionId}/diff`);
    if (sessionId !== state.activeSessionId) return;
    state.changes.sessionId = sessionId;
    state.changes.data = data;
    state.changes.loading = false;
    renderChangesPanel();
  } catch (err) {
    if (sessionId !== state.activeSessionId) return;
    state.changes.loading = false;
    if (!silent) {
      showToast(`Diff error: ${err.message}`);
      renderChangesPanel();
    }
  }
}

async function revertWorkspaceFile(filePath) {
  const sid = state.activeSessionId;
  if (!sid) return;
  try {
    await api(`/api/sessions/${sid}/revert`, {
      method: "POST",
      body: JSON.stringify({ path: filePath }),
    });
    showToast(`Reverted ${filePath}`);
    await refreshSessionChanges(sid);
  } catch (err) {
    showToast(`Revert failed: ${err.message}`);
  }
}

async function commitWorkspaceChanges(message) {
  const sid = state.activeSessionId;
  if (!sid || !message.trim()) return;
  const paths = state.changes.selectedFile ? [state.changes.selectedFile] : [];
  try {
    const res = await api(`/api/sessions/${sid}/commit`, {
      method: "POST",
      body: JSON.stringify({ message: message.trim(), paths }),
    });
    el("commit-message-input").value = "";
    showToast(`Committed ${res.commit_hash.slice(0, 8)} — ${res.summary}`);
    await refreshSessionChanges(sid);
  } catch (err) {
    showToast(`Commit failed: ${err.message}`);
  }
}

async function pullSessionChangesBack() {
  const sid = state.activeSessionId;
  if (!sid) return;
  const btn = el("btn-changes-pull");
  const prev = btn ? btn.textContent : "";
  if (btn) {
    btn.disabled = true;
    btn.textContent = "Pulling…";
  }
  try {
    const res = await api(`/api/sessions/${sid}/pull-back`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    showToast(
      `Pulled ${res.files_changed} file(s) (${formatBytes(res.patch_bytes)}) → ${formatWorkspaceTail(res.applied_to)}`
    );
  } catch (err) {
    showToast(`Pull back failed: ${err.message}`);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = prev;
    }
  }
}

// ── Pillar 3: Embedded Interactive Shell / Remote PTY (ANSI SGR Renderer) ───

function sanitizeAndRenderAnsi(raw) {
  // Remove OSC title sequences (`\x1b]...\x07` or `\x1b]...\x1b\\`)
  let s = String(raw || "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    // Remove bracketed-paste / CSI sequences other than SGR (`m`)
    .replace(/\x1b\[[0-9;?]*[A-LN-Za-ln-z]/g, "")
    .replace(/\x1b[()][A-Za-z0-9]/g, "");

  // Interpret \r\n -> \n, lone \r overwrites current line, \b erases previous char
  const lines = [""];
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "\n") {
      lines.push("");
    } else if (ch === "\r") {
      if (s[i + 1] === "\n") {
        i++;
        lines.push("");
      } else {
        lines[lines.length - 1] = "";
      }
    } else if (ch === "\b") {
      const cur = lines[lines.length - 1];
      if (cur.length > 0) lines[lines.length - 1] = cur.slice(0, -1);
    } else {
      lines[lines.length - 1] += ch;
    }
  }
  const normalized = lines.slice(-600).join("\n");

  // Render ANSI SGR `\x1b[...m` spans safely
  const parts = normalized.split(/(\x1b\[[0-9;]*m)/g);
  let fg = null;
  let bold = false;
  let dim = false;
  let html = "";

  for (const part of parts) {
    if (part.startsWith("\x1b[") && part.endsWith("m")) {
      const codes = part
        .slice(2, -1)
        .split(";")
        .map((n) => (n === "" ? 0 : Number(n)));
      for (const c of codes) {
        if (c === 0) {
          fg = null;
          bold = false;
          dim = false;
        } else if (c === 1) {
          bold = true;
        } else if (c === 2) {
          dim = true;
        } else if (c === 22) {
          bold = false;
          dim = false;
        } else if ((c >= 30 && c <= 37) || (c >= 90 && c <= 97)) {
          fg = c;
        } else if (c === 39) {
          fg = null;
        }
      }
      continue;
    }
    if (!part) continue;
    const esc = escapeHtml(part);
    const cls = [];
    if (bold) cls.push("ansi-bold");
    if (dim) cls.push("ansi-dim");
    if (fg !== null) cls.push(`ansi-fg-${fg}`);
    html += cls.length > 0 ? `<span class="${cls.join(" ")}">${esc}</span>` : esc;
  }
  return html;
}

function renderTermScreen() {
  const screen = el("term-screen");
  if (!screen) return;
  screen.innerHTML = sanitizeAndRenderAnsi(state.terminal.raw);
  screen.scrollTop = screen.scrollHeight;
}

function disconnectTerminal() {
  if (state.terminal.ws) {
    try {
      state.terminal.ws.onclose = null;
      state.terminal.ws.close();
    } catch {
      // ignore
    }
    state.terminal.ws = null;
  }
  state.terminal.connected = false;
  const dot = el("term-status-dot");
  if (dot) dot.classList.remove("online");
}

function sendTermInput(data) {
  const ws = state.terminal.ws;
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify({ type: "input", data }));
}

function connectTerminal(sessionId) {
  disconnectTerminal();
  if (!sessionId) return;

  const s = state.sessions.get(sessionId);
  const label = el("term-title-label");
  if (label && s) {
    label.textContent = `@${s.owner_name || "local"} · ${formatWorkspaceTail(s.workspace_path)}`;
    label.title = s.workspace_path;
  }

  const screen = el("term-screen");
  const w = screen ? screen.clientWidth : 440;
  const h = screen ? screen.clientHeight : 420;
  const cols = Math.max(60, Math.min(180, Math.floor((w - 24) / 7.4) || 90));
  const rows = Math.max(16, Math.min(60, Math.floor((h - 20) / 18) || 26));

  state.terminal.sessionId = sessionId;
  state.terminal.raw = `\x1b[90mConnecting shell on @${(s && s.owner_name) || "local"}…\x1b[0m\n`;
  renderTermScreen();

  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(
    `${proto}//${location.host}/ws/terminal/${encodeURIComponent(sessionId)}?cols=${cols}&rows=${rows}`
  );
  state.terminal.ws = ws;

  ws.onopen = () => {
    if (state.terminal.ws !== ws) return;
    state.terminal.connected = true;
    state.terminal.raw = "";
    const dot = el("term-status-dot");
    if (dot) dot.classList.add("online");
    renderTermScreen();
  };

  ws.onmessage = (evt) => {
    if (state.terminal.ws !== ws) return;
    try {
      const msg = JSON.parse(evt.data);
      if (msg.type === "output" && typeof msg.data === "string") {
        state.terminal.raw += msg.data;
        if (state.terminal.raw.length > 160000) {
          state.terminal.raw = state.terminal.raw.slice(-120000);
        }
        renderTermScreen();
      } else if (msg.type === "exited") {
        state.terminal.raw += `\n\x1b[90m[shell exited with code ${msg.code}]\x1b[0m\n`;
        state.terminal.connected = false;
        el("term-status-dot")?.classList.remove("online");
        renderTermScreen();
      } else if (msg.type === "error") {
        state.terminal.raw += `\n\x1b[31m[pty error: ${msg.message}]\x1b[0m\n`;
        renderTermScreen();
      }
    } catch {
      // ignore malformed frame
    }
  };

  ws.onclose = () => {
    if (state.terminal.ws !== ws) return;
    state.terminal.connected = false;
    el("term-status-dot")?.classList.remove("online");
  };
}

// ── Pillar 4: Remote Port Preview (HTTP + WebSocket/HMR Proxy | Direct) ─────

function renderPreviewDetectedChips(ports) {
  const holder = el("preview-detected-chips");
  if (!holder) return;
  holder.innerHTML = "";
  const active = state.sessions.get(state.activeSessionId);
  const nodeId = state.preview.nodeId || (active && active.owner_node) || "";
  const nodeName = state.preview.nodeName || (active && active.owner_name) || "local";
  for (const p of ports) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "chip";
    chip.style.cssText = "font-family:var(--font-mono);font-size:11px;padding:2px 8px;";
    const prefix = p.activeTunnel ? "● " : "";
    chip.textContent = p.label ? `${prefix}:${p.port} (${p.label})` : `${prefix}:${p.port}`;
    chip.onclick = () => openRemotePreview(nodeId, nodeName, p.port, p.subpath || "/");
    holder.appendChild(chip);
  }
}

function showPreviewPlaceholder(title, copy) {
  const ph = el("preview-placeholder");
  const frame = el("preview-iframe");
  if (el("preview-placeholder-title")) el("preview-placeholder-title").textContent = title;
  if (el("preview-placeholder-copy")) el("preview-placeholder-copy").innerHTML = copy;
  if (ph) ph.classList.remove("hidden");
  if (frame) {
    frame.classList.add("hidden");
    frame.src = "about:blank";
  }
}

function showPreviewIframe(url) {
  const ph = el("preview-placeholder");
  const frame = el("preview-iframe");
  if (ph) ph.classList.add("hidden");
  if (frame) {
    frame.classList.remove("hidden");
    frame.src = url;
  }
}

function applyPreviewModeUrl() {
  const tun = state.preview.tunnel;
  document.querySelectorAll("[data-preview-mode]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.previewMode === state.preview.mode);
  });
  if (!tun) return;
  const cleanSub = (state.preview.subpath || "/").replace(/^\/+/, "");
  const targetUrl =
    state.preview.mode === "direct"
      ? `${tun.local_url}/${cleanSub}`
      : `${tun.preview_path}${cleanSub}`;
  if (el("link-preview-tab")) el("link-preview-tab").href = targetUrl;
  const statusEl = el("preview-tunnel-status");
  if (statusEl) {
    const modeTag = state.preview.mode === "direct" ? "Direct" : "Proxy";
    statusEl.innerHTML = `● ${modeTag} <a href="${escapeHtml(tun.local_url)}" target="_blank" rel="noopener"><code>${escapeHtml(tun.local_url)}</code></a> → @${escapeHtml(tun.node_name)}:${tun.remote_port}`;
  }
  showPreviewIframe(targetUrl);
}

async function openRemotePreview(nodeId, nodeName, port, subpath = "/") {
  const pane = el("preview-pane");
  if (!pane) return;
  const active = state.sessions.get(state.activeSessionId);
  const resolvedNodeId =
    nodeId || (active && active.owner_node) || (state.info && state.info.node_id) || "";
  const resolvedNodeName =
    nodeName || (active && active.owner_name) || (state.info && state.info.node_name) || "local";

  if (isNarrowDesktop() && !state.sidebarCollapsed) {
    state.sidebarAutoCollapsedByPreview = true;
    setSidebarCollapsed(true, { manual: false });
  }
  if (isMobileViewport()) {
    state.mobileShowPreview = true;
  }

  state.preview.open = true;
  state.workbenchTab = "preview";
  state.preview.nodeId = resolvedNodeId;
  state.preview.nodeName = resolvedNodeName;
  el("preview-node-badge").textContent = `@${resolvedNodeName}`;
  syncWorkbenchUI();
  updatePreviewButtonBadge();

  const targetPort = Number(port);
  if (!targetPort || targetPort < 1 || targetPort > 65535) {
    el("preview-tunnel-controls").classList.add("hidden");
    showPreviewPlaceholder(
      `Preview @${resolvedNodeName}`,
      `Enter a port running on <code>@${escapeHtml(resolvedNodeName)}</code> (e.g. 3000, 5173, 8080) to preview it right here.`
    );
    el("preview-port-input").focus();
    return;
  }

  state.preview.port = targetPort;
  state.preview.subpath = subpath || "/";
  el("preview-port-input").value = String(targetPort);
  const statusEl = el("preview-tunnel-status");
  statusEl.textContent = `Connecting to @${resolvedNodeName}:${targetPort}…`;

  try {
    const tunnel = await api("/api/tunnels", {
      method: "POST",
      body: JSON.stringify({
        node: resolvedNodeId,
        remote_port: targetPort,
        label: `preview@${resolvedNodeName}`,
      }),
    });
    state.preview.tunnel = tunnel;
    el("preview-tunnel-controls").classList.remove("hidden");
    applyPreviewModeUrl();
    refreshTunnels();
  } catch (err) {
    state.preview.tunnel = null;
    el("preview-tunnel-controls").classList.add("hidden");
    statusEl.textContent = `Connection error: ${err.message}`;
    showPreviewPlaceholder(
      "Could not connect to preview",
      `${escapeHtml(err.message)}. Make sure a dev server is listening on port <code>${targetPort}</code> on <code>@${escapeHtml(resolvedNodeName)}</code>.`
    );
    showToast(`Could not open preview: ${err.message}`);
  }
}

function closeRemotePreview() {
  state.preview.open = false;
  state.mobileShowPreview = false;
  disconnectTerminal();
  showPreviewPlaceholder(
    "Web Preview",
    `Enter a port running on this machine or click a detected port above.`
  );
  if (state.sidebarAutoCollapsedByPreview) {
    state.sidebarAutoCollapsedByPreview = false;
    setSidebarCollapsed(false, { manual: false });
  }
  updatePreviewButtonBadge();
  updateChangesButtonBadge();
  syncWorkbenchUI();
}

async function stopActiveTunnel() {
  const tun = state.preview.tunnel;
  if (!tun) return;
  try {
    await api(`/api/tunnels/${encodeURIComponent(tun.tunnel_id)}`, { method: "DELETE" });
    state.preview.tunnel = null;
    el("preview-tunnel-controls").classList.add("hidden");
    el("preview-tunnel-status").textContent = `Preview stopped (@${tun.node_name}:${tun.remote_port})`;
    showPreviewPlaceholder(
      "Preview stopped",
      `Stopped forwarding port <code>${tun.remote_port}</code>. You can reopen it anytime above.`
    );
    await refreshTunnels();
    showToast(`Stopped preview for @${tun.node_name}:${tun.remote_port}`);
  } catch (err) {
    showToast(`Failed stopping preview: ${err.message}`);
  }
}

// ── Pillar 2: Phone / Remote Access QR Pairing, PWA & Approval Push Alerts ──

function updateAlertsPermissionUI() {
  const badge = el("alerts-perm-badge");
  const osToggle = el("toggle-os-alerts");
  const chimeToggle = el("toggle-chime");
  if (osToggle) osToggle.checked = state.alerts.enabled;
  if (chimeToggle) chimeToggle.checked = state.alerts.chime;
  if (!badge) return;
  if (typeof Notification === "undefined") {
    badge.textContent = "unsupported";
    badge.className = "tier-badge tier-2";
    return;
  }
  const p = Notification.permission;
  badge.textContent = p;
  badge.className =
    p === "granted"
      ? "tier-badge tier-1"
      : p === "denied"
        ? "tier-badge tier-warn"
        : "tier-badge tier-2";
}

function playApprovalChime() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    [587.33, 880].forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, now + i * 0.11);
      gain.gain.exponentialRampToValueAtTime(0.06, now + i * 0.11 + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.11 + 0.16);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + i * 0.11);
      osc.stop(now + i * 0.11 + 0.18);
    });
  } catch {
    // ignore autoplay restriction
  }
}

function fireApprovalNotification({ title, body, sessionId }) {
  if (state.alerts.chime) playApprovalChime();
  if (!state.alerts.enabled || typeof Notification === "undefined") return;
  if (Notification.permission !== "granted") return;

  const opts = {
    body,
    tag: sessionId ? `wisp-apr-${sessionId}` : "wisp-alert",
    icon: "/icon.svg",
    data: { session_id: sessionId || null },
  };
  if (navigator.serviceWorker && navigator.serviceWorker.ready) {
    navigator.serviceWorker.ready
      .then((reg) => {
        if (reg && reg.showNotification) return reg.showNotification(title, opts);
        new Notification(title, opts);
      })
      .catch(() => {
        try {
          new Notification(title, opts);
        } catch {
          // ignore
        }
      });
  } else {
    try {
      const n = new Notification(title, opts);
      n.onclick = () => {
        window.focus();
        if (sessionId) selectSession(sessionId);
      };
    } catch {
      // ignore
    }
  }
}

function updateDocumentTitleBadge() {
  const urgentCount = getAttentionSessions().length;
  document.title = urgentCount > 0 ? `(${urgentCount}) wisp` : "wisp";
}

// ── Unified Connect Device & Harnesses Modal (Nodes | Phone | Harnesses) ────

function flashClientPairedBanner(client) {
  const banner = el("remote-paired-banner");
  if (!banner || !client) return;
  const ipNote = client.ip ? ` (${client.ip})` : "";
  banner.textContent = `✓ Paired ${client.label}${ipNote} — ready to monitor & approve agents`;
  banner.classList.remove("hidden");
  clearTimeout(flashClientPairedBanner._t);
  flashClientPairedBanner._t = setTimeout(() => banner.classList.add("hidden"), 10000);
}

function getEffectiveOrigins() {
  const detected = (state.auth && Array.isArray(state.auth.detected_origins))
    ? state.auth.detected_origins
    : [];
  const nonLoopback = detected.filter((o) => o.kind !== "loopback");
  return nonLoopback.length > 0 ? nonLoopback : detected;
}

function renderOriginPills() {
  const holder = el("remote-origin-pills");
  if (!holder) return;
  const origins = getEffectiveOrigins();
  holder.innerHTML = "";
  if (origins.length === 0) return;

  if (!state.selectedOrigin || !origins.some((o) => o.url === state.selectedOrigin)) {
    const rec = origins.find((o) => o.recommended) || origins[0];
    state.selectedOrigin = rec ? rec.url : null;
  }

  for (const o of origins) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `origin-pill ${o.url === state.selectedOrigin ? "active" : ""}`;
    btn.textContent = o.label;
    btn.title = o.url;
    btn.onclick = () => {
      state.selectedOrigin = o.url;
      const inp = el("remote-origin-input");
      if (inp) inp.value = "";
      renderOriginPills();
      generateMobilePairQr(o.url);
    };
    holder.appendChild(btn);
  }
}

function renderPairedClientsList() {
  const list = el("paired-clients-list");
  if (!list) return;
  const clients = (state.auth && Array.isArray(state.auth.paired_clients))
    ? state.auth.paired_clients
    : [];
  list.innerHTML = "";
  if (clients.length === 0) {
    list.innerHTML = `<div class="preflight-box mono-subtle">No phones or remote browsers paired yet. Scan the QR code above with your phone camera.</div>`;
    return;
  }
  for (const c of clients) {
    const row = document.createElement("div");
    row.className = "preflight-box";
    const meta = [c.ip || null, c.paired_at_ms ? formatTime(c.paired_at_ms) : null]
      .filter(Boolean)
      .join(" · ");
    row.innerHTML = `
      <div class="preflight-row">
        <div>
          <strong>${escapeHtml(c.label || "Remote Browser")}</strong>
          <div class="mono-subtle">${escapeHtml(meta || c.client_id)}</div>
        </div>
        <button type="button" class="btn btn-danger-ghost btn-xs" data-revoke-client="${escapeHtml(c.client_id)}">Revoke</button>
      </div>
    `;
    const btn = row.querySelector("[data-revoke-client]");
    btn.onclick = async () => {
      try {
        state.auth = await api(`/api/auth/clients/${encodeURIComponent(c.client_id)}/revoke`, {
          method: "POST",
        });
        renderPhonePanel();
        showToast(`Revoked ${c.label}`);
      } catch (err) {
        showToast(`Revoke failed: ${err.message}`);
      }
    };
    list.appendChild(row);
  }
}

function renderPhonePanel() {
  updateAlertsPermissionUI();
  const box = el("remote-status-box");
  const cta = el("remote-enable-cta");
  const qrWrap = el("remote-qr-container");
  const disableBtn = el("btn-disable-remote");
  const auth = state.auth;
  if (!auth) return;

  if (box) {
    const modeBadge = auth.remote_access_enabled
      ? `<span class="tier-badge tier-1">Phone Access On</span>`
      : `<span class="tier-badge tier-2">This Computer Only</span>`;
    const authPolicy = auth.require_auth_always
      ? "Token required for all connections"
      : auth.remote_access_enabled
        ? "This computer stays signed in · Phones require scanning the QR code"
        : "Only accessible from this computer right now";
    box.innerHTML = `
      <div class="preflight-row">
        <span><strong>Status</strong></span>
        ${modeBadge}
      </div>
      <div class="mono-subtle">${escapeHtml(authPolicy)}</div>
    `;
  }

  const originInput = el("remote-origin-input");
  if (originInput && !originInput.value && auth.public_url) {
    originInput.value = auth.public_url;
  }

  if (cta) cta.classList.toggle("hidden", Boolean(auth.remote_access_enabled));
  if (qrWrap) qrWrap.classList.toggle("hidden", !auth.remote_access_enabled);
  if (disableBtn) disableBtn.classList.toggle("hidden", !auth.lan_listener_active);

  renderOriginPills();
  renderPairedClientsList();
}

async function refreshAuthStatus() {
  try {
    state.auth = await api("/api/auth/status");
    renderPhonePanel();
  } catch {
    // non-fatal
  }
}

async function generateMobilePairQr(explicitOrigin = null) {
  if (state.auth && !state.auth.remote_access_enabled && !explicitOrigin) {
    return;
  }
  const originInput = el("remote-origin-input");
  const customOrigin = explicitOrigin || (originInput ? originInput.value.trim() : "") || state.selectedOrigin || "";
  try {
    const link = await api("/api/auth/mobile-link", {
      method: "POST",
      body: JSON.stringify({ origin: customOrigin || null }),
    });
    el("remote-qr-svg").innerHTML = link.qr_svg;
    el("remote-pair-url").value = link.pair_url;
    el("remote-token-preview").textContent = `Token ${link.bearer_token_preview}`;
    el("remote-qr-expiry").textContent = `Valid until ${formatTime(link.expires_at_ms)} · single use`;
    el("remote-qr-section").classList.remove("hidden");
  } catch (err) {
    showToast(`Failed generating QR: ${err.message}`);
  }
}

// ── LAN Auto-Discovery & SAS Pairing ────────────────────────────────────────

function renderLanPendingRequests() {
  const modalBox = el("lan-pending-box");
  const globalBanner = el("lan-pair-banner");
  const reqs = Array.isArray(state.lanPendingRequests) ? state.lanPendingRequests : [];

  const incoming = reqs.filter((r) => r.direction === "incoming");
  if (globalBanner) {
    if (incoming.length === 0) {
      globalBanner.classList.add("hidden");
      globalBanner.innerHTML = "";
    } else {
      const r = incoming[0];
      globalBanner.classList.remove("hidden");
      globalBanner.innerHTML = `
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          <span><strong>@${escapeHtml(r.remote_name)}</strong> on your LAN wants to pair · Verify code:</span>
          <span class="sas-code-pill">${escapeHtml(r.sas_code)}</span>
        </div>
        <div style="display:flex;align-items:center;gap:6px;">
          <button type="button" class="btn btn-allow btn-xs" id="btn-banner-approve-lan">Approve</button>
          <button type="button" class="btn btn-danger-ghost btn-xs" id="btn-banner-decline-lan">Decline</button>
        </div>
      `;
      el("btn-banner-approve-lan").onclick = () => approveLanPair(r.request_id);
      el("btn-banner-decline-lan").onclick = () => declineLanPair(r.request_id);
    }
  }

  if (!modalBox) return;
  if (reqs.length === 0) {
    modalBox.classList.add("hidden");
    modalBox.innerHTML = "";
    return;
  }

  modalBox.classList.remove("hidden");
  modalBox.innerHTML = "";
  for (const r of reqs) {
    const card = document.createElement("div");
    card.className = "preflight-box";
    if (r.direction === "incoming") {
      card.innerHTML = `
        <div class="preflight-row">
          <span><strong>@${escapeHtml(r.remote_name)}</strong> wants to pair</span>
          <span class="sas-code-pill">${escapeHtml(r.sas_code)}</span>
        </div>
        <div class="preflight-row">
          <span class="mono-subtle">Confirm this 6-digit code matches on @${escapeHtml(r.remote_name)}</span>
          <div style="display:flex;gap:6px;">
            <button type="button" class="btn btn-allow btn-xs" data-approve="${escapeHtml(r.request_id)}">Approve</button>
            <button type="button" class="btn btn-danger-ghost btn-xs" data-decline="${escapeHtml(r.request_id)}">Decline</button>
          </div>
        </div>
      `;
      card.querySelector("[data-approve]").onclick = () => approveLanPair(r.request_id);
      card.querySelector("[data-decline]").onclick = () => declineLanPair(r.request_id);
    } else {
      card.innerHTML = `
        <div class="preflight-row">
          <span>Waiting for <strong>@${escapeHtml(r.remote_name)}</strong> to approve…</span>
          <span class="sas-code-pill">${escapeHtml(r.sas_code)}</span>
        </div>
        <div class="preflight-row">
          <span class="mono-subtle">Approve on @${escapeHtml(r.remote_name)} or run <code>wisp pair --approve ${escapeHtml(r.sas_code)}</code></span>
          <button type="button" class="btn btn-ghost btn-xs" data-cancel="${escapeHtml(r.request_id)}">Cancel</button>
        </div>
      `;
      card.querySelector("[data-cancel]").onclick = () => declineLanPair(r.request_id);
    }
    modalBox.appendChild(card);
  }
}

function renderLanPeers() {
  const list = el("lan-peers-list");
  if (!list) return;
  const peers = Array.isArray(state.lanPeers) ? state.lanPeers : [];
  list.innerHTML = "";

  if (peers.length === 0) {
    list.innerHTML = `<div class="preflight-box mono-subtle">Listening for nearby Wisp nodes on your Wi-Fi / LAN… Start Wisp on another computer on the same network and it will appear here automatically.</div>`;
    return;
  }

  for (const p of peers) {
    const alreadyPaired = Boolean(p.already_paired || state.peers.has(p.endpoint_id));
    const pendingOut = state.lanPendingRequests.find(
      (r) => r.remote_endpoint_id === p.endpoint_id && r.direction === "outgoing"
    );
    const card = document.createElement("div");
    card.className = "peer-card";
    const driversStr = Array.isArray(p.drivers_ready) && p.drivers_ready.length > 0
      ? ` · ${p.drivers_ready.join(", ")}`
      : "";
    card.innerHTML = `
      <div class="peer-card-top">
        <div>
          <strong style="font-size:12.5px;">@${escapeHtml(p.node_name)}</strong>
          <div class="mono-subtle">${escapeHtml(p.lan_ip)}:${p.http_port}${escapeHtml(driversStr)}</div>
        </div>
        <div class="lan-peer-action"></div>
      </div>
    `;
    const slot = card.querySelector(".lan-peer-action");
    if (alreadyPaired) {
      slot.innerHTML = `<span class="tier-badge tier-1">Paired</span>`;
    } else if (pendingOut) {
      slot.innerHTML = `<span class="sas-code-pill">${escapeHtml(pendingOut.sas_code)}</span>`;
    } else {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn btn-primary btn-xs";
      btn.textContent = "Pair";
      btn.onclick = () => proposeLanPair(p.endpoint_id);
      slot.appendChild(btn);
    }
    list.appendChild(card);
  }
}

async function refreshLanPeers() {
  try {
    const resp = await api("/api/lan/peers");
    state.lanPeers = Array.isArray(resp.peers) ? resp.peers : [];
    state.lanPendingRequests = Array.isArray(resp.pending_requests) ? resp.pending_requests : [];
    renderLanPendingRequests();
    renderLanPeers();
  } catch {
    // non-fatal
  }
}

async function proposeLanPair(endpointId) {
  try {
    const req = await api("/api/lan/pair", {
      method: "POST",
      body: JSON.stringify({ endpoint_id: endpointId }),
    });
    state.lanPendingRequests = [
      ...state.lanPendingRequests.filter((r) => r.request_id !== req.request_id),
      req,
    ];
    renderLanPendingRequests();
    renderLanPeers();
    showToast(`Verify code ${req.sas_code} on @${req.remote_name}`);
  } catch (err) {
    showToast(`LAN pair failed: ${err.message}`);
  }
}

async function approveLanPair(requestId) {
  try {
    const peer = await api(`/api/lan/pair/${encodeURIComponent(requestId)}/approve`, {
      method: "POST",
    });
    state.lanPendingRequests = state.lanPendingRequests.filter((r) => r.request_id !== requestId);
    renderLanPendingRequests();
    await refreshPeers().catch(() => {});
    await refreshLanPeers().catch(() => {});
    const sessions = await api("/api/sessions").catch(() => []);
    for (const s of sessions) state.sessions.set(s.session_id, s);
    renderSessionList();
    renderAttentionInbox();
    showToast(`Paired with @${peer.label}`);
  } catch (err) {
    showToast(`Approve failed: ${err.message}`);
  }
}

async function declineLanPair(requestId) {
  try {
    await api(`/api/lan/pair/${encodeURIComponent(requestId)}/decline`, { method: "POST" });
  } catch {
    // ignore
  }
  state.lanPendingRequests = state.lanPendingRequests.filter((r) => r.request_id !== requestId);
  renderLanPendingRequests();
  renderLanPeers();
}

// ── Harnesses Diagnostics & 1-Click Setup PTY ───────────────────────────────

function driverHealthMeta(d) {
  const h = d.health || (d.available ? "ready" : "not_installed");
  switch (h) {
    case "ready":
      return { text: "Ready", cls: "tier-badge tier-1", key: "ready" };
    case "needs_auth":
      return { text: "Sign in needed", cls: "tier-badge tier-warn", key: "needs_auth" };
    case "broken":
      return { text: "Broken", cls: "tier-badge tier-danger", key: "broken" };
    default:
      return { text: "Not installed", cls: "tier-badge tier-2", key: "not_installed" };
  }
}

function renderHarnessesPanel() {
  const list = el("harnesses-list");
  if (!list) return;
  const drivers = (state.info && Array.isArray(state.info.drivers)) ? state.info.drivers : [];
  list.innerHTML = "";

  const ordered = [...drivers].sort((a, b) => {
    if (a.name === "mock") return 1;
    if (b.name === "mock") return -1;
    return 0;
  });

  for (const d of ordered) {
    const hm = driverHealthMeta(d);
    const card = document.createElement("div");
    card.className = "peer-card";
    const ver = d.version ? ` <span class="mono-subtle">${escapeHtml(d.version)}</span>` : "";
    const detail = d.status_detail || d.description || "";
    const pathLine = d.binary_path
      ? `<div class="mono-subtle truncate" title="${escapeHtml(d.binary_path)}">${escapeHtml(d.binary_path)}</div>`
      : "";

    card.innerHTML = `
      <div class="peer-card-top">
        <span style="display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap;">
          <strong style="font-size:13px;">${escapeHtml(d.name)}</strong>${ver}
        </span>
        <span class="${hm.cls}">${hm.text}</span>
      </div>
      <div class="mono-subtle" style="line-height:1.45;">${escapeHtml(detail)}</div>
      ${pathLine}
      <div class="harness-actions" style="display:flex;gap:6px;flex-wrap:wrap;margin-top:4px;"></div>
    `;

    const actions = card.querySelector(".harness-actions");
    if (d.install_command) {
      const btn = document.createElement("button");
      btn.type = "button";
      const isPrimary = hm.key === "not_installed" || hm.key === "broken";
      btn.className = isPrimary ? "btn btn-primary btn-xs" : "btn btn-ghost btn-xs";
      btn.textContent =
        hm.key === "not_installed"
          ? "Install"
          : hm.key === "broken"
            ? "Repair / Reinstall"
            : "Reinstall";
      btn.onclick = () =>
        openSetupTerminal(d.name, "install", `${btn.textContent} ${d.name}`);
      actions.appendChild(btn);

      if (isPrimary) {
        const copyBtn = document.createElement("button");
        copyBtn.type = "button";
        copyBtn.className = "btn btn-secondary btn-xs";
        copyBtn.textContent = "Copy Cmd";
        copyBtn.onclick = () => copyText(d.install_command, `Copied ${d.name} install command`);
        actions.appendChild(copyBtn);
      }
    }
    if (d.login_command && hm.key !== "not_installed") {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = hm.key === "needs_auth" ? "btn btn-primary btn-xs" : "btn btn-ghost btn-xs";
      btn.textContent = hm.key === "needs_auth" ? "Sign In" : "Re-authenticate";
      btn.onclick = () => openSetupTerminal(d.name, "login", `Sign in to ${d.name}`);
      actions.appendChild(btn);
    }

    if (actions.children.length === 0) {
      actions.remove();
    }
    list.appendChild(card);
  }
}

async function refreshDriversStatus({ toast = false } = {}) {
  try {
    const drivers = await api("/api/drivers/refresh", { method: "POST" });
    if (state.info && Array.isArray(drivers)) {
      state.info.drivers = drivers;
      const localPeer = state.peers.get(state.info.node_id);
      if (localPeer) {
        localPeer.drivers = drivers;
      }
      renderDrivers();
      renderPeers();
      renderHarnessesPanel();
      if (toast) showToast("Agent status updated");
    }
  } catch (err) {
    if (toast) showToast(`Refresh failed: ${err.message}`);
  }
}

function renderSetupTermScreen() {
  const screen = el("setup-term-screen");
  if (!screen) return;
  screen.innerHTML = sanitizeAndRenderAnsi(state.setupTerm.raw);
  screen.scrollTop = screen.scrollHeight;
}

function sendSetupTermInput(data) {
  const ws = state.setupTerm.ws;
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify({ type: "input", data }));
}

function closeSetupTerminal() {
  if (state.setupTerm.ws) {
    try {
      state.setupTerm.ws.onclose = null;
      state.setupTerm.ws.close();
    } catch {
      // ignore
    }
    state.setupTerm.ws = null;
  }
  state.setupTerm.running = false;
  el("setup-term-wrap")?.classList.add("hidden");
}

function openSetupTerminal(driver, action, label) {
  closeSetupTerminal();
  const wrap = el("setup-term-wrap");
  const title = el("setup-term-title");
  if (!wrap) return;

  state.setupTerm.driver = driver;
  state.setupTerm.action = action;
  state.setupTerm.raw = `\x1b[90mStarting ${label}…\x1b[0m\n`;
  state.setupTerm.running = true;

  if (title) title.textContent = label;
  wrap.classList.remove("hidden");
  renderSetupTermScreen();

  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(
    `${proto}//${location.host}/ws/setup-shell?driver=${encodeURIComponent(driver)}&action=${encodeURIComponent(action)}&cols=90&rows=18`
  );
  state.setupTerm.ws = ws;

  ws.onmessage = (evt) => {
    if (state.setupTerm.ws !== ws) return;
    try {
      const msg = JSON.parse(evt.data);
      if (msg.type === "output" && typeof msg.data === "string") {
        state.setupTerm.raw += msg.data;
        if (state.setupTerm.raw.length > 160000) {
          state.setupTerm.raw = state.setupTerm.raw.slice(-120000);
        }
        renderSetupTermScreen();
      } else if (msg.type === "exited") {
        state.setupTerm.running = false;
        const ok = msg.code === 0;
        state.setupTerm.raw += ok
          ? `\n\x1b[32m[done — re-checking agent status…]\x1b[0m\n`
          : `\n\x1b[31m[exited with code ${msg.code}]\x1b[0m\n`;
        renderSetupTermScreen();
        refreshDriversStatus();
      } else if (msg.type === "error") {
        state.setupTerm.running = false;
        state.setupTerm.raw += `\n\x1b[31m[error: ${msg.message}]\x1b[0m\n`;
        renderSetupTermScreen();
      }
    } catch {
      // ignore
    }
  };

  ws.onclose = () => {
    if (state.setupTerm.ws !== ws) return;
    state.setupTerm.running = false;
  };

  setTimeout(() => el("setup-term-screen")?.focus(), 40);
}

async function switchConnectTab(tab) {
  state.connectTab = tab;
  document.querySelectorAll("[data-connect-tab]").forEach((btn) => {
    const active = btn.dataset.connectTab === tab;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", String(active));
  });
  el("connect-panel-nodes")?.classList.toggle("hidden", tab !== "nodes");
  el("connect-panel-phone")?.classList.toggle("hidden", tab !== "phone");
  el("connect-panel-harnesses")?.classList.toggle("hidden", tab !== "harnesses");

  if (tab === "nodes") {
    await Promise.all([refreshPeers().catch(() => {}), refreshLanPeers().catch(() => {})]);
  } else if (tab === "phone") {
    await refreshAuthStatus();
    if (state.auth && state.auth.remote_access_enabled) {
      await generateMobilePairQr();
    }
  } else if (tab === "harnesses") {
    renderHarnessesPanel();
    await refreshDriversStatus();
  }
}

async function openConnectModal(tab = "nodes") {
  const dlg = el("modal-connect");
  if (!dlg) return;
  if (!dlg.open) dlg.showModal();
  await switchConnectTab(tab);
}

async function openRemoteAccessModal() {
  return openConnectModal("phone");
}

function registerPwaServiceWorker() {
  if (!("serviceWorker" in navigator)) return;
  navigator.serviceWorker.register("/sw.js").catch(() => {});
  navigator.serviceWorker.addEventListener("message", (event) => {
    if (event.data && event.data.type === "focus_session" && event.data.session_id) {
      selectSession(event.data.session_id);
    }
  });
}

// ── Active Session Header & Contextual Controls ─────────────────────────────

function renderActiveHeader() {
  const s = state.sessions.get(state.activeSessionId);
  if (!s) {
    el("empty-state").classList.remove("hidden");
    el("session-view").classList.add("hidden");
    if (el("mobile-active-title")) el("mobile-active-title").textContent = "Sessions";
    return;
  }
  el("empty-state").classList.add("hidden");
  el("session-view").classList.remove("hidden");

  el("active-title").textContent = s.title;
  if (el("mobile-active-title")) el("mobile-active-title").textContent = s.title;

  const pill = el("active-state-pill");
  pill.textContent = formatStateLabel(s.state);
  pill.className = `state-pill state-${s.state}`;
  el("active-node-tag").textContent = `@${s.owner_name || "local"}`;
  el("active-driver-tag").textContent = s.driver;

  const wsEl = el("active-workspace");
  wsEl.textContent = formatWorkspaceTail(s.workspace_path);
  wsEl.title = `${s.workspace_path}\nSession ID: ${s.session_id}`;

  const menuId = el("menu-session-id");
  if (menuId) menuId.textContent = `${s.session_id.slice(0, 12)}…`;

  // Contextual Stop button — only shown when session is actively running or waiting on approval
  const stopBtn = el("btn-interrupt");
  const isInterruptible = s.state === "running" || s.state === "waiting_approval";
  stopBtn.classList.toggle("hidden", !isInterruptible);

  // Driver capability hint on Steer toggle
  const ownerDrivers = getPeerDrivers(s.owner_node);
  const drv = ownerDrivers.find((d) => d.name === s.driver);
  const steerBtn = el("mode-steer");
  if (steerBtn && drv) {
    const canSteer = drv.mid_turn_steer !== false;
    steerBtn.classList.toggle("is-dimmed", !canSteer);
    steerBtn.title = canSteer
      ? "Inject mid-turn steering note"
      : `${s.driver} does not support mid-turn steering (will queue as follow-up)`;
  }

  updateQuickChipsVisibility(s);
  updatePreviewButtonBadge();
}

function updateQuickChipsVisibility(session) {
  const chips = el("quick-chips");
  if (!chips || !session) return;
  const events = state.eventsBySession.get(session.session_id) || [];
  const hasUserTurn = events.some((ev) => ev.kind && ev.kind.type === "prompt_accepted");
  chips.classList.toggle("hidden", session.driver !== "mock" || hasUserTurn);
}

// ── Smart Tool Summary & Output Formatting ──────────────────────────────────

function summarizeToolCall(name, input) {
  if (!input || typeof input !== "object") return "";
  const lower = String(name || "").toLowerCase();
  if (input.command || input.cmd) {
    const cmd = String(input.command || input.cmd).split("\n")[0].trim();
    return `$ ${cmd}`;
  }
  if (input.path || input.file_path || input.file) {
    return String(input.path || input.file_path || input.file);
  }
  if (input.pattern || input.query) {
    const q = String(input.pattern || input.query);
    return input.directory ? `"${q}" in ${input.directory}` : `"${q}"`;
  }
  if (lower.includes("port") && input.port) {
    return `:${input.port}${input.label ? ` (${input.label})` : ""}`;
  }
  const keys = Object.keys(input);
  if (keys.length === 0) return "";
  const firstVal = input[keys[0]];
  if (typeof firstVal === "string") return `${keys[0]}=${firstVal.slice(0, 64)}`;
  return "";
}

function formatToolPayload(val) {
  if (val === null || val === undefined) return "";
  if (typeof val === "string") return val;
  if (typeof val === "object") {
    if (
      typeof val.stdout === "string" ||
      typeof val.stderr === "string" ||
      typeof val.aggregatedOutput === "string"
    ) {
      const parts = [];
      const out = typeof val.stdout === "string" ? val.stdout : val.aggregatedOutput;
      if (out) parts.push(out);
      if (val.stderr) parts.push(`[stderr]\n${val.stderr}`);
      const code = val.exit_code !== undefined ? val.exit_code : val.exitCode;
      if (code !== undefined && code !== null) parts.push(`exit ${code}`);
      return parts.join("\n").trim() || "(no output)";
    }
    if (typeof val.output === "string") return val.output;
    if (typeof val.command === "string") {
      return val.cwd ? `$ ${val.command}\n# cwd: ${val.cwd}` : `$ ${val.command}`;
    }
  }
  return JSON.stringify(val, null, 2);
}

// ── Keyed Incremental Timeline Engine ───────────────────────────────────────

function isLifecycleNoiseEvent(kind) {
  return (
    kind.type === "session_state_changed" ||
    kind.type === "approval_requested" ||
    kind.type === "approval_resolved" ||
    kind.type === "native_session_bound"
  );
}

function formatLifecycleLine(ev) {
  const k = ev.kind;
  switch (k.type) {
    case "session_state_changed": {
      const reason = k.reason ? ` (${k.reason})` : "";
      return `Status: ${formatStateLabel(k.state)}${reason}`;
    }
    case "approval_requested":
      return `Approval requested · ${k.tool}: ${k.summary}`;
    case "approval_resolved":
      return `Approval ${k.decision.type.replace("_", " ")} by ${k.resolved_by}`;
    case "native_session_bound":
      return `Connected ${k.driver} session`;
    default:
      return k.type.replaceAll("_", " ");
  }
}

function buildTimelineBlocks(events) {
  const blocks = [];
  const blocksByTurn = new Map();
  const toolBlocks = new Map();
  let currentAssistant = null;

  for (const ev of events) {
    const k = ev.kind;
    switch (k.type) {
      case "message_delta": {
        let block =
          currentAssistant && currentAssistant.turn_id === k.turn_id
            ? currentAssistant
            : null;
        if (!block) {
          block = {
            key: `turn:${k.turn_id}:${ev.seq}`,
            kind: "assistant",
            turn_id: k.turn_id,
            seq: ev.seq,
            ts: ev.timestamp_ms,
            reasoning: "",
            assistant: "",
            usage: null,
            stop_reason: null,
          };
          if (!blocksByTurn.has(k.turn_id)) blocksByTurn.set(k.turn_id, []);
          blocksByTurn.get(k.turn_id).push(block);
          blocks.push(block);
          currentAssistant = block;
        }
        if (k.channel === "reasoning") block.reasoning += k.text;
        else block.assistant += k.text;
        break;
      }
      case "turn_completed": {
        const turnList = blocksByTurn.get(k.turn_id);
        if (turnList && turnList.length > 0) {
          for (let i = 0; i < turnList.length - 1; i++) {
            if (!turnList[i].stop_reason) turnList[i].stop_reason = "tool_use";
          }
          const last = turnList[turnList.length - 1];
          last.usage = k.usage;
          last.stop_reason = k.stop_reason;
        }
        if (currentAssistant && currentAssistant.turn_id === k.turn_id) {
          currentAssistant = null;
        }
        break;
      }
      case "tool_call_started": {
        if (currentAssistant && !currentAssistant.stop_reason) {
          currentAssistant.stop_reason = "tool_use";
        }
        currentAssistant = null;
        const tb = {
          key: `tool:${k.call_id}`,
          kind: "tool",
          call_id: k.call_id,
          name: k.name,
          input: k.input,
          output: null,
          is_error: false,
          seq: ev.seq,
        };
        toolBlocks.set(k.call_id, tb);
        blocks.push(tb);
        break;
      }
      case "tool_call_output": {
        const tb = toolBlocks.get(k.call_id);
        if (tb) {
          tb.output = k.output;
          tb.is_error = k.is_error;
        }
        break;
      }
      default: {
        if (isLifecycleNoiseEvent(k)) {
          const prev = blocks[blocks.length - 1];
          if (prev && prev.kind === "lifecycle") {
            prev.events.push(ev);
          } else {
            blocks.push({
              key: `life:${ev.seq}`,
              kind: "lifecycle",
              events: [ev],
            });
          }
        } else {
          currentAssistant = null;
          blocks.push({ key: `ev:${ev.seq}`, kind: "event", ev });
        }
      }
    }
  }
  return blocks;
}

function blockFingerprint(b) {
  if (b.kind === "assistant") {
    return `${b.assistant.length}:${b.reasoning.length}:${b.stop_reason || ""}:${b.usage ? b.usage.output_tokens : ""}`;
  }
  if (b.kind === "tool") {
    return `${b.output === null ? "run" : b.is_error ? "err" : "ok"}:${b.output ? JSON.stringify(b.output).length : 0}`;
  }
  if (b.kind === "lifecycle") {
    return String(b.events.length);
  }
  return String(b.ev.seq);
}

function patchAssistantEntry(wrap, b) {
  const usageStr = b.usage ? `${b.usage.input_tokens}↑ ${b.usage.output_tokens}↓` : null;
  const statusStr = b.stop_reason ? null : "working…";
  const footerParts = [formatTime(b.ts), usageStr, statusStr].filter(Boolean);

  if (!wrap.firstElementChild) {
    wrap.innerHTML = `
      <article class="entry-assistant">
        <div class="entry-meta">
          <span class="entry-role">agent</span>
          <span class="assistant-footer"></span>
        </div>
        <details class="reasoning-details hidden">
          <summary>Reasoning</summary>
          <div class="reasoning-body"></div>
        </details>
        <div class="md-content"></div>
        <div class="port-pills hidden"></div>
      </article>
    `;
  }

  wrap.querySelector(".assistant-footer").textContent = footerParts.join(" · ");

  const rBox = wrap.querySelector(".reasoning-details");
  if (b.reasoning) {
    rBox.classList.remove("hidden");
    rBox.querySelector(".reasoning-body").textContent = b.reasoning;
  } else {
    rBox.classList.add("hidden");
  }

  const mdEl = wrap.querySelector(".md-content");
  mdEl.innerHTML = b.assistant
    ? renderMarkdown(b.assistant)
    : b.reasoning
      ? ""
      : `<span class="mono-subtle">…</span>`;

  // Wire code copy buttons inside freshly rendered markdown
  mdEl.querySelectorAll(".btn-copy-code").forEach((btn) => {
    btn.onclick = () => copyText(btn.dataset.code || "", "Code copied");
  });

  // Auto-detected loopback port preview pills
  const pillBar = wrap.querySelector(".port-pills");
  const detected = extractLoopbackPorts(b.assistant);
  if (detected.length > 0) {
    const active = state.sessions.get(state.activeSessionId);
    const ownerNode = active ? active.owner_node : "";
    const ownerName = (active && active.owner_name) || "local";
    pillBar.classList.remove("hidden");
    pillBar.innerHTML = "";
    for (const p of detected) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "port-pill";
      btn.textContent = `↗ Preview @${ownerName}:${p.port}${p.subpath !== "/" ? p.subpath : ""}`;
      btn.onclick = () => openRemotePreview(ownerNode, ownerName, p.port, p.subpath);
      pillBar.appendChild(btn);
    }
  } else {
    pillBar.classList.add("hidden");
  }
}

function patchToolEntry(wrap, b) {
  const wasOpen = wrap.querySelector("details") ? wrap.querySelector("details").open : false;
  const statusText = b.output === null ? "running…" : b.is_error ? "error" : "ok";
  const statusCls = b.output === null ? "" : b.is_error ? "error" : "ok";
  const argPreview = summarizeToolCall(b.name, b.input);
  const inputFmt = formatToolPayload(b.input);
  const outputFmt = b.output !== null ? formatToolPayload(b.output) : null;

  wrap.innerHTML = `
    <details class="entry-tool" ${wasOpen ? "open" : ""}>
      <summary>
        <span class="tool-summary-left">
          <span class="tool-name-tag">${escapeHtml(b.name)}</span>
          <span class="tool-arg-preview">${escapeHtml(argPreview)}</span>
        </span>
        <span class="tool-status ${statusCls}">${statusText}</span>
      </summary>
      <div class="tool-body">
        <div>
          <div class="tool-section-label">Input</div>
          <pre class="tool-pre">${escapeHtml(inputFmt)}</pre>
        </div>
        ${
          outputFmt !== null
            ? `<div><div class="tool-section-label">Output</div><pre class="tool-pre">${escapeHtml(outputFmt)}</pre></div>`
            : ""
        }
      </div>
    </details>
  `;
}

function patchLifecycleEntry(wrap, b) {
  const wasOpen = wrap.querySelector("details") ? wrap.querySelector("details").open : false;
  const count = b.events.length;
  const last = b.events[count - 1];
  const label =
    count === 1
      ? formatLifecycleLine(last)
      : `${count} status updates`;
  const rows = b.events.map((ev) => `<div>${escapeHtml(formatLifecycleLine(ev))}</div>`).join("");
  wrap.innerHTML = `
    <details class="entry-lifecycle" ${wasOpen ? "open" : ""}>
      <summary>${escapeHtml(label)}</summary>
      <div class="lifecycle-list">${rows}</div>
    </details>
  `;
}

function renderEventEntry(wrap, ev) {
  const k = ev.kind;
  if (k.type === "prompt_accepted") {
    const modeLabel = k.mode === "steer" ? " · steer" : "";
    wrap.innerHTML = `
      <article class="entry-prompt">
        <div class="entry-meta">
          <span class="entry-role">${escapeHtml(k.source.label === "operator" ? "you" : k.source.label)}${modeLabel}</span>
          <span>${formatTime(ev.timestamp_ms)}</span>
        </div>
        <div class="entry-text">${escapeHtml(k.text)}</div>
      </article>
    `;
    return;
  }

  if (k.type === "envelope_sent" || k.type === "envelope_received") {
    const isSent = k.type === "envelope_sent";
    const env = k.envelope;
    const peerSessionId = isSent ? env.to && env.to.session_id : env.from && env.from.session_id;
    const peerSession = peerSessionId ? state.sessions.get(peerSessionId) : null;
    const peerDisplay = peerSession
      ? `@${peerSession.owner_name || "local"} / ${peerSession.title}`
      : isSent
        ? (env.to && (env.to.session_id || env.to.node)) || "session"
        : env.from.label;

    const dirLabel = isSent
      ? `→ Sent to ${peerDisplay}`
      : `← From ${peerDisplay}`;

    wrap.innerHTML = `
      <article class="entry-envelope">
        <div class="entry-meta">
          <span class="entry-role">${escapeHtml(dirLabel)}</span>
          <span class="envelope-meta-right">${formatTime(ev.timestamp_ms)}</span>
        </div>
        <div class="entry-text">${escapeHtml(env.body)}</div>
      </article>
    `;

    const art = wrap.querySelector(".entry-envelope");
    if (peerSession && peerSession.session_id !== state.activeSessionId) {
      const jump = document.createElement("button");
      jump.type = "button";
      jump.className = "peer-jump-btn";
      jump.textContent = `Open @${peerSession.owner_name || "local"} / ${peerSession.title} →`;
      jump.onclick = () => selectSession(peerSession.session_id);
      wrap.querySelector(".envelope-meta-right").appendChild(jump);
    }

    if (env.workspace_ref) {
      const wsRef = env.workspace_ref;
      const bar = document.createElement("div");
      bar.className = "delta-bar";
      const rawHref = `/api/blobs/${encodeURIComponent(wsRef.blob_hash)}?node=${encodeURIComponent(wsRef.source_node || "")}`;
      bar.innerHTML = `
        <span class="mono-subtle">
          Attached workspace changes · ${formatBytes(wsRef.bytes)} ·
          <a href="${rawHref}" target="_blank" rel="noopener">Download</a>
        </span>
      `;
      const inspectBtn = document.createElement("button");
      inspectBtn.type = "button";
      inspectBtn.className = "btn btn-ghost btn-xs";
      inspectBtn.textContent = "▸ View diff";

      const diffPanel = document.createElement("div");
      diffPanel.className = "inline-diff-panel hidden";

      inspectBtn.onclick = async () => {
        if (!diffPanel.classList.contains("hidden")) {
          diffPanel.classList.add("hidden");
          inspectBtn.textContent = "▸ View diff";
          return;
        }
        inspectBtn.textContent = "Loading…";
        try {
          const info = await inspectWorkspaceBlob(wsRef.blob_hash, wsRef.source_node);
          diffPanel.innerHTML = "";
          if (info.manifest) {
            const head = document.createElement("div");
            head.className = "code-block-header";
            const branch = info.manifest.branch || "HEAD";
            const commit = (info.manifest.base_commit || "").slice(0, 8);
            const untrackedCount = (info.untracked || []).length;
            head.innerHTML = `<span>${escapeHtml(branch)} @ ${escapeHtml(commit)}${untrackedCount ? ` · +${untrackedCount} new files` : ""}</span>`;
            diffPanel.appendChild(head);
          }
          const pre = document.createElement("pre");
          pre.className = "inline-diff-pre";
          if (info.patch && info.patch.trim()) {
            pre.innerHTML = renderDiffLinesHtml(info.patch);
          } else if (info.untracked && info.untracked.length > 0) {
            pre.textContent = `New files included:\n${info.untracked.map((f) => `+ ${f}`).join("\n")}`;
          } else if (info.text) {
            pre.textContent = info.text;
          } else {
            pre.textContent = "(No uncommitted changes)";
          }
          diffPanel.appendChild(pre);
          diffPanel.classList.remove("hidden");
          inspectBtn.textContent = "▾ Hide diff";
        } catch (err) {
          inspectBtn.textContent = "▸ View diff";
          showToast(err.message);
        }
      };

      bar.appendChild(inspectBtn);
      art.appendChild(bar);
      art.appendChild(diffPanel);
    }
    return;
  }

  if (k.type === "artifact_published") {
    const active = state.sessions.get(state.activeSessionId);
    const ownerNode = active ? active.owner_node : "";
    const href = `/api/blobs/${encodeURIComponent(k.blob_hash)}?node=${encodeURIComponent(ownerNode)}`;
    wrap.innerHTML = `<div class="entry-system">Shared file <a href="${href}" target="_blank" rel="noopener"><strong>${escapeHtml(k.name)}</strong></a> (${formatBytes(k.bytes)})</div>`;
    return;
  }

  if (k.type === "port_exposed") {
    const active = state.sessions.get(state.activeSessionId);
    const ownerNode = active ? active.owner_node : "";
    const ownerName = (active && active.owner_name) || "local";
    const lbl = k.label ? ` · ${escapeHtml(k.label)}` : "";
    wrap.innerHTML = `
      <div class="entry-port-card">
        <div>
          <strong>Preview ready</strong>
          <span class="mono-subtle"> · @${escapeHtml(ownerName)}:${k.port}${lbl}</span>
        </div>
      </div>
    `;
    const openBtn = document.createElement("button");
    openBtn.type = "button";
    openBtn.className = "btn btn-primary btn-xs";
    openBtn.textContent = `Open :${k.port}`;
    openBtn.onclick = () => openRemotePreview(ownerNode, ownerName, k.port, "/");
    wrap.querySelector(".entry-port-card").appendChild(openBtn);
    return;
  }

  if (k.type === "session_migrated") {
    const fromLabel =
      (state.peers.get(k.from_node) && state.peers.get(k.from_node).label) ||
      String(k.from_node || "").slice(0, 8);
    const toLabel =
      (state.peers.get(k.to_node) && state.peers.get(k.to_node).label) ||
      String(k.to_node || "").slice(0, 8);
    wrap.innerHTML = `
      <div class="entry-handoff">
        <span class="entry-handoff-pill">Moved @${escapeHtml(fromLabel)} → @${escapeHtml(toLabel)}</span>
      </div>
    `;
    return;
  }

  if (k.type === "migration_note") {
    const text = String(k.text || "");
    const clean = text
      .replace(/^Tier-1 native state teleported:\s*/i, "Transferred full context: ")
      .replace(/^Tier-2 replay:\s*/i, "");
    wrap.innerHTML = `<div class="entry-system">${escapeHtml(clean)}</div>`;
    return;
  }

  if (k.type === "error") {
    wrap.innerHTML = `<div class="entry-error">Error: ${escapeHtml(k.message)}</div>`;
    return;
  }

  if (k.type === "session_created") {
    wrap.innerHTML = `<div class="entry-system">Session started · <code>${escapeHtml(k.driver)}</code> · ${escapeHtml(formatWorkspaceTail(k.workspace.path))}</div>`;
    return;
  }

  wrap.innerHTML = `<div class="entry-system">${escapeHtml(k.type.replaceAll("_", " "))}</div>`;
}

function scheduleTimelineRender() {
  if (state.timelineRaf) return;
  state.timelineRaf = requestAnimationFrame(() => {
    state.timelineRaf = null;
    renderTimeline();
  });
}

function renderTimeline() {
  const container = el("timeline");
  if (!container) return;
  const sid = state.activeSessionId;
  const events = state.eventsBySession.get(sid) || [];
  const wasNearBottom =
    container.scrollHeight - container.scrollTop - container.clientHeight < 90;

  // Reset container cleanly ONLY when switching sessions
  if (state.timelineSessionId !== sid) {
    container.innerHTML = "";
    state.timelineSessionId = sid;
  }

  const blocks = buildTimelineBlocks(events);
  const existingByKey = new Map();
  for (const child of Array.from(container.children)) {
    if (child.dataset.blockKey) existingByKey.set(child.dataset.blockKey, child);
  }

  const keepKeys = new Set();
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    keepKeys.add(b.key);
    const fp = blockFingerprint(b);
    let node = existingByKey.get(b.key);
    const isNew = !node;
    if (!node) {
      node = document.createElement("div");
      node.className = "entry";
      node.dataset.blockKey = b.key;
    }

    if (isNew || node.dataset.fp !== fp) {
      node.dataset.fp = fp;
      if (b.kind === "assistant") patchAssistantEntry(node, b);
      else if (b.kind === "tool") patchToolEntry(node, b);
      else if (b.kind === "lifecycle") patchLifecycleEntry(node, b);
      else renderEventEntry(node, b.ev);
    }

    // Keep DOM ordering exact without tearing down untouched sibling nodes
    const currentAtIdx = container.children[i];
    if (currentAtIdx !== node) {
      container.insertBefore(node, currentAtIdx || null);
    }
  }

  // Remove stale nodes if any
  for (const child of Array.from(container.children)) {
    if (!keepKeys.has(child.dataset.blockKey)) {
      child.remove();
    }
  }

  const activeSession = state.sessions.get(sid);
  if (activeSession) updateQuickChipsVisibility(activeSession);
  updatePreviewButtonBadge();

  if (wasNearBottom) {
    container.scrollTop = container.scrollHeight;
  }
}

// ── Structured, Soft-Wrapped Approval Dock + Single-Key Shortcuts ───────────

function formatApprovalCompactLine(apr) {
  const args = apr.args && typeof apr.args === "object" ? apr.args : {};
  if (args.command || args.cmd) return `$ ${args.command || args.cmd}`;
  if (args.path || args.file_path) return `${apr.tool}: ${args.path || args.file_path}`;
  return `${apr.tool}: ${apr.summary}`;
}

function renderApprovals() {
  const dock = el("approval-dock");
  const list = state.approvalsBySession.get(state.activeSessionId) || [];
  if (list.length === 0) {
    dock.classList.add("hidden");
    dock.innerHTML = "";
    return;
  }

  dock.classList.remove("hidden");
  dock.innerHTML = "";
  list.forEach((apr, idx) => {
    const args = apr.args && typeof apr.args === "object" ? apr.args : {};
    const cmd = args.command || args.cmd || null;
    const cwd = args.cwd ? formatWorkspaceTail(args.cwd) : null;

    let bodyHtml = "";
    if (cmd) {
      // Soft-wrapped command block — NEVER horizontal scrollbar!
      bodyHtml = `<pre class="approval-cmd">$ ${escapeHtml(cmd)}</pre>`;
    } else if (Object.keys(args).length > 0) {
      const rows = Object.entries(args)
        .map(
          ([k, v]) =>
            `<span class="approval-kv-key">${escapeHtml(k)}</span><span class="approval-kv-val">${escapeHtml(typeof v === "string" ? v : JSON.stringify(v))}</span>`
        )
        .join("");
      bodyHtml = `<div class="approval-kv">${rows}</div>`;
    } else if (apr.summary) {
      bodyHtml = `<pre class="approval-cmd">${escapeHtml(apr.summary)}</pre>`;
    }

    // Show summary separately only if it adds non-redundant context beyond `cmd`
    const showSummary =
      apr.summary && (!cmd || !String(apr.summary).includes(String(cmd).slice(0, 24)));

    const keyHintAllow = idx === 0 ? ` <kbd class="keycap">a</kbd>` : "";
    const keyHintSess = idx === 0 ? ` <kbd class="keycap">A</kbd>` : "";
    const keyHintDeny = idx === 0 ? ` <kbd class="keycap">d</kbd>` : "";

    const card = document.createElement("div");
    card.className = "approval-card";
    card.innerHTML = `
      <div class="approval-top">
        <span class="approval-title">
          <span class="attention-dot"></span>
          Approval Required · <code>${escapeHtml(apr.tool)}</code>
        </span>
        <span class="approval-cwd" title="${escapeHtml(args.cwd || apr.approval_id)}">
          ${cwd ? `in ${escapeHtml(cwd)}` : escapeHtml(apr.approval_id.slice(0, 14) + "…")}
        </span>
      </div>
      ${showSummary ? `<div style="font-size:12.5px;color:var(--text-secondary);">${escapeHtml(apr.summary)}</div>` : ""}
      ${bodyHtml}
      <div class="approval-footer">
        <div class="approval-buttons">
          <button type="button" class="btn btn-allow btn-sm" data-act="allow_once">Allow Once${keyHintAllow}</button>
          <button type="button" class="btn btn-secondary btn-sm" data-act="allow_session">Allow Session${keyHintSess}</button>
          <button type="button" class="btn btn-danger btn-sm" data-act="deny">Deny${keyHintDeny}</button>
        </div>
        <details class="approval-raw">
          <summary>Raw JSON</summary>
          <pre>${escapeHtml(JSON.stringify({ approval_id: apr.approval_id, tool: apr.tool, args: apr.args }, null, 2))}</pre>
        </details>
      </div>
    `;
    card.querySelectorAll("button[data-act]").forEach((b) => {
      b.onclick = () => resolveApproval(apr.session_id, apr.approval_id, b.dataset.act);
    });
    dock.appendChild(card);
  });
}

async function resolveApproval(sessionId, approvalId, action) {
  const decision =
    action === "allow_once"
      ? { type: "allow_once" }
      : action === "allow_session"
        ? { type: "allow_session" }
        : { type: "deny", reason: "Denied from Web UI" };
  try {
    await api(`/api/sessions/${sessionId}/approvals/${approvalId}`, {
      method: "POST",
      body: JSON.stringify({ decision, resolved_by: "web-ui" }),
    });
    await refreshApprovals(sessionId);
    renderAttentionInbox();
  } catch (err) {
    showToast(err.message);
  }
}

async function refreshApprovals(sessionId) {
  const list = await api(`/api/sessions/${sessionId}/approvals`);
  state.approvalsBySession.set(sessionId, list);
  if (sessionId === state.activeSessionId) {
    renderApprovals();
  }
  renderAttentionInbox();
}

async function selectSession(sessionId) {
  state.activeSessionId = sessionId;
  clearComposerRoute();
  renderSessionList();
  renderActiveHeader();
  renderTimeline();
  renderApprovals();
  renderAttentionInbox();

  // Keep Changes badge & active Workbench drawer synced with the newly selected session
  if (state.preview.open && state.workbenchTab === "changes") {
    refreshSessionChanges(sessionId);
  } else {
    refreshSessionChanges(sessionId, { silent: true });
  }
  if (state.preview.open && state.workbenchTab === "terminal") {
    if (state.terminal.sessionId !== sessionId) {
      connectTerminal(sessionId);
    }
  } else if (state.terminal.sessionId && state.terminal.sessionId !== sessionId) {
    disconnectTerminal();
  }

  try {
    const existing = state.eventsBySession.get(sessionId) || [];
    const afterSeq = existing.length ? existing[existing.length - 1].seq : 0;
    const events = await api(`/api/sessions/${sessionId}/events?after_seq=${afterSeq}`);
    mergeEvents(sessionId, events);
    await refreshApprovals(sessionId);
    if (state.activeSessionId !== sessionId) return;
    renderTimeline();
    renderApprovals();
    el("timeline").scrollTop = el("timeline").scrollHeight;
  } catch (err) {
    showToast(`Failed to load session: ${err.message}`);
  }
}

function mergeEvents(sessionId, incoming) {
  const list = state.eventsBySession.get(sessionId) || [];
  const seen = new Set(list.map((e) => e.seq));
  for (const ev of incoming) {
    if (!seen.has(ev.seq)) {
      list.push(ev);
      seen.add(ev.seq);
    }
  }
  list.sort((a, b) => a.seq - b.seq);
  state.eventsBySession.set(sessionId, list);
}

// ── Hand Off (Single Session) & Hand Off All (Shut My Laptop Drain) ─────────

function evaluateHandoffPreflight(session, targetEndpointId) {
  const targetPeer = state.peers.get(targetEndpointId);
  const srcDrivers = getPeerDrivers(session.owner_node);
  const dstDrivers = getPeerDrivers(targetEndpointId);
  const srcDrv = srcDrivers.find((d) => d.name === session.driver);
  const dstDrv = dstDrivers.find((d) => d.name === session.driver);
  const dstHasDriver = dstDrv ? dstDrv.available : true;
  const supportsTier1 = Boolean(
    session.native_session_id && srcDrv && srcDrv.native_teleport && dstHasDriver
  );
  return {
    targetLabel: (targetPeer && targetPeer.label) || "remote",
    dstHasDriver,
    supportsTier1,
    hasNativeId: Boolean(session.native_session_id),
  };
}

function renderMovePreflight() {
  const box = el("move-preflight");
  const s = state.sessions.get(state.activeSessionId);
  const targetId = el("move-target").value;
  if (!box || !s || !targetId) return;

  const pf = evaluateHandoffPreflight(s, targetId);
  let badge = `<span class="tier-badge tier-2">Transcript</span>`;
  let note = `Conversation history and uncommitted git changes will move; <code>${escapeHtml(s.driver)}</code> will resume from the transcript.`;

  if (!pf.dstHasDriver) {
    badge = `<span class="tier-badge tier-warn">${escapeHtml(s.driver)} not installed</span>`;
    note = `<code>${escapeHtml(s.driver)}</code> isn't installed on <code>@${escapeHtml(pf.targetLabel)}</code>. History and git changes will still move, and you can fork to another agent there.`;
  } else if (pf.supportsTier1) {
    badge = `<span class="tier-badge tier-1">Full context</span>`;
    note = `Native <code>${escapeHtml(s.driver)}</code> context and uncommitted git changes will transfer seamlessly.`;
  }

  box.innerHTML = `
    <div class="preflight-row">
      <span><strong>${escapeHtml(s.title)}</strong> <span class="mono-subtle">(@${escapeHtml(s.owner_name || "local")} → @${escapeHtml(pf.targetLabel)})</span></span>
      ${badge}
    </div>
    <div class="mono-subtle" style="line-height:1.45;">${note}</div>
  `;
}

function renderDrainPreview() {
  const listEl = el("drain-session-preview");
  const targetId = el("drain-target").value;
  if (!listEl || !targetId) return;

  const locals = getLocalSessions();
  listEl.innerHTML = "";
  if (locals.length === 0) {
    listEl.innerHTML = `<div class="preflight-box mono-subtle">No local sessions to move.</div>`;
    return;
  }

  for (const s of locals) {
    const pf = evaluateHandoffPreflight(s, targetId);
    const badge = !pf.dstHasDriver
      ? `<span class="tier-badge tier-warn">${escapeHtml(s.driver)} missing</span>`
      : pf.supportsTier1
        ? `<span class="tier-badge tier-1">Full context</span>`
        : `<span class="tier-badge tier-2">Transcript</span>`;

    const row = document.createElement("div");
    row.className = "preflight-box";
    row.innerHTML = `
      <div class="preflight-row">
        <span class="truncate"><strong>${escapeHtml(s.title)}</strong> <span class="mono-subtle">· ${escapeHtml(s.driver)} · ${escapeHtml(formatStateLabel(s.state))}</span></span>
        ${badge}
      </div>
    `;
    listEl.appendChild(row);
  }
}

async function openDrainModal() {
  await refreshPeers().catch(() => {});
  const locals = getLocalSessions();
  if (locals.length === 0) {
    showToast("No local sessions on this machine to move.");
    return;
  }
  const remotes = getOnlineRemotePeers();
  if (remotes.length === 0) {
    showToast("No online remote machines available. Connect a server first.");
    return;
  }
  const sel = el("drain-target");
  sel.innerHTML = "";
  for (const p of remotes) {
    const opt = document.createElement("option");
    opt.value = p.endpoint_id;
    opt.textContent = `@${p.label} (online)`;
    sel.appendChild(opt);
  }
  renderDrainPreview();
  el("modal-drain").showModal();
}

// ── Inline @node/agent Composer Addressing ──────────────────────────────────

function renderComposerRoute() {
  const bar = el("composer-route");
  const badge = el("route-badge-text");
  const kindSwitch = el("route-kind-switch");
  const wsLabel = el("route-ws-label");
  const sendBtn = el("btn-send");

  if (!state.routeTarget) {
    bar.classList.add("hidden");
    sendBtn.textContent = "Send";
    return;
  }

  bar.classList.remove("hidden");
  if (state.routeTarget.type === "session") {
    badge.textContent = `↪ @${state.routeTarget.ownerName} / ${state.routeTarget.title}`;
    kindSwitch.classList.remove("hidden");
    kindSwitch.querySelectorAll(".mini-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.routeKind === state.routeKind);
    });
    wsLabel.classList.toggle("hidden", state.routeKind !== "envelope");
    sendBtn.textContent =
      state.routeKind === "envelope"
        ? `Handoff → @${state.routeTarget.ownerName}`
        : `Send → @${state.routeTarget.ownerName}`;
  } else {
    badge.textContent = `↪ Start new session on @${state.routeTarget.nodeLabel}`;
    kindSwitch.classList.add("hidden");
    wsLabel.classList.add("hidden");
    sendBtn.textContent = `Start on @${state.routeTarget.nodeLabel}`;
  }
}

function setComposerRoute(target) {
  state.routeTarget = target;
  state.routeKind = "direct";
  const wsCheck = el("route-attach-ws");
  if (wsCheck) wsCheck.checked = false;
  closeMentionPopover();
  renderComposerRoute();
  el("prompt-input").focus();
}

function clearComposerRoute() {
  state.routeTarget = null;
  state.routeKind = "direct";
  const wsCheck = el("route-attach-ws");
  if (wsCheck) wsCheck.checked = false;
  renderComposerRoute();
}

function buildMentionCandidates(query) {
  const q = query.trim().toLowerCase();
  const out = [];

  const sessions = Array.from(state.sessions.values()).sort(
    (a, b) => b.updated_at_ms - a.updated_at_ms
  );
  for (const s of sessions) {
    const owner = s.owner_name || "local";
    const handle = `${owner}/${s.title}`.toLowerCase();
    if (
      !q ||
      handle.includes(q) ||
      owner.toLowerCase().includes(q) ||
      s.title.toLowerCase().includes(q) ||
      s.session_id.toLowerCase().includes(q)
    ) {
      out.push({
        type: "session",
        sessionId: s.session_id,
        title: s.title,
        ownerName: owner,
        state: s.state,
        driver: s.driver,
        isCurrent: s.session_id === state.activeSessionId,
      });
    }
  }

  for (const p of getSortedPeers()) {
    const label = p.label.toLowerCase();
    if (!q || label.includes(q) || `spawn ${label}`.includes(q)) {
      out.push({
        type: "spawn",
        endpointId: p.endpoint_id,
        nodeLabel: p.label,
        online: p.is_local || p.online,
      });
    }
  }

  return out.slice(0, 12);
}

function renderMentionPopover() {
  const pop = el("mention-popover");
  const list = el("mention-list");
  if (!state.mention.open || state.mention.items.length === 0) {
    pop.classList.add("hidden");
    return;
  }
  pop.classList.remove("hidden");
  list.innerHTML = "";

  state.mention.items.forEach((item, idx) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `mention-item ${idx === state.mention.selectedIdx ? "selected" : ""}`;
    if (item.type === "session") {
      const cur = item.isCurrent ? " (current)" : "";
      btn.innerHTML = `
        <span class="mention-item-main">
          <span class="dot-state dot-${item.state}"></span>
          <span class="mention-item-label">@${escapeHtml(item.ownerName)} / ${escapeHtml(item.title)}${cur}</span>
        </span>
        <span class="mention-item-meta">${escapeHtml(item.driver)} · ${escapeHtml(item.state.replace("_", " "))}</span>
      `;
    } else {
      btn.innerHTML = `
        <span class="mention-item-main">
          <span class="dot-state ${item.online ? "dot-running" : "dot-cold"}"></span>
          <span class="mention-item-label">+ Spawn new agent on @${escapeHtml(item.nodeLabel)}</span>
        </span>
        <span class="mention-item-meta">${item.online ? "online" : "offline"}</span>
      `;
    }
    btn.onclick = () => applyMentionItem(item);
    list.appendChild(btn);
  });
}

function applyMentionItem(item) {
  const input = el("prompt-input");
  input.value = input.value.replace(/^@\S*\s*/, "");
  autoGrowComposer();
  if (item.type === "session" && item.sessionId === state.activeSessionId) {
    clearComposerRoute();
    closeMentionPopover();
    input.focus();
    return;
  }
  setComposerRoute(item);
}

function closeMentionPopover() {
  state.mention.open = false;
  state.mention.items = [];
  state.mention.selectedIdx = 0;
  el("mention-popover").classList.add("hidden");
}

function updateMentionFromInput() {
  const val = el("prompt-input").value;
  const m = val.match(/^@([^\s]*)$/);
  if (!m) {
    closeMentionPopover();
    return;
  }
  const items = buildMentionCandidates(m[1]);
  state.mention.open = items.length > 0;
  state.mention.items = items;
  state.mention.selectedIdx = 0;
  renderMentionPopover();
}

function resolveInlineAtAddress(rawText) {
  const m = rawText.match(/^@([^\s]+)\s+([\s\S]+)$/);
  if (!m) return null;
  const token = m[1].toLowerCase();
  const body = m[2].trim();
  if (!body) return null;

  const sessions = Array.from(state.sessions.values());
  const slashIdx = token.indexOf("/");
  if (slashIdx !== -1) {
    const nodeQ = token.slice(0, slashIdx);
    const titleQ = token.slice(slashIdx + 1);
    const hit = sessions.find((s) => {
      const owner = (s.owner_name || "local").toLowerCase();
      return (
        owner.startsWith(nodeQ) &&
        (s.title.toLowerCase().replace(/\s+/g, "-").includes(titleQ) ||
          s.title.toLowerCase().includes(titleQ) ||
          s.session_id.toLowerCase().startsWith(titleQ))
      );
    });
    if (hit) {
      return {
        target: {
          type: "session",
          sessionId: hit.session_id,
          title: hit.title,
          ownerName: hit.owner_name || "local",
        },
        body,
      };
    }
  }

  const sesHit = sessions.find(
    (s) =>
      s.session_id.toLowerCase() === token ||
      s.title.toLowerCase().replace(/\s+/g, "-") === token
  );
  if (sesHit) {
    return {
      target: {
        type: "session",
        sessionId: sesHit.session_id,
        title: sesHit.title,
        ownerName: sesHit.owner_name || "local",
      },
      body,
    };
  }

  const peer = getSortedPeers().find(
    (p) =>
      p.label.toLowerCase() === token ||
      p.endpoint_id.toLowerCase().startsWith(token)
  );
  if (peer) {
    const nodeSessions = sessions
      .filter((s) => s.owner_node === peer.endpoint_id)
      .sort((a, b) => b.updated_at_ms - a.updated_at_ms);
    if (nodeSessions.length > 0) {
      const s = nodeSessions[0];
      return {
        target: {
          type: "session",
          sessionId: s.session_id,
          title: s.title,
          ownerName: peer.label,
        },
        body,
      };
    }
    return {
      target: {
        type: "spawn",
        endpointId: peer.endpoint_id,
        nodeLabel: peer.label,
      },
      body,
    };
  }

  return null;
}

async function dispatchToTarget(target, text, { kind = "direct", attachWorkspace = false } = {}) {
  if (target.type === "spawn") {
    const title = text.length > 36 ? `${text.slice(0, 36)}…` : text;
    const driver = pickDefaultDriverForNode(target.endpointId);
    await spawnSession({
      node_id: target.endpointId,
      title,
      driver,
      workspace: { path: "." },
      initial_prompt: text,
    });
    showToast(`Started ${driver} session on @${target.nodeLabel}`);
    return;
  }

  if (kind === "envelope" && state.activeSessionId && target.sessionId !== state.activeSessionId) {
    const env = await api("/api/envelopes", {
      method: "POST",
      body: JSON.stringify({
        from_session_id: state.activeSessionId,
        to_session_id: target.sessionId,
        body: text,
        attach_workspace: attachWorkspace,
        priority: state.promptMode === "steer" ? "interrupt" : "normal",
      }),
    });
    const suffix = env && env.workspace_ref ? " (with git changes)" : "";
    showToast(`Sent to @${target.ownerName} / ${target.title}${suffix}`, {
      label: "Open",
      onClick: () => selectSession(target.sessionId),
    });
    return;
  }

  await api(`/api/sessions/${target.sessionId}/prompt`, {
    method: "POST",
    body: JSON.stringify({ text, mode: state.promptMode }),
  });
  if (target.sessionId !== state.activeSessionId) {
    showToast(`Sent to @${target.ownerName} / ${target.title}`, {
      label: "Open",
      onClick: () => selectSession(target.sessionId),
    });
  }
}

function autoGrowComposer() {
  const ta = el("prompt-input");
  if (!ta) return;
  ta.style.height = "auto";
  ta.style.height = `${Math.min(180, Math.max(44, ta.scrollHeight))}px`;
}

// ── ⌘K Fleet Command Palette ────────────────────────────────────────────────

function buildPaletteItems(rawQuery) {
  const q = rawQuery.trim();
  const ql = q.toLowerCase();
  const items = [];

  const inline = resolveInlineAtAddress(q);
  if (inline) {
    const t = inline.target;
    const label =
      t.type === "session"
        ? `Send to @${t.ownerName} / ${t.title}: "${inline.body}"`
        : `Spawn on @${t.nodeLabel}: "${inline.body}"`;
    items.push({
      group: "Quick Dispatch",
      title: label,
      sub: t.type === "session" ? "direct prompt" : "spawn & run",
      dotClass: "dot-running",
      run: () => dispatchToTarget(t, inline.body, { kind: "direct" }),
    });
  }

  const urgent = getAttentionSessions();
  if (urgent.length > 0 && (!ql || "next approval attention".includes(ql))) {
    const first = urgent[0];
    items.push({
      group: "Needs Attention",
      title: `Review pending approval · @${first.owner_name || "local"} / ${first.title}`,
      sub: `${urgent.length} waiting · Alt+A`,
      dotClass: "dot-waiting_approval",
      run: () => selectSession(first.session_id),
    });
  }

  const sessions = Array.from(state.sessions.values()).sort(
    (a, b) => b.updated_at_ms - a.updated_at_ms
  );
  for (const s of sessions) {
    const owner = s.owner_name || "local";
    const hay = `@${owner} ${owner}/${s.title} ${s.title} ${s.driver} ${s.session_id}`.toLowerCase();
    if (!ql || hay.includes(ql)) {
      items.push({
        group: "Sessions",
        title: `@${owner} / ${s.title}`,
        sub: `${s.driver} · ${formatStateLabel(s.state)}${s.pending_approvals > 0 ? ` · ${s.pending_approvals} pending` : ""}`,
        dotClass: `dot-${s.state}`,
        run: () => selectSession(s.session_id),
      });
    }
  }

  for (const p of getSortedPeers()) {
    const hay = `new session start @${p.label} ${p.label}`.toLowerCase();
    if (!ql || hay.includes(ql)) {
      items.push({
        group: "Machines",
        title: `New session on @${p.label}`,
        sub: p.is_local ? "this computer" : p.online ? "online" : "offline",
        dotClass: p.is_local || p.online ? "dot-running" : "dot-cold",
        run: () => openNewSessionForNode(p.endpoint_id),
      });
    }
  }

  const actions = [
    {
      title: "Connect your phone (QR code & notifications)",
      sub: "phone",
      keywords: "phone mobile remote access qr pairing pwa notifications alerts",
      run: () => openRemoteAccessModal(),
    },
    {
      title: `Move all @${(state.info && state.info.node_name) || "local"} sessions to a server`,
      sub: "close laptop",
      keywords: "hand off drain shut laptop move all migrate server",
      run: () => openDrainModal(),
    },
    {
      title: "Connect a computer or server",
      sub: "machines",
      keywords: "nodes peers pair join lan ssh server connect machines",
      run: () => openConnectModal("nodes"),
    },
    {
      title: "Setup coding agents (Claude, Codex, Pi)",
      sub: "agents",
      keywords: "agents harnesses drivers claude codex pi acp install setup doctor auth login",
      run: () => openConnectModal("harnesses"),
    },
    {
      title: "Toggle Sidebar",
      sub: "⌘\\",
      keywords: "sidebar collapse expand panel",
      run: () => setSidebarCollapsed(!state.sidebarCollapsed),
    },
    {
      title: "Toggle Light / Dark Theme",
      sub: "theme",
      keywords: "theme light dark mode",
      run: () => el("theme-toggle").click(),
    },
  ];
  if (state.activeSessionId) {
    actions.unshift(
      {
        title: "Open Changes (git diff, commit, pull)",
        sub: "git",
        keywords: "changes git diff commit revert pull back worktree",
        run: () => openWorkbenchDrawer("changes"),
      },
      {
        title: "Open Terminal",
        sub: "shell",
        keywords: "terminal shell pty bash zsh interactive remote",
        run: () => openWorkbenchDrawer("terminal"),
      },
      {
        title: "Open Web Preview",
        sub: "localhost",
        keywords: "preview port tunnel localhost web server hmr websocket",
        run: () => openWorkbenchDrawer("preview"),
      },
      {
        title: "Move this session to another machine",
        sub: "move",
        keywords: "hand off move migrate transfer node machine",
        run: () => el("btn-move").click(),
      },
      {
        title: "Message another session",
        sub: "handoff",
        keywords: "message peer session envelope workspace diff",
        run: () => el("btn-msg-peer").click(),
      },
      {
        title: "Share a file from this workspace",
        sub: "file",
        keywords: "share artifact file",
        run: () => el("btn-share-file").click(),
      },
      {
        title: "Fork this session",
        sub: "fork",
        keywords: "fork branch driver agent",
        run: () => el("btn-fork").click(),
      },
      {
        title: "Pause this session",
        sub: "pause",
        keywords: "pause hibernate sleep cold",
        run: () => el("btn-hibernate").click(),
      }
    );
  }
  for (const act of actions) {
    if (!ql || act.title.toLowerCase().includes(ql) || act.keywords.includes(ql)) {
      items.push({
        group: "Actions",
        title: act.title,
        sub: act.sub,
        dotClass: null,
        run: act.run,
      });
    }
  }

  return items;
}

function renderPaletteResults() {
  const container = el("palette-results");
  const items = state.palette.items;
  container.innerHTML = "";

  if (items.length === 0) {
    const empty = document.createElement("div");
    empty.className = "group-empty";
    empty.style.padding = "16px 12px";
    empty.textContent = "No matching sessions, nodes, or commands.";
    container.appendChild(empty);
    return;
  }

  let lastGroup = null;
  items.forEach((item, idx) => {
    if (item.group !== lastGroup) {
      lastGroup = item.group;
      const lbl = document.createElement("div");
      lbl.className = "palette-group-label";
      lbl.textContent = item.group;
      container.appendChild(lbl);
    }

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `palette-item ${idx === state.palette.selectedIdx ? "selected" : ""}`;
    const dotHtml = item.dotClass ? `<span class="dot-state ${item.dotClass}"></span>` : "";
    btn.innerHTML = `
      <span class="palette-item-left">
        ${dotHtml}
        <span class="palette-item-title">${escapeHtml(item.title)}</span>
      </span>
      <span class="palette-item-sub">${escapeHtml(item.sub)}</span>
    `;
    btn.onclick = () => runPaletteItem(idx);
    container.appendChild(btn);
  });
}

function openPalette() {
  const dlg = el("modal-palette");
  const input = el("palette-input");
  input.value = "";
  state.palette.items = buildPaletteItems("");
  state.palette.selectedIdx = 0;
  renderPaletteResults();
  if (!dlg.open) dlg.showModal();
  input.focus();
}

async function runPaletteItem(idx) {
  const item = state.palette.items[idx];
  if (!item) return;
  el("modal-palette").close();
  try {
    await item.run();
  } catch (err) {
    showToast(err.message);
  }
}

function jumpNextAttention() {
  const urgent = getAttentionSessions();
  if (urgent.length === 0) {
    showToast("No pending approvals.");
    return;
  }
  const curIdx = urgent.findIndex((s) => s.session_id === state.activeSessionId);
  const next = urgent[(curIdx + 1) % urgent.length];
  selectSession(next.session_id);
}

function cycleSession(delta) {
  const list = Array.from(state.sessions.values()).sort(
    (a, b) => b.updated_at_ms - a.updated_at_ms
  );
  if (list.length === 0) return;
  const idx = list.findIndex((s) => s.session_id === state.activeSessionId);
  const nextIdx = idx === -1 ? 0 : (idx + delta + list.length) % list.length;
  selectSession(list[nextIdx].session_id);
}

// ── WebSocket Live Stream ───────────────────────────────────────────────────

function connectWs() {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(`${proto}//${location.host}/ws`);
  state.ws = ws;

  ws.onopen = () => {
    const badge = el("conn-badge");
    badge.className = "conn-indicator online";
    el("conn-label").textContent = "live";
    ws.send(JSON.stringify({ type: "subscribe_all" }));
  };

  ws.onmessage = (msg) => {
    let frame;
    try {
      frame = JSON.parse(msg.data);
    } catch {
      return;
    }
    if (frame.type === "session_updated") {
      state.sessions.set(frame.session.session_id, frame.session);
      renderSessionList();
      renderAttentionInbox();
      if (frame.session.session_id === state.activeSessionId) {
        renderActiveHeader();
      }
    } else if (frame.type === "peer_updated") {
      state.peers.set(frame.peer.endpoint_id, frame.peer);
      renderPeers();
      renderLanPeers();
    } else if (frame.type === "client_paired") {
      flashClientPairedBanner(frame.client);
      showToast(`Phone / client paired: ${frame.client.label}`);
      refreshAuthStatus().then(() => {
        if (el("modal-connect")?.open && state.connectTab === "phone") {
          generateMobilePairQr();
        }
      });
    } else if (frame.type === "lan_peer_discovered") {
      state.lanPeers = [
        ...state.lanPeers.filter((p) => p.endpoint_id !== frame.peer.endpoint_id),
        frame.peer,
      ];
      renderLanPeers();
    } else if (frame.type === "lan_pair_requested") {
      state.lanPendingRequests = [
        ...state.lanPendingRequests.filter((r) => r.request_id !== frame.request.request_id),
        frame.request,
      ];
      renderLanPendingRequests();
      renderLanPeers();
      if (frame.request.direction === "incoming") {
        showToast(
          `@${frame.request.remote_name} wants to pair (code ${frame.request.sas_code})`,
          {
            label: "Review",
            onClick: () => openConnectModal("nodes"),
          }
        );
      }
    } else if (frame.type === "lan_pair_resolved") {
      state.lanPendingRequests = state.lanPendingRequests.filter(
        (r) => r.request_id !== frame.request_id
      );
      renderLanPendingRequests();
      refreshPeers().catch(() => {});
      refreshLanPeers().catch(() => {});
      if (frame.approved) {
        api("/api/sessions")
          .then((sessions) => {
            for (const s of sessions) state.sessions.set(s.session_id, s);
            renderSessionList();
            renderAttentionInbox();
          })
          .catch(() => {});
        showToast(`Paired with @${frame.peer_label || "machine"}`);
      }
    } else if (frame.type === "drivers_updated") {
      if (state.info) {
        state.info.drivers = frame.drivers;
        const localPeer = state.peers.get(state.info.node_id);
        if (localPeer) localPeer.drivers = frame.drivers;
      }
      renderDrivers();
      renderPeers();
      renderHarnessesPanel();
    } else if (frame.type === "event") {
      const ev = frame.event;
      mergeEvents(ev.session_id, [ev]);
      if (ev.session_id === state.activeSessionId) {
        scheduleTimelineRender();
      }
      if (ev.kind.type === "approval_requested") {
        refreshApprovals(ev.session_id);
        const aprId = ev.kind.approval_id;
        if (aprId && !state.seenApprovalIds.has(aprId)) {
          state.seenApprovalIds.add(aprId);
          const sess = state.sessions.get(ev.session_id);
          const sessTitle = sess ? `@${sess.owner_name || "local"} / ${sess.title}` : ev.session_id;
          fireApprovalNotification({
            title: `Approval needed · ${ev.kind.tool}`,
            body: `${sessTitle}: ${ev.kind.summary || ""}`,
            sessionId: ev.session_id,
          });
        }
      } else if (ev.kind.type === "approval_resolved") {
        refreshApprovals(ev.session_id);
      } else if (ev.kind.type === "turn_completed" && ev.session_id === state.activeSessionId) {
        refreshSessionChanges(ev.session_id, {
          silent: !(state.preview.open && state.workbenchTab === "changes"),
        });
      }
    }
  };

  ws.onclose = () => {
    const badge = el("conn-badge");
    badge.className = "conn-indicator offline";
    el("conn-label").textContent = "reconnecting";
    setTimeout(connectWs, 1500);
  };
}

async function spawnSession(payload) {
  const summary = await api("/api/sessions", {
    method: "POST",
    body: JSON.stringify(payload),
  });
  state.sessions.set(summary.session_id, summary);
  await selectSession(summary.session_id);
}

async function refreshPeers() {
  const peers = await api("/api/peers");
  state.peers.clear();
  for (const p of peers) {
    state.peers.set(p.endpoint_id, p);
  }
  renderPeers();
}

// ── Event Wiring ────────────────────────────────────────────────────────────

function closeOverflowMenu() {
  const menu = el("session-more-menu");
  if (menu) menu.open = false;
}

function wireEvents() {
  // Theme toggle
  const savedTheme = localStorage.getItem("wisp-theme") || "light";
  document.documentElement.dataset.theme = savedTheme;
  el("theme-toggle").onclick = () => {
    const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    localStorage.setItem("wisp-theme", next);
  };

  // Sidebar collapse/expand + Mobile drawer + Mobile Chat/Preview switch
  el("btn-collapse-sidebar").onclick = () => {
    if (isMobileViewport()) setMobileDrawer(false);
    else setSidebarCollapsed(true);
  };
  el("btn-expand-sidebar").onclick = () => setSidebarCollapsed(false);
  el("btn-mobile-menu").onclick = () => setMobileDrawer(!state.mobileDrawerOpen);
  el("sidebar-backdrop").onclick = () => setMobileDrawer(false);
  el("btn-mobile-palette").onclick = () => openPalette();
  el("btn-mobile-attention").onclick = () => jumpNextAttention();
  document.querySelectorAll("[data-mobile-view]").forEach((btn) => {
    btn.onclick = () => {
      state.mobileShowPreview = btn.dataset.mobileView === "preview";
      applyLayoutClasses();
    };
  });

  window.addEventListener("resize", () => {
    if (isNarrowDesktop() && state.preview.open && !state.sidebarCollapsed) {
      state.sidebarAutoCollapsedByPreview = true;
      state.sidebarCollapsed = true;
    }
    applyLayoutClasses();
  });

  // Close header overflow menu on outside click
  document.addEventListener("click", (e) => {
    const menu = el("session-more-menu");
    if (menu && menu.open && !menu.contains(e.target)) {
      menu.open = false;
    }
  });

  // Global keyboard shortcuts
  document.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      const dlg = el("modal-palette");
      if (dlg.open) dlg.close();
      else openPalette();
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key === "\\") {
      e.preventDefault();
      if (isMobileViewport()) setMobileDrawer(!state.mobileDrawerOpen);
      else setSidebarCollapsed(!state.sidebarCollapsed);
      return;
    }
    if (e.altKey && e.key.toLowerCase() === "a") {
      e.preventDefault();
      jumpNextAttention();
      return;
    }
    if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      e.preventDefault();
      cycleSession(e.key === "ArrowDown" ? 1 : -1);
      return;
    }
    if (e.key === "Escape" && !anyModalOpen()) {
      if (state.mobileDrawerOpen) {
        setMobileDrawer(false);
        return;
      }
      if (state.routeTarget) {
        clearComposerRoute();
        return;
      }
    }

    // Single-key Approval Dock triage (`a` = Allow Once, `A` = Allow Session, `d` = Deny)
    if (!e.metaKey && !e.ctrlKey && !e.altKey && !isEditableFocused() && !anyModalOpen()) {
      const pending = state.approvalsBySession.get(state.activeSessionId) || [];
      if (pending.length > 0) {
        const first = pending[0];
        if (e.key === "a") {
          e.preventDefault();
          resolveApproval(first.session_id, first.approval_id, "allow_once");
        } else if (e.key === "A") {
          e.preventDefault();
          resolveApproval(first.session_id, first.approval_id, "allow_session");
        } else if (e.key === "d") {
          e.preventDefault();
          resolveApproval(first.session_id, first.approval_id, "deny");
        }
      }
    }
  });

  // Palette modal wiring
  el("btn-palette").onclick = () => openPalette();
  el("palette-input").oninput = (e) => {
    state.palette.items = buildPaletteItems(e.target.value);
    state.palette.selectedIdx = 0;
    renderPaletteResults();
  };
  el("palette-input").onkeydown = (e) => {
    const len = state.palette.items.length;
    if (e.key === "ArrowDown" && len > 0) {
      e.preventDefault();
      state.palette.selectedIdx = (state.palette.selectedIdx + 1) % len;
      renderPaletteResults();
    } else if (e.key === "ArrowUp" && len > 0) {
      e.preventDefault();
      state.palette.selectedIdx = (state.palette.selectedIdx - 1 + len) % len;
      renderPaletteResults();
    } else if (e.key === "Enter" && len > 0) {
      e.preventDefault();
      runPaletteItem(state.palette.selectedIdx);
    }
  };
  el("modal-palette").addEventListener("click", (e) => {
    if (e.target === el("modal-palette")) el("modal-palette").close();
  });

  // Attention strip collapse + Next jump
  el("btn-toggle-attention").onclick = () => {
    state.attentionCollapsed = !state.attentionCollapsed;
    renderAttentionInbox();
  };
  el("btn-next-attention").onclick = () => jumpNextAttention();

  // Sidebar grouping tabs
  document.querySelectorAll(".group-tab").forEach((tab) => {
    const active = tab.dataset.group === state.groupMode;
    tab.classList.toggle("active", active);
    tab.setAttribute("aria-selected", String(active));
    tab.onclick = () => {
      state.groupMode = tab.dataset.group;
      localStorage.setItem("wisp-group-mode", state.groupMode);
      document.querySelectorAll(".group-tab").forEach((t) => {
        const isAct = t.dataset.group === state.groupMode;
        t.classList.toggle("active", isAct);
        t.setAttribute("aria-selected", String(isAct));
      });
      renderSessionList();
    };
  });

  el("session-filter").oninput = (e) => {
    state.filter = e.target.value;
    renderSessionList();
  };

  document.querySelectorAll("[data-close-modal]").forEach((btn) => {
    btn.onclick = () => el(btn.dataset.closeModal).close();
  });

  const openNodesModal = () => openConnectModal("nodes");
  el("btn-peers").onclick = openNodesModal;
  el("btn-footer-pair").onclick = openNodesModal;
  if (el("btn-harnesses")) el("btn-harnesses").onclick = () => openConnectModal("harnesses");
  if (el("btn-empty-setup")) el("btn-empty-setup").onclick = () => openConnectModal("harnesses");

  document.querySelectorAll("[data-connect-tab]").forEach((btn) => {
    btn.onclick = () => switchConnectTab(btn.dataset.connectTab);
  });

  const connectDlg = el("modal-connect");
  if (connectDlg) {
    connectDlg.addEventListener("close", () => closeSetupTerminal());
  }

  if (el("btn-lan-refresh")) {
    el("btn-lan-refresh").onclick = () => refreshLanPeers();
  }

  const sshInput = el("ssh-target-input");
  const sshPreview = el("ssh-cmd-preview");
  if (sshInput && sshPreview) {
    sshInput.oninput = () => {
      const target = sshInput.value.trim() || "user@server";
      sshPreview.innerHTML = `Run <code>wisp add-node ${escapeHtml(target)}</code> in your terminal to install, start, and pair automatically.`;
    };
  }
  if (el("btn-copy-ssh-cmd")) {
    el("btn-copy-ssh-cmd").onclick = () => {
      const target = (sshInput && sshInput.value.trim()) || "user@server";
      copyText(`wisp add-node ${target}`, `Copied: wisp add-node ${target}`);
    };
  }

  el("btn-gen-ticket").onclick = async () => {
    try {
      const resp = await api("/api/pair", { method: "POST", body: JSON.stringify({}) });
      const box = el("pair-invite-out");
      const joinOut = el("pair-join-cmd");
      const bootOut = el("pair-bootstrap-cmd");
      if (joinOut) joinOut.value = resp.join_command || `wisp join ${resp.ticket}`;
      if (bootOut) bootOut.value = resp.bootstrap_command || "";
      if (box) box.classList.remove("hidden");
      if (joinOut) joinOut.select();
      showToast("Pairing invite generated (valid 5m)");
    } catch (err) {
      showToast(err.message);
    }
  };

  if (el("btn-copy-join-cmd")) {
    el("btn-copy-join-cmd").onclick = () => {
      const cmd = el("pair-join-cmd")?.value;
      if (cmd) copyText(cmd, "Copied wisp join command");
    };
  }
  if (el("btn-copy-bootstrap-cmd")) {
    el("btn-copy-bootstrap-cmd").onclick = () => {
      const cmd = el("pair-bootstrap-cmd")?.value;
      if (cmd) copyText(cmd, "Copied fresh-server 1-liner");
    };
  }

  el("form-join").onsubmit = async (e) => {
    e.preventDefault();
    const ticket = el("join-ticket-in").value.trim();
    if (!ticket) return;
    try {
      const peer = await api("/api/join", {
        method: "POST",
        body: JSON.stringify({ ticket }),
      });
      el("join-ticket-in").value = "";
      await refreshPeers();
      const sessions = await api("/api/sessions");
      for (const s of sessions) state.sessions.set(s.session_id, s);
      renderSessionList();
      renderAttentionInbox();
      showToast(`Paired with @${peer.label}`);
    } catch (err) {
      showToast(err.message);
    }
  };

  el("btn-new-session").onclick = () => openNewSessionForNode(null);
  el("btn-empty-new").onclick = () => openNewSessionForNode(null);
  el("btn-empty-demo").onclick = () =>
    spawnSession({
      title: "Demo Session",
      driver: "mock",
      workspace: { path: "." },
      initial_prompt: "Inspect the workspace and summarize what wisp can do",
    });

  // Update available drivers dynamically when Target Node changes in New Session modal
  el("new-node").onchange = () => {
    populateDriverSelect(el("new-driver"), getPeerDrivers(el("new-node").value));
  };

  if (el("new-worktree")) {
    el("new-worktree").onchange = () => {
      el("new-branch-field")?.classList.toggle("hidden", !el("new-worktree").checked);
    };
  }

  el("form-new-session").onsubmit = async (e) => {
    e.preventDefault();
    try {
      const isolate = Boolean(el("new-worktree") && el("new-worktree").checked);
      const branch = isolate && el("new-branch") ? el("new-branch").value.trim() || null : null;
      await spawnSession({
        node_id: el("new-node").value || null,
        title: el("new-title").value.trim() || null,
        driver: el("new-driver").value,
        workspace: { path: el("new-workspace").value.trim() || "." },
        initial_prompt: el("new-prompt").value.trim() || null,
        isolate_worktree: isolate,
        branch,
      });
      el("new-title").value = "";
      el("new-prompt").value = "";
      if (el("new-worktree")) el("new-worktree").checked = false;
      if (el("new-branch")) el("new-branch").value = "";
      el("new-branch-field")?.classList.add("hidden");
      el("modal-new").close();
    } catch (err) {
      showToast(err.message);
    }
  };

  // Mode switch
  document.querySelectorAll(".mode-btn").forEach((btn) => {
    btn.onclick = () => {
      state.promptMode = btn.dataset.mode;
      document.querySelectorAll(".mode-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
    };
  });

  // Route bar controls
  el("btn-clear-route").onclick = () => clearComposerRoute();
  document.querySelectorAll("[data-route-kind]").forEach((btn) => {
    btn.onclick = () => {
      state.routeKind = btn.dataset.routeKind;
      renderComposerRoute();
    };
  });

  const triggerMentionPicker = () => {
    const input = el("prompt-input");
    if (!input.value.startsWith("@")) {
      input.value = `@${input.value}`;
    }
    input.focus();
    input.setSelectionRange(1, 1);
    autoGrowComposer();
    updateMentionFromInput();
  };
  el("btn-composer-mention").onclick = triggerMentionPicker;

  // Share File modal (composer button & overflow menu)
  const openShareModal = () => {
    closeOverflowMenu();
    if (!state.activeSessionId) return;
    el("share-path").value = "";
    el("modal-share").showModal();
    setTimeout(() => el("share-path").focus(), 20);
  };
  el("btn-share-file").onclick = openShareModal;
  el("btn-menu-share").onclick = openShareModal;

  el("form-share").onsubmit = async (e) => {
    e.preventDefault();
    if (!state.activeSessionId) return;
    const path = el("share-path").value.trim();
    if (!path) return;
    try {
      const att = await api(`/api/sessions/${state.activeSessionId}/artifacts`, {
        method: "POST",
        body: JSON.stringify({ path }),
      });
      el("modal-share").close();
      showToast(`Shared ${att.name}`);
    } catch (err) {
      showToast(err.message);
    }
  };

  // Quick demo chips (only shown on empty mock sessions)
  document.querySelectorAll(".chip[data-prompt]").forEach((chip) => {
    chip.onclick = () => {
      el("prompt-input").value = chip.dataset.prompt;
      autoGrowComposer();
      el("composer").requestSubmit();
    };
  });

  // Composer input + auto-grow + @ mention autocomplete
  el("prompt-input").oninput = () => {
    autoGrowComposer();
    updateMentionFromInput();
  };
  el("prompt-input").onkeydown = (e) => {
    if (state.mention.open && state.mention.items.length > 0) {
      const len = state.mention.items.length;
      if (e.key === "ArrowDown") {
        e.preventDefault();
        state.mention.selectedIdx = (state.mention.selectedIdx + 1) % len;
        renderMentionPopover();
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        state.mention.selectedIdx = (state.mention.selectedIdx - 1 + len) % len;
        renderMentionPopover();
        return;
      }
      if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && !e.metaKey && !e.ctrlKey)) {
        e.preventDefault();
        applyMentionItem(state.mention.items[state.mention.selectedIdx]);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        closeMentionPopover();
        return;
      }
    }
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      el("composer").requestSubmit();
    }
  };

  el("composer").onsubmit = async (e) => {
    e.preventDefault();
    closeMentionPopover();
    const sid = state.activeSessionId;
    const rawText = el("prompt-input").value.trim();
    if (!rawText) return;

    if (state.routeTarget) {
      const target = state.routeTarget;
      const kind = state.routeKind;
      const attachWorkspace = el("route-attach-ws") ? el("route-attach-ws").checked : false;
      el("prompt-input").value = "";
      autoGrowComposer();
      clearComposerRoute();
      try {
        await dispatchToTarget(target, rawText, { kind, attachWorkspace });
      } catch (err) {
        showToast(err.message);
      }
      return;
    }

    const parsed = resolveInlineAtAddress(rawText);
    if (parsed) {
      el("prompt-input").value = "";
      autoGrowComposer();
      try {
        await dispatchToTarget(parsed.target, parsed.body, { kind: "direct" });
      } catch (err) {
        showToast(err.message);
      }
      return;
    }

    if (!sid) return;
    el("prompt-input").value = "";
    autoGrowComposer();
    try {
      await api(`/api/sessions/${sid}/prompt`, {
        method: "POST",
        body: JSON.stringify({ text: rawText, mode: state.promptMode }),
      });
    } catch (err) {
      showToast(err.message);
    }
  };

  // Studio Workbench Drawer controls (Changes | Terminal | Preview)
  el("btn-changes").onclick = () => toggleWorkbenchTab("changes");
  el("btn-terminal").onclick = () => toggleWorkbenchTab("terminal");
  el("btn-preview").onclick = () => toggleWorkbenchTab("preview");

  document.querySelectorAll("[data-wb-tab]").forEach((btn) => {
    btn.onclick = () => openWorkbenchDrawer(btn.dataset.wbTab);
  });

  // Changes tab controls
  el("btn-changes-refresh").onclick = () => {
    if (state.activeSessionId) refreshSessionChanges(state.activeSessionId);
  };
  el("btn-changes-pull").onclick = () => pullSessionChangesBack();
  el("form-commit").onsubmit = async (e) => {
    e.preventDefault();
    const msg = el("commit-message-input").value.trim();
    if (!msg) return;
    await commitWorkspaceChanges(msg);
  };

  // Terminal tab controls (direct keystrokes + paste + bottom command bar)
  const termScreen = el("term-screen");
  if (termScreen) {
    termScreen.addEventListener("keydown", (e) => {
      if (!state.terminal.connected) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") return; // keep ⌘K global palette
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "c") {
        // Allow copy if user highlighted text; otherwise send SIGINT (^C)
        const sel = window.getSelection();
        if (sel && sel.toString().length > 0 && e.metaKey) return;
        e.preventDefault();
        sendTermInput("\x03");
        return;
      }
      if (e.ctrlKey && e.key.length === 1) {
        const code = e.key.toUpperCase().charCodeAt(0) - 64;
        if (code >= 1 && code <= 26) {
          e.preventDefault();
          sendTermInput(String.fromCharCode(code));
          return;
        }
      }
      if (e.metaKey || e.altKey) return;

      const specialMap = {
        Enter: "\r",
        Backspace: "\x7f",
        Tab: "\t",
        Escape: "\x1b",
        ArrowUp: "\x1b[A",
        ArrowDown: "\x1b[B",
        ArrowRight: "\x1b[C",
        ArrowLeft: "\x1b[D",
        Home: "\x1b[H",
        End: "\x1b[F",
        Delete: "\x1b[3~",
      };
      if (specialMap[e.key]) {
        e.preventDefault();
        sendTermInput(specialMap[e.key]);
      } else if (e.key.length === 1) {
        e.preventDefault();
        sendTermInput(e.key);
      }
    });

    termScreen.addEventListener("paste", (e) => {
      if (!state.terminal.connected) return;
      const text = e.clipboardData && e.clipboardData.getData("text");
      if (text) {
        e.preventDefault();
        sendTermInput(text);
      }
    });
  }

  el("form-term-line").onsubmit = (e) => {
    e.preventDefault();
    const inp = el("term-line-input");
    const cmd = inp.value;
    inp.value = "";
    if (!state.terminal.connected && state.activeSessionId) {
      connectTerminal(state.activeSessionId);
      setTimeout(() => sendTermInput(`${cmd}\r`), 350);
    } else {
      sendTermInput(`${cmd}\r`);
    }
  };
  el("btn-term-ctrlc").onclick = () => sendTermInput("\x03");
  el("btn-term-clear").onclick = () => {
    state.terminal.raw = "";
    renderTermScreen();
  };
  el("btn-term-reconnect").onclick = () => {
    if (state.activeSessionId) connectTerminal(state.activeSessionId);
  };

  // Preview tab controls (HTTP + WebSocket/HMR Proxy | Direct TCP)
  document.querySelectorAll("[data-preview-mode]").forEach((btn) => {
    btn.onclick = () => {
      state.preview.mode = btn.dataset.previewMode;
      applyPreviewModeUrl();
    };
  });

  el("form-preview-port").onsubmit = (e) => {
    e.preventDefault();
    const port = Number(el("preview-port-input").value);
    if (!port || port < 1 || port > 65535) {
      showToast("Enter a valid port number (1–65535)");
      return;
    }
    const active = state.sessions.get(state.activeSessionId);
    openRemotePreview(
      state.preview.nodeId || (active && active.owner_node),
      state.preview.nodeName || (active && active.owner_name),
      port,
      "/"
    );
  };

  el("btn-preview-refresh").onclick = () => {
    const frame = el("preview-iframe");
    if (frame && !frame.classList.contains("hidden") && frame.src && frame.src !== "about:blank") {
      const url = new URL(frame.src, location.origin);
      url.searchParams.set("_wisp_reload", String(Date.now()));
      frame.src = url.toString();
    }
  };

  el("btn-preview-close").onclick = () => closeRemotePreview();
  el("btn-copy-tcp").onclick = () => {
    if (state.preview.tunnel && state.preview.tunnel.local_url) {
      copyText(
        state.preview.tunnel.local_url,
        `Copied ${state.preview.tunnel.local_url}`
      );
    }
  };
  el("btn-stop-tunnel").onclick = () => stopActiveTunnel();

  // Phone & Remote Access QR + Hot-Bind + Push Alerts controls
  el("btn-remote-access").onclick = () => openConnectModal("phone");
  el("btn-gen-qr").onclick = () => generateMobilePairQr();
  if (el("btn-apply-origin")) {
    el("btn-apply-origin").onclick = () => {
      const custom = el("remote-origin-input")?.value.trim();
      generateMobilePairQr(custom || null);
    };
  }
  if (el("btn-enable-remote")) {
    el("btn-enable-remote").onclick = async () => {
      const btn = el("btn-enable-remote");
      const prev = btn.textContent;
      btn.disabled = true;
      btn.textContent = "Enabling Wi-Fi / Tailscale listener…";
      try {
        state.auth = await api("/api/auth/enable-remote", { method: "POST" });
        state.selectedOrigin = null;
        renderPhonePanel();
        await generateMobilePairQr();
        showToast("Phone access turned on. Scan the QR code with your phone.");
      } catch (err) {
        showToast(`Enable failed: ${err.message}`);
      } finally {
        btn.disabled = false;
        btn.textContent = prev;
      }
    };
  }
  if (el("btn-disable-remote")) {
    el("btn-disable-remote").onclick = async () => {
      try {
        state.auth = await api("/api/auth/disable-remote", { method: "POST" });
        renderPhonePanel();
        showToast("Phone access turned off");
      } catch (err) {
        showToast(`Disable failed: ${err.message}`);
      }
    };
  }
  el("btn-copy-pair-url").onclick = () => {
    const url = el("remote-pair-url").value;
    if (url) copyText(url, "Mobile pairing link copied");
  };

  // Harnesses & Interactive Setup PTY controls
  if (el("btn-drivers-refresh")) {
    el("btn-drivers-refresh").onclick = () => refreshDriversStatus({ toast: true });
  }
  if (el("btn-setup-ctrlc")) {
    el("btn-setup-ctrlc").onclick = () => sendSetupTermInput("\x03");
  }
  if (el("btn-setup-close")) {
    el("btn-setup-close").onclick = () => closeSetupTerminal();
  }
  if (el("form-setup-input")) {
    el("form-setup-input").onsubmit = (e) => {
      e.preventDefault();
      const inp = el("setup-term-input");
      if (!inp) return;
      const val = inp.value;
      inp.value = "";
      sendSetupTermInput(`${val}\r`);
    };
  }
  const setupScreen = el("setup-term-screen");
  if (setupScreen) {
    setupScreen.addEventListener("keydown", (e) => {
      if (!state.setupTerm.ws || state.setupTerm.ws.readyState !== WebSocket.OPEN) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "c") {
        const sel = window.getSelection();
        if (sel && sel.toString().length > 0 && e.metaKey) return;
        e.preventDefault();
        sendSetupTermInput("\x03");
        return;
      }
      if (e.metaKey || e.altKey) return;
      const specialMap = {
        Enter: "\r",
        Backspace: "\x7f",
        Tab: "\t",
        Escape: "\x1b",
        ArrowUp: "\x1b[A",
        ArrowDown: "\x1b[B",
        ArrowRight: "\x1b[C",
        ArrowLeft: "\x1b[D",
      };
      if (specialMap[e.key]) {
        e.preventDefault();
        sendSetupTermInput(specialMap[e.key]);
      } else if (e.key.length === 1) {
        e.preventDefault();
        sendSetupTermInput(e.key);
      }
    });
    setupScreen.addEventListener("paste", (e) => {
      if (!state.setupTerm.ws || state.setupTerm.ws.readyState !== WebSocket.OPEN) return;
      const text = e.clipboardData && e.clipboardData.getData("text");
      if (text) {
        e.preventDefault();
        sendSetupTermInput(text);
      }
    });
  }
  el("toggle-os-alerts").onchange = async () => {
    const checked = el("toggle-os-alerts").checked;
    state.alerts.enabled = checked;
    localStorage.setItem("wisp-os-alerts", checked ? "1" : "0");
    if (checked && typeof Notification !== "undefined" && Notification.permission === "default") {
      try {
        await Notification.requestPermission();
      } catch {
        // ignore
      }
    }
    updateAlertsPermissionUI();
  };
  el("toggle-chime").onchange = () => {
    const checked = el("toggle-chime").checked;
    state.alerts.chime = checked;
    localStorage.setItem("wisp-chime", checked ? "1" : "0");
    if (checked) playApprovalChime();
  };
  el("btn-test-alert").onclick = async () => {
    if (typeof Notification !== "undefined" && Notification.permission === "default") {
      try {
        await Notification.requestPermission();
      } catch {
        // ignore
      }
      updateAlertsPermissionUI();
    }
    playApprovalChime();
    fireApprovalNotification({
      title: "wisp · Test Alert",
      body: "Approval alerts are active on this device.",
      sessionId: state.activeSessionId,
    });
    showToast("Test alert triggered");
  };

  // Remote Auth Gate sign-in form
  el("form-auth-login").onsubmit = async (e) => {
    e.preventDefault();
    const token = el("auth-token-input").value.trim();
    const errEl = el("auth-error");
    if (!token) return;
    errEl.classList.add("hidden");
    try {
      state.auth = await api("/api/auth/login", {
        method: "POST",
        body: JSON.stringify({ token }),
      });
      el("auth-token-input").value = "";
      el("auth-gate").classList.add("hidden");
      await loadControlPlane();
    } catch (err) {
      errEl.textContent = err.message || "Invalid access token";
      errEl.classList.remove("hidden");
    }
  };

  // Header & Overflow Menu controls
  el("btn-interrupt").onclick = async () => {
    if (!state.activeSessionId) return;
    try {
      await api(`/api/sessions/${state.activeSessionId}/interrupt`, { method: "POST" });
      showToast("Interrupt sent");
    } catch (err) {
      showToast(err.message);
    }
  };

  el("btn-hibernate").onclick = async () => {
    closeOverflowMenu();
    if (!state.activeSessionId) return;
    try {
      await api(`/api/sessions/${state.activeSessionId}/hibernate`, { method: "POST" });
      showToast("Session paused. Send a message anytime to resume.");
    } catch (err) {
      showToast(err.message);
    }
  };

  el("btn-copy-id").onclick = () => {
    closeOverflowMenu();
    if (state.activeSessionId) {
      copyText(state.activeSessionId, `Copied ${state.activeSessionId}`);
    }
  };

  // Single Session Hand Off modal (with Tier-1 / Tier-2 preflight)
  el("btn-move").onclick = async () => {
    if (!state.activeSessionId) return;
    await refreshPeers().catch(() => {});
    const s = state.sessions.get(state.activeSessionId);
    const destinations = getSortedPeers().filter((p) => p.endpoint_id !== s.owner_node);
    if (destinations.length === 0) {
      showToast("Connect another machine first to move this session.", {
        label: "Connect",
        onClick: () => openConnectModal("nodes"),
      });
      return;
    }
    const sel = el("move-target");
    sel.innerHTML = "";
    for (const p of destinations) {
      const opt = document.createElement("option");
      opt.value = p.endpoint_id;
      const st = p.is_local ? "local" : p.online ? "online" : "offline";
      opt.textContent = `@${p.label} (${st})`;
      sel.appendChild(opt);
    }
    renderMovePreflight();
    el("modal-move").showModal();
  };

  el("move-target").onchange = () => renderMovePreflight();

  el("form-move").onsubmit = async (e) => {
    e.preventDefault();
    if (!state.activeSessionId) return;
    const btn = el("btn-confirm-move");
    const prevText = btn.textContent;
    btn.disabled = true;
    btn.textContent = "Moving…";
    try {
      const ack = await api(`/api/sessions/${state.activeSessionId}/move`, {
        method: "POST",
        body: JSON.stringify({
          target_node: el("move-target").value,
          workspace_hint: el("move-workspace").value.trim() || null,
        }),
      });
      el("move-workspace").value = "";
      el("modal-move").close();
      const sessions = await api("/api/sessions");
      for (const s of sessions) state.sessions.set(s.session_id, s);
      renderSessionList();
      await selectSession(ack.session_id);
      showToast(`Moved to @${ack.target_node_name}`);
    } catch (err) {
      showToast(err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = prevText;
    }
  };

  // Batch Drain ("Hand Off Local Node / Shut Laptop") modal
  el("drain-target").onchange = () => renderDrainPreview();

  el("form-drain").onsubmit = async (e) => {
    e.preventDefault();
    const btn = el("btn-confirm-drain");
    const prevText = btn.textContent;
    btn.disabled = true;
    btn.textContent = "Moving…";
    try {
      const report = await api("/api/drain", {
        method: "POST",
        body: JSON.stringify({
          target_node: el("drain-target").value,
          workspace_hint: el("drain-workspace").value.trim() || null,
        }),
      });
      el("drain-workspace").value = "";
      el("modal-drain").close();
      const sessions = await api("/api/sessions");
      for (const s of sessions) state.sessions.set(s.session_id, s);
      renderSessionList();
      renderAttentionInbox();
      if (state.activeSessionId) renderActiveHeader();

      const movedCount = (report.moved || []).length;
      const failCount = (report.failed || []).length;
      if (failCount === 0) {
        showToast(
          `Moved ${movedCount} session${movedCount === 1 ? "" : "s"} to @${report.target_node_name}. Safe to close your laptop.`
        );
      } else {
        showToast(`Moved ${movedCount} session${movedCount === 1 ? "" : "s"}, ${failCount} failed.`);
      }
    } catch (err) {
      showToast(err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = prevText;
    }
  };

  // Fork modal
  el("btn-fork").onclick = () => {
    closeOverflowMenu();
    if (!state.activeSessionId) return;
    const s = state.sessions.get(state.activeSessionId);
    el("fork-title").value = `${s.title} (fork)`;
    populateDriverSelect(el("fork-driver"), getPeerDrivers(s.owner_node), s.driver);
    el("modal-fork").showModal();
  };

  el("form-fork").onsubmit = async (e) => {
    e.preventDefault();
    if (!state.activeSessionId) return;
    try {
      const forked = await api(`/api/sessions/${state.activeSessionId}/fork`, {
        method: "POST",
        body: JSON.stringify({
          title: el("fork-title").value.trim() || null,
          override_driver: el("fork-driver").value,
        }),
      });
      state.sessions.set(forked.session_id, forked);
      el("modal-fork").close();
      await selectSession(forked.session_id);
      showToast(`Forked "${forked.title}"`);
    } catch (err) {
      showToast(err.message);
    }
  };

  // Message Peer Envelope modal
  el("btn-msg-peer").onclick = () => {
    closeOverflowMenu();
    if (!state.activeSessionId) return;
    const sel = el("env-target");
    sel.innerHTML = "";
    const peers = Array.from(state.sessions.values()).filter(
      (s) => s.session_id !== state.activeSessionId
    );
    if (peers.length === 0) {
      showToast("Start a second session first to message between sessions.");
      return;
    }
    for (const p of peers) {
      const opt = document.createElement("option");
      opt.value = p.session_id;
      opt.textContent = `@${p.owner_name || "local"} / ${p.title} (${p.driver} · ${formatStateLabel(p.state)})`;
      sel.appendChild(opt);
    }
    el("modal-envelope").showModal();
  };

  el("form-envelope").onsubmit = async (e) => {
    e.preventDefault();
    if (!state.activeSessionId) return;
    const targetSession = el("env-target").value;
    const body = el("env-body").value.trim();
    const attachCheckbox = el("env-attach-workspace");
    const attachWorkspace = attachCheckbox ? attachCheckbox.checked : false;
    if (!targetSession || !body) return;
    try {
      const env = await api("/api/envelopes", {
        method: "POST",
        body: JSON.stringify({
          from_session_id: state.activeSessionId,
          to_session_id: targetSession,
          body,
          attach_workspace: attachWorkspace,
        }),
      });
      el("env-body").value = "";
      if (attachCheckbox) attachCheckbox.checked = false;
      el("modal-envelope").close();
      const targetInfo = state.sessions.get(targetSession);
      const targetName = targetInfo
        ? `@${targetInfo.owner_name || "local"} / ${targetInfo.title}`
        : targetSession;
      const suffix = env && env.workspace_ref ? " (with git changes)" : "";
      showToast(`Sent to ${targetName}${suffix}`, {
        label: "Open",
        onClick: () => selectSession(targetSession),
      });
    } catch (err) {
      showToast(err.message);
    }
  };

  wireSplitResizer();
}

async function loadControlPlane() {
  try {
    state.info = await api("/api/info");
    renderDrivers();
    await refreshPeers();
    await refreshLanPeers();
    await refreshTunnels();
    const sessions = await api("/api/sessions");
    for (const s of sessions) {
      state.sessions.set(s.session_id, s);
    }
    renderSessionList();
    renderAttentionInbox();
    const deepSession = new URLSearchParams(location.search).get("session");
    if (deepSession && state.sessions.has(deepSession)) {
      await selectSession(deepSession);
    } else if (sessions.length > 0) {
      await selectSession(sessions[0].session_id);
    }
  } catch (err) {
    showToast(`Failed to reach daemon: ${err.message}`);
  }
  connectWs();
}

async function boot() {
  wireEvents();
  applyLayoutClasses();
  registerPwaServiceWorker();
  try {
    const auth = await api("/api/auth/status");
    state.auth = auth;
    if (!auth.authenticated) {
      el("auth-gate").classList.remove("hidden");
      setTimeout(() => el("auth-token-input")?.focus(), 40);
      return;
    }
  } catch {
    // Fallback to normal load if daemon predates auth endpoint
  }
  await loadControlPlane();
}

boot();
