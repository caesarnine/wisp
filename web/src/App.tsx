import React, { Suspense, useEffect, useState } from "react";
import { AuthGate, ToastHost, TopBanners } from "./components/AuthGate";
import { CommandPalette } from "./components/CommandPalette";
import { Composer } from "./components/Composer";
import { FleetConnectModal } from "./components/FleetConnectModal";
import { MobileNewDispatchSheet, MobileShell } from "./components/MobileShell";
import { NewSessionCanvas } from "./components/NewSessionCanvas";
import { SessionHeader } from "./components/SessionHeader";
import { SessionModals } from "./components/SessionModals";
import { Sidebar } from "./components/Sidebar";
import { LiveTerminalPane } from "./components/TerminalPanel";
import { Timeline } from "./components/Timeline";
import { WorkbenchDrawer } from "./components/WorkbenchDrawer";
import { WorkProvider } from "./work/context";
import { WorkDialogs } from "./work/Dialogs";
import { TaskBar, WorkShortcuts } from "./work/Navigation";
import { StoreProvider, useStore } from "./store";
import { IS_IROH_MODE } from "./transport";
import { Chat, RequestNotice } from "./portals/Chat";
import { compactViewport } from "./portals/model";
import { PortalProvider, usePortals } from "./portals/context";
import { PortalDialogs } from "./portals/Dialogs";

const PortalPreview = React.lazy(() => import("./portals/Preview"));

const LazyIrohConnectGate = IS_IROH_MODE
  ? React.lazy(() => import("#wisp-iroh-gate").then((m) => ({ default: m.IrohConnectGate })))
  : null;

