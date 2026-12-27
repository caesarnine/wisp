import { useState } from "react";
import { SlidersHorizontal, ChevronRight } from "lucide-react";
import type { SessionSummary } from "../types";
import { useStore } from "../store";
import { useWork } from "./context";
import { useRecipients } from "./recipients";
import { managerRole, Portrait, portraits } from "./Manager";
import { defaultLimits, EnvironmentLinks, Limits } from "./Limits";
import type { ManagerPreferences } from "./model";

export function ManagerOptions({ session, reload }: { session: SessionSummary; reload: () => void }) {
  const { transport, showToast } = useStore();
  const { machines, readOnly, errors, refresh } = useWork();
  const node = session.owner_node;
  const host = machines.get(node);
  const manager = managerRole(host, session);
  const { leads } = useRecipients(session, false);
  const [draft, edit] = useState<{ id: string; revision: number; value: ManagerPreferences }>();
  const [busy, wait] = useState(false);
  const [error, fail] = useState("");
  if (!host?.delegation_version || !manager) return null;
  const version = host.addresses!.revision!;
  const editable =
    host.access?.manage && host.access?.spawn && host.access?.prompt && !readOnly(node) && !errors.has(node);
  const settings = draft?.value || manager.settings || { avatar: 0, environments: [] };
  const changed = draft && (version !== draft.revision || draft.id !== manager.id);
  function update(next: Partial<ManagerPreferences>) {
    fail("");
    edit({
      id: draft?.id || manager!.id,
      revision: draft?.revision ?? version,
      value: { ...settings, ...next },
    });
  }
  const supervisor = settings.supervisor;
  const key = supervisor ? supervisor.node + "/" + supervisor.id : "";
  const targets = new Map(
    leads.flatMap((lead) =>
      lead.address ? [[lead.session.owner_node + "/" + lead.address.identity_id, lead.title] as const] : []
    )
  );
  async function save() {
    if (!editable || !draft || changed || busy) return;
    wait(true);
    try {
      await transport.work(node, {
        op: "team",
        session_id: session.session_id,
        generation: session.generation,
        command: {
          action: "manager_settings",
          expected: draft.revision,
          identity_id: draft.id,
          preferences: draft.value,
        },
      });
      await refresh(node);
      reload();
      edit(undefined);
      showToast("Manager settings saved");
    } catch (err) {
      fail((err as Error).message);
      await refresh(node);
    } finally {
      wait(false);
    }
  }
  return (
    <details className="team-fold">
      <summary>
        <SlidersHorizontal size={15} />
        Delegation & resources
        <span />
        <ChevronRight size={15} />
      </summary>
      <fieldset className="team-stack" disabled={!editable || busy}>
        <div className="portrait-picker">
          {portraits.map((_, i) => (
            <button
              key={i}
              aria-label={"Avatar " + (i + 1)}
              aria-pressed={i === settings.avatar}
              onClick={() => update({ avatar: i })}
            >
              <Portrait index={i} size={25} />
            </button>
          ))}
        </div>
        {!manager.personal && (
          <label>
            Supervising Manager
            <select
              className="w-input"
              value={key}
              onChange={(e) => {
                const [node, id] = e.target.value.split("/");
                update({ supervisor: id ? { node, id } : null });
              }}
            >
              <option value="">None</option>
              {key && !targets.has(key) && (
                <option disabled value={key}>
                  Unavailable Manager
                </option>
              )}
              {[...targets].map(([id, title]) => (
                <option key={id} value={id}>
                  {title}
                </option>
              ))}
            </select>
          </label>
        )}
        <h3 className="w-work-heading">Associated environments</h3>
        <EnvironmentLinks value={settings.environments} change={(environments) => update({ environments })} />
        <Limits value={settings.limits || defaultLimits} change={(limits) => update({ limits })} />
        <p className="w-muted">
          Limits apply across this Manager’s conversations. Assigned workers keep the limits they received at
          launch. Host permissions still apply.
        </p>
        {changed && <p role="alert">Manager settings changed on another device. Reload before saving.</p>}
        {error && <p role="alert">{error}</p>}
        <div className="team-line">
          {draft && (
            <button
              className="w-btn"
              onClick={() => {
                edit(undefined);
                fail("");
              }}
            >
              Reload settings
            </button>
          )}
          <button className="w-btn w-btn-primary" disabled={!draft || !!changed} onClick={save}>
            Save Manager settings
          </button>
        </div>
      </fieldset>
    </details>
  );
}
