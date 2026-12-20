import React, { useRef, useState } from "react";
import {
  Activity,
  ArrowUpRight,
  CheckCircle2,
  ChevronRight,
  CircleAlert,
  Database,
  Ellipsis,
  Laptop,
  Link2,
  Monitor,
  PanelsTopLeft,
  MousePointerClick,
  Plus,
  Smartphone,
  Globe,
  Terminal,
  Tablet,
} from "lucide-react";
import { useStore } from "../store";
import { usePortals } from "./context";
import {
  deviceName,
  serviceError,
  viewing,
  portalContext,
  portalStatus,
  type DisplayCard,
  type Portal,
} from "./model";
import { PortalGlyph } from "./Shared";

export function Node({
  title,
  sub,
  tone,
  icon,
  onClick,
}: {
  title: string;
  sub: string;
  tone: string;
  icon: React.ReactNode;
  onClick: () => void;
}) {
  return (
    <button type="button" onClick={onClick} className="wc-node" data-tone={tone} title={`${title} · ${sub}`}>
      <span>{icon}</span>
      <strong>{title}</strong>
      <small>
        {/^(localhost|127\.0\.0\.1):/.test(sub) ? (
          <>
            <span className="wc-host-part">{sub.split(":")[0]}</span>:{sub.split(":")[1]}
          </>
        ) : (
          sub
        )}
      </small>
    </button>
  );
}

function Wire({ tick, tone, label }: { tick: number; tone: string; label: string }) {
  const start = useRef(tick);
  return (
    <div className="wc-wire" aria-hidden="true" data-tone={tone}>
      {tick > start.current && <i key={tick} />}
      <small>{label}</small>
    </div>
  );
}

export function PortalMap({ portal: p }: { portal: Portal }) {
  const { open } = usePortals();
  const b = p.binding;
  const linked = b?.connected && !serviceError(b);
  const device = deviceName(p);
  const Device = device === "Desktop" ? Monitor : device === "Tablet" ? Tablet : Smartphone;
  return (
    <div className="wc-map">
      <Node
        title={b?.label || b?.source.service || "Add service"}
        sub={
          b ? (b.connected ? (serviceError(b) ? "Unreachable" : b.node_name) : "Disconnected") : "Private TCP"
        }
        icon={b ? <Database /> : <Plus />}
        tone={linked ? "violet" : "off"}
        onClick={() => open({ kind: b ? "service" : "connect", id: p.id })}
      />
      <Wire tone={linked ? "violet" : "off"} tick={b?.connections ?? 0} label={linked ? "Loopback" : ""} />
      <Node
        title={p.host}
        sub={
          p.app_port
            ? `localhost:${p.app_port}`
            : b?.connected
              ? `127.0.0.1:${b.source.local_port}`
              : "Local machine"
        }
        icon={<Laptop />}
        tone="blue"
        onClick={() => open({ kind: "app", id: p.id })}
      />
      <Wire
        tone={p.sharing ? "green" : "off"}
        tick={p.trace?.number ?? 0}
        label={p.sharing ? "App only" : ""}
      />
      <Node
        title={p.app_port ? (viewing(p) ? device : "Preview") : "Add app"}
        sub={
          viewing(p)
            ? "Viewing now"
            : p.sharing
              ? p.operator_only
                ? "Personal"
                : portalStatus(p).label
              : p.app_port
                ? "Preview off"
                : "Web preview"
        }
        icon={p.app_port ? <Device /> : <Plus />}
        tone={p.sharing ? "green" : "off"}
        onClick={() => open({ kind: p.app_port ? "device" : "share", id: p.id })}
      />
    </div>
  );
}

