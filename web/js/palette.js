// ⌘K Command Palette with multi-token fuzzy search, keyboard navigation, and live config pickers.
import {
  el,
  escapeHtml,
  formatEffortLabel,
  formatPermissionModeLabel,
  formatStateLabel,
  fuzzyScore,
  getAttentionSessions,
  getAttentionTier,
  getDriverDescriptor,
  getEffortOptionsFor,
  getPermissionModesFor,
  getSortedPeers,
  hooks,
  isSessionUnreadDone,
  setSidebarCollapsed,
  showToast,
  state,
} from "./state.js";
import { dispatchToTarget, resolveInlineAtAddress } from "./composer.js";

export function buildPaletteItems(rawQuery) {
  const q = rawQuery.trim();
  const hasQ = q.length > 0;
  const items = [];

  const pushScored = (item, haystack, groupOrder) => {
    const score = fuzzyScore(haystack, q);
    if (score === null) return;
    items.push({ ...item, _score: score, _groupOrder: groupOrder });
  };

  const inline = resolveInlineAtAddress(q);
  if (inline) {
    const t = inline.target;
    const label =
      t.type === "session"
        ? `Send to @${t.ownerName} / ${t.title}: "${inline.body}"`
        : `Start on @${t.nodeLabel}: "${inline.body}"`;
    items.push({
      group: "Quick Send",
      title: label,
      sub: t.type === "session" ? "direct prompt" : "new session",
      dotClass: "dot-running",
      run: () => dispatchToTarget(t, inline.body, { kind: "direct" }),
      _score: -100,
      _groupOrder: 0,
    });
  }

  const urgent = getAttentionSessions();
  if (urgent.length > 0) {
    const first = urgent[0];
    const tier = getAttentionTier(first);
    const label =
      tier === 0
        ? `Review pending approval · @${first.owner_name || "local"} / ${first.title}`
        : tier === 1
          ? `Inspect failed session · @${first.owner_name || "local"} / ${first.title}`
          : `Open finished session · @${first.owner_name || "local"} / ${first.title}`;
    pushScored(
      {
        group: "Needs Attention",
        title: label,
        sub: `${urgent.length} waiting · Alt+A`,
        dotClass: tier === 0 ? "dot-waiting_approval" : tier === 1 ? "dot-failed" : "dot-unread",
        run: () => hooks.selectSession(first.session_id),
      },
      `next approval attention failed done unread ${first.title} ${first.owner_name || "local"}`,
      1
    );
  }

  const sessions = Array.from(state.sessions.values()).sort(
    (a, b) => b.updated_at_ms - a.updated_at_ms
  );
  for (const s of sessions) {
    const owner = s.owner_name || "local";
    const unread = isSessionUnreadDone(s);
    const hay = `@${owner} ${owner}/${s.title} ${s.title} ${s.driver} ${s.model || ""} ${s.session_id}`;
    pushScored(
      {
        group: "Sessions",
        title: `@${owner} / ${s.title}`,
        sub: `${s.driver} · ${unread ? "done (unread)" : formatStateLabel(s.state)}${s.pending_approvals > 0 ? ` · ${s.pending_approvals} pending` : ""}`,
        dotClass: unread ? "dot-unread" : `dot-${s.state}`,
        run: () => hooks.selectSession(s.session_id),
      },
      hay,
      2
    );
  }

  for (const p of getSortedPeers()) {
    const hay = `new session start @${p.label} ${p.label}`;
    pushScored(
      {
        group: "Machines",
        title: `New session on @${p.label}`,
        sub: p.is_local ? "this computer" : p.online ? "online" : "offline",
        dotClass: p.is_local || p.online ? "dot-running" : "dot-cold",
        run: () => hooks.openNewSessionForNode(p.endpoint_id),
      },
      hay,
      3
    );
  }

  const actions = [
    {
      title: "Keyboard shortcuts reference",
      sub: "⌘/",
      keywords: "shortcuts hotkeys keys help cheatsheet",
      run: () => hooks.openShortcutsModal(),
    },
    {
      title: "Connect your phone (QR code & notifications)",
      sub: "phone",
      keywords: "phone mobile remote access qr pairing pwa notifications alerts",
      run: () => hooks.openConnectModal("phone"),
    },
    {
      title: `Move all @${(state.info && state.info.node_name) || "local"} sessions to a server`,
      sub: "close laptop",
      keywords: "hand off drain shut laptop move all migrate server",
      run: () => hooks.openDrainModal(),
    },
    {
      title: "Connect a computer or server",
      sub: "machines",
      keywords: "nodes peers pair join lan ssh server connect machines",
      run: () => hooks.openConnectModal("nodes"),
    },
    {
      title: "Manage & upgrade coding agents (Claude, Codex, Pi)",
      sub: "agents",
      keywords:
        "agents harnesses drivers claude codex pi acp install upgrade update setup doctor auth login",
      run: () => hooks.openConnectModal("harnesses"),
    },
    {
      title: "Check for coding agent updates",
      sub: "updates",
      keywords: "check updates upgrade latest version claude codex pi acp",
      run: async () => {
        await hooks.openConnectModal("harnesses");
        await hooks.checkDriverUpdates({ force: true, toast: true });
      },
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
        title: "Open Changes (git diff, commit, push, PR)",
        sub: "⌘⇧D",
        keywords: "changes git diff commit revert pull back worktree split unified",
        run: () => hooks.openWorkbenchDrawer("changes"),
      },
      {
        title: "Open Terminal",
        sub: "⌘J",
        keywords: "terminal shell pty bash zsh interactive remote",
        run: () => hooks.openWorkbenchDrawer("terminal"),
      },
      {
        title: "Open Web Preview",
        sub: "localhost",
        keywords: "preview port tunnel localhost web server hmr websocket",
        run: () => hooks.openWorkbenchDrawer("preview"),
      },
      {
        title: "Find in thread or diff",
        sub: "⌘F",
        keywords: "search find grep filter timeline diff",
        run: () => hooks.openThreadSearch(),
      },
      {
        title: "Switch model…",
        sub: "⌘⇧M",
        keywords: "model llm opus sonnet haiku gpt codex custom",
        run: () => setTimeout(() => hooks.openComposerPicker("model"), 10),
      },
      {
        title: "Switch reasoning effort…",
        sub: "⌘⇧E",
        keywords: "effort thinking reasoning low medium high max",
        run: () => setTimeout(() => hooks.openComposerPicker("effort"), 10),
      },
      {
        title: "Switch review mode…",
        sub: "⌘⇧A",
        keywords: "review mode permission approval auto bypass no restrictions ask plan",
        run: () => setTimeout(() => hooks.openComposerPicker("permission"), 10),
      },
      {
        title: "Push branch to remote",
        sub: "git push",
        keywords: "push git origin remote branch upstream",
        run: () => hooks.pushActiveBranch(),
      },
      {
        title: "Create GitHub Pull Request…",
        sub: "gh pr",
        keywords: "pr pull request github gh ship",
        run: () => hooks.openPrModal(),
      },
      {
        title: "Review diff with agent",
        sub: "review",
        keywords: "review diff audit code quality bugs agent",
        run: () => hooks.reviewDiffWithAgent(),
      },
      {
        title: "Rename this session",
        sub: "rename",
        keywords: "rename title edit session",
        run: () => hooks.openRenameModal(),
      },
      {
        title: "Set custom model ID…",
        sub: "model",
        keywords: "custom model id bedrock openrouter",
        run: () => {
          const s = state.sessions.get(state.activeSessionId);
          const inp = el("custom-model-input");
          if (inp && s) inp.value = s.model || "";
          el("modal-custom-model")?.showModal();
          setTimeout(() => inp?.focus(), 20);
        },
      },
      {
        title: "Move this session to another machine",
        sub: "move",
        keywords: "hand off move migrate transfer node machine",
        run: () => el("btn-move").click(),
      },
      {
        title: "Message another session",
        sub: "message",
        keywords: "message peer session envelope workspace diff",
        run: () => el("btn-msg-peer").click(),
      },
      {
        title: "Share a file from this workspace",
        sub: "file",
        keywords: "share artifact file",
        run: () => el("btn-menu-share").click(),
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
      },
      {
        title: "Delete this session",
        sub: "delete",
        keywords: "delete remove trash session",
        run: () => hooks.deleteActiveSession(),
      }
    );
  }
  for (const act of actions) {
    pushScored(
      {
        group: "Actions",
        title: act.title,
        sub: act.sub,
        dotClass: null,
        run: act.run,
      },
      `${act.title} ${act.keywords}`,
      4
    );
  }

  // Dynamic quick Model, Effort & Review Mode switches when filtering in ⌘K
  const activeSess = state.activeSessionId ? state.sessions.get(state.activeSessionId) : null;
  if (activeSess && hasQ) {
    const desc = getDriverDescriptor(activeSess.owner_node, activeSess.driver);
    const models = (desc && Array.isArray(desc.models) && desc.models) || [];
    for (const m of models) {
      const hay = `model ${activeSess.driver} ${m.id} ${m.label} ${m.description || ""}`;
      pushScored(
        {
          group: "Model",
          title: `Use ${m.label}`,
          sub: activeSess.model === m.id ? "active" : m.id,
          dotClass: activeSess.model === m.id ? "dot-running" : null,
          run: () => hooks.updateActiveSessionConfig({ model: m.id }),
        },
        hay,
        5
      );
    }
    const { levels } = getEffortOptionsFor(desc, activeSess.model || "");
    for (const lv of levels) {
      const lbl = formatEffortLabel(lv);
      const hay = `effort thinking reasoning ${lv} ${lbl}`;
      pushScored(
        {
          group: "Effort",
          title: `Set effort: ${lbl}`,
          sub: activeSess.effort === lv ? "active" : lv,
          dotClass: activeSess.effort === lv ? "dot-running" : null,
          run: () => hooks.updateActiveSessionConfig({ effort: lv }),
        },
        hay,
        6
      );
    }
    const permModes = getPermissionModesFor(desc);
    if (permModes.length > 0) {
      const modeEntries = [
        { id: "", label: "Default", extra: "default reset harness" },
        ...permModes.map((m) => ({
          id: m,
          label: formatPermissionModeLabel(m),
          extra: m === "bypass" ? "bypass full access unrestricted danger skip" : m,
        })),
      ];
      for (const me of modeEntries) {
        const hay = `review mode permission approval ${me.id} ${me.label} ${me.extra}`;
        const isAct = (activeSess.permission_mode || "") === me.id;
        pushScored(
          {
            group: "Review Mode",
            title: `Set review mode: ${me.label}`,
            sub: isAct ? "active" : me.id || "default",
            dotClass: isAct ? "dot-running" : me.id === "bypass" ? "dot-failed" : null,
            run: () => hooks.updateActiveSessionConfig({ permission_mode: me.id || null }),
          },
          hay,
          7
        );
      }
    }
  }

  if (hasQ) {
    items.sort((a, b) => a._groupOrder - b._groupOrder || a._score - b._score);
  }
  return items;
}

