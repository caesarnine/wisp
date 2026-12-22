import { usePublication } from "./PublishPreview";
import { hostedSummary, pullRevision } from "./validation";
import { feedback } from "./feedback";
import { useState } from "react";
import {
  ArrowLeft,
  ArrowUpRight,
  CircleCheck,
  CircleX,
  ChevronDown,
  Clock3,
  GitBranch,
  GitPullRequest,
} from "lucide-react";
import { useStore } from "../store";
import { useWork } from "./context";
import { job, workspaceName, type Workspace } from "./model";
import { useDraft } from "./drafts";
import { DraftNotice, useAgentNotes } from "./DraftNotice";
import {
  failedCI,
  remember,
  stored,
  useDelivery,
  short,
  type Summary,
  type GitControls,
  type Pull,
} from "./delivery";

const titles = {
  branch: "Branches",
  push: "Push branch",
  pull: "Pull changes",
  commit: "Commit staged files",
  create_pr: "Open pull request",
  resolve: "Resolve conflict",
  discard: "Discard unstaged edits",
  partial: "Partially staged file",
};
export type FormKind = keyof typeof titles;
export type Form = { kind: FormKind; path?: string; snapshot: Summary };

export function Target({ ws, summary }: { ws: Workspace; summary: Summary }) {
  const { current } = useWork();
  return (
    <details className="delivery-target">
      <summary title={ws.path}>
        <span>
          <strong>
            {workspaceName(ws, current?.workspaces)} · {ws.host}
          </strong>
          {summary.is_git && (
            <span>
              <GitBranch size={14} />
              {summary.branch || "Detached HEAD"} · {short(summary.head)}
            </span>
          )}
        </span>
        <ChevronDown size={15} aria-hidden="true" />
      </summary>
      <small>{ws.path}</small>
    </details>
  );
}

