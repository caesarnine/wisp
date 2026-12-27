import { useDelivery } from "../work/delivery";
import { deviceState, tabState } from "../utils/storage";
import React, { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Plus, RefreshCw, Square, Terminal as Prompt } from "lucide-react";
import "@xterm/xterm/css/xterm.css";
import { useStore } from "../store";
import { useWork } from "../work/context";
import type { LiveTerminal } from "../work/model";
import { inCollection } from "../work/model";
import { ClipboardPaste, Copy, Keyboard, List, ArrowUpRight } from "lucide-react";
import type { PtyCallbacks, PtyConnection } from "../transport";

// Only a real reload reuses this view identity. Opening a deep link in
// another tab (even one cloned by the browser) must not take over input.
const viewId = (() => {
  const key = "wisp.shell.view";
  const navigation = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
  const previous = navigation?.type === "reload" && tabState.getItem(key);
  const id = previous || "tab_" + crypto.getRandomValues(new Uint32Array(4)).join("_");
  tabState.setItem(key, id);
  return id;
})();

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

type TerminalRef = LiveTerminal & { node: string; host: string };
const arrowLabels: Record<string, string> = {
  "←": "Left arrow",
  "→": "Right arrow",
  "↑": "Up arrow",
  "↓": "Down arrow",
};

