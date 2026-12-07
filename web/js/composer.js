// Composer: Enter-to-send (Shift+Enter newline), draft preservation, @ mentions, and routing.
import {
  api,
  el,
  escapeHtml,
  formatStateLabel,
  getDriverDescriptor,
  getPeerDrivers,
  getSortedPeers,
  hooks,
  isTouchPrimary,
  pickDefaultDriverForNode,
  showToast,
  state,
} from "./state.js";
import {
  populateEffortSelect,
  populateModelSelect,
  populatePermissionSelect,
} from "./sessions.js";

export function updateComposerState() {
  const s = state.sessions.get(state.activeSessionId);
  const modeSwitch = el("mode-switch");
  const movedNotice = el("composer-moved-notice");
  const input = el("prompt-input");
  const sendBtn = el("btn-send");

  const isRunning = Boolean(s && s.state === "running");
  const isMoved = Boolean(s && s.state === "moved");

  // Only show [Follow-Up | Steer] when the agent is actively running
  if (modeSwitch) {
    modeSwitch.classList.toggle("hidden", !isRunning || Boolean(state.routeTarget));
  }
  if (!isRunning && state.promptMode === "steer") {
    state.promptMode = "follow_up";
    document.querySelectorAll(".mode-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.mode === "follow_up");
    });
  }

  if (s) {
    const ownerDrivers = getPeerDrivers(s.owner_node);
    const drv = ownerDrivers.find((d) => d.name === s.driver);
    const steerBtn = el("mode-steer");
    if (steerBtn && drv) {
      const canSteer = drv.mid_turn_steer !== false;
      steerBtn.classList.toggle("is-dimmed", !canSteer);
      steerBtn.title = canSteer
        ? "Send a course-correction while running"
        : `${s.driver} queues messages until the current response finishes`;
    }
  }

  if (movedNotice) {
    movedNotice.classList.toggle("hidden", !isMoved || Boolean(state.routeTarget));
  }
  if (input) {
    input.disabled = isMoved && !state.routeTarget;
    if (isTouchPrimary()) {
      input.placeholder = "Type a message, or @ to message another session…";
    } else {
      input.placeholder = "Ask anything, or type @ to message another session… (Enter to send)";
    }
  }
  if (sendBtn && !state.sendingPrompt) {
    sendBtn.disabled = isMoved && !state.routeTarget;
  }

  // Sync live inline Model, Effort & Review Mode controls for the active session
  const cfgWrap = el("composer-config-controls");
  const modelSel = el("composer-model");
  const effortSel = el("composer-effort");
  const permSel = el("composer-permission");
  if (cfgWrap && modelSel && effortSel) {
    const showCfg = Boolean(s && !isMoved && !state.routeTarget);
    cfgWrap.classList.toggle("hidden", !showCfg);
    if (showCfg) {
      const desc = getDriverDescriptor(s.owner_node, s.driver);
      populateModelSelect(modelSel, desc, s.model || "", {
        compact: true,
        includeCustom: true,
      });
      populateEffortSelect(effortSel, null, desc, s.model || "", s.effort || "", {
        compact: true,
      });
      if (permSel) {
        populatePermissionSelect(permSel, null, desc, s.permission_mode || "", {
          compact: true,
        });
      }
    }
  }
}

export function renderComposerRoute() {
  const bar = el("composer-route");
  const badge = el("route-badge-text");
  const kindSwitch = el("route-kind-switch");
  const wsLabel = el("route-ws-label");
  const sendBtn = el("btn-send");

  if (!state.routeTarget) {
    bar.classList.add("hidden");
    if (!state.sendingPrompt) sendBtn.textContent = "Send";
    updateComposerState();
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
    if (!state.sendingPrompt) {
      sendBtn.textContent =
        state.routeKind === "envelope"
          ? `Message → @${state.routeTarget.ownerName}`
          : `Send → @${state.routeTarget.ownerName}`;
    }
  } else {
    badge.textContent = `↪ Start new session on @${state.routeTarget.nodeLabel}`;
    kindSwitch.classList.add("hidden");
    wsLabel.classList.add("hidden");
    if (!state.sendingPrompt) {
      sendBtn.textContent = `Start on @${state.routeTarget.nodeLabel}`;
    }
  }
  updateComposerState();
}

export function setComposerRoute(target) {
  state.routeTarget = target;
  state.routeKind = "direct";
  const wsCheck = el("route-attach-ws");
  if (wsCheck) wsCheck.checked = false;
  closeMentionPopover();
  renderComposerRoute();
  el("prompt-input").focus();
}