export function GitForm({
  ws,
  form,
  summary,
  controls,
  close,
  update,
}: {
  ws: Workspace;
  form: Form;
  summary: Summary;
  controls: GitControls;
  close: () => void;
  update: () => void;
}) {
  const { transport } = useStore();
  const { reveal } = useDelivery();
  const { kind, path, snapshot: s } = form;
  const merge = kind === "commit" && s.operation === "Merge" && !!s.merge_heads?.length;
  const staged = s.files.filter((f) => f.staged);
  const { value, buffer, conflict, loading } = useDraft(
    transport,
    ws.node,
    ws.id,
    kind === "commit" ? "commit" : "pull_request",
    !controls.locked && (kind === "commit" || kind === "create_pr")
  );
  const [create, toggle] = useState(true);
  const [branch, choose] = useState("");
  const key = "wisp.pr." + ws.id + "." + s.branch;
  const [draft, makeDraft] = useState(() => stored(key + ".draft", false));
  const [titleEdited, titleChange] = useState(false);
  const tracked = s.remotes.find((r) => s.upstream === r.name + "/" + s.branch);
  const baseRemote = s.remotes.find((r) => s.base?.startsWith(r.name + "/"));
  const [base, setBase] = useState(() =>
    stored(key + ".base", s.base?.slice(baseRemote ? baseRemote.name.length + 1 : 0) || "main")
  );
  const [name, setName] = useState(
    tracked?.name || s.remotes.find((r) => r.name === "origin")?.name || s.remotes[0]?.name || ""
  );
  const remote = s.remotes.find((r) => r.name === name);
  const stale = summary.stamp !== s.stamp;
  const fields = kind === "commit" || kind === "create_pr";
  const [busy, change] = useState(false);
  const canPR =
    !!tracked?.push && tracked.push !== "Multiple destinations" && s.ahead === 0 && s.behind === 0 && !!s.branch;
  const publish = usePublication(
    ws,
    s,
    kind === "push" ? name : kind === "create_pr" && canPR && base !== s.branch ? tracked?.name : undefined,
    kind === "create_pr" ? base : undefined
  );
  const blocked = controls.blocked || busy || stale || publish.blocked || (fields && (!!conflict || loading));
  const prTitle = value.title || (!titleEdited && !loading && publish.subject) || "";
  async function run(details: Record<string, unknown>, label: string) {
    if (blocked) return;
    change(true);
    try {
      if (fields && !(await buffer.flush())) return;
      if (fields && (value.text !== buffer.snapshot().value.text || value.title !== buffer.snapshot().value.title))
        return;
      if (await controls.apply({ kind, ...details, confirmation: publish.confirmation }, label, s.stamp)) {
        if (kind === "create_pr") {
          remember(key + ".draft", null);
          remember(key + ".base", null);
        }
        if (fields) {
          const local = buffer.snapshot().value;
          if (value.text === local.text && value.title === local.title) {
            buffer.edit({ text: "", title: "" });
            void buffer.flush();
          }
        }
        close();
      }
    } finally {
      change(false);
    }
  }
  const footer = kind === "commit" || kind === "create_pr" || kind === "push" || kind === "pull";
  return (
    <div className="git-form">
      <div className="file-tools">
        <button className="nav-icon" aria-label="Back to changes" onClick={close}>
          <ArrowLeft size={17} />
        </button>
        <h3>{merge ? "Finish merge" : titles[kind]}</h3>
      </div>
      <div className="w-work-body">
        <Target ws={ws} summary={s} />
        {stale && (
          <p role="alert" className="git-notice">
            Checkout changed.{" "}
            <button className="w-btn" onClick={update}>
              Review latest
            </button>
          </p>
        )}
        {fields && <DraftNotice buffer={buffer} />}
        {kind === "commit" && (
          <>
            {merge && (
              <div>
                <p>
                  Merge into <strong>{s.branch || "detached HEAD"}</strong> at {short(s.head)} from
                </p>
                {s.merge_heads?.map((head) => (
                  <code className="git-path" key={head}>
                    {head}
                  </code>
                ))}
                <p className="task-sub">This creates a local merge commit with these parents.</p>
              </div>
            )}
            <div>
              <h4>
                {staged.length} staged {staged.length === 1 ? "file" : "files"}
              </h4>
              {staged.map((f) => (
                <div key={f.path} className="git-path">
                  {f.path}
                  {f.unstaged && <strong> · Staged lines only</strong>}
                </div>
              ))}
              {s.files.some((f) => f.unstaged) && (
                <p className="task-sub">Unstaged changes stay in the checkout.</p>
              )}
            </div>
            <label>
              Commit message
              <textarea
                rows={4}
                className="w-input"
                aria-label="Commit message"
                value={value.text}
                readOnly={busy}
                onChange={(e) => buffer.edit({ text: e.target.value })}
                placeholder="What changed and why?"
              />
            </label>
          </>
        )}
        {(kind === "pull" || kind === "push") && (
          <>
            <label>
              Remote
              <select
                aria-label="Remote"
                className="w-input"
                value={name}
                onChange={(e) => setName(e.target.value)}
              >
                {s.remotes.map((r) => (
                  <option key={r.name} value={r.name}>
                    {r.name}
                  </option>
                ))}
              </select>
            </label>
            {remote ? (
              <>
                <div className="git-path">{kind === "push" ? remote.push : remote.fetch}</div>
                {kind === "push" ? (
                  <>
                    {publish.preview}
                    <p>
                      Push committed changes to{" "}
                      <strong>
                        {name}/{s.branch}
                      </strong>{" "}
                      and set it as the upstream. Local edits stay here.
                    </p>
                  </>
                ) : (
                  <>
                    <p>
                      Update from{" "}
                      <strong>
                        {name}/{s.branch}
                      </strong>{" "}
                      only if Git can fast-forward.
                    </p>
                    {s.files.length > 0 && <p className="task-sub">Commit or set aside local changes first.</p>}
                  </>
                )}
              </>
            ) : (
              <p role="alert">No remote is configured. Add a remote in Terminal first.</p>
            )}
          </>
        )}
        {kind === "branch" && (
          <>
            <div className="change-modes">
              <button
                aria-pressed={create}
                onClick={() => {
                  toggle(true);
                  choose("");
                }}
              >
                Create branch
              </button>
              <button
                aria-pressed={!create}
                onClick={() => {
                  toggle(false);
                  choose("");
                }}
              >
                Switch
              </button>
            </div>
            {create ? (
              <label>
                New branch
                <input
                  value={branch}
                  className="w-input"
                  autoComplete="off"
                  autoCapitalize="off"
                  spellCheck={false}
                  placeholder="feature/…"
                  onChange={(e) => choose(e.target.value)}
                />
              </label>
            ) : (
              <label>
                Local branch
                <select className="w-input" value={branch} onChange={(e) => choose(e.target.value)}>
                  <option value="">Choose branch</option>
                  {s.branches
                    .filter((b) => b !== s.branch && !s.remotes.some((r) => b.startsWith(r.name + "/")))
                    .map((b) => (
                      <option key={b}>{b}</option>
                    ))}
                </select>
              </label>
            )}
            {s.files.length > 0 && (
              <p className="task-sub">
                {create
                  ? "Existing changes will follow you to the new branch."
                  : "Set aside or commit local edits before switching."}
              </p>
            )}
            <p className="task-sub">All agents using this checkout will see the new branch.</p>
            <button
              className="w-btn w-btn-primary"
              disabled={blocked || !branch || (!create && !!s.files.length)}
              onClick={() => run({ name: branch, create }, "Switch branch")}
            >
              {create ? "Create and switch" : "Switch branch"}
            </button>
          </>
        )}
        {kind === "create_pr" && (
          <>
            <div className="git-path">
              {s.upstream || "No upstream"} → {base || "…"}
              {tracked?.push && <div>{tracked.push}</div>}
            </div>
            {!canPR && <p role="alert">Push and synchronize this branch before opening a pull request.</p>}
            <p className="task-sub">GitHub CLI will include pushed commits only.</p>
            <label>
              Base branch
              <input
                aria-label="Base branch"
                value={base}
                className="w-input"
                autoCapitalize="off"
                spellCheck={false}
                onChange={(e) => {
                  setBase(e.target.value);
                  remember(key + ".base", e.target.value);
                }}
              />
            </label>
            {publish.preview}
            <label>
              PR title
              <input
                aria-label="PR title"
                value={prTitle}
                className="w-input"
                readOnly={busy}
                onChange={(e) => {
                  titleChange(true);
                  buffer.edit({ title: e.target.value });
                }}
              />
            </label>
            <label>
              Description
              <textarea
                aria-label="Description"
                className="w-input"
                rows={3}
                value={value.text}
                readOnly={busy}
                onChange={(e) => buffer.edit({ text: e.target.value })}
              />
            </label>
            <label className="w-work-check">
              <input
                type="checkbox"
                checked={draft}
                onChange={(e) => {
                  makeDraft(e.target.checked);
                  remember(key + ".draft", e.target.checked);
                }}
              />
              Create as draft
            </label>
          </>
        )}
        {kind === "resolve" && path && (
          <>
            <div className="git-path">{path}</div>
            <p>
              Review both versions in this file and remove the conflict markers. Save your edit, then return to
              Changes.
            </p>
            <button
              className="w-btn"
              onClick={() => {
                close();
                reveal({ tab: "files", id: ws.id, path });
              }}
            >
              Edit in Files
            </button>
            <p>Marking this file resolved stages its entire saved contents. Other files stay as they are.</p>
            <button
              className="w-btn w-btn-primary"
              disabled={blocked || !s.files.some((f) => f.path === path && f.conflict)}
              onClick={() => run({ path }, "Mark resolved")}
            >
              Stage resolution
            </button>
          </>
        )}
        {kind === "discard" && (
          <>
            <div className="git-path">{path}</div>
            <p>This permanently replaces unstaged edits with the version in the index. Staged lines stay intact.</p>
            <button
              className="w-btn w-btn-danger"
              disabled={blocked}
              onClick={() => run({ path }, "Discard edits")}
            >
              Discard unstaged edits
            </button>
          </>
        )}
        {kind === "partial" && (
          <>
            <div className="git-path">{path}</div>
            <p>
              Only some edits are staged. Staging the whole file replaces that selection. Unstaging keeps the edits
              in the working tree.
            </p>
            <button
              className="w-btn"
              disabled={blocked}
              onClick={() => run({ kind: "stage", path, whole_file: true }, "Stage whole file")}
            >
              Stage whole file
            </button>
            <button className="w-btn" disabled={blocked} onClick={() => run({ kind: "unstage", path }, "Unstage")}>
              Unstage file
            </button>
          </>
        )}
        {!footer && (
          <button className="w-btn w-btn-ghost" onClick={close}>
            Cancel
          </button>
        )}
      </div>
      {footer && (
        <footer className="git-confirm">
          <button className="w-btn w-btn-ghost" onClick={close}>
            Cancel
          </button>
          {kind === "commit" && (
            <button
              className="w-btn w-btn-primary"
              disabled={
                blocked ||
                !value.text.trim() ||
                (!staged.length && !merge) ||
                !!s.warning ||
                (!!s.operation && !merge)
              }
              onClick={() =>
                run(
                  {
                    message: value.text,
                    paths: staged.map((f) => f.path),
                    merge_heads: merge ? s.merge_heads : undefined,
                  },
                  merge ? "Finish merge" : "Commit"
                )
              }
            >
              {merge ? "Create merge commit" : "Commit staged files"}
            </button>
          )}
          {kind === "push" && remote && (
            <button
              className="w-btn w-btn-primary"
              disabled={blocked || !s.branch || !s.head || remote.push === "Multiple destinations"}
              onClick={() => run({ remote: name }, "Push")}
            >
              Push to {name}/{s.branch}
            </button>
          )}
          {kind === "pull" && remote && (
            <button
              className="w-btn w-btn-primary"
              disabled={blocked || !s.branch || s.files.length > 0}
              onClick={() => run({ remote: name }, "Pull")}
            >
              Pull from {name}/{s.branch}
            </button>
          )}
          {kind === "create_pr" && (
            <button
              className="w-btn w-btn-primary"
              disabled={blocked || !canPR || !prTitle.trim() || !base || base === s.branch}
              onClick={() => run({ title: prTitle, body: value.text, base, draft }, "Open pull request")}
            >
              Create pull request
            </button>
          )}
        </footer>
      )}
    </div>
  );
}

