// Workbench split-pane: Changes (diff/commit/revert/pull), Terminal (PTY), Preview (HTTP+WS).
import {
  api,
  applyLayoutClasses,
  copyText,
  el,
  escapeHtml,
  formatBytes,
  formatWorkspaceTail,
  isLocalhostOrigin,
  isMobileViewport,
  isNarrowDesktop,
  setSidebarCollapsed,
  showToast,
  state,
} from "./state.js";
import { renderDiffLinesHtml } from "./markdown.js";
import { collectSessionPorts } from "./timeline.js";
import { createTerminalController } from "./terminal.js";

let workbenchTerm = null;

function ensureWorkbenchTerminal() {
  if (workbenchTerm) return workbenchTerm;
  workbenchTerm = createTerminalController({
    screenEl: el("term-screen"),
    statusDotEl: el("term-status-dot"),
    inputEl: el("term-line-input"),
    clearOnOpen: true,
    defaultCols: 90,
    defaultRows: 26,
  });
  return workbenchTerm;
}

export function disconnectWorkbenchTerminal() {
  if (workbenchTerm) workbenchTerm.disconnect();
  state.terminalSessionId = null;
}

export function connectWorkbenchTerminal(sessionId) {
  if (!sessionId) return;
  const term = ensureWorkbenchTerminal();
  const s = state.sessions.get(sessionId);
  const label = el("term-title-label");
  if (label && s) {
    label.textContent = `@${s.owner_name || "local"} · ${formatWorkspaceTail(s.workspace_path)}`;
    label.title = s.workspace_path;
  }
  state.terminalSessionId = sessionId;
  term.connect(
    ({ proto, host, cols, rows }) =>
      `${proto}//${host}/ws/terminal/${encodeURIComponent(sessionId)}?cols=${cols}&rows=${rows}`,
    `\x1b[90mConnecting shell on @${(s && s.owner_name) || "local"}…\x1b[0m\n`
  );
}

// ── Tunnels & Badges ────────────────────────────────────────────────────────

export async function refreshTunnels() {
  try {
    const list = await api("/api/tunnels");
    state.tunnels = Array.isArray(list) ? list : [];
    updatePreviewButtonBadge();
  } catch {
    // non-fatal
  }
}

export function updatePreviewButtonBadge() {
  const btn = el("btn-preview");
  if (!btn || !state.activeSessionId) return;
  const ports = collectSessionPorts(state.activeSessionId);
  btn.textContent = ports.length > 0 ? `Preview (${ports.length})` : "Preview";
  btn.classList.toggle("is-active", state.preview.open && state.workbenchTab === "preview");
  renderPreviewDetectedChips(ports);
}

