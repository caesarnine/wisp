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
  // Remote Port Preview split-pane (tunneled over Iroh /wisp/tunnel/1)
  tunnels: [],
  preview: {
    open: false,
    nodeId: null,
    nodeName: null,
    port: null,
    subpath: "/",
    tunnel: null,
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
  showToast._t = setTimeout(() => toast.classList.add("hidden"), action ? 4800 : 3000);
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...options,
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok) {
    throw new Error((data && data.error) || `HTTP ${res.status}`);
  }
  return data;
}

function escapeHtml(str) {
  return String(str)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function formatTime(ms) {
  const d = new Date(ms);
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function getSortedPeers() {
  return Array.from(state.peers.values()).sort((a, b) => {
    if (a.is_local !== b.is_local) return a.is_local ? -1 : 1;
    if (a.online !== b.online) return a.online ? -1 : 1;
    return a.label.localeCompare(b.label);
  });
}

function getAttentionSessions() {
  return Array.from(state.sessions.values())
    .filter(
      (s) =>
        s.pending_approvals > 0 ||
        s.state === "waiting_approval" ||
        s.state === "failed"
    )
    .sort((a, b) => {
      if (a.pending_approvals !== b.pending_approvals) {
        return b.pending_approvals - a.pending_approvals;
      }
      return b.updated_at_ms - a.updated_at_ms;
    });
}

function renderDrivers() {
  if (!state.info) return;
  el("node-name").textContent = `${state.info.node_name} · ${state.info.node_id.slice(0, 12)}`;
  const pills = el("driver-pills");
  pills.innerHTML = "";
  for (const d of state.info.drivers) {
    const span = document.createElement("span");
    span.className = `driver-pill ${d.available ? "" : "unavailable"}`;
    span.title = d.description + (d.available ? " (ready)" : " (binary not on PATH)");
    span.textContent = d.name;
    pills.appendChild(span);
  }

  for (const selectId of ["new-driver", "fork-driver"]) {
    const sel = el(selectId);
    const current = sel.value;
    sel.innerHTML = "";
    for (const d of state.info.drivers) {
      const opt = document.createElement("option");
      opt.value = d.name;
      opt.textContent = `${d.name}${d.available ? "" : " (CLI not found)"}`;
      sel.appendChild(opt);
    }
    if (current) sel.value = current;
  }
}

function renderPeers() {
  const peers = getSortedPeers();
  const onlineCount = peers.filter((p) => p.is_local || p.online).length;
  const countLabel = el("peer-count-label");
  if (countLabel) {
    countLabel.textContent =
      peers.length === 1 ? "1 node" : `${onlineCount}/${peers.length} nodes`;
  }

  const newSel = el("new-node");
  if (newSel) {
    const prev = newSel.value;
    newSel.innerHTML = "";
    for (const p of peers) {
      const opt = document.createElement("option");
      opt.value = p.endpoint_id;
      const status = p.is_local ? "local" : p.online ? "online" : "offline";
      opt.textContent = `${p.label} (${status})`;
      newSel.appendChild(opt);
    }
    if (prev && peers.some((p) => p.endpoint_id === prev)) newSel.value = prev;
  }

  const list = el("peers-list");
  if (list) {
    list.innerHTML = "";
    for (const p of peers) {
      const row = document.createElement("div");
      row.className = "mono-subtle";
      row.style.cssText =
        "display:flex;justify-content:space-between;align-items:center;padding:6px 8px;border:1px solid var(--border-hairline);border-radius:6px;";
      const st = p.is_local ? "local" : p.online ? "online" : "offline";
      row.innerHTML = `<span><strong>${escapeHtml(p.label)}</strong> · ${p.endpoint_id.slice(0, 12)}</span><span>${st}</span>`;
      list.appendChild(row);
    }
  }

  // Footer Fleet Pills (click to filter sidebar to that node)
  const fleet = el("fleet-nodes");
  if (fleet) {
    fleet.innerHTML = "";
    for (const p of peers) {
      const pill = document.createElement("button");
      pill.type = "button";
      const isOnline = p.is_local || p.online;
      pill.className = `fleet-node-pill ${isOnline ? "" : "offline"}`;
      pill.title = `${p.label} (${p.endpoint_id.slice(0, 12)}) — click to filter sessions`;
      pill.innerHTML = `<span class="dot-state ${isOnline ? "dot-running" : "dot-cold"}"></span><span>${escapeHtml(p.label)}</span>`;
      pill.onclick = () => {
        const tag = `@${p.label}`;
        const next = state.filter.trim().toLowerCase() === tag.toLowerCase() ? "" : tag;
        state.filter = next;
        el("session-filter").value = next;
        renderSessionList();
      };
      fleet.appendChild(pill);
    }
  }

  // Keep By-Node sidebar view synchronized with peer online status
  if (state.groupMode === "node") {
    renderSessionList();
  }
}

function renderAttentionInbox() {
  const box = el("attention-inbox");
  const list = el("attention-list");
  const badge = el("attention-count");
  if (!box || !list || !badge) return;

  const urgent = getAttentionSessions();
  if (urgent.length === 0) {
    box.classList.add("hidden");
    list.innerHTML = "";
    return;
  }

  box.classList.remove("hidden");
  badge.textContent = String(urgent.length);
  list.innerHTML = "";

  for (const s of urgent) {
    const cachedApprovals = state.approvalsBySession.get(s.session_id);
    if (
      (s.pending_approvals > 0 || s.state === "waiting_approval") &&
      cachedApprovals === undefined &&
      !state.loadingApprovals.has(s.session_id)
    ) {
      state.loadingApprovals.add(s.session_id);
      refreshApprovals(s.session_id)
        .catch(() => {})
        .finally(() => {
          state.loadingApprovals.delete(s.session_id);
          renderAttentionInbox();
        });
    }

    const firstApr = cachedApprovals && cachedApprovals[0];
    const owner = s.owner_name || "local";
    const card = document.createElement("div");
    card.className = "attention-item";
    card.onclick = () => selectSession(s.session_id);

    const subText = firstApr
      ? `${firstApr.tool}: ${firstApr.summary}`
      : s.state === "failed"
        ? "Session failed — inspect timeline"
        : `${s.pending_approvals || 1} approval pending`;

    card.innerHTML = `
      <div class="attention-item-top">
        <span class="attention-item-title">${escapeHtml(s.title)}</span>
        <span class="mono-subtle">@${escapeHtml(owner)}</span>
      </div>
      <div class="attention-item-sub">${escapeHtml(subText)}</div>
    `;

    if (firstApr) {
      const actions = document.createElement("div");
      actions.className = "attention-item-actions";

      const allowBtn = document.createElement("button");
      allowBtn.type = "button";
      allowBtn.className = "btn btn-primary btn-xs";
      allowBtn.textContent = "Allow Once";
      allowBtn.onclick = (e) => {
        e.stopPropagation();
        resolveApproval(s.session_id, firstApr.approval_id, "allow_once");
      };

      const denyBtn = document.createElement("button");
      denyBtn.type = "button";
      denyBtn.className = "btn btn-danger-ghost btn-xs";
      denyBtn.textContent = "Deny";
      denyBtn.onclick = (e) => {
        e.stopPropagation();
        resolveApproval(s.session_id, firstApr.approval_id, "deny");
      };

      const inspectSpan = document.createElement("span");
      inspectSpan.className = "mono-subtle";
      inspectSpan.textContent = "Inspect →";

      const leftBtns = document.createElement("div");
      leftBtns.style.cssText = "display:flex;gap:5px;";
      leftBtns.appendChild(allowBtn);
      leftBtns.appendChild(denyBtn);

      actions.appendChild(leftBtns);
      actions.appendChild(inspectSpan);
      card.appendChild(actions);
    }

    list.appendChild(card);
  }
}

function createSessionButton(s, { showOwner = true } = {}) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = `session-item ${s.session_id === state.activeSessionId ? "active" : ""}`;
  btn.onclick = () => selectSession(s.session_id);

  const approvalHtml =
    s.pending_approvals > 0
      ? `<span class="approval-count">${s.pending_approvals} apr</span>`
      : "";
  const owner = s.owner_name || "local";
  const ownerPart = showOwner ? `<span>@${escapeHtml(owner)}</span><span>·</span>` : "";

  btn.innerHTML = `
    <div class="session-item-top">
      <span class="session-item-title">${escapeHtml(s.title)}</span>
      ${approvalHtml}
    </div>
    <div class="session-item-meta">
      <span class="dot-state dot-${s.state}"></span>
      ${ownerPart}
      <span>${escapeHtml(s.driver)}</span>
      <span>·</span>
      <span>${escapeHtml(s.state.replace("_", " "))}</span>
      <span>·</span>
      <span>#${s.last_seq}</span>
    </div>
  `;
  return btn;
}

function openNewSessionForNode(endpointId) {
  renderPeers();
  if (endpointId) {
    const sel = el("new-node");
    if (sel) sel.value = endpointId;
  }
  el("modal-new").showModal();
  setTimeout(() => el("new-title").focus(), 20);
}

function renderSessionList() {
  const list = el("session-list");
  const rawFilter = state.filter.trim().toLowerCase();
  const filter = rawFilter.startsWith("@") ? rawFilter.slice(1) : rawFilter;

  const items = Array.from(state.sessions.values())
    .sort((a, b) => b.updated_at_ms - a.updated_at_ms)
    .filter((s) => {
      if (!filter) return true;
      const owner = (s.owner_name || "local").toLowerCase();
      return (
        s.title.toLowerCase().includes(filter) ||
        s.session_id.toLowerCase().includes(filter) ||
        s.driver.toLowerCase().includes(filter) ||
        owner.includes(filter) ||
        (s.thread_id || "").toLowerCase().includes(filter)
      );
    });

  list.innerHTML = "";

  if (state.groupMode === "node") {
    const peers = getSortedPeers();
    const byOwner = new Map();
    for (const p of peers) {
      byOwner.set(p.endpoint_id, {
        endpointId: p.endpoint_id,
        label: p.label,
        online: p.is_local || p.online,
        isLocal: p.is_local,
        sessions: [],
      });
    }
    for (const s of items) {
      const key = s.owner_node || "local";
      if (!byOwner.has(key)) {
        byOwner.set(key, {
          endpointId: key,
          label: s.owner_name || "local",
          online: true,
          isLocal: false,
          sessions: [],
        });
      }
      byOwner.get(key).sessions.push(s);
    }

    let renderedAny = false;
    for (const group of byOwner.values()) {
      if (filter && group.sessions.length === 0 && !group.label.toLowerCase().includes(filter)) {
        continue;
      }
      renderedAny = true;
      const sec = document.createElement("div");
      sec.className = "group-section";

      const hdr = document.createElement("div");
      hdr.className = "group-header";
      const statusTxt = group.isLocal ? "local" : group.online ? "online" : "offline";
      hdr.innerHTML = `
        <div class="group-header-left">
          <span class="dot-state ${group.online ? "dot-running" : "dot-cold"}"></span>
          <span class="group-header-title">@${escapeHtml(group.label)}</span>
          <span class="group-header-meta">${statusTxt} · ${group.sessions.length}</span>
        </div>
      `;
      const spawnBtn = document.createElement("button");
      spawnBtn.type = "button";
      spawnBtn.className = "text-btn";
      spawnBtn.title = `Spawn new agent on @${group.label}`;
      spawnBtn.textContent = "+";
      spawnBtn.onclick = () => openNewSessionForNode(group.endpointId);
      hdr.appendChild(spawnBtn);
      sec.appendChild(hdr);

      if (group.sessions.length === 0) {
        const empty = document.createElement("div");
        empty.className = "group-empty";
        empty.textContent = "No sessions on this node";
        sec.appendChild(empty);
      } else {
        const box = document.createElement("div");
        box.className = "group-items";
        for (const s of group.sessions) {
          box.appendChild(createSessionButton(s, { showOwner: false }));
        }
        sec.appendChild(box);
      }
      list.appendChild(sec);
    }

    if (!renderedAny) {
      const p = document.createElement("p");
      p.className = "mono-subtle";
      p.style.padding = "12px 8px";
      p.textContent = "No matching nodes or sessions.";
      list.appendChild(p);
    }
    return;
  }

  if (state.groupMode === "thread") {
    if (items.length === 0) {
      const p = document.createElement("p");
      p.className = "mono-subtle";
      p.style.padding = "12px 8px";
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

  // Flat "All" view
  if (items.length === 0) {
    const p = document.createElement("p");
    p.className = "mono-subtle";
    p.style.padding = "12px 8px";
    p.textContent = filter ? "No matching sessions." : "No sessions yet.";
    list.appendChild(p);
    return;
  }
  for (const s of items) {
    list.appendChild(createSessionButton(s, { showOwner: true }));
  }
}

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

  // Include any active Iroh port tunnels already open to this session's owner node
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
    // Non-fatal if daemon is briefly unreachable
  }
}

function updatePreviewButtonBadge() {
  const btn = el("btn-preview");
  if (!btn || !state.activeSessionId) return;
  const ports = collectSessionPorts(state.activeSessionId);
  btn.textContent = ports.length > 0 ? `Preview (${ports.length})` : "Preview";
  renderPreviewDetectedChips(ports);
}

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

async function openRemotePreview(nodeId, nodeName, port, subpath = "/") {
  const pane = el("preview-pane");
  if (!pane) return;
  const active = state.sessions.get(state.activeSessionId);
  const resolvedNodeId = nodeId || (active && active.owner_node) || (state.info && state.info.node_id) || "";
  const resolvedNodeName = nodeName || (active && active.owner_name) || (state.info && state.info.node_name) || "local";

  state.preview.open = true;
  state.preview.nodeId = resolvedNodeId;
  state.preview.nodeName = resolvedNodeName;
  pane.classList.remove("hidden");
  el("preview-node-badge").textContent = `@${resolvedNodeName}`;
  renderPreviewDetectedChips(collectSessionPorts(state.activeSessionId));

  const targetPort = Number(port);
  if (!targetPort || targetPort < 1 || targetPort > 65535) {
    el("preview-port-input").focus();
    return;
  }

  state.preview.port = targetPort;
  state.preview.subpath = subpath || "/";
  el("preview-port-input").value = String(targetPort);
  const statusEl = el("preview-tunnel-status");
  statusEl.textContent = `Opening authenticated Iroh /wisp/tunnel/1 to @${resolvedNodeName}:${targetPort}…`;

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
    const cleanSub = (subpath || "/").replace(/^\/+/, "");
    const previewUrl = `${tunnel.preview_path}${cleanSub}`;
    el("link-preview-tab").href = previewUrl;
    el("preview-iframe").src = previewUrl;
    statusEl.innerHTML = `Iroh tunnel active · local TCP <a href="${escapeHtml(tunnel.local_url)}" target="_blank" rel="noopener"><code>${escapeHtml(tunnel.local_url)}</code></a> → @${escapeHtml(tunnel.node_name)}:${tunnel.remote_port}`;
    refreshTunnels();
  } catch (err) {
    statusEl.textContent = `Tunnel error: ${err.message}`;
    showToast(`Failed opening preview tunnel: ${err.message}`);
  }
}

