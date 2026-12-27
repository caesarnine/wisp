import { useState } from "react";
import { useWork } from "./context";
import { isReady, managerRole } from "./model";
import { Bot, Check, RefreshCw } from "lucide-react";
import {
  formatEffortLabel,
  formatModelDisplay,
  formatPermissionDesc,
  formatPermissionLabel,
  getEffortOptionsFor,
  getPermissionModesFor,
} from "../api";
import { useStore } from "../store";
import type { DriverDescriptor, SessionSummary } from "../types";
import type { Choice } from "./WorkspacePicker";

// Distinguish rolling aliases from an explicit identifier. Never infer
// billing, account availability or the runtime version from a friendly label.
export function modelPreference(driver: string | undefined, id?: string | null) {
  if (!id) return "Host default";
  if (/-latest$/.test(id) || (driver === "claude" && /^(opus|sonnet|haiku|fable)(\[1m\])?$/.test(id)))
    return "Rolling alias";
  return "Exact ID";
}

export function ProviderMark({ driver, size = 15 }: { driver: string; size?: number }) {
  return driver === "claude" ? (
    <svg aria-hidden width={size} height={size} viewBox="0 0 24 24" color="light-dark(#af4a2c,#f29974)">
      {Array.from({ length: 12 }, (_, i) => (
        <path
          key={i}
          d={"M12 12v-" + (i % 3 === 0 ? 8 : 10)}
          transform={"rotate(" + (i * 30 + 9) + " 12 12)"}
          stroke="currentColor"
          strokeWidth="2.45"
          strokeLinecap="round"
        />
      ))}
    </svg>
  ) : driver === "codex" ? (
    <svg
      aria-hidden
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
    >
      {Array.from({ length: 6 }, (_, i) => (
        <path key={i} d="M8 10V6.5a5.4 5.4 0 0 1 10.2-2L19 6" transform={"rotate(" + i * 60 + " 12 12)"} />
      ))}
      <path d="M8 10l4-2 4 2v4l-4 2-4-2z" />
    </svg>
  ) : driver === "antigravity" ? (
    <svg aria-hidden width={size} height={size} viewBox="0 0 24 24">
      <path fill="light-dark(#3e63c6,#92b1ff)" d="M12 0Q13 11 24 12Q13 13 12 24Q11 13 0 12Q11 11 12 0" />
    </svg>
  ) : (
    <Bot size={size} aria-hidden />
  );
}

type Driver = DriverDescriptor | null | undefined;
export type Picker = "model" | "effort" | "permission";

export function modelLabel(agent: Driver, id?: string | null) {
  if (id) return formatModelDisplay(agent, id);
  const current = agent?.models?.find((m) => m.is_default);
  return current ? "Automatic · " + formatModelDisplay(agent, current.id) : "Automatic";
}

export function approvalLabel(driver: string | undefined, mode?: string | null) {
  return driver === "pi" ? "Pi controls tools" : mode ? formatPermissionLabel(mode) : "Provider default";
}

export function effortLabel(agent: Driver, model?: string | null, effort?: string | null) {
  if (effort) return formatEffortLabel(effort);
  const level = getEffortOptionsFor(agent, model).defaultEffort;
  return level ? "Default · " + formatEffortLabel(level) : "Default effort";
}

export const providerName = (driver: string) =>
  ({
    claude: "Claude Code · Anthropic",
    codex: "Codex · OpenAI",
    antigravity: "Antigravity · Google",
    pi: "Pi",
    acp: "ACP",
    mock: "Mock · simulator",
  })[driver] || driver;

export const driverLabel = (driver: string) =>
  driver === "mock" ? providerName(driver) : providerName(driver).split(" · ")[0];

export const catalogSource = (agent: Driver) =>
  ({
    cli: "Live CLI",
    cached: "Cached list",
    fallback: "Fallback list",
    configured: "Host settings",
    driver: "Built in",
  })[agent?.model_source ?? ""] || "Host list";

