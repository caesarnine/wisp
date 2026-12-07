// Sessions, sidebar list, adaptive empty state, and session action modals (New/Rename/Delete/Fork/Move/Drain/Share/Message).
import {
  api,
  copyText,
  el,
  escapeHtml,
  formatEffortLabel,
  formatModelDisplay,
  formatPermissionModeDesc,
  formatPermissionModeLabel,
  formatRelativeTime,
  formatStateLabel,
  formatWorkspaceTail,
  getDriverDescriptor,
  getEffortOptionsFor,
  getLocalSessions,
  getOnlineRemotePeers,
  getPeerDrivers,
  getPermissionModesFor,
  getRecentFolders,
  getSortedPeers,
  hooks,
  isMobileViewport,
  isSessionUnreadDone,
  markSessionSeen,
  recordRecentFolder,
  setMobileDrawer,
  showToast,
  state,
} from "./state.js";
import { updateQuickChipsVisibility } from "./timeline.js";
import { driverHealthMeta, openSetupTerminal } from "./connect.js";

export function closeOverflowMenu() {
  const menu = el("session-more-menu");
  if (menu) menu.open = false;
  resetDeleteMenuBtn();
}

function resetDeleteMenuBtn() {
  const btn = el("btn-delete-session");
  if (!btn) return;
  clearTimeout(btn._armTimer);
  btn.dataset.armed = "0";
  btn.querySelector("span").textContent = "Delete Session";
}

export function populateDriverSelect(selectEl, drivers, selectedValue = null) {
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
    const firstReady = drivers.find(
      (d) => d.available && d.health === "ready" && d.name !== "mock"
    );
    if (firstReady) {
      selectEl.value = firstReady.name;
    } else {
      const firstEnabled = Array.from(selectEl.options).find((o) => !o.disabled);
      if (firstEnabled) selectEl.value = firstEnabled.value;
    }
  }
  if (selectEl.id === "new-driver") {
    updateNewDriverWarning();
    syncNewModelAndEffort({ reset: false });
  } else if (selectEl.id === "fork-driver") {
    syncForkModelAndEffort({ reset: false });
  }
}

export function populateModelSelect(
  selectEl,
  driverDesc,
  selectedModel = "",
  { compact = false, includeCustom = true } = {}
) {
  if (!selectEl) return;
  const models = (driverDesc && Array.isArray(driverDesc.models) && driverDesc.models) || [];
  const defaultModel = models.find((m) => m.is_default) || null;
  selectEl.innerHTML = "";

  const defOpt = document.createElement("option");
  defOpt.value = "";
  defOpt.textContent = compact
    ? "Model: Default"
    : defaultModel
      ? `Default (${defaultModel.label})`
      : "Default";
  selectEl.appendChild(defOpt);

  for (const m of models) {
    const opt = document.createElement("option");
    opt.value = m.id;
    opt.textContent =
      compact || !m.description ? m.label : `${m.label} — ${m.description}`;
    selectEl.appendChild(opt);
  }

  const chosen = (selectedModel || "").trim();
  if (chosen && chosen !== "__custom__" && !models.some((m) => m.id === chosen)) {
    const customExisting = document.createElement("option");
    customExisting.value = chosen;
    customExisting.textContent = chosen;
    selectEl.appendChild(customExisting);
  }

  if (includeCustom && (!driverDesc || driverDesc.supports_custom_model !== false)) {
    const customOpt = document.createElement("option");
    customOpt.value = "__custom__";
    customOpt.textContent = "Custom model…";
    selectEl.appendChild(customOpt);
  }

  if (chosen && Array.from(selectEl.options).some((o) => o.value === chosen)) {
    selectEl.value = chosen;
  } else {
    selectEl.value = "";
  }

  if (compact) {
    selectEl.title = chosen
      ? `Model: ${formatModelDisplay(driverDesc, chosen)} (${chosen})`
      : defaultModel
        ? `Model: Default (${defaultModel.label})`
        : "Model: Default";
  }
}

export function populateEffortSelect(
  selectEl,
  wrapperEl,
  driverDesc,
  modelId = "",
  selectedEffort = "",
  { compact = false } = {}
) {
  if (!selectEl) return;
  const { levels, defaultEffort } = getEffortOptionsFor(driverDesc, modelId);
  const chosen = (selectedEffort || "").trim();
  const hasOptions = levels.length > 0 || Boolean(chosen);

  if (wrapperEl) {
    wrapperEl.classList.toggle("hidden", !hasOptions);
  } else {
    selectEl.classList.toggle("hidden", !hasOptions);
  }
  if (!hasOptions) {
    selectEl.innerHTML = "";
    return;
  }

  selectEl.innerHTML = "";
  const defOpt = document.createElement("option");
  defOpt.value = "";
  if (compact) {
    defOpt.textContent = "Effort: Default";
  } else {
    defOpt.textContent = defaultEffort
      ? `Default (${formatEffortLabel(defaultEffort)})`
      : "Default";
  }
  selectEl.appendChild(defOpt);

  const list = [...levels];
  if (chosen && !list.includes(chosen)) {
    list.push(chosen);
  }
  for (const lv of list) {
    const opt = document.createElement("option");
    opt.value = lv;
    opt.textContent = compact ? `Effort: ${formatEffortLabel(lv)}` : formatEffortLabel(lv);
    selectEl.appendChild(opt);
  }

  if (chosen && list.includes(chosen)) {
    selectEl.value = chosen;
  } else {
    selectEl.value = "";
  }

  if (compact) {
    selectEl.title = chosen
      ? `Reasoning effort: ${formatEffortLabel(chosen)}`
      : defaultEffort
        ? `Reasoning effort: Default (${formatEffortLabel(defaultEffort)})`
        : "Reasoning effort: Default";
  }
}

