import React, { useEffect, useImperativeHandle, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Globe, MessageCircle, Plus, RefreshCw, Square, Terminal as Prompt } from "lucide-react";
import "@xterm/xterm/css/xterm.css";
import { formatRepoName, formatWorkspaceTail } from "../api";
import { useStore } from "../store";
import { useWork } from "../work/context";
import type { LiveTerminal } from "../work/model";
import { usePortals } from "../portals/context";
import type { TerminalRef } from "../portals/live";
import { agentName, shellDestination, type Question } from "../portals/model";
import { loopback, registerLocalLinks } from "../portals/loopback";
import { BackButton, PaneControls } from "../portals/Shared";
import type { PtyCallbacks, PtyConnection } from "../transport";

type Status = "connecting" | "connected" | "watching" | "reconnecting" | "exited" | "error";
const keys = [
  ["Esc", "\x1b"],
  ["Tab", "\t"],
  ["Ctrl C", "\x03"],
  ["←", "\x1b[D"],
  ["↑", "\x1b[A"],
  ["↓", "\x1b[B"],
  ["→", "\x1b[C"],
];
function colors(theme: string) {
  return theme === "light"
    ? { background: "#fff", foreground: "#171a21", cursor: "#171a21", selectionBackground: "#c8dbff" }
    : { background: "#101217", foreground: "#eceef2", cursor: "#eef0f4", selectionBackground: "#28476b" };
}

// Never request an agent's private terminal history. The question sheet
// previews a bounded selection or offers just the visible tail for review.
type Capture = () => NonNullable<Question["terminal"]>;
function readScreen(term: Terminal | null): ReturnType<Capture> {
  const selected = term?.getSelection().trim();
  if (selected) return { selected: true, excerpt: selected.slice(0, 4000), clipped: selected.length > 4000 };
  const lines: string[] = [];
  if (term) {
    const buffer = term.buffer.active;
    for (let i = 0; i < term.rows; i++) {
      const row = buffer.getLine(buffer.viewportY + i);
      if (!row) break;
      const text = row.translateToString(true);
      if (row.isWrapped && lines.length) lines[lines.length - 1] += text;
      else lines.push(text);
    }
  }
  const screen = lines.join("\n").trimEnd().split("\n");
  const last = screen.slice(-10).join("\n");
  return { selected: false, excerpt: last.slice(-4000), clipped: screen.length > 10 || last.length > 4000 };
}