function ProviderInfo({ agent, node, session }: { agent: Driver; node: string; session?: SessionSummary }) {
  const { peers, refreshDrivers, eventsBySession, info } = useStore();
  const [busy, setBusy] = useState(false);
  const owner = peers.get(node);
  const name =
    owner?.label || session?.owner_name || (info?.node_id === node ? "This machine" : node.slice(0, 8));
  const source = catalogSource(agent);
  const last =
    session &&
    eventsBySession
      .get(session.session_id)
      ?.findLast(
        (e) =>
          e.generation === session.generation &&
          e.kind.type === "system_notice" &&
          e.kind.category === "model"
      )?.kind;
  const checked = agent?.model_checked_at_ms;
  const driver = agent?.name || session?.driver || "";
  const label = driver ? driverLabel(driver) : "Agents";
  const version = agent?.version?.match(/\d+\.\d+(?:\.\d+)?(?:-[\w.-]+)?/)?.[0] || agent?.version;
  return (
    <div className="model-source">
      <div className="model-host">
        <span>
          {driver && <ProviderMark driver={driver} />}
          {label}
          {version && " " + version} · {name}
        </span>
        <button
          type="button"
          className="w-btn w-btn-ghost w-btn-xs"
          aria-label="Refresh models"
          disabled={busy || !node || owner?.online === false}
          onClick={async () => {
            setBusy(true);
            try {
              await refreshDrivers(node === info?.node_id ? null : node);
            } finally {
              setBusy(false);
            }
          }}
        >
          <RefreshCw size={12} className={busy ? "animate-spin" : ""} />
          {busy ? "Checking…" : "Refresh"}
        </button>
      </div>
      <div className="w-muted" title={checked ? new Date(checked).toLocaleString() : undefined}>
        {agent ? source : "Refresh after setup or sign-in. Select Mock only to run a simulation."}
        {checked
          ? " · " + new Date(checked).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
          : ""}
        {["fallback", "cached", "configured"].includes(agent?.model_source ?? "") &&
          " · Availability unconfirmed"}
      </div>
      {session && (
        <div className="w-muted">
          {last?.type === "system_notice"
            ? (last.title === "Claude accepted" ? "Last accepted · " : "Last reported · ") + last.body
            : "No model confirmed by this agent"}
        </div>
      )}
    </div>
  );
}

function ModelOptions({ agent, model }: { agent: Driver; model?: string | null }) {
  return (
    <>
      <option value="">{modelLabel(agent)}</option>
      {model && !agent?.models?.some((m) => m.id === model) && (
        <option value={model}>{model} · unlisted</option>
      )}
      {agent?.models?.map((m) => (
        <option value={m.id} key={m.id} title={m.id}>
          {formatModelDisplay(agent, m.id)}
          {agent?.name === "pi" && " · " + m.id.split("/")[0]}
        </option>
      ))}
    </>
  );
}
export { ModelOptions };