export function populatePermissionSelect(
  selectEl,
  wrapperEl,
  driverDesc,
  selectedMode = "",
  { compact = false } = {}
) {
  if (!selectEl) return;
  const modes = getPermissionModesFor(driverDesc);
  const chosen = (selectedMode || "").trim();
  const hasOptions = modes.length > 0 || Boolean(chosen);

  if (wrapperEl) {
    wrapperEl.classList.toggle("hidden", !hasOptions);
  } else {
    selectEl.classList.toggle("hidden", !hasOptions);
  }
  if (!hasOptions) {
    selectEl.innerHTML = "";
    selectEl.classList.remove("is-danger", "is-auto");
    return;
  }

  selectEl.innerHTML = "";
  const defOpt = document.createElement("option");
  defOpt.value = "";
  defOpt.textContent = compact ? "Review: Default" : "Default (harness config)";
  selectEl.appendChild(defOpt);

  const list = [...modes];
  if (chosen && !list.includes(chosen)) {
    list.push(chosen);
  }
  for (const m of list) {
    const opt = document.createElement("option");
    opt.value = m;
    const lbl = formatPermissionModeLabel(m);
    const desc = formatPermissionModeDesc(m);
    opt.textContent = compact ? `Review: ${lbl}` : desc ? `${lbl} — ${desc}` : lbl;
    selectEl.appendChild(opt);
  }

  if (chosen && list.includes(chosen)) {
    selectEl.value = chosen;
  } else {
    selectEl.value = "";
  }

  const activeVal = selectEl.value;
  selectEl.classList.toggle("is-danger", activeVal === "bypass");
  selectEl.classList.toggle("is-auto", activeVal === "auto");

  if (compact) {
    const desc = formatPermissionModeDesc(activeVal);
    selectEl.title = activeVal
      ? `Review mode: ${formatPermissionModeLabel(activeVal)}${desc ? ` — ${desc}` : ""}`
      : "Review mode: Default (follows agent config)";
  }
}

function readModalModelValue(selectId, customInputId) {
  const sel = el(selectId);
  if (!sel) return null;
  if (sel.value === "__custom__") {
    const custom = el(customInputId)?.value.trim();
    return custom || null;
  }
  return sel.value.trim() || null;
}

function syncNewModelAndEffort({ reset = false } = {}) {
  const nodeSel = el("new-node");
  const drvSel = el("new-driver");
  const modelSel = el("new-model");
  const effortSel = el("new-effort");
  const permSel = el("new-permission");
  const customWrap = el("new-model-custom-field");
  const customInput = el("new-model-custom");
  if (!drvSel || !modelSel || !effortSel) return;

  const desc = getDriverDescriptor(nodeSel ? nodeSel.value : null, drvSel.value);
  const prevModel = reset ? "" : modelSel.value;
  const prevEffort = reset ? "" : effortSel.value;
  const prevPerm = reset ? "" : permSel ? permSel.value : "";
  if (reset && customInput) customInput.value = "";

  populateModelSelect(modelSel, desc, prevModel, { compact: false, includeCustom: true });
  const isCustom = modelSel.value === "__custom__";
  if (customWrap) customWrap.classList.toggle("hidden", !isCustom);

  const effectiveModel = isCustom ? customInput?.value.trim() || "" : modelSel.value;
  populateEffortSelect(effortSel, el("new-effort-field"), desc, effectiveModel, prevEffort, {
    compact: false,
  });
  if (permSel) {
    populatePermissionSelect(permSel, el("new-permission-field"), desc, prevPerm, {
      compact: false,
    });
  }
}

function syncForkModelAndEffort({
  reset = false,
  model = null,
  effort = null,
  permissionMode = null,
} = {}) {
  const s = state.sessions.get(state.activeSessionId);
  const drvSel = el("fork-driver");
  const modelSel = el("fork-model");
  const effortSel = el("fork-effort");
  const permSel = el("fork-permission");
  const customWrap = el("fork-model-custom-field");
  const customInput = el("fork-model-custom");
  if (!drvSel || !modelSel || !effortSel) return;

  const desc = getDriverDescriptor(s ? s.owner_node : null, drvSel.value);
  const nextModel = model !== null ? model : reset ? "" : modelSel.value;
  const nextEffort = effort !== null ? effort : reset ? "" : effortSel.value;
  const nextPerm =
    permissionMode !== null ? permissionMode : reset ? "" : permSel ? permSel.value : "";
  if (reset && customInput) customInput.value = "";

  populateModelSelect(modelSel, desc, nextModel, { compact: false, includeCustom: true });
  const isCustom = modelSel.value === "__custom__";
  if (customWrap) customWrap.classList.toggle("hidden", !isCustom);

  const effectiveModel = isCustom ? customInput?.value.trim() || "" : modelSel.value;
  populateEffortSelect(effortSel, el("fork-effort-field"), desc, effectiveModel, nextEffort, {
    compact: false,
  });
  if (permSel) {
    populatePermissionSelect(permSel, el("fork-permission-field"), desc, nextPerm, {
      compact: false,
    });
  }
}

