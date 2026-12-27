import { useEffect, useState } from "react";
import { ArrowLeft, ChevronRight, RefreshCw } from "lucide-react";
import { useStore } from "../store";
import { useWork } from "./context";
import { managerRole } from "./Manager";
import Team from "./Team";
import { watchStates } from "./FollowUps";
import { Coverage } from "./Reports";

export default function Automations({ owner }: { owner?: string }) {
  const { sessions, activeSession } = useStore();
  const { groups, machines, refresh, readOnly, errors, open } = useWork();
  const [busy, setBusy] = useState(false);
  const [target, select] = useState("");
  const available = [...sessions.values()]
    .filter((s) => {
      const host = machines.get(s.owner_node);
      const access = host?.access;
      return (
        !s.archived_at_ms &&
        !groups.get(s.thread_id)?.task.archived &&
        !errors.has(s.owner_node) &&
        host?.automations &&
        !readOnly(s.owner_node) &&
        access?.manage &&
        access.prompt &&
        access.workspace
      );
    })
    .map((s) => {
      const host = machines.get(s.owner_node);
      const manager = managerRole(host, s);
      return {
        priority: manager?.personal ? 0 : manager ? 1 : s === activeSession ? 2 : 3,
        name: (manager?.name || s.title) + " · " + (host?.name || s.owner_name),
        id: s.session_id,
      };
    })
    .sort((a, b) => a.priority - b.priority || a.name.localeCompare(b.name));
  const selected = target || available[0]?.id;
  const index = [...machines.values()]
    .flatMap((m) => (m.automations || []).map((w) => ({ ...w, node: m.node_id, machine: m.name })))
    .sort((a, b) => b.created - a.created);
  const missing = [...machines.values()].filter((m) => m.automations === undefined && !errors.has(m.node_id));
  const executions = [...machines.values()]
    .flatMap((m) =>
      Object.values(m.executions || {}).map((r) => ({ ...r, node: m.node_id, machine: m.name }))
    )
    .filter((r) => sessions.has(r.id) && !sessions.get(r.id)?.archived_at_ms)
    .sort((a, b) => b.updated_at_ms - a.updated_at_ms);
  const active = executions.filter((r) =>
    ["preparing", "working", "verifying", "repairing", "publishing", "monitoring"].includes(r.state)
  );
  const live = index.filter((w) => w.state === "watching" || w.state === "sending");
  const past = index.filter((w) => !live.includes(w));
  const nodes = [...machines.keys()].filter((node) => !errors.has(node));
  async function update() {
    setBusy(true);
    try {
      await Promise.all(nodes.map(refresh));
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    if (!owner) void update();
  }, [owner]);
  const visit = (id?: string) => open({ kind: "automations", owner: id });
  const s = owner && sessions.get(owner);
  const group = s && groups.get(s.thread_id);
  if (owner)
    return (
      <div className="w-work-body">
        <button className="w-btn w-btn-ghost" onClick={() => visit()}>
          <ArrowLeft size={15} />
          All automations
        </button>
        {s && group ? (
          <>
            <h3 className="w-work-heading">
              {s.title} · {machines.get(s.owner_node)?.name || s.owner_name}
            </h3>
            {errors.has(s.owner_node) ? (
              <p role="alert">{errors.get(s.owner_node)}</p>
            ) : (
              <Team session={s} group={group} focus="automations" />
            )}
          </>
        ) : (
          <p>This conversation is unavailable.</p>
        )}
      </div>
    );
  function row(item: (typeof index)[number]) {
    const s = sessions.get(item.owner);
    return (
      <button
        key={item.id}
        disabled={s?.owner_node !== item.node}
        className="activity-row"
        onClick={() => visit(item.owner)}
      >
        <span>
          <strong>{item.purpose}</strong>
          <small>
            {s?.title || "Conversation unavailable"} · {item.machine} · {watchStates[item.state]}
            {errors.has(item.node) ? " · Last known state" : ""}
          </small>
          {item.state === "watching" && <small>Due {new Date(item.expires).toLocaleString()}</small>}
        </span>
        <ChevronRight size={15} />
      </button>
    );
  }
  return (
    <div className="w-work-body">
      <Coverage />
      {missing.length > 0 && (
        <p className="w-muted">Update {missing.map((m) => m.name).join(", ")} to list follow-ups.</p>
      )}
      <p className="w-muted">
        Resume a conversation after a delay, a worker’s report or a change in a workspace. The machine runs
        the follow-up even when you close Wisp.
      </p>
      {available.length > 0 && (
        <div className="manager-target">
          <label>
            Conversation
            <select className="w-input" onChange={(e) => select(e.target.value)} value={selected}>
              {available.map((r) => (
                <option value={r.id} key={r.id}>
                  {r.name}
                </option>
              ))}
            </select>
          </label>
          <button
            className="w-btn"
            disabled={!available.some((r) => r.id === selected)}
            onClick={() => visit(selected)}
          >
            Manage follow-ups
          </button>
        </div>
      )}
      {active.length > 0 && (
        <section className="home-block">
          <h2>
            Running in the background <span>{active.length}</span>
          </h2>
          {active.map((r) => (
            <button className="activity-row" key={r.id} onClick={() => open({ kind: "execution", id: r.id })}>
              <span>
                <strong>{sessions.get(r.id)?.title}</strong>
                <small>
                  {r.name} · {r.machine} · {errors.has(r.node) ? "Last known state · " : ""}
                  {r.reason}
                </small>
              </span>
              <ChevronRight size={15} />
            </button>
          ))}
        </section>
      )}
      <section className="home-block">
        <h2>
          Active <span>{live.length}</span>
          <button
            className="w-btn w-btn-ghost"
            aria-label="Refresh automations"
            onClick={update}
            disabled={busy}
          >
            <RefreshCw size={15} />
          </button>
        </h2>
        {live.map(row)}
        {!live.length && (
          <p className="blank-inbox">{busy ? "Checking machines…" : "No active follow-ups reported"}</p>
        )}
      </section>
      {past.length > 0 && (
        <section className="home-block">
          <h2>Recent follow-ups</h2>
          {past.map(row)}
        </section>
      )}
    </div>
  );
}