export function renderPaletteResults() {
  const container = el("palette-results");
  const items = state.palette.items;
  container.innerHTML = "";

  if (items.length === 0) {
    const empty = document.createElement("div");
    empty.className = "group-empty";
    empty.style.padding = "16px 12px";
    empty.textContent = "No matching sessions, machines, or commands.";
    container.appendChild(empty);
    return;
  }

  let lastGroup = null;
  let selectedEl = null;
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
    const isSel = idx === state.palette.selectedIdx;
    btn.className = `palette-item ${isSel ? "selected" : ""}`;
    if (isSel) selectedEl = btn;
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

  if (selectedEl) {
    selectedEl.scrollIntoView({ block: "nearest" });
  }
}

export function openPalette() {
  const dlg = el("modal-palette");
  const input = el("palette-input");
  input.value = "";
  state.palette.items = buildPaletteItems("");
  state.palette.selectedIdx = 0;
  renderPaletteResults();
  if (!dlg.open) dlg.showModal();
  input.focus();
}

export async function runPaletteItem(idx) {
  const item = state.palette.items[idx];
  if (!item) return;
  el("modal-palette").close();
  try {
    await item.run();
  } catch (err) {
    showToast(err.message);
  }
}

export function wirePaletteEvents() {
  el("btn-palette").onclick = () => openPalette();
  el("btn-mobile-palette").onclick = () => openPalette();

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
}
