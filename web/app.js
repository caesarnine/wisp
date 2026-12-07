// wisp Web UI bootstrapper — wires native ES modules, global shortcuts, theme, and auth boot.
import {
  anyModalOpen,
  api,
  applyLayoutClasses,
  el,
  hooks,
  isEditableFocused,
  isMobileViewport,
  isNarrowDesktop,
  setMobileDrawer,
  setSidebarCollapsed,
  showToast,
  state,
  syncThemeColor,
  wireSplitResizer,
} from "./js/state.js";
import { renderTimeline, scheduleTimelineRender, wireTimelineEvents } from "./js/timeline.js";
import {
  jumpNextAttention,
  refreshApprovals,
  renderApprovals,
  renderAttentionInbox,
  resolveApproval,
  updateAlertsPermissionUI,
  wireApprovalEvents,
} from "./js/approvals.js";
import {
  disconnectWorkbenchTerminal,
  openRemotePreview,
  openWorkbenchDrawer,
  refreshSessionChanges,
  refreshTunnels,
  updatePreviewButtonBadge,
  wireWorkbenchEvents,
} from "./js/workbench.js";
import {
  checkDriverUpdates,
  flashClientPairedBanner,
  generateMobilePairQr,
  openConnectModal,
  refreshAuthStatus,
  refreshLanPeers,
  renderHarnessesPanel,
  renderLanPeers,
  renderLanPendingRequests,
  updateAgentsBadgeDot,
  wireConnectEvents,
} from "./js/connect.js";
import {
  clearComposerRoute,
  updateComposerState,
  wireComposerEvents,
} from "./js/composer.js";
import {
  closeOverflowMenu,
  cycleSession,
  deleteActiveSession,
  mergeEvents,
  openDrainModal,
  openNewSessionForNode,
  openRenameModal,
  refreshPeers,
  renderActiveHeader,
  renderDrivers,
  renderEmptyState,
  renderPeers,
  renderSessionList,
  selectSession,
  spawnSession,
  updateActiveSessionConfig,
  wireSessionModals,
} from "./js/sessions.js";
import { openPalette, wirePaletteEvents } from "./js/palette.js";
import { connectWs, wireWsEvents } from "./js/ws.js";

// Register cross-module hooks cleanly
Object.assign(hooks, {
  selectSession,
  openRemotePreview,
  openConnectModal,
  openNewSessionForNode,
  openDrainModal,
  openRenameModal,
  deleteActiveSession,
  updateActiveSessionConfig,
  refreshPeers,
  refreshLanPeers,
  refreshSessionChanges,
  refreshAuthStatus,
  generateMobilePairQr,
  flashClientPairedBanner,
  renderDrivers,
  renderPeers,
  renderSessionList,
  renderActiveHeader,
  renderEmptyState,
  renderHarnessesPanel,
  checkDriverUpdates,
  renderLanPeers,
  renderLanPendingRequests,
  renderAttentionInbox,
  renderApprovals,
  refreshApprovals,
  renderTimeline,
  scheduleTimelineRender,
  updatePreviewButtonBadge,
  updateComposerState,
  updateAgentsBadgeDot,
  openWorkbenchDrawer,
  disconnectWorkbenchTerminal,
  clearComposerRoute,
  mergeEvents,
  spawnSession,
  loadControlPlane,
});

function registerPwaServiceWorker() {
  if (!("serviceWorker" in navigator)) return;
  navigator.serviceWorker.register("/sw.js").catch(() => {});
  navigator.serviceWorker.addEventListener("message", (event) => {
    if (event.data && event.data.type === "focus_session" && event.data.session_id) {
      selectSession(event.data.session_id);
    }
  });
}

