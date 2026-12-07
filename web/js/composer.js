// Composer: Custom accessible pickers, mobile bottom sheet, /slash, @session & @file fuzzy completion, diff comment & image chips.
import {
  api,
  el,
  escapeHtml,
  formatBytes,
  formatEffortLabel,
  formatModelDisplay,
  formatPermissionModeDesc,
  formatPermissionModeLabel,
  formatStateLabel,
  fuzzyScore,
  getDriverDescriptor,
  getEffortOptionsFor,
  getPeerDrivers,
  getPermissionModesFor,
  getSortedPeers,
  hooks,
  isMobileViewport,
  isTouchPrimary,
  pickDefaultDriverForNode,
  showToast,
  state,
} from "./state.js";

const SLASH_COMMANDS = [
  { cmd: "/model", desc: "Switch active session model", usage: "/model [id]" },
  { cmd: "/effort", desc: "Switch reasoning effort level", usage: "/effort [level]" },
  { cmd: "/mode", desc: "Switch review / permission mode", usage: "/mode [ask|auto|plan]" },
  { cmd: "/diff", desc: "Toggle Changes diff viewer", usage: "/diff" },
  { cmd: "/new", desc: "Start a new session", usage: "/new" },
  { cmd: "/rename", desc: "Rename this session", usage: "/rename [title]" },
  { cmd: "/fork", desc: "Fork this conversation", usage: "/fork" },
  { cmd: "/pause", desc: "Pause (hibernate) this session", usage: "/pause" },
  { cmd: "/stop", desc: "Stop the running response", usage: "/stop" },
  { cmd: "/help", desc: "Show keyboard shortcuts", usage: "/help" },
];

// ── Custom Accessible Composer Pickers (Model / Effort / Review Mode) ────────

function getPickerSpec(kind) {
  const s = state.sessions.get(state.activeSessionId);
  if (!s) return null;
  const desc = getDriverDescriptor(s.owner_node, s.driver);

  if (kind === "model") {
    const models = (desc && Array.isArray(desc.models) && desc.models) || [];
    const defaultModel = models.find((m) => m.is_default) || null;
    const chosen = (s.model || "").trim();
    const items = [
      {
        value: "",
        label: defaultModel ? `Default (${defaultModel.label})` : "Default",
        desc: "Use agent's configured default model",
        active: !chosen,
      },
      ...models.map((m) => ({
        value: m.id,
        label: m.label,
        desc: m.description || m.id,
        active: chosen === m.id,
      })),
    ];
    if (chosen && !models.some((m) => m.id === chosen)) {
      items.push({ value: chosen, label: chosen, desc: "Custom model", active: true });
    }
    if (!desc || desc.supports_custom_model !== false) {
      items.push({
        value: "__custom__",
        label: "Custom model ID…",
        desc: "Enter any alias or provider/model ID",
        active: false,
      });
    }
    return { title: `Model · ${s.driver}`, items, buttonId: "btn-composer-model" };
  }

  if (kind === "effort") {
    const { levels, defaultEffort } = getEffortOptionsFor(desc, s.model || "");
    const chosen = (s.effort || "").trim();
    if (levels.length === 0 && !chosen) return null;
    const list = [...levels];
    if (chosen && !list.includes(chosen)) list.push(chosen);
    const items = [
      {
        value: "",
        label: defaultEffort ? `Default (${formatEffortLabel(defaultEffort)})` : "Default",
        desc: "Default reasoning depth",
        active: !chosen,
      },
      ...list.map((lv) => ({
        value: lv,
        label: formatEffortLabel(lv),
        desc: lv,
        active: chosen === lv,
      })),
    ];
    return { title: "Reasoning Effort", items, buttonId: "btn-composer-effort" };
  }

  if (kind === "permission") {
    const modes = getPermissionModesFor(desc);
    const chosen = (s.permission_mode || "").trim();
    if (modes.length === 0 && !chosen) return null;
    const list = [...modes];
    if (chosen && !list.includes(chosen)) list.push(chosen);
    const items = [
      {
        value: "",
        label: "Default",
        desc: "Follow agent's local config",
        active: !chosen,
        tone: null,
      },
      ...list.map((m) => ({
        value: m,
        label: formatPermissionModeLabel(m),
        desc: formatPermissionModeDesc(m),
        active: chosen === m,
        tone: m === "bypass" ? "danger" : m === "auto" ? "auto" : null,
      })),
    ];
    return { title: "Review Mode", items, buttonId: "btn-composer-permission" };
  }

  return null;
}