function closeRemotePreview() {
  state.preview.open = false;
  const pane = el("preview-pane");
  if (pane) pane.classList.add("hidden");
  const frame = el("preview-iframe");
  if (frame) frame.src = "about:blank";
}

function renderActiveHeader() {
  const s = state.sessions.get(state.activeSessionId);
  if (!s) {
    el("empty-state").classList.remove("hidden");
    el("session-view").classList.add("hidden");
    return;
  }
  el("empty-state").classList.add("hidden");
  el("session-view").classList.remove("hidden");

  el("active-title").textContent = s.title;
  const pill = el("active-state-pill");
  pill.textContent = s.state.replace("_", " ");
  pill.className = `state-pill state-${s.state}`;
  el("active-node-tag").textContent = `@${s.owner_name || "local"}`;
  el("active-driver-tag").textContent = s.driver;
  el("active-id").textContent = s.session_id;
  el("active-gen").textContent = `gen ${s.generation}`;
  el("active-seq").textContent = `seq ${s.last_seq}`;
  el("active-workspace").textContent = s.workspace_path;
  el("active-workspace").title = s.workspace_path;

  const chips = el("quick-chips");
  if (s.driver === "mock") {
    chips.classList.remove("hidden");
  } else {
    chips.classList.add("hidden");
  }
  updatePreviewButtonBadge();
}

