import { useEffect, useLayoutEffect, useReducer, useRef, useState } from "react";
import { dismissStep, useTopLayer } from "./back";
import { useStore } from "../store";
import type { WorkbenchTab } from "../types";
import { useWork } from "./context";

// Only stable, opaque identities belong in history. A URL must never execute a
// command, approve a request, attach a directory or contain a pairing ticket.
const tools: WorkbenchTab[] = ["task", "files", "diff", "terminal", "preview"];
function route() {
  return /^(#task=|#agent=|#new$|#inbox$|#managers$|#more$|#assignment=|#decision=|#approval=)/.test(
    location.hash
  )
    ? location.hash
    : "";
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
  const { current, groups, open, panel, page, setPage, pending } = useWork();
  const top = useTopLayer();
  const hasLayer = !!(panel || paletteOpen || connectModal || activeModal || top);
  const [approval, waitForApproval] = useState<string>();
  useEffect(() => {
    if (!approval) return;
    if (pending.some((p) => p.approval.approval_id === approval)) {
      open({ kind: "decision", id: approval });
      waitForApproval(undefined);
    }
    // A notification may be stale. Never auto-open an unrelated request.
    const stop = window.setTimeout(() => waitForApproval(undefined), 8000);
    return () => window.clearTimeout(stop);
  }, [pending, approval, open]);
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
    function focus(data?: {
      session_id?: string;
      thread_id?: string;
      assignment_id?: string;
      approval_id?: string;
    }) {
      if (!data?.assignment_id && (!data?.session_id || !/^[\w-]{1,128}$/.test(data.session_id))) return;
      const target = new URLSearchParams();
      if (data.assignment_id && /^[\w-]{1,128}$/.test(data.assignment_id))
        target.set("assignment", data.assignment_id);
      else {
        if (data.approval_id && /^[\w-]{1,128}$/.test(data.approval_id))
          target.set("approval", data.approval_id);
        if (data.thread_id) target.set("task", data.thread_id);
        if (!data.session_id || !/^[\w-]{1,128}$/.test(data.session_id)) return;
        target.set("agent", data.session_id);
      }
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
    setMobileNewSheetOpen(incoming === "#new");
    const report = query.get("assignment") || query.get("decision");
    const approvalId = query.get("approval");
    // The landing tab is part of this entry, not a device preference.
    // Keep it across reloads of #new, conversations and workbench panels.
    const origin = history.state?.wispPage;
    const valid = origin === "home" || origin === "managers" || origin === "more" || origin === "inbox";
    const landing =
      agent || incoming === "#new"
        ? valid
          ? origin
          : report || approvalId
            ? "inbox"
            : "managers"
        : incoming === "#managers"
          ? "managers"
          : incoming === "#more"
            ? "more"
            : incoming === "#inbox" || report || approvalId
              ? "inbox"
              : "home";
    setPage(landing);
    if (report || approvalId) {
      // Seed an ordinary return destination for a link opened in a fresh
      // tab. A reload must restore the report, and Back must dismiss it.
      layer.current = null;
      const base = agent
        ? "#" +
          new URLSearchParams({
            task: agent.thread_id,
            agent: agent.session_id,
            ...(tools.includes(tab) ? { tool: tab } : {}),
          })
        : "#inbox";
      try {
        history.replaceState({ wispPage: landing }, "", location.pathname + location.search + base);
      } catch {}
      if (report && /^[\w-]{1,128}$/.test(report)) open({ kind: "report", id: report });
      if (approvalId && /^[\w-]{1,128}$/.test(approvalId)) waitForApproval(approvalId);
    }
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
        : page === "home"
          ? ""
          : "#" + page;
  const layerRoute =
    panel?.kind === "report" || panel?.kind === "decision"
      ? "#" +
        new URLSearchParams({
          [panel.kind === "report" ? "assignment" : "approval"]: panel.id,
          ...(activeSession && current
            ? {
                task: current.id,
                agent: activeSession.session_id,
                ...(workbenchOpen && tools.includes(workbenchTab) ? { tool: workbenchTab } : {}),
              }
            : {}),
        })
      : next;
  useEffect(() => {
    if (incoming !== null || authRequired || location.hash.includes("join=")) return;
    const old = route();
    if (releasing.current) return;
    if (layer.current !== null) {
      if (hasLayer && layer.current === next) {
        if (old !== layerRoute && history.state?.wispLayer) {
          try {
            history.replaceState(history.state, "", location.pathname + location.search + layerRoute);
          } catch {}
        }
        return;
      }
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
          if (!history.state?.wispLayer)
            history.pushState(
              { wispLayer: true, wispPage: page },
              "",
              location.pathname + location.search + layerRoute
            );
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
        (!!next && !after.has("task") && !before.has("task") && history.state?.wispFrom !== next) ||
        after.get("task") !== before.get("task") ||
        (after.has("tool") && !before.has("tool")));
    const url = location.pathname + location.search + next;
    try {
      if (history.state?.wispFrom === next) {
        // The UI has already returned to its parent. Wait for this history
        // traversal before adding a dialog there. A redraw while the old URL
        // is still active would back out of the task (and even the page).
        releasing.current = true;
        history.back();
        return;
      } else if (deeper) history.pushState({ wispFrom: old, wispPage: page }, "", url);
      else history.replaceState(next ? { ...history.state, wispPage: page } : null, "", url);
      if (hasLayer) redraw();
    } catch {
      releasing.current = false;
      /* A sandboxed browser may disable history writes. */
    }
  }, [next, incoming, authRequired, navigation, hasLayer, layerRoute, page]);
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
