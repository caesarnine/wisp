// Unified Connect & Setup modal: Machines (LAN/SSH/Invite), Phone (QR/Paired/Alerts), Agents (Setup PTY).
import {
  api,
  copyText,
  el,
  escapeHtml,
  extractSemverStr,
  formatTime,
  getSortedPeers,
  hooks,
  isNewerVersion,
  showToast,
  state,
} from "./state.js";
import {
  fireApprovalNotification,
  playApprovalChime,
  updateAlertsPermissionUI,
} from "./approvals.js";
import { createTerminalController } from "./terminal.js";

let setupTerm = null;
let activeSetupNodeId = null;
let setupRunCounter = 0;

function setSetupTermStatus(label, cls = "tier-badge tier-2") {
  const badge = el("setup-term-status");
  if (!badge) return;
  badge.textContent = label;
  badge.className = cls;
}

function ensureSetupTerm() {
  if (setupTerm) return setupTerm;
  setupTerm = createTerminalController({
    screenEl: el("setup-term-screen"),
    inputEl: el("setup-term-input"),
    clearOnOpen: false,
    linkifyUrls: true,
    defaultCols: 90,
    defaultRows: 18,
    onExit: (code) => {
      const runId = setupRunCounter;
      const nodeId = activeSetupNodeId;
      setSetupTermStatus(
        code === 0 ? "Refreshing…" : `Failed (${code})`,
        code === 0 ? "tier-badge tier-update" : "tier-badge tier-danger"
      );
      refreshDriversStatus({ nodeId }).then((ok) => {
        if (runId !== setupRunCounter) return;
        if (code === 0) {
          setSetupTermStatus("Done", "tier-badge tier-1");
          setupTerm?.append(
            ok
              ? `\x1b[32m[✓ agent status refreshed]\x1b[0m\n`
              : `\x1b[33m[! finished, but status refresh timed out — click Re-check]\x1b[0m\n`
          );
        } else {
          setSetupTermStatus(`Failed (${code})`, "tier-badge tier-danger");
        }
      });
      return code === 0
        ? `\n\x1b[90m[exited 0 — refreshing agent status…]\x1b[0m\n`
        : `\n\x1b[31m[exited with code ${code}]\x1b[0m\n`;
    },
    onError: () => {
      setSetupTermStatus("Error", "tier-badge tier-danger");
    },
    onUnexpectedClose: () => {
      setSetupTermStatus("Disconnected", "tier-badge tier-warn");
      return `\n\x1b[33m[connection closed before command finished — click Re-check to verify status]\x1b[0m\n`;
    },
  });
  return setupTerm;
}

// ── Phone Access, QR Pairing & Paired Devices ───────────────────────────────

export function flashClientPairedBanner(client) {
  const banner = el("remote-paired-banner");
  if (!banner || !client) return;
  const ipNote = client.ip ? ` (${client.ip})` : "";
  banner.textContent = `✓ Paired ${client.label}${ipNote} — ready to monitor & approve agents`;
  banner.classList.remove("hidden");
  clearTimeout(flashClientPairedBanner._t);
  flashClientPairedBanner._t = setTimeout(() => banner.classList.add("hidden"), 10000);
}