async function applyComposerPickerValue(kind, val) {
  const s = state.sessions.get(state.activeSessionId);
  if (!s) return;
  closeComposerPicker();
  if (kind === "model") {
    if (val === "__custom__") {
      const inp = el("custom-model-input");
      if (inp) inp.value = s.model || "";
      el("modal-custom-model")?.showModal();
      setTimeout(() => {
        inp?.focus();
        inp?.select();
      }, 20);
      return;
    }
    await hooks.updateActiveSessionConfig({ model: val || null });
  } else if (kind === "effort") {
    await hooks.updateActiveSessionConfig({ effort: val || null });
  } else if (kind === "permission") {
    await hooks.updateActiveSessionConfig({ permission_mode: val || null });
  }
}

export function closeComposerPicker() {
  state.composerPicker.open = false;
  state.composerPicker.kind = null;
  state.composerPicker.items = [];
  el("composer-picker-popover")?.classList.add("hidden");
  ["btn-composer-model", "btn-composer-effort", "btn-composer-permission"].forEach((id) => {
    const b = el(id);
    if (b) {
      b.setAttribute("aria-expanded", "false");
      b.classList.remove("is-open");
    }
  });
}

function renderComposerPickerList() {
  const listEl = el("composer-picker-list");
  if (!listEl) return;
  listEl.innerHTML = "";
  let selectedBtn = null;
  state.composerPicker.items.forEach((item, idx) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.role = "option";
    const isSel = idx === state.composerPicker.selectedIdx;
    btn.className = `picker-option ${isSel ? "selected" : ""} ${item.active ? "is-current" : ""} ${item.tone ? `tone-${item.tone}` : ""}`;
    btn.setAttribute("aria-selected", String(item.active));
    if (isSel) selectedBtn = btn;
    btn.innerHTML = `
      <span class="picker-option-check" aria-hidden="true">${item.active ? "✓" : ""}</span>
      <span class="picker-option-body">
        <span class="picker-option-label">${escapeHtml(item.label)}</span>
        ${item.desc ? `<span class="picker-option-desc">${escapeHtml(item.desc)}</span>` : ""}
      </span>
    `;
    btn.onclick = () => applyComposerPickerValue(state.composerPicker.kind, item.value);
    listEl.appendChild(btn);
  });
  if (selectedBtn) selectedBtn.scrollIntoView({ block: "nearest" });
}

export function openComposerPicker(kind) {
  if (!state.activeSessionId) return;
  if (isMobileViewport()) {
    openMobileConfigSheet();
    return;
  }
  if (state.composerPicker.open && state.composerPicker.kind === kind) {
    closeComposerPicker();
    return;
  }
  const spec = getPickerSpec(kind);
  if (!spec || spec.items.length === 0) {
    showToast(`No configurable ${kind} options for this agent.`);
    return;
  }
  closeMentionPopover();
  state.composerPicker.open = true;
  state.composerPicker.kind = kind;
  state.composerPicker.items = spec.items;
  const activeIdx = spec.items.findIndex((i) => i.active);
  state.composerPicker.selectedIdx = activeIdx >= 0 ? activeIdx : 0;

  const pop = el("composer-picker-popover");
  const titleEl = el("composer-picker-title");
  if (titleEl) titleEl.textContent = spec.title;
  renderComposerPickerList();
  if (pop) pop.classList.remove("hidden");

  ["btn-composer-model", "btn-composer-effort", "btn-composer-permission"].forEach((id) => {
    const b = el(id);
    if (b) {
      const open = id === spec.buttonId;
      b.setAttribute("aria-expanded", String(open));
      b.classList.toggle("is-open", open);
    }
  });
}

