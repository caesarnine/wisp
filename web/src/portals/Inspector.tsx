import React, { useEffect, useState } from "react";
import {
  Activity,
  ArrowUpRight,
  Check,
  ChevronRight,
  CircleStop,
  Clipboard,
  Database,
  ExternalLink,
  Laptop,
  Link2,
  Loader2,
  LockKeyhole,
  MousePointerClick,
  Plus,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Unplug,
} from "lucide-react";
import { copyText, formatTime, isLocalhostOrigin } from "../api";
import { useStore } from "../store";
import { useWork } from "../work/context";
import { usePortals } from "./context";
import {
  agentName,
  command,
  deviceName,
  serviceError,
  portalContext,
  portalStatus,
  viewing,
  type Portal,
  type ServiceHost,
} from "./model";
import { PortalGlyph, Row, useSuggestion } from "./Shared";
import { PortalMap } from "./PortalCard";

function Copy({ value, label }: { value: string; label: string }) {
  const [copied, set] = useState(false);
  const { showToast } = useStore();
  return (
    <button
      type="button"
      className="wc-copy"
      title={label}
      aria-label={label}
      onClick={async () => {
        if (await copyText(value)) {
          set(true);
          window.setTimeout(() => set(false), 1700);
        } else showToast("Select and copy the address manually");
      }}
    >
      <code>{value}</code>
      {copied ? <Check size={15} /> : <Clipboard size={15} />}
    </button>
  );
}

export function PortalList() {
  const { open, portals, lead, errors, show } = usePortals();
  const { setConnectModal } = useStore();
  const error = lead && errors[lead.owner_node];
  return (
    <>
      {error && (
        <p role="alert" className="wc-error">
          {error}
        </p>
      )}
      {portals.length === 0 && !error && (
        <div className="wc-placeholder">
          <PortalGlyph size={36} />
          <strong>Bring your app and services together</strong>
          <p>
            Use a private service on your laptop. Open your local app on your phone. Start with either one.
          </p>
        </div>
      )}
      {portals.map((p) => (
        <div className="wc-list-item" key={p.id}>
          <Row
            icon={<PortalGlyph />}
            title={p.name}
            onClick={() => open({ kind: "detail", id: p.id })}
            detail={[
              `@${p.host}`,
              p.binding?.connected && (p.binding.label || p.binding.source.service),
              p.sharing && `:${p.app_port}`,
              portalStatus(p).label,
            ]
              .filter(Boolean)
              .join(" · ")}
          />
          {p.sharing && (
            <button className="wc-soft" onClick={() => show(p)}>
              Open preview
            </button>
          )}
        </div>
      ))}
      <div className="wc-buttons">
        <button
          className="wc-quiet"
          onClick={() => {
            open(null);
            setConnectModal({ tab: "phone" });
          }}
        >
          <Smartphone size={15} />
          Pair phone
        </button>
        <button className="wc-solid" onClick={() => open({ kind: "new" })}>
          <Plus size={15} />
          New portal
        </button>
      </div>
    </>
  );
}

function CatalogHelp({ node }: { node: string }) {
  const { setConnectModal, showToast } = useStore();
  const { open } = usePortals();
  const example = JSON.stringify(
    { "staging-db": { host: "db.staging.svc.cluster.local", port: 5432, allow: [node] } },
    null,
    2,
  );
  return (
    <details className="wc-help">
      <summary>How do I share a cluster service?</summary>
      <p>
        Pair the cluster daemon. Mount <code>portal-services.json</code> in its Wisp data directory, using the
        app machine’s full ID below.
      </p>
      <Copy label="Copy machine ID" value={node} />
      <button
        type="button"
        className="wc-soft"
        onClick={async () =>
          showToast(
            (await copyText(example))
              ? "Copied portal-services.json"
              : "Select the example below to copy it.",
          )
        }
      >
        <Clipboard size={14} />
        Copy example
      </button>
      <pre>{example}</pre>
      <p>Replace the host and port with the actual service. Keep credentials in your app.</p>
      <button
        type="button"
        className="wc-quiet"
        onClick={() => {
          open(null);
          setConnectModal({ tab: "machines" });
        }}
      >
        Pair a machine <ArrowUpRight size={14} />
      </button>
    </details>
  );
}

