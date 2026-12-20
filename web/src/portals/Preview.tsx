import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ChevronLeft,
  Ellipsis,
  Loader2,
  LockKeyhole,
  MessageCircle,
  RefreshCw,
  Terminal,
} from "lucide-react";
import shim from "es-module-shims?raw";
import { useStore } from "../store";
import { useWork } from "../work/context";
import { usePortals } from "./context";
import {
  agentName,
  command,
  compactViewport,
  forView,
  shellDestination,
  portalStatus,
  type Portal,
} from "./model";
import { useEvidence } from "./evidence";
import { BackButton, PaneControls, PortalGlyph } from "./Shared";

interface ResponseBody {
  status: number;
  body: string;
  location: string | null;
  content_type: string;
}

function encodeBody(buffer: ArrayBuffer | null) {
  if (!buffer) return "";
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength > 1048576)
    throw new Error("Invalid request body");
  let raw = "";
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < bytes.length; i += 8192) raw += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(raw);
}

export default function Preview({ portal, route }: { portal: Portal; route?: { path: string } }) {
  const { transport, showToast, sessions, eventsBySession, setPaletteOpen } = useStore();
  const {
    layout,
    ask,
    open,
    lead,
    refresh,
    terminals,
    terminal,
    showTerminal,
    focus,
    newShell,
    creatingShell,
    selectView,
    updateView,
  } = usePortals();
  const frame = useRef<HTMLIFrameElement>(null);
  const [loading, setLoading] = useState(true);
  const [resumed, setResumed] = useState(false);
  const [error, setError] = useState("");
  const [nonce, reload] = useState(0);
  const [history, navigate] = useState([route?.path || "/"]);
  // Leave the user's current DOM intact if an agent reloads a preview
  // while someone is typing. The older frame cannot make new requests.
  const [editing, setEditing] = useState<number | null>(null);
  const version = editing ?? portal.version;
  const stale = version !== portal.version;
  const [pending, setPending] = useState<"reload" | "back" | { path: string } | null>(null);
  const lastRoute = useRef(route);
  const apply = (action: NonNullable<typeof pending>) => {
    setPending(null);
    setEditing(null);
    if (action === "reload") reload((n) => n + 1);
    else if (action === "back") navigate((prev) => prev.slice(0, -1));
    else navigate((prev) => [...prev.slice(-19), action.path]);
  };
  const go = (action: NonNullable<typeof pending>) => {
    if (editing != null) setPending(action);
    else apply(action);
  };
  const state = useRef<unknown>(null);
  const bridge = useRef<MessagePort | null>(null);
  const lastChoice = useRef<string | undefined>(undefined);
  const path = history[history.length - 1];
  // A new build replaces the document, but still belongs to the same
  // viewer. The daemon clears its report and rejects prior-version events.
  // Navigation, manual reload and switching apps start a separate view.
  const viewId = useMemo(() => crypto.getRandomValues(new Uint32Array(4)).join("-"), [nonce, path]);
  // This iframe only handles choices for this exact viewer. The selected
  // device in chat may be a different one.
  const p = portal.views?.some((v) => v.view_id === viewId)
    ? forView(portal, viewId)
    : {
        ...portal,
        version,
        viewer: stale
          ? null
          : {
              view_id: viewId,
              device: matchMedia(compactViewport).matches
                ? ("phone" as const)
                : window.innerWidth < 1000
                  ? ("tablet" as const)
                  : ("desktop" as const),
              seen_at_ms: Date.now(),
            },
        taps: 0,
        last_tap: null,
        report: null,
        trace: null,
        choice: null,
      };
  const health = portalStatus(p);
  const impaired = health.tone === "warn" && !["Issue", "Check"].includes(health.label);
  const evidence = useEvidence(p.id, viewId, frame, bridge);
  const session = sessions.get(p.session_id);
  const relevantLead = lead && (lead.session_id === p.session_id || lead.session_id === session?.parent_session_id);
  const prompts = relevantLead ? eventsBySession.get(lead.session_id) : undefined;
  const promptSeq = useMemo(
    () => prompts?.findLast(({ kind }) => kind.type === "prompt_accepted" && !kind.source.session_id)?.seq,
    [prompts],
  );
  const latest = useRef({ go, focus, stale, promptSeq });
  latest.current = { go, focus, stale, promptSeq };
  useEffect(() => {
    updateView(p.id, {
      id: viewId,
      version,
      edited: editing != null,
      state: loading ? "loading" : error ? "failed" : "ready",
    });
  }, [p.id, viewId, version, editing, loading, error, updateView]);
  useEffect(() => () => updateView(p.id, null), [p.id, updateView]);
  useEffect(() => {
    if (!route || route === lastRoute.current) return;
    lastRoute.current = route;
    if (route.path !== "/" && route.path !== path) go(route);
    else if (error) go("reload");
  }, [route]);
  const { machines } = useWork();
  const logs = terminals.find((t) => t.id === p.terminal_id && t.session_id === p.session_id);
  const other =
    (layout.main === "terminal" || layout.side === "terminal") && terminal?.session_id === p.session_id
      ? terminal
      : null;
  const shell = terminals.find((t) => !t.agent_id && t.session_id === p.session_id && t.running);
  const label = other && other.id !== logs?.id ? "Terminal" : logs ? "Logs" : shell ? "Shell" : "New shell";
  const destination = label === "New shell" && session ? shellDestination(session) : label;
  const openTerminal = () => {
    if (other) focus("terminal");
    else if (logs || shell) showTerminal((logs || shell)!, true);
    else if (session) void newShell(session, true);
  };

  // Install the listener synchronously and give each frame its URL on
  // insertion. Navigating a mounted about:blank iframe adds a joint history
  // entry in WebKit, so Back would produce a blank page instead of the shell.
  useLayoutEffect(() => {
    const el = frame.current!;
    const device = matchMedia(compactViewport).matches
      ? "phone"
      : window.innerWidth < 1000
        ? "tablet"
        : "desktop";
    let disposed = false;
    let busy = false;
    let taps = 0;
    let launched = false;
    const rpc = <T,>(action: string, data: Record<string, unknown> = {}) =>
      command<T>(transport, p.node, {
        ...data,
        action,
        portal_id: p.id,
        version: p.version,
      });
    const visit = (event: string) => rpc("visit", { event, device, view_id: viewId });
    const fail = (e: unknown) => {
      if (disposed) return;
      setError(e instanceof Error ? e.message : "The app could not load.");
      setLoading(false);
    };
    setLoading(true);
    setResumed(false);
    setError("");
    const timeout = window.setTimeout(() => fail(new Error("The app took too long to load.")), 25000);
    // Keep the app and its HMR connection alive while it is tucked away.
    // Only a visible app should advertise itself as a target for a tap.
    let registered = false;
    let foreground = true;
    let lastRequest = latest.current.promptSeq;
    const visible = () => !document.hidden && !!el.clientWidth;
    const syncVisibility = (heartbeat = false) => {
      if (disposed || !registered || busy || latest.current.stale) return;
      const next = visible();
      if (next === foreground && !(heartbeat && next)) return;
      const changed = foreground !== next;
      foreground = next;
      // A newer answer in chat can refer to new data while a tucked-away
      // app still shows its previous result. Never reload over a form.
      if (changed && next && lastRequest != null && (latest.current.promptSeq ?? 0) > lastRequest)
        setResumed(true);
      busy = true;
      void visit(next ? "ping" : "background")
        .then(() => {
          if (changed && !disposed) void refresh(p.node);
        })
        .catch(() => {
          if (!disposed) void refresh(p.node);
        })
        .finally(() => {
          busy = false;
          if (!disposed && foreground !== visible()) syncVisibility();
        });
    };
    const updateVisibility = () => syncVisibility();
    const observer = new ResizeObserver(updateVisibility);
    observer.observe(el);
    document.addEventListener("visibilitychange", updateVisibility);
    const ping = window.setInterval(() => syncVisibility(true), 7000);
    const connect = async (event: MessageEvent) => {
      if (
        disposed ||
        event.source !== el.contentWindow ||
        event.origin !== "null" ||
        event.data !== "wisp-preview#" + viewId ||
        !event.ports[0]
      )
        return;
      // Dev tools and routers can trigger location.reload() in the sandbox.
      // Start a fresh view (and release the previous one) on that handshake.
      if (launched) {
        event.ports[0].close();
        setEditing(null);
        reload((i) => i + 1);
        return;
      }
      launched = true;
      const port = event.ports[0];
      bridge.current = port;
      try {
        await visit("open");
      } catch (err) {
        fail(err);
        return;
      }
      if (disposed) return;
      registered = true;
      syncVisibility();
      void refresh(p.node);
      port.onmessage = async ({ data }) => {
        if (disposed || !data || typeof data !== "object") return;
        const id = data.id;
        try {
          switch (data.type) {
            case "edited":
              setEditing(version);
              return;
            case "focus":
              if (el.clientWidth && !document.querySelector("dialog[open]")) latest.current.focus("app");
              return;
            case "evidence":
              evidence.receive(data);
              return;
            case "ready":
              window.clearTimeout(timeout);
              setLoading(false);
              setError("");
              return;
            case "failure":
              window.clearTimeout(timeout);
              fail(new Error(String(data.message).slice(0, 250)));
              return;
            case "jump":
              if (el.clientWidth && document.activeElement === el && !document.querySelector("dialog[open]"))
                setPaletteOpen(true);
              return;
            case "blocked":
              showToast("Only links and requests within this app are available.");
              return;
            case "navigate":
              if (
                typeof data.path === "string" &&
                data.path.startsWith("/") &&
                !/^\/\/|[\\\s]/.test(data.path) &&
                data.path.length <= 8192
              ) {
                latest.current.go(data.path === path ? "reload" : { path: data.path });
              }
              return;
            case "tap":
              if (visible() && Date.now() - taps > 100) {
                taps = Date.now();
                void visit("tap")
                  .then(() => refresh(p.node))
                  .catch(() => {});
              }
              return;
            case "save": {
              // State lives only with this mounted preview, never in the daemon or prompt.
              const text = JSON.stringify(data.value);
              if (!text || text.length > 32768) throw new Error("Preview state must be at most 32 KiB");
              state.current = JSON.parse(text);
              break;
            }
            case "report":
              await rpc("report", { card: data.card, view_id: viewId });
              void refresh(p.node);
              break;
            case "socket": {
              const socket = data.socket;
              if (socket.op === "send" && socket.binary) socket.data = encodeBody(socket.data);
              const result = await rpc<{ event: string }>("socket", { view_id: viewId, socket });
              if (!disposed && result.event === "close" && socket.op !== "close") void refresh(p.node);
              if (!disposed) port.postMessage({ id, result });
              return;
            }
            case "fetch": {
              const req = data.request;
              const requestedAt = latest.current.promptSeq;
              // A frame cannot override the RPC action, portal, host or version.
              const result = await rpc<ResponseBody>("fetch", {
                view_id: viewId,
                request: {
                  method: req.method,
                  path: req.path,
                  accept: req.accept,
                  content_type: req.content_type,
                  body: encodeBody(req.body),
                  asset: req.asset === true,
                },
              });
              if (disposed) return;
              if (!req.asset && result.status >= 200 && result.status < 300 && requestedAt === latest.current.promptSeq) {
                lastRequest = requestedAt;
                setResumed(false);
              }
              const raw = atob(result.body);
              const body = new Uint8Array(raw.length);
              for (let i = 0; i < raw.length; i++) body[i] = raw.charCodeAt(i);
              port.postMessage({ id, result: { ...result, body: body.buffer } }, [body.buffer]);
              return;
            }
            default:
              return;
          }
          port.postMessage({ id, result: true });
        } catch (err) {
          port.postMessage({ id, error: (err as Error).message });
        }
      };
      port.postMessage({ type: "launch", shim, path, port: p.app_port, state: state.current });
    };
    window.addEventListener("message", connect);
    return () => {
      disposed = true;
      window.clearTimeout(timeout);
      window.clearInterval(ping);
      observer.disconnect();
      document.removeEventListener("visibilitychange", updateVisibility);
      window.removeEventListener("message", connect);
      bridge.current?.close();
      bridge.current = null;
      if (launched) void visit("leave").catch(() => {});
    };
  }, [transport, p.id, p.version, p.app_port, p.node, nonce, path, viewId, refresh, showToast]);

  useEffect(() => {
    const choice = p.choice;
    if (loading || !choice || choice.id === lastChoice.current || choice.view_id !== viewId) return;
    lastChoice.current = choice.id;
    bridge.current?.postMessage({ type: "choice", option: choice.option_id });
  }, [p.choice, viewId, loading]);

  return (
    <section className="wc-viewer" aria-label={`${p.name} private preview`}>
      <header className="safe-top wl-pane-head">
        <BackButton tool="app" />
        {history.length > 1 && (
          <button className="wc-icon" onClick={() => go("back")} aria-label="Previous page">
            <ChevronLeft size={17} />
          </button>
        )}
        <div className="wl-title" title={p.name + " @" + p.host}>
          <PortalGlyph size={16} />
          <strong>{p.name}</strong>
          <small>
            @{p.host}
            {p.binding?.connected && " · " + (p.binding.label || p.binding.source.service)}
          </small>
        </div>
        {session && machines.get(p.node)?.can_terminal !== false && (
          <button
            className={"wc-quiet wl-counterpart" + (other ? " wl-on-small" : "")}
            title={destination}
            aria-label={destination}
            disabled={creatingShell}
            onClick={openTerminal}
          >
            <Terminal size={15} />
            <span>{label}</span>
          </button>
        )}
        <button
          className="wc-icon"
          onClick={() => go("reload")}
          disabled={p.offline}
          title="Reload"
          aria-label="Reload"
        >
          <RefreshCw size={16} />
        </button>
        <button
          className="wc-icon"
          onClick={() => open({ kind: "detail", id: p.id })}
          aria-label="Preview details"
        >
          <Ellipsis size={17} />
        </button>
        <PaneControls tool="app" />
      </header>
      <div className="wc-viewport">
        <iframe
          key={viewId + ":" + version}
          src={"/portal/#" + viewId}
          title={p.name}
          ref={frame}
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
        />
        {(loading || error) && (
          <div className="wc-view-state" role="status">
            {error ? (
              <>
                <strong>Couldn’t open {p.name}</strong>
                <p>{error}</p>
                <button className="wc-outline" onClick={() => go("reload")}>
                  <RefreshCw size={14} />
                  Try again
                </button>
              </>
            ) : (
              <>
                <Loader2 size={19} className="w-spin" />
                Opening {p.name}…
              </>
            )}
          </div>
        )}
      </div>
      {evidence.picking ? (
        <footer className="safe-bottom wi-pickbar">
          <strong>Select an element in {p.name}</strong>
          <button className="wc-quiet" onClick={evidence.cancel}>
            Cancel
          </button>
        </footer>
      ) : pending || stale ? (
        <footer className="safe-bottom wi-pickbar" role="status" data-discard={!!pending}>
          <strong>
            {pending ? "Discard this page’s edits?" : "Update ready · Your edits are still here"}
          </strong>
          {pending && (
            <button className="wc-quiet" onClick={() => setPending(null)}>
              Keep editing
            </button>
          )}
          <button
            className={"wc-solid" + (pending ? " wc-danger" : "")}
            onClick={() => (pending ? apply(pending) : go("reload"))}
          >
            {pending ? "Discard edits" : "Reload"}
          </button>
        </footer>
      ) : (
        <footer className="safe-bottom">
          {impaired && !error ? (
            <button
              className="wl-evidence"
              data-tone="warning"
              title={health.detail}
              onClick={() => (p.offline ? void refresh(p.node) : open({ kind: "detail", id: p.id }))}
            >
              <strong>{health.label}</strong>
              <span>{health.detail}</span>
            </button>
          ) : p.report && !error ? (
            <button
              className="wl-evidence"
              data-tone={p.report.data.tone}
              title={p.report.data.detail}
              onClick={() => {
                selectView(p.id, viewId);
                open({ kind: "trace", id: p.id });
              }}
            >
              <strong>{p.report.data.title}</strong>
              <span>{p.report.data.detail}</span>
            </button>
          ) : resumed && relevantLead && !loading && !error && !p.operator_only ? (
            <span className="wl-resumed">
              <LockKeyhole size={13} />
              <span>Previous view</span>
              <button
                className="wc-quiet"
                title="Reload the previous view. This may reset your selections."
                aria-label="Reload previous view"
                onClick={() => go("reload")}
              >
                Reload
              </button>
            </span>
          ) : (
            <span>
              <LockKeyhole size={13} />
              {p.operator_only ? "This operator only" : "Private preview"}
            </span>
          )}
          {!impaired && !error && p.report?.data.tone === "warning" && lead ? (
            <button className="wc-solid wl-fix" onClick={() => ask(p, "fix")}>
              <MessageCircle size={14} />
              Ask to fix
            </button>
          ) : (
            <button className="wc-soft" onClick={() => ask(p)}>
              <MessageCircle size={15} />
              Ask {lead ? agentName(lead.driver) : "lead"}
            </button>
          )}
        </footer>
      )}
    </section>
  );
}
