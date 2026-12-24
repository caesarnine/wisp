import { useEffect, useState } from "react";
import { ArrowRight, ChevronRight, Play, RefreshCw } from "lucide-react";
import { MessageText } from "./MessageText";
import { checkRelation } from "./validation";
import { formatBytes } from "../api";
import { useStore } from "../store";
import type { AgentEnvelope, SessionSummary } from "../types";
import { useWork, type ExchangePanel } from "./context";
import { useDelivery, type Check } from "./delivery";
import { agentTitle, type Checkout } from "./model";

type Entry = { seq: number; at_ms: number; sent: boolean; status?: string; envelope: AgentEnvelope };
type Snapshot = {
  revision?: string;
  head?: string;
  files: { path: string; untracked?: boolean; staged?: boolean; unstaged?: boolean }[];
};
type Delivery = {
  error?: string;
  workspace?: Checkout;
  snapshot?: Snapshot;
  transfer?: string;
  current?: Record<string, string | null>;
  runs?: Check[];
  received_at_ms?: number;
};
type Report = {
  question: Entry;
  parent?: Entry;
  replies: Entry[];
  error?: string;
  delivery?: Delivery;
  source_changed?: boolean | null;
  source?: Snapshot & { path: string };
};
const recipient = (e: AgentEnvelope) => (e.to.kind === "session" ? e.to.session_id : undefined);
const time = (at: number) =>
  new Date(at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const statusText: Record<string, string> = {
  queued: "Waiting for delivery",
  failed: "Delivery failed",
  expired: "Delivery expired",
  acked: "Accepted by inbox",
  pending: "Waiting in inbox",
  grouped: "Waiting for a scheduled follow-up",
  recorded: "Saved in the conversation without starting a turn",
  delivering: "Starting agent",
  delivered: "Delivered to agent",
  withdrawn: "Withdrawn before delivery to the agent",
  cancelled: "Cancelled before delivery to the agent",
  unknown: "Driver acceptance unknown",
};
type Evidence = { source?: Report; dest?: Report; issue?: string };

export function Exchange({ panel }: { panel: ExchangePanel }) {
  const {
    transport,
    sessions,
    selectSession,
    activeSession,
    closeWorkbench,
    workbenchOpen,
    workbenchTab,
    wsConnected,
  } = useStore();
  const {
    machines,
    groups,
    readOnly,
    open,
    returnToExchange,
    workspace: originalWorkspace,
    refresh,
    errors,
  } = useWork();
  const { check } = useDelivery();
  const [data, save] = useState<Evidence>({});
  const [tick, reload] = useState(0);
  const [busy, wait] = useState(false);
  const anchor = sessions.get(panel.session);
  const parent = data.source?.parent || data.dest?.parent;
  const last = anchor?.state === "running" ? undefined : anchor?.last_seq;
  useEffect(() => {
    let live = true;
    async function load() {
      if (!anchor) {
        save({ issue: "This agent is unavailable." });
        return;
      }
      const read = (s: SessionSummary, id: string) =>
        transport.work<Report>(s.owner_node, { op: "exchange", session_id: s.session_id, msg_id: id });
      wait(true);
      const next: Evidence = {};
      try {
        const report = await read(anchor, panel.message);
        const { sent, envelope } = report.question;
        next[sent ? "source" : "dest"] = report;
        const other = sessions.get((sent ? recipient(envelope) : envelope.from.session_id) || "");
        if (!other) next.issue = "The other agent isn’t visible from this device.";
        else if ((machines.get(other.owner_node)?.work_version || 0) < 12)
          next.issue = "Connect or update " + other.owner_name + " to see its receipt.";
        else if (report.question.status !== "failed" || !sent) {
          const counterpart = await read(other, envelope.msg_id);
          const echo = counterpart.question.envelope;
          if (
            counterpart.question.sent === sent ||
            echo.msg_id !== envelope.msg_id ||
            echo.from.node !== envelope.from.node ||
            echo.from.session_id !== envelope.from.session_id ||
            recipient(echo) !== recipient(envelope) ||
            echo.body !== envelope.body ||
            echo.workspace_ref?.blob_hash !== envelope.workspace_ref?.blob_hash
          ) {
            throw Error("The two hosts reported different messages. Verification unavailable.");
          }
          next[sent ? "dest" : "source"] = counterpart;
        }
      } catch (e) {
        next.issue = (e as Error).message;
      }
      if (live) {
        save(next);
        wait(false);
      }
    }
    void load();
    const resume = () => {
      if (!document.hidden) reload((v) => v + 1);
    };
    window.addEventListener("focus", resume);
    document.addEventListener("visibilitychange", resume);
    return () => {
      live = false;
      window.removeEventListener("focus", resume);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [panel.session, panel.message, anchor?.owner_node, last, tick, transport, wsConnected]);
  const { source, dest, issue } = data;
  const question = source?.question || dest?.question;
  const env = question?.envelope;
  const to = env && sessions.get(recipient(env) || "");
  const from = sessions.get(env?.from.session_id || "");
  const evidence = dest?.delivery;
  const patch = env?.workspace_ref;
  const destinationOffline = !to || errors.has(to.owner_node) || !wsConnected;
  const sourceChanged = !from || errors.has(from.owner_node) ? null : source?.source_changed;
  const workspace =
    to &&
    groups.get(to.thread_id)?.workspaces.find((w) => w.id === evidence?.workspace?.id && w.node === to.owner_node);
  const replies = Array.from(
    new Map([...(dest?.replies || []), ...(source?.replies || [])].map((m) => [m.envelope.msg_id, m])).values()
  );
  const state = dest?.question.status || source?.question.status;
  const answered = replies.some((r) => !r.sent || r.status === "acked");
  const waiting =
    !answered && question && Date.now() - question.at_ms < 300_000 && (state === "delivered" || state === "acked");
  const runs = evidence?.runs;
  // The delivery receipt may postdate the overview (new checkout, or a
  // command grant changed on the host). Reconcile once without waiting for
  // the next background poll. The host still authorizes every command.
  const destination = to?.owner_node;
  const permitted = !!destination && !readOnly(destination) && machines.get(destination)?.can_run;
  const needsOverview = !!evidence?.workspace && (!workspace || (!permitted && !!runs));
  useEffect(() => {
    if (needsOverview && destination && wsConnected) void refresh(destination);
  }, [needsOverview, destination, evidence?.workspace?.id, wsConnected, refresh]);
  const ongoing =
    ["pending", "delivering", "queued", "grouped"].includes(state || "") || runs?.some((r) => r.status === "running");
  useEffect(() => {
    if (busy || !(ongoing || waiting || patch) || document.hidden || !wsConnected) return;
    const timer = window.setTimeout(
      () => {
        if (!document.hidden) reload((v) => v + 1);
      },
      ongoing ? 4000 : 15000
    );
    return () => clearTimeout(timer);
  }, [busy, ongoing, waiting, !!patch, wsConnected, tick]);
  const fileList = evidence?.snapshot?.files ?? source?.source?.files;
  function review(run?: string) {
    if (!to || !workspace) return;
    const session = activeSession?.thread_id === to.thread_id ? activeSession.session_id : to.session_id;
    open(null);
    returnToExchange({
      panel,
      checkout: workspace.id,
      session,
      origin: activeSession?.session_id,
      workspace: originalWorkspace?.id,
      tool: workbenchOpen ? workbenchTab : undefined,
    });
    if (session !== activeSession?.session_id) void selectSession(session);
    check(workspace, run, session);
  }
  const badge = (s?: SessionSummary) =>
    s ? (
      <button
        className="exchange-party"
        onClick={() => {
          open(null);
          closeWorkbench();
          void selectSession(s.session_id);
        }}
      >
        <strong>{agentTitle(s, machines.get(s.owner_node))}</strong>
        <span className="w-muted">
          {s.driver} · {s.owner_name}
        </span>
      </button>
    ) : (
      <span>Unavailable agent</span>
    );
  return (
    <div className="w-work-body exchange">
      <div className="exchange-pair">
        {badge(from)}
        <ArrowRight size={16} />
        {badge(to)}
      </div>
      <div className="exchange-state">
        <span role="status">
          {busy
            ? "Checking receipts…"
            : answered
              ? "Answered"
              : state
                ? statusText[state] || state
                : "Delivery not confirmed"}
        </span>
        <button
          className="w-btn w-btn-ghost"
          disabled={busy}
          onClick={() => {
            if (to) void refresh(to.owner_node);
            reload((t) => t + 1);
          }}
        >
          <RefreshCw size={14} /> Refresh
        </button>
      </div>
      {source?.error && <div role="alert">{source.error}</div>}
      {issue && <div className="w-muted">{issue}</div>}
      {parent && (
        <button className="exchange-parent" onClick={() => open({ ...panel, message: parent.envelope.msg_id })}>
          <span className="w-muted">In reply to</span>
          <span>{parent.envelope.body}</span>
        </button>
      )}
      {env && question && (
        <section>
          <h3>
            {env.assignment?.kind === "result" ? "Assignment report"
              : env.assignment?.kind === "steer" ? "Steer"
              : env.msg_id.startsWith("asn_") ? "Assignment"
              : parent ? "Agent reply" : "Request"} <time>{time(question.at_ms)}</time>
          </h3>
          <div className="exchange-body">
            <MessageText text={env.body} />
          </div>
        </section>
      )}
      {replies.map((r) => (
        <section key={r.envelope.msg_id}>
          <h3>
            {r.envelope.assignment?.kind === "result" ? "Assignment report" : "Agent reply"}{" "}
            <time>{time(r.at_ms)}</time>
          </h3>
          <div className="exchange-body">
            <MessageText text={r.envelope.body} />
          </div>
          {r.envelope.workspace_ref && (
            <button
              className="w-btn"
              onClick={() =>
                open({
                  ...panel,
                  message: r.envelope.msg_id,
                  session: (r.sent ? to : from)?.session_id || panel.session,
                })
              }
            >
              Patch &amp; checks <ChevronRight size={14} />
            </button>
          )}
          {r.sent && <span className="w-muted">{statusText[r.status || ""] || "Reply delivery unknown"}</span>}
        </section>
      ))}
      {patch && (
        <section>
          <h3>
            Shared changes <span>{formatBytes(patch.bytes)}</span>
          </h3>
          <div className="w-muted">
            Patch <code>{patch.revision.slice(0, 12) || "unknown"}</code>
            {patch.base_commit && (
              <>
                {" "}
                · base <code>{patch.base_commit.slice(0, 9)}</code>
              </>
            )}
          </div>
          {evidence?.error ? (
            <div role="alert">{evidence.error}</div>
          ) : evidence?.workspace ? (
            <>
              <strong>Received on {to?.owner_name}</strong>
              <details>
                <summary>Checkout location</summary>
                <code className="exchange-path">{evidence.workspace.path}</code>
              </details>
            </>
          ) : (
            <p>
              {state === "failed" || state === "expired" || state === "withdrawn" || state === "cancelled"
                ? "No confirmed checkout."
                : "Waiting for confirmation from the receiving host."}
            </p>
          )}
          {source?.source_changed && (
            <div className="exchange-warning">
              The source changed after sending. These results apply to the earlier patch.
            </div>
          )}
          {fileList && (
            <details>
              <summary>
                {fileList.length} {fileList.length === 1 ? "file" : "files"} ·{" "}
                {patch.has_index ? "includes staging" : "working tree"}
              </summary>
              {source?.source && <p className="w-muted">From {source.source.path}</p>}
              {fileList.map((f) => (
                <div key={f.path}>
                  <code>{f.path}</code>{" "}
                  <span className="w-muted">
                    {f.untracked ? "new" : f.staged ? (f.unstaged ? "partly staged" : "staged") : ""}
                  </span>
                </div>
              ))}
            </details>
          )}
        </section>
      )}
      {patch && (
        <section>
          <h3>
            Host checks{evidence?.snapshot?.revision && <code>{evidence.snapshot.revision.slice(0, 12)}</code>}
          </h3>
          {!runs?.length && (
            <p className="w-muted">
              {!evidence?.workspace
                ? "No verified checkout."
                : !runs
                  ? "Check results unavailable. Check command access on the receiving machine."
                  : "No command recorded for this checkout since delivery."}
            </p>
          )}
          {evidence &&
            runs?.map((r) => (
              <button
                key={r.id}
                className="exchange-run"
                disabled={!workspace || busy || destinationOffline}
                onClick={() => review(r.id)}
              >
                <span>
                  <strong>
                    {r.status}
                    {r.exit_code != null ? " · exit " + r.exit_code : ""}
                  </strong>{" "}
                  ·{" "}
                  {busy
                    ? "Checking…"
                    : destinationOffline
                      ? "Unverified revision"
                      : checkRelation(r, evidence, patch.revision, sourceChanged)}
                  <code>{r.command}</code>
                  <span className="w-muted">
                    {r.host} · {time(r.started_at_ms)} · Open log
                  </span>
                </span>
                <ChevronRight size={16} />
              </button>
            ))}
          {to && workspace && !destinationOffline && runs && permitted && (
            <button className="w-btn w-btn-primary" disabled={busy} onClick={() => review()}>
              <Play size={14} /> Run a check on {to.owner_name}
            </button>
          )}
        </section>
      )}
    </div>
  );
}