export function PortalForm({
  portal: p,
  mode = "new",
  name,
  port,
  sessionId,
}: {
  portal?: Portal;
  mode?: "new" | "connect" | "share";
  name?: string;
  port?: number;
  sessionId?: string;
}) {
  const { change, lead, start, open, show } = usePortals();
  const { transport, showToast, sessions } = useStore();
  const { current } = useWork();
  const suggested = useSuggestion();
  const owner = sessionId ? sessions.get(sessionId) : lead;
  const host = p?.host || owner?.owner_name || suggested.host;
  const node = p?.node || owner?.owner_node || suggested.node;
  const [title, setTitle] = useState(name || current?.task.project || "");
  const [app, setApp] = useState(String(port || p?.app_port || ""));
  const [local, setLocal] = useState(String(p?.binding?.source.local_port || ""));
  const [selected, setSelected] = useState("");
  const [sources, setSources] = useState<ServiceHost[]>([]);
  const [attempt, retry] = useState(0);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState("");
  const [error, setError] = useState("");
  const services = sources.flatMap((s) =>
    s.services.map((entry) => ({
      ...entry,
      node_id: s.node_id,
      host: s.name,
      key: s.node_id + "/" + entry.service,
    })),
  );
  const chosen = services.find((entry) => entry.key === selected);
  const canUseService = mode !== "share";
  const canShare = mode !== "connect";
  const replacesEdits = mode === "share" && p?.local?.edited && Number(app) !== p.app_port;
  const [discardPort, setDiscardPort] = useState<number | null>(null);
  useEffect(() => {
    if (!node || !canUseService) return;
    let disposed = false;
    setLoading(true);
    setFailure("");
    setSources([]);
    command<{ sources: ServiceHost[] }>(transport, node, { action: "sources" })
      .then((data) => {
        if (!disposed) setSources(data.sources);
      })
      .catch((e) => {
        if (!disposed) setFailure(e.message);
      })
      .finally(() => {
        if (!disposed) setLoading(false);
      });
    return () => {
      disposed = true;
    };
  }, [transport, node, canUseService, attempt]);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (replacesEdits && discardPort !== Number(app)) return setDiscardPort(Number(app));
    setError("");
    setBusy(true);
    try {
      const source = chosen && {
        node_id: chosen.node_id,
        service: chosen.service,
        local_port: Number(local) || 0,
      };
      const app_port = Number(app) || undefined;
      if (!source && !app_port) throw new Error("Choose a service or enter the app port.");
      if (p) {
        await change(
          node,
          mode === "connect"
            ? { action: "connect", portal_id: p.id, source }
            : { action: "preview", portal_id: p.id, app_port },
        );
        open({ kind: "detail", id: p.id });
      } else {
        if (sessionId && !owner) throw new Error("This session is unavailable.");
        const session = owner || (await start(suggested, undefined, true));
        const name = title.trim() || chosen?.label || chosen?.service || `App on ${app_port}`;
        const created = await change(node, {
          action: "open",
          session_id: session.session_id,
          name,
          source,
          app_port,
        });
        if (sessionId && created.sharing) show(created);
        else {
          open(sessionId ? { kind: "detail", id: created.id } : null);
          showToast(`${name} is ready`);
        }
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="wc-fields" onSubmit={submit}>
      <p className="wc-hint">
        {mode === "new"
          ? `Connect either side or both on @${host}. Links expire in two hours.`
          : mode === "share"
            ? `The app must be running on @${host}.`
            : `Create a loopback address on @${host}.`}
      </p>
      {!p && (
        <label>
          Portal name
          <input
            placeholder={chosen?.label || chosen?.service || (app ? `App on ${app}` : "Project or app")}
            value={title}
            maxLength={80}
            onChange={(e) => setTitle(e.target.value)}
          />
        </label>
      )}
      {canUseService && (
        <fieldset>
          <legend>
            <Database size={16} />
            Private service
          </legend>
          <div className="wc-inline">
            <select
              aria-label="Private service"
              value={selected}
              disabled={loading || !services.length}
              onChange={(e) => setSelected(e.target.value)}
            >
              <option value="">
                {loading
                  ? "Checking machines…"
                  : services.length
                    ? "Choose a service"
                    : "No services shared yet"}
              </option>
              {services.map((s) => (
                <option key={s.key} value={s.key}>
                  {s.label || s.service} · @{s.host}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="wc-icon"
              aria-label="Refresh services"
              onClick={() => retry((i) => i + 1)}
              disabled={loading}
            >
              <RefreshCw size={15} className={loading ? "w-spin" : ""} />
            </button>
          </div>
          {chosen ? (
            <>
              <label>
                Local port on @{host}
                <input
                  type="number"
                  min={1}
                  max={65535}
                  inputMode="numeric"
                  value={local}
                  onChange={(e) => setLocal(e.target.value)}
                  placeholder="Assign automatically"
                />
              </label>
              <p className="wc-hint">Loopback only. Database permissions come from your app’s credentials.</p>
            </>
          ) : (
            <CatalogHelp node={node} />
          )}
          {failure && <span className="wc-error">{failure}</span>}
          {sources
            .filter((s) => s.error)
            .map((s) => (
              <small className="wc-hint" key={s.node_id}>
                @{s.name} · {s.error}
              </small>
            ))}
        </fieldset>
      )}
      {canShare && (
        <fieldset>
          <legend>
            <Smartphone size={16} />
            Private app preview
          </legend>
          <label>
            App port on @{host}
            <input
              type="number"
              min={1}
              max={65535}
              required={mode === "share"}
              value={app}
              placeholder="e.g. 3000"
              inputMode="numeric"
              onChange={(e) => {
                setApp(e.target.value);
                setDiscardPort(null);
              }}
            />
          </label>
          <p className="wc-hint">
            {p?.operator_only
              ? "Only you can open this preview. You can share it from Preview details."
              : "Paired operators can open this app inside Wisp. No public link."}
          </p>
          {replacesEdits && (
            <p className="wc-error" role="alert">
              Changing the port will discard your edits in this preview.
            </p>
          )}
        </fieldset>
      )}
      {!owner && !p && !sessionId && (
        <button type="button" className="wc-info-link" onClick={() => open({ kind: "lead" })}>
          {suggested.driver
            ? `Starts a chat with ${agentName(suggested.driver)} on @${host}`
            : "Choose your lead first"}
          <ChevronRight size={14} />
        </button>
      )}
      {error && (
        <p className="wc-error" role="alert">
          {error}
        </p>
      )}
      <div className="wc-buttons">
        <button type="button" className="wc-quiet" onClick={() => open(null)}>
          Cancel
        </button>
        <button
          className="wc-solid"
          type="submit"
          disabled={
            busy ||
            (!owner && !p && (!!sessionId || !suggested.driver)) ||
            (!app && !chosen) ||
            (mode === "connect" && !chosen)
          }
        >
          {busy ? (
            <>
              <Loader2 className="w-spin" size={15} />
              Connecting…
            </>
          ) : mode === "new" ? (
            "Open portal"
          ) : mode === "connect" ? (
            "Connect"
          ) : replacesEdits && discardPort === Number(app) ? (
            "Discard edits and change port"
          ) : p?.sharing ? (
            "Change port"
          ) : p?.operator_only ? (
            "Resume preview"
          ) : (
            "Share app"
          )}
        </button>
      </div>
    </form>
  );
}

export function PortalInspector({ portal: p, kind }: { portal: Portal; kind: string }) {
  const { open, change, ask, attach, show, lead, terminals, preview, hide, goSession } = usePortals();
  const servers = terminals.filter((t) => t.session_id === p.session_id && t.running);
  const { info, transport, openInEditor, setConnectModal, showToast, sessions } = useStore();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [discard, setDiscard] = useState<"dismiss" | "off" | null>(null);
  const b = p.binding;
  const t = p.trace;
  const id = p.id;
  const active = viewing(p);
  const service = b?.label || b?.source.service || "Connect a service";
  const address = `127.0.0.1:${b?.source.local_port}`;
  const update = async (action: string, options = {}) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await change(p.node, { action, portal_id: id, ...options });
      if (action === "close") {
        open(null);
        showToast(`Closed ${p.name}`);
      } else if (action === "reload") showToast("Requested a preview update");
      else if (action === "share_local") showToast("Available to paired operators in Jump to");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const forget = (action: "dismiss" | "off") => {
    if (p.local?.edited && action !== discard) return setDiscard(action);
    setDiscard(null);
    if (action === "off") void update("preview", { app_port: null });
    else {
      open(null);
      hide(true);
    }
  };
  const local = transport.mode === "http" && p.node === info?.node_id && isLocalhostOrigin();
  const openApp = () => {
    open(null);
    show(p);
  };
  return (
    <>
      {kind === "detail" && (
        <>
          <div className="wc-card-map">
            <PortalMap portal={p} />
          </div>
          <p className="wc-hint wc-expires">
            <LockKeyhole size={13} />
            {p.operator_only ? "Only this operator" : "Private"} · expires at {formatTime(p.expires_at_ms)}
          </p>
          <Row
            icon={<Database size={17} />}
            title={service}
            detail={b ? (b.connected ? address : "Disconnected") : "Use a service from another machine"}
            onClick={() => open({ kind: b ? "service" : "connect", id })}
          />
          <Row
            icon={<Laptop size={17} />}
            title={p.host}
            detail={p.app_port ? `localhost:${p.app_port}` : "Local machine"}
            onClick={() => open({ kind: "app", id })}
          />
          <Row
            icon={<Smartphone size={17} />}
            title={p.operator_only && p.sharing ? "Share with paired devices" : "Private preview"}
            detail={
              p.operator_only && p.sharing
                ? "Allow paired operators and the lead to access this portal."
                : active
                  ? `Open on ${deviceName(p).toLowerCase()}`
                  : p.sharing
                    ? portalStatus(p).label
                    : "Off"
            }
            disabled={busy}
            label={p.operator_only && p.sharing ? "Share with paired devices" : undefined}
            onClick={() =>
              p.operator_only && p.sharing
                ? void update("share_local")
                : open({ kind: p.app_port ? "device" : "share", id })
            }
          />
          {!!p.app_port && (servers.length > 0 || p.terminal_id) && (
            <label className="wl-server">
              Server terminal
              <select
                aria-label="Server terminal"
                value={p.terminal_id || ""}
                disabled={busy}
                onChange={(e) => void update("link_terminal", { terminal_id: e.target.value || null })}
              >
                <option value="">None</option>
                {p.terminal_id && !servers.some((t) => t.id === p.terminal_id) && (
                  <option value={p.terminal_id}>Ended</option>
                )}
                {servers.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <Row
            icon={<Activity size={17} />}
            title="Latest activity"
            detail={
              t ? `${t.method} ${t.status ?? "failed"} · ${t.latency_ms} ms` : "Requests and connections"
            }
            onClick={() => open({ kind: "trace", id })}
          />
          <div className="wc-buttons">
            {preview?.id === id && (
              <button
                type="button"
                className="wc-quiet"
                title="Forget this device’s preview state"
                onClick={() => forget("dismiss")}
              >
                {discard === "dismiss" ? "Discard edits and dismiss" : "Dismiss preview"}
              </button>
            )}
            <button className="wc-quiet wc-danger" onClick={() => open({ kind: "close", id })}>
              Close portal
            </button>
            {p.sharing && (
              <button className="wc-solid" onClick={openApp}>
                Open preview <ArrowUpRight size={14} />
              </button>
            )}
          </div>
        </>
      )}
      {kind === "service" && b && (
        <>
          <div className="wc-info">
            <header>
              <Database size={18} />
              <strong>{service}</strong>
              <span>@{b.node_name}</span>
            </header>
            <p>
              {b.connected
                ? `Available to local processes on @${p.host}.`
                : "Disconnected from this machine."}
            </p>
            {b.connected && <Copy label="Copy loopback address" value={address} />}
            {serviceError(b) && (
              <p className="wc-error">The last connection failed. Check the service and its grant.</p>
            )}
          </div>
          <p className="wc-hint">
            Your app keeps its database credentials and permissions. The preview can only make requests to the
            app.
          </p>
          <Row
            icon={<Activity size={16} />}
            title={`${b.connections} connection${b.connections === 1 ? "" : "s"}`}
            detail={
              b.last_connected_ms
                ? `Last connected at ${formatTime(b.last_connected_ms)}`
                : "No queries or rows are inspected"
            }
            onClick={() => open({ kind: "trace", id })}
          />
          <div className="wc-buttons">
            <button className="wc-quiet" onClick={() => attach(portalContext(p, false))}>
              <Link2 size={15} />
              Attach to chat
            </button>
            {b.connected ? (
              <button className="wc-outline wc-danger" disabled={busy} onClick={() => update("disconnect")}>
                <Unplug size={14} />
                Disconnect
              </button>
            ) : (
              <button
                className="wc-solid"
                disabled={busy}
                onClick={() => update("connect", { source: b.source })}
              >
                Reconnect
              </button>
            )}
          </div>
          {!b.connected && (
            <button className="wc-info-link" onClick={() => open({ kind: "connect", id })}>
              Use a different service or port
              <ChevronRight size={14} />
            </button>
          )}
        </>
      )}
      {kind === "app" && (
        <>
          <div className="wc-info">
            <header>
              <Laptop size={18} />
              <strong>{p.name}</strong>
              <span>@{p.host}</span>
            </header>
            {p.app_port ? (
              <Copy label="Copy app address" value={`http://localhost:${p.app_port}`} />
            ) : (
              <p>No local app selected yet.</p>
            )}
          </div>
          {local && (
            <Row
              icon={<ExternalLink size={16} />}
              title={`Edit on ${p.host}`}
              detail="Open the session folder in your editor"
              onClick={() => {
                open(null);
                void openInEditor(p.session_id);
              }}
            />
          )}
          <Row
            icon={<Laptop size={16} />}
            title="Open session"
            detail="Workspace, terminal and changes"
            onClick={() => {
              open(null);
              const s = sessions.get(p.session_id);
              if (s) goSession(s);
            }}
          />
          <Row
            icon={<Smartphone size={16} />}
            title={p.sharing ? "Change app port" : p.operator_only ? "Resume preview" : "Share app"}
            onClick={() => open({ kind: "share", id })}
          />
          {p.sharing && (
            <Row
              icon={<RefreshCw size={16} />}
              title={p.operator_only ? "Reload preview" : "Reload on all devices"}
              disabled={busy}
              onClick={() => update("reload")}
            />
          )}
        </>
      )}
      {kind === "device" && (
        <>
          <div className="wc-info">
            <header>
              <Smartphone size={18} />
              <strong>
                {active ? `${deviceName(p)} · viewing now` : p.sharing ? "Ready to open" : "Preview off"}
              </strong>
            </header>
            <p>
              {p.sharing
                ? p.operator_only
                  ? "Only your operator identity can open this preview."
                  : `Open Wisp on a paired device, then choose Jump to → ${p.name}.`
                : "Sharing has stopped. You can start it again here."}
            </p>
          </div>
          <p className="wc-hint">
            <ShieldCheck size={14} /> Only the local web app is available inside this preview. Your service
            connection stays on {p.host}.
          </p>
          <Row
            icon={<Smartphone size={16} />}
            title="Pair a phone"
            onClick={() => {
              open(null);
              setConnectModal({ tab: "phone" });
            }}
          />
          {p.sharing && (
            <Row
              icon={<RefreshCw size={16} />}
              title={p.operator_only ? "Reload preview" : "Reload on all devices"}
              disabled={busy}
              onClick={() => update("reload")}
            />
          )}
          <div className="wc-buttons">
            {p.sharing ? (
              <>
                <button className="wc-quiet wc-danger" disabled={busy} onClick={() => forget("off")}>
                  <CircleStop size={15} />
                  {discard === "off"
                    ? "Discard edits and stop"
                    : p.operator_only
                      ? "Stop preview"
                      : "Stop sharing"}
                </button>
                <button className="wc-solid" onClick={openApp}>
                  Open preview
                </button>
              </>
            ) : (
              <button className="wc-solid" onClick={() => open({ kind: "share", id })}>
                Resume preview
              </button>
            )}
          </div>
        </>
      )}
      {kind === "trace" && (
        <>
          <p className="wc-hint">
            Latest observations at each end. Requests and TCP connections are recorded independently.
          </p>
          <ol className="wc-trace">
            <li>
              <MousePointerClick size={16} />
              <div>
                <strong>{p.taps ? `Tap #${p.taps}` : "Preview"}</strong>
                <p>
                  {p.last_tap
                    ? `${p.last_tap.device} · ${formatTime(p.last_tap.at_ms)}`
                    : active
                      ? "Open"
                      : "No current viewer"}
                </p>
              </div>
            </li>
            <li>
              <Laptop size={16} />
              <div>
                <strong>
                  {p.host}
                  {p.app_port && ` · localhost:${p.app_port}`}
                </strong>
                <p>
                  {t
                    ? `${t.method} ${t.status ?? "failed"} · ${t.latency_ms} ms · ${formatTime(t.at_ms)}`
                    : "No app requests yet"}
                </p>
              </div>
            </li>
            {b && (
              <li>
                <Database size={16} />
                <div>
                  <strong>
                    {service} · {b.node_name}
                  </strong>
                  <p>
                    {b.connected
                      ? `${b.connections} connections${b.last_connected_ms ? ` · latest at ${formatTime(b.last_connected_ms)}` : ""}`
                      : "Disconnected"}
                  </p>
                </div>
              </li>
            )}
          </ol>
          {[p.report, p.component].map(
            (card) =>
              card && (
                <div key={card.id} className="wc-info">
                  <strong>{card.data.title}</strong>
                  <p>{card.data.detail}</p>
                </div>
              ),
          )}
          <div className="wc-buttons">
            <button className="wc-outline" onClick={() => attach(portalContext(p, true))}>
              <Link2 size={14} />
              Attach to chat
            </button>
            <button className="wc-solid" onClick={() => ask(p, "trace")}>
              Ask {lead ? agentName(lead.driver) : "lead"}
            </button>
          </div>
        </>
      )}
      {kind === "close" && (
        <>
          <p className="wc-hint">
            End all connections for <strong>{p.name}</strong>, including open database clients. The app and
            chat will keep running.
          </p>
          <div className="wc-buttons">
            <button className="wc-quiet" onClick={() => open({ kind: "detail", id })}>
              Cancel
            </button>
            <button className="wc-solid wc-danger" disabled={busy} onClick={() => update("close")}>
              Close portal
            </button>
          </div>
        </>
      )}
      {error && (
        <p className="wc-error" role="alert">
          {error}
        </p>
      )}
    </>
  );
}
