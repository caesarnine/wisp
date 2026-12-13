import React, { useEffect, useState } from "react";
import {
  Activity,
  AtSign,
  CalendarClock,
  Check,
  ChevronRight,
  Clock,
  Pause,
  Play,
  Plus,
  Radio,
  Trash2,
} from "lucide-react";
import { useStore } from "../store";
import { type ControlPage, useWork } from "./context";
import type { Agent, Overview, Rule } from "./model";
import type { SessionSummary } from "../types";

const pages = { Agents: AtSign, Activity, Automations: CalendarClock };
const stamp = (ms: number) =>
  new Date(ms).toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
  });
function sessionName(s: SessionSummary) {
  return s.title + " · " + s.driver + " · " + s.owner_name;
}

export function useAddresses() {
  const { machines } = useWork();
  return [...machines.values()].flatMap((owner) =>
    (owner.control?.agents ?? []).map((agent) => ({ agent, owner })),
  );
}

export function ControlLinks() {
  const { open } = useWork();
  return (
    <nav aria-label="Agent management" className="w-control-links">
      {(Object.keys(pages) as ControlPage[]).map((page) => {
        const Icon = pages[page];
        return (
          <button key={page} onClick={() => open({ kind: "control", page })}>
            <Icon size={15} />
            {page}
          </button>
        );
      })}
    </nav>
  );
}

function Dot({ session }: { session?: SessionSummary }) {
  const color = session?.pending_approvals
    ? "amber"
    : session?.state === "running"
      ? "green"
      : session?.state === "failed"
        ? "red"
        : "muted";
  return (
    <span
      className="w-activity-dot"
      style={{ color: "var(--w-" + color + ")" }}
      aria-label={session?.state ?? "Unavailable"}
      title={session?.state ?? "Unavailable"}
    />
  );
}

export function AgentLinks() {
  const agents = useAddresses();
  const { sessions, activeSession, selectSession, filterMachine, filterQuery, filterRepo } = useStore();
  const { open } = useWork();
  const rows = agents.filter(({ agent }) => {
    const s = sessions.get(agent.session_id);
    return (
      s &&
      !s.archived_at_ms &&
      (!filterMachine || s.owner_name === filterMachine) &&
      [s.title, agent.name, agent.description, agent.status, s.owner_name]
        .join(" ")
        .toLowerCase()
        .includes(filterQuery.trim().toLowerCase())
    );
  });
  if (!rows.length || filterRepo) return null;
  return (
    <section className="mb-4">
      <button
        className="w-work-heading flex items-center gap-1 ml-2"
        onClick={() => open({ kind: "control", page: "Agents" })}
      >
        Named agents <ChevronRight size={12} />
      </button>
      {rows.map(({ agent: a, owner }) => {
        const s = sessions.get(a.session_id)!;
        return (
          <button
            key={owner.node_id + a.name}
            className="w-work-row"
            data-selected={activeSession?.session_id === a.session_id}
            onClick={() => selectSession(a.session_id)}
          >
            <span className="flex items-center gap-2">
              <Dot session={s} />
              <strong className="truncate">{a.name}</strong>
              <span className="ml-auto text-xs w-muted truncate">{s.owner_name}</span>
            </span>
            <span className="block truncate pl-4 text-xs w-muted">{a.status || a.description || s.title}</span>
          </button>
        );
      })}
    </section>
  );
}

export function Switcher() {
  const { current, open } = useWork();
  const { selectSession, activeSession } = useStore();
  const agents = useAddresses();
  return (
    <div className="p-2">
      {current?.active.map((s) => (
        <button
          key={s.session_id}
          className="w-work-row"
          data-selected={s.session_id === activeSession?.session_id}
          onClick={() => {
            open(null);
            void selectSession(s.session_id);
          }}
        >
          <strong>{agents.find((a) => a.agent.session_id === s.session_id)?.agent.name ?? s.title}</strong>
          <span className="block text-xs w-muted">
            {s.driver} · {s.owner_name} · {s.state}
          </span>
        </button>
      ))}
    </div>
  );
}