function getEffectiveOrigins() {
  const detected =
    state.auth && Array.isArray(state.auth.detected_origins) ? state.auth.detected_origins : [];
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
  const clients =
    state.auth && Array.isArray(state.auth.paired_clients) ? state.auth.paired_clients : [];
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

export function renderPhonePanel() {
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

export async function refreshAuthStatus() {
  try {
    state.auth = await api("/api/auth/status");
    renderPhonePanel();
  } catch {
    // non-fatal
  }
}

export async function generateMobilePairQr(explicitOrigin = null) {
  if (state.auth && !state.auth.remote_access_enabled && !explicitOrigin) {
    return;
  }
  const originInput = el("remote-origin-input");
  const customOrigin =
    explicitOrigin || (originInput ? originInput.value.trim() : "") || state.selectedOrigin || "";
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

export function renderLanPendingRequests() {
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
          <span><strong>@${escapeHtml(r.remote_name)}</strong> on your Wi-Fi wants to pair · Verify code:</span>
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

export function renderLanPeers() {
  const list = el("lan-peers-list");
  if (!list) return;
  const peers = Array.isArray(state.lanPeers) ? state.lanPeers : [];
  list.innerHTML = "";

  if (peers.length === 0) {
    list.innerHTML = `<div class="preflight-box mono-subtle">Listening for nearby computers on your Wi-Fi… Start wisp on another computer on the same network and it will appear here automatically.</div>`;
    return;
  }

  for (const p of peers) {
    const alreadyPaired = Boolean(p.already_paired || state.peers.has(p.endpoint_id));
    const pendingOut = state.lanPendingRequests.find(
      (r) => r.remote_endpoint_id === p.endpoint_id && r.direction === "outgoing"
    );
    const card = document.createElement("div");
    card.className = "peer-card";
    const driversStr =
      Array.isArray(p.drivers_ready) && p.drivers_ready.length > 0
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

export async function refreshLanPeers() {
  try {
    const resp = await api("/api/lan/peers");
    state.lanPeers = Array.isArray(resp.peers) ? resp.peers : [];
    state.lanPendingRequests = Array.isArray(resp.pending_requests)
      ? resp.pending_requests
      : [];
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
    await hooks.refreshPeers().catch(() => {});
    await refreshLanPeers().catch(() => {});
    const sessions = await api("/api/sessions").catch(() => []);
    for (const s of sessions) state.sessions.set(s.session_id, s);
    hooks.renderSessionList();
    hooks.renderAttentionInbox();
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

// ── Coding Agents Diagnostics & Interactive Setup PTY ───────────────────────

export function driverHealthMeta(d) {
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

function getSelectedAgentPeer() {
  const peers = getSortedPeers();
  if (state.selectedAgentNodeId) {
    const hit = peers.find((p) => p.endpoint_id === state.selectedAgentNodeId);
    if (hit) return hit;
  }
  const local = peers.find((p) => p.is_local) || peers[0];
  if (local) {
    state.selectedAgentNodeId = local.endpoint_id;
    return local;
  }
  if (state.info) {
    state.selectedAgentNodeId = state.info.node_id;
    return {
      endpoint_id: state.info.node_id,
      label: state.info.node_name || "local",
      is_local: true,
      online: true,
      drivers: state.info.drivers || [],
    };
  }
  return null;
}

function peerNeedsAttention(peer) {
  const real = (peer.drivers || []).filter((d) => d.name !== "mock");
  return real.some((d) => d.health === "needs_auth" || d.health === "broken");
}

function peerHasUpdates(peer) {
  const real = (peer.drivers || []).filter((d) => d.name !== "mock");
  return real.some((d) => {
    const latest = state.driverUpdates.get(d.name);
    return Boolean(d.version && latest && isNewerVersion(d.version, latest));
  });
}

function countRunningSessionsFor(nodeId, driverName) {
  let count = 0;
  for (const s of state.sessions.values()) {
    if (
      s.owner_node === nodeId &&
      s.driver === driverName &&
      (s.state === "running" || s.state === "waiting_approval")
    ) {
      count++;
    }
  }
  return count;
}

export function updateAgentsBadgeDot() {
  const dot = el("agents-attention-dot");
  if (!dot || !state.info) return;
  const localReal = (state.info.drivers || []).filter((d) => d.name !== "mock");
  const localHasReady = localReal.some((d) => d.health === "ready");
  const peers = getSortedPeers();
  const anyAttention =
    peers.length > 0
      ? peers.some((p) => (p.is_local || p.online) && peerNeedsAttention(p))
      : localReal.some((d) => d.health === "needs_auth" || d.health === "broken");
  dot.classList.toggle("hidden", localHasReady && !anyAttention);
}

function renderHarnessesNodePills(selectedPeer) {
  const holder = el("harnesses-node-pills");
  if (!holder) return;
  const peers = getSortedPeers();
  if (peers.length <= 1) {
    holder.classList.add("hidden");
    holder.innerHTML = "";
    return;
  }
  holder.classList.remove("hidden");
  holder.innerHTML = "";

  for (const p of peers) {
    const btn = document.createElement("button");
    btn.type = "button";
    const isActive = selectedPeer && p.endpoint_id === selectedPeer.endpoint_id;
    btn.className = `origin-pill ${isActive ? "active" : ""}`;
    const online = p.is_local || p.online;
    const dotCls = !online
      ? "dot-offline"
      : peerNeedsAttention(p)
        ? "dot-warn"
        : peerHasUpdates(p)
          ? "dot-update"
          : "dot-online";
    const suffix = p.is_local ? " · local" : !p.online ? " · offline" : "";
    btn.innerHTML = `<span class="origin-pill-dot ${dotCls}"></span>@${escapeHtml(p.label)}${escapeHtml(suffix)}`;
    btn.onclick = () => {
      state.selectedAgentNodeId = p.endpoint_id;
      renderHarnessesPanel();
      if (online) {
        refreshDriversStatus({ nodeId: p.endpoint_id });
      }
    };
    holder.appendChild(btn);
  }
}

export function renderHarnessesPanel() {
  updateAgentsBadgeDot();
  const list = el("harnesses-list");
  if (!list) return;
  const peer = getSelectedAgentPeer();
  if (!peer) return;

  renderHarnessesNodePills(peer);

  const peerOnline = Boolean(peer.is_local || peer.online);
  const drivers = Array.isArray(peer.drivers) ? peer.drivers : [];
  const ordered = [...drivers].sort((a, b) => {
    if (a.name === "mock") return 1;
    if (b.name === "mock") return -1;
    return 0;
  });

  const heading = el("harnesses-heading");
  if (heading) {
    heading.textContent = peer.is_local
      ? `Agents on @${peer.label}`
      : peerOnline
        ? `Agents on @${peer.label}`
        : `Agents on @${peer.label} (offline)`;
  }

  let installedUpgradable = 0;
  let outdatedCount = 0;
  for (const d of ordered) {
    if (d.name === "mock") continue;
    const hm = driverHealthMeta(d);
    if (d.upgrade_command && hm.key !== "not_installed") {
      installedUpgradable++;
      const latest = state.driverUpdates.get(d.name);
      if (d.version && latest && isNewerVersion(d.version, latest)) {
        outdatedCount++;
      }
    }
  }

  const checkBtn = el("btn-drivers-check-updates");
  if (checkBtn) {
    checkBtn.disabled = state.driverUpdatesLoading;
    checkBtn.textContent = state.driverUpdatesLoading ? "Checking…" : "Check Updates";
  }

  const upgradeAllBtn = el("btn-drivers-upgrade-all");
  if (upgradeAllBtn) {
    upgradeAllBtn.disabled = !peerOnline || installedUpgradable === 0;
    upgradeAllBtn.className =
      outdatedCount > 0 ? "btn btn-primary btn-xs" : "btn btn-secondary btn-xs";
    upgradeAllBtn.textContent =
      outdatedCount > 0 ? `Upgrade All (${outdatedCount})` : "Upgrade All";
  }

  const refreshBtn = el("btn-drivers-refresh");
  if (refreshBtn) {
    refreshBtn.disabled = !peerOnline;
  }

  list.innerHTML = "";

  if (!peerOnline) {
    const notice = document.createElement("div");
    notice.className = "preflight-box mono-subtle";
    notice.textContent = `@${peer.label} is currently offline — showing last known agent status. Bring it online to install, upgrade, or sign in remotely.`;
    list.appendChild(notice);
  }

  for (const d of ordered) {
    const hm = driverHealthMeta(d);
    const card = document.createElement("div");
    card.className = "peer-card";
    const compactVer = d.version ? extractSemverStr(d.version) || d.version : null;
    const ver = compactVer
      ? ` <span class="mono-subtle" title="${escapeHtml(d.version)}">${escapeHtml(compactVer)}</span>`
      : "";
    const latest = d.name !== "mock" ? state.driverUpdates.get(d.name) : null;
    const hasUpdate = Boolean(d.version && latest && isNewerVersion(d.version, latest));
    const updateBadge = hasUpdate
      ? ` <span class="tier-badge tier-update" title="Latest published version: ${escapeHtml(latest)}">↑ ${escapeHtml(latest)}</span>`
      : "";
    const detail = d.status_detail || d.description || "";
    const pathLine = d.binary_path
      ? `<div class="mono-subtle truncate" title="${escapeHtml(d.binary_path)}">${escapeHtml(d.binary_path)}</div>`
      : "";
    const activeRuns = countRunningSessionsFor(peer.endpoint_id, d.name);
    const activeNote =
      activeRuns > 0 && d.name !== "mock"
        ? `<div class="harness-active-note">${activeRuns} active ${activeRuns === 1 ? "session" : "sessions"} running — safe to upgrade (new turns will use the updated CLI)</div>`
        : "";

    card.innerHTML = `
      <div class="peer-card-top">
        <span style="display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap;">
          <strong style="font-size:13px;">${escapeHtml(d.name)}</strong>${ver}${updateBadge}
        </span>
        <span class="${hm.cls}">${hm.text}</span>
      </div>
      <div class="mono-subtle" style="line-height:1.45;">${escapeHtml(detail)}</div>
      ${pathLine}
      ${activeNote}
      <div class="harness-actions" style="display:flex;gap:6px;flex-wrap:wrap;margin-top:4px;"></div>
    `;

    const actions = card.querySelector(".harness-actions");
    const targetNodeId = peer.is_local ? null : peer.endpoint_id;

    if (d.upgrade_command && hm.key !== "not_installed" && hm.key !== "broken") {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = hasUpdate ? "btn btn-primary btn-xs" : "btn btn-ghost btn-xs";
      btn.disabled = !peerOnline;
      btn.textContent = hasUpdate ? `Upgrade to ${latest}` : "Upgrade";
      btn.onclick = () =>
        openSetupTerminal(d.name, "upgrade", `Upgrade ${d.name}`, targetNodeId);
      actions.appendChild(btn);
    }

    if (d.install_command && (hm.key === "not_installed" || hm.key === "broken" || !d.upgrade_command)) {
      const btn = document.createElement("button");
      btn.type = "button";
      const isPrimary = hm.key === "not_installed" || hm.key === "broken";
      btn.className = isPrimary ? "btn btn-primary btn-xs" : "btn btn-ghost btn-xs";
      btn.disabled = !peerOnline;
      btn.textContent =
        hm.key === "not_installed"
          ? "Install"
          : hm.key === "broken"
            ? "Repair / Reinstall"
            : "Reinstall";
      btn.onclick = () =>
        openSetupTerminal(d.name, "install", `${btn.textContent} ${d.name}`, targetNodeId);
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
      btn.disabled = !peerOnline;
      btn.textContent = hm.key === "needs_auth" ? "Sign In" : "Re-authenticate";
      btn.onclick = () =>
        openSetupTerminal(d.name, "login", `Sign in to ${d.name}`, targetNodeId);
      actions.appendChild(btn);
    }

    if (actions.children.length === 0) {
      actions.remove();
    }
    list.appendChild(card);
  }
}

export async function checkDriverUpdates({ force = false, toast = false } = {}) {
  if (state.driverUpdatesLoading) return;
  state.driverUpdatesLoading = true;
  renderHarnessesPanel();
  try {
    const list = await api("/api/drivers/updates", { method: force ? "POST" : "GET" });
    if (Array.isArray(list)) {
      for (const item of list) {
        if (item.driver && item.latest_version) {
          state.driverUpdates.set(item.driver, item.latest_version);
        }
      }
      state.driverUpdatesChecked = true;
      if (toast) {
        const peer = getSelectedAgentPeer();
        const outdated = (peer?.drivers || []).filter((d) => {
          const latest = state.driverUpdates.get(d.name);
          return d.name !== "mock" && d.version && latest && isNewerVersion(d.version, latest);
        });
        showToast(
          outdated.length > 0
            ? `${outdated.length} agent ${outdated.length === 1 ? "update" : "updates"} available on @${peer.label}`
            : `All installed agents on @${peer?.label || "local"} are up to date`
        );
      }
    }
  } catch (err) {
    if (toast) showToast(`Update check failed: ${err.message}`);
  } finally {
    state.driverUpdatesLoading = false;
    renderHarnessesPanel();
  }
}

export async function refreshDriversStatus({ nodeId = null, toast = false } = {}) {
  const peer = nodeId
    ? state.peers.get(nodeId)
    : getSelectedAgentPeer();
  const targetId = peer ? peer.endpoint_id : nodeId || state.info?.node_id || null;
  const isLocal = !targetId || (state.info && targetId === state.info.node_id);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const drivers = await api("/api/drivers/refresh", {
      method: "POST",
      body: JSON.stringify(isLocal ? {} : { node_id: targetId }),
      signal: controller.signal,
    });
    if (Array.isArray(drivers)) {
      if (isLocal && state.info) {
        state.info.drivers = drivers;
      }
      const existingPeer = targetId ? state.peers.get(targetId) : null;
      if (existingPeer) existingPeer.drivers = drivers;
      hooks.renderDrivers();
      hooks.renderPeers();
      hooks.renderEmptyState();
      renderHarnessesPanel();
      if (toast) {
        showToast(`Refreshed agents on @${peer?.label || state.info?.node_name || "local"}`);
      }
      return true;
    }
    return false;
  } catch (err) {
    if (toast) {
      const msg = err.name === "AbortError" ? "timed out" : err.message;
      showToast(`Refresh failed: ${msg}`);
    }
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export function closeSetupTerminal() {
  setupRunCounter++;
  if (setupTerm) setupTerm.disconnect();
  activeSetupNodeId = null;
  setSetupTermStatus("Idle", "tier-badge tier-2");
  el("setup-term-wrap")?.classList.add("hidden");
}

export function openSetupTerminal(driver, action, label, nodeId = null) {
  const wrap = el("setup-term-wrap");
  const title = el("setup-term-title");
  if (!wrap) return;

  setupRunCounter++;
  const isRemote = Boolean(nodeId && state.info && nodeId !== state.info.node_id);
  const targetPeer = isRemote ? state.peers.get(nodeId) : null;
  const fullLabel = targetPeer ? `@${targetPeer.label} · ${label}` : label;
  activeSetupNodeId = isRemote ? nodeId : state.info?.node_id || null;

  const term = ensureSetupTerm();
  if (title) title.textContent = fullLabel;
  setSetupTermStatus("Running…", "tier-badge tier-update");
  wrap.classList.remove("hidden");

  term.connect(
    ({ proto, host, cols, rows }) => {
      let url = `${proto}//${host}/ws/setup-shell?driver=${encodeURIComponent(driver)}&action=${encodeURIComponent(action)}&cols=${cols}&rows=${rows}`;
      if (isRemote) {
        url += `&node=${encodeURIComponent(nodeId)}`;
      }
      return url;
    },
    `\x1b[90mStarting ${fullLabel}…\x1b[0m\n`
  );

  // Scroll setup terminal smoothly into view inside the modal panel
  wrap.scrollIntoView({ behavior: "smooth", block: "nearest" });
  setTimeout(() => term.focus(), 60);
}

export async function switchConnectTab(tab) {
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
    await Promise.all([hooks.refreshPeers().catch(() => {}), refreshLanPeers().catch(() => {})]);
  } else if (tab === "phone") {
    await refreshAuthStatus();
    if (state.auth && state.auth.remote_access_enabled) {
      await generateMobilePairQr();
    }
  } else if (tab === "harnesses") {
    renderHarnessesPanel();
    const peer = getSelectedAgentPeer();
    await Promise.all([
      hooks.refreshPeers().catch(() => {}),
      peer && (peer.is_local || peer.online)
        ? refreshDriversStatus({ nodeId: peer.endpoint_id })
        : Promise.resolve(),
      checkDriverUpdates({ force: false }),
    ]);
  }
}

export async function openConnectModal(tab = "nodes") {
  const dlg = el("modal-connect");
  if (!dlg) return;
  if (!dlg.open) dlg.showModal();
  await switchConnectTab(tab);
}

export function wireConnectEvents() {
  el("btn-peers").onclick = () => openConnectModal("nodes");
  if (el("btn-harnesses")) el("btn-harnesses").onclick = () => openConnectModal("harnesses");
  if (el("btn-remote-access")) el("btn-remote-access").onclick = () => openConnectModal("phone");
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
      await hooks.refreshPeers();
      const sessions = await api("/api/sessions");
      for (const s of sessions) state.sessions.set(s.session_id, s);
      hooks.renderSessionList();
      hooks.renderAttentionInbox();
      showToast(`Paired with @${peer.label}`);
    } catch (err) {
      showToast(err.message);
    }
  };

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
      btn.textContent = "Turning on…";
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
    if (url) copyText(url, "Pairing link copied");
  };

  if (el("btn-drivers-refresh")) {
    el("btn-drivers-refresh").onclick = () => {
      const peer = getSelectedAgentPeer();
      refreshDriversStatus({ nodeId: peer?.endpoint_id || null, toast: true });
    };
  }
  if (el("btn-drivers-check-updates")) {
    el("btn-drivers-check-updates").onclick = () =>
      checkDriverUpdates({ force: true, toast: true });
  }
  if (el("btn-drivers-upgrade-all")) {
    el("btn-drivers-upgrade-all").onclick = () => {
      const peer = getSelectedAgentPeer();
      if (!peer) return;
      openSetupTerminal(
        "all",
        "upgrade",
        "Upgrade all agents",
        peer.is_local ? null : peer.endpoint_id
      );
    };
  }
  if (el("btn-setup-ctrlc")) {
    el("btn-setup-ctrlc").onclick = () => ensureSetupTerm().send("\x03");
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
      ensureSetupTerm().send(`${val}\r`);
    };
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
      force: true,
    });
    showToast("Test notification sent");
  };
}
