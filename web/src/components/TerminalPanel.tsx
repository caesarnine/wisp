import React, { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import "@xterm/xterm/css/xterm.css";
import { formatWorkspaceTail } from "../api";
import { useStore } from "../store";
import { RefreshCw } from "./Icons";

export function XtermSessionView({
  wsUrlBuilder,
  bannerText,
  onExit,
}: {
  wsUrlBuilder: (cols: number, rows: number) => string;
  bannerText?: string;
  onExit?: (code: number) => void;
}) {
  const { theme } = useStore();
  const hostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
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
    const ws = new WebSocket(wsUrlBuilder(cols, rows));
    wsRef.current = ws;
    setStatus("connecting");

    ws.onopen = () => {
      setStatus("connected");
      term.focus();
    };
    ws.onmessage = (evt) => {
      try {
        const msg = JSON.parse(String(evt.data));
        if (msg.type === "output" && typeof msg.data === "string") {
          term.write(msg.data);
        } else if (msg.type === "exited") {
          setStatus("exited");
          const code = Number(msg.code ?? 0);
          term.writeln(`\r\n\x1b[90m[process exited with code ${code}]\x1b[0m`);
          onExit?.(code);
        } else if (msg.type === "error") {
          setStatus("error");
          term.writeln(`\r\n\x1b[31m${msg.message || "Terminal error"}\x1b[0m`);
        }
      } catch {
        term.write(String(evt.data));
      }
    };
    ws.onerror = () => setStatus("error");
    ws.onclose = () => {
      setStatus((cur) => (cur === "connected" ? "exited" : cur));
    };

    const dataDisp = term.onData((data) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "input", data }));
      }
    });

    const ro = new ResizeObserver(() => {
      try {
        fit.fit();
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
        }
      } catch {
        // ignore
      }
    });
    ro.observe(host);

    return () => {
      ro.disconnect();
      dataDisp.dispose();
      try {
        ws.close();
      } catch {
        // ignore
      }
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      wsRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wsUrlBuilder, reconnectTick]);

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
  const { activeSession } = useStore();
  if (!activeSession) return null;

  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  const host = window.location.host;
  const sid = activeSession.session_id;

  const wsTail = formatWorkspaceTail(activeSession.workspace_path);

  return (
    <XtermSessionView
      key={sid}
      wsUrlBuilder={(cols, rows) =>
        `${proto}//${host}/ws/terminal/${encodeURIComponent(sid)}?cols=${cols}&rows=${rows}`
      }
      bannerText={`\x1b[90m# @${activeSession.owner_name || "local"}${wsTail ? ` · ${wsTail}` : ""}\x1b[0m`}
    />
  );
}
