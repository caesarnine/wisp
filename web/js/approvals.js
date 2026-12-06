// Approval Dock, deduplicated Needs Attention inbox, OS notifications & chime.
import {
  api,
  el,
  escapeHtml,
  formatWorkspaceTail,
  getAttentionSessions,
  hooks,
  showToast,
  state,
  updateDocumentTitleBadge,
} from "./state.js";

export function formatApprovalCompactLine(apr) {
  const args = apr.args && typeof apr.args === "object" ? apr.args : {};
  if (args.command || args.cmd) return `$ ${args.command || args.cmd}`;
  if (args.path || args.file_path) return `${apr.tool}: ${args.path || args.file_path}`;
  return `${apr.tool}: ${apr.summary}`;
}

export function renderApprovals() {
  const dock = el("approval-dock");
  if (!dock) return;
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
    const busy = state.resolvingApprovals.has(apr.approval_id);

    let bodyHtml = "";
    if (cmd) {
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
          <button type="button" class="btn btn-allow btn-sm" data-act="allow_once" ${busy ? "disabled" : ""}>${busy ? "Applying…" : `Allow Once${keyHintAllow}`}</button>
          <button type="button" class="btn btn-secondary btn-sm" data-act="allow_session" ${busy ? "disabled" : ""}>Allow Session${keyHintSess}</button>
          <button type="button" class="btn btn-danger btn-sm" data-act="deny" ${busy ? "disabled" : ""}>Deny${keyHintDeny}</button>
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

export async function resolveApproval(sessionId, approvalId, action) {
  if (state.resolvingApprovals.has(approvalId)) return;
  state.resolvingApprovals.add(approvalId);
  renderApprovals();
  renderAttentionInbox();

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
  } catch (err) {
    showToast(err.message);
  } finally {
    state.resolvingApprovals.delete(approvalId);
    renderApprovals();
    renderAttentionInbox();
  }
}

export async function refreshApprovals(sessionId) {
  const list = await api(`/api/sessions/${sessionId}/approvals`);
  state.approvalsBySession.set(sessionId, list);
  if (sessionId === state.activeSessionId) {
    renderApprovals();
  }
  renderAttentionInbox();
}

export function renderAttentionInbox() {
  const box = el("attention-inbox");
  const listEl = el("attention-list");
  const countEl = el("attention-count");
  if (!box || !listEl || !countEl) return;

  const allUrgent = getAttentionSessions();
  updateDocumentTitleBadge();

  const mobBtn = el("btn-mobile-attention");
  if (mobBtn) {
    mobBtn.classList.toggle("hidden", allUrgent.length === 0);
    el("mobile-attention-count").textContent = String(allUrgent.length);
  }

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
    const busy = firstApr ? state.resolvingApprovals.has(firstApr.approval_id) : false;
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
      allowBtn.disabled = busy;
      allowBtn.textContent = busy ? "…" : "Allow";
      allowBtn.onclick = () => resolveApproval(s.session_id, firstApr.approval_id, "allow_once");

      const denyBtn = document.createElement("button");
      denyBtn.type = "button";
      denyBtn.className = "btn btn-danger-ghost btn-xs";
      denyBtn.disabled = busy;
      denyBtn.textContent = "Deny";
      denyBtn.onclick = () => resolveApproval(s.session_id, firstApr.approval_id, "deny");

      actions.appendChild(allowBtn);
      actions.appendChild(denyBtn);
    }

    const inspectBtn = document.createElement("button");
    inspectBtn.type = "button";
    inspectBtn.className = "text-btn";
    inspectBtn.textContent = "Inspect →";
    inspectBtn.onclick = () => hooks.selectSession(s.session_id);
    actions.appendChild(inspectBtn);

    listEl.appendChild(card);
  }
}

export function jumpNextAttention() {
  const urgent = getAttentionSessions();
  if (urgent.length === 0) {
    showToast("No pending approvals.");
    return;
  }
  const curIdx = urgent.findIndex((s) => s.session_id === state.activeSessionId);
  const next = urgent[(curIdx + 1) % urgent.length];
  hooks.selectSession(next.session_id);
}

// ── Notifications & Chime ───────────────────────────────────────────────────

export function updateNotifHeaderBtn() {
  const btn = el("btn-notif-toggle");
  if (!btn) return;
  if (typeof Notification === "undefined") {
    btn.classList.add("hidden");
    return;
  }
  const active = state.alerts.enabled && Notification.permission === "granted";
  btn.classList.toggle("is-active", active);
  btn.textContent = active ? "🔔" : "🔕";
  btn.title = active
    ? "Approval notifications on (click to mute)"
    : Notification.permission === "denied"
      ? "Notifications blocked in browser settings"
      : "Turn on desktop approval notifications";
}

export function updateAlertsPermissionUI() {
  const badge = el("alerts-perm-badge");
  const osToggle = el("toggle-os-alerts");
  const chimeToggle = el("toggle-chime");
  if (osToggle) osToggle.checked = state.alerts.enabled;
  if (chimeToggle) chimeToggle.checked = state.alerts.chime;
  updateNotifHeaderBtn();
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

export function playApprovalChime() {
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

export function fireApprovalNotification({ title, body, sessionId }) {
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
        if (sessionId) hooks.selectSession(sessionId);
      };
    } catch {
      // ignore
    }
  }
}

export function wireApprovalEvents() {
  el("btn-toggle-attention").onclick = () => {
    state.attentionCollapsed = !state.attentionCollapsed;
    renderAttentionInbox();
  };
  el("btn-next-attention").onclick = () => jumpNextAttention();

  const notifBtn = el("btn-notif-toggle");
  if (notifBtn) {
    notifBtn.onclick = async () => {
      if (typeof Notification === "undefined") return;
      if (Notification.permission === "denied") {
        showToast("Notifications are blocked in your browser site settings.");
        return;
      }
      if (Notification.permission === "default") {
        try {
          const perm = await Notification.requestPermission();
          state.alerts.enabled = perm === "granted";
          localStorage.setItem("wisp-os-alerts", state.alerts.enabled ? "1" : "0");
          updateAlertsPermissionUI();
          if (perm === "granted") showToast("Desktop approval notifications enabled");
        } catch {
          // ignore
        }
        return;
      }
      state.alerts.enabled = !state.alerts.enabled;
      localStorage.setItem("wisp-os-alerts", state.alerts.enabled ? "1" : "0");
      updateAlertsPermissionUI();
      showToast(state.alerts.enabled ? "Notifications enabled" : "Notifications muted");
    };
  }
}