function Result({ portal: p, card, fromApp }: { portal: Portal; card: DisplayCard; fromApp: boolean }) {
  const { open, change } = usePortals();
  const { showToast } = useStore();
  const [busy, setBusy] = useState(false);
  const { tone, title, detail, options } = card.data;
  const Icon = tone === "warning" ? CircleAlert : tone === "success" ? CheckCircle2 : Activity;
  const choose = async (id: string) => {
    if (!viewing(p)) {
      open({ kind: "device", id: p.id });
      return;
    }
    setBusy(true);
    try {
      await change(p.node, {
        action: "choose",
        portal_id: p.id,
        version: p.version,
        card_id: card.id,
        option_id: id,
        view_id: p.viewer?.view_id,
      });
      showToast(`Sent to the ${deviceName(p).toLowerCase()} preview`);
    } catch (err) {
      showToast((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="wc-result" data-tone={tone}>
      <button className="wc-audit" onClick={() => open({ kind: "trace", id: p.id })}>
        <Icon size={16} />
        <strong>{title}</strong>
        <span>{detail}</span>
        <small>{fromApp ? "App" : "Lead"}</small>
        <ChevronRight size={14} />
      </button>
      {options.length > 0 && (
        <div className="wc-options">
          {options.map((o) => (
            <button type="button" key={o.id} onClick={() => choose(o.id)} disabled={busy}>
              <span>{o.label}</span>
              {o.value && <strong>{o.value}</strong>}
              <ArrowUpRight size={14} />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function PortalCard({ portal: p, updated }: { portal: Portal; updated?: boolean }) {
  const { open, show, ask, lead, selectView, attach, logsFor, showPair, goSession } = usePortals();
  const { sessions, activeSessionId } = useStore();
  const worker =
    activeSessionId !== p.session_id &&
    p.session_id !== lead?.session_id &&
    p.presented_by === lead?.session_id
      ? sessions.get(p.session_id)
      : null;
  const logs = p.sharing && !p.offline && logsFor(p);
  const b = p.binding;
  const status = portalStatus(p);
  const bad = status.tone === "warn";
  const stale = bad && !["Issue", "Check"].includes(status.label);
  const t = p.trace;
  return (
    <section className="wc-portal wl-resource" aria-label={`${p.name} portal`}>
      <div className="wc-frame">
        <header>
          <button
            className="wl-resource-open"
            aria-label={p.sharing ? "Open preview" : "Portal details"}
            onClick={() => (p.sharing ? show(p) : open({ kind: "detail", id: p.id }))}
          >
            {p.sharing ? <Globe size={16} /> : <PortalGlyph size={17} />}
            <strong>{p.name}</strong>
            <span>@{p.host}</span>
            <ArrowUpRight size={14} />
          </button>
          {!stale && p.views && p.views.length > 1 ? (
            <label className="wl-devices">
              <select
                aria-label="View results from"
                value={p.viewer?.view_id}
                onChange={(e) => selectView(p.id, e.target.value)}
              >
                {p.views.map((v, idx, all) => {
                  const number = all.slice(0, idx).filter((x) => x.device === v.device).length + 1;
                  const name =
                    v.device === "desktop" ? "Desktop" : v.device === "tablet" ? "Tablet" : "Phone";
                  return (
                    <option key={v.view_id} value={v.view_id}>
                      {name}
                      {number > 1 ? " " + number : ""}
                      {v.report?.data.tone === "warning" ? " · Issue" : ""}
                    </option>
                  );
                })}
              </select>
            </label>
          ) : (
            <span className="wc-status" data-state={status.tone}>
              <i />
              {updated && status.tone === "live" ? "Updated on " + status.label.toLowerCase() : status.label}
            </span>
          )}
          <button
            className="wc-icon"
            aria-label="Manage portal"
            title="Manage portal"
            onClick={() => open({ kind: "detail", id: p.id })}
          >
            <Ellipsis size={17} />
          </button>
        </header>
        {stale && (
          <button className="wi-status" onClick={() => open({ kind: "detail", id: p.id })}>
            <CircleAlert size={14} />
            {status.detail}
            <ChevronRight size={14} />
          </button>
        )}
        {!stale && !p.report && p.viewer && p.views?.some((view) => view.report) && (
          <p className="wi-pending-report">No result from {deviceName(p)} yet</p>
        )}
        {!stale && p.report && <Result portal={p} card={p.report} fromApp />}
        {!stale && p.component && <Result portal={p} card={p.component} fromApp={false} />}
      </div>
      {(worker || logs || !p.sharing || p.report || p.component || bad || t || !!p.taps) && (
        <div className="wc-actions">
          {!p.sharing && (
            <button className="wc-outline" onClick={() => open({ kind: "share", id: p.id })}>
              <Plus size={15} />
              {p.app_port ? "Resume preview" : "Share app"}
            </button>
          )}
          {!stale && p.report?.data.tone === "warning" && lead && (
            <button className="wc-solid" onClick={() => ask(p, "fix")}>
              Ask to fix
            </button>
          )}
          {logs && (
            <button className="wc-quiet wi-pair" onClick={() => showPair(p)}>
              <PanelsTopLeft size={15} />
              App &amp; logs
            </button>
          )}
          {worker && (
            <button className="wc-quiet" title={worker.title} onClick={() => goSession(worker)}>
              <Terminal size={14} />
              Worker
            </button>
          )}
          {(p.trace || p.taps > 0) && (
            <button
              className="wc-quiet"
              aria-label={p.taps ? "Trace tap" : "Trace"}
              onClick={() => open({ kind: "trace", id: p.id })}
            >
              <MousePointerClick size={14} />
              <span>Trace{p.taps > 0 && <span className="wc-open-label"> tap</span>}</span>
            </button>
          )}
          {(!logs || p.report || p.component || t || bad) && (
            <button className="wc-quiet" onClick={() => attach(portalContext(p, true))}>
              <Link2 size={14} />
              Attach
            </button>
          )}
        </div>
      )}
    </section>
  );
}