function renderTimeline() {
  const container = el("timeline");
  const events = state.eventsBySession.get(state.activeSessionId) || [];
  const wasNearBottom =
    container.scrollHeight - container.scrollTop - container.clientHeight < 90;

  // Coalesce streaming MessageDelta events per turn_id and pair tool starts/outputs
  const blocks = [];
  const turnBlocks = new Map();
  const toolBlocks = new Map();

  for (const ev of events) {
    const k = ev.kind;
    switch (k.type) {
      case "message_delta": {
        let block = turnBlocks.get(k.turn_id);
        if (!block) {
          block = {
            kind: "assistant",
            turn_id: k.turn_id,
            seq: ev.seq,
            ts: ev.timestamp_ms,
            reasoning: "",
            assistant: "",
            usage: null,
            stop_reason: null,
          };
          turnBlocks.set(k.turn_id, block);
          blocks.push(block);
        }
        if (k.channel === "reasoning") block.reasoning += k.text;
        else block.assistant += k.text;
        break;
      }
      case "turn_completed": {
        const block = turnBlocks.get(k.turn_id);
        if (block) {
          block.usage = k.usage;
          block.stop_reason = k.stop_reason;
        }
        break;
      }
      case "tool_call_started": {
        const tb = {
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
      default:
        blocks.push({ kind: "event", ev });
    }
  }

  container.innerHTML = "";
  for (const b of blocks) {
    const wrap = document.createElement("div");
    wrap.className = "entry";

    if (b.kind === "assistant") {
      const reasoningHtml = b.reasoning
        ? `<details class="reasoning-details"><summary>Reasoning trace</summary><div class="reasoning-body">${escapeHtml(b.reasoning)}</div></details>`
        : "";
      const footer = b.usage
        ? `${b.usage.input_tokens} in / ${b.usage.output_tokens} out · ${b.stop_reason || "done"}`
        : b.stop_reason || "streaming…";
      wrap.innerHTML = `
        <article class="entry-assistant">
          <div class="entry-meta">
            <span class="entry-role">agent</span>
            <span>seq #${b.seq} · ${formatTime(b.ts)} · ${escapeHtml(footer)}</span>
          </div>
          ${reasoningHtml}
          <div class="entry-text">${escapeHtml(b.assistant || (b.reasoning ? "" : "…"))}</div>
        </article>
      `;
      const detected = extractLoopbackPorts(b.assistant);
      if (detected.length > 0) {
        const active = state.sessions.get(state.activeSessionId);
        const ownerNode = active ? active.owner_node : "";
        const ownerName = (active && active.owner_name) || "local";
        const pillBar = document.createElement("div");
        pillBar.className = "port-pills";
        for (const p of detected) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "port-pill";
          btn.textContent = `↗ Preview @${ownerName}:${p.port}${p.subpath !== "/" ? p.subpath : ""}`;
          btn.onclick = () => openRemotePreview(ownerNode, ownerName, p.port, p.subpath);
          pillBar.appendChild(btn);
        }
        wrap.querySelector(".entry-assistant").appendChild(pillBar);
      }
    } else if (b.kind === "tool") {
      const status = b.output === null ? "running…" : b.is_error ? "error" : "ok";
      const outSection =
        b.output !== null
          ? `<pre>${escapeHtml(JSON.stringify(b.output, null, 2))}</pre>`
          : "";
      wrap.innerHTML = `
        <details class="entry-tool">
          <summary>
            <span>tool · ${escapeHtml(b.name)}</span>
            <span>${status} · #${b.seq}</span>
          </summary>
          <pre>${escapeHtml(JSON.stringify(b.input, null, 2))}</pre>
          ${outSection}
        </details>
      `;
    } else {
      const ev = b.ev;
      const k = ev.kind;
      if (k.type === "prompt_accepted") {
        wrap.innerHTML = `
          <article class="entry-prompt">
            <div class="entry-meta">
              <span class="entry-role">${escapeHtml(k.source.label)} · ${k.mode.replace("_", " ")}</span>
              <span>seq #${ev.seq} · ${formatTime(ev.timestamp_ms)}</span>
            </div>
            <div class="entry-text">${escapeHtml(k.text)}</div>
          </article>
        `;
      } else if (k.type === "envelope_sent" || k.type === "envelope_received") {
        const dir = k.type === "envelope_sent" ? "Sent envelope" : "Received envelope";
        const env = k.envelope;
        const peerSessionId =
          k.type === "envelope_sent"
            ? env.to && env.to.session_id
            : env.from && env.from.session_id;
        const peerSession = peerSessionId ? state.sessions.get(peerSessionId) : null;
        const deltaHtml = env.workspace_ref
          ? `<div class="mono-subtle" style="margin-top:6px;">Workspace delta attached · <code>${escapeHtml(env.workspace_ref.kind || "git_diff")}</code> · ${env.workspace_ref.bytes || 0} B · <a href="/api/blobs/${encodeURIComponent(env.workspace_ref.blob_hash)}?node=${encodeURIComponent(env.workspace_ref.source_node || "")}" target="_blank" rel="noopener">blake3:${escapeHtml(env.workspace_ref.blob_hash.slice(0, 12))}</a></div>`
          : "";
        wrap.innerHTML = `
          <article class="entry-envelope">
            <div class="entry-meta">
              <span class="entry-role">${dir} · from ${escapeHtml(env.from.label)} (hop ${env.hop_count})</span>
              <span class="envelope-meta-right">seq #${ev.seq} · ${formatTime(ev.timestamp_ms)}</span>
            </div>
            <div class="entry-text">${escapeHtml(env.body)}</div>
            ${deltaHtml}
          </article>
        `;
        if (peerSession && peerSession.session_id !== state.activeSessionId) {
          const jump = document.createElement("button");
          jump.type = "button";
          jump.className = "peer-jump-btn";
          jump.style.marginLeft = "8px";
          jump.textContent = `Open @${peerSession.owner_name || "local"}/${peerSession.title} →`;
          jump.onclick = () => selectSession(peerSession.session_id);
          wrap.querySelector(".envelope-meta-right").appendChild(jump);
        }
      } else if (k.type === "artifact_published") {
        const active = state.sessions.get(state.activeSessionId);
        const ownerNode = active ? active.owner_node : "";
        const href = `/api/blobs/${encodeURIComponent(k.blob_hash)}?node=${encodeURIComponent(ownerNode)}`;
        wrap.innerHTML = `<div class="entry-system">#${ev.seq} Shared artifact <strong>${escapeHtml(k.name)}</strong> (${k.bytes} B · ${escapeHtml(k.mime || "application/octet-stream")}) · <a href="${href}" target="_blank" rel="noopener"><code>blake3:${escapeHtml(k.blob_hash.slice(0, 12))}</code></a></div>`;
      } else if (k.type === "port_exposed") {
        const active = state.sessions.get(state.activeSessionId);
        const ownerNode = active ? active.owner_node : "";
        const ownerName = (active && active.owner_name) || "local";
        const lbl = k.label ? ` · ${escapeHtml(k.label)}` : "";
        wrap.innerHTML = `
          <div class="entry-port-card">
            <div>
              <strong>Remote preview available</strong>
              <span class="mono-subtle"> · @${escapeHtml(ownerName)}:${k.port}${lbl} · #${ev.seq}</span>
            </div>
          </div>
        `;
        const openBtn = document.createElement("button");
        openBtn.type = "button";
        openBtn.className = "btn btn-primary btn-xs";
        openBtn.textContent = `Open Preview :${k.port}`;
        openBtn.onclick = () => openRemotePreview(ownerNode, ownerName, k.port, "/");
        wrap.querySelector(".entry-port-card").appendChild(openBtn);
      } else if (k.type === "error") {
        wrap.innerHTML = `<div class="entry-error">#${ev.seq} Error: ${escapeHtml(k.message)}</div>`;
      } else if (k.type === "approval_requested") {
        wrap.innerHTML = `<div class="entry-system">#${ev.seq} Approval requested for <code>${escapeHtml(k.tool)}</code>: ${escapeHtml(k.summary)}</div>`;
      } else if (k.type === "approval_resolved") {
        wrap.innerHTML = `<div class="entry-system">#${ev.seq} Approval ${escapeHtml(k.decision.type.replace("_", " "))} by ${escapeHtml(k.resolved_by)}</div>`;
      } else if (k.type === "session_state_changed") {
        const reason = k.reason ? ` (${k.reason})` : "";
        wrap.innerHTML = `<div class="entry-system">#${ev.seq} State → ${escapeHtml(k.state.replace("_", " "))}${escapeHtml(reason)}</div>`;
      } else if (k.type === "native_session_bound") {
        wrap.innerHTML = `<div class="entry-system">#${ev.seq} Bound ${escapeHtml(k.driver)} native session <code>${escapeHtml(k.native_id)}</code></div>`;
      } else if (k.type === "migration_note") {
        wrap.innerHTML = `<div class="entry-system">#${ev.seq} ${escapeHtml(k.text)}</div>`;
      } else if (k.type === "session_created") {
        wrap.innerHTML = `<div class="entry-system">#${ev.seq} Session created · driver <code>${escapeHtml(k.driver)}</code> · ${escapeHtml(k.workspace.path)}</div>`;
      } else {
        wrap.innerHTML = `<div class="entry-system">#${ev.seq} ${escapeHtml(k.type)}</div>`;
      }
    }
    container.appendChild(wrap);
  }

  updatePreviewButtonBadge();
  if (wasNearBottom) {
    container.scrollTop = container.scrollHeight;
  }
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
  for (const apr of list) {
    const card = document.createElement("div");
    card.className = "approval-card";
    card.innerHTML = `
      <div class="approval-top">
        <span class="approval-title">Approval Required · ${escapeHtml(apr.tool)}</span>
        <span class="mono-subtle">${escapeHtml(apr.approval_id)}</span>
      </div>
      <div class="approval-summary">${escapeHtml(apr.summary)}</div>
      <pre class="approval-args">${escapeHtml(JSON.stringify(apr.args, null, 2))}</pre>
      <div class="approval-buttons">
        <button type="button" class="btn btn-primary" data-act="allow_once">Allow Once</button>
        <button type="button" class="btn btn-secondary" data-act="allow_session">Allow Session</button>
        <button type="button" class="btn btn-danger" data-act="deny">Deny</button>
      </div>
    `;
    card.querySelectorAll("button").forEach((b) => {
      b.onclick = () => resolveApproval(apr.session_id, apr.approval_id, b.dataset.act);
    });
    dock.appendChild(card);
  }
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
        ? `Envelope → @${state.routeTarget.ownerName}`
        : `Send → @${state.routeTarget.ownerName}`;
  } else {
    badge.textContent = `↪ Spawn new agent on @${state.routeTarget.nodeLabel}`;
    kindSwitch.classList.add("hidden");
    wsLabel.classList.add("hidden");
    sendBtn.textContent = `Spawn on @${state.routeTarget.nodeLabel}`;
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

  // Sessions across every registered node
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

  // Paired nodes (spawn new agent on node)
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
  // Strip leading @query token
  input.value = input.value.replace(/^@\S*\s*/, "");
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

/**
 * Parse an explicit inline `@node/title message` or `@node message` prefix when the user types
 * it directly without picking from autocomplete.
 */
function resolveInlineAtAddress(rawText) {
  const m = rawText.match(/^@([^\s]+)\s+([\s\S]+)$/);
  if (!m) return null;
  const token = m[1].toLowerCase();
  const body = m[2].trim();
  if (!body) return null;

  // Match session by id, "node/title", or unique prefix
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

  // Exact session ID or title match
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

  // Match paired node -> target most recent session on that node, or spawn new on node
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
    await spawnSession({
      node_id: target.endpointId,
      title,
      driver: "mock",
      workspace: { path: "." },
      initial_prompt: text,
    });
    showToast(`Spawned agent on @${target.nodeLabel}`);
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
    const suffix = env && env.workspace_ref ? " (+ workspace delta)" : "";
    showToast(`Envelope sent to @${target.ownerName} / ${target.title}${suffix}`, {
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

// ── ⌘K Fleet Command Palette ────────────────────────────────────────────────

function buildPaletteItems(rawQuery) {
  const q = rawQuery.trim();
  const ql = q.toLowerCase();
  const items = [];

  // 1. Direct quick-dispatch if typing `@target message`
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

  // 2. Needs Attention shortcut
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

  // 3. Jump to any session across nodes
  const sessions = Array.from(state.sessions.values()).sort(
    (a, b) => b.updated_at_ms - a.updated_at_ms
  );
  for (const s of sessions) {
    const owner = s.owner_name || "local";
    const hay = `@${owner} ${owner}/${s.title} ${s.title} ${s.driver} ${s.session_id}`.toLowerCase();
    if (!ql || hay.includes(ql)) {
      items.push({
        group: "Sessions Across Fleet",
        title: `@${owner} / ${s.title}`,
        sub: `${s.driver} · ${s.state.replace("_", " ")}${s.pending_approvals > 0 ? ` · ${s.pending_approvals} apr` : ""}`,
        dotClass: `dot-${s.state}`,
        run: () => selectSession(s.session_id),
      });
    }
  }

  // 4. Spawn on any node
  for (const p of getSortedPeers()) {
    const hay = `spawn new @${p.label} ${p.label}`.toLowerCase();
    if (!ql || hay.includes(ql)) {
      items.push({
        group: "Nodes & Spawn",
        title: `Spawn new session on @${p.label}`,
        sub: p.is_local ? "local" : p.online ? "online" : "offline",
        dotClass: p.is_local || p.online ? "dot-running" : "dot-cold",
        run: () => openNewSessionForNode(p.endpoint_id),
      });
    }
  }

  // 5. Actions
  const actions = [
    {
      title: "Manage Iroh Nodes & Pairing",
      sub: "peers / pair / join",
      keywords: "nodes peers pair join iroh mesh",
      run: async () => {
        await refreshPeers().catch(() => {});
        el("modal-peers").showModal();
      },
    },
    {
      title: "Toggle Light / Dark Theme",
      sub: "appearance",
      keywords: "theme light dark mode",
      run: () => el("theme-toggle").click(),
    },
  ];
  if (state.activeSessionId) {
    actions.unshift(
      {
        title: "Open Remote Web Preview (tunnel port over Iroh)",
        sub: "/wisp/tunnel/1",
        keywords: "preview port tunnel localhost web server",
        run: () => el("btn-preview").click(),
      },
      {
        title: "Move active session to another node",
        sub: "live migration",
        keywords: "move migrate transfer node",
        run: () => el("btn-move").click(),
      },
      {
        title: "Message peer agent (with optional workspace diff)",
        sub: "inter-agent envelope",
        keywords: "message peer envelope workspace diff",
        run: () => el("btn-msg-peer").click(),
      },
      {
        title: "Share workspace file as BLAKE3 artifact",
        sub: "blob store",
        keywords: "share artifact file blob",
        run: () => el("btn-share-file").click(),
      },
      {
        title: "Fork active session",
        sub: "branch event log",
        keywords: "fork branch driver",
        run: () => el("btn-fork").click(),
      },
      {
        title: "Hibernate active session",
        sub: "warm → cold",
        keywords: "hibernate sleep cold",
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
    showToast("All clear — no pending approvals across your fleet.");
    return;
  }
  const curIdx = urgent.findIndex((s) => s.session_id === state.activeSessionId);
  const next = urgent[(curIdx + 1) % urgent.length];
  selectSession(next.session_id);
}

// ── WebSocket Live Stream ───────────────────────────────────────────────────

function connectWs() {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(`${proto}//${location.host}/ws`);
  state.ws = ws;

  ws.onopen = () => {
    const badge = el("conn-badge");
    badge.className = "conn-badge online";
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
    } else if (frame.type === "event") {
      const ev = frame.event;
      mergeEvents(ev.session_id, [ev]);
      if (ev.session_id === state.activeSessionId) {
        renderTimeline();
      }
      if (
        ev.kind.type === "approval_requested" ||
        ev.kind.type === "approval_resolved"
      ) {
        refreshApprovals(ev.session_id);
      }
    }
  };

  ws.onclose = () => {
    const badge = el("conn-badge");
    badge.className = "conn-badge offline";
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

function wireEvents() {
  // Theme toggle
  const savedTheme = localStorage.getItem("wisp-theme") || "light";
  document.documentElement.dataset.theme = savedTheme;
  el("theme-toggle").onclick = () => {
    const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    localStorage.setItem("wisp-theme", next);
  };

  // Global keyboard shortcuts: ⌘K / Ctrl+K palette & Alt+A next approval
  document.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      const dlg = el("modal-palette");
      if (dlg.open) dlg.close();
      else openPalette();
    } else if (e.altKey && e.key.toLowerCase() === "a") {
      e.preventDefault();
      jumpNextAttention();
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

  // Needs Attention "Next" button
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

  const openPeersModal = async () => {
    await refreshPeers().catch(() => {});
    el("modal-peers").showModal();
  };
  el("btn-peers").onclick = openPeersModal;
  el("btn-footer-pair").onclick = openPeersModal;

  el("btn-gen-ticket").onclick = async () => {
    try {
      const resp = await api("/api/pair", { method: "POST", body: JSON.stringify({}) });
      const out = el("pair-ticket-out");
      out.value = resp.ticket;
      out.classList.remove("hidden");
      out.select();
      showToast("Pairing ticket generated (valid 5m)");
    } catch (err) {
      showToast(err.message);
    }
  };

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
      showToast(`Paired with ${peer.label} over Iroh`);
    } catch (err) {
      showToast(err.message);
    }
  };

  el("btn-new-session").onclick = () => openNewSessionForNode(null);
  el("btn-empty-new").onclick = () => openNewSessionForNode(null);
  el("btn-empty-demo").onclick = () =>
    spawnSession({
      title: "Demo Actor",
      driver: "mock",
      workspace: { path: "." },
      initial_prompt: "Inspect the workspace and summarize what wisp can do",
    });

  el("form-new-session").onsubmit = async (e) => {
    e.preventDefault();
    try {
      await spawnSession({
        node_id: el("new-node").value || null,
        title: el("new-title").value.trim() || null,
        driver: el("new-driver").value,
        workspace: { path: el("new-workspace").value.trim() || "." },
        initial_prompt: el("new-prompt").value.trim() || null,
      });
      el("new-title").value = "";
      el("new-prompt").value = "";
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

  // Trigger @ mention popover from composer button or quick chip
  const triggerMentionPicker = () => {
    const input = el("prompt-input");
    if (!input.value.startsWith("@")) {
      input.value = `@${input.value}`;
    }
    input.focus();
    input.setSelectionRange(1, 1);
    updateMentionFromInput();
  };
  el("btn-composer-mention").onclick = triggerMentionPicker;
  el("chip-mention-help").onclick = triggerMentionPicker;

  // Share File modal
  el("btn-share-file").onclick = () => {
    if (!state.activeSessionId) return;
    el("share-path").value = "";
    el("modal-share").showModal();
    setTimeout(() => el("share-path").focus(), 20);
  };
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
      showToast(`Shared ${att.name} (blake3:${att.blob_hash.slice(0, 12)})`);
    } catch (err) {
      showToast(err.message);
    }
  };

  // Quick demo chips
  document.querySelectorAll(".chip[data-prompt]").forEach((chip) => {
    chip.onclick = () => {
      el("prompt-input").value = chip.dataset.prompt;
      el("composer").requestSubmit();
    };
  });

  // Composer input + @ mention autocomplete navigation
  el("prompt-input").oninput = () => updateMentionFromInput();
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

    // 1. Explicit routed target selected via @ popover
    if (state.routeTarget) {
      const target = state.routeTarget;
      const kind = state.routeKind;
      const attachWorkspace = el("route-attach-ws") ? el("route-attach-ws").checked : false;
      el("prompt-input").value = "";
      clearComposerRoute();
      try {
        await dispatchToTarget(target, rawText, { kind, attachWorkspace });
      } catch (err) {
        showToast(err.message);
      }
      return;
    }

    // 2. Direct inline `@node/agent message` typed without opening picker
    const parsed = resolveInlineAtAddress(rawText);
    if (parsed) {
      el("prompt-input").value = "";
      try {
        await dispatchToTarget(parsed.target, parsed.body, { kind: "direct" });
      } catch (err) {
        showToast(err.message);
      }
      return;
    }

    // 3. Normal prompt to active session
    if (!sid) return;
    el("prompt-input").value = "";
    try {
      await api(`/api/sessions/${sid}/prompt`, {
        method: "POST",
        body: JSON.stringify({ text: rawText, mode: state.promptMode }),
      });
    } catch (err) {
      showToast(err.message);
    }
  };

  // Header controls
  el("btn-preview").onclick = () => {
    if (!state.activeSessionId) return;
    if (state.preview.open) {
      closeRemotePreview();
      return;
    }
    const active = state.sessions.get(state.activeSessionId);
    const ports = collectSessionPorts(state.activeSessionId);
    const initialPort = ports.length > 0 ? ports[0].port : null;
    const initialSubpath = ports.length > 0 ? ports[0].subpath : "/";
    openRemotePreview(
      active ? active.owner_node : null,
      active ? active.owner_name : null,
      initialPort,
      initialSubpath
    );
  };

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
    if (frame && frame.src && frame.src !== "about:blank") {
      const url = new URL(frame.src, location.origin);
      url.searchParams.set("_wisp_reload", String(Date.now()));
      frame.src = url.toString();
    }
  };

  el("btn-preview-close").onclick = () => closeRemotePreview();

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
    if (!state.activeSessionId) return;
    try {
      await api(`/api/sessions/${state.activeSessionId}/hibernate`, { method: "POST" });
      showToast("Session hibernated (cold). Next prompt will wake it.");
    } catch (err) {
      showToast(err.message);
    }
  };

  el("btn-move").onclick = async () => {
    if (!state.activeSessionId) return;
    await refreshPeers().catch(() => {});
    const s = state.sessions.get(state.activeSessionId);
    const destinations = getSortedPeers().filter(
      (p) => p.endpoint_id !== s.owner_node
    );
    if (destinations.length === 0) {
      showToast("Pair another node first (click Nodes) to move this session.");
      return;
    }
    const sel = el("move-target");
    sel.innerHTML = "";
    for (const p of destinations) {
      const opt = document.createElement("option");
      opt.value = p.endpoint_id;
      const st = p.is_local ? "local" : p.online ? "online" : "offline";
      opt.textContent = `${p.label} (${st})`;
      sel.appendChild(opt);
    }
    el("modal-move").showModal();
  };

  el("form-move").onsubmit = async (e) => {
    e.preventDefault();
    if (!state.activeSessionId) return;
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
      await selectSession(ack.session_id);
      showToast(`Moved to ${ack.target_node_name} (gen ${ack.new_generation})`);
    } catch (err) {
      showToast(err.message);
    }
  };

  el("btn-fork").onclick = () => {
    if (!state.activeSessionId) return;
    const s = state.sessions.get(state.activeSessionId);
    el("fork-title").value = `${s.title} (fork)`;
    el("fork-driver").value = s.driver;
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
      showToast(`Forked into ${forked.session_id}`);
    } catch (err) {
      showToast(err.message);
    }
  };

  el("btn-msg-peer").onclick = () => {
    if (!state.activeSessionId) return;
    const sel = el("env-target");
    sel.innerHTML = "";
    const peers = Array.from(state.sessions.values()).filter(
      (s) => s.session_id !== state.activeSessionId
    );
    if (peers.length === 0) {
      showToast("Spawn a second session first to send an inter-agent envelope.");
      return;
    }
    for (const p of peers) {
      const opt = document.createElement("option");
      opt.value = p.session_id;
      opt.textContent = `${p.title} (@${p.owner_name || "local"} · ${p.driver} · ${p.state})`;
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
      const suffix = env && env.workspace_ref ? " (+ workspace delta)" : "";
      showToast(`Dispatched envelope to ${targetSession}${suffix}`, {
        label: "Open",
        onClick: () => selectSession(targetSession),
      });
    } catch (err) {
      showToast(err.message);
    }
  };
}

async function boot() {
  wireEvents();
  try {
    state.info = await api("/api/info");
    renderDrivers();
    await refreshPeers();
    await refreshTunnels();
    const sessions = await api("/api/sessions");
    for (const s of sessions) {
      state.sessions.set(s.session_id, s);
    }
    renderSessionList();
    renderAttentionInbox();
    if (sessions.length > 0) {
      await selectSession(sessions[0].session_id);
    }
  } catch (err) {
    showToast(`Failed to reach daemon: ${err.message}`);
  }
  connectWs();
}

boot();
