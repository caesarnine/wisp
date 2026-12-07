// Approval Dock (unified Edit diffs + Deny with note), 4-state Attention Inbox, smart-suppressed alerts.
import {
  api,
  el,
  escapeHtml,
  formatWorkspaceTail,
  getAttentionSessions,
  getAttentionTier,
  hooks,
  markSessionSeen,
  showToast,
  state,
  updateDocumentTitleBadge,
} from "./state.js";
import { buildEditDiffText, renderCompactDiffHtml } from "./markdown.js";

export function formatApprovalCompactLine(apr) {
  const args = apr.args && typeof apr.args === "object" ? apr.args : {};
  if (args.command || args.cmd) return `$ ${args.command || args.cmd}`;
  if (args.path || args.file_path) return `${apr.tool}: ${args.path || args.file_path}`;
  return `${apr.tool}: ${apr.summary}`;
}

export function renderApprovals() {
  const dock = el("approval-dock");
  const mainEl = el("session-main");
  if (!dock) return;
  const list = state.approvalsBySession.get(state.activeSessionId) || [];
  if (mainEl) {
    mainEl.classList.toggle("has-pending-approval", list.length > 0);
  }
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
    const editDiff = !cmd ? buildEditDiffText(apr.tool, args) : null;
    const cwd = args.cwd
      ? formatWorkspaceTail(args.cwd)
      : editDiff && editDiff.path
        ? editDiff.path
        : null;
    const busy = state.resolvingApprovals.has(apr.approval_id);

    let bodyHtml = "";
    if (cmd) {
      bodyHtml = `<pre class="approval-cmd">$ ${escapeHtml(cmd)}</pre>`;
    } else if (editDiff) {
      const statsHtml =
        editDiff.insertions || editDiff.deletions
          ? `<span class="change-stats">${editDiff.insertions ? `<span class="stat-ins">+${editDiff.insertions}</span>` : ""}${editDiff.deletions ? `<span class="stat-del">-${editDiff.deletions}</span>` : ""}</span>`
          : "";
      bodyHtml = `
        <div class="approval-diff-wrap">
          <div class="approval-diff-head">
            <span class="mono-subtle truncate">${escapeHtml(editDiff.path)}</span>
            ${statsHtml}
          </div>
          ${renderCompactDiffHtml(editDiff.diff, { maxLines: 28 })}
        </div>
      `;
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
        <span class="approval-cwd truncate" title="${escapeHtml(args.cwd || editDiff?.path || apr.approval_id)}">
          ${cwd ? `${editDiff ? "" : "in "}${escapeHtml(cwd)}` : escapeHtml(apr.approval_id.slice(0, 14) + "…")}
        </span>
      </div>
      ${showSummary ? `<div class="approval-summary">${escapeHtml(apr.summary)}</div>` : ""}
      ${bodyHtml}
      <form class="approval-deny-form hidden">
        <input
          type="text"
          class="approval-deny-input"
          placeholder="Tell the agent why you rejected this or what to do instead…"
          aria-label="Reason for denial"
        />
        <button type="submit" class="btn btn-danger btn-xs" ${busy ? "disabled" : ""}>Send Denial</button>
        <button type="button" class="btn btn-ghost btn-xs btn-cancel-deny-note">Cancel</button>
      </form>
      <div class="approval-footer">
        <div class="approval-buttons">
          <button type="button" class="btn btn-allow btn-sm" data-act="allow_once" ${busy ? "disabled" : ""}>${busy ? "Applying…" : `Allow Once${keyHintAllow}`}</button>
          <button type="button" class="btn btn-secondary btn-sm" data-act="allow_session" ${busy ? "disabled" : ""}>Allow Session${keyHintSess}</button>
          <button type="button" class="btn btn-danger btn-sm" data-act="deny" ${busy ? "disabled" : ""}>Deny${keyHintDeny}</button>
          <button type="button" class="btn btn-ghost btn-sm btn-deny-note" ${busy ? "disabled" : ""}>Deny with note…</button>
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

    const denyNoteBtn = card.querySelector(".btn-deny-note");
    const denyForm = card.querySelector(".approval-deny-form");
    const denyInput = card.querySelector(".approval-deny-input");
    const cancelBtn = card.querySelector(".btn-cancel-deny-note");
    if (denyNoteBtn && denyForm && denyInput) {
      denyNoteBtn.onclick = () => {
        denyForm.classList.toggle("hidden");
        if (!denyForm.classList.contains("hidden")) {
          denyInput.focus();
        }
      };
      if (cancelBtn) {
        cancelBtn.onclick = () => denyForm.classList.add("hidden");
      }
      denyInput.addEventListener("keydown", (e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          denyForm.classList.add("hidden");
        }
      });
      denyForm.onsubmit = (e) => {
        e.preventDefault();
        const note = denyInput.value.trim();
        resolveApproval(apr.session_id, apr.approval_id, "deny", note || "Denied from Web UI");
      };
    }

    dock.appendChild(card);
  });
}