export function clearComposerRoute() {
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

  let selectedEl = null;
  state.mention.items.forEach((item, idx) => {
    const btn = document.createElement("button");
    btn.type = "button";
    const isSel = idx === state.mention.selectedIdx;
    btn.className = `mention-item ${isSel ? "selected" : ""}`;
    if (isSel) selectedEl = btn;
    if (item.type === "session") {
      const cur = item.isCurrent ? " (current)" : "";
      btn.innerHTML = `
        <span class="mention-item-main">
          <span class="dot-state dot-${item.state}"></span>
          <span class="mention-item-label">@${escapeHtml(item.ownerName)} / ${escapeHtml(item.title)}${cur}</span>
        </span>
        <span class="mention-item-meta">${escapeHtml(item.driver)} · ${escapeHtml(formatStateLabel(item.state))}</span>
      `;
    } else {
      btn.innerHTML = `
        <span class="mention-item-main">
          <span class="dot-state ${item.online ? "dot-running" : "dot-cold"}"></span>
          <span class="mention-item-label">+ New session on @${escapeHtml(item.nodeLabel)}</span>
        </span>
        <span class="mention-item-meta">${item.online ? "online" : "offline"}</span>
      `;
    }
    btn.onclick = () => applyMentionItem(item);
    list.appendChild(btn);
  });

  if (selectedEl) {
    selectedEl.scrollIntoView({ block: "nearest" });
  }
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

export function closeMentionPopover() {
  state.mention.open = false;
  state.mention.items = [];
  state.mention.selectedIdx = 0;
  el("mention-popover")?.classList.add("hidden");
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

export function resolveInlineAtAddress(rawText) {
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
      p.label.toLowerCase() === token || p.endpoint_id.toLowerCase().startsWith(token)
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

export async function dispatchToTarget(
  target,
  text,
  { kind = "direct", attachWorkspace = false } = {}
) {
  if (target.type === "spawn") {
    const title = text.length > 36 ? `${text.slice(0, 36)}…` : text;
    const driver = pickDefaultDriverForNode(target.endpointId);
    await hooks.spawnSession({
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
      onClick: () => hooks.selectSession(target.sessionId),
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
      onClick: () => hooks.selectSession(target.sessionId),
    });
  }
}

export function autoGrowComposer() {
  const ta = el("prompt-input");
  if (!ta) return;
  ta.style.height = "auto";
  ta.style.height = `${Math.min(180, Math.max(44, ta.scrollHeight))}px`;
}

export function wireComposerEvents() {
  document.querySelectorAll(".mode-btn").forEach((btn) => {
    btn.onclick = () => {
      state.promptMode = btn.dataset.mode;
      document.querySelectorAll(".mode-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
    };
  });

  el("btn-clear-route").onclick = () => clearComposerRoute();
  document.querySelectorAll("[data-route-kind]").forEach((btn) => {
    btn.onclick = () => {
      state.routeKind = btn.dataset.routeKind;
      renderComposerRoute();
    };
  });

  el("btn-composer-mention").onclick = () => {
    const input = el("prompt-input");
    if (!input.value.startsWith("@")) {
      input.value = `@${input.value}`;
    }
    input.focus();
    input.setSelectionRange(1, 1);
    autoGrowComposer();
    updateMentionFromInput();
  };

  const modelSel = el("composer-model");
  if (modelSel) {
    modelSel.onchange = async () => {
      const s = state.sessions.get(state.activeSessionId);
      if (!s) return;
      if (modelSel.value === "__custom__") {
        const inp = el("custom-model-input");
        if (inp) inp.value = s.model || "";
        el("modal-custom-model")?.showModal();
        setTimeout(() => {
          inp?.focus();
          inp?.select();
        }, 20);
        return;
      }
      await hooks.updateActiveSessionConfig({ model: modelSel.value || null });
    };
  }

  const effortSel = el("composer-effort");
  if (effortSel) {
    effortSel.onchange = async () => {
      if (!state.activeSessionId) return;
      await hooks.updateActiveSessionConfig({ effort: effortSel.value || null });
    };
  }

  const permSel = el("composer-permission");
  if (permSel) {
    permSel.onchange = async () => {
      if (!state.activeSessionId) return;
      await hooks.updateActiveSessionConfig({ permission_mode: permSel.value || null });
    };
  }

  document.querySelectorAll(".chip[data-prompt]").forEach((chip) => {
    chip.onclick = () => {
      el("prompt-input").value = chip.dataset.prompt;
      autoGrowComposer();
      el("composer").requestSubmit();
    };
  });

  el("prompt-input").oninput = () => {
    autoGrowComposer();
    updateMentionFromInput();
  };

  el("prompt-input").onkeydown = (e) => {
    if (e.isComposing) return;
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

    // Desktop: Enter sends, Shift+Enter inserts newline (Cmd/Ctrl+Enter also sends).
    // Touch devices: Enter inserts newline cleanly on soft keyboards.
    if (e.key === "Enter") {
      if (e.metaKey || e.ctrlKey) {
        e.preventDefault();
        el("composer").requestSubmit();
        return;
      }
      if (!e.shiftKey && !isTouchPrimary()) {
        e.preventDefault();
        el("composer").requestSubmit();
      }
    }
  };

  el("composer").onsubmit = async (e) => {
    e.preventDefault();
    if (state.sendingPrompt) return;
    closeMentionPopover();
    const sid = state.activeSessionId;
    const input = el("prompt-input");
    const sendBtn = el("btn-send");
    const rawText = input.value.trim();
    if (!rawText) return;

    const prevBtnText = sendBtn ? sendBtn.textContent : "Send";
    state.sendingPrompt = true;
    if (sendBtn) {
      sendBtn.disabled = true;
      sendBtn.textContent = "Sending…";
    }

    // Preserve draft on failure; only clear the textarea AFTER the server accepts the prompt
    try {
      if (state.routeTarget) {
        const target = state.routeTarget;
        const kind = state.routeKind;
        const attachWorkspace = el("route-attach-ws") ? el("route-attach-ws").checked : false;
        await dispatchToTarget(target, rawText, { kind, attachWorkspace });
        input.value = "";
        autoGrowComposer();
        clearComposerRoute();
        return;
      }

      const parsed = resolveInlineAtAddress(rawText);
      if (parsed) {
        await dispatchToTarget(parsed.target, parsed.body, { kind: "direct" });
        input.value = "";
        autoGrowComposer();
        return;
      }

      if (!sid) return;
      await api(`/api/sessions/${sid}/prompt`, {
        method: "POST",
        body: JSON.stringify({ text: rawText, mode: state.promptMode }),
      });
      input.value = "";
      autoGrowComposer();
    } catch (err) {
      showToast(err.message);
    } finally {
      state.sendingPrompt = false;
      if (sendBtn) {
        sendBtn.disabled = false;
        sendBtn.textContent = prevBtnText;
      }
      renderComposerRoute();
    }
  };
}