export function updateChangesButtonBadge() {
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

export function syncWorkbenchUI() {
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

  el("panel-changes")?.classList.toggle("hidden", tab !== "changes");
  el("panel-terminal")?.classList.toggle("hidden", tab !== "terminal");
  el("panel-preview")?.classList.toggle("hidden", tab !== "preview");

  el("btn-changes")?.classList.toggle("is-active", isOpen && tab === "changes");
  el("btn-terminal")?.classList.toggle("is-active", isOpen && tab === "terminal");
  el("btn-preview")?.classList.toggle("is-active", isOpen && tab === "preview");

  // Hide Direct TCP switch on non-localhost origins (e.g. phones over LAN/Tailscale)
  const modeSwitch = el("preview-mode-switch");
  if (modeSwitch) {
    const local = isLocalhostOrigin();
    modeSwitch.classList.toggle("hidden", !local);
    if (!local && state.preview.mode === "direct") {
      state.preview.mode = "proxy";
    }
  }

  applyLayoutClasses();
}

export function openWorkbenchDrawer(tab) {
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
    const term = ensureWorkbenchTerminal();
    if (state.terminalSessionId !== state.activeSessionId || !term.isConnected()) {
      connectWorkbenchTerminal(state.activeSessionId);
    }
    setTimeout(() => term.focus(), 40);
  } else if (tab === "preview") {
    const active = state.sessions.get(state.activeSessionId);
    if (!state.preview.tunnel || (active && state.preview.nodeId !== active.owner_node)) {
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

export function toggleWorkbenchTab(tab) {
  if (!state.activeSessionId) return;
  if (state.preview.open && state.workbenchTab === tab) {
    closeRemotePreview();
  } else {
    openWorkbenchDrawer(tab);
  }
}

// ── Git Changes Panel (Safe Revert, Explicit Commit Scope, Confirmed Pull) ──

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
  const matched = sections.filter((sec) => sec.includes(needleB) || sec.includes(needleA));
  return matched.length > 0 ? matched.join("\n") : fullDiff;
}

function updateCommitScopeUI(files) {
  const scopeBtn = el("btn-commit-scope");
  const commitBtn = el("btn-commit-submit");
  const commitInput = el("commit-message-input");
  const hasSelected = Boolean(state.changes.selectedFile);
  if (!hasSelected) {
    state.changes.commitScope = "all";
  }
  const onlyOne = hasSelected && state.changes.commitScope === "selected";
  if (scopeBtn) {
    scopeBtn.classList.toggle("hidden", !hasSelected || files.length <= 1);
    scopeBtn.textContent = onlyOne ? "1 file" : `All ${files.length}`;
  }
  if (commitBtn) {
    commitBtn.textContent =
      files.length === 0
        ? "Commit"
        : onlyOne
          ? "Commit 1 file"
          : `Commit all ${files.length}`;
  }
  if (commitInput) {
    commitInput.placeholder = onlyOne
      ? `Commit message for ${state.changes.selectedFile}…`
      : `Commit message for all ${files.length} changed file${files.length === 1 ? "" : "s"}…`;
  }
}

export function renderChangesPanel() {
  const data = state.changes.data;
  const active = state.sessions.get(state.activeSessionId);
  const branchEl = el("changes-branch-pill");
  const headEl = el("changes-head-pill");
  const pullBtn = el("btn-changes-pull");
  const pullBar = el("form-pull-confirm");
  const filesEl = el("changes-files");
  const diffPre = el("changes-diff-pre");
  const commitInput = el("commit-message-input");
  const commitBtn = el("btn-commit-submit");

  updateChangesButtonBadge();

  if (!filesEl || !diffPre) return;

  if (state.changes.loading && !data) {
    filesEl.innerHTML = `<div class="changes-empty">Inspecting git status…</div>`;
    diffPre.textContent = "";
    return;
  }

  if (!data || !data.is_git) {
    if (branchEl) branchEl.textContent = "not git";
    if (headEl) headEl.textContent = active ? formatWorkspaceTail(active.workspace_path) : "";
    if (pullBtn) pullBtn.classList.add("hidden");
    if (pullBar) pullBar.classList.add("hidden");
    filesEl.innerHTML = `<div class="changes-empty">This workspace is not a git repository.</div>`;
    diffPre.textContent = "";
    if (commitInput) commitInput.disabled = true;
    if (commitBtn) commitBtn.disabled = true;
    updateCommitScopeUI([]);
    return;
  }

  const branchLabel = data.branch || "HEAD";
  const headShort = data.head_commit ? data.head_commit.slice(0, 8) : "unborn";
  const aheadBehind = data.ahead || data.behind ? ` ↑${data.ahead} ↓${data.behind}` : "";
  if (branchEl) branchEl.textContent = `⎇ ${branchLabel}`;
  if (headEl) headEl.textContent = `${headShort}${aheadBehind}`;

  const files = Array.isArray(data.files) ? data.files : [];
  const isRemote = Boolean(active && state.info && active.owner_node !== state.info.node_id);
  const isWorktree = Boolean(
    active &&
      (String(active.workspace_path || "").includes("worktree") ||
        String(active.workspace_path || "").includes(".wisp"))
  );
  const canPull = files.length > 0 && (isRemote || isWorktree);
  if (pullBtn) pullBtn.classList.toggle("hidden", !canPull);
  if (pullBar && !canPull) pullBar.classList.add("hidden");

  if (commitInput) commitInput.disabled = files.length === 0;
  if (commitBtn) commitBtn.disabled = files.length === 0;

  filesEl.innerHTML = "";
  if (files.length === 0) {
    filesEl.innerHTML = `<div class="changes-empty">Working tree clean — no uncommitted changes.</div>`;
    diffPre.textContent = "(Working tree clean)";
    updateCommitScopeUI([]);
    return;
  }

  if (state.changes.selectedFile && !files.some((f) => f.path === state.changes.selectedFile)) {
    state.changes.selectedFile = null;
  }

  updateCommitScopeUI(files);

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
    state.changes.commitScope = "all";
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

    // Safe two-step inline Revert -> Confirm? (auto-resets after 3 seconds)
    const revBtn = document.createElement("button");
    revBtn.type = "button";
    revBtn.className = "btn btn-danger-ghost btn-xs";
    revBtn.textContent = "Revert";
    revBtn.title = `Discard changes to ${f.path}`;
    revBtn.onclick = async (e) => {
      e.stopPropagation();
      if (revBtn.dataset.armed !== "1") {
        revBtn.dataset.armed = "1";
        revBtn.textContent = "Confirm?";
        revBtn.className = "btn btn-danger btn-xs";
        clearTimeout(revBtn._armTimer);
        revBtn._armTimer = setTimeout(() => {
          revBtn.dataset.armed = "0";
          revBtn.textContent = "Revert";
          revBtn.className = "btn btn-danger-ghost btn-xs";
        }, 3000);
        return;
      }
      clearTimeout(revBtn._armTimer);
      revBtn.disabled = true;
      revBtn.textContent = "Reverting…";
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

export async function refreshSessionChanges(sessionId, { silent = false } = {}) {
  if (!sessionId) return;
  if (!silent) {
    state.changes.loading = true;
    if (state.changes.sessionId !== sessionId) {
      state.changes.data = null;
      state.changes.selectedFile = null;
      state.changes.commitScope = "all";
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
  const paths =
    state.changes.selectedFile && state.changes.commitScope === "selected"
      ? [state.changes.selectedFile]
      : [];
  const btn = el("btn-commit-submit");
  if (btn) btn.disabled = true;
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
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function pullSessionChangesBack(targetPath) {
  const sid = state.activeSessionId;
  if (!sid) return;
  const applyBtn = el("btn-pull-apply");
  const prev = applyBtn ? applyBtn.textContent : "";
  if (applyBtn) {
    applyBtn.disabled = true;
    applyBtn.textContent = "Pulling…";
  }
  try {
    const res = await api(`/api/sessions/${sid}/pull-back`, {
      method: "POST",
      body: JSON.stringify({ target_path: targetPath || null }),
    });
    el("form-pull-confirm")?.classList.add("hidden");
    showToast(
      `Pulled ${res.files_changed} file(s) (${formatBytes(res.patch_bytes)}) → ${formatWorkspaceTail(res.applied_to)}`
    );
  } catch (err) {
    showToast(`Pull failed: ${err.message}`);
  } finally {
    if (applyBtn) {
      applyBtn.disabled = false;
      applyBtn.textContent = prev;
    }
  }
}

// ── Remote Port Preview ─────────────────────────────────────────────────────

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
  el("link-preview-tab")?.classList.add("hidden");
}

function showPreviewIframe(url) {
  const ph = el("preview-placeholder");
  const frame = el("preview-iframe");
  if (ph) ph.classList.add("hidden");
  if (frame) {
    frame.classList.remove("hidden");
    frame.src = url;
  }
  const tabLink = el("link-preview-tab");
  if (tabLink) {
    tabLink.href = url;
    tabLink.classList.remove("hidden");
  }
}

export function applyPreviewModeUrl() {
  const tun = state.preview.tunnel;
  if (!isLocalhostOrigin() && state.preview.mode === "direct") {
    state.preview.mode = "proxy";
  }
  document.querySelectorAll("[data-preview-mode]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.previewMode === state.preview.mode);
  });
  if (!tun) return;
  const cleanSub = (state.preview.subpath || "/").replace(/^\/+/, "");
  const targetUrl =
    state.preview.mode === "direct"
      ? `${tun.local_url}/${cleanSub}`
      : `${tun.preview_path}${cleanSub}`;
  const statusEl = el("preview-tunnel-status");
  if (statusEl) {
    const modeTag = state.preview.mode === "direct" ? "Direct" : "Proxy";
    statusEl.innerHTML = `● ${modeTag} → @${escapeHtml(tun.node_name)}:${tun.remote_port}`;
  }
  showPreviewIframe(targetUrl);
}

export async function openRemotePreview(nodeId, nodeName, port, subpath = "/") {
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
    el("preview-tunnel-controls")?.classList.add("hidden");
    showPreviewPlaceholder(
      `Preview @${resolvedNodeName}`,
      `Enter a port running on <code>@${escapeHtml(resolvedNodeName)}</code> or pick a common dev port below.`
    );
    el("preview-port-input")?.focus();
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
    el("preview-tunnel-controls")?.classList.remove("hidden");
    applyPreviewModeUrl();
    refreshTunnels();
  } catch (err) {
    state.preview.tunnel = null;
    el("preview-tunnel-controls")?.classList.add("hidden");
    statusEl.textContent = `Connection error: ${err.message}`;
    showPreviewPlaceholder(
      "Could not connect to preview",
      `${escapeHtml(err.message)}. Make sure a dev server is listening on port <code>${targetPort}</code> on <code>@${escapeHtml(resolvedNodeName)}</code>.`
    );
    showToast(`Could not open preview: ${err.message}`);
  }
}

export function closeRemotePreview() {
  state.preview.open = false;
  state.mobileShowPreview = false;
  // Preserve active terminal PTY when hiding the drawer so shells aren't killed unexpectedly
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
    el("preview-tunnel-controls")?.classList.add("hidden");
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

export function wireWorkbenchEvents() {
  el("btn-changes").onclick = () => toggleWorkbenchTab("changes");
  el("btn-terminal").onclick = () => toggleWorkbenchTab("terminal");
  el("btn-preview").onclick = () => toggleWorkbenchTab("preview");

  document.querySelectorAll("[data-wb-tab]").forEach((btn) => {
    btn.onclick = () => openWorkbenchDrawer(btn.dataset.wbTab);
  });

  el("btn-changes-refresh").onclick = () => {
    if (state.activeSessionId) refreshSessionChanges(state.activeSessionId);
  };

  el("btn-changes-pull").onclick = () => {
    const bar = el("form-pull-confirm");
    const inp = el("pull-target-input");
    if (!bar) return;
    const opening = bar.classList.contains("hidden");
    bar.classList.toggle("hidden", !opening);
    if (opening && inp) {
      if (!inp.value.trim()) {
        inp.value = (state.info && state.info.cwd) || ".";
      }
      inp.focus();
      inp.select();
    }
  };
  el("btn-pull-cancel").onclick = () => el("form-pull-confirm")?.classList.add("hidden");
  el("form-pull-confirm").onsubmit = async (e) => {
    e.preventDefault();
    const target = el("pull-target-input")?.value.trim() || null;
    await pullSessionChangesBack(target);
  };

  el("btn-commit-scope").onclick = () => {
    state.changes.commitScope = state.changes.commitScope === "selected" ? "all" : "selected";
    const files = (state.changes.data && state.changes.data.files) || [];
    updateCommitScopeUI(files);
  };

  el("form-commit").onsubmit = async (e) => {
    e.preventDefault();
    const msg = el("commit-message-input").value.trim();
    if (!msg) return;
    await commitWorkspaceChanges(msg);
  };

  // Workbench Terminal form & buttons
  el("form-term-line").onsubmit = (e) => {
    e.preventDefault();
    const inp = el("term-line-input");
    const cmd = inp.value;
    inp.value = "";
    const term = ensureWorkbenchTerminal();
    if (!term.isConnected() && state.activeSessionId) {
      connectWorkbenchTerminal(state.activeSessionId);
      setTimeout(() => term.send(`${cmd}\r`), 350);
    } else {
      term.send(`${cmd}\r`);
    }
  };
  el("btn-term-ctrlc").onclick = () => ensureWorkbenchTerminal().send("\x03");
  el("btn-term-clear").onclick = () => ensureWorkbenchTerminal().clear();
  el("btn-term-reconnect").onclick = () => {
    if (state.activeSessionId) connectWorkbenchTerminal(state.activeSessionId);
  };

  // Preview controls
  document.querySelectorAll("[data-preview-mode]").forEach((btn) => {
    btn.onclick = () => {
      state.preview.mode = btn.dataset.previewMode;
      applyPreviewModeUrl();
    };
  });

  document.querySelectorAll("[data-quick-port]").forEach((btn) => {
    btn.onclick = () => {
      const port = Number(btn.dataset.quickPort);
      const active = state.sessions.get(state.activeSessionId);
      openRemotePreview(
        state.preview.nodeId || (active && active.owner_node),
        state.preview.nodeName || (active && active.owner_name),
        port,
        "/"
      );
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
      copyText(state.preview.tunnel.local_url, `Copied ${state.preview.tunnel.local_url}`);
    }
  };
  el("btn-stop-tunnel").onclick = () => stopActiveTunnel();
}