// ── Mobile Bottom Sheet for Model / Effort / Review Mode ────────────────────

export function openMobileConfigSheet() {
  const body = el("mobile-config-body");
  const dlg = el("modal-mobile-config");
  const s = state.sessions.get(state.activeSessionId);
  if (!body || !dlg || !s) return;
  body.innerHTML = "";

  const sections = [
    { kind: "model", label: "Model" },
    { kind: "effort", label: "Reasoning Effort" },
    { kind: "permission", label: "Review Mode" },
  ];

  for (const sec of sections) {
    const spec = getPickerSpec(sec.kind);
    if (!spec || spec.items.length === 0) continue;
    const wrap = document.createElement("div");
    wrap.className = "sheet-section";
    wrap.innerHTML = `<div class="sheet-section-title">${escapeHtml(sec.label)}</div>`;
    const grid = document.createElement("div");
    grid.className = "sheet-options";
    for (const item of spec.items) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `sheet-option ${item.active ? "active" : ""} ${item.tone ? `tone-${item.tone}` : ""}`;
      btn.innerHTML = `
        <span class="sheet-option-main">
          <span class="sheet-option-label">${escapeHtml(item.label)}</span>
          ${item.desc ? `<span class="sheet-option-desc">${escapeHtml(item.desc)}</span>` : ""}
        </span>
        <span class="sheet-option-check">${item.active ? "✓" : ""}</span>
      `;
      btn.onclick = async () => {
        if (item.value === "__custom__") dlg.close();
        await applyComposerPickerValue(sec.kind, item.value);
        if (dlg.open) openMobileConfigSheet();
      };
      grid.appendChild(btn);
    }
    wrap.appendChild(grid);
    body.appendChild(wrap);
  }

  if (!dlg.open) dlg.showModal();
}

// ── Review Comment & Clipboard Image Chips ──────────────────────────────────

export function renderComposerChips() {
  const wrap = el("composer-chips");
  if (!wrap) return;
  const total = state.composerComments.length + state.composerImages.length;
  if (total === 0) {
    wrap.classList.add("hidden");
    wrap.innerHTML = "";
    return;
  }
  wrap.classList.remove("hidden");
  wrap.innerHTML = "";

  for (const c of state.composerComments) {
    const chip = document.createElement("div");
    chip.className = "composer-chip composer-chip-comment";
    const shortFile = c.file.split("/").pop() || c.file;
    chip.innerHTML = `
      <span class="composer-chip-loc">${escapeHtml(shortFile)}:${c.line}</span>
      <span class="composer-chip-note truncate" title="${escapeHtml(c.note)}">"${escapeHtml(c.note)}"</span>
      <button type="button" class="composer-chip-rm" aria-label="Remove comment">✕</button>
    `;
    chip.querySelector(".composer-chip-rm").onclick = () => {
      state.composerComments = state.composerComments.filter((x) => x.id !== c.id);
      renderComposerChips();
      if (state.preview.open && state.workbenchTab === "changes") {
        hooks.refreshSessionChanges(state.activeSessionId, { silent: true });
      }
    };
    wrap.appendChild(chip);
  }

  for (const img of state.composerImages) {
    const chip = document.createElement("div");
    chip.className = "composer-chip composer-chip-image";
    chip.innerHTML = `
      <img class="composer-chip-thumb" src="${img.dataUrl}" alt="${escapeHtml(img.name)}" />
      <span class="composer-chip-note truncate">${escapeHtml(img.name)} · ${formatBytes(img.bytes)}</span>
      <button type="button" class="composer-chip-rm" aria-label="Remove image">✕</button>
    `;
    chip.querySelector(".composer-chip-rm").onclick = () => {
      state.composerImages = state.composerImages.filter((x) => x.id !== img.id);
      renderComposerChips();
    };
    wrap.appendChild(chip);
  }
}