export function LaunchFields({
  agent,
  node,
  value,
  mode,
  onChange,
}: {
  agent: Driver;
  node: string;
  value: Choice;
  mode: string;
  onChange: (v: Choice) => void;
}) {
  const { showToast } = useStore();
  const [custom, setCustom] = useState(false);
  const modes = getPermissionModesFor(agent);
  const effort = getEffortOptionsFor(agent, value.model);
  function selectModel(model: string) {
    const compatible = !value.effort || getEffortOptionsFor(agent, model).levels.includes(value.effort);
    if (!compatible) showToast("Effort reset to Default for this model");
    onChange({
      ...value,
      driver: agent?.name || value.driver,
      model,
      effort: compatible ? value.effort : "",
    });
  }
  if (!agent) {
    return node ? (
      <div className="full-field">
        <ProviderInfo agent={agent} node={node} />
      </div>
    ) : null;
  }
  return (
    <>
      <label>
        Approvals
        <select
          aria-label="Approvals"
          className="w-input"
          value={mode}
          disabled={!modes.length}
          onChange={(e) => onChange({ ...value, mode: e.target.value })}
        >
          {!modes.length && <option value="">{approvalLabel(agent.name)}</option>}
          {modes.map((m) => (
            <option key={m} value={m}>
              {formatPermissionLabel(m)}
            </option>
          ))}
        </select>
      </label>
      <label>
        Model
        <select
          aria-label="Model"
          className="w-input"
          value={custom ? "__custom" : value.model}
          onChange={(e) => {
            const manual = e.target.value === "__custom";
            setCustom(manual);
            selectModel(manual ? "" : e.target.value);
          }}
        >
          <ModelOptions agent={agent} model={custom ? undefined : value.model} />
          {agent.supports_custom_model && <option value="__custom">Custom model ID…</option>}
        </select>
      </label>
      {!!effort.levels.length && (
        <label>
          Effort
          <select
            aria-label="Effort"
            className="w-input"
            value={value.effort}
            onChange={(e) => onChange({ ...value, effort: e.target.value })}
          >
            <option value="">{effortLabel(agent, value.model)}</option>
            {effort.levels.map((l) => (
              <option key={l} value={l}>
                {formatEffortLabel(l)}
              </option>
            ))}
          </select>
        </label>
      )}
      {custom && (
        <label className="full-field">
          Custom model ID
          <input
            type="text"
            autoComplete="off"
            spellCheck={false}
            maxLength={512}
            className="w-input w-mono"
            value={value.model}
            placeholder="Leave empty for Automatic"
            onChange={(e) => selectModel(e.target.value.trim())}
          />
        </label>
      )}
      <div className="full-field">
        {value.model && (
          <div className="model-detail">
            {modelPreference(agent.name, value.model)} · <code>{value.model}</code>
          </div>
        )}
        <div className="model-detail">{formatPermissionDesc(mode, agent.name)}</div>
        {value.model && !agent.models?.some((m) => m.id === value.model) && (
          <div className="model-warning">This ID is outside the host’s list. Verify it before sending.</div>
        )}
        <ProviderInfo node={node} agent={agent} />
      </div>
    </>
  );
}

