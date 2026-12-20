import { useEffect, useMemo, useRef, useState } from "react";
import { formatRepoName } from "../api";
import { isApp, references, type WorkerOffer } from "./links";
import { loopback } from "./loopback";
import { useNavigation, type Place } from "./navigation";
import { useStore } from "../store";
import type { SessionSummary } from "../types";
import { useWork } from "../work/context";
import type { LiveTerminal } from "../work/model";
import { command, compactViewport, eligible, type Panel, type Portal } from "./model";

export type TerminalRef = LiveTerminal & { node: string; host: string };
type PreviewVisit = { id: string; route?: { node: string; port: number | null; path: string } };
type Tool = "app" | "terminal";
type Surface = "work" | Tool;
export type Layout = { main: Surface; side: Tool | null; front: Surface; keep: boolean };
const homeLayout: Layout = { main: "work", side: null, front: "work", keep: false };

function without(layout: Layout, tool: Tool): Layout {
  if (layout.main === tool) {
    if (!layout.side) return homeLayout;
    return { ...layout, main: "work", front: layout.side };
  }
  if (layout.side === tool) {
    if (layout.main === "work") return homeLayout;
    return { ...homeLayout, side: layout.main, front: layout.main };
  }
  return layout;
}

function readRecents(): string[] {
  try {
    const ids = JSON.parse(localStorage.getItem("wisp-recent-visits") || "[]");
    if (Array.isArray(ids)) return ids.filter((id) => typeof id === "string").slice(0, 20);
  } catch {
    /* Private windows may block storage. */
  }
  return [];
}

