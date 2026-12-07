// Workbench split-pane: Studio Diff v2 (Unified/Split, Wrap, Scopes, Inline Comments, Commit/Push/PR/Pull), Terminal (PTY), Preview (HTTP+WS).
import {
  api,
  applyLayoutClasses,
  copyText,
  el,
  escapeHtml,
  formatBytes,
  formatWorkspaceTail,
  hooks,
  isLocalhostOrigin,
  isMobileViewport,
  isNarrowDesktop,
  setSidebarCollapsed,
  showToast,
  state,
} from "./state.js";
import { parseUnifiedDiff } from "./markdown.js";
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

export function openFileInChanges(filePath) {
  if (!state.activeSessionId) return;
  state.changes.selectedFile = filePath || null;
  if (filePath) {
    state.changes.collapsedFiles.delete(filePath);
  }
  openWorkbenchDrawer("changes");
}

// ── Git Changes Panel (Studio Diff v2: Scopes, Split/Unified, Wrap, Inline Comments, Push/PR) ──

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

function buildSplitRows(hunkLines) {
  const rows = [];
  let i = 0;
  while (i < hunkLines.length) {
    const ln = hunkLines[i];
    if (ln.type === "del" || ln.type === "add") {
      const dels = [];
      const adds = [];
      while (i < hunkLines.length && hunkLines[i].type === "del") {
        dels.push(hunkLines[i++]);
      }
      while (i < hunkLines.length && hunkLines[i].type === "add") {
        adds.push(hunkLines[i++]);
      }
      const n = Math.max(dels.length, adds.length);
      for (let k = 0; k < n; k++) {
        rows.push({ left: dels[k] || null, right: adds[k] || null });
      }
    } else {
      rows.push({ left: ln, right: ln });
      i++;
    }
  }
  return rows;
}