export async function updateActiveSessionConfig(patch) {
  const sid = state.activeSessionId;
  if (!sid) return null;
  const prev = state.sessions.get(sid);
  if (!prev) return null;

  const desc = getDriverDescriptor(prev.owner_node, prev.driver);
  const body = {};
  let autoClearedEffort = false;

  if (Object.prototype.hasOwnProperty.call(patch, "model")) {
    body.model = patch.model || null;
    if (!Object.prototype.hasOwnProperty.call(patch, "effort") && prev.effort) {
      const { levels } = getEffortOptionsFor(desc, body.model || "");
      if (levels.length > 0 && !levels.includes(prev.effort)) {
        body.effort = null;
        autoClearedEffort = true;
      }
    }
  }
  if (Object.prototype.hasOwnProperty.call(patch, "effort")) {
    body.effort = patch.effort || null;
  }
  if (Object.prototype.hasOwnProperty.call(patch, "permission_mode")) {
    body.permission_mode = patch.permission_mode || null;
  }

  try {
    const updated = await api(`/api/sessions/${sid}/config`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
    state.sessions.set(updated.session_id, updated);
    renderActiveHeader();
    renderSessionList();

    const parts = [];
    if (Object.prototype.hasOwnProperty.call(body, "model")) {
      parts.push(
        updated.model
          ? `Model: ${formatModelDisplay(desc, updated.model)}`
          : "Model reset to default"
      );
    }
    if (Object.prototype.hasOwnProperty.call(body, "effort") && !autoClearedEffort) {
      parts.push(
        updated.effort
          ? `Effort: ${formatEffortLabel(updated.effort)}`
          : "Effort reset to default"
      );
    } else if (autoClearedEffort) {
      parts.push("effort reset to default");
    }
    if (Object.prototype.hasOwnProperty.call(body, "permission_mode")) {
      parts.push(
        updated.permission_mode
          ? `Review: ${formatPermissionModeLabel(updated.permission_mode)}`
          : "Review mode reset to default"
      );
    }
    if (
      prev.state === "running" &&
      prev.driver === "claude" &&
      (Object.prototype.hasOwnProperty.call(body, "effort") ||
        Object.prototype.hasOwnProperty.call(body, "permission_mode"))
    ) {
      parts.push("applies on next fresh turn");
    }
    if (parts.length > 0) showToast(parts.join(" · "));
    return updated;
  } catch (err) {
    showToast(`Failed to update config: ${err.message}`);
    hooks.updateComposerState();
    return null;
  }
}

function updateNewDriverWarning() {
  const box = el("new-driver-warning");
  const nodeSel = el("new-node");
  const drvSel = el("new-driver");
  if (!box || !drvSel) return;
  const drivers = getPeerDrivers(nodeSel ? nodeSel.value : null);
  const chosen = drivers.find((d) => d.name === drvSel.value);
  const isLocal =
    !nodeSel || !state.info || !nodeSel.value || nodeSel.value === state.info.node_id;
  if (chosen && chosen.health === "needs_auth") {
    box.classList.remove("hidden");
    const targetNodeId = nodeSel && nodeSel.value ? nodeSel.value : state.info?.node_id || null;
    const peerObj = targetNodeId ? state.peers.get(targetNodeId) : null;
    const nodeSuffix = !isLocal && peerObj ? ` on @${peerObj.label}` : "";
    box.innerHTML = `<span>${escapeHtml(chosen.name)} needs sign-in${escapeHtml(nodeSuffix)} before it can reply.</span>`;
    const canSignIn = chosen.login_command && (isLocal || !peerObj || peerObj.online);
    if (canSignIn) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn btn-primary btn-xs";
      btn.textContent = "Sign in now";
      btn.onclick = async () => {
        el("modal-new")?.close();
        if (targetNodeId) state.selectedAgentNodeId = targetNodeId;
        await hooks.openConnectModal("harnesses");
        openSetupTerminal(
          chosen.name,
          "login",
          `Sign in to ${chosen.name}`,
          isLocal ? null : targetNodeId
        );
      };
      box.appendChild(btn);
    }
  } else {
    box.classList.add("hidden");
    box.innerHTML = "";
  }
}

function updateNewWorkspaceHelpers() {
  const hint = el("new-workspace-hint");
  const chips = el("new-recent-folders");
  const nodeSel = el("new-node");
  const wsInput = el("new-workspace");
  const isLocal =
    !nodeSel || !state.info || !nodeSel.value || nodeSel.value === state.info.node_id;

  if (hint) {
    if (isLocal && state.info && state.info.cwd) {
      const val = (wsInput && wsInput.value.trim()) || ".";
      hint.textContent = val === "." ? `Resolves to ${state.info.cwd}` : "";
      hint.classList.toggle("hidden", !hint.textContent);
    } else {
      hint.classList.add("hidden");
    }
  }

  if (chips) {
    if (!isLocal) {
      chips.classList.add("hidden");
      chips.innerHTML = "";
      return;
    }
    const recent = getRecentFolders();
    chips.innerHTML = "";
    if (recent.length === 0) {
      chips.classList.add("hidden");
      return;
    }
    chips.classList.remove("hidden");
    for (const dir of recent) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "chip";
      btn.style.cssText = "font-family:var(--font-mono);font-size:11px;padding:2px 8px;";
      btn.textContent = formatWorkspaceTail(dir);
      btn.title = dir;
      btn.onclick = () => {
        if (wsInput) {
          wsInput.value = dir;
          updateNewWorkspaceHelpers();
        }
      };
      chips.appendChild(btn);
    }
  }
}

