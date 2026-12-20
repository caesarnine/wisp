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
import { Timeline } from "./components/Timeline";
import { WorkbenchDrawer } from "./components/WorkbenchDrawer";
import { WorkProvider } from "./work/context";
import { WorkDialogs } from "./work/Dialogs";
import { TaskBar, WorkShortcuts } from "./work/Navigation";
import { StoreProvider, useStore } from "./store";
import { IS_IROH_MODE } from "./transport";

const LazyIrohConnectGate = IS_IROH_MODE
  ? React.lazy(() =>
      import("#wisp-iroh-gate").then((m) => ({ default: m.IrohConnectGate }))
    )
  : null;

function useIsMobile() {
  const [isMobile, setIsMobile] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth < 768 : false
  );
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 767px)");
    const sync = () => setIsMobile(mq.matches || window.innerWidth < 768);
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
  const {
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
            target.isContentEditable)
      );
      const meta = e.metaKey || e.ctrlKey;

      if (meta && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen(!paletteOpen);
        return;
      }
      if (meta && e.key.toLowerCase() === "n" && !e.shiftKey) {
        e.preventDefault();
        if (isMobile) setMobileNewSheetOpen(true);
        else selectSession(null);
        return;
      }
      if (meta && e.key === "\\") {
        e.preventDefault();
        setSidebarCollapsed(!sidebarCollapsed, true);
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
        if (e.key === "e" && activeSession) {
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
      style={{ height: viewportHeight ? `${viewportHeight}px` : "100dvh" }}
    >
      <TopBanners />

      {isMobile ? (
        <div className="flex-1 min-h-0 flex">
          <MobileShell />
        </div>
      ) : (
        <div className="flex flex-1 min-h-0 overflow-hidden">
          {!sidebarCollapsed && <Sidebar />}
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

      {/* Root-mounted overlays & modals */}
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
        <WispShell />
        <WorkShortcuts />
        <WorkDialogs />
      </WorkProvider>
    </StoreProvider>
  );
}
