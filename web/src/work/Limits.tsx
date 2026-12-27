import { useStore } from "../store";
import { useWork } from "./context";
import type { DelegationLimits, ResourceRef } from "./model";

export const defaultLimits: DelegationLimits = { workers: 4, depth: 4, machines: null, environments: null };
const resource = (r: ResourceRef) => r.node + "/" + r.id;

export function EnvironmentLinks({
  value,
  change,
}: {
  value: ResourceRef[];
  change: (r: ResourceRef[]) => void;
}) {
  const { machines } = useWork();
  const choices = new Map<string, { title: string; ref: ResourceRef }>();
  for (const host of machines.values())
    for (const env of host.environments?.items || []) {
      const ref = { node: host.node_id, id: env.id };
      choices.set(resource(ref), { title: env.name + " · " + host.name, ref });
    }
  for (const ref of value)
    if (!choices.has(resource(ref))) choices.set(resource(ref), { title: "Unavailable · " + ref.id, ref });
  return choices.size ? (
    <div className="scope-list">
      {[...choices].map(([key, { ref, title }]) => (
        <label className="w-work-check" key={key}>
          <input
            type="checkbox"
            checked={value.some((r) => resource(r) === key)}
            onChange={(e) =>
              change(e.target.checked ? [...value, ref] : value.filter((r) => resource(r) !== key))
            }
          />
          {title}
        </label>
      ))}
    </div>
  ) : (
    <p className="w-muted">No saved environments on connected machines.</p>
  );
}

export function Limits({
  value,
  change,
}: {
  value: DelegationLimits;
  change: (v: DelegationLimits) => void;
}) {
  const { machines } = useWork();
  const { hostPeers } = useStore();
  const nodes = new Map(hostPeers.map((p) => [p.endpoint_id, machines.get(p.endpoint_id)?.name || p.label]));
  const hosts = value.machines;
  for (const node of hosts || []) if (!nodes.has(node)) nodes.set(node, "Unavailable · " + node.slice(0, 10));
  const options = (label: string, key: "workers" | "depth") => (
    <label>
      {label}
      <select
        aria-label={label}
        className="w-input"
        value={value[key]}
        onChange={(e) => change({ ...value, [key]: +e.target.value })}
      >
        {[0, 1, 2, 3, 4].map((n) => (
          <option key={n} value={n}>
            {n || "None"}
          </option>
        ))}
      </select>
    </label>
  );
  return (
    <fieldset className="limit-fields">
      <legend>Delegation limits</legend>
      <div className="manager-target">
        {options("Concurrent workers", "workers")}
        {options("Delegation depth", "depth")}
      </div>
      <p className="w-muted">
        Each assignment uses one slot plus any it reserves. Depth 1 allows direct workers only. Set either
        limit to zero to stop new assignments.
      </p>
      <label className="w-work-check">
        <input
          type="checkbox"
          checked={!!hosts}
          onChange={(e) => change({ ...value, machines: e.target.checked ? [] : null })}
        />
        Limit machines
      </label>
      {hosts && (
        <div className="scope-list">
          {[...nodes].map(([node, label]) => (
            <label className="w-work-check" key={node}>
              <input
                type="checkbox"
                checked={hosts.includes(node)}
                onChange={(e) =>
                  change({
                    ...value,
                    machines: e.target.checked ? [...hosts, node] : hosts.filter((n) => n !== node),
                  })
                }
              />
              {label}
            </label>
          ))}
          <p className="w-muted">
            {hosts.length ? "Applies to assignments and new agent messages." : "No target machines allowed."}
          </p>
        </div>
      )}
      <label className="w-work-check">
        <input
          type="checkbox"
          checked={!!value.environments}
          onChange={(e) => change({ ...value, environments: e.target.checked ? [] : null })}
        />
        Require approved environments for new workers
      </label>
      {value.environments && (
        <>
          <EnvironmentLinks
            value={value.environments}
            change={(environments) => change({ ...value, environments })}
          />
          <p className="w-muted">
            {!value.environments.length ? "No new workers allowed. " : ""}Existing agents keep their
            workspaces.
          </p>
        </>
      )}
    </fieldset>
  );
}