function serializeChipsIntoPrompt(rawText) {
  const parts = [];
  if (state.composerComments.length > 0) {
    const lines = state.composerComments.map((c) => {
      const ctx = c.snippet ? ` (\`${c.snippet}\`)` : "";
      return `- ${c.file}:${c.line}${ctx}: ${c.note}`;
    });
    parts.push(`Review comments:\n${lines.join("\n")}`);
  }
  if (state.composerImages.length > 0) {
    const imgs = state.composerImages.map(
      (i) =>
        `[Pasted image: ${i.name}${i.width ? ` ${i.width}x${i.height}` : ""}, ${formatBytes(i.bytes)}]`
    );
    parts.push(imgs.join("\n"));
  }
  if (rawText) parts.push(rawText);
  return parts.join("\n\n").trim();
}

// ── Composer State & Config Pills ───────────────────────────────────────────

export function updateComposerState() {
  const s = state.sessions.get(state.activeSessionId);
  const modeSwitch = el("mode-switch");
  const movedNotice = el("composer-moved-notice");
  const input = el("prompt-input");
  const sendBtn = el("btn-send");

  const isRunning = Boolean(s && s.state === "running");
  const isMoved = Boolean(s && s.state === "moved");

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
    const drvName = s ? (s.driver === "mock" ? "demo" : s.driver) : "agent";
    if (isMobileViewport() || isTouchPrimary()) {
      input.placeholder = `Message ${drvName}…`;
    } else {
      input.placeholder = `Ask ${drvName}, / command, or @file / @session…`;
    }
  }
  if (sendBtn && !state.sendingPrompt) {
    sendBtn.disabled = isMoved && !state.routeTarget;
  }

  // Update desktop custom pills + mobile unified pill
  const cfgWrap = el("composer-config-controls");
  const mobPill = el("btn-mobile-config-pill");
  const mobLbl = el("lbl-mobile-config");
  const modelBtn = el("btn-composer-model");
  const effortBtn = el("btn-composer-effort");
  const permBtn = el("btn-composer-permission");

  const showCfg = Boolean(s && !isMoved && !state.routeTarget);
  if (cfgWrap) cfgWrap.classList.toggle("hidden", !showCfg);
  if (mobPill) mobPill.classList.toggle("hidden", !showCfg);

  if (showCfg && s) {
    const desc = getDriverDescriptor(s.owner_node, s.driver);
    const modelDisp = s.model
      ? formatModelDisplay(desc, s.model)
      : (() => {
          const defM = desc && Array.isArray(desc.models) && desc.models.find((m) => m.is_default);
          return defM ? defM.label : "Default";
        })();
    if (el("lbl-composer-model")) el("lbl-composer-model").textContent = modelDisp;
    if (modelBtn) modelBtn.title = `Model: ${modelDisp} (⌘⇧M)`;

    const { levels } = getEffortOptionsFor(desc, s.model || "");
    const hasEffort = levels.length > 0 || Boolean(s.effort);
    if (effortBtn) {
      effortBtn.classList.toggle("hidden", !hasEffort);
      const effLabel = s.effort ? formatEffortLabel(s.effort) : "Default";
      if (el("lbl-composer-effort")) el("lbl-composer-effort").textContent = `Effort: ${effLabel}`;
      effortBtn.title = `Reasoning effort: ${effLabel} (⌘⇧E)`;
    }

    const modes = getPermissionModesFor(desc);
    const hasPerm = modes.length > 0 || Boolean(s.permission_mode);
    const permVal = (s.permission_mode || "").trim();
    const permLabel = permVal ? formatPermissionModeLabel(permVal) : "Default";
    if (permBtn) {
      permBtn.classList.toggle("hidden", !hasPerm);
      permBtn.classList.toggle("is-danger", permVal === "bypass");
      permBtn.classList.toggle("is-auto", permVal === "auto");
      if (el("lbl-composer-permission")) {
        el("lbl-composer-permission").textContent = `Review: ${permLabel}`;
      }
      permBtn.title = `Review mode: ${permLabel} (⌘⇧A)`;
    }

    if (mobLbl && mobPill) {
      const shortModel = modelDisp.replace(/^Claude\s+/i, "");
      const compactParts = [shortModel];
      if (hasEffort && s.effort) compactParts.push(formatEffortLabel(s.effort));
      if (hasPerm) compactParts.push(permLabel);
      mobLbl.textContent = compactParts.join(" · ");
      mobPill.classList.toggle("is-danger", permVal === "bypass");
      mobPill.classList.toggle("is-auto", permVal === "auto");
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

// ── Unified /slash, @session & @file Autocomplete Popover ───────────────────

async function fetchWorkspaceFilesForActive(query = "") {
  const sid = state.activeSessionId;
  if (!sid) return [];
  const cached = state.workspaceFilesCache.get(sid);
  const now = Date.now();
  if (cached && now - cached.ts < 15_000 && cached.files.length > 0) {
    if (!query) return cached.files.slice(0, 14);
    return cached.files
      .map((f) => ({ f, score: fuzzyScore(f, query) }))
      .filter((x) => x.score !== null)
      .sort((a, b) => a.score - b.score || a.f.length - b.f.length)
      .slice(0, 12)
      .map((x) => x.f);
  }
  try {
    const res = await api(`/api/sessions/${sid}/files?q=${encodeURIComponent(query)}`);
    const files = (res && Array.isArray(res.files) && res.files) || [];
    if (!query && !res.truncated) {
      state.workspaceFilesCache.set(sid, { ts: now, files });
    }
    return files.slice(0, 14);
  } catch {
    return [];
  }
}

function buildSessionMentionCandidates(query) {
  const out = [];
  const sessions = Array.from(state.sessions.values()).sort(
    (a, b) => b.updated_at_ms - a.updated_at_ms
  );
  for (const s of sessions) {
    const owner = s.owner_name || "local";
    const hay = `@${owner} ${owner}/${s.title} ${s.title} ${s.driver} ${s.session_id}`;
    const score = fuzzyScore(hay, query);
    if (score !== null) {
      out.push({
        type: "session",
        score,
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
    const hay = `@${p.label} ${p.label} spawn new`;
    const score = fuzzyScore(hay, query);
    if (score !== null) {
      out.push({
        type: "spawn",
        score: score + 5,
        endpointId: p.endpoint_id,
        nodeLabel: p.label,
        online: p.is_local || p.online,
      });
    }
  }

  return out.sort((a, b) => a.score - b.score).slice(0, 8);
}

function buildSlashCandidates(query) {
  const q = query.trim().toLowerCase();
  return SLASH_COMMANDS.filter(
    (c) => !q || c.cmd.includes(q) || c.desc.toLowerCase().includes(q)
  ).map((c) => ({
    type: "slash",
    cmd: c.cmd,
    desc: c.desc,
    usage: c.usage,
  }));
}

function renderMentionPopover() {
  const pop = el("mention-popover");
  const list = el("mention-list");
  const titleEl = el("mention-popover-title");
  if (!state.mention.open || state.mention.items.length === 0) {
    pop?.classList.add("hidden");
    return;
  }
  pop.classList.remove("hidden");
  if (titleEl) {
    titleEl.textContent =
      state.mention.mode === "slash"
        ? "Slash Commands"
        : state.mention.mode === "file"
          ? "Workspace Files"
          : "Sessions, Machines & Files";
  }
  list.innerHTML = "";

  let selectedEl = null;
  state.mention.items.forEach((item, idx) => {
    const btn = document.createElement("button");
    btn.type = "button";
    const isSel = idx === state.mention.selectedIdx;
    btn.className = `mention-item ${isSel ? "selected" : ""}`;
    if (isSel) selectedEl = btn;

    if (item.type === "slash") {
      btn.innerHTML = `
        <span class="mention-item-main">
          <span class="mention-slash-tag">${escapeHtml(item.cmd)}</span>
          <span class="mention-item-label">${escapeHtml(item.desc)}</span>
        </span>
        <span class="mention-item-meta">${escapeHtml(item.usage)}</span>
      `;
    } else if (item.type === "file") {
      const parts = item.path.split("/");
      const base = parts.pop() || item.path;
      const dir = parts.join("/");
      btn.innerHTML = `
        <span class="mention-item-main">
          <span class="mention-file-glyph" aria-hidden="true">📄</span>
          <span class="mention-item-label">${escapeHtml(base)}</span>
          ${dir ? `<span class="mention-item-meta truncate">${escapeHtml(dir)}</span>` : ""}
        </span>
        <span class="mention-item-meta">file</span>
      `;
    } else if (item.type === "session") {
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

async function executeSlashCommand(raw) {
  const trimmed = raw.trim();
  const spaceIdx = trimmed.indexOf(" ");
  const cmd = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
  const arg = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();

  switch (cmd) {
    case "/model":
      if (arg) {
        await hooks.updateActiveSessionConfig({
          model: arg.toLowerCase() === "default" ? null : arg,
        });
      } else {
        openComposerPicker("model");
      }
      return true;
    case "/effort":
      if (arg) {
        await hooks.updateActiveSessionConfig({
          effort: arg.toLowerCase() === "default" ? null : arg.toLowerCase(),
        });
      } else {
        openComposerPicker("effort");
      }
      return true;
    case "/mode":
    case "/review":
      if (arg) {
        await hooks.updateActiveSessionConfig({
          permission_mode: arg.toLowerCase() === "default" ? null : arg.toLowerCase(),
        });
      } else {
        openComposerPicker("permission");
      }
      return true;
    case "/diff":
    case "/changes":
      hooks.toggleWorkbenchTab("changes");
      return true;
    case "/new":
      hooks.openNewSessionForNode(null);
      return true;
    case "/rename":
      if (arg && state.activeSessionId) {
        const updated = await api(`/api/sessions/${state.activeSessionId}`, {
          method: "PATCH",
          body: JSON.stringify({ title: arg }),
        });
        state.sessions.set(updated.session_id, updated);
        hooks.renderSessionList();
        hooks.renderActiveHeader();
        showToast(`Renamed to "${updated.title}"`);
      } else {
        hooks.openRenameModal();
      }
      return true;
    case "/fork":
      el("btn-fork")?.click();
      return true;
    case "/pause":
    case "/hibernate":
      el("btn-hibernate")?.click();
      return true;
    case "/stop":
    case "/interrupt":
      el("btn-interrupt")?.click();
      return true;
    case "/help":
      hooks.openShortcutsModal();
      return true;
    default:
      showToast(`Unknown command ${cmd} — type / to see available commands`);
      return true;
  }
}

function applyMentionItem(item) {
  const input = el("prompt-input");
  if (!input) return;

  if (item.type === "slash") {
    closeMentionPopover();
    if (["/diff", "/new", "/fork", "/pause", "/stop", "/help"].includes(item.cmd)) {
      input.value = "";
      autoGrowComposer();
      executeSlashCommand(item.cmd);
    } else if (["/model", "/effort", "/mode"].includes(item.cmd)) {
      input.value = "";
      autoGrowComposer();
      executeSlashCommand(item.cmd);
    } else {
      input.value = `${item.cmd} `;
      autoGrowComposer();
      input.focus();
    }
    return;
  }

  if (item.type === "file") {
    const val = input.value;
    const before = val.slice(0, state.mention.tokenStart);
    const after = val.slice(state.mention.tokenEnd);
    const inserted = `@${item.path} `;
    input.value = `${before}${inserted}${after}`;
    const pos = before.length + inserted.length;
    input.setSelectionRange(pos, pos);
    closeMentionPopover();
    autoGrowComposer();
    input.focus();
    return;
  }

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

let fileFetchSeq = 0;

function updateMentionFromInput() {
  const input = el("prompt-input");
  if (!input) return;
  const val = input.value;
  const caret = typeof input.selectionStart === "number" ? input.selectionStart : val.length;
  const beforeCaret = val.slice(0, caret);

  // 1. Slash command at col 0
  const slashMatch = beforeCaret.match(/^\/([^\s]*)$/);
  if (slashMatch) {
    closeComposerPicker();
    const items = buildSlashCandidates(slashMatch[0]);
    state.mention.mode = "slash";
    state.mention.tokenStart = 0;
    state.mention.tokenEnd = caret;
    state.mention.items = items;
    state.mention.selectedIdx = 0;
    state.mention.open = items.length > 0;
    renderMentionPopover();
    return;
  }

  // 2. @ trigger anywhere (start of line OR after whitespace)
  const atMatch = beforeCaret.match(/(^|\s)@([^\s]*)$/);
  if (!atMatch) {
    closeMentionPopover();
    return;
  }

  closeComposerPicker();
  const prefixWs = atMatch[1] || "";
  const tokenStart = beforeCaret.length - atMatch[0].length + prefixWs.length;
  const query = atMatch[2] || "";
  const atColZero = tokenStart === 0;

  state.mention.tokenStart = tokenStart;
  state.mention.tokenEnd = caret;
  state.mention.mode = atColZero ? "mention" : "file";

  const immediateItems = atColZero ? buildSessionMentionCandidates(query) : [];
  state.mention.items = immediateItems;
  state.mention.selectedIdx = 0;
  state.mention.open = immediateItems.length > 0;
  renderMentionPopover();

  // Fetch matching workspace files asynchronously (works both mid-sentence and at col 0!)
  const reqId = ++fileFetchSeq;
  fetchWorkspaceFilesForActive(query).then((files) => {
    if (reqId !== fileFetchSeq) return;
    // Re-verify caret still matches
    const curVal = el("prompt-input")?.value || "";
    if (!curVal.slice(0, caret).endsWith(`@${query}`)) return;
    const fileItems = files.slice(0, atColZero ? 6 : 12).map((p) => ({ type: "file", path: p }));
    const merged = atColZero ? [...immediateItems, ...fileItems] : fileItems;
    state.mention.items = merged;
    if (state.mention.selectedIdx >= merged.length) state.mention.selectedIdx = 0;
    state.mention.open = merged.length > 0;
    renderMentionPopover();
  });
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
  const minH = isMobileViewport() ? 38 : 44;
  ta.style.height = `${Math.min(180, Math.max(minH, ta.scrollHeight))}px`;
}

function handleClipboardImagePaste(e) {
  const items = e.clipboardData && e.clipboardData.items;
  if (!items) return;
  for (const item of items) {
    if (item.kind === "file" && item.type && item.type.startsWith("image/")) {
      const file = item.getAsFile();
      if (!file) continue;
      e.preventDefault();
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = String(reader.result || "");
        const img = new Image();
        img.onload = () => {
          state.composerImages.push({
            id: `img_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            name: file.name || `screenshot.${(file.type.split("/")[1] || "png").replace("jpeg", "jpg")}`,
            dataUrl,
            width: img.naturalWidth,
            height: img.naturalHeight,
            bytes: file.size || 0,
          });
          renderComposerChips();
        };
        img.onerror = () => {
          state.composerImages.push({
            id: `img_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            name: file.name || "pasted-image.png",
            dataUrl,
            width: 0,
            height: 0,
            bytes: file.size || 0,
          });
          renderComposerChips();
        };
        img.src = dataUrl;
      };
      reader.readAsDataURL(file);
      return;
    }
  }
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
    const pos = input.selectionStart ?? input.value.length;
    const before = input.value.slice(0, pos);
    const after = input.value.slice(pos);
    const needsSpace = before.length > 0 && !/\s$/.test(before);
    const insert = needsSpace ? " @" : "@";
    input.value = `${before}${insert}${after}`;
    const nextPos = before.length + insert.length;
    input.focus();
    input.setSelectionRange(nextPos, nextPos);
    autoGrowComposer();
    updateMentionFromInput();
  };

  // Custom composer picker buttons
  el("btn-composer-model")?.addEventListener("click", (e) => {
    e.stopPropagation();
    openComposerPicker("model");
  });
  el("btn-composer-effort")?.addEventListener("click", (e) => {
    e.stopPropagation();
    openComposerPicker("effort");
  });
  el("btn-composer-permission")?.addEventListener("click", (e) => {
    e.stopPropagation();
    openComposerPicker("permission");
  });
  el("btn-mobile-config-pill")?.addEventListener("click", () => openMobileConfigSheet());

  // Close custom picker popover on outside click
  document.addEventListener("click", (e) => {
    if (!state.composerPicker.open) return;
    const pop = el("composer-picker-popover");
    const controls = el("composer-config-controls");
    if (pop && !pop.contains(e.target) && (!controls || !controls.contains(e.target))) {
      closeComposerPicker();
    }
  });

  // Keyboard navigation while custom picker popover is open
  document.addEventListener("keydown", (e) => {
    if (!state.composerPicker.open) return;
    const len = state.composerPicker.items.length;
    if (e.key === "Escape") {
      e.preventDefault();
      closeComposerPicker();
    } else if (e.key === "ArrowDown" && len > 0) {
      e.preventDefault();
      state.composerPicker.selectedIdx = (state.composerPicker.selectedIdx + 1) % len;
      renderComposerPickerList();
    } else if (e.key === "ArrowUp" && len > 0) {
      e.preventDefault();
      state.composerPicker.selectedIdx = (state.composerPicker.selectedIdx - 1 + len) % len;
      renderComposerPickerList();
    } else if (e.key === "Enter" && len > 0) {
      e.preventDefault();
      const item = state.composerPicker.items[state.composerPicker.selectedIdx];
      if (item) applyComposerPickerValue(state.composerPicker.kind, item.value);
    }
  });

  document.querySelectorAll(".chip[data-prompt]").forEach((chip) => {
    chip.onclick = () => {
      el("prompt-input").value = chip.dataset.prompt;
      autoGrowComposer();
      el("composer").requestSubmit();
    };
  });

  const promptInput = el("prompt-input");
  promptInput.oninput = () => {
    autoGrowComposer();
    updateMentionFromInput();
  };
  promptInput.addEventListener("paste", handleClipboardImagePaste);

  promptInput.onkeydown = (e) => {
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
    closeComposerPicker();
    const sid = state.activeSessionId;
    const input = el("prompt-input");
    const sendBtn = el("btn-send");
    const rawText = input.value.trim();

    // Handle slash commands locally before sending to agent
    if (!state.routeTarget && rawText.startsWith("/")) {
      input.value = "";
      autoGrowComposer();
      await executeSlashCommand(rawText);
      return;
    }

    const fullPayloadText = serializeChipsIntoPrompt(rawText);
    if (!fullPayloadText) return;

    const prevBtnText = sendBtn ? sendBtn.textContent : "Send";
    state.sendingPrompt = true;
    if (sendBtn) {
      sendBtn.disabled = true;
      sendBtn.textContent = "Sending…";
    }

    try {
      if (state.routeTarget) {
        const target = state.routeTarget;
        const kind = state.routeKind;
        const attachWorkspace = el("route-attach-ws") ? el("route-attach-ws").checked : false;
        await dispatchToTarget(target, fullPayloadText, { kind, attachWorkspace });
        input.value = "";
        state.composerComments = [];
        state.composerImages = [];
        renderComposerChips();
        autoGrowComposer();
        clearComposerRoute();
        return;
      }

      const parsed = resolveInlineAtAddress(rawText);
      if (parsed) {
        await dispatchToTarget(parsed.target, serializeChipsIntoPrompt(parsed.body), {
          kind: "direct",
        });
        input.value = "";
        state.composerComments = [];
        state.composerImages = [];
        renderComposerChips();
        autoGrowComposer();
        return;
      }

      if (!sid) return;
      await api(`/api/sessions/${sid}/prompt`, {
        method: "POST",
        body: JSON.stringify({ text: fullPayloadText, mode: state.promptMode }),
      });
      input.value = "";
      state.composerComments = [];
      state.composerImages = [];
      renderComposerChips();
      autoGrowComposer();
      if (state.preview.open && state.workbenchTab === "changes") {
        hooks.refreshSessionChanges(sid, { silent: true });
      }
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
