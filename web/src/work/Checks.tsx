import { checkName } from "./validation";
import { useCurrentView } from "./useCurrentView";
import { pendingReview } from "./Reruns";
import { feedback } from "./feedback";
import { useBackLayer } from "./back";
import { useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  ChevronRight,
  CircleCheck,
  CircleDashed,
  CircleX,
  Clock,
  Play,
  RefreshCw,
  Square,
} from "lucide-react";
import { useStore } from "../store";
import { useWork } from "./context";
import { inCollection, workspaceName, type Workspace } from "./model";
import { AgentFeedback, Target } from "./GitForms";
import { freshness, recentChecks, remember, stored, useDelivery, type Check, type Summary } from "./delivery";
import { uniqueId } from "./drafts";
import { ArtifactLink } from "../components/Timeline";

import { useCommand, useRunLog } from "./runLog";
const names = ["Test", "Build", "Lint", "Start server", "Custom"];
function Badge({ run }: { run: Check }) {
  const { states } = useDelivery();
  const { errors } = useWork();
  const value = freshness(run, states, errors);
  const current = value === "Current";
  const status = run.status;
  const passed = current && status === "passed";
  const failed = current && ["failed", "timed_out"].includes(status);
  const Icon = passed ? CircleCheck : failed ? CircleX : status === "running" ? Clock : CircleDashed;
  const label =
    status === "running"
      ? "Running"
      : !current
        ? value + " · was " + status
        : status[0].toUpperCase() + status.slice(1).replaceAll("_", " ");
  return (
    <span className="check-badge" data-state={passed ? "pass" : failed ? "fail" : value}>
      <Icon size={15} />
      {label}
    </span>
  );
}

export function CheckRows({
  ws,
  summary,
  compact = false,
}: {
  ws: Workspace;
  summary: Summary;
  compact?: boolean;
}) {
  const { check } = useDelivery();
  const { readOnly } = useWork();
  const items = recentChecks(summary);
  if (!summary.validation) return null;
  return (
    <div className={"check-rows" + (compact ? " compact" : "")}>
      {items.map((run) => (
        <button className="run-row" key={run.id} onClick={() => check(ws, run.id)}>
          <span className="truncate">{checkName(run)}</span>
          <Badge run={run} />
          <ChevronRight size={14} />
        </button>
      ))}
      {!items.length && <span className="task-sub">No checks yet</span>}
      {!compact && !readOnly(ws.node) && (
        <button className="w-btn" onClick={() => check(ws)}>
          <Play size={14} />
          Run check
        </button>
      )}
    </div>
  );
}