function syncEmptyComposerSelectors() {
  const nodeSel = el("empty-node");
  const drvSel = el("empty-driver");
  const wsInput = el("empty-workspace");
  const recentWrap = el("empty-recent-folders");
  const peers = getSortedPeers();

  if (nodeSel && peers.length > 0) {
    const prev = nodeSel.value;
    nodeSel.innerHTML = "";
    for (const p of peers) {
      const opt = document.createElement("option");
      opt.value = p.endpoint_id;
      opt.textContent = `@${p.label}`;
      nodeSel.appendChild(opt);
    }
    if (prev && peers.some((p) => p.endpoint_id === prev)) {
      nodeSel.value = prev;
    }
  }
  if (drvSel) {
    populateDriverSelect(drvSel, getPeerDrivers(nodeSel ? nodeSel.value : null));
  }
  if (wsInput && (!wsInput.value || wsInput.value === ".") && state.info && state.info.cwd) {
    wsInput.placeholder = formatWorkspaceTail(state.info.cwd);
  }
  if (recentWrap) {
    const recent = getRecentFolders();
    recentWrap.innerHTML = "";
    if (recent.length > 0) {
      recentWrap.classList.remove("hidden");
      for (const dir of recent.slice(0, 4)) {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "chip chip-mono";
        chip.textContent = formatWorkspaceTail(dir);
        chip.title = dir;
        chip.onclick = () => {
          if (wsInput) wsInput.value = dir;
        };
        recentWrap.appendChild(chip);
      }
    } else {
      recentWrap.classList.add("hidden");
    }
  }
}

export function renderEmptyState() {
  const empty = el("empty-state");
  const view = el("session-view");
  if (!empty || !view) return;
  if (!state.sessionsLoaded) {
    empty.classList.add("hidden");
    return;
  }

  const hasActive = Boolean(state.activeSessionId && state.sessions.has(state.activeSessionId));
  if (hasActive) {
    empty.classList.add("hidden");
    view.classList.remove("hidden");
    return;
  }

  empty.classList.remove("hidden");
  view.classList.add("hidden");
  syncEmptyComposerSelectors();

  const drivers = ((state.info && state.info.drivers) || []).filter((d) => d.name !== "mock");
  const readyDrivers = drivers.filter((d) => d.health === "ready");
  const pillsEl = el("empty-agent-pills");
  if (pillsEl) {
    pillsEl.innerHTML = "";
    for (const d of drivers) {
      const hm = driverHealthMeta(d);
      const dotCls =
        hm.key === "ready"
          ? "dot-running"
          : hm.key === "needs_auth"
            ? "dot-waiting_approval"
            : hm.key === "broken"
              ? "dot-failed"
              : "dot-cold";
      const pill = document.createElement("button");
      pill.type = "button";
      pill.className = "agent-status-pill";
      pill.title = d.status_detail || d.description || d.name;
      pill.innerHTML = `<span class="dot-state ${dotCls}"></span><span>${escapeHtml(d.name)}</span><span class="mono-subtle">${escapeHtml(hm.text.toLowerCase())}</span>`;
      pill.onclick = () => {
        if (hm.key === "ready") {
          const drvSel = el("empty-driver");
          if (drvSel) drvSel.value = d.name;
          el("empty-prompt-input")?.focus();
        } else {
          hooks.openConnectModal("harnesses");
        }
      };
      pillsEl.appendChild(pill);
    }
  }

  const setupBtn = el("btn-empty-setup");
  const startBtn = el("btn-empty-start");
  if (setupBtn && startBtn) {
    if (readyDrivers.length === 0) {
      setupBtn.className = "btn btn-primary btn-sm";
    } else {
      setupBtn.className = "btn btn-ghost btn-sm";
    }
  }
}

export function renderDrivers() {
  if (!state.info) return;
  const nodeNameEl = el("node-name");
  if (nodeNameEl) {
    nodeNameEl.textContent = state.info.node_name;
    nodeNameEl.title = `${state.info.node_name} · ${state.info.node_id}`;
  }
  populateDriverSelect(el("fork-driver"), state.info.drivers || []);
  const selectedNewNode = el("new-node") && el("new-node").value;
  populateDriverSelect(el("new-driver"), getPeerDrivers(selectedNewNode));
  hooks.updateAgentsBadgeDot();
  hooks.updateComposerState();
  renderEmptyState();
}