// Setup sessions are deliberately temporary. A managed view reconnects only
// by the daemon-issued ID, so retrying can never run a program a second time.
export function XtermSessionView({
  openPty,
  bannerText,
  onExit,
  managed,
  capture,
  besideApp = false,
}: {
  capture?: React.Ref<Capture>;
  openPty: (cols: number, rows: number, cb: PtyCallbacks, take?: boolean) => PtyConnection;
  bannerText?: string;
  onExit?: (code: number) => void;
  managed?: TerminalRef;
  besideApp?: boolean;
}) {
  const { theme, sessions, showToast } = useStore();
  const { refresh } = useWork();
  const { stopTerminal, newShell, creatingShell, openLocal } = usePortals();
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  useImperativeHandle(capture, () => () => readScreen(termRef.current), []);
  const fitRef = useRef<FitAddon | null>(null);
  const latest = useRef({ openPty, onExit, refresh, openLocal });
  latest.current = { openPty, onExit, refresh, openLocal };
  const [status, setStatus] = useState<Status>("connecting");
  const [attempt, reconnect] = useState(0);
  const [failure, setFailure] = useState("");
  const [confirm, setConfirm] = useState<false | "stop" | "take">(false);
  const [appLink, setAppLink] = useState("");
  const [stopping, setStopping] = useState(false);
  const taking = useRef(false);
  const retries = useRef(0);
  const session = managed && sessions.get(managed.session_id);
  const owner = managed?.agent_id && !managed.taken_over && sessions.get(managed.agent_id);
  const retry = (take = false) => {
    taking.current = take;
    retries.current = 0;
    reconnect((a) => a + 1);
  };
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    // A connection is disposable. The screen stays legible and selectable
    // during a network interruption, until the same terminal answers.
    const activate = (_event: MouseEvent, uri: string) => {
      if (managed && latest.current.openLocal(managed.session_id, uri, true)) return;
      if (/^https?:\/\//i.test(uri)) window.open(uri, "_blank", "noopener,noreferrer");
    };
    const term = new Terminal({
      linkHandler: { activate },
      cursorBlink: true,
      fontSize: 13,
      lineHeight: 1.35,
      scrollback: 5000,
      disableStdin: !!managed,
      fontFamily: 'ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace',
      theme: colors(theme),
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    const release = managed && registerLocalLinks(term, activate, setAppLink);
    term.loadAddon(new WebLinksAddon(activate));
    term.open(host);
    termRef.current = term;
    term.attachCustomKeyEventHandler(
      (event) => !((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k"),
    );
    fitRef.current = fit;
    return () => {
      release?.();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, [managed?.id ?? attempt]);
  useEffect(() => {
    const host = hostRef.current;
    const term = termRef.current;
    const fit = fitRef.current;
    if (!host || !term || !fit) return;
    let disposed = false;
    let finished = false;
    let writable = !managed;
    let requestFocus = attempt === 0 || taking.current || retries.current === 0;
    const cancelFocus = () => {
      requestFocus = false;
    };
    document.addEventListener("input", cancelFocus);
    document.addEventListener("pointerdown", cancelFocus);
    let timer = 0;
    let offline = false;
    let conn: PtyConnection | undefined;
    setStatus(managed && attempt && !taking.current ? "reconnecting" : "connecting");
    setFailure("");
    setConfirm(false);
    let attached = false;
    const size = () => {
      if (disposed || !host.clientHeight || !host.clientWidth) return;
      fit.fit();
      if (writable) conn?.resize(term.cols, term.rows);
    };
    size();
    if (bannerText) term.writeln(bannerText);
    const data = term.onData((value) => {
      if (writable && !disposed && !finished) conn?.sendInput(value);
    });
    const observer = new ResizeObserver(size);
    observer.observe(host);
    const focus = () => {
      if (
        requestFocus &&
        host.clientWidth &&
        !matchMedia("(pointer:coarse)").matches &&
        !document.hidden &&
        !document.querySelector("dialog[open]")
      )
        term.focus();
      requestFocus = false;
    };
    const takingControl = taking.current;
    const control = (canWrite: boolean) => {
      if (disposed || finished || offline) return;
      if (!attached && managed && attempt) {
        // Order the reset after any queued writes from the previous socket.
        // A later change of control carries no new history.
        term.write("\x1bc");
      }
      attached = true;
      writable = canWrite;
      term.options.disableStdin = !canWrite;
      if (term.textarea) term.textarea.readOnly = !canWrite;
      setStatus(canWrite ? "connected" : "watching");
      retries.current = 0;
      if (canWrite) {
        size();
        focus();
        if (managed && managed.agent_id && !managed.taken_over && takingControl) {
          showToast("You’re in control. The agent can no longer read or stop this terminal.");
          void latest.current.refresh(managed.node);
        }
      } else term.blur();
    };
    const disconnect = () => {
      if (disposed || finished || timer) return;
      writable = false;
      term.options.disableStdin = true;
      if (term.textarea) term.textarea.readOnly = true;
      offline = true;
      if (retries.current >= 5) {
        setStatus("error");
        return;
      }
      setStatus("reconnecting");
      const ms = Math.min(8000, 500 * 2 ** retries.current++);
      timer = window.setTimeout(() => reconnect((v) => v + 1), ms);
    };
    const error = (message: string) => {
      if (disposed || finished) return;
      setStatus("error");
      setFailure(message || "Couldn’t connect to the terminal.");
      if (managed && /offline|network|timed? ?out|transport|connection|closed/i.test(message)) disconnect();
    };
    // Defer opening until committed. A discarded StrictMode pass must not
    // steal control, open a second setup shell or flash a disconnected state.
    queueMicrotask(() => {
      if (disposed) return;
      const take = taking.current;
      taking.current = false;
      try {
        conn = latest.current.openPty(
          Math.max(20, term.cols),
          Math.max(8, term.rows),
          {
            onOpen: () => {
              if (!managed) control(true);
            },
            onControl: control,
            onOutput: (chunk) => {
              if (!disposed && !finished) term.write(chunk);
            },
            onExited: (code) => {
              if (disposed || finished) return;
              finished = true;
              writable = false;
              term.options.disableStdin = true;
              term.blur();
              setStatus("exited");
              setConfirm(false);
              term.writeln("\r\n\x1b[90m[process exited with code " + code + "]\x1b[0m");
              if (managed) void latest.current.refresh(managed.node);
              latest.current.onExit?.(code);
            },
            onError: error,
            onDisconnect: managed ? disconnect : undefined,
          },
          take,
        );
      } catch (err) {
        error((err as Error).message);
      }
    });
    const online = () => {
      if (!disposed && !finished && offline && !document.hidden) {
        retries.current = 0;
        reconnect((n) => n + 1);
      }
    };
    document.addEventListener("visibilitychange", online);
    window.addEventListener("online", online);
    return () => {
      disposed = true;
      window.removeEventListener("online", online);
      document.removeEventListener("visibilitychange", online);
      document.removeEventListener("input", cancelFocus);
      document.removeEventListener("pointerdown", cancelFocus);
      window.clearTimeout(timer);
      observer.disconnect();
      data.dispose();
      conn?.close();
    };
  }, [attempt, managed?.id]);

  useEffect(() => {
    if (termRef.current) termRef.current.options.theme = colors(theme);
  }, [theme]);
  const stop = async () => {
    if (!managed || stopping) return;
    setStopping(true);
    try {
      await stopTerminal(managed);
      setConfirm(false);
    } catch (err) {
      showToast((err as Error).message);
    } finally {
      setStopping(false);
    }
  };
  const text =
    status === "connected"
      ? managed
        ? "In control"
        : "Shell connected"
      : status === "watching"
        ? owner
          ? "Watching · " + agentName(owner.driver)
          : "View only"
        : status === "connecting"
          ? "Connecting…"
          : status === "exited"
            ? "Exited"
            : status === "reconnecting"
              ? "Reconnecting…"
              : "Connection error";
  return (
    <div className="wl-console">
      <div
        aria-busy={status === "connecting" || status === "reconnecting"}
        data-stale={!!managed && (status === "reconnecting" || status === "error")}
        ref={hostRef}
        className="w-xterm-host flex-1 min-h-0"
        style={{ background: colors(theme).background }}
      />
      {status === "error" && failure && (
        <p className="wc-error" role="alert">
          {failure}
        </p>
      )}
      {managed && status === "connected" && (
        <div className="wl-keys" aria-label="Terminal keys">
          {keys.map(([label, code]) => (
            <button
              type="button"
              key={label}
              onPointerDown={(e) => e.preventDefault()}
              onClick={() => {
                termRef.current?.input(code);
                termRef.current?.focus();
              }}
            >
              {label}
            </button>
          ))}
        </div>
      )}
      <footer className="wl-termfoot safe-bottom">
        {confirm === "take" && status === "watching" ? (
          <div className="wi-take">
            <span role="alert">
              {owner ? agentName(owner.driver) : "The agent"} will permanently lose access to read or stop
              this terminal.
            </span>
            <button className="wc-quiet" onClick={() => setConfirm(false)}>
              Cancel
            </button>
            <button className="wc-solid" onClick={() => retry(true)}>
              Take over
            </button>
          </div>
        ) : confirm === "stop" && status !== "exited" ? (
          <>
            <span>Stop {managed?.name} for everyone?</span>
            <button className="wc-quiet" onClick={() => setConfirm(false)}>
              Cancel
            </button>
            <button className="wc-solid wc-danger" disabled={stopping} onClick={stop}>
              Stop
            </button>
          </>
        ) : (
          <>
            <span role="status" data-status={status}>
              <i />
              {text}
            </span>
            {managed && appLink && (status === "connected" || status === "watching") && (
              <button
                type="button"
                className="wc-quiet wi-local"
                title={"Preview on @" + managed.host}
                aria-label={"Preview port " + loopback(appLink)?.port + " on @" + managed.host}
                onClick={() => openLocal(managed.session_id, appLink, true)}
              >
                <Globe size={14} />:{loopback(appLink)?.port}
              </button>
            )}
            {status === "watching" && (
              <button
                className="wc-soft"
                title={owner ? "End agent access and take control" : "Other viewers will switch to view only"}
                onClick={() => (managed?.agent_id && !managed.taken_over ? setConfirm("take") : retry(true))}
              >
                Take control
              </button>
            )}
            {(status === "error" || status === "reconnecting" || !managed) && (
              <button className="wc-quiet" onClick={() => retry()}>
                <RefreshCw size={13} />
                Reconnect
              </button>
            )}
            {managed && session && (
              <button
                className="wc-quiet"
                aria-label={shellDestination(session)}
                title={shellDestination(session)}
                disabled={creatingShell}
                onClick={() => void newShell(session, besideApp)}
              >
                <Plus size={15} />
                <span>New shell</span>
              </button>
            )}
            {managed && (status === "connected" || status === "watching") && (
              <button
                className="wc-icon"
                aria-label="Stop terminal"
                title="Stop terminal"
                onClick={() => setConfirm("stop")}
              >
                <Square size={13} />
              </button>
            )}
          </>
        )}
      </footer>
    </div>
  );
}

function ManagedView({
  t,
  besideApp = false,
  capture,
}: {
  t: TerminalRef;
  besideApp?: boolean;
  capture?: React.Ref<Capture>;
}) {
  const { transport } = useStore();
  return (
    <XtermSessionView
      key={t.id}
      managed={t}
      capture={capture}
      besideApp={besideApp}
      openPty={(cols, rows, cb, take) => transport.openSessionPty(t.session_id, cols, rows, cb, t.id, take)}
    />
  );
}

export function LiveTerminalPane({ terminal: t }: { terminal: TerminalRef }) {
  const { sessions } = useStore();
  const { groups } = useWork();
  const { layout, preview, focus, show, portals, terminals, showTerminal, askLead, lead } = usePortals();
  const capture = useRef<Capture | null>(null);
  const beside = layout.main === "app" || layout.side === "app";
  const app = beside ? preview : portals.find((p) => p.terminal_id === t.id && p.sharing);
  const logs = app && terminals.find((other) => other.id === app.terminal_id && other.id !== t.id);
  const s = sessions.get(t.session_id);
  const project = app?.terminal_id === t.id
    ? app.name
    : s && (groups.get(s.thread_id)?.task.project || formatRepoName(s.workspace_path, s.repo_url));
  return (
    <section className="wc-viewer wl-terminal" aria-label={t.name + " terminal"}>
      <header className="safe-top wl-pane-head">
        <BackButton tool="terminal" />
        <div className="wl-title" title={s && s.title + " · " + s.workspace_path}>
          <Prompt size={16} />
          <strong>{t.name}</strong>
          <small>
            @{t.host}
            {project && " · " + project}
          </small>
        </div>
        {logs && (
          <button
            className="wc-quiet wl-counterpart"
            aria-label="Logs"
            onClick={() => showTerminal(logs, beside)}
          >
            <Prompt size={15} />
            <span>Logs</span>
          </button>
        )}
        {app && (
          <button
            className={"wc-quiet wl-counterpart" + (beside ? " wl-on-small" : "")}
            aria-label="App"
            onClick={() => (beside ? focus("app") : show(app, true))}
          >
            <Globe size={15} />
            <span>App</span>
          </button>
        )}
        <button
          className="wc-quiet wl-counterpart wi-ask-terminal"
          title={"Ask " + (lead ? agentName(lead.driver) : "lead") + " about this terminal"}
          aria-label="Ask about this terminal"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() =>
            askLead({
              context: {
                label: t.name + " @" + t.host,
                title: s?.title || t.name,
                detail: project || "",
                body: "Terminal " + t.name + " on @" + t.host + "\nSession ID " + t.session_id,
              },
              terminal: capture.current?.(),
            })
          }
        >
          <MessageCircle size={15} />
          <span>Ask</span>
        </button>
        <PaneControls tool="terminal" />
      </header>
      <ManagedView t={t} besideApp={beside} capture={capture} />
    </section>
  );
}

export function TerminalPanel() {
  const { activeSession: s, transport } = useStore();
  const { refresh } = useWork();
  const [opened, setOpened] = useState<TerminalRef | null>(null);
  const [error, setError] = useState("");
  const [attempt, retry] = useState(0);
  const sid = s?.session_id;
  useEffect(() => {
    if (!s) return;
    let disposed = false;
    setError("");
    setOpened(null);
    // With no request ID the host resumes a running shell, even if it
    // was just created from another device or in the live pane.
    void transport
      .work<LiveTerminal>(s.owner_node, { op: "terminal", command: { action: "open", session_id: sid } })
      .then((t) => {
        if (disposed) return;
        if (!t?.id || t.session_id !== sid) throw new Error("The host did not confirm the shell.");
        setOpened({ ...t, node: s.owner_node, host: s.owner_name });
        void refresh(s.owner_node);
      })
      .catch((err) => {
        if (!disposed) setError(err.message);
      });
    return () => {
      disposed = true;
    };
  }, [sid, s?.owner_node, transport, attempt, refresh]);
  if (!s) return null;
  return (
    <div className="wl-embedded">
      {error ? (
        <div className="wc-error" role="alert">
          {error}{" "}
          <button className="wc-outline" onClick={() => retry((n) => n + 1)}>
            Try again
          </button>
        </div>
      ) : opened && opened.session_id === sid ? (
        <>
          <small>
            {opened.name} · {formatWorkspaceTail(s.workspace_path)} @{s.owner_name}
          </small>
          <ManagedView t={opened} />
        </>
      ) : (
        <div className="wc-loading">Opening shell…</div>
      )}
    </div>
  );
}
