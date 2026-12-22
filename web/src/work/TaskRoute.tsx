import { isTouchLayout } from "./viewport";
import { useEffect, useLayoutEffect, useReducer, useRef, useState } from "react";
import { dismissStep, useTopLayer } from "./back";
import { useStore } from "../store";
import type { WorkbenchTab } from "../types";
import { useWork } from "./context";

// Only stable, opaque identities belong in history. A URL must never execute a
// command, approve a request, attach a directory or contain a pairing ticket.
const tools: WorkbenchTab[] = ["task", "files", "diff", "terminal", "preview"];
function route() {
  return /^(#task=|#agent=|#new$)/.test(location.hash) ? location.hash : "";
}

export function TaskRoute() {
  const {
    sessionsLoaded,
    activeSession,
    selectSession,
    setMobileNewSheetOpen,
    mobileNewSheetOpen,
    workbenchOpen,
    workbenchTab,
    openWorkbench,
    closeWorkbench,
    setActiveModal,
    setPaletteOpen,
    authRequired,
    reloadControlPlane,
    setConnectModal,
    connectModal,
    paletteOpen,
    activeModal,
  } = useStore();
  const { current, groups, open, panel } = useWork();
  const top = useTopLayer();
  const hasLayer = !!(panel || paletteOpen || connectModal || activeModal || top);
  const [navigation, redraw] = useReducer((n) => n + 1, 0);
  const layer = useRef<string | null>(null);
  const releasing = useRef(false);
  // An empty initial URL has nothing to restore. A slow first snapshot must
  // not dismiss a new task the user has already started composing.
  const [incoming, go] = useState<string | null>(() => route() || null);
  const query = new URLSearchParams(incoming?.slice(1));
  const target = query.get("agent");
  const task =
    query.get("task") ||
    (target && [...groups.values()].find((g) => g.members.some((s) => s.session_id === target))?.id);
  const requested = !!(task || target);
  const destination = task && groups.get(task);
  useEffect(() => {
    function focus(data?: { session_id?: string; thread_id?: string }) {
      if (!data?.session_id || !/^[\w-]{1,128}$/.test(data.session_id)) return;
      const target = new URLSearchParams();
      if (data.thread_id) target.set("task", data.thread_id);
      target.set("agent", data.session_id);
      open(null);
      setConnectModal(null);
      setActiveModal(null);
      setPaletteOpen(false);
      go("#" + target);
      void reloadControlPlane();
    }
    const worker = (e: MessageEvent) => {
      if (e.origin === location.origin && e.data?.type === "focus_session") focus(e.data);
    };
    const local = (e: Event) => focus((e as CustomEvent).detail);
    navigator.serviceWorker?.addEventListener("message", worker);
    window.addEventListener("wisp-notification", local);
    return () => {
      navigator.serviceWorker?.removeEventListener("message", worker);
      window.removeEventListener("wisp-notification", local);
    };
  }, [open, setConnectModal, setActiveModal, setPaletteOpen, reloadControlPlane]);
  useLayoutEffect(() => {
    const back = () => {
      if (location.hash.includes("join=")) return;
      if (releasing.current) {
        releasing.current = false;
        redraw();
        return;
      }
      if (layer.current !== null && layer.current === route()) {
        layer.current = null;
        if (paletteOpen) setPaletteOpen(false);
        else if (connectModal) setConnectModal(null);
        else if (activeModal) setActiveModal(null);
        else if (panel) {
          if (!dismissStep(document.querySelector("dialog.w-work-dialog[open]"))) open(null);
        } else top?.back();
        redraw();
        return;
      }
      layer.current = null;
      go(route());
      open(null);
      setActiveModal(null);
      setPaletteOpen(false);
      setConnectModal(null);
    };
    window.addEventListener("popstate", back);
    return () => window.removeEventListener("popstate", back);
  }, [open, setActiveModal, setPaletteOpen, setConnectModal, panel, paletteOpen, connectModal, activeModal, top]);

  useEffect(() => {
    if (requested && !destination && (activeSession || mobileNewSheetOpen)) go(null);
  }, [activeSession, mobileNewSheetOpen]);

  useEffect(() => {
    if (incoming === null || !sessionsLoaded || authRequired || (requested && !destination)) return;
    const agent =
      destination &&
      (destination.members.find((s) => s.session_id === query.get("agent")) ||
        destination.active[0] ||
        destination.root);
    const tab = query.get("tool") as WorkbenchTab;
    void selectSession(agent ? agent.session_id : null);
    setMobileNewSheetOpen(incoming === "#new" && isTouchLayout());
    if (agent && tools.includes(tab)) openWorkbench(tab);
    else closeWorkbench();
    go(null);
  }, [incoming, sessionsLoaded, authRequired, destination]);

  const next =
    current && activeSession
      ? "#" +
        new URLSearchParams({
          task: current.id,
          agent: activeSession.session_id,
          ...(workbenchOpen && tools.includes(workbenchTab) ? { tool: workbenchTab } : {}),
        })
      : mobileNewSheetOpen
        ? "#new"
        : "";
  useEffect(() => {
    if (incoming !== null || authRequired || location.hash.includes("join=")) return;
    const old = route();
    if (releasing.current) return;
    if (layer.current !== null) {
      if (hasLayer && layer.current === next) return;
      layer.current = null;
      if (history.state?.wispLayer) {
        releasing.current = true;
        history.back();
        return;
      }
    }
    if (old === next) {
      if (hasLayer) {
        try {
          if (!history.state?.wispLayer) history.pushState({ wispLayer: true }, "", location.href);
          layer.current = next;
        } catch {
          /* The visible controls are always available. */
        }
      }
      return;
    }
    const before = new URLSearchParams(old.slice(1));
    const after = new URLSearchParams(next.slice(1));
    const deeper =
      !!next &&
      old !== "#new" &&
      (!old ||
        next === "#new" ||
        after.get("task") !== before.get("task") ||
        (after.has("tool") && !before.has("tool")));
    const url = location.pathname + location.search + next;
    try {
      if (deeper) history.pushState({ wispFrom: old }, "", url);
      else if (history.state?.wispFrom === next) {
        // The UI has already returned to its parent. Wait for this history
        // traversal before adding a dialog there. A redraw while the old URL
        // is still active would back out of the task (and even the page).
        releasing.current = true;
        history.back();
        return;
      } else history.replaceState(next ? history.state : null, "", url);
      if (hasLayer) redraw();
    } catch {
      releasing.current = false;
      /* A sandboxed browser may disable history writes. */
    }
  }, [next, incoming, authRequired, navigation, hasLayer]);
  useEffect(() => {
    document.title = current?.task.title ? current.task.title + " · Wisp" : "Wisp";
  }, [current?.task.title]);

  if (!sessionsLoaded || !requested || destination || authRequired) return null;
  return (
    <div role="status" className="route-notice">
      <span>This task isn’t available on the connected machines.</span>
      <button className="w-btn" onClick={() => reloadControlPlane()}>
        Retry
      </button>
      <button className="w-btn" onClick={() => go("")}>
        Dismiss
      </button>
    </div>
  );
}