export function renderPeers() {
  const peers = getSortedPeers();
  const onlineCount = peers.filter((p) => p.is_local || p.online).length;
  const peerLabel = el("peer-count-label");
  if (peerLabel) {
    const localName = (state.info && state.info.node_name) || "local";
    peerLabel.textContent =
      peers.length <= 1 ? localName : `${onlineCount}/${peers.length} machines`;
    peerLabel.title =
      peers.length <= 1
        ? `${localName} (this computer) — click to connect servers`
        : `${onlineCount} of ${peers.length} machines online`;
  }

  const dot = el("fleet-health-dot");
  if (dot) dot.classList.toggle("online", onlineCount > 0);

  const newNodeSel = el("new-node");
  if (newNodeSel) {
    const prev = newNodeSel.value;
    newNodeSel.innerHTML = "";
    for (const p of peers) {
      const opt = document.createElement("option");
      opt.value = p.endpoint_id;
      const tag = p.is_local ? "this computer" : p.online ? "online" : "offline";
      opt.textContent = `@${p.label} (${tag})`;
      newNodeSel.appendChild(opt);
    }
    if (prev && peers.some((p) => p.endpoint_id === prev)) {
      newNodeSel.value = prev;
    }
    populateDriverSelect(el("new-driver"), getPeerDrivers(newNodeSel.value));
    syncNewModelAndEffort();
  }

  const peersList = el("peers-list");
  if (peersList) {
    peersList.innerHTML = "";
    for (const p of peers) {
      const card = document.createElement("div");
      card.className = "peer-card";
      const statusText = p.is_local ? "this computer" : p.online ? "online" : "offline";
      const dotClass = p.is_local || p.online ? "dot-running" : "dot-cold";
      const drivers = Array.isArray(p.drivers) ? p.drivers : [];
      const realDrivers = drivers.filter((d) => d.name !== "mock");
      const driversHtml = realDrivers.length
        ? realDrivers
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
          <span style="display:inline-flex;align-items:center;gap:8px;">
            <span class="mono-subtle">${statusText} · ${escapeHtml(p.endpoint_id.slice(0, 12))}</span>
            <button type="button" class="btn btn-ghost btn-xs" data-manage-agents="${escapeHtml(p.endpoint_id)}">Agents</button>
          </span>
        </div>
        <div class="peer-drivers-row">${driversHtml}</div>
      `;
      const manageBtn = card.querySelector("[data-manage-agents]");
      if (manageBtn) {
        manageBtn.onclick = () => {
          state.selectedAgentNodeId = p.endpoint_id;
          hooks.openConnectModal("harnesses");
        };
      }
      peersList.appendChild(card);
    }
  }

  // Hide Move header button when only 1 machine is connected
  if (state.activeSessionId) {
    renderActiveHeader();
  }
  renderSessionList();
}

function createSessionButton(s, { showOwner = false } = {}) {
  const btn = document.createElement("button");
  btn.type = "button";
  const unreadDone = isSessionUnreadDone(s);
  btn.className = `session-item ${s.session_id === state.activeSessionId ? "active" : ""} ${unreadDone ? "is-unread" : ""}`;
  btn.onclick = () => {
    selectSession(s.session_id);
    if (isMobileViewport()) setMobileDrawer(false);
  };

  const relTime = formatRelativeTime(s.updated_at_ms);
  const apr =
    s.pending_approvals > 0
      ? `<span class="apr-count">${s.pending_approvals} pending</span>`
      : unreadDone
        ? `<span class="unread-badge" title="Finished — ready for review">done</span>`
        : relTime
          ? `<span class="session-item-time">${escapeHtml(relTime)}</span>`
          : "";

  const dotCls = unreadDone ? "dot-unread" : `dot-${s.state}`;
  const stateTxt = unreadDone ? "done" : formatStateLabel(s.state);
  const ownerPrefix = showOwner ? `@${s.owner_name || "local"} · ` : "";

  const diffInfo = state.diffSummaryBySession.get(s.session_id);
  const isWorktree = String(s.workspace_path || "").includes("worktrees/");
  const branchChip =
    diffInfo && diffInfo.branch && diffInfo.branch !== "HEAD"
      ? `<span class="session-branch-chip truncate" title="Branch: ${escapeHtml(diffInfo.branch)}">⎇ ${escapeHtml(diffInfo.branch)}</span>`
      : isWorktree
        ? `<span class="session-branch-chip" title="Isolated git worktree">⎇ wt</span>`
        : "";
  const diffBadge =
    diffInfo && (diffInfo.insertions > 0 || diffInfo.deletions > 0)
      ? `<span class="session-diff-stat">${diffInfo.insertions ? `<span class="stat-ins">+${diffInfo.insertions}</span>` : ""}${diffInfo.deletions ? `<span class="stat-del">-${diffInfo.deletions}</span>` : ""}</span>`
      : "";

  const extraRow =
    branchChip || diffBadge
      ? `<div class="session-item-extra">${branchChip}${diffBadge}</div>`
      : "";

  btn.innerHTML = `
    <div class="session-item-top">
      <span class="session-item-title">${escapeHtml(s.title)}</span>
      <span class="session-item-top-right">${apr}</span>
    </div>
    <div class="session-item-meta">
      <span class="dot-state ${dotCls}"></span>
      <span>${escapeHtml(ownerPrefix)}${escapeHtml(s.driver)} · ${escapeHtml(stateTxt)}</span>
    </div>
    ${extraRow}
  `;
  return btn;
}

export function openNewSessionForNode(endpointId = null, preselectDriver = null) {
  const sel = el("new-node");
  if (sel && endpointId) sel.value = endpointId;
  populateDriverSelect(el("new-driver"), getPeerDrivers(sel ? sel.value : null), preselectDriver);
  syncNewModelAndEffort({ reset: true });
  updateNewWorkspaceHelpers();
  el("modal-new").showModal();
  setTimeout(() => el("new-title").focus(), 20);
}

export function renderSessionList() {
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
      if (g.is_local && g.sessions.length > 0 && hasRemoteOnline) {
        const drainBtn = document.createElement("button");
        drainBtn.type = "button";
        drainBtn.className = "group-action-btn";
        drainBtn.title = `Move all @${g.label} sessions to a remote server`;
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
      addBtn.title = `New session on @${g.label}`;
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
        empty.textContent = g.online ? "No active sessions" : "Machine offline";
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
          <span class="group-header-meta">${members.length} ${members.length === 1 ? "session" : "sessions"}</span>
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

export function renderActiveHeader() {
  const s = state.sessions.get(state.activeSessionId);
  if (!s) {
    renderEmptyState();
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
  const drvTag = el("active-driver-tag");
  drvTag.textContent = s.driver;
  const drvMeta = [
    s.driver,
    s.model,
    s.effort ? `${s.effort} effort` : null,
    s.permission_mode ? `review: ${formatPermissionModeLabel(s.permission_mode)}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  drvTag.title = drvMeta;

  const wsEl = el("active-workspace");
  wsEl.textContent = formatWorkspaceTail(s.workspace_path);
  wsEl.title = `${s.workspace_path}\nSession ID: ${s.session_id}`;

  const menuId = el("menu-session-id");
  if (menuId) menuId.textContent = `${s.session_id.slice(0, 12)}…`;

  const moveBtn = el("btn-move");
  if (moveBtn) {
    moveBtn.classList.toggle("hidden", state.peers.size <= 1);
  }

  const stopBtn = el("btn-interrupt");
  const isInterruptible = s.state === "running" || s.state === "waiting_approval";
  stopBtn.classList.toggle("hidden", !isInterruptible);

  hooks.updateComposerState();
  updateQuickChipsVisibility(s);
  hooks.updatePreviewButtonBadge();
}

export function mergeEvents(sessionId, incoming) {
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

export async function selectSession(sessionId) {
  state.activeSessionId = sessionId;
  state.changes.activeCommentKey = null;
  markSessionSeen(sessionId);
  hooks.clearComposerRoute();
  hooks.closeComposerPicker();
  renderSessionList();
  renderActiveHeader();
  hooks.renderThreadStrip();
  hooks.renderTimeline();
  hooks.renderApprovals();
  hooks.renderAttentionInbox();

  if (state.preview.open && state.workbenchTab === "changes") {
    hooks.refreshSessionChanges(sessionId);
  } else {
    hooks.refreshSessionChanges(sessionId, { silent: true });
  }
  if (state.preview.open && state.workbenchTab === "terminal") {
    if (state.terminalSessionId !== sessionId) {
      hooks.openWorkbenchDrawer("terminal");
    }
  } else if (state.terminalSessionId && state.terminalSessionId !== sessionId) {
    hooks.disconnectWorkbenchTerminal();
  }

  try {
    const existing = state.eventsBySession.get(sessionId) || [];
    const afterSeq = existing.length ? existing[existing.length - 1].seq : 0;
    const events = await api(`/api/sessions/${sessionId}/events?after_seq=${afterSeq}`);
    mergeEvents(sessionId, events);
    markSessionSeen(sessionId);
    await hooks.refreshApprovals(sessionId);
    if (state.activeSessionId !== sessionId) return;
    renderSessionList();
    hooks.renderThreadStrip();
    hooks.renderTimeline();
    hooks.renderApprovals();
    hooks.renderAttentionInbox();
    el("timeline").scrollTop = el("timeline").scrollHeight;
  } catch (err) {
    showToast(`Failed to load session: ${err.message}`);
  }
}

export async function spawnSession(payload) {
  const summary = await api("/api/sessions", {
    method: "POST",
    body: JSON.stringify(payload),
  });
  state.sessions.set(summary.session_id, summary);
  if (summary.workspace_path) recordRecentFolder(summary.workspace_path);
  await selectSession(summary.session_id);
}

export async function refreshPeers() {
  const peers = await api("/api/peers");
  state.peers.clear();
  for (const p of peers) {
    state.peers.set(p.endpoint_id, p);
  }
  renderPeers();
}

export function openRenameModal() {
  closeOverflowMenu();
  const s = state.sessions.get(state.activeSessionId);
  if (!s) return;
  const inp = el("rename-title-input");
  inp.value = s.title;
  el("modal-rename").showModal();
  setTimeout(() => {
    inp.focus();
    inp.select();
  }, 20);
}

export async function deleteActiveSession() {
  const sid = state.activeSessionId;
  if (!sid) return;
  const s = state.sessions.get(sid);
  try {
    await api(`/api/sessions/${sid}`, { method: "DELETE" });
    handleSessionDeleted(sid);
    showToast(`Deleted "${(s && s.title) || sid}"`);
  } catch (err) {
    showToast(`Delete failed: ${err.message}`);
  }
}

export function handleSessionDeleted(sessionId) {
  state.sessions.delete(sessionId);
  state.eventsBySession.delete(sessionId);
  state.approvalsBySession.delete(sessionId);
  if (state.terminalSessionId === sessionId) {
    hooks.disconnectWorkbenchTerminal();
  }
  if (state.activeSessionId === sessionId) {
    const remaining = Array.from(state.sessions.values()).sort(
      (a, b) => b.updated_at_ms - a.updated_at_ms
    );
    if (remaining.length > 0) {
      selectSession(remaining[0].session_id);
    } else {
      state.activeSessionId = null;
      renderSessionList();
      renderActiveHeader();
      hooks.renderAttentionInbox();
    }
  } else {
    renderSessionList();
    hooks.renderAttentionInbox();
  }
}

export function cycleSession(delta) {
  const list = Array.from(state.sessions.values()).sort(
    (a, b) => b.updated_at_ms - a.updated_at_ms
  );
  if (list.length === 0) return;
  const idx = list.findIndex((s) => s.session_id === state.activeSessionId);
  const nextIdx = idx === -1 ? 0 : (idx + delta + list.length) % list.length;
  selectSession(list[nextIdx].session_id);
}

// ── Move & Drain Preflight ──────────────────────────────────────────────────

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

export async function openDrainModal() {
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

export function wireSessionModals() {
  el("btn-new-session").onclick = () => openNewSessionForNode(null);
  el("btn-empty-new").onclick = () => openNewSessionForNode(null);
  el("btn-empty-demo").onclick = () =>
    spawnSession({
      title: "Demo Session",
      driver: "mock",
      workspace: { path: "." },
      initial_prompt: "Inspect the workspace and summarize what wisp can do",
    });

  // Composer-first empty canvas wiring
  const emptyNodeSel = el("empty-node");
  if (emptyNodeSel) {
    emptyNodeSel.onchange = () => {
      populateDriverSelect(el("empty-driver"), getPeerDrivers(emptyNodeSel.value));
    };
  }
  const emptyPromptInp = el("empty-prompt-input");
  if (emptyPromptInp) {
    emptyPromptInp.onkeydown = (e) => {
      if (e.isComposing) return;
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        el("form-empty-start")?.requestSubmit();
      }
    };
  }
  const emptyForm = el("form-empty-start");
  if (emptyForm) {
    emptyForm.onsubmit = async (e) => {
      e.preventDefault();
      const prompt = el("empty-prompt-input")?.value.trim() || "";
      const driver = el("empty-driver")?.value || "mock";
      const nodeId = el("empty-node")?.value || null;
      const wsPath = el("empty-workspace")?.value.trim() || ".";
      const isolate = Boolean(el("empty-worktree")?.checked);
      const title = prompt
        ? prompt.split("\n")[0].slice(0, 44).trim()
        : `${driver} session`;
      const btn = el("btn-empty-start");
      if (btn) btn.disabled = true;
      try {
        await spawnSession({
          node_id: nodeId,
          title,
          driver,
          workspace: { path: wsPath },
          initial_prompt: prompt || null,
          isolate_worktree: isolate,
        });
        if (el("empty-prompt-input")) el("empty-prompt-input").value = "";
      } catch (err) {
        showToast(err.message);
      } finally {
        if (btn) btn.disabled = false;
      }
    };
  }

  el("btn-new-manage-agents").onclick = () => {
    el("modal-new")?.close();
    hooks.openConnectModal("harnesses");
  };

  el("new-node").onchange = () => {
    populateDriverSelect(el("new-driver"), getPeerDrivers(el("new-node").value));
    syncNewModelAndEffort({ reset: true });
    updateNewWorkspaceHelpers();
  };
  el("new-driver").onchange = () => {
    updateNewDriverWarning();
    syncNewModelAndEffort({ reset: true });
  };
  el("new-model").onchange = () => {
    const isCustom = el("new-model").value === "__custom__";
    el("new-model-custom-field")?.classList.toggle("hidden", !isCustom);
    if (isCustom) {
      setTimeout(() => el("new-model-custom")?.focus(), 10);
    }
    const desc = getDriverDescriptor(el("new-node")?.value, el("new-driver")?.value);
    const prevEffort = el("new-effort")?.value || "";
    const effectiveModel = isCustom
      ? el("new-model-custom")?.value.trim() || ""
      : el("new-model").value;
    populateEffortSelect(
      el("new-effort"),
      el("new-effort-field"),
      desc,
      effectiveModel,
      prevEffort,
      { compact: false }
    );
  };
  el("new-workspace").oninput = () => updateNewWorkspaceHelpers();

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
      const model = readModalModelValue("new-model", "new-model-custom");
      const effort = el("new-effort")?.value.trim() || null;
      const permission_mode = el("new-permission")?.value.trim() || null;
      await spawnSession({
        node_id: el("new-node").value || null,
        title: el("new-title").value.trim() || null,
        driver: el("new-driver").value,
        model,
        effort,
        permission_mode,
        workspace: { path: el("new-workspace").value.trim() || "." },
        initial_prompt: el("new-prompt").value.trim() || null,
        isolate_worktree: isolate,
        branch,
      });
      el("new-title").value = "";
      el("new-prompt").value = "";
      if (el("new-model-custom")) el("new-model-custom").value = "";
      el("new-model-custom-field")?.classList.add("hidden");
      if (el("new-worktree")) el("new-worktree").checked = false;
      if (el("new-branch")) el("new-branch").value = "";
      el("new-branch-field")?.classList.add("hidden");
      el("modal-new").close();
    } catch (err) {
      showToast(err.message);
    }
  };

  // Rename session
  el("btn-rename-session").onclick = () => openRenameModal();
  el("form-rename").onsubmit = async (e) => {
    e.preventDefault();
    if (!state.activeSessionId) return;
    const title = el("rename-title-input").value.trim();
    if (!title) return;
    try {
      const updated = await api(`/api/sessions/${state.activeSessionId}`, {
        method: "PATCH",
        body: JSON.stringify({ title }),
      });
      state.sessions.set(updated.session_id, updated);
      el("modal-rename").close();
      renderSessionList();
      renderActiveHeader();
      showToast(`Renamed to "${updated.title}"`);
    } catch (err) {
      showToast(err.message);
    }
  };

  // Delete session (safe two-step inline confirm inside ··· menu)
  const delBtn = el("btn-delete-session");
  if (delBtn) {
    delBtn.onclick = async (e) => {
      e.stopPropagation();
      if (delBtn.dataset.armed !== "1") {
        delBtn.dataset.armed = "1";
        delBtn.querySelector("span").textContent = "Confirm Delete?";
        clearTimeout(delBtn._armTimer);
        delBtn._armTimer = setTimeout(resetDeleteMenuBtn, 3000);
        return;
      }
      closeOverflowMenu();
      await deleteActiveSession();
    };
  }

  // Share File modal
  el("btn-menu-share").onclick = () => {
    closeOverflowMenu();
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
      showToast(`Shared ${att.name}`);
    } catch (err) {
      showToast(err.message);
    }
  };

  // Stop / Pause / Copy ID
  el("btn-interrupt").onclick = async () => {
    if (!state.activeSessionId) return;
    try {
      await api(`/api/sessions/${state.activeSessionId}/interrupt`, { method: "POST" });
      showToast("Stopping response…");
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

  // Move Session modal
  el("btn-move").onclick = async () => {
    if (!state.activeSessionId) return;
    await refreshPeers().catch(() => {});
    const s = state.sessions.get(state.activeSessionId);
    const destinations = getSortedPeers().filter((p) => p.endpoint_id !== s.owner_node);
    if (destinations.length === 0) {
      showToast("Connect another machine first to move this session.", {
        label: "Connect",
        onClick: () => hooks.openConnectModal("nodes"),
      });
      return;
    }
    const sel = el("move-target");
    sel.innerHTML = "";
    for (const p of destinations) {
      const opt = document.createElement("option");
      opt.value = p.endpoint_id;
      const st = p.is_local ? "this computer" : p.online ? "online" : "offline";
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

  // Drain modal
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
      hooks.renderAttentionInbox();
      if (state.activeSessionId) renderActiveHeader();

      const movedCount = (report.moved || []).length;
      const failCount = (report.failed || []).length;
      if (failCount === 0) {
        showToast(
          `Moved ${movedCount} session${movedCount === 1 ? "" : "s"} to @${report.target_node_name}. Safe to close your laptop.`
        );
      } else {
        showToast(
          `Moved ${movedCount} session${movedCount === 1 ? "" : "s"}, ${failCount} failed.`
        );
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
    syncForkModelAndEffort({
      reset: false,
      model: s.model || "",
      effort: s.effort || "",
      permissionMode: s.permission_mode || "",
    });
    el("modal-fork").showModal();
  };

  el("fork-driver").onchange = () => syncForkModelAndEffort({ reset: true });
  el("fork-model").onchange = () => {
    const isCustom = el("fork-model").value === "__custom__";
    el("fork-model-custom-field")?.classList.toggle("hidden", !isCustom);
    if (isCustom) setTimeout(() => el("fork-model-custom")?.focus(), 10);
    const s = state.sessions.get(state.activeSessionId);
    const desc = getDriverDescriptor(s ? s.owner_node : null, el("fork-driver")?.value);
    const prevEffort = el("fork-effort")?.value || "";
    const effectiveModel = isCustom
      ? el("fork-model-custom")?.value.trim() || ""
      : el("fork-model").value;
    populateEffortSelect(
      el("fork-effort"),
      el("fork-effort-field"),
      desc,
      effectiveModel,
      prevEffort,
      { compact: false }
    );
  };

  el("form-fork").onsubmit = async (e) => {
    e.preventDefault();
    if (!state.activeSessionId) return;
    try {
      const model = readModalModelValue("fork-model", "fork-model-custom");
      const effort = el("fork-effort")?.value.trim() || null;
      const permission_mode = el("fork-permission")?.value.trim() || null;
      const forked = await api(`/api/sessions/${state.activeSessionId}/fork`, {
        method: "POST",
        body: JSON.stringify({
          title: el("fork-title").value.trim() || null,
          override_driver: el("fork-driver").value,
          model,
          effort,
          permission_mode,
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

  // Custom model modal (for live composer custom model entry)
  const customDlg = el("modal-custom-model");
  if (customDlg) {
    customDlg.addEventListener("close", () => {
      hooks.updateComposerState();
    });
  }
  const customForm = el("form-custom-model");
  if (customForm) {
    customForm.onsubmit = async (e) => {
      e.preventDefault();
      const val = el("custom-model-input")?.value.trim() || "";
      el("modal-custom-model")?.close();
      await updateActiveSessionConfig({ model: val || null });
    };
  }

  // Message another session modal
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
}
