import React, { useMemo, useState } from "react";
import { isLocalhostOrigin } from "../api";
import { useStore } from "../store";
import type { PortTunnelInfo } from "../types";
import { collectSessionPorts } from "../utils/inbox";
import { ExternalLink, Globe, RefreshCw, Square } from "./Icons";

const COMMON_PORTS = [3000, 5173, 8080, 4321, 8000];

export function PreviewPanel() {
  const { activeSession, eventsBySession, tunnels, transport, refreshTunnels, showToast } = useStore();
  const [portInput, setPortInput] = useState("");
  const [mode, setMode] = useState<"proxy" | "direct">("proxy");
  const [tunnel, setTunnel] = useState<PortTunnelInfo | null>(null);
  const [subpath, setSubpath] = useState("/");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  const isLocalOrigin = isLocalhostOrigin();
  const events = activeSession ? eventsBySession.get(activeSession.session_id) || [] : [];
  const detectedPorts = useMemo(
    () => collectSessionPorts(activeSession || undefined, events, tunnels),
    [activeSession, events, tunnels]
  );

  if (!activeSession) return null;

  if (transport.mode === "iroh") {
    return (
      <div className="flex-1 flex flex-col items-center justify-center p-6 text-center space-y-2.5">
        <Globe size={22} className="w-muted opacity-60" />
        <div className="text-xs font-medium">Local port preview requires a local Wisp daemon</div>
        <div className="text-[11.5px] w-muted max-w-xs leading-relaxed">
          Browser-direct Iroh sessions stream timelines, diffs, approvals, files, and terminals end-to-end encrypted,
          but browsers cannot bind local TCP sockets for HTTP reverse-proxying. Run <code className="w-mono">wisp forward</code> locally or open Wisp over Tailscale for live dev-server iframes.
        </div>
      </div>
    );
  }

  const openPort = async (port: number, nextSubpath = "/") => {
    if (!Number.isFinite(port) || port < 1 || port > 65535) return;
    setPortInput(String(port));
    setSubpath(nextSubpath || "/");
    setLoading(true);
    setError(null);
    try {
      const info = await transport.openTunnel(
        activeSession.owner_node,
        port,
        `preview@${activeSession.owner_name || "local"}`
      );
      setTunnel(info);
      refreshTunnels();
    } catch (err) {
      setTunnel(null);
      setError((err as Error).message);
      showToast(`Preview failed: ${(err as Error).message}`);
    } finally {
      setLoading(false);
    }
  };

  const stopTunnel = async () => {
    if (!tunnel) return;
    try {
      await transport.closeTunnel(tunnel.tunnel_id);
      setTunnel(null);
      refreshTunnels();
      showToast(`Stopped preview :${tunnel.remote_port}`);
    } catch (err) {
      showToast(`Stop failed: ${(err as Error).message}`);
    }
  };

  const cleanSub = (subpath || "/").replace(/^\/+/, "");
  const effectiveMode = isLocalOrigin ? mode : "proxy";
  const iframeUrl = tunnel
    ? effectiveMode === "direct"
      ? `${tunnel.local_url}/${cleanSub}`
      : `${tunnel.preview_path}${cleanSub}`
    : null;

  return (
    <div className="flex flex-col flex-1 min-h-0">
      {/* Toolbar */}
      <div
        className="px-2.5 py-2 border-b space-y-2 shrink-0"
        style={{ borderColor: "var(--w-border)", background: "var(--w-bg-elev)" }}
      >
        <div className="flex items-center gap-1.5 flex-wrap">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              openPort(Number(portInput));
            }}
            className="flex items-center gap-1.5 flex-1 min-w-[140px]"
          >
            <span className="text-[11px] w-mono w-muted shrink-0">
              @{activeSession.owner_name || "local"}:
            </span>
            <input
              type="number"
              min={1}
              max={65535}
              value={portInput}
              onChange={(e) => setPortInput(e.target.value)}
              placeholder="3000"
              className="w-input h-7 w-24 text-xs w-mono"
            />
            <button type="submit" disabled={loading || !portInput} className="w-btn w-btn-primary w-btn-xs h-7">
              {loading ? "…" : "Open"}
            </button>
          </form>

          {tunnel && (
            <div className="flex items-center gap-1">
              {isLocalOrigin && (
                <div className="inline-flex w-segment rounded-md text-[11px]">
                  <button
                    type="button"
                    onClick={() => setMode("proxy")}
                    data-active={effectiveMode === "proxy"}
                    className="w-segment-item px-1.5 py-0.5 rounded-[4px]"
                  >
                    Proxy
                  </button>
                  <button
                    type="button"
                    onClick={() => setMode("direct")}
                    data-active={effectiveMode === "direct"}
                    className="w-segment-item px-1.5 py-0.5 rounded-[4px]"
                  >
                    Direct
                  </button>
                </div>
              )}
              <button
                type="button"
                onClick={() => setReloadNonce((n) => n + 1)}
                className="w-btn w-btn-ghost w-btn-xs px-1.5"
                title="Reload preview"
              >
                <RefreshCw size={11} />
              </button>
              {iframeUrl && (
                <a
                  href={iframeUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="w-btn w-btn-ghost w-btn-xs px-1.5"
                  title="Open in new tab"
                >
                  <ExternalLink size={11} />
                </a>
              )}
              <button
                type="button"
                onClick={stopTunnel}
                className="w-btn w-btn-danger w-btn-xs px-1.5"
                title="Close port tunnel"
              >
                <Square size={10} fill="currentColor" />
              </button>
            </div>
          )}
        </div>

        {/* Detected + common ports */}
        <div className="flex items-center gap-1 flex-wrap">
          {detectedPorts.map((p) => (
            <button
              key={p.port}
              type="button"
              onClick={() => openPort(p.port, p.subpath)}
              className="w-btn w-btn-xs w-mono"
              style={{
                borderColor: tunnel?.remote_port === p.port ? "var(--w-border-strong)" : undefined,
                background: tunnel?.remote_port === p.port ? "var(--w-bg-active)" : undefined,
                color: p.activeTunnel ? "var(--w-green)" : undefined,
              }}
            >
              {p.activeTunnel ? "● " : ""}:{p.port}
              {p.label ? ` (${p.label})` : ""}
            </button>
          ))}
          {detectedPorts.length === 0 &&
            COMMON_PORTS.map((p) => (
              <button
                key={p}
                type="button"
                onClick={() => openPort(p)}
                className="w-btn w-btn-ghost w-btn-xs w-mono"
              >
                :{p}
              </button>
            ))}
        </div>
      </div>

      {/* Preview Frame or Placeholder */}
      {iframeUrl ? (
        <iframe
          key={`${iframeUrl}#${reloadNonce}`}
          src={iframeUrl}
          title={`Preview :${tunnel?.remote_port}`}
          className="flex-1 w-full border-0 bg-white"
        />
      ) : (
        <div className="flex-1 flex flex-col items-center justify-center p-6 text-center space-y-2">
          <Globe size={22} className="w-muted opacity-60" />
          <div className="text-xs font-medium">
            {error ? "Could not reach port" : `Preview @${activeSession.owner_name || "local"}`}
          </div>
          <div className="text-[11.5px] w-muted max-w-xs">
            {error ||
              "Enter a dev server port above or click a detected port chip to stream it live over Iroh."}
          </div>
        </div>
      )}
    </div>
  );
}