export function AgentFeedback({
  ws,
  body,
  label,
  done,
  extra,
}: {
  extra?: (agent: import("../types").SessionSummary) => React.ReactNode;
  ws: Workspace;
  body: string;
  label: string;
  done?: () => void;
}) {
  const { current, readOnly, machines } = useWork();
  const { activeSession, selectSession, closeWorkbench, showToast } = useStore();
  const add = useAgentNotes();
  const agents = (current?.active ?? []).filter(
    (s) => !readOnly(s.owner_node) && machines.get(s.owner_node)?.access?.prompt !== false
  );
  const [chosen, set] = useState("");
  const preferred = ws.agents.find((s) => s.session_id === activeSession?.session_id) || ws.agents[0];
  const recipient =
    agents.find((s) => s.session_id === chosen) ||
    agents.find((s) => s.session_id === preferred?.session_id) ||
    agents[0];
  const [busy, start] = useState(false);
  const send = async () => {
    if (!recipient || !body || busy) return;
    start(true);
    try {
      if (!(await add(recipient.session_id, body))) return;
      done?.();
      await selectSession(recipient.session_id);
      closeWorkbench();
      showToast("Draft ready for " + job(recipient, current));
    } finally {
      start(false);
    }
  };
  if (!recipient || !current || readOnly(ws.node)) return null;
  return (
    <div className="send-feedback">
      {agents.length > 1 && (
        <label>
          Receiving agent
          <select
            aria-label="Receiving agent"
            className="w-input"
            value={recipient.session_id}
            onChange={(e) => set(e.target.value)}
          >
            {agents.map((a) => (
              <option key={a.session_id} value={a.session_id}>
                {job(a, current)} · {a.owner_name}
              </option>
            ))}
          </select>
        </label>
      )}
      <button type="button" disabled={!body || busy} className="w-btn" onClick={send}>
        {label}
      </button>
      {extra?.(recipient)}
    </div>
  );
}