export function useLiveSpace(
  lead: SessionSummary | null,
  portals: Portal[],
  previewId: string | null,
  setPreviewId: (id: string | null) => void,
  open: (panel: Panel) => void,
  refreshPortals: (node: string) => Promise<void>,
) {
  const {
    sessions,
    sessionsLoaded,
    activeSession,
    eventsBySession,
    chatHome,
    selectSession,
    transport,
    peers,
    closeWorkbench,
    workbenchOpen,
    paletteOpen,
    setPaletteOpen,
    authRequired,
    showToast,
    toast,
    dismissToast,
    reloadControlPlane,
  } = useStore();
  const { machines, refresh } = useWork();
  const [layout, setLayout] = useState(homeLayout);
  const [recent, setRecent] = useState(readRecents);
  const [warm, setWarm] = useState<PreviewVisit[]>([]);
  const [terminalRef, setTerminal] = useState<TerminalRef | null>(null);
  const [directId, setDirectId] = useState<string | null>(null);
  const [creatingShell, setCreatingShell] = useState(false);
  const [finding, setFinding] = useState<{
    kind: string;
    id: string;
    beside: boolean;
    generation: number;
    until: number;
  } | null>(null);
  const shellRequest = useRef(false);
  const navigation = useRef(0);
  const pending = useRef<{ sid: string; after: number; prompt: string; until: number; since: number } | null>(
    null,
  );
  const terminals = useMemo(
    () =>
      [...machines.values()]
        .flatMap((m) =>
          (m.terminals || [])
            .filter((t) => sessions.get(t.session_id)?.owner_node === m.node_id)
            .map((t) => ({ ...t, node: m.node_id, host: m.name })),
        )
        .sort((a, b) => b.created_at_ms - a.created_at_ms),
    [machines, sessions],
  );
  const terminal = terminalRef && (terminals.find((t) => t.id === terminalRef.id) || terminalRef);
  const preview = portals.find((p) => p.id === previewId && p.sharing) || null;
  const direct = !chatHome && !!directId && activeSession?.session_id === directId;
  const mark = (key?: string) => {
    if (toast?.action?.untilNavigation) dismissToast();
    navigation.current++;
    pending.current = null;
    if (key)
      setRecent((previous) => {
        const next = [key, ...previous.filter((id) => id !== key)].slice(0, 20);
        try {
          localStorage.setItem("wisp-recent-visits", JSON.stringify(next));
        } catch {
          /* optional */
        }
        return next;
      });
  };
  // Preserve the mounted frame for the lifetime of a private preview in
  // this tab. Never evict another project's unsaved form to make room.
  const rememberPreview = (id: string, route?: PreviewVisit["route"]) => {
    setPreviewId(id);
    setWarm((old) => {
      if (!old.some((visit) => visit.id === id)) return [...old, { id, route }];
      return route ? old.map((visit) => (visit.id === id ? { id, route } : visit)) : old;
    });
  };
  const show = (p: Portal, keep = false, path?: string) => {
    if (!p.sharing || (p.offline && !warm.some((visit) => visit.id === p.id))) {
      open({ kind: "detail", id: p.id });
      return;
    }
    mark("portal:" + p.id);
    open(null);
    closeWorkbench();
    const target = path || (p.local?.state === "failed" ? "/" : undefined);
    rememberPreview(p.id, target ? { node: p.node, port: p.app_port, path: target } : undefined);
    setLayout((prev) => {
      if (prev.keep && prev.side === "terminal" && !keep) return { ...prev, main: "app", front: "app" };
      if ((prev.main === "terminal" || prev.side === "terminal") && keep)
        return { main: "terminal", side: "app", front: "app", keep: true };
      return { main: "work", side: "app", front: "app", keep: keep || (prev.keep && prev.side === "app") };
    });
  };
  const openLocal = (sessionId: string, uri: string, beside = false) => {
    const link = loopback(uri);
    if (!link) return false;
    const session = sessions.get(sessionId);
    if (!session || !eligible(session) || !link.port) {
      showToast(link.error || "Open this session on its host to preview the app.");
      return true;
    }
    const { port, path } = link;
    const matches = portals.filter(
      (p) => p.session_id === sessionId && p.node === session.owner_node && p.app_port === port,
    );
    const known = matches.find((p) => p.operator_only) || matches[0];
    const reveal = (p: Portal) => show(p, beside, path === "/" ? undefined : path);
    if (known) {
      reveal(known);
      return true;
    }
    const node = session.owner_node;
    const project = formatRepoName(session.workspace_path, session.repo_url) || "App";
    mark();
    const generation = navigation.current;
    void (async () => {
      try {
        // Only the port reaches the host. The route stays in this tab until
        // the sandbox requests it. A second click reuses the same portal.
        const p = await command<Portal>(transport, node, {
          action: "open_local",
          session_id: sessionId,
          app_port: port,
          name: project.slice(0, 16) + " :" + port,
        });
        if (!p?.id || p.session_id !== sessionId || p.app_port !== port)
          throw new Error("The host didn’t confirm this preview.");
        await refreshPortals(node);
        if (generation === navigation.current && !document.hidden)
          reveal({ ...p, node, host: session.owner_name });
      } catch (err) {
        if (generation === navigation.current)
          showToast("@" + session.owner_name + " · " + (err as Error).message);
      }
    })();
    return true;
  };
  // Terminal links always belong to their own session. In chat a lead
  // might repeat a worker's URL. Never infer a host from free-form prose
  // or try a private query on several machines to see which responds.
  const localDestination = (sid: string, uri: string, reply: string, offers: WorkerOffer[]) => {
    const parsed = loopback(uri);
    if (!parsed?.port || !lead || lead.session_id !== sid) return;
    const { port } = parsed;
    const linked = references(reply).filter(isApp);
    const apps = portals.filter((p) => {
      const owner = sessions.get(p.session_id);
      return (
        owner &&
        eligible(owner) &&
        owner.thread_id === lead.thread_id &&
        owner.owner_node === p.node &&
        p.app_port === port
      );
    });
    const explicit = apps.filter((app) => linked.some((link) => app.id === link.id));
    if (explicit.length === 1) {
      return { kind: "app", app: explicit[0], path: parsed.path } as const;
    }
    const hosts = new Map(
      apps.map((app) => [
        app.node,
        {
          session: app.session_id,
          node: app.node,
          label: app.name,
          host: app.host,
        },
      ]),
    );
    const workers = new Map<string, SessionSummary>();
    for (const offer of offers) {
      const worker = sessions.get(offer.sid);
      if (
        offer.port !== port ||
        !worker ||
        !eligible(worker) ||
        worker.owner_node !== offer.node ||
        worker.parent_session_id !== sid ||
        worker.thread_id !== lead.thread_id
      )
        continue;
      workers.set(offer.sid, worker);
      if (!hosts.has(offer.node))
        hosts.set(offer.node, {
          session: offer.sid,
          node: offer.node,
          label: worker.title,
          host: worker.owner_name,
        });
    }
    // Only a root address can be associated with an unambiguous offer.
    // Never forward a path or query to a worker based on that offer.
    if (parsed.path === "/" && workers.size === 1 && hosts.size === 1) {
      const [worker] = workers.values();
      if (apps.every((app) => app.session_id === worker.session_id))
        return { kind: "worker", worker, port } as const;
    }
    if (!hosts.has(lead.owner_node)) {
      hosts.set(lead.owner_node, {
        session: sid,
        node: lead.owner_node,
        host: lead.owner_name,
        label: "Main chat",
      });
    }
    if (hosts.size > 1) return { kind: "origin", uri, port, options: [...hosts.values()] } as const;
  };
  const openChatLocal = (sid: string, uri: string, beside: boolean, reply: string, offers: WorkerOffer[]) => {
    const dest = localDestination(sid, uri, reply, offers);
    if (!dest) return openLocal(sid, uri, beside);
    if (dest.kind === "worker") return openLocal(dest.worker.session_id, uri, beside);
    if (dest.kind === "app") show(dest.app, beside, dest.path === "/" ? undefined : dest.path);
    else {
      mark();
      open({ ...dest, beside, options: [...dest.options] });
    }
    return true;
  };
  const openWorkerApp = (id: string, port: number, beside = false) => {
    const worker = sessions.get(id);
    if (
      !worker ||
      !eligible(worker) ||
      !activeSession ||
      worker.thread_id !== activeSession.thread_id ||
      (worker.session_id !== activeSession.session_id &&
        worker.parent_session_id !== activeSession.session_id)
    ) {
      showToast("This worker isn’t available in this conversation.");
      return;
    }
    openLocal(id, "http://localhost:" + port, beside);
  };
  const hide = (dismiss = false) => {
    mark();
    setLayout((prev) => without(prev, "app"));
    if (dismiss) {
      setWarm((old) => old.filter((visit) => visit.id !== previewId));
      setPreviewId(null);
    }
  };
  const showTerminal = (t: TerminalRef, besideApp = false, keep = false) => {
    mark("terminal:" + t.id);
    closeWorkbench();
    open(null);
    setTerminal(t);
    setLayout((prev) => {
      if (besideApp && preview) return { main: "app", side: "terminal", front: "terminal", keep: true };
      if (prev.keep && prev.side === "app" && !keep) return { ...prev, main: "terminal", front: "terminal" };
      return {
        main: "work",
        side: "terminal",
        front: "terminal",
        keep: keep || (prev.keep && prev.side === "terminal"),
      };
    });
  };
  const logsFor = (app: Portal) =>
    terminals.find(
      (t) => t.id === app.terminal_id && t.node === app.node && t.session_id === app.session_id && t.running,
    );
  const showPair = (app: Portal) => {
    const logs = logsFor(app);
    if (!logs || !app.sharing || app.offline) {
      show(app);
      return;
    }
    mark("terminal:" + logs.id);
    mark("portal:" + app.id);
    closeWorkbench();
    open(null);
    rememberPreview(app.id);
    setTerminal(logs);
    setLayout({ main: "app", side: "terminal", front: "app", keep: false });
  };
  const hideTerminal = () => {
    mark();
    setLayout((old) => without(old, "terminal"));
    setTerminal(null);
  };
  const focus = (front: Surface) => {
    if (layout.front === front || (layout.main !== front && layout.side !== front)) return;
    mark();
    setLayout((old) => (old.main === front || old.side === front ? { ...old, front } : old));
  };
  const keep = (tool: Tool) => {
    mark();
    setLayout((old) =>
      old.side === tool
        ? { ...old, keep: !old.keep }
        : { main: old.side || "work", side: tool, front: tool, keep: true },
    );
  };
  const expand = (tool: Tool) => {
    mark();
    setLayout((old) =>
      old.main === tool && !old.side
        ? { main: "work", side: tool, front: tool, keep: false }
        : { main: tool, side: null, front: tool, keep: false },
    );
  };
  const returnToWork = (stay = true) => {
    mark();
    open(null);
    setLayout((prev) =>
      stay && prev.keep && prev.side ? { ...prev, main: "work", front: "work" } : homeLayout,
    );
  };
  const goSession = (session: SessionSummary, full = false) => {
    returnToWork(!full);
    mark("session:" + session.session_id);
    setDirectId(full || !eligible(session) ? null : session.session_id);
    closeWorkbench();
    void selectSession(session.session_id);
  };

  const place: Place = {
    mode: chatHome ? "home" : direct ? "direct" : "full",
    session: activeSession?.session_id || null,
    layout,
    app: layout.main === "app" || layout.side === "app" ? previewId : null,
    terminal: layout.main === "terminal" || layout.side === "terminal" ? terminal?.id || null : null,
  };
  const available = (to: Place) => {
    const owner = to.session && sessions.get(to.session);
    if (to.mode === "home" && (lead?.session_id ?? null) !== to.session) return false;
    if (to.session && (!owner || !eligible(owner))) return false;
    if (to.app && !portals.some((p) => p.id === to.app && p.sharing)) return false;
    if (to.terminal && !terminals.some((t) => t.id === to.terminal)) return false;
    return true;
  };
  const restore = (to: Place) => {
    if (!available(to)) return;
    mark();
    open(null);
    setPaletteOpen(false);
    closeWorkbench();
    if (to.app) rememberPreview(to.app);
    setTerminal(terminals.find((t) => t.id === to.terminal) ?? null);
    setDirectId(to.mode === "direct" ? to.session : null);
    if (to.session !== place.session || to.mode !== place.mode)
      void selectSession(to.session, to.mode === "home");
    setLayout(to.layout);
  };
  const trail = useNavigation(
    place,
    sessionsLoaded && (!chatHome || (lead?.session_id ?? null) === place.session),
    authRequired,
    available,
    restore,
  );
  const back = () => {
    if (!trail.back()) {
      if (layout.front === "terminal") hideTerminal();
      else if (layout.front === "app") hide();
      else {
        returnToWork(false);
        void selectSession(lead?.session_id ?? null, true);
      }
    }
  };
  const newShell = async (session = activeSession, besideApp = false) => {
    if (!session || shellRequest.current) return;
    mark();
    const generation = navigation.current;
    const node = session.owner_node;
    open(null);
    shellRequest.current = true;
    setCreatingShell(true);
    try {
      const command = {
        action: "open",
        session_id: session.session_id,
        request_id: crypto.getRandomValues(new Uint32Array(4)).join("-"),
      };
      const t = await transport.work<LiveTerminal>(node, { op: "terminal", command });
      if (!t?.id || t.session_id !== session.session_id)
        throw new Error("The host did not confirm the terminal.");
      void refresh(node);
      if (generation === navigation.current)
        showTerminal({ ...t, node, host: session.owner_name }, besideApp);
    } catch (e) {
      showToast((e as Error).message);
    } finally {
      shellRequest.current = false;
      setCreatingShell(false);
    }
  };
  const stopTerminal = async (t: TerminalRef) => {
    await transport.work(t.node, {
      op: "terminal",
      command: { action: "stop", session_id: t.session_id, terminal_id: t.id },
    });
    await refresh(t.node);
  };

  function follow(kind: string, id: string, beside: boolean) {
    if (kind === "session") {
      const s = sessions.get(id);
      if (!s) return false;
      goSession(s);
    } else if (kind === "terminal") {
      const t = terminals.find((t) => t.id === id);
      if (!t) return false;
      showTerminal(t, beside && !!preview && (layout.main === "app" || layout.side === "app"), beside);
    } else if (kind === "portal" || kind === "pair") {
      const p = portals.find((p) => p.id === id);
      if (!p) return false;
      if (kind === "pair" && p.terminal_id && p.sharing && !p.offline) {
        const logs = logsFor(p);
        if (!logs && !terminals.some((t) => t.id === p.terminal_id)) return false;
        if (logs) showPair(p);
        else {
          show(p, beside);
          showToast("The server terminal has ended.");
        }
      } else show(p, beside);
    } else return false;
    return true;
  }
  const openLink = (kind: string, id: string, beside = false) => {
    if (follow(kind, id, beside)) return;
    // A streamed answer can beat the host overview containing its new ID.
    // Resolve that exact ID once instead of guessing by title or port.
    mark();
    setFinding({ kind, id, beside, generation: navigation.current, until: Date.now() + 4000 });
    if (kind === "session") void reloadControlPlane();
    else
      for (const host of machines.values()) {
        if (kind === "terminal" || kind === "pair") void refresh(host.node_id);
        if (kind === "pair" || kind === "portal") void refreshPortals(host.node_id);
      }
  };
  useEffect(() => {
    if (!finding) return;
    const { kind, id, beside, generation } = finding;
    if (
      generation !== navigation.current ||
      paletteOpen ||
      authRequired ||
      document.hidden ||
      document.querySelector("dialog[open]") ||
      follow(kind, id, beside)
    ) {
      setFinding(null);
      return;
    }
    // If the app arrives before its terminal, fall back to the up-to-date
    // app at the original deadline. Polls must not restart the wait.
    const timeout = window.setTimeout(
      () => {
        setFinding(null);
        if (navigation.current !== generation || document.hidden || document.querySelector("dialog[open]"))
          return;
        if (finding.kind === "pair" && follow("portal", finding.id, finding.beside))
          showToast("The app opened, but its logs are unavailable.");
        else
          showToast(
            "That " +
              (finding.kind === "portal" || finding.kind === "pair" ? "preview" : finding.kind) +
              " is unavailable.",
          );
      },
      Math.max(0, finding.until - Date.now()),
    );
    return () => window.clearTimeout(timeout);
  }, [finding, sessions, terminals, portals, paletteOpen, authRequired, showToast, layout]);
  // This is a one-turn, device-local invitation. Opening a resource in
  // another browser, replaying history or finishing a background turn never
  // earns permission to replace the person's current view.
  const onPrompt = (s: SessionSummary, prompt: string) => {
    pending.current = null;
    if (
      !/^\s*(?:(?:can|could|would) you\s+)?(?:please\s+)?(?:show me|let me (?:try|test|see)|walk me through|open (?:the |my )?(?:preview|app|terminal|logs))\b/i.test(
        prompt,
      ) ||
      /\bon (?:my |the )?(?:phone|iphone|ipad|laptop|macbook|desktop)\b/i.test(prompt) ||
      layout.side ||
      layout.main !== "work"
    )
      return;
    pending.current = {
      sid: s.session_id,
      after: s.last_seq,
      prompt,
      since: Date.now(),
      until: Date.now() + 120000,
    };
  };
  useEffect(() => {
    const cancel = () => {
      pending.current = null;
    };
    document.addEventListener("visibilitychange", cancel);
    document.addEventListener("input", cancel);
    window.addEventListener("blur", cancel);
    return () => {
      document.removeEventListener("visibilitychange", cancel);
      document.removeEventListener("input", cancel);
      window.removeEventListener("blur", cancel);
    };
  }, []);
  const messages = lead && eventsBySession.get(lead.session_id);
  useEffect(() => {
    const request = pending.current;
    if (!request || !messages || !lead) return;
    if (
      !chatHome ||
      lead.session_id !== request.sid ||
      document.hidden ||
      document.querySelector("dialog[open]") ||
      workbenchOpen ||
      paletteOpen ||
      layout.side ||
      layout.main !== "work" ||
      Date.now() > request.until
    ) {
      pending.current = null;
      return;
    }
    // A worker report can arrive while the lead is preparing the user's
    // preview. It neither requests a new view nor cancels the user's one.
    const prompt = messages.findLast(({ kind }) => kind.type === "prompt_accepted" && !kind.source.session_id);
    if (!prompt || prompt.seq <= request.after || prompt.kind.type !== "prompt_accepted") return;
    if (prompt.kind.text.trim() !== request.prompt.trim()) {
      pending.current = null;
      return;
    }
    const text = messages
      .filter((e) => e.seq > prompt.seq)
      .map((e) =>
        e.kind.type === "message_delta" && !e.kind.parent_call_id && e.kind.channel !== "reasoning"
          ? e.kind.text
          : "",
      )
      .join("");
    const links = references(text);
    const owned = (p: Portal) =>
      p.sharing &&
      !p.operator_only &&
      !p.offline &&
      (p.session_id === lead.session_id ||
        (p.presented_by === lead.session_id &&
          sessions.get(p.session_id)?.parent_session_id === lead.session_id &&
          sessions.get(p.session_id)?.owner_node === p.node));
    // A presentation is a reference to a verified relationship. Support
    // older replies with two links and the new single app-and-logs link.
    const pair =
      /\b(logs?|terminal|console)\b/i.test(request.prompt) &&
      /\b(app|preview|site|website|alongside|beside|side[ -]by[ -]side|together)\b/i.test(request.prompt);
    if (pair && links.length) {
      const ref = links.find(isApp);
      const app = ref && portals.find((p) => p.id === ref.id && owned(p));
      const logs = app && logsFor(app);
      if (
        app &&
        logs &&
        !logs.taken_over &&
        logs.agent_id === lead.session_id &&
        (ref?.kind === "pair" || links.some((link) => link.kind === "terminal" && link.id === logs.id))
      ) {
        showPair(app);
        return;
      }
      if (lead.state === "running" || (ref && (!app || (app.terminal_id && !logs)))) return;
    }
    const match = links.find((link) => link.kind === "terminal" || isApp(link));
    if (match) {
      if (match.kind === "terminal") {
        const t = terminals.find(
          (t) => t.id === match.id && t.running && !t.taken_over && t.agent_id === lead.session_id,
        );
        if (t) showTerminal(t);
      } else {
        const p = portals.find((p) => p.id === match.id && owned(p));
        if (p) show(p);
      }
    } else if (lead.state !== "running" && text && !text.includes("wisp://")) {
      const fresh = portals.filter(
        (p) =>
          owned(p) &&
          p.created_at_ms >= request.since - 1000 &&
          text.toLowerCase().includes(p.name.toLowerCase()),
      );
      if (fresh.length === 1) show(fresh[0]);
    }
  }, [messages, lead, chatHome, portals, sessions, terminals, layout, workbenchOpen, paletteOpen]);

  useEffect(() => {
    if (!paletteOpen) return;
    pending.current = null;
    for (const peer of peers.values()) {
      if (!peer.is_local && !peer.online) continue;
      if (!machines.has(peer.endpoint_id) && !peer.is_local) continue;
      void refresh(peer.endpoint_id);
      if (machines.get(peer.endpoint_id)?.portal_count) void refreshPortals(peer.endpoint_id);
    }
  }, [paletteOpen, refresh, refreshPortals]);
  useEffect(() => {
    if (workbenchOpen && window.matchMedia(compactViewport).matches) setDirectId(null);
    if (workbenchOpen || authRequired) {
      pending.current = null;
      setLayout(homeLayout);
    }
    if (authRequired) {
      setTerminal(null);
      setWarm([]);
      setDirectId(null);
      setPaletteOpen(false);
    }
  }, [workbenchOpen, authRequired, setPaletteOpen]);
  useEffect(() => {
    if (chatHome || activeSession?.session_id !== directId) setDirectId(null);
  }, [activeSession?.session_id, chatHome, directId]);
  useEffect(() => {
    if (terminalRef) {
      const owner = sessions.get(terminalRef.session_id);
      if (
        !owner ||
        !eligible(owner) ||
        owner.owner_node !== terminalRef.node ||
        machines.get(terminalRef.node)?.can_terminal === false
      ) {
        hideTerminal();
      }
    }
  }, [terminalRef, sessions, machines]);
  useEffect(() => {
    if (previewId && !preview) {
      hide(true);
      showToast("Preview ended");
    }
  }, [previewId, preview, showToast]);
  // A deep link may contain a private query string. Never replay it against
  // another app, including on the first render after a change of port.
  const previews = warm.flatMap(({ id, route }) => {
    const portal = portals.find((p) => p.id === id && p.sharing);
    if (!portal) return [];
    const sameApp = route?.node === portal.node && route.port === portal.app_port;
    return [{ portal, route: sameApp ? route : undefined }];
  });
  useEffect(() => {
    if (previews.length === warm.length && previews.every((view, i) => view.route === warm[i].route)) return;
    setWarm((old) => (old === warm ? previews.map(({ portal, route }) => ({ id: portal.id, route })) : old));
  }, [previews, warm]);
  const edited = portals.some((p) => p.local?.edited);
  useEffect(() => {
    if (!edited) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [edited]);
  return {
    layout,
    previews,
    trail,
    back,
    keep,
    expand,
    focus,
    show,
    hide,
    preview,
    terminal,
    terminals,
    recent,
    showTerminal,
    showPair,
    logsFor,
    hideTerminal,
    newShell,
    stopTerminal,
    returnToWork,
    goSession,
    openLink,
    openLocal,
    localDestination,
    openChatLocal,
    openWorkerApp,
    onPrompt,
    creatingShell,
    direct,
  };
}