type Send = (request: Record<string, unknown>) => Promise<void>;
function TargetSelect({
  owner,
  session,
  named,
  value,
  change,
}: {
  owner: Overview;
  session?: string;
  named: boolean;
  value: string;
  change: (s: string) => void;
}) {
  const { sessions } = useStore();
  return (
    <label>
      {named ? "Deliver to" : "Conversation"}
      <select className="w-input" required value={value} onChange={(e) => change(e.target.value)}>
        <option value="">Choose a conversation</option>
        {named &&
          owner.control?.agents.map((a) => (
            <option key={a.name} value={a.name}>
              {a.name} · follows the address
            </option>
          ))}
        {[...sessions.values()]
          .filter((s) => s.session_id === session || (!s.archived_at_ms && s.state !== "moved"))
          .map((s) => (
            <option key={s.session_id} value={s.session_id}>
              {sessionName(s)}
            </option>
          ))}
      </select>
    </label>
  );
}

function AgentForm({
  agent,
  owner,
  initial,
  send,
}: {
  agent?: Agent;
  owner: Overview;
  initial?: string;
  send: Send;
}) {
  const [session, setSession] = useState(agent?.session_id ?? initial ?? "");
  const [remove, setRemove] = useState(false);
  return (
    <form
      className="w-work-form"
      onSubmit={(e) => {
        e.preventDefault();
        const f = new FormData(e.currentTarget);
        void send({
          kind: "bind",
          name: agent?.name ?? f.get("name"),
          session_id: session,
          description: f.get("description"),
          instructions: f.get("instructions"),
          revision: agent?.revision ?? 0,
        });
      }}
    >
      <label>
        Agent address
        <input
          className="w-input"
          required
          name="name"
          placeholder="@research"
          maxLength={49}
          defaultValue={agent?.name}
          disabled={!!agent}
        />
      </label>
      <TargetSelect owner={owner} named={false} session={agent?.session_id} value={session} change={setSession} />
      <label>
        Description
        <input
          className="w-input"
          name="description"
          placeholder="Runs training experiments"
          defaultValue={agent?.description}
          maxLength={512}
        />
      </label>
      <label>
        Instructions for automatic messages
        <textarea
          rows={3}
          className="w-input"
          name="instructions"
          placeholder="Optional context for schedules and subscriptions"
          defaultValue={agent?.instructions}
        />
      </label>
      <p className="text-xs w-muted">
        {agent && agent.session_id !== session
          ? "Future messages and rules for " +
            agent.name +
            " will follow the new conversation. Queued messages keep their original recipient."
          : "The address stays on " +
            owner.name +
            " when the conversation moves. Paired hosts can discover it. Keep private information out."}
      </p>
      <div className="flex gap-2 items-center">
        <button className="w-btn w-btn-primary">Save agent</button>
        {agent && (
          <button
            type="button"
            className="w-btn w-btn-ghost"
            onClick={() =>
              remove ? void send({ kind: "unbind", name: agent.name, revision: agent.revision }) : setRemove(true)
            }
          >
            {remove ? "Confirm removal" : "Remove address"}
          </button>
        )}
      </div>
    </form>
  );
}

