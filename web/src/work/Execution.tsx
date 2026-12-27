import { useEffect, useState } from "react";
import {
  ArrowUpRight,
  ChevronRight,
  CircleCheck,
  CircleDashed,
  CircleX,
  GitPullRequest,
  RefreshCw,
  Square,
} from "lucide-react";
import { useStore } from "../store";
import { useWork } from "./context";
import { freshness, useDelivery } from "./delivery";
import { basename, environmentNotice } from "./model";

const restarting = ["setup_failed", "stopped", "interrupted", "needs_input"];
export default function ExecutionView({ sid }: { sid: string }) {
  const { sessions, selectSession, transport, openWorkbench, closeWorkbench, showToast } = useStore();
  const { groups, machines, assignments, errors, readOnly, refresh, open, setWorkspace } = useWork();
  const { check, states, reload, dismissCheck } = useDelivery();
  const [pending, wait] = useState(false);
  const [error, fail] = useState("");
  const [more, show] = useState(false);
  const session = sessions.get(sid);
  const node = session?.owner_node || "";
  const host = machines.get(node);
  const run = host?.executions?.[sid];
  const group = session && groups.get(session.thread_id);
  const primary = group?.workspaces.find((w) => w.node === node && w.id === run?.checkouts[0]);
  const ids = run?.checkouts.join(",") || "";
  const offline = errors.has(node);
  const revision = run?.revision;
  useEffect(() => {
    if (!offline)
      for (const w of group?.workspaces || [])
        if (w.node === node && run?.checkouts.includes(w.id)) void reload(w, true);
  }, [revision, ids, node, offline, reload]);
  if (!run || !session || !host || session.generation !== run.generation)
    return <p className="w-work-body">Execution unavailable. Check the original machine.</p>;
  const hasReview =
    run.assignment &&
    assignments.some((job) => job.id === run.assignment && job.report.phase === "completed");
  const locked =
    offline || readOnly(node) || !host.access?.manage || !!session.archived_at_ms || group?.task.archived;
  const canRun = host.access?.prompt && host.can_run;
  const stopped = restarting.includes(run.state);
  const tryingSetup = run.state === "setup_failed";
  const canStop = ["monitoring", "verifying", "preparing"].includes(run.state);
  const commands = primary && states.get(primary.id);
  const runs = new Map((commands?.data?.validation?.items || []).map((row) => [row.id, row]));
  const steps = [...run.setup, ...run.verification].reverse();
  const pr = run.pr;
  const outcome = run.verified_at_ms && runs.get(run.verification.at(-1) || "");
  const valid = outcome && freshness(outcome, states, errors);
  const current = !!valid && valid === "Current";
  const notice = environmentNotice(host, run);
  const editable = !notice;
  async function apply(action: string) {
    if (pending || locked || !run) return;
    wait(true);
    fail("");
    try {
      await transport.work(node, {
        op: "execution",
        session_id: sid,
        generation: run.generation,
        expected: run.revision,
        action,
      });
      if (action === "complete") showToast("Marked reviewed");
    } catch (e) {
      fail((e as Error).message);
    } finally {
      await refresh(node);
      wait(false);
    }
  }
  async function visit(runId?: string, changes = false) {
    open(null);
    closeWorkbench();
    await selectSession(sid);
    if (primary && runId) check(primary, runId, sid);
    else if (primary && changes) {
      dismissCheck();
      setWorkspace(primary, sid);
      openWorkbench("diff");
    }
  }
  return (
    <div className="w-work-body execution-view">
      <section className="execution-heading">
        <div className="manager-folder">
          <span>
            {run.name} · {host.name}
          </span>
          <button
            className="w-btn w-btn-ghost w-btn-icon"
            aria-label="Refresh results"
            disabled={pending || offline}
            onClick={() => {
              void refresh(node);
              if (primary) void reload(primary, true);
            }}
          >
            <RefreshCw size={15} />
          </button>
        </div>
        <h3>{session.title}</h3>
        <p role="status" data-alert={stopped}>
          {run.reason}
        </p>
        {run.verified_at_ms && (
          <p className="w-muted">
            Checked {new Date(run.verified_at_ms).toLocaleString()} · {valid || "Checking inputs…"}
          </p>
        )}
        {run.retries > 0 && (
          <p className="w-muted">
            Automatic repairs · {run.attempts} of {run.retries} used
          </p>
        )}
        {offline ? (
          <p role="alert">Last known result. Reconnect to continue.</p>
        ) : (
          !editable && <p role="alert">{notice}</p>
        )}
      </section>
      {!locked && (
        <div className="inline-decision">
          {canStop && (
            <button className="w-btn" disabled={pending} onClick={() => apply("stop")}>
              <Square size={14} />
              {run.state === "preparing"
                ? "Stop setup"
                : run.state === "monitoring"
                  ? "Stop monitoring"
                  : "Stop verification"}
            </button>
          )}
          {run.state === "review" && !hasReview && (
            <button
              className="w-btn w-btn-primary"
              disabled={pending || !current || !editable}
              onClick={() => apply("complete")}
            >
              Mark reviewed
            </button>
          )}
          {run.state === "completed" && run.review_actor && (
            <button className="w-btn" disabled={pending} onClick={() => apply("reopen")}>
              Reopen review
            </button>
          )}
          {tryingSetup && editable && (
            <button className="w-btn" disabled={pending || !canRun} onClick={() => apply("retry_setup")}>
              Retry setup
            </button>
          )}
          {!tryingSetup &&
            editable &&
            run.check_count > 0 &&
            (stopped || run.state === "review" || run.review_actor) && (
              <button className="w-btn" disabled={pending || !canRun} onClick={() => apply("verify")}>
                {run.publishing ? "Verify and publish" : "Run checks again"}
              </button>
            )}
          {!!pr && editable && (run.state === "monitoring" || stopped) && (
            <button className="w-btn" disabled={pending || !canRun} onClick={() => apply("refresh_pr")}>
              {run.state === "monitoring" ? "Refresh pull request" : "Resume monitoring"}
            </button>
          )}
          {tryingSetup && (
            <p className="w-muted">
              Repeats all setup commands. Check the last receipt before retrying. Your draft stays unsent.
            </p>
          )}
          {error && <p role="alert">{error}</p>}
        </div>
      )}
      {pr && (
        <section className="execution-pr">
          <a href={pr.url} target="_blank" rel="noreferrer">
            <GitPullRequest size={16} />
            Pull request #{pr.number}
            <ArrowUpRight size={14} />
          </a>
          <small>
            {pr.branch} → {pr.base} · {pr.state} {pr.review && " · " + pr.review.replaceAll("_", " ")}
          </small>
          {pr.checks.map((c, i) => (
            <p key={i}>
              {c.name} · {c.status}
            </p>
          ))}
          <small>
            Last checked {new Date(pr.at_ms).toLocaleString()}
            {run.archive_merged && pr.state === "OPEN" ? " · Archive idle worker after merge" : ""}
          </small>
        </section>
      )}
      {!!run.inputs.length && (
        <section className="execution-inputs">
          <h4 className="w-work-heading">Recorded inputs</h4>
          {run.inputs.map((input) => (
            <div key={input.id}>
              <span>
                {basename(host.checkouts?.[input.id]?.source || input.path)}
                {input.branch && " · " + input.branch}
              </span>
              <code title={input.revision || undefined}>{input.revision?.slice(0, 12) || "Unconfirmed"}</code>
            </div>
          ))}
        </section>
      )}
      {!!steps.length && (
        <section>
          <h4 className="w-work-heading">Command history · {steps.length}</h4>
          {commands?.error && <p role="alert">{commands.error}</p>}
          {steps.slice(0, more ? undefined : 5).map((id, index) => {
            const row = runs.get(id);
            const Icon =
              row?.status === "failed" ? CircleX : row?.status === "passed" ? CircleCheck : CircleDashed;
            return (
              <button
                key={id}
                className="activity-row"
                disabled={!row || !primary || offline}
                onClick={() => visit(id)}
              >
                <Icon size={16} data-status={row?.status} />
                <span>
                  <strong>
                    {row?.command || (commands?.busy ? "Loading command…" : "Receipt unavailable")}
                  </strong>
                  <small>
                    {index < run.verification.length ? "Check" : "Setup"}
                    {row && " · " + row.status}
                    {row?.exit_code != null && " · Exit " + row.exit_code}
                    {row && " · " + new Date(row.started_at_ms).toLocaleTimeString()}
                  </small>
                </span>
                <ChevronRight size={15} />
              </button>
            );
          })}
          {steps.length > 5 && (
            <button className="w-btn w-btn-ghost" onClick={() => show(!more)}>
              {more ? "Show less" : "All commands"}
            </button>
          )}
        </section>
      )}
      <div className="inline-decision">
        {run.assignment && (
          <button className="w-btn" onClick={() => open({ kind: "report", id: run.assignment! })}>
            Assignment report
          </button>
        )}
        {!!primary && (
          <button className="w-btn" onClick={() => visit(undefined, true)}>
            Review changes
          </button>
        )}
        <button className="w-btn w-btn-ghost" onClick={() => visit()}>
          Open conversation
          <ArrowUpRight size={14} />
        </button>
      </div>
    </div>
  );
}