function wireGlobalShell() {
  // Theme toggle (syncing theme-color meta for Safari/mobile chrome)
  syncThemeColor();
  el("theme-toggle").onclick = () => {
    const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    localStorage.setItem("wisp-theme", next);
    syncThemeColor();
  };

  // Sidebar collapse/expand + Mobile drawer + Mobile Chat/Tools switch
  el("btn-collapse-sidebar").onclick = () => {
    if (isMobileViewport()) setMobileDrawer(false);
    else setSidebarCollapsed(true);
  };
  el("btn-expand-sidebar").onclick = () => setSidebarCollapsed(false);
  el("btn-mobile-menu").onclick = () => setMobileDrawer(!state.mobileDrawerOpen);
  el("sidebar-backdrop").onclick = () => setMobileDrawer(false);
  el("btn-mobile-attention").onclick = () => jumpNextAttention();
  document.querySelectorAll("[data-mobile-view]").forEach((btn) => {
    btn.onclick = () => {
      state.mobileShowPreview = btn.dataset.mobileView === "preview";
      applyLayoutClasses();
    };
  });

  window.addEventListener("resize", () => {
    if (isNarrowDesktop() && state.preview.open && !state.sidebarCollapsed) {
      state.sidebarAutoCollapsedByPreview = true;
      state.sidebarCollapsed = true;
    }
    applyLayoutClasses();
  });

  // Close header overflow menu on outside click
  document.addEventListener("click", (e) => {
    const menu = el("session-more-menu");
    if (menu && menu.open && !menu.contains(e.target)) {
      closeOverflowMenu();
    }
  });

  // Close any <dialog> modal via its close button OR by clicking its backdrop
  document.querySelectorAll("[data-close-modal]").forEach((btn) => {
    btn.onclick = () => el(btn.dataset.closeModal)?.close();
  });
  document.querySelectorAll("dialog.modal").forEach((dlg) => {
    dlg.addEventListener("click", (e) => {
      if (e.target === dlg) dlg.close();
    });
  });

  // Sidebar grouping tabs & filter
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

  // Remote Auth Gate sign-in form
  el("form-auth-login").onsubmit = async (e) => {
    e.preventDefault();
    const token = el("auth-token-input").value.trim();
    const errEl = el("auth-error");
    if (!token) return;
    errEl.classList.add("hidden");
    try {
      state.auth = await api("/api/auth/login", {
        method: "POST",
        body: JSON.stringify({ token }),
      });
      el("auth-token-input").value = "";
      el("auth-gate").classList.add("hidden");
      await loadControlPlane();
    } catch (err) {
      errEl.textContent = err.message || "Invalid access token";
      errEl.classList.remove("hidden");
    }
  };

  // Global keyboard shortcuts
  document.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      const dlg = el("modal-palette");
      if (dlg.open) dlg.close();
      else openPalette();
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key === "\\") {
      e.preventDefault();
      if (isMobileViewport()) setMobileDrawer(!state.mobileDrawerOpen);
      else setSidebarCollapsed(!state.sidebarCollapsed);
      return;
    }
    if (e.altKey && e.key.toLowerCase() === "a") {
      e.preventDefault();
      jumpNextAttention();
      return;
    }
    if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      e.preventDefault();
      cycleSession(e.key === "ArrowDown" ? 1 : -1);
      return;
    }
    if (e.key === "Escape" && !anyModalOpen()) {
      if (state.mobileDrawerOpen) {
        setMobileDrawer(false);
        return;
      }
      if (state.routeTarget) {
        clearComposerRoute();
        return;
      }
    }

    // Single-key Approval Dock triage (`a` = Allow Once, `A` = Allow Session, `d` = Deny)
    if (!e.metaKey && !e.ctrlKey && !e.altKey && !isEditableFocused() && !anyModalOpen()) {
      const pending = state.approvalsBySession.get(state.activeSessionId) || [];
      if (pending.length > 0) {
        const first = pending[0];
        if (e.key === "a") {
          e.preventDefault();
          resolveApproval(first.session_id, first.approval_id, "allow_once");
        } else if (e.key === "A") {
          e.preventDefault();
          resolveApproval(first.session_id, first.approval_id, "allow_session");
        } else if (e.key === "d") {
          e.preventDefault();
          resolveApproval(first.session_id, first.approval_id, "deny");
        }
      }
    }
  });

  wireSplitResizer();
  wireTimelineEvents();
  wireApprovalEvents();
  wireWorkbenchEvents();
  wireConnectEvents();
  wireComposerEvents();
  wireSessionModals();
  wirePaletteEvents();
  wireWsEvents();
  updateAlertsPermissionUI();
}

async function loadControlPlane() {
  try {
    state.info = await api("/api/info");
    renderDrivers();
    await Promise.all([
      refreshPeers().catch(() => {}),
      refreshLanPeers().catch(() => {}),
      refreshTunnels().catch(() => {}),
    ]);
    const sessions = await api("/api/sessions");
    state.sessions.clear();
    for (const s of sessions) {
      state.sessions.set(s.session_id, s);
    }
    state.sessionsLoaded = true;
    renderSessionList();
    renderAttentionInbox();
    const deepSession = new URLSearchParams(location.search).get("session");
    if (deepSession && state.sessions.has(deepSession)) {
      await selectSession(deepSession);
    } else if (sessions.length > 0) {
      await selectSession(sessions[0].session_id);
    } else {
      renderEmptyState();
    }
  } catch (err) {
    state.sessionsLoaded = true;
    renderEmptyState();
    showToast(`Could not connect to wisp: ${err.message}`);
  }
  connectWs();
}

async function boot() {
  wireGlobalShell();
  applyLayoutClasses();
  registerPwaServiceWorker();
  try {
    const auth = await api("/api/auth/status");
    state.auth = auth;
    if (!auth.authenticated) {
      el("auth-gate").classList.remove("hidden");
      setTimeout(() => el("auth-token-input")?.focus(), 40);
      return;
    }
  } catch {
    // Fallback to normal load
  }
  await loadControlPlane();
}

boot();
