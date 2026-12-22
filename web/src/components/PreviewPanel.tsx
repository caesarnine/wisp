import { deviceState, tabState } from "../utils/storage";
import { PreviewCapture } from "../work/PreviewCapture";
import { useDelivery } from "../work/delivery";
import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import { ArrowUpRight, ChevronRight, ExternalLink, Globe, RefreshCw, Square, Terminal, X } from "lucide-react";
import { isLocalhostOrigin } from "../api";
import { useStore } from "../store";
import { useWork } from "../work/context";
import type { PortTunnelInfo } from "../types";
import { collectSessionPorts } from "../utils/inbox";

interface Port {
  port: number;
  label: string;
  path: string;
  active?: boolean;
}
const common = [3000, 5173, 8080, 8000];

export function PreviewPanel() {
  const { activeSession, eventsBySession, tunnels, transport, refreshTunnels, openWorkbench } = useStore();
  const { workspace, machines, readOnly, refresh } = useWork();
  const { states, check, reload: reloadGit, focus, reveal } = useDelivery();
  const runs = workspace ? states.get(workspace.id)?.data?.validation?.items : [];
  const servers = runs?.filter((r) => r.status === "running" && r.name === "Start server") || [];
  const node = workspace?.node || activeSession?.owner_node || "";
  const host = workspace?.host || activeSession?.owner_name;
  const target = workspace?.id || activeSession?.session_id;
  const machine = machines.get(node);
  const viewKey = "wisp.preview." + node + "." + target;
  const key = viewKey + ".port";
  const [value, changePort] = useState(() => tabState.getItem(key) || "");
  const input = (next: string) => {
    changePort(next);
    try {
      tabState.setItem(key, next);
    } catch {
      /* Keep the in-memory selection. */
    }
  };
  const [selected, pick] = useState<PortTunnelInfo>();
  const [saved, restore] = useState(() => tabState.getItem(viewKey));
  const [path, change] = useState(() => tabState.getItem(viewKey + ".path") || "/");
  const [requested, request] = useState("/");
  useLayoutEffect(() => {
    if (focus?.tab !== "preview" || focus.id !== target) return;
    pick(undefined);
    restore(null);
    tabState.removeItem(viewKey);
    input(String(focus.port));
    request(focus.path || "/");
    reveal();
  }, [focus, target, reveal]);
  const [error, fail] = useState("");
  const [nonce, reload] = useState(0);
  const [busy, wait] = useState(false);
  const local = isLocalhostOrigin();
  const [direct, route] = useState(local);
  const canTunnel = transport.mode !== "iroh" && !readOnly(node) && machine?.access?.tunnel !== false;
  const shells = (machine?.terminals || []).filter((t) => t.session_id === target);
  const services = useMemo(() => {
    const found = new Map<number, Port>();
    const agents = workspace ? workspace.agents : activeSession ? [activeSession] : [];
    for (const s of agents) {
      const ports = collectSessionPorts(s, eventsBySession.get(s.session_id) || [], []);
      for (const p of ports) found.set(p.port, { port: p.port, label: p.label || s.title, path: p.subpath });
    }
    for (const run of servers)
      for (const port of run.ports || []) found.set(port, { port, label: run.command, path: "/" });
    for (const shell of shells)
      for (const port of shell.ports || []) {
        found.set(port, { port, label: "From " + shell.name, path: "/" });
      }
    for (const t of tunnels.filter((t) => t.node_id === node)) {
      const known = found.get(t.remote_port);
      found.set(t.remote_port, {
        port: t.remote_port,
        path: known?.path || "/",
        active: true,
        label: known?.label || t.label || "Active tunnel",
      });
    }
    return [...found.values()];
  }, [workspace, activeSession, eventsBySession, machine, tunnels, node, runs]);
  useEffect(() => {
    if (node) void refresh(node);
  }, [node, refresh]);
  const tunnel = selected || tunnels.find((t) => t.node_id === node && t.tunnel_id === saved);
  const show = async (port: number, subpath = "/") => {
    if (!canTunnel || busy || !Number.isInteger(port) || port < 1 || port > 65535) return;
    wait(true);
    fail("");
    input(String(port));
    try {
      const result = await transport.openTunnel(node, port, "Preview on " + host);
      if (result.node_id !== node || result.remote_port !== port)
        throw new Error("Host could not confirm the destination.");
      pick(result);
      change(subpath);
      tabState.setItem(viewKey, result.tunnel_id);
      tabState.setItem(viewKey + ".path", subpath.split(/[?#]/)[0]);
      await refreshTunnels();
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  };
  const hide = () => {
    pick(undefined);
    restore(null);
    tabState.removeItem(viewKey);
  };
  const close = async () => {
    if (!tunnel || busy) return;
    wait(true);
    fail("");
    try {
      await transport.closeTunnel(tunnel.tunnel_id);
      hide();
      await refreshTunnels();
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  };
  const logs = (id: string) => {
    deviceState.setItem("wisp.terminal." + node + "." + target, id);
    openWorkbench("terminal");
  };
  const port = Number(value) || services[0]?.port || 3000;
  if (tunnel && canTunnel) {
    const src = (direct ? tunnel.local_url : tunnel.preview_path).replace(/\/+$/, "/") + path.replace(/^\/+/, "");
    return (
      <div className="preview-pane">
        <div className="file-tools">
          <button className="nav-icon" aria-label="Choose another port" title="Choose another port" onClick={hide}>
            <X size={15} />
          </button>
          <span className="flex-1 truncate w-mono">
            {host}:{tunnel.remote_port}
          </span>
          {local && (
            <button className="w-btn w-btn-ghost" title="Switch preview route" onClick={() => route(!direct)}>
              {direct ? "Direct" : "Proxy"}
            </button>
          )}
          <button
            className="nav-icon"
            title="Reload preview"
            aria-label="Reload preview"
            onClick={() => reload((n) => n + 1)}
          >
            <RefreshCw size={15} />
          </button>
          <a
            className="nav-icon"
            href={src}
            target="_blank"
            rel="noopener noreferrer"
            title="Open in new tab"
            aria-label="Open in new tab"
          >
            <ExternalLink size={15} />
          </a>
          <button
            className="nav-icon"
            title="Close port tunnel"
            aria-label="Close port tunnel"
            disabled={busy}
            onClick={close}
          >
            <Square size={14} />
          </button>
        </div>
        {error && <p role="alert">{error}</p>}
        <iframe
          key={src + "." + nonce}
          src={src}
          title={"Preview :" + tunnel.remote_port}
          referrerPolicy="no-referrer"
          sandbox={direct ? "allow-scripts allow-forms allow-same-origin" : "allow-scripts allow-forms"}
        />
      </div>
    );
  }
  return (
    <div className="preview-body w-work-body">
      <h2 className="flex items-center gap-2">
        <Globe size={16} />
        Development servers on {host}
      </h2>
      {canTunnel ? (
        <>
          <form
            className="flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void show(Number(value), requested);
            }}
          >
            <input
              className="w-input flex-1 min-w-0"
              type="number"
              min="1"
              max="65535"
              required
              inputMode="numeric"
              placeholder="Port number"
              aria-label="Port number"
              value={value}
              onChange={(e) => {
                input(e.target.value);
                request("/");
              }}
            />
            <button className="w-btn w-btn-primary" disabled={!value || busy}>
              Open
              <ArrowUpRight size={15} />
            </button>
          </form>
          {requested !== "/" && (
            <div className="task-sub break-all">
              Open path <code>{requested}</code>
            </div>
          )}
          <p className="task-sub">
            Opens a private loopback tunnel on the Wisp daemon. Only open servers you trust.
          </p>
          {error && <p role="alert">{error}</p>}
        </>
      ) : (
        <div className="space-y-2">
          {transport.mode === "iroh" ? (
            <>
              <strong>Live preview requires a Wisp daemon</strong>
              <p>
                {machine?.can_capture ? "Capture a screenshot or inspect logs here." : "Inspect server logs here."}{" "}
                For a live app, open an authorized daemon or run this on a paired machine.
              </p>
              <code className="w-mono">
                wisp forward {node.slice(0, 14)} {port}
              </code>
            </>
          ) : (
            <p>This connection does not have permission to open a port on {host}.</p>
          )}
        </div>
      )}
      <section>
        <div className="flex items-center justify-between">
          <h3 className="task-sub">
            {services.length ? "Mentioned ports and tunnels" : "Common development ports"}
          </h3>
          <button
            className="nav-icon"
            title="Refresh ports"
            aria-label="Refresh ports"
            onClick={() => {
              void refresh(node);
              void refreshTunnels();
              if (workspace) void reloadGit(workspace);
            }}
          >
            <RefreshCw size={15} />
          </button>
        </div>
        {services.map((p) => (
          <button
            key={p.port}
            className="w-work-row flex items-center gap-2"
            onClick={() => (canTunnel ? show(p.port, p.path) : input(String(p.port)))}
          >
            <strong className="w-mono">:{p.port}</strong>
            <span className="truncate flex-1">{p.label}</span>
            {p.active && <span className="task-sub">Tunnel open</span>}
            <ChevronRight size={15} />
          </button>
        ))}
        {!services.length && (
          <div className="flex flex-wrap gap-1">
            {common.map((p) => (
              <button
                className="w-btn w-btn-ghost w-mono"
                key={p}
                onClick={() => (canTunnel ? show(p) : input(String(p)))}
              >
                :{p}
              </button>
            ))}
          </div>
        )}
      </section>
      {machine?.can_capture && workspace && !readOnly(node) && (
        <PreviewCapture
          key={workspace.id}
          ws={workspace}
          value={value}
          input={input}
          defaultPort={services[0]?.port || 3000}
          direct={!canTunnel}
        />
      )}
      {workspace &&
        servers.map((r) => (
          <button className="w-work-row" key={r.id} onClick={() => check(workspace, r.id)}>
            Server logs · {r.command}
          </button>
        ))}
      {machine?.can_terminal && !readOnly(node) && (
        <section>
          <h3 className="task-sub">Host logs</h3>
          {shells.map((t) => (
            <button key={t.id} className="w-work-row flex gap-2 items-center" onClick={() => logs(t.id)}>
              <Terminal size={15} />
              <span className="flex-1">View {t.name}</span>
              <span className="task-sub">{t.running ? "Running" : "Exited"}</span>
              <ChevronRight size={15} />
            </button>
          ))}
          {!shells.length && (
            <button className="w-btn mt-2" onClick={() => openWorkbench("terminal")}>
              <Terminal size={15} />
              Open terminal
            </button>
          )}
        </section>
      )}
    </div>
  );
}