export function Checks({
  ws,
  summary,
  review,
  fromDiscussion,
}: {
  ws: Workspace;
  summary: Summary;
  review: () => void;
  fromDiscussion?: boolean;
}) {
  const { current, machines, readOnly, projects, exchangeReturn, returnToExchange, open, groups, setWorkspace } =
    useWork();
  const { showToast, sessions, activeSessionId, openWorkbench, closeWorkbench, selectSession } = useStore();
  const { checkView, dismissCheck, reload, check, refreshAll } = useDelivery();
  const request = useCommand(ws);
  const run = summary.validation?.items.find((r) => r.id === checkView?.run);
  const origin =
    exchangeReturn?.checkout === ws.id && exchangeReturn.session === activeSessionId ? exchangeReturn : undefined;
  function backToExchange() {
    dismissCheck();
    if (!origin) return;
    returnToExchange();
    const session = origin.origin && sessions.get(origin.origin);
    if (session) {
      const folder = groups.get(session.thread_id)?.workspaces.find((w) => w.id === origin.workspace);
      if (folder) setWorkspace(folder, session.session_id);
      if (activeSessionId !== session.session_id) void selectSession(session.session_id);
    }
    if (origin.tool) openWorkbench(origin.tool);
    else closeWorkbench();
    open(origin.panel);
  }
  const goBack = () => (origin ? backToExchange() : run ? check(ws) : dismissCheck());
  useBackLayer(true, goBack, 2);
  const locked = readOnly(ws.node) || !machines.get(ws.node)?.can_run;
  const awaitingBatch = !!current && pendingReview(current.id, ws.id);
  const project = projects.find((p) => current && inCollection(current.task, p));
  const key = "wisp.command." + ws.id;
  const pendingKey = key + ".pending";
  const live = useCurrentView(key + "." + (checkView?.run ?? ""));
  const owns = (request: string) => live.current && stored(pendingKey, "") === request;
  const [pending, setPending] = useState<string>(() => stored(pendingKey, ""));
  const [name, select] = useState(() => stored(key + ".name", "Test"));
  function suggested(k: string) {
    return summary.validation?.commands[k] || project?.commands[k] || summary.suggestions?.[k] || "";
  }
  const [command, edit] = useState(() => stored(key + "." + name, suggested(name)));
  const canSaveOptions = (machines.get(ws.node)?.work_version || 0) >= 10;
  const optionsFor = (k: string) =>
    stored(key + "." + k + ".options", {
      inputs: summary.validation?.options?.[k]?.inputs || [],
      artifact: summary.validation?.options?.[k]?.artifact || "",
    });
  const [related, include] = useState<string[]>(() => optionsFor(name).inputs);
  const [artifact, attach] = useState(() => optionsFor(name).artifact);
  const keepOptions = (inputs: string[], file: string) => {
    include(inputs);
    attach(file);
    remember(key + "." + name + ".options", { inputs, artifact: file });
  };
  const [busy, start] = useState(false);
  const [error, fail] = useState("");
  const other = current?.workspaces.filter((w) => w.id !== ws.id && w.node === ws.node) || [];
  const missing = related.some((id) => !other.some((w) => w.id === id));
  const running = useRef(false);
  const savePending = (id: string) => {
    remember(pendingKey, id);
    setPending(id);
  };
  async function recover(id: string) {
    const fresh = await reload(ws);
    const match = fresh?.validation?.items.find((r) => r.request_id === id);
    if (match && owns(id)) {
      savePending("");
      fail("");
      check(ws, match.id);
      return true;
    }
    return false;
  }
  useEffect(() => {
    if (pending) void recover(pending);
  }, [ws.id]);
  async function launch(type: string, text: string, inputs: string[], file?: string) {
    if (locked || pending || awaitingBatch || running.current || !text.trim()) return;
    const request_id = uniqueId();
    savePending(request_id);
    running.current = true;
    start(true);
    fail("");
    try {
      const result = await request<Check>({
        action: "start",
        request_id,
        name: type,
        command: text,
        inputs,
        artifact: file || null,
      });
      await reload(ws);
      if (!owns(request_id)) return;
      savePending("");
      check(ws, result.id);
    } catch (err) {
      if (owns(request_id) && !(await recover(request_id)) && owns(request_id)) fail((err as Error).message);
    } finally {
      start(false);
      running.current = false;
    }
  }
  async function save() {
    start(true);
    try {
      await request({
        action: "save",
        name,
        command,
        ...(canSaveOptions ? { inputs: related, artifact: artifact || null } : {}),
      });
      await reload(ws);
      showToast(command ? "Saved for this checkout" : "Removed saved command");
    } catch (err) {
      fail((err as Error).message);
    } finally {
      start(false);
    }
  }
  const history = summary.validation?.items.filter((item) => !item.preview) || [];
  return (
    <div className="git-form checks-panel">
      <div className="file-tools">
        <button
          className={origin ? "w-btn w-btn-ghost return-exchange" : "nav-icon"}
          aria-label={
            origin
              ? origin.panel.kind === "report"
                ? "Back to assignment report"
                : "Back to agent exchange"
              : run
                ? "Back to checks"
                : fromDiscussion
                  ? "Back to discussion"
                  : "Back to changes"
          }
          onClick={goBack}
        >
          <ArrowLeft size={16} />
          {origin && (origin.panel.kind === "report" ? "Report" : "Exchange")}
        </button>
        <strong className="flex-1 truncate">{run ? checkName(run) : "Checks"}</strong>
        {summary.is_git && (
          <button className="w-btn w-btn-ghost" onClick={review}>
            Review changes
          </button>
        )}
        <button className="nav-icon" aria-label="Refresh checks" onClick={refreshAll}>
          <RefreshCw size={15} />
        </button>
      </div>
      {awaitingBatch && (
        <p className="git-notice" role="status">
          Check the pending reruns in Overview before running again.
        </p>
      )}
      {(error || (pending && !busy)) && (
        <div role="alert" className="git-notice">
          {error}{" "}
          {pending && (
            <>
              Check whether this ran before trying again.
              <button className="w-btn" onClick={() => void recover(pending)}>
                Check outcome
              </button>
              <button
                className="w-btn"
                onClick={() => {
                  savePending("");
                  fail("");
                }}
              >
                I checked the host
              </button>
            </>
          )}
        </div>
      )}
      {run ? (
        <CheckReport
          key={run.id}
          run={run}
          ws={ws}
          locked={locked}
          busy={busy || !!pending || awaitingBatch}
          rerun={() =>
            launch(
              run.name,
              run.command,
              run.inputs.slice(1).map((i) => i.id),
              run.artifact_path
            )
          }
        />
      ) : (
        <div className="w-work-body">
          <Target ws={ws} summary={summary} />
          {locked ? (
            <p className="task-sub">
              {readOnly(ws.node)
                ? "Read only"
                : "Enable commands for this connection in the host’s access settings."}
            </p>
          ) : (
            <>
              <div className="check-presets">
                {names.map((k) => (
                  <button
                    className="w-btn"
                    aria-pressed={k === name}
                    key={k}
                    onClick={() => {
                      select(k);
                      remember(key + ".name", k);
                      edit(stored(key + "." + k, suggested(k)));
                      const options = optionsFor(k);
                      include(options.inputs);
                      attach(options.artifact);
                    }}
                  >
                    {k}
                  </button>
                ))}
              </div>
              <label>
                Command
                <textarea
                  className="w-input w-mono"
                  aria-label="Check command"
                  value={command}
                  placeholder="Enter a shell command"
                  spellCheck={false}
                  autoCapitalize="off"
                  rows={3}
                  onChange={(e) => {
                    edit(e.target.value);
                    remember(key + "." + name, e.target.value);
                  }}
                />
              </label>
              <p className="task-sub">
                {command && command === suggested(name)
                  ? summary.validation?.commands[name]
                    ? "Saved for this checkout. "
                    : project?.commands[name]
                      ? "Suggested by " + project.name + ". "
                      : "Suggested from workspace files. "
                  : ""}
                Runs with /bin/sh.{" "}
                {name === "Start server" ? "Continues until stopped. Bind only to loopback." : "Five-minute limit."}
              </p>
              {!!other.length && (
                <fieldset className="run-inputs">
                  <legend>Integration inputs</legend>
                  <span className="task-sub">$WISP_INPUT_1 · {workspaceName(ws, current?.workspaces)}</span>
                  {other.map((w) => (
                    <label className="w-work-check" key={w.id} title={w.path}>
                      <input
                        type="checkbox"
                        checked={related.includes(w.id)}
                        onChange={(e) =>
                          keepOptions(
                            e.target.checked ? [...related, w.id] : related.filter((id) => id !== w.id),
                            artifact
                          )
                        }
                      />
                      {workspaceName(w, current?.workspaces)}
                      {related.includes(w.id) && (
                        <span className="task-sub">$WISP_INPUT_{related.indexOf(w.id) + 2}</span>
                      )}
                    </label>
                  ))}
                  <small className="task-sub">
                    Use these paths in the command. A change to any input makes this result stale.
                  </small>
                </fieldset>
              )}
              {missing && (
                <p role="alert">
                  A selected input is no longer attached. Restore it or recheck the input order and command.
                  <button className="w-btn" onClick={() => keepOptions([], artifact)}>
                    Reset inputs
                  </button>
                </p>
              )}
              <details key={name} open={!!artifact || undefined}>
                <summary>Save command or collect a file</summary>
                <label>
                  Artifact path
                  <input
                    className="w-input"
                    aria-label="Artifact path"
                    placeholder="reports/test.log"
                    value={artifact}
                    onChange={(e) => keepOptions(related, e.target.value)}
                  />
                </label>
                {!canSaveOptions && (related.length > 0 || artifact) && (
                  <p className="task-sub">
                    This host saves only the command. Inputs and the artifact stay in this tab.
                  </p>
                )}
                <button className="w-btn mt-2" disabled={busy || (missing && !!command.trim())} onClick={save}>
                  {command ? "Save command" : "Clear saved command"}
                </button>
              </details>
              <button
                className="w-btn w-btn-primary"
                disabled={!command.trim() || busy || !!pending || awaitingBatch || missing}
                onClick={() => launch(name, command, related, artifact)}
              >
                <Play size={15} />
                {busy ? "Starting…" : name === "Start server" ? "Start on " + ws.host : "Run on " + ws.host}
              </button>
            </>
          )}
          {!!history.length && (
            <section>
              <h3 className="w-work-heading">Command history</h3>
              {history.map((r) => (
                <button className="w-work-row" key={r.id} onClick={() => check(ws, r.id)}>
                  <div className="run-row">
                    <strong>{checkName(r)}</strong>
                    <Badge run={r} />
                  </div>
                  <div className="task-sub">
                    {new Date(r.started_at_ms).toLocaleString()} · {r.command}
                  </div>
                </button>
              ))}
            </section>
          )}
        </div>
      )}
    </div>
  );
}