export function SessionChoices({
  session,
  agent,
  section,
  close,
  leave,
}: {
  session: SessionSummary;
  agent: Driver;
  section?: Picker;
  close?: () => void;
  leave?: () => void;
}) {
  const { updateSessionConfig, setActiveModal, showToast, getPeerDrivers } = useStore();
  const { machines, readOnly, open, panel, errors } = useWork();
  const node = session.owner_node;
  const host = machines.get(node);
  const manager = managerRole(host, session);
  const canSwitch =
    !readOnly(node) &&
    !errors.has(node) &&
    !session.archived_at_ms &&
    host?.access?.spawn &&
    host.access.prompt &&
    host.access.workspace &&
    (!manager || ((host.work_version || 0) >= 14 && host.access.manage)) &&
    getPeerDrivers(node).some((d) => d.name !== session.driver && d.name !== "mock" && isReady(d));
  // Leave a phone sheet or Home dialog before opening another modal.
  function leaveSettings() {
    close?.();
    leave?.();
    if (panel?.kind === "provider") open(null);
  }
  const [saving, setSaving] = useState(false);
  const [error, fail] = useState("");
  const [filter, search] = useState("");
  const options = agent?.models || [];
  const query = filter.trim().toLowerCase();
  const matches = query
    ? options.filter((m) => (m.id + " " + m.label).toLowerCase().includes(query))
    : options;
  const current = session.model;
  const effort = getEffortOptionsFor(agent, current);
  const modes = getPermissionModesFor(agent);
  const mode = session.permission_mode;
  const nextTurn = session.state === "running" || session.state === "waiting_approval";
  const change = async (patch: {
    model?: string | null;
    effort?: string | null;
    permission_mode?: string | null;
  }) => {
    if (saving) return;
    const reset =
      "model" in patch &&
      session.effort &&
      !getEffortOptionsFor(agent, patch.model).levels.includes(session.effort);
    setSaving(true);
    fail("");
    try {
      await updateSessionConfig(session.session_id, reset ? { ...patch, effort: null } : patch);
      if (reset) showToast("Effort reset to Default for this model");
      close?.();
    } catch (err) {
      fail((err as Error).message);
      showToast((err as Error).message);
    } finally {
      setSaving(false);
    }
  };
  function row(label: string, detail: string | undefined, active: boolean, select: () => void, key = label) {
    return (
      <button
        key={key}
        type="button"
        className="model-row"
        aria-pressed={active}
        onClick={select}
        disabled={saving}
      >
        <span>
          {label}
          {detail && <small>{detail}</small>}
        </span>
        {active && <Check size={14} />}
      </button>
    );
  }
  return (
    <div className="model-menu">
      {nextTurn && (
        <p className="model-detail">
          Changes apply to the next turn. The current turn keeps its permissions.
        </p>
      )}
      {error && (
        <div role="alert" className="model-warning">
          {error}
        </div>
      )}
      {(!section || section === "model") && (
        <>
          <ProviderInfo node={session.owner_node} agent={agent} session={session} />
          {(options.length > 6 || filter) && (
            <input
              className="w-input"
              aria-label="Filter models"
              placeholder="Filter by model or provider"
              value={filter}
              onChange={(e) => search(e.target.value)}
            />
          )}
          <div className="model-list" data-short={matches.length < 6 || undefined}>
            {row(
              "Automatic",
              options.find((m) => m.is_default)?.label || "Follow the host default",
              !current,
              () => change({ model: null })
            )}
            {current && !options.some((m) => m.id === current) && (
              <div className="model-warning">Selected · {current} is outside the current list</div>
            )}
            {query && !matches.length && (
              <div className="model-detail" role="status">
                No matching models
              </div>
            )}
            {matches.map((m) =>
              row(
                formatModelDisplay(agent, m.id),
                modelPreference(agent?.name, m.id) +
                  " · " +
                  m.id +
                  (m.description && m.description !== m.label && m.description !== m.id
                    ? " · " + m.description
                    : ""),
                current === m.id,
                () => change({ model: m.id }),
                m.id
              )
            )}
          </div>
          {agent?.supports_custom_model &&
            row("Custom model ID…", undefined, false, () => {
              leaveSettings();
              setActiveModal({ kind: "custom_model", sessionId: session.session_id });
            })}
          {canSwitch &&
            row(
              "Change provider…",
              manager
                ? "New conversation with the same Manager"
                : "Fork with a handoff from this conversation",
              false,
              () => {
                leaveSettings();
                if (manager) open({ kind: "manager", previous: session.session_id });
                else setActiveModal({ kind: "fork", sessionId: session.session_id });
              }
            )}
        </>
      )}
      {(!section || section === "effort") && (!!effort.levels.length || session.effort) && (
        <>
          <h4>Reasoning effort</h4>
          <div className="effort-choices">
            {row(
              "Default",
              effort.defaultEffort ? formatEffortLabel(effort.defaultEffort) : undefined,
              !session.effort,
              () => change({ effort: null })
            )}
            {effort.levels.map((l) =>
              row(formatEffortLabel(l), undefined, l === session.effort, () => change({ effort: l }), l)
            )}
          </div>
        </>
      )}
      {(!section || section === "permission") && (
        <>
          <h4>Approvals</h4>
          {!mode && !!modes.length && (
            <p className="model-detail">
              Using the provider’s default. Select a mode to set an explicit policy.
            </p>
          )}
          {modes.map((m) =>
            row(
              formatPermissionLabel(m),
              formatPermissionDesc(m, agent?.name),
              mode === m,
              () => change({ permission_mode: m }),
              m
            )
          )}
          {!modes.length && (
            <div className="model-detail">
              {session.driver === "pi"
                ? formatPermissionDesc("", "pi")
                : "No permission modes reported on this machine."}
            </div>
          )}
          {session.driver === "pi" &&
            session.permission_mode &&
            row("Clear unsupported mode", session.permission_mode, false, () =>
              change({ permission_mode: null })
            )}
        </>
      )}
    </div>
  );
}