export function XtermSessionView({
  openPty,
  bannerText,
  onExit,
  managed,
}: {
  openPty: (cols: number, rows: number, cb: PtyCallbacks, take?: boolean) => PtyConnection;
  bannerText?: string;
  onExit?: (code: number) => void;
  managed?: TerminalRef;
}) {
  const { theme, sessions, showToast, transport } = useStore();
  const { reveal } = useDelivery();
  const { refresh, projects, current } = useWork();
  const [ctrl, holdCtrl] = useState(false);
  const ctrlRef = useRef(false);
  const [entry, setEntry] = useState<"copy" | "paste" | "commands">();
  const [buffer, setBuffer] = useState("");
  const presets = projects.find((p) => current && inCollection(current.task, p))?.commands || {};
  const openLocal = (address: string) => {
    if (!managed) return false;
    try {
      const url = new URL(address);
      if (!["localhost", "127.0.0.1", "0.0.0.0", "[::1]"].includes(url.hostname)) return false;
      if (!url.port) {
        showToast("Select a development port to preview.");
        return true;
      }
      reveal({ tab: "preview", id: managed.session_id, port: Number(url.port), path: url.pathname });
      return true;
    } catch {
      return false;
    }
  };
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const latest = useRef({ openPty, onExit, refresh, openLocal });
  latest.current = { openPty, onExit, refresh, openLocal };
  const [status, setStatus] = useState<Status>("connecting");
  const [attempt, reconnect] = useState(0);
  const [failure, setFailure] = useState("");
  const [confirm, setConfirm] = useState<false | "stop" | "take">(false);
  const [stopping, setStopping] = useState(false);
  const taking = useRef(false);
  const retries = useRef(0);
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
      if (managed && latest.current.openLocal(uri)) return;
      if (/^https?:\/\//i.test(uri)) window.open(uri, "_blank", "noopener,noreferrer");
    };
    const term = new Terminal({
      linkHandler: { activate },
      cursorBlink: true,
      fontSize: 13,
      lineHeight: 1.35,
      scrollback: 5000,
      screenReaderMode: deviceState.getItem("wisp.terminal-reader") === "1",
      disableStdin: !!managed,
      fontFamily: 'ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace',
      theme: colors(theme),
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon(activate));
    term.open(host);
    termRef.current = term;
    fitRef.current = fit;
    return () => {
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
      if (!writable || disposed || finished) return;
      if (ctrlRef.current && /^[a-z@\[\\\]\^_]$/i.test(value)) {
        ctrlRef.current = false;
        holdCtrl(false);
        conn?.sendInput(String.fromCharCode(value.toUpperCase().charCodeAt(0) & 31));
      } else conn?.sendInput(value);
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
      if (document.hidden || !navigator.onLine || retries.current >= 5) {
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
            onDisconnect: managed
              ? disconnect
              : () => error("Setup disconnected. Check agent status before retrying."),
          },
          take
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
      await transport.work(managed.node, {
        op: "terminal",
        command: {
          action: "stop",
          session_id: managed.session_id,
          terminal_id: managed.id,
        },
      });
      await refresh(managed.node);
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
          ? "Watching · " + owner.driver
          : "View only"
        : status === "connecting"
          ? "Connecting…"
          : status === "exited"
            ? "Exited"
            : status === "reconnecting"
              ? "Reconnecting…"
              : "View disconnected";
  return (
    <div className="shell-console">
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
      {entry && (
        <div className="shell-entry">
          {entry === "commands" && (
            <div className="shell-keys">
              {Object.entries({
                ...{ Status: "git status --short", Diff: "git diff", Location: "pwd" },
                ...presets,
              })
                .filter(([, v]) => v)
                .map(([name, cmd]) => (
                  <button
                    key={name}
                    type="button"
                    title={cmd}
                    onClick={() => {
                      setEntry("paste");
                      setBuffer(cmd);
                    }}
                  >
                    {name}
                  </button>
                ))}
            </div>
          )}
          {entry !== "commands" && (
            <textarea
              className="w-input w-mono"
              rows={3}
              autoFocus
              aria-label={entry === "copy" ? "Terminal text" : "Paste text"}
              placeholder="Paste into the shell…"
              value={buffer}
              readOnly={entry === "copy"}
              onChange={(e) => setBuffer(e.target.value)}
              onFocus={(e) => {
                if (entry === "copy") e.target.select();
              }}
            />
          )}
          <div className="flex items-center gap-2">
            {entry === "paste" && /[\n\r]/.test(buffer) && <span role="alert">Newlines may run commands.</span>}
            <span className="flex-1" />
            <button className="w-btn" onClick={() => setEntry(undefined)}>
              Close
            </button>
            {entry === "copy" && navigator.clipboard && (
              <button
                className="w-btn"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(buffer);
                    setEntry(undefined);
                    showToast("Copied");
                  } catch {
                    showToast("Select and copy the text above.");
                  }
                }}
              >
                Copy
              </button>
            )}
            {entry === "paste" && (
              <button
                className="w-btn w-btn-primary"
                disabled={!buffer || status !== "connected"}
                onClick={() => {
                  termRef.current?.paste(buffer);
                  setEntry(undefined);
                  termRef.current?.focus();
                }}
              >
                Insert text
              </button>
            )}
          </div>
        </div>
      )}
      {status === "connected" && (
        <div className="shell-keys" role="group" aria-label="Terminal keys">
          {keys.map(([label, code]) => (
            <React.Fragment key={label}>
              {label === "Ctrl C" && (
                <button
                  type="button"
                  aria-pressed={ctrl}
                  aria-label="Control · Ctrl"
                  onPointerDown={(e) => e.preventDefault()}
                  onClick={() => {
                    ctrlRef.current = !ctrl;
                    holdCtrl(!ctrl);
                    termRef.current?.focus();
                  }}
                >
                  Ctrl
                </button>
              )}
              <button
                type="button"
                aria-label={arrowLabels[label] || label}
                onPointerDown={(e) => e.preventDefault()}
                onClick={() => {
                  termRef.current?.input(code);
                  termRef.current?.focus();
                }}
              >
                {label}
              </button>
            </React.Fragment>
          ))}
          <button
            title="Paste"
            aria-label="Paste"
            onClick={() => {
              setBuffer("");
              setEntry("paste");
            }}
          >
            <ClipboardPaste size={16} />
          </button>
          <button title="Commands" aria-label="Commands" onClick={() => setEntry("commands")}>
            <List size={16} />
          </button>
        </div>
      )}
      <footer className="shell-footer safe-bottom">
        {confirm && status !== "exited" ? (
          <>
            <span>
              {confirm === "take" ? "Make other views read only?" : "Stop " + managed?.name + " for everyone?"}
            </span>
            <button className="w-btn" onClick={() => setConfirm(false)}>
              Cancel
            </button>
            <button
              className={"w-btn " + (confirm === "take" ? "w-btn-primary" : "w-btn-danger")}
              disabled={stopping}
              onClick={confirm === "take" ? () => retry(true) : stop}
            >
              {confirm === "take" ? "Take over" : "Stop"}
            </button>
          </>
        ) : (
          <>
            <span role="status" data-status={status}>
              {text}
            </span>
            {status === "watching" && (
              <button className="w-btn" onClick={() => setConfirm("take")}>
                Take control
              </button>
            )}
            {managed && (status === "error" || status === "reconnecting") && (
              <button className="w-btn" onClick={() => retry()}>
                <RefreshCw size={13} />
                Reconnect
              </button>
            )}
            <button
              className="nav-icon"
              title="Copy selection or screen"
              aria-label="Copy selection or screen"
              onClick={() => {
                const term = termRef.current;
                if (!term) return;
                const screen = term.buffer.active;
                const selection =
                  term.getSelection() ||
                  Array.from({ length: term.rows }, (_, y) =>
                    screen.getLine(screen.viewportY + y)?.translateToString(true)
                  )
                    .join("\n")
                    .trimEnd();
                setBuffer(selection);
                setEntry("copy");
              }}
            >
              <Copy size={15} />
            </button>
            {status === "connected" && (
              <button
                className="nav-icon shell-keyboard"
                aria-label="Show keyboard"
                onClick={() => termRef.current?.focus()}
              >
                <Keyboard size={17} />
              </button>
            )}
            {managed && (status === "connected" || status === "watching") && (
              <button
                className="nav-icon"
                title="Stop terminal"
                aria-label="Stop terminal"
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

export function TerminalPanel() {
  const { activeSession } = useStore();
  const { machines, workspace, readOnly, errors, refresh } = useWork();
  if (!activeSession) return null;
  const node = workspace?.node || activeSession.owner_node;
  const machine = machines.get(node);
  if (!machine)
    return (
      <div role="status" className="nav-empty">
        {errors.get(node) || "Connecting to host…"}{" "}
        <button className="w-btn" onClick={() => refresh(node)}>
          Retry
        </button>
      </div>
    );
  if (readOnly(node) || machine.can_terminal === false || (workspace && machine.access?.workspace === false)) {
    return <div className="nav-empty">Terminal access is disabled on {machine.name}.</div>;
  }
  if (machine.can_terminal === undefined)
    return <div className="nav-empty">Update Wisp on {machine.name} to use persistent terminals.</div>;
  const target = workspace?.id || activeSession.session_id;
  return (
    <Shells
      key={node + target}
      node={node}
      host={machine.name}
      target={target}
      shells={(machine.terminals || []).filter((t) => t.session_id === target)}
    />
  );
}

function Shells({
  node,
  host,
  target,
  shells,
}: {
  node: string;
  host: string;
  target: string;
  shells: LiveTerminal[];
}) {
  const { transport } = useStore();
  const { refresh, workspace } = useWork();
  const key = "wisp.terminal." + node + "." + target;
  const [selected, pick] = useState(() => deviceState.getItem(key));
  const [busy, starting] = useState(false);
  const [error, fail] = useState("");
  const [created, remember] = useState<LiveTerminal>();
  const all = created && !shells.some((t) => t.id === created.id) ? [created, ...shells] : shells;
  const terminal = all.find((t) => t.id === selected) || all.find((t) => t.running) || all[0];
  const pending = useRef(false);
  const select = (id: string) => {
    pick(id);
    deviceState.setItem(key, id);
  };
  const create = async () => {
    if (pending.current) return;
    pending.current = true;
    starting(true);
    fail("");
    try {
      const id = "open_" + crypto.getRandomValues(new Uint32Array(4)).join("_");
      const t = await transport.work<LiveTerminal>(node, {
        op: "terminal",
        command: {
          session_id: target,
          action: "open",
          request_id: id,
        },
      });
      remember(t);
      select(t.id);
    } catch (err) {
      fail((err as Error).message + " Check the shell list before trying again.");
    } finally {
      await refresh(node);
      starting(false);
      pending.current = false;
    }
  };
  useEffect(() => {
    if (created && shells.some((t) => t.id === created.id)) remember(undefined);
  }, [created, shells]);
  return (
    <div className="shell-list flex flex-1 flex-col min-h-0">
      {error && (
        <p className="px-3 py-2" role="alert">
          {error}
        </p>
      )}
      {terminal ? (
        <>
          <div className="shell-heading flex items-center">
            <select
              className="w-input min-w-0 flex-1"
              aria-label="Terminal"
              value={terminal.id}
              onChange={(e) => select(e.target.value)}
            >
              {all.map((t) => (
                <option value={t.id} key={t.id}>
                  {t.name}
                  {!t.running ? " · exited" : ""} · {host}
                </option>
              ))}
            </select>
            <button className="nav-icon" disabled={busy} title="New shell" aria-label="New shell" onClick={create}>
              <Plus size={16} />
            </button>
          </div>
          <XtermSessionView
            key={terminal.id}
            managed={{ ...terminal, node, host }}
            openPty={(cols, rows, cb, take) =>
              transport.openSessionPty(target, cols, rows, cb, terminal.id, take, node, viewId)
            }
          />
        </>
      ) : (
        <div className="shell-empty">
          <Prompt size={22} />
          <strong>Shell on {host}</strong>
          <p className="task-sub break-all">{workspace?.path || "Private scratch folder"}</p>
          <p>The host keeps this shell running when you leave. Use Stop to end it.</p>
          <button className="w-btn w-btn-primary" disabled={busy} onClick={create}>
            {busy ? "Starting…" : "Open shell"}
            <ArrowUpRight size={15} />
          </button>
        </div>
      )}
    </div>
  );
}
