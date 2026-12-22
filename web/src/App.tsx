import { useTouchLayout } from "./work/viewport";
import { DeliveryProvider } from "./work/delivery";
import React, { Suspense, useEffect } from "react";
import { AuthGate, ToastHost, TopBanners } from "./components/AuthGate";
import { CommandPalette } from "./components/CommandPalette";
import { Composer } from "./components/Composer";
import { Setup } from "./components/Setup";
import { MobileShell } from "./components/MobileShell";
import { NewSessionCanvas } from "./components/NewSessionCanvas";
import { SessionHeader } from "./components/SessionHeader";
import { SessionModals } from "./components/SessionModals";
import { Sidebar } from "./components/Sidebar";
import { Timeline } from "./components/Timeline";
import { WorkbenchDrawer } from "./components/WorkbenchDrawer";
import { useWork, WorkProvider } from "./work/context";
import { WorkDialogs } from "./work/Dialogs";
import { TaskRoute } from "./work/TaskRoute";
import { TaskBar, WorkShortcuts } from "./work/Navigation";
import { StoreProvider, useStore } from "./store";
import { IS_IROH_MODE } from "./transport";

const LazyIrohConnectGate = IS_IROH_MODE
  ? React.lazy(() => import("#wisp-iroh-gate").then((m) => ({ default: m.IrohConnectGate })))
  : null;

function WispShell() {
  const isMobile = useTouchLayout();
  const { start, readOnly, current, launchHosts, open } = useWork();
  const hasFiles = !!current?.workspaces.length;
  const {
    activeSession,
    sidebarCollapsed,
    setSidebarCollapsed,
    selectSession,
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
      if (e.isComposing || e.defaultPrevented || target?.closest(".xterm")) return;
      const meta = e.metaKey || e.ctrlKey;

      if (meta && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "p" && hasFiles) {
        e.preventDefault();
        setPaletteOpen("files");
        return;
      }
      if (meta && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen(!paletteOpen);
        return;
      }
      if (
        launchHosts.length &&
        !e.altKey &&
        !e.shiftKey &&
        e.key.toLowerCase() === "n" &&
        (meta || !inEditable) &&
        !e.repeat
      ) {
        e.preventDefault();
        start();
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
      if (meta && e.shiftKey && e.key.toLowerCase() === "f") {
        e.preventDefault();
        open({ kind: "messages" });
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
    open,
    hasFiles,
    launchHosts.length,
    start,
    activeSession,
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
      style={{ position: "relative", top: "var(--w-offset,0px)", height: "var(--w-viewport,100dvh)" }}
    >
      <TopBanners />
      <TaskRoute />

      {isMobile ? (
        <div className="flex-1 min-h-0 flex">
          <MobileShell />
        </div>
      ) : (
        <div className="flex flex-1 min-h-0 overflow-hidden">
          {!sidebarCollapsed && <Sidebar />}
          <main className="desktop-chat flex flex-col flex-1 min-w-0 min-h-0">
            {activeSession ? (
              <>
                <SessionHeader />
                <TaskBar />
                <Timeline key={"timeline-" + activeSession.session_id} />
                {readOnly(activeSession.owner_node) ? (
                  <p className="read-only">Read only · {activeSession.owner_name}</p>
                ) : (
                  <Composer key={"composer-" + activeSession.session_id} />
                )}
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
      {connectModal && <Setup />}
      <SessionModals />
      <ToastHost />
    </div>
  );
}

export function App() {
  return (
    <StoreProvider>
      <WorkProvider>
        <DeliveryProvider>
          <WispShell />
          <WorkShortcuts />
          <WorkDialogs />
        </DeliveryProvider>
      </WorkProvider>
    </StoreProvider>
  );
}
