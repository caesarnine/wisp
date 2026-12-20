import React from "react";
import {
  ArrowLeft,
  ArrowUpLeft,
  Check,
  ChevronRight,
  CircleDashed,
  Orbit,
  Sparkles,
  Search,
  Pin,
  Maximize2,
  Minimize2,
  X,
  Sun,
  MessageCircle,
  Triangle,
} from "lucide-react";
import { pickDefaultDriver } from "../api";
import { useStore } from "../store";
import type { DriverDescriptor } from "../types";
import { usePortals } from "./context";
import { agentName } from "./model";

// Older daemons return these two worktree failures as text. Recognizing
// them may offer an alternative, but never changes isolation on its own.
export function needsRepository(error: string) {
  return /Isolation requires a Git checkout|git repository has no HEAD commit yet/i.test(error);
}

export function FolderChoice({
  host,
  path,
  choose,
  cancel,
  send,
  disabled,
}: {
  host: string;
  path?: string;
  choose?: () => void;
  cancel?: () => void;
  send: () => void;
  disabled: boolean;
}) {
  const ref = React.useRef<HTMLDivElement>(null);
  React.useLayoutEffect(() => {
    ref.current?.scrollIntoView({ block: "nearest" });
  }, []);
  return (
    <div ref={ref} className="wi-folder" role="alert">
      <strong>Work directly in this folder?</strong>
      <div className="wi-path">
        @{host} · {path && path !== "." ? path : "Default folder"}
      </div>
      <p>Git needs a commit to create a worktree. Sending here lets the agent edit these files directly.</p>
      <div className="wc-buttons">
        {choose && (
          <button className="wc-quiet" type="button" onClick={choose}>
            Choose folder
          </button>
        )}
        {cancel && (
          <button className="wc-quiet" type="button" onClick={cancel}>
            Cancel
          </button>
        )}
        <button className="wc-solid" type="button" disabled={disabled} onClick={send}>
          Send here
        </button>
      </div>
    </div>
  );
}

export function JumpButton({ compact = false }: { compact?: boolean }) {
  const { setPaletteOpen } = useStore();
  const key = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘K" : "Ctrl K";
  return (
    <button
      type="button"
      aria-label="Jump to"
      title={"Jump to (" + key + ")"}
      className={"wc-quiet wl-jump" + (compact ? " wl-small" : "")}
      onClick={() => setPaletteOpen(true)}
    >
      <Search size={16} />
      {!compact && (
        <>
          <span>Jump to</span>
          <kbd>{key}</kbd>
        </>
      )}
    </button>
  );
}

export function BackButton({ tool }: { tool?: "app" | "terminal" }) {
  const { trail, back, terminals, portals, layout } = usePortals();
  const { sessions } = useStore();
  const [kind, id] = (trail.previous ?? "").split(":");
  const title =
    kind === "portal"
      ? portals.find((p) => p.id === id)?.name
      : kind === "terminal"
        ? terminals.find((t) => t.id === id)?.name
        : kind === "session"
          ? sessions.get(id)?.title
          : kind === "home"
            ? "main chat"
            : null;
  if (!tool && !trail.previous) return null;
  const label = title ? "Back to " + title : "Back";
  return (
    <button
      type="button"
      className={"wc-icon wi-back" + (tool && layout.main !== tool ? " wl-on-small" : "")}
      onClick={back}
      title={label}
      aria-label={label}
    >
      <ArrowLeft size={17} />
    </button>
  );
}