function useIsMobile() {
  const [isMobile, setIsMobile] = useState(
    () => typeof window !== "undefined" && window.matchMedia(compactViewport).matches,
  );
  useEffect(() => {
    const mq = window.matchMedia(compactViewport);
    const sync = () => setIsMobile(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    window.addEventListener("resize", sync);
    return () => {
      mq.removeEventListener("change", sync);
      window.removeEventListener("resize", sync);
    };
  }, []);
  return isMobile;
}

function WispShell() {
  const isMobile = useIsMobile();
  const { workspace, preview, layout, previews, direct, terminal, hide, hideTerminal, returnToWork, trail, focus } =
    usePortals();
  const shown = (tool: "work" | "app" | "terminal") =>
    isMobile ? layout.front === tool : layout.main === tool || layout.side === tool;
  const {
    chatHome,
    workbenchOpen,
    activeSession,
    sidebarCollapsed,
    setSidebarCollapsed,
    selectSession,
    archiveSession,
    toggleWorkbenchTab,
    setPaletteOpen,
    paletteOpen,
    connectModal,
    setConnectModal,
    activeModal,
    setActiveModal,
    setThreadSearchOpen,
    setMobileNewSheetOpen,
  } = useStore();

  useEffect(() => {
    if (isMobile && (chatHome || direct) && workbenchOpen && activeSession)
      void selectSession(activeSession.session_id);
  }, [isMobile, chatHome, direct, workbenchOpen, activeSession, selectSession]);

  // iOS Safari visualViewport height sync so mobile keyboard never pushes header offscreen
  const [viewportHeight, setViewportHeight] = useState<number | null>(null);
  useEffect(() => {
    if (!isMobile || !window.visualViewport) {
      setViewportHeight(null);
      return;
    }
    const vv = window.visualViewport;
    const sync = () => setViewportHeight(Math.round(vv.height));
    sync();
    vv.addEventListener("resize", sync);
    return () => vv.removeEventListener("resize", sync);
  }, [isMobile]);

  // Global keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (document.querySelector("dialog[open]")) return;
      const target = e.target as HTMLElement | null;
      const inEditable = Boolean(
        target &&
          (target.tagName === "INPUT" ||
            target.tagName === "TEXTAREA" ||
            target.tagName === "SELECT" ||
            target.isContentEditable),
      );
      const meta = e.metaKey || e.ctrlKey;

      if (meta && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen(!paletteOpen);
        return;
      }
      if (target?.closest(".xterm") || e.defaultPrevented || e.isComposing) return;
      if (meta && !e.shiftKey && !connectModal && !activeModal && (e.key === "[" || e.key === "]")) {
        e.preventDefault();
        if (e.key === "[") trail.back();
        else trail.forward();
        return;
      }
      if (!connectModal && !activeModal && (layout.main !== "work" || layout.side)) {
        if (e.key === "Escape" && !inEditable) {
          e.preventDefault();
          const tool = layout.front === "work" ? layout.side : layout.front;
          if (tool === "app") hide();
          if (tool === "terminal") hideTerminal();
          return;
        }
        if (layout.main !== "work" || (isMobile && layout.front !== "work")) return;
      }
      if (meta && e.key.toLowerCase() === "n" && !e.shiftKey) {
        e.preventDefault();
        returnToWork(false);
        if (isMobile) setMobileNewSheetOpen(true);
        else selectSession(null);
        return;
      }
      if (meta && e.key === "\\") {
        e.preventDefault();
        if (chatHome || direct) workspace();
        else setSidebarCollapsed(!sidebarCollapsed, true);
        return;
      }
      if (meta && e.shiftKey && e.key.toLowerCase() === "d") {
        e.preventDefault();
        if (activeSession) toggleWorkbenchTab("diff");
        return;
      }
      if (meta && e.key.toLowerCase() === "f" && activeSession) {
        e.preventDefault();
        setThreadSearchOpen(true);
        return;
      }

      if (e.key === "Escape") {
        if (paletteOpen) {
          setPaletteOpen(false);
          return;
        }
        if (connectModal) {
          setConnectModal(null);
          return;
        }
        if (activeModal) {
          setActiveModal(null);
          return;
        }
      }

      if (!inEditable && !meta && !e.altKey) {
        if (e.key === "e" && activeSession && !chatHome && !direct) {
          e.preventDefault();
          archiveSession(activeSession.session_id, !activeSession.archived_at_ms);
          return;
        }
        if (e.key === "?") {
          e.preventDefault();
          setActiveModal({ kind: "shortcuts" });
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    chatHome,
    direct,
    workspace,
    layout,
    trail,
    hide,
    hideTerminal,
    returnToWork,
    activeModal,
    activeSession,
    archiveSession,
    connectModal,
    isMobile,
    paletteOpen,
    selectSession,
    setActiveModal,
    setConnectModal,
    setMobileNewSheetOpen,
    setPaletteOpen,
    setSidebarCollapsed,
    setThreadSearchOpen,
    sidebarCollapsed,
    toggleWorkbenchTab,
  ]);

  return (
    <div
      className="flex flex-col w-full overflow-hidden"
      style={
        {
          height: "var(--wl-height)",
          "--wl-height": viewportHeight ? `${viewportHeight}px` : "100dvh",
        } as React.CSSProperties
      }
    >
      <TopBanners />

      <div className="wl-layout" data-split={!!layout.side}>
        <div className="wl-work wl-pane" hidden={!shown("work")}
          onFocusCapture={e => {if (e.target.matches("textarea,input,[contenteditable]")) focus("work");}}
          onPointerDownCapture={e => {if (!(e.target as HTMLElement).closest("button,a,header")) focus("work");}}>
          {chatHome || direct ? (
            <div className="flex flex-1 min-h-0 overflow-hidden">
              <Chat mobile={isMobile} />
              {!isMobile && <WorkbenchDrawer />}
            </div>
          ) : isMobile ? (
            <div className="flex-1 min-h-0 flex">
              <MobileShell />
            </div>
          ) : (
            <div className="flex flex-1 min-h-0 overflow-hidden">
              {!sidebarCollapsed && !layout.side && <Sidebar />}
              <main className="flex flex-col flex-1 min-w-0 min-h-0">
                {activeSession ? (
                  <>
                    <SessionHeader />
                    <TaskBar />
                    <Timeline key={"timeline-" + activeSession.session_id} />
                    <Composer key={"composer-" + activeSession.session_id} />
                  </>
                ) : (
                  <NewSessionCanvas />
                )}
              </main>
              <WorkbenchDrawer />
            </div>
          )}
        </div>
        {/* Keep browser frames in a stable DOM order. Moving an iframe between
          parents or reordering siblings can reload the embedded app. */}
        {previews.map(({portal:p, route}) => (
            <div
              key={p.node + ":" + p.id + ":" + p.app_port}
              className="wl-pane"
              data-side={layout.side === "app"}
              hidden={p.id !== preview?.id || !shown("app")}
            >
              <Suspense fallback={<div className="wc-loading">Opening {p.name}…</div>}>
                <PortalPreview portal={p} route={route} />
              </Suspense>
            </div>
          ))}
        {terminal && (layout.main === "terminal" || layout.side === "terminal") && (
          <div className="wl-pane" data-side={layout.side === "terminal"} hidden={!shown("terminal")}
            onPointerDownCapture={() => focus("terminal")} onFocusCapture={() => focus("terminal")}>
            <LiveTerminalPane key={terminal.id} terminal={terminal} />
          </div>
        )}
      </div>
      {!shown("work") && <RequestNotice />}
      {/* Root-mounted overlays & modals */}
      <PortalDialogs />
      {LazyIrohConnectGate && (
        <Suspense fallback={null}>
          <LazyIrohConnectGate />
        </Suspense>
      )}
      <AuthGate />
      <CommandPalette />
      <FleetConnectModal />
      <SessionModals />
      <MobileNewDispatchSheet />
      <ToastHost />
    </div>
  );
}

export function App() {
  return (
    <StoreProvider>
      <WorkProvider>
        <PortalProvider>
          <WispShell />
          <WorkShortcuts />
          <WorkDialogs />
        </PortalProvider>
      </WorkProvider>
    </StoreProvider>
  );
}