export async function resolveApproval(sessionId, approvalId, action, reason = null) {
  if (state.resolvingApprovals.has(approvalId)) return;
  state.resolvingApprovals.add(approvalId);
  renderApprovals();
  renderAttentionInbox();

  const decision =
    action === "allow_once"
      ? { type: "allow_once" }
      : action === "allow_session"
        ? { type: "allow_session" }
        : { type: "deny", reason: reason || "Denied from Web UI" };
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

  const allAttention = getAttentionSessions();
  updateDocumentTitleBadge();

  const mobBtn = el("btn-mobile-attention");
  if (mobBtn) {
    mobBtn.classList.toggle("hidden", allAttention.length === 0);
    el("mobile-attention-count").textContent = String(allAttention.length);
  }

  const otherAttention = allAttention.filter((s) => s.session_id !== state.activeSessionId);
  if (otherAttention.length === 0) {
    box.classList.add("hidden");
    listEl.innerHTML = "";
    return;
  }

  const aprCount = otherAttention.filter((s) => getAttentionTier(s) === 0).length;
  const failCount = otherAttention.filter((s) => getAttentionTier(s) === 1).length;
  const doneCount = otherAttention.filter((s) => getAttentionTier(s) === 2).length;
  const parts = [];
  if (aprCount > 0) parts.push(`${aprCount} approval${aprCount === 1 ? "" : "s"}`);
  if (failCount > 0) parts.push(`${failCount} failed`);
  if (doneCount > 0) parts.push(`${doneCount} done`);

  box.classList.remove("hidden");
  box.classList.toggle("collapsed", state.attentionCollapsed);
  box.classList.toggle("attention-inbox-calm", aprCount === 0 && failCount === 0);
  const toggleBtn = el("btn-toggle-attention");
  if (toggleBtn) toggleBtn.setAttribute("aria-expanded", String(!state.attentionCollapsed));
  el("attention-summary-text").textContent = parts.join(" · ") || "Needs Attention";
  countEl.textContent = String(otherAttention.length);
  listEl.innerHTML = "";

  for (const s of otherAttention) {
    const tier = getAttentionTier(s);
    const card = document.createElement("div");
    card.className = `attention-item attention-tier-${tier}`;

    if (tier === 0) {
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
      const summaryText = firstApr
        ? formatApprovalCompactLine(firstApr)
        : `${s.pending_approvals || 1} approval waiting`;

      card.innerHTML = `
        <div class="attention-item-top">
          <span class="truncate"><span class="dot-state dot-waiting_approval"></span> ${escapeHtml(s.title)}</span>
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
    } else if (tier === 1) {
      card.innerHTML = `
        <div class="attention-item-top">
          <span class="truncate"><span class="dot-state dot-failed"></span> ${escapeHtml(s.title)}</span>
          <span class="mono-subtle nowrap">@${escapeHtml(s.owner_name || "local")}</span>
        </div>
        <div class="attention-item-summary">Session failed · needs review</div>
        <div class="attention-item-actions"></div>
      `;
      const inspectBtn = document.createElement("button");
      inspectBtn.type = "button";
      inspectBtn.className = "text-btn";
      inspectBtn.textContent = "Inspect →";
      inspectBtn.onclick = () => hooks.selectSession(s.session_id);
      card.querySelector(".attention-item-actions").appendChild(inspectBtn);
    } else {
      card.innerHTML = `
        <div class="attention-item-top">
          <span class="truncate"><span class="dot-state dot-unread"></span> ${escapeHtml(s.title)}</span>
          <span class="mono-subtle nowrap">@${escapeHtml(s.owner_name || "local")}</span>
        </div>
        <div class="attention-item-summary">Finished · ready for review</div>
        <div class="attention-item-actions"></div>
      `;
      const actions = card.querySelector(".attention-item-actions");
      const dismissBtn = document.createElement("button");
      dismissBtn.type = "button";
      dismissBtn.className = "btn btn-ghost btn-xs";
      dismissBtn.textContent = "Mark seen";
      dismissBtn.onclick = () => {
        markSessionSeen(s.session_id);
        hooks.renderSessionList();
        renderAttentionInbox();
      };
      const openBtn = document.createElement("button");
      openBtn.type = "button";
      openBtn.className = "text-btn";
      openBtn.textContent = "Open →";
      openBtn.onclick = () => hooks.selectSession(s.session_id);
      actions.appendChild(dismissBtn);
      actions.appendChild(openBtn);
    }

    listEl.appendChild(card);
  }
}

export function jumpNextAttention() {
  const attention = getAttentionSessions();
  if (attention.length === 0) {
    showToast("All caught up — no approvals, failures, or unread completions.");
    return;
  }
  const curIdx = attention.findIndex((s) => s.session_id === state.activeSessionId);
  const next = attention[(curIdx + 1) % attention.length];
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

export function fireApprovalNotification({ title, body, sessionId, force = false }) {
  // Smart suppression: stay quiet when the user is already actively viewing this exact session.
  if (!force && document.visibilityState === "visible" && sessionId && sessionId === state.activeSessionId) {
    return;
  }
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