function RuleForm({ owner, initial, send }: { owner: Overview; initial?: string; send: Send }) {
  const [mode, setMode] = useState("Once");
  const [target, setTarget] = useState(
    owner.control?.agents.find((a) => a.session_id === initial)?.name ?? initial ?? "",
  );
  const [error, setError] = useState("");
  const [timing, setTiming] = useState("delay");
  const [cron, setCron] = useState("0 8 * * 1-5");
  const presets = ["0 8 * * 1-5", "0 8 * * *", "0 * * * *"];
  const subscribe = mode === "Topic";
  return (
    <form
      className="w-work-form"
      onSubmit={(e) => {
        e.preventDefault();
        const f = new FormData(e.currentTarget);
        setError("");
        try {
          const details = subscribe
            ? { topic: f.get("topic"), once: f.has("once"), filter: JSON.parse(String(f.get("filter") || "{}")) }
            : mode === "Recurring"
              ? { cron, timezone: f.get("timezone") }
              : timing === "delay"
                ? { after: f.get("delay") }
                : { at: new Date(String(f.get("at"))).toISOString() };
          void send({ kind: subscribe ? "subscribe" : "schedule", message: f.get("message"), target, ...details });
        } catch {
          setError("Check the event filter or time.");
        }
      }}
    >
      <div className="grid grid-cols-3 w-segment">
        {["Once", "Recurring", "Topic"].map((v) => (
          <button
            type="button"
            className="w-segment-item py-1.5"
            key={v}
            data-active={mode === v}
            onClick={() => {
              setMode(v);
              setError("");
            }}
          >
            {v}
          </button>
        ))}
      </div>
      <TargetSelect owner={owner} named value={target} change={setTarget} />
      {subscribe ? (
        <>
          <label>
            Topic
            <input className="w-input" required name="topic" placeholder="ml/experiments/*" list="w-topics" />
            <datalist id="w-topics">
              {[
                "machine/online",
                "machine/offline",
                "session/created",
                "session/idle",
                "session/failed",
                "approval/requested",
                "command/exited",
                "artifact/published",
              ].map((t) => (
                <option key={t} value={"wisp/" + t} />
              ))}
            </datalist>
          </label>
          <label>
            Match event fields (optional JSON)
            <input className="w-input" name="filter" placeholder={'{"machine":"gpu-01"}'} />
          </label>
          <label className="w-work-check">
            <input type="checkbox" name="once" />
            Stop after the first match
          </label>
        </>
      ) : mode === "Recurring" ? (
        <>
          <label>
            Repeat
            <select
              className="w-input"
              value={presets.includes(cron) ? cron : ""}
              onChange={(e) => setCron(e.target.value)}
            >
              <option value="0 8 * * 1-5">Weekdays at 8 AM</option>
              <option value="0 8 * * *">Every day at 8 AM</option>
              <option value="0 * * * *">Hourly</option>
              <option value="">Custom</option>
            </select>
          </label>
          <label>
            Cron expression
            <input className="w-input w-mono" required value={cron} onChange={(e) => setCron(e.target.value)} />
          </label>
          <label>
            Time zone
            <input
              className="w-input"
              required
              name="timezone"
              defaultValue={Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"}
            />
          </label>
        </>
      ) : (
        <div className="grid grid-cols-[auto_1fr] gap-3">
          <label>
            When
            <select className="w-input" value={timing} onChange={(e) => setTiming(e.target.value)}>
              <option value="delay">After</option>
              <option value="time">At</option>
            </select>
          </label>
          {timing === "delay" ? (
            <label>
              Delay (s, m, h, d)
              <input className="w-input" name="delay" defaultValue="30m" required />
            </label>
          ) : (
            <label>
              Local time
              <input className="w-input" type="datetime-local" required name="at" />
            </label>
          )}
        </div>
      )}
      <label>
        Message
        <textarea
          className="w-input"
          name="message"
          required={!subscribe}
          rows={3}
          placeholder={
            subscribe
              ? "What should the agent do with this event?"
              : "Check the latest experiment and summarize the results."
          }
        />
      </label>
      <p className="text-xs w-muted">
        {owner.name} must be online to {subscribe ? "receive this topic" : "run the schedule"}. Delivery can wake a
        sleeping agent and use tokens.
      </p>
      {error && <p role="alert">{error}</p>}
      <button className="w-btn w-btn-primary self-start">{subscribe ? "Subscribe" : "Save schedule"}</button>
    </form>
  );
}

function RuleRow({ rule: r, send, title }: { rule: Rule; send: Send; title: (s: string) => string }) {
  const [remove, setRemove] = useState(false);
  const Icon = r.topic ? Radio : Clock;
  return (
    <div className="w-control-row">
      <Icon size={16} className="mt-1 w-muted shrink-0" />
      <div className="flex-1 min-w-0">
        <strong>{r.message || r.topic}</strong>
        <p className="text-xs w-muted">
          {title(r.target)} ·{" "}
          {r.paused ? "Paused" : r.next_ms ? "Next " + stamp(r.next_ms) : r.once ? "First match" : "Every match"}
        </p>
        <details className="text-xs mt-1">
          <summary className="w-muted">
            {r.topic || (r.cron ? r.cron + " · " + r.timezone : "One-time reminder")}
          </summary>
          {r.filter && (
            <p>
              Filter · <code>{JSON.stringify(r.filter)}</code>
            </p>
          )}
          <p>Created by {title(r.creator)}</p>
          <code>{r.id}</code>
        </details>
      </div>
      <button
        className="w-btn w-btn-ghost w-btn-icon"
        aria-label={r.paused ? "Resume rule" : "Pause rule"}
        title={r.paused ? "Resume" : "Pause"}
        onClick={() => send({ kind: "pause", id: r.id, paused: !r.paused })}
      >
        {r.paused ? <Play size={15} /> : <Pause size={15} />}
      </button>
      <button
        className="w-btn w-btn-ghost w-btn-icon"
        aria-label={remove ? "Confirm removal" : "Cancel rule"}
        title={remove ? "Confirm removal" : "Cancel rule"}
        onClick={() => (remove ? void send({ kind: "cancel", id: r.id }) : setRemove(true))}
      >
        {remove ? <Check color="var(--w-red)" size={16} /> : <Trash2 size={15} />}
      </button>
    </div>
  );
}

function ActivityFeed() {
  const { machines, open } = useWork();
  const { sessions, selectSession } = useStore();
  const [eventsOnly, setEventsOnly] = useState(false);
  const addresses = useAddresses();
  const nameFor = (id: string) =>
    addresses.find(({ agent }) => agent.session_id === id)?.agent.name ??
    sessions.get(id)?.title ??
    machines.get(id)?.name;
  // Keep the full delivery trail one click away, with a single row per message.
  const seen = new Set<string>();
  const events = [...machines.values()].flatMap((m) =>
    (m.control?.history ?? [])
      .filter((e) => {
        if (seen.has(e.message_id)) return false;
        seen.add(e.message_id);
        return true;
      })
      .map((e) => ({
        time: e.at_ms,
        key: e.message_id + e.status,
        session: sessions.get(e.session_id),
        title: e.target.startsWith("@") ? e.target : (nameFor(e.session_id) ?? e.target),
        detail: e.status + " · " + m.name,
        event: e,
      })),
  );
  const changes = eventsOnly
    ? []
    : [...sessions.values()]
        .filter((s) => !s.archived_at_ms && s.state !== "moved")
        .map((s) => ({
          time: s.updated_at_ms,
          key: s.session_id,
          session: s,
          title: nameFor(s.session_id),
          detail: s.state + " · " + s.driver + " · " + s.owner_name,
          event: null,
        }));
  const rows = [...events, ...changes].sort((a, b) => b.time - a.time);
  return (
    <>
      <div className="grid grid-cols-2 w-segment">
        {["All activity", "Trigger history"].map((name, i) => (
          <button
            key={name}
            className="w-segment-item py-1.5"
            data-active={eventsOnly === !!i}
            onClick={() => setEventsOnly(!!i)}
          >
            {name}
          </button>
        ))}
      </div>
      <div>
        {!rows.length && <p className="w-muted text-center py-8">No activity yet.</p>}
        {rows.map(({ time, key, session, title, detail, event }) => (
          <article className="w-control-row" key={key}>
            {event ? <CalendarClock size={16} className="mt-1 w-muted shrink-0" /> : <Dot session={session} />}
            <div className="min-w-0 flex-1">
              <button
                className="font-medium text-left hover:underline"
                disabled={!session}
                onClick={() => {
                  open(null);
                  void selectSession(session!.session_id);
                }}
              >
                {title}
              </button>
              <p className="text-xs w-muted">
                {detail} · {stamp(time)}
              </p>
              {event && (
                <details className="text-xs mt-1">
                  <summary className="w-trigger-label" title={event.cause}>
                    {event.cause
                      .split(" · ")
                      .map((part) => nameFor(part) ?? part)
                      .join(" · ")}
                  </summary>
                  <div className="w-work-block mt-2">
                    <p className="whitespace-pre-wrap mb-2">{event.detail}</p>
                    <p>Created by {nameFor(event.creator) ?? event.creator}</p>
                    {[...machines.values()]
                      .flatMap((m) => m.control?.history ?? [])
                      .filter((e) => e.message_id === event.message_id)
                      .reverse()
                      .map((e) => (
                        <p key={e.status}>
                          {e.status} · {stamp(e.at_ms)}
                        </p>
                      ))}
                    <p>Rule · {event.rule_id}</p>
                    <p>Message · {event.message_id}</p>
                  </div>
                </details>
              )}
            </div>
          </article>
        ))}
      </div>
    </>
  );
}

export function ControlCenter({ page, session }: { page: ControlPage; session?: string }) {
  const { machines, errors, refresh, open } = useWork();
  const { transport, sessions, activeSession, selectSession, hostPeers } = useStore();
  const active = session ?? activeSession?.session_id;
  const [id, setId] = useState(
    () => hostPeers.find((p) => p.is_local)?.endpoint_id ?? sessions.get(active ?? "")?.owner_node ?? "",
  );
  const owner = machines.get(id || hostPeers[0]?.endpoint_id);
  const [edit, setEdit] = useState<Agent | "new" | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const activity = page === "Activity";
  const agents = page === "Agents";
  const state = owner?.control;
  const live = hostPeers
    .filter((p) => p.is_local || p.online)
    .map((p) => p.endpoint_id)
    .join(",");
  useEffect(() => {
    const update = () => {
      if (!document.hidden) for (const node of live.split(",").filter(Boolean)) void refresh(node);
    };
    update();
    const timer = window.setInterval(update, 4000);
    return () => window.clearInterval(timer);
  }, [live, refresh]);
  function reset() {
    setEdit(null);
    setError("");
    setNotice("");
  }
  const send: Send = async (request) => {
    if (!owner || busy) return;
    setError("");
    setBusy(true);
    setNotice("");
    try {
      await transport.work(owner.node_id, { op: "control", request });
      await refresh(owner.node_id);
      setEdit(null);
      setNotice(
        request.kind === "bind"
          ? "Agent saved"
          : request.kind === "schedule"
            ? "Schedule saved"
            : request.kind === "subscribe"
              ? "Subscribed"
              : request.kind === "pause"
                ? request.paused
                  ? "Paused"
                  : "Resumed"
                : "Removed",
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const title = (sid: string) => sessions.get(sid)?.title ?? machines.get(sid)?.name ?? sid;
  const disabled = !owner || !state || errors.has(owner.node_id) || !live.split(",").includes(owner.node_id);
  return (
    <div className="w-work-body w-control">
      {activity ? (
        <ActivityFeed />
      ) : (
        <>
          <div className="flex items-end justify-between gap-3">
            <label className="min-w-0 flex-1">
              Owner machine
              <select
                className="w-input"
                value={id}
                disabled={busy || !!edit}
                onChange={(e) => {
                  setId(e.target.value);
                  reset();
                }}
              >
                {hostPeers.map((p) => (
                  <option key={p.endpoint_id} value={p.endpoint_id}>
                    {p.label}
                    {p.is_local ? " · local" : p.online ? "" : " · offline"}
                  </option>
                ))}
              </select>
            </label>
            {edit ? (
              <button className="w-btn" onClick={reset}>
                Back
              </button>
            ) : (
              <button
                className="w-btn w-btn-primary"
                disabled={disabled || busy || !sessions.size}
                onClick={() => {
                  reset();
                  setEdit("new");
                }}
              >
                <Plus size={14} />
                {agents ? "Name agent" : "New rule"}
              </button>
            )}
          </div>
          {disabled && (
            <p className="text-xs w-muted">
              {owner && !state
                ? "Update Wisp on this machine to enable automations."
                : "Waiting for the owner machine…"}
            </p>
          )}
          {notice && (
            <p role="status" className="text-xs" style={{ color: "var(--w-green)" }}>
              {notice}
            </p>
          )}
          <fieldset disabled={busy || disabled} className="min-w-0">
            {edit && owner ? (
              agents ? (
                <AgentForm owner={owner} initial={active} agent={edit === "new" ? undefined : edit} send={send} />
              ) : (
                <RuleForm owner={owner} initial={active} send={send} />
              )
            ) : (
              state &&
              (agents ? (
                <>
                  {!state.agents.length && (
                    <div className="w-control-empty">
                      <AtSign size={22} />
                      <strong>Keep an address across conversations</strong>
                      <p>
                        {sessions.size
                          ? "Give a conversation a name like @research so other agents can find it."
                          : "Start a conversation to give it an address."}
                      </p>
                    </div>
                  )}
                  {state.agents.map((a) => {
                    const s = sessions.get(a.session_id);
                    return (
                      <article className="w-control-row" key={a.name}>
                        <Dot session={s} />
                        <div className="flex-1 min-w-0">
                          <button
                            className="text-left font-semibold hover:underline"
                            disabled={!s}
                            onClick={() => {
                              open(null);
                              void selectSession(a.session_id);
                            }}
                          >
                            {a.name}
                          </button>
                          <p className="text-xs w-muted">{s ? sessionName(s) : "Conversation unavailable"}</p>
                          {a.description && <p className="mt-1">{a.description}</p>}
                          {a.status && <p className="text-xs w-muted">Reported · {a.status}</p>}
                        </div>
                        <button
                          className="w-btn w-btn-sm"
                          onClick={() => {
                            reset();
                            setEdit(a);
                          }}
                        >
                          Edit
                        </button>
                      </article>
                    );
                  })}
                </>
              ) : (
                <>
                  {!state.rules.length && !state.pending.length && (
                    <div className="w-control-empty">
                      <CalendarClock size={23} />
                      <strong>Wake an agent when it matters</strong>
                      <p>
                        {sessions.size
                          ? "Send a reminder, schedule a recurring check or listen for a topic."
                          : "Start a conversation to schedule a message."}
                      </p>
                    </div>
                  )}
                  {state.pending.map((p) => (
                    <div className="w-control-row" key={p.message_id}>
                      <div className="flex-1 min-w-0">
                        <strong>{title(p.session_id)}</strong>
                        <p className="text-xs w-muted">{p.cause}</p>
                        <span className="text-xs">
                          {p.attempts ? "Retrying · " + stamp(p.retry_ms) : "Queued"}
                        </span>
                      </div>
                      <button className="w-btn w-btn-sm" onClick={() => send({ kind: "cancel", id: p.id })}>
                        Cancel rule
                      </button>
                    </div>
                  ))}
                  {(["schedule", "subscribe"] as const).map((kind) => {
                    const rules = state.rules
                      .filter((r) => r.kind === kind)
                      .sort((a, b) => (a.next_ms ?? 0) - (b.next_ms ?? 0));
                    return (
                      rules.length > 0 && (
                        <section key={kind} className="mb-3">
                          <h3 className="w-work-heading">
                            {kind === "schedule" ? "Schedules" : "Subscriptions"} · {rules.length}
                          </h3>
                          {rules.map((r) => (
                            <RuleRow title={title} key={r.id} rule={r} send={send} />
                          ))}
                        </section>
                      )
                    );
                  })}
                  <button
                    className="w-btn w-btn-ghost w-btn-sm"
                    onClick={() => open({ kind: "control", page: "Activity" })}
                  >
                    <Activity size={14} />
                    View activity
                  </button>
                </>
              ))
            )}
          </fieldset>
          {error && <p role="alert">{error}</p>}
        </>
      )}
    </div>
  );
}