function attachInlineDiffComment({ file, line, side, snippet, note }) {
  const cleanNote = String(note || "").trim();
  if (!cleanNote) return;
  const id = `cmt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  state.composerComments.push({
    id,
    file,
    line,
    side: side || "new",
    snippet: String(snippet || "").trim().slice(0, 100),
    note: cleanNote,
  });
  state.changes.activeCommentKey = null;
  hooks.renderComposerChips();
  renderChangesPanel();
  showToast(`Added comment on ${file}:${line}`);
}

function createInlineCommentEditor(file, lineNum, side, snippet) {
  const form = document.createElement("form");
  form.className = "sdiff-comment-editor";
  form.innerHTML = `
    <div class="sdiff-comment-head">
      <span class="mono-subtle">Comment on <strong>${escapeHtml(file)}:${lineNum}</strong></span>
    </div>
    <input
      type="text"
      class="sdiff-comment-input"
      placeholder="Leave a review note to attach to your next prompt…"
      aria-label="Review comment"
      required
    />
    <div class="sdiff-comment-actions">
      <button type="button" class="btn btn-ghost btn-xs btn-cmt-cancel">Cancel</button>
      <button type="submit" class="btn btn-primary btn-xs">Attach Chip</button>
    </div>
  `;
  const inp = form.querySelector(".sdiff-comment-input");
  const cancelBtn = form.querySelector(".btn-cmt-cancel");
  if (cancelBtn) {
    cancelBtn.onclick = () => {
      state.changes.activeCommentKey = null;
      renderChangesPanel();
    };
  }
  if (inp) {
    inp.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        state.changes.activeCommentKey = null;
        renderChangesPanel();
      }
    });
    setTimeout(() => inp.focus(), 10);
  }
  form.onsubmit = (e) => {
    e.preventDefault();
    attachInlineDiffComment({
      file,
      line: lineNum,
      side,
      snippet,
      note: inp ? inp.value : "",
    });
  };
  return form;
}

function renderStudioDiffFiles(container, parsedFiles, metaFilesByPath, isBranchScope) {
  container.innerHTML = "";
  const isSplit = state.changes.viewMode === "split";
  const wrap = state.changes.wrap;
  container.classList.toggle("is-wrap", wrap);
  container.classList.toggle("is-split", isSplit);

  if (parsedFiles.length === 0) {
    container.innerHTML = `<div class="changes-empty">(Binary or empty diff)</div>`;
    return;
  }

  const commentedLines = new Map();
  for (const c of state.composerComments) {
    const key = `${c.file}:${c.line}`;
    if (!commentedLines.has(key)) commentedLines.set(key, []);
    commentedLines.get(key).push(c);
  }

  for (const pf of parsedFiles) {
    const meta = metaFilesByPath.get(pf.path) || null;
    const status = (meta && meta.status) || pf.status || "modified";
    const ins = meta ? meta.insertions : pf.insertions;
    const del = meta ? meta.deletions : pf.deletions;
    const collapsed = state.changes.collapsedFiles.has(pf.path);

    const card = document.createElement("div");
    card.className = `sdiff-file ${collapsed ? "collapsed" : ""}`;

    const header = document.createElement("div");
    header.className = "sdiff-file-header";
    const glyph = statusGlyph(status);
    header.innerHTML = `
      <button type="button" class="sdiff-file-toggle" aria-expanded="${!collapsed}">
        <span class="sdiff-chevron">${collapsed ? "▸" : "▾"}</span>
        <span class="change-status-tag change-status-${escapeHtml(status)}">${glyph}</span>
        <span class="sdiff-file-path truncate" title="${escapeHtml(pf.path)}">${escapeHtml(pf.path)}</span>
      </button>
      <span class="sdiff-file-actions">
        <span class="change-stats">
          ${ins > 0 ? `<span class="stat-ins">+${ins}</span>` : ""}
          ${del > 0 ? `<span class="stat-del">-${del}</span>` : ""}
        </span>
      </span>
    `;

    header.querySelector(".sdiff-file-toggle").onclick = () => {
      if (state.changes.collapsedFiles.has(pf.path)) {
        state.changes.collapsedFiles.delete(pf.path);
      } else {
        state.changes.collapsedFiles.add(pf.path);
      }
      renderChangesPanel();
    };

    if (!isBranchScope) {
      const revBtn = document.createElement("button");
      revBtn.type = "button";
      revBtn.className = "btn btn-danger-ghost btn-xs";
      revBtn.textContent = "Revert";
      revBtn.title = `Discard changes to ${pf.path}`;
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
        await revertWorkspaceFile(pf.path);
      };
      header.querySelector(".sdiff-file-actions").appendChild(revBtn);
    }

    card.appendChild(header);

    if (!collapsed) {
      const body = document.createElement("div");
      body.className = "sdiff-file-body";
      if (pf.binary) {
        body.innerHTML = `<div class="sdiff-meta-row">Binary file changed</div>`;
      } else if (pf.hunks.length === 0) {
        body.innerHTML = `<div class="sdiff-meta-row">(No textual changes)</div>`;
      } else {
        for (const h of pf.hunks) {
          if (h.header) {
            const hunkEl = document.createElement("div");
            hunkEl.className = "sdiff-hunk-bar";
            hunkEl.textContent = h.context ? `${h.header.split("@@")[1] ? `@@${h.header.split("@@")[1]}@@ ` : ""}${h.context}` : h.header;
            body.appendChild(hunkEl);
          }

          if (isSplit) {
            const splitRows = buildSplitRows(h.lines);
            for (const pair of splitRows) {
              const rowEl = document.createElement("div");
              rowEl.className = "sdiff-split-row";

              const makeCell = (ln, side) => {
                if (!ln) {
                  return `<div class="sdiff-split-cell sdiff-cell-empty"><span class="sdiff-ln"></span><span class="sdiff-code"></span></div>`;
                }
                const cls =
                  ln.type === "add"
                    ? "sdiff-add"
                    : ln.type === "del"
                      ? "sdiff-del"
                      : ln.type === "meta"
                        ? "sdiff-meta"
                        : "sdiff-ctx";
                const num = side === "old" ? ln.oldLine : ln.newLine;
                const sign = ln.type === "add" ? "+" : ln.type === "del" ? "−" : " ";
                return `<div class="sdiff-split-cell ${cls}" data-side="${side}" data-line="${num || ""}">
                  <span class="sdiff-ln">${num ?? ""}</span>
                  <span class="sdiff-sign">${sign}</span>
                  <span class="sdiff-code">${escapeHtml(ln.content || " ")}</span>
                </div>`;
              };

              const targetLn = pair.right || pair.left;
              const cLine = targetLn ? (targetLn.newLine ?? targetLn.oldLine) : null;
              const cKey = cLine ? `${pf.path}:${cLine}` : null;
              rowEl.innerHTML = makeCell(pair.left, "old") + makeCell(pair.right, "new");

              if (cLine) {
                const addBtn = document.createElement("button");
                addBtn.type = "button";
                addBtn.className = "sdiff-cmt-btn";
                addBtn.title = `Add review comment on ${pf.path}:${cLine}`;
                addBtn.textContent = "+";
                addBtn.onclick = () => {
                  state.changes.activeCommentKey =
                    state.changes.activeCommentKey === cKey ? null : cKey;
                  renderChangesPanel();
                };
                rowEl.appendChild(addBtn);
              }
              body.appendChild(rowEl);

              if (cKey && commentedLines.has(cKey)) {
                for (const c of commentedLines.get(cKey)) {
                  const noteEl = document.createElement("div");
                  noteEl.className = "sdiff-existing-comment";
                  noteEl.innerHTML = `<span class="mono-subtle">✎ ${escapeHtml(c.file)}:${c.line}</span> <span>${escapeHtml(c.note)}</span>`;
                  body.appendChild(noteEl);
                }
              }
              if (cKey && state.changes.activeCommentKey === cKey && targetLn) {
                body.appendChild(
                  createInlineCommentEditor(
                    pf.path,
                    cLine,
                    targetLn.newLine ? "new" : "old",
                    targetLn.content
                  )
                );
              }
            }
          } else {
            for (const ln of h.lines) {
              const cls =
                ln.type === "add"
                  ? "sdiff-add"
                  : ln.type === "del"
                    ? "sdiff-del"
                    : ln.type === "meta"
                      ? "sdiff-meta"
                      : "sdiff-ctx";
              const sign = ln.type === "add" ? "+" : ln.type === "del" ? "−" : " ";
              const lineNum = ln.newLine ?? ln.oldLine;
              const cKey = lineNum ? `${pf.path}:${lineNum}` : null;
              const hasComment = cKey && commentedLines.has(cKey);

              const rowEl = document.createElement("div");
              rowEl.className = `sdiff-row ${cls}${hasComment ? " has-comment" : ""}`;
              rowEl.innerHTML = `
                <span class="sdiff-gutter">
                  <span class="sdiff-ln">${ln.oldLine ?? ""}</span>
                  <span class="sdiff-ln">${ln.newLine ?? ""}</span>
                </span>
                <span class="sdiff-sign">${sign}</span>
                <span class="sdiff-code">${escapeHtml(ln.content || " ")}</span>
              `;

              if (lineNum && ln.type !== "meta") {
                const addBtn = document.createElement("button");
                addBtn.type = "button";
                addBtn.className = "sdiff-cmt-btn";
                addBtn.title = `Comment on ${pf.path}:${lineNum}`;
                addBtn.textContent = "+";
                addBtn.onclick = (e) => {
                  e.stopPropagation();
                  state.changes.activeCommentKey =
                    state.changes.activeCommentKey === cKey ? null : cKey;
                  renderChangesPanel();
                };
                rowEl.appendChild(addBtn);
              }

              body.appendChild(rowEl);

              if (hasComment) {
                for (const c of commentedLines.get(cKey)) {
                  const noteEl = document.createElement("div");
                  noteEl.className = "sdiff-existing-comment";
                  noteEl.innerHTML = `<span class="mono-subtle">✎ ${escapeHtml(c.file)}:${c.line}</span> <span>${escapeHtml(c.note)}</span>`;
                  body.appendChild(noteEl);
                }
              }

              if (cKey && state.changes.activeCommentKey === cKey) {
                body.appendChild(
                  createInlineCommentEditor(
                    pf.path,
                    lineNum,
                    ln.newLine ? "new" : "old",
                    ln.content
                  )
                );
              }
            }
          }
        }
      }
      card.appendChild(body);
    }

    container.appendChild(card);
  }
}

function updateCommitScopeUI(files) {
  const scopeBtn = el("btn-commit-scope");
  const commitBtn = el("btn-commit-submit");
  const commitInput = el("commit-message-input");
  const isBranch = state.changes.scope === "branch";
  const hasSelected = Boolean(state.changes.selectedFile);
  if (!hasSelected) {
    state.changes.commitScope = "all";
  }
  const onlyOne = hasSelected && state.changes.commitScope === "selected";
  if (scopeBtn) {
    scopeBtn.classList.toggle("hidden", isBranch || !hasSelected || files.length <= 1);
    scopeBtn.textContent = onlyOne ? "1 file" : `All ${files.length}`;
  }
  if (commitBtn) {
    commitBtn.textContent =
      isBranch || files.length === 0
        ? "Commit"
        : onlyOne
          ? "Commit 1 file"
          : `Commit all ${files.length}`;
  }
  if (commitInput) {
    commitInput.placeholder = isBranch
      ? "Switch to Uncommitted scope to commit working changes…"
      : onlyOne
        ? `Commit message for ${state.changes.selectedFile}…`
        : `Commit message for all ${files.length} changed file${files.length === 1 ? "" : "s"}…`;
  }
}

export function renderChangesPanel() {
  const data = state.changes.data;
  const active = state.sessions.get(state.activeSessionId);
  const branchEl = el("changes-branch-pill");
  const headEl = el("changes-head-pill");
  const baseBadge = el("changes-base-badge");
  const pullBtn = el("btn-changes-pull");
  const pullBar = el("form-pull-confirm");
  const filesEl = el("changes-files");
  const diffView = el("changes-diff-view");
  const commitInput = el("commit-message-input");
  const commitBtn = el("btn-commit-submit");
  const pushBtn = el("btn-changes-push");
  const prBtn = el("btn-changes-pr");
  const reviewBtn = el("btn-changes-review");
  const isBranchScope = state.changes.scope === "branch";

  // Sync scope/mode/wrap toggles
  document.querySelectorAll("[data-diff-scope]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.diffScope === state.changes.scope);
  });
  document.querySelectorAll("[data-diff-mode]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.diffMode === state.changes.viewMode);
  });
  const wrapBtn = el("btn-diff-wrap");
  if (wrapBtn) wrapBtn.classList.toggle("is-active", state.changes.wrap);

  updateChangesButtonBadge();

  if (!filesEl || !diffView) return;

  if (state.changes.loading && !data) {
    filesEl.innerHTML = `<div class="changes-empty">Inspecting git status…</div>`;
    diffView.innerHTML = "";
    return;
  }

  if (!data || !data.is_git) {
    if (branchEl) branchEl.textContent = "not git";
    if (headEl) headEl.textContent = active ? formatWorkspaceTail(active.workspace_path) : "";
    if (baseBadge) baseBadge.classList.add("hidden");
    if (pullBtn) pullBtn.classList.add("hidden");
    if (pullBar) pullBar.classList.add("hidden");
    filesEl.innerHTML = `<div class="changes-empty">This workspace is not a git repository.</div>`;
    diffView.innerHTML = "";
    if (commitInput) commitInput.disabled = true;
    if (commitBtn) commitBtn.disabled = true;
    if (pushBtn) pushBtn.disabled = true;
    if (prBtn) prBtn.disabled = true;
    if (reviewBtn) reviewBtn.disabled = true;
    updateCommitScopeUI([]);
    return;
  }

  const branchLabel = data.branch || "HEAD";
  const headShort = data.head_commit ? data.head_commit.slice(0, 8) : "unborn";
  const aheadBehind = data.ahead || data.behind ? ` ↑${data.ahead} ↓${data.behind}` : "";
  if (branchEl) branchEl.textContent = `⎇ ${branchLabel}`;
  if (headEl) headEl.textContent = `${headShort}${aheadBehind}`;
  if (baseBadge) {
    if (isBranchScope && data.base_ref) {
      baseBadge.textContent = `vs ${data.base_ref}`;
      baseBadge.classList.remove("hidden");
    } else {
      baseBadge.classList.add("hidden");
    }
  }

  const files = Array.isArray(data.files) ? data.files : [];
  const isRemote = Boolean(active && state.info && active.owner_node !== state.info.node_id);
  const isWorktree = Boolean(
    active &&
      (String(active.workspace_path || "").includes("worktree") ||
        String(active.workspace_path || "").includes(".wisp"))
  );
  const canPull = !isBranchScope && files.length > 0 && (isRemote || isWorktree);
  if (pullBtn) pullBtn.classList.toggle("hidden", !canPull);
  if (pullBar && !canPull) pullBar.classList.add("hidden");

  if (commitInput) commitInput.disabled = isBranchScope || files.length === 0;
  if (commitBtn) commitBtn.disabled = isBranchScope || files.length === 0;
  if (pushBtn) pushBtn.disabled = false;
  if (prBtn) prBtn.disabled = false;
  if (reviewBtn) reviewBtn.disabled = files.length === 0;

  filesEl.innerHTML = "";
  if (files.length === 0) {
    filesEl.innerHTML = `<div class="changes-empty">${
      isBranchScope
        ? `No differences on branch ${escapeHtml(branchLabel)}${data.base_ref ? ` vs ${escapeHtml(data.base_ref)}` : ""}.`
        : "Working tree clean — switch to Branch to review committed changes."
    }</div>`;
    diffView.innerHTML = `<div class="changes-empty mono-subtle">${isBranchScope ? "Branch matches base" : "Working tree clean"}</div>`;
    updateCommitScopeUI([]);
    return;
  }

  if (state.changes.selectedFile && !files.some((f) => f.path === state.changes.selectedFile)) {
    state.changes.selectedFile = null;
  }

  updateCommitScopeUI(files);

  const allRow = document.createElement("div");
  allRow.className = `change-file-row ${state.changes.selectedFile === null ? "active" : ""}`;
  const totalIns = files.reduce((acc, f) => acc + Number(f.insertions || 0), 0);
  const totalDel = files.reduce((acc, f) => acc + Number(f.deletions || 0), 0);
  allRow.innerHTML = `
    <span class="change-file-left">
      <span class="change-status-tag change-status-renamed">*</span>
      <span class="change-file-path">All changed files (${files.length})</span>
    </span>
    <span class="change-file-right">
      <span class="change-stats">
        ${totalIns ? `<span class="stat-ins">+${totalIns}</span>` : ""}
        ${totalDel ? `<span class="stat-del">-${totalDel}</span>` : ""}
      </span>
    </span>
  `;
  allRow.onclick = () => {
    state.changes.selectedFile = null;
    state.changes.commitScope = "all";
    renderChangesPanel();
  };
  filesEl.appendChild(allRow);

  const metaFilesByPath = new Map();
  for (const f of files) {
    metaFilesByPath.set(f.path, f);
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
    row.onclick = () => {
      state.changes.selectedFile = f.path;
      state.changes.collapsedFiles.delete(f.path);
      renderChangesPanel();
    };
    filesEl.appendChild(row);
  }

  let parsed = parseUnifiedDiff(data.diff);
  if (state.changes.selectedFile) {
    const target = state.changes.selectedFile;
    const filtered = parsed.filter((pf) => pf.path === target || pf.oldPath === target);
    if (filtered.length > 0) parsed = filtered;
  }

  renderStudioDiffFiles(diffView, parsed, metaFilesByPath, isBranchScope);
}

export async function refreshSessionChanges(sessionId, { silent = false } = {}) {
  if (!sessionId) return;
  const scope = state.changes.scope || "working";
  if (!silent) {
    state.changes.loading = true;
    if (state.changes.sessionId !== sessionId) {
      state.changes.data = null;
      state.changes.selectedFile = null;
      state.changes.commitScope = "all";
      state.changes.activeCommentKey = null;
    }
    state.changes.sessionId = sessionId;
    renderChangesPanel();
  }
  try {
    const data = await api(
      `/api/sessions/${sessionId}/diff?scope=${encodeURIComponent(scope)}`
    );
    if (data && data.is_git) {
      const files = Array.isArray(data.files) ? data.files : [];
      const insertions = files.reduce((a, f) => a + Number(f.insertions || 0), 0);
      const deletions = files.reduce((a, f) => a + Number(f.deletions || 0), 0);
      state.diffSummaryBySession.set(sessionId, {
        branch: data.branch || null,
        insertions,
        deletions,
        fileCount: files.length,
      });
      hooks.renderSessionList();
    }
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

export async function pushActiveBranch() {
  const sid = state.activeSessionId;
  if (!sid) return;
  const btn = el("btn-changes-push");
  const prev = btn ? btn.textContent : "↑ Push";
  if (btn) {
    btn.disabled = true;
    btn.textContent = "Pushing…";
  }
  try {
    const res = await api(`/api/sessions/${sid}/push`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    showToast(res.summary || `Pushed ${res.branch || "branch"} → ${res.remote}`);
    await refreshSessionChanges(sid, { silent: true });
  } catch (err) {
    showToast(`Push failed: ${err.message}`);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = prev;
    }
  }
}

export function openPrModal() {
  if (!state.activeSessionId) return;
  const s = state.sessions.get(state.activeSessionId);
  const titleInp = el("pr-title-input");
  const bodyInp = el("pr-body-input");
  const draftChk = el("pr-draft-input");
  if (titleInp && s && !titleInp.value.trim()) {
    titleInp.value = s.title;
  }
  if (bodyInp && !bodyInp.value.trim()) {
    const files = (state.changes.data && state.changes.data.files) || [];
    if (files.length > 0) {
      bodyInp.value = `Changes:\n${files.slice(0, 10).map((f) => `- \`${f.path}\` (+${f.insertions} -${f.deletions})`).join("\n")}`;
    }
  }
  if (draftChk) draftChk.checked = false;
  el("modal-pr")?.showModal();
  setTimeout(() => {
    titleInp?.focus();
    titleInp?.select();
  }, 20);
}

export function reviewDiffWithAgent() {
  if (!state.activeSessionId) return;
  const data = state.changes.data;
  const files = (data && Array.isArray(data.files) && data.files) || [];
  const scopeLabel =
    state.changes.scope === "branch"
      ? `the branch diff${data && data.base_ref ? ` against ${data.base_ref}` : ""}`
      : "the uncommitted workspace changes";
  const fileList = files
    .slice(0, 12)
    .map((f) => `- ${f.path} (+${f.insertions} -${f.deletions})`)
    .join("\n");
  const prompt =
    `Please review ${scopeLabel} for bugs, edge cases, regressions, and missing tests.` +
    (fileList ? `\n\nChanged files:\n${fileList}` : "");
  const input = el("prompt-input");
  if (input) {
    input.value = prompt;
    input.focus();
    input.dispatchEvent(new Event("input"));
    showToast("Review prompt ready — press Enter to send");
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

  document.querySelectorAll("[data-diff-scope]").forEach((btn) => {
    btn.onclick = () => {
      const next = btn.dataset.diffScope;
      if (state.changes.scope === next) return;
      state.changes.scope = next;
      state.changes.selectedFile = null;
      state.changes.activeCommentKey = null;
      if (state.activeSessionId) refreshSessionChanges(state.activeSessionId);
    };
  });

  document.querySelectorAll("[data-diff-mode]").forEach((btn) => {
    btn.onclick = () => {
      state.changes.viewMode = btn.dataset.diffMode;
      localStorage.setItem("wisp-diff-mode", state.changes.viewMode);
      renderChangesPanel();
    };
  });

  const wrapBtn = el("btn-diff-wrap");
  if (wrapBtn) {
    wrapBtn.onclick = () => {
      state.changes.wrap = !state.changes.wrap;
      localStorage.setItem("wisp-diff-wrap", state.changes.wrap ? "1" : "0");
      renderChangesPanel();
    };
  }

  const pushBtn = el("btn-changes-push");
  if (pushBtn) pushBtn.onclick = () => pushActiveBranch();

  const prBtn = el("btn-changes-pr");
  if (prBtn) prBtn.onclick = () => openPrModal();

  const reviewBtn = el("btn-changes-review");
  if (reviewBtn) reviewBtn.onclick = () => reviewDiffWithAgent();

  const prForm = el("form-pr");
  if (prForm) {
    prForm.onsubmit = async (e) => {
      e.preventDefault();
      const sid = state.activeSessionId;
      if (!sid) return;
      const title = el("pr-title-input")?.value.trim();
      const body = el("pr-body-input")?.value.trim() || null;
      const draft = Boolean(el("pr-draft-input")?.checked);
      if (!title) return;
      const submitBtn = el("btn-pr-submit");
      const prev = submitBtn ? submitBtn.textContent : "Create PR ↗";
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = "Creating…";
      }
      try {
        const res = await api(`/api/sessions/${sid}/pr`, {
          method: "POST",
          body: JSON.stringify({ title, body, draft }),
        });
        el("pr-title-input").value = "";
        el("pr-body-input").value = "";
        el("modal-pr")?.close();
        showToast(
          `Created PR: ${res.url || res.title}`,
          res.url && res.url.startsWith("http")
            ? { label: "Open PR", onClick: () => window.open(res.url, "_blank", "noopener") }
            : null
        );
      } catch (err) {
        showToast(err.message);
      } finally {
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = prev;
        }
      }
    };
  }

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
