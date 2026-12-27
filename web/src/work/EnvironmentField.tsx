import { useWork } from "./context";
import type { EnvironmentRef, EnvironmentSummary } from "./model";
import { driverLabel, approvalLabel, modelLabel } from "./ModelFields";
import { useStore } from "../store";

export function environmentChoice(e: EnvironmentSummary) {
  return { driver: e.driver, model: e.model || "", effort: e.effort || "", mode: e.permission_mode || "" };
}

export function EnvironmentField({
  node,
  value,
  onChange,
  allowEmpty = false,
  allowed,
}: {
  node: string;
  allowed?: string[];
  value?: EnvironmentRef;
  onChange: (env?: EnvironmentSummary) => void;
  allowEmpty?: boolean;
}) {
  const { machines, open } = useWork();
  const { getPeerDrivers } = useStore();
  const host = machines.get(node);
  const options = (host?.environments?.items || []).filter((e) => !allowed || allowed.includes(e.id));
  const e = options.find((e) => e.id === value?.id && e.revision === value?.revision);
  if (!value && !options.length && !(allowEmpty && host?.environment_version)) return null;
  const agent = getPeerDrivers(node).find((d) => d.name === e?.driver);
  return (
    <div className="environment-field">
      <label>
        Environment
        <select
          className="w-input"
          aria-label="Environment"
          value={value && !e ? "stale" : value?.id || ""}
          onChange={(event) => onChange(options.find((e) => e.id === event.target.value))}
        >
          <option value="" disabled={!!allowed}>
            {allowed ? "Choose an environment…" : "One-off workspace"}
          </option>
          {value && !e && (
            <option disabled value="stale">
              Unavailable revision
            </option>
          )}
          {options.map((o) => (
            <option key={o.id} value={o.id} disabled={o.requires_commands && !host?.can_run}>
              {o.name}
              {o.requires_commands && !host?.can_run ? " · Commands disabled" : ""}
            </option>
          ))}
        </select>
      </label>
      {!options.length && !value && (
        <button type="button" className="w-btn" onClick={() => open({ kind: "environments", node })}>
          Manage
        </button>
      )}
      {value && !e && (
        <p role="alert">This environment changed. Review its latest settings before sending.</p>
      )}
      {e && (
        <div className="environment-info">
          <span className="environment-provider">
            {driverLabel(e.driver)} · {modelLabel(agent, e.model)}
            {e.effort && " · " + e.effort} · {approvalLabel(e.driver, e.permission_mode)}
          </span>
          <span>
            {!e.folder_count
              ? "Scratch"
              : (e.isolated ? "Isolated" : "Direct access") +
                " · " +
                e.folder_count +
                (e.folder_count === 1 ? " folder" : " folders")}
            {e.setup > 0 && " · " + e.setup + " setup"}
            {e.checks > 0 && " · " + e.checks + (e.checks === 1 ? " check" : " checks")}
            {e.retries > 0 && " · Up to " + e.retries + " repairs"}
            {e.credentials > 0 && " · Uses host secrets"}
            {e.publish && " · Can publish"}
          </span>
        </div>
      )}
    </div>
  );
}