function CheckReport({
  run,
  ws,
  locked,
  busy,
  rerun,
}: {
  run: Check;
  ws: Workspace;
  locked: boolean;
  busy: boolean;
  rerun: () => void;
}) {
  const { states } = useDelivery();
  const { current, errors, refresh: refreshHost, open } = useWork();
  const { openWorkbench } = useStore();
  const { output, error, fail, refresh, transcript } = useRunLog(ws, run, locked);
  const [stopping, stop] = useState(false);
  const request = useCommand(ws);
  const status = freshness(run, states, errors);
  const active = run.status === "running";
  useEffect(() => {
    void refreshHost(ws.node);
  }, [active, run.id, ws.node, refreshHost]);
  const logs = useRef<HTMLPreElement>(null);
  const atBottom = useRef(true);
  useEffect(() => {
    if (atBottom.current && logs.current) logs.current.scrollTop = logs.current.scrollHeight;
  }, [output]);
  async function cancel() {
    stop(true);
    try {
      await request({ action: "stop", run_id: run.id });
      refresh();
    } catch (err) {
      fail((err as Error).message + " Check the command history before trying again.");
      stop(false);
    }
  }
  const body = feedback(
    [
      "Investigate this " +
        checkName(run) +
        " result for " +
        workspaceName(ws, current?.workspaces) +
        " on " +
        ws.host +
        ".",
      run.command + " · " + run.status + (run.exit_code != null ? " · exit " + run.exit_code : "") + " · " + status,
      run.inputs.length > 1 ? "Inputs · " + run.inputs.map(inputName).join(", ") : "",
      transcript.length > 9000 ? "Last part of the log" : "Log",
      transcript.slice(-9000),
    ]
      .filter(Boolean)
      .join("\n"),
    run.inputs
  );
  function inputName(input: Check["inputs"][number]) {
    const checkout = current?.workspaces.find((w) => w.node === ws.node && w.id === input.id);
    return checkout ? workspaceName(checkout, current?.workspaces) : input.path.split("/").pop();
  }
  const known = run.inputs.every((input) =>
    current?.workspaces.some((w) => w.id === input.id && w.node === ws.node)
  );
  return (
    <div className="w-work-body check-details">
      <div className="run-row">
        <strong>
          {run.host} · {workspaceName(ws, current?.workspaces)}
        </strong>
        <Badge run={run} />
      </div>
      <pre className="run-script w-mono">{run.command}</pre>
      <p className="task-sub">
        Host command{run.exit_code != null ? " · Exit " + run.exit_code : ""} ·{" "}
        {new Date(run.started_at_ms).toLocaleString()}
        {run.finished_at_ms ? " · " + ((run.finished_at_ms - run.started_at_ms) / 1000).toFixed(1) + "s" : ""}
      </p>
      <section className="check-inputs">
        <strong>Inputs · {status}</strong>
        {run.inputs.map((input, i) => (
          <details key={input.id}>
            <summary>
              $WISP_INPUT_{i + 1} · {inputName(input)} · {input.revision?.slice(0, 10) || "Unverified"}
            </summary>
            <p className="task-sub">
              {input.path}
              <br />
              {input.branch} · {input.head}
              <br />
              {input.revision || input.warning}
            </p>
          </details>
        ))}
      </section>
      {status === "Stale" && <p className="git-warning">An input changed. Run again to verify the current code.</p>}
      {error && (
        <div className="git-notice" role="alert">
          {error}{" "}
          <button className="w-btn" onClick={() => refresh()}>
            Reload log
          </button>
        </div>
      )}
      {locked && (
        <div className="git-notice" role="status">
          Viewing the log requires command and workspace access on {run.host}. You can still review the
          recorded exit and inputs.
          <button className="w-btn" onClick={() => void refreshHost(ws.node)}>
            Refresh access
          </button>
        </div>
      )}
      {!locked && (
        <pre
          className="run-output w-mono"
          tabIndex={0}
          aria-label="Command output"
          ref={logs}
          onScroll={(e) => {
            const el = e.currentTarget;
            atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 16;
          }}
        >
          {transcript || (active ? "Waiting for output…" : !output ? "Loading log…" : "No output")}
        </pre>
      )}
      {output?.truncated && <p className="task-sub">Large output shortened. The beginning and end are shown.</p>}
      {run.artifact && (
        <ArtifactLink
          name={run.artifact.name}
          mime={run.artifact.mime}
          ownerNode={ws.node}
          blobHash={run.artifact.blob_hash}
          bytes={run.artifact.bytes}
        />
      )}
      {run.artifact_error && (
        <p role="alert">
          Couldn’t collect {run.artifact_path}. {run.artifact_error}
        </p>
      )}
      {!locked &&
        (active ? (
          <div className="inline-actions">
            {run.name === "Start server" && (
              <button className="w-btn" onClick={() => openWorkbench("preview")}>
                Preview
              </button>
            )}
            <button className="w-btn w-btn-danger" onClick={cancel} disabled={stopping}>
              <Square size={13} />
              {stopping ? "Stopping…" : "Stop command"}
            </button>
          </div>
        ) : (
          <>
            {run.status === "unknown" && (
              <p role="alert">The host lost the result. Check for side effects before running again.</p>
            )}
            {!known && <p role="alert">An input is no longer attached. Restore it before running again.</p>}
            {run.execution ? (
              <button className="w-btn" onClick={() => open({ kind: "execution", id: run.execution! })}>
                Execution details
              </button>
            ) : (
              <button className="w-btn" disabled={busy || !known} onClick={rerun}>
                <RefreshCw size={15} />
                Rerun on {ws.host}
              </button>
            )}
            {!!output && (
              <AgentFeedback
                ws={ws}
                body={body}
                label={run.status === "failed" ? "Draft failure report" : "Draft with logs"}
              />
            )}
          </>
        ))}
    </div>
  );
}