export function PullRow({ ws, pr }: { ws: Workspace; pr: Pull }) {
  const { current } = useWork();
  const failing = pr.checks.filter(failedCI);
  const { states } = useDelivery();
  const { errors } = useWork();
  const status = states.get(ws.id);
  const revision = pullRevision(pr, status, errors.has(ws.node));
  const note =
    revision === "Unverified"
      ? "Checkout revision unverified"
      : revision === "Checking"
        ? "Checking checkout…"
        : revision === "Different"
          ? "Checkout differs from the PR"
          : "";
  return (
    <section className="pull-row">
      <a href={pr.url} target="_blank" rel="noreferrer">
        <GitPullRequest size={16} />
        <strong>
          {pr.number ? "#" + pr.number + " " : ""}
          {pr.title}
        </strong>
        <ArrowUpRight size={14} />
      </a>
      <p className="task-sub">
        {pr.draft ? "Draft" : pr.state.toLowerCase()} · {pr.branch} → {pr.base} · {short(pr.head)}
      </p>
      {note && <p className="task-sub">{note}</p>}
      <details open={failing.length > 0}>
        <summary
          data-ci={
            failing.length
              ? "fail"
              : revision === "Matches" && pr.checks.length && pr.checks.every((c) => c.status === "SUCCESS")
                ? "pass"
                : undefined
          }
        >
          Hosted CI · {hostedSummary(pr.checks)}
        </summary>
        {pr.checks.map((check, i) => {
          const Icon = failedCI(check) ? CircleX : check.status === "SUCCESS" ? CircleCheck : Clock3;
          return (
            <div key={check.name + i} className="check-result">
              <div className="flex items-center gap-2">
                <Icon size={15} color={failedCI(check) ? "var(--w-red)" : undefined} />
                {check.url ? (
                  <a href={check.url} target="_blank" rel="noreferrer">
                    {check.name}
                  </a>
                ) : (
                  check.name
                )}
                <small>{check.status.toLowerCase().replaceAll("_", " ")}</small>
              </div>
              {failedCI(check) && (
                <AgentFeedback
                  ws={ws}
                  label="Draft CI feedback"
                  body={feedback(
                    [
                      "Please investigate the failing " +
                        check.name +
                        " check on " +
                        workspaceName(ws, current?.workspaces) +
                        " on " +
                        ws.host +
                        ".",
                      "Pull request " + pr.url + " · " + pr.branch + " at " + short(pr.head),
                      check.url || check.status,
                      note ? note + ". Verify the current revision first." : "",
                    ]
                      .filter(Boolean)
                      .join("\n"),
                    [{ path: ws.path, head: pr.head }]
                  )}
                />
              )}
            </div>
          );
        })}
      </details>
      <small className="task-sub">Last report {new Date(pr.at_ms).toLocaleString()}</small>
    </section>
  );
}
