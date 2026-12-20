import React, { useCallback, useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import "@xterm/xterm/css/xterm.css";
import { formatWorkspaceTail } from "../api";
import { useStore } from "../store";
import type { PtyCallbacks, PtyConnection } from "../transport";
import { RefreshCw } from "./Icons";

export function XtermSessionView({
  openPty,
  bannerText,
  onExit,
}: {
  openPty: (cols: number, rows: number, cb: PtyCallbacks) => PtyConnection;
  bannerText?: string;
  onExit?: (code: number) => void;
}) {
  const { theme } = useStore();
  const hostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const connRef = useRef<PtyConnection | null>(null);
  const [status, setStatus] = useState<"connecting" | "connected" | "exited" | "error">("connecting");
  const [reconnectTick, setReconnectTick] = useState(0);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const term = new Terminal({
      cursorBlink: true,
      fontSize: 12.5,
      lineHeight: 1.35,
      fontFamily: 'ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace',
      theme:
        theme === "light"
          ? {
              background: "#ffffff",
              foreground: "#111318",
              cursor: "#17191f",
              selectionBackground: "rgba(37, 99, 235, 0.18)",
            }
          : {
              background: "#0e1015",
              foreground: "#eceef2",
              cursor: "#eef0f4",
              selectionBackground: "rgba(96, 165, 250, 0.24)",
            },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon());
    term.open(host);
    fit.fit();

    termRef.current = term;
    fitRef.current = fit;

    if (bannerText) {
      term.writeln(bannerText);
    }

    const cols = Math.max(40, term.cols || 90);
    const rows = Math.max(12, term.rows || 24);
    let exitedOnce = false;
    setStatus("connecting");

    const conn = openPty(cols, rows, {
      onOpen: () => {
        setStatus("connected");
        term.focus();
      },
      onOutput: (data) => {
        setStatus((cur) => (cur === "connecting" ? "connected" : cur));
        term.write(data);
      },
      onExited: (code) => {
        if (exitedOnce) return;
        exitedOnce = true;
        setStatus("exited");
        term.writeln(`\r\n\x1b[90m[process exited with code ${code}]\x1b[0m`);
        onExit?.(code);
      },
      onError: (message) => {
        setStatus("error");
        term.writeln(`\r\n\x1b[31m${message || "Terminal error"}\x1b[0m`);
      },
    });
    connRef.current = conn;

    const dataDisp = term.onData((data) => {
      conn.sendInput(data);
    });

    const ro = new ResizeObserver(() => {
      try {
        fit.fit();
        conn.resize(term.cols, term.rows);
      } catch {
        // ignore
      }
    });
    ro.observe(host);

    return () => {
      ro.disconnect();
      dataDisp.dispose();
      try {
        conn.close();
      } catch {
        // ignore
      }
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      connRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openPty, reconnectTick]);

  // Update xterm colors when theme toggles without killing PTY
  useEffect(() => {
    if (!termRef.current) return;
    termRef.current.options.theme =
      theme === "light"
        ? { background: "#ffffff", foreground: "#111318", cursor: "#17191f" }
        : { background: "#0e1015", foreground: "#eceef2", cursor: "#eef0f4" };
  }, [theme]);

  return (
    <div className="flex flex-col flex-1 min-h-0">
      <div
        className="flex items-center justify-between px-3 py-1 border-b text-[11px] shrink-0"
        style={{ borderColor: "var(--w-border)", background: "var(--w-bg-elev)" }}
      >
        <span className="flex items-center gap-1.5 w-muted">
          <span
            className="w-2 h-2 rounded-full"
            style={{
              background:
                status === "connected"
                  ? "var(--w-green)"
                  : status === "connecting"
                    ? "var(--w-amber)"
                    : "var(--w-muted)",
            }}
          />
          <span>
            {status === "connected"
              ? "Shell connected"
              : status === "connecting"
                ? "Connecting…"
                : status === "error"
                  ? "Connection error"
                  : "Disconnected"}
          </span>
        </span>
        <button
          type="button"
          onClick={() => setReconnectTick((t) => t + 1)}
          className="w-btn w-btn-ghost w-btn-xs"
        >
          <RefreshCw size={11} />
          <span>Reconnect</span>
        </button>
      </div>
      <div
        ref={hostRef}
        className="w-xterm-host flex-1 min-h-0"
        style={{ background: theme === "light" ? "#ffffff" : "#0e1015" }}
      />
    </div>
  );
}

export function TerminalPanel() {
  const { activeSession, transport } = useStore();
  const sid = activeSession?.session_id || "";

  const openPty = useCallback(
    (cols: number, rows: number, cb: PtyCallbacks) => transport.openSessionPty(sid, cols, rows, cb),
    [transport, sid]
  );

  if (!activeSession) return null;

  const wsTail = formatWorkspaceTail(activeSession.workspace_path);

  return (
    <XtermSessionView
      key={sid}
      openPty={openPty}
      bannerText={`\x1b[90m# @${activeSession.owner_name || "local"}${wsTail ? ` · ${wsTail}` : ""}\x1b[0m`}
    />
  );
}