export function PaneControls({ tool }: { tool: "app" | "terminal" }) {
  const { layout, expand, keep, hide, hideTerminal, trail, home } = usePortals();
  const expanded = layout.main === tool && !layout.side;
  const kept = layout.side === tool && layout.keep;
  const pin = kept ? "Unpin" : "Keep beside";
  const name = tool === "app" ? "preview" : "terminal";
  const size = expanded ? "Show beside chat" : "Expand " + name;
  return (
    <>
      <button
        className="wc-icon wl-desktop"
        title={pin}
        aria-label={pin}
        aria-pressed={kept}
        onClick={() => keep(tool)}
      >
        <Pin size={15} />
      </button>
      <button className="wc-icon wl-desktop" title={size} aria-label={size} onClick={() => expand(tool)}>
        {expanded ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
      </button>
      {expanded || (layout.main !== "work" && layout.main === tool) ? (
        <JumpButton compact />
      ) : (
        <span className="wl-on-small">
          <JumpButton compact />
        </span>
      )}
      {layout.main !== tool && (
        <button
          className="wc-icon wl-desktop"
          title={"Hide " + name}
          aria-label={"Hide " + name}
          onClick={() => (tool === "app" ? hide() : hideTerminal())}
        >
          <X size={17} />
        </button>
      )}
      {layout.main === tool && (
        <button
          className="wc-quiet wl-desktop wi-chat"
          onClick={home}
          aria-label="Main chat"
          title="Main chat"
        >
          <MessageCircle size={15} />
          <span>Chat</span>
        </button>
      )}
      {trail.previous !== "home" && (
        <button className="wc-icon wl-on-small" onClick={home} aria-label="Main chat" title="Main chat">
          <MessageCircle size={16} />
        </button>
      )}
    </>
  );
}

export function PortalGlyph({ size = 18 }: { size?: number }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.85"
    >
      <ellipse cx="8.5" cy="12" rx="5.9" ry="8.8" transform="rotate(24 8.5 12)" />
      <ellipse cx="15.5" cy="12" rx="5.9" ry="8.8" transform="rotate(24 15.5 12)" />
    </svg>
  );
}

export function Avatar({ driver }: { driver: string }) {
  const Glyph =
    driver === "codex"
      ? Orbit
      : driver === "claude"
        ? Sun
        : driver === "pi"
          ? Triangle
          : driver === "mock"
            ? CircleDashed
            : Sparkles;
  return (
    <span aria-hidden="true" className="wc-avatar" data-driver={driver}>
      <Glyph size={15} />
    </span>
  );
}

export function Row({
  icon,
  title,
  detail,
  onClick,
  end,
  current,
  disabled,
  label,
}: {
  icon: React.ReactNode;
  title: string;
  detail?: string;
  onClick: () => void;
  end?: React.ReactNode;
  current?: boolean;
  disabled?: boolean;
  label?: string;
}) {
  return (
    <button
      type="button"
      className="wc-row"
      onClick={onClick}
      aria-current={current}
      aria-label={label}
      disabled={disabled}
    >
      {icon}
      <span className="wc-row-text">
        <strong>{title}</strong>
        {detail && <small>{detail}</small>}
      </span>
      {end ?? (current ? <Check size={16} className="wc-blue" /> : <ChevronRight size={15} />)}
    </button>
  );
}

export const readyDriver = (d: DriverDescriptor) => (d.health ? d.health === "ready" : d.available);

export function useSuggestion() {
  const { hostPeers, getPeerDrivers, info, settings } = useStore();
  const host = hostPeers.find((p) => p.is_local) ?? hostPeers.find((p) => p.online) ?? hostPeers[0];
  const drivers = host ? getPeerDrivers(host.endpoint_id).filter(readyDriver) : [];
  const driver =
    drivers.find((d) => d.name === "codex")?.name ?? (drivers.length ? pickDefaultDriver(drivers) : "");
  return {
    node: host?.endpoint_id ?? "",
    host: host?.label || "",
    driver,
    path: host?.is_local ? (info?.cwd ?? ".") : ".",
    isolate: settings.default_worktree && driver !== "mock",
  };
}

export function ChatReturn({ compact = false }: { compact?: boolean }) {
  const { lead, home, bring, trail, back } = usePortals();
  const { activeSession } = useStore();
  const other = activeSession && lead && lead.session_id !== activeSession.session_id;
  return (
    <div className="wc-return">
      {trail.previous !== "home" && <BackButton />}
      <button
        className="wc-quiet"
        onClick={trail.previous === "home" ? back : home}
        title="Main chat"
        aria-label="Main chat"
      >
        {trail.previous === "home" ? <ArrowLeft size={15} /> : <MessageCircle size={15} />}
        {compact ? (
          "Chat"
        ) : (
          <>
            <Avatar driver={lead?.driver ?? "codex"} />
            {lead ? agentName(lead.driver) : "Main chat"}
          </>
        )}
      </button>
      {other && (
        <button
          type="button"
          className="wc-icon"
          onClick={() => bring(activeSession)}
          title="Ask the lead about this session"
          aria-label="Bring session to lead"
        >
          <ArrowUpLeft size={15} />
        </button>
      )}
    </div>
  );
}
