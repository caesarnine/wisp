import { useDiscussions, DiscussionBoard, DiscussionButton } from "./Discussions";
import { useBackLayer } from "./back";
import { CheckRows, Checks } from "./Checks";
import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ChevronRight,
  CircleCheck,
  FileDiff,
  GitBranch,
  GitCommitHorizontal,
  GitPullRequest,
  MessageSquare,
  Minus,
  Plus,
  Send,
  RefreshCw,
} from "lucide-react";
import { useStore } from "../store";
import { useWork } from "./context";
import { workspaceName, type Workspace } from "./model";
import { useDraft } from "./drafts";
import { DraftNotice } from "./DraftNotice";
import {
  failedCI,
  remember,
  short,
  stored,
  supported,
  useComparison,
  useDelivery,
  useGitAction,
  type ChangeFile,
  type ChangeScope,
} from "./delivery";
import { GitForm, PullRow, type Form, type FormKind } from "./GitForms";
import { DiffReview, Feedback } from "./DiffReview";

function RelatedChanges() {
  const { current, setWorkspace, machines } = useWork();
  const { openWorkbench } = useStore();
  const { states, dismissCheck } = useDelivery();
  if (!current?.workspaces.some((w) => supported(machines.get(w.node)?.work_version))) return null;
  const workspaces = current.workspaces;
  return (
    <section className="task-changes">
      {workspaces.map((w) => {
        const state = states.get(w.id);
        const data = state?.data;
        const label = workspaceName(w, workspaces);
        const staged = (data?.files || []).filter((f) => f.staged).length;
        const count = data?.files.length;
        const ci = data?.pulls.filter((p) => p.state === "OPEN").flatMap((p) => p.checks.filter(failedCI)).length;
        return (
          <div key={w.id} className="change-group">
            <button
              className="w-work-row"
              onClick={() => {
                dismissCheck();
                setWorkspace(w);
                openWorkbench("diff");
              }}
            >
              <span className="flex items-center gap-2">
                <FileDiff size={15} />
                <strong className="truncate">
                  <span className="sr-only">Changes in </span>
                  {label} on {w.host}
                  <span className="sr-only"> · </span>
                </strong>
                <ChevronRight size={14} />
              </span>
              <span className="task-sub">
                {state?.error ||
                  (!supported(machines.get(w.node)?.work_version)
                    ? "Update host for checkout review"
                    : !data
                      ? "Checking…"
                      : !data.is_git
                        ? "Folder · No Git"
                        : (data.branch || short(data.head)) +
                          " · " +
                          (count ? count + " changed" : "Clean") +
                          (staged ? " · " + staged + " staged" : ""))}
              </span>
              {!!ci && (
                <span className="git-warning">
                  {ci} failing CI {ci === 1 ? "check" : "checks"}
                </span>
              )}
            </button>
          </div>
        );
      })}
    </section>
  );
}

const versions: ChangeScope[] = ["working", "staged", "branch"];
export function Changes({ ws }: { ws: Workspace }) {
  const { current, errors, open, machines } = useWork();
  const { transport, diffFocusFile, setDiffFocusFile, activeSession, openWorkbench } = useStore();
  const { states, reload, refreshAll, checkView, dismissCheck, focus, reveal } = useDelivery();
  const primary = states.get(ws.id);
  const key = "wisp.changes." + ws.id;
  const [scope, setScope] = useState<ChangeScope>(() => stored(key + ".scope", "working"));
  const [base, choose] = useState("");
  const [path, show] = useState(() => stored(key + "." + scope, ""));
  const [form, present] = useState<Form>();
  const [notes, feedback] = useState(false);
  const controls = useGitAction(ws);
  const state = useComparison(ws, scope, base);
  const { value, buffer, conflict } = useDraft(transport, ws.node, ws.id, scope, !controls.locked);
  const data = state?.data;
  const threads = useDiscussions(ws, !!data?.is_git && !form && checkView?.id !== ws.id);
  useEffect(() => {
    if (threads.opened) feedback(false);
  }, [threads.opened]);
  const [query, search] = useState("");
  const [limit, more] = useState(100);
  const selected = data?.files.find((f) => f.path === path);
  const files = useMemo(
    () => data?.files.filter((f) => !query || f.path.toLowerCase().includes(query.trim().toLowerCase())) || [],
    [data, query]
  );
  const select = (to: string) => {
    show(to);
    remember(key + "." + scope, to);
  };
  function compare(next: ChangeScope) {
    setScope(next);
    remember(key + ".scope", next);
    show("");
    feedback(false);
    search("");
    more(100);
  }
  useEffect(() => {
    if (focus?.tab !== "diff" || focus.id !== ws.id) return;
    if (threads.opened) threads.show("");
    if (form || notes) {
      present(undefined);
      feedback(false);
    }
    if (scope !== "working") {
      compare("working");
      return;
    }
    if (!data || primary?.busy) return;
    const path = focus.path;
    reveal();
    if (data.files.some((f) => f.path === path)) select(path);
    else reveal({ tab: "files", id: ws.id, path });
  }, [focus, reveal, ws.id, data, primary?.busy, scope, form, notes]);
  useEffect(() => {
    if (diffFocusFile && data) {
      const file = data.files.find((f) => f.path === diffFocusFile || ws.path + "/" + f.path === diffFocusFile);
      if (file) select(file.path);
      setDiffFocusFile(null);
    }
  }, [diffFocusFile, data]);
  useBackLayer(!!threads.opened && checkView?.id !== ws.id, () => threads.show(""), 2);
  useBackLayer(!!(form || selected || notes), () => {
    if (form) present(undefined);
    else if (notes) feedback(false);
    else select("");
  });
  const refresh = () => {
    void reload(ws);
  };
  const error = primary?.error || errors.get(ws.node);
  if (error || !primary?.data)
    return (
      <div className="shell-empty">
        {error ? (
          <>
            <p role="alert">{error}</p>
            <button className="w-btn" onClick={refresh}>
              Retry
            </button>
          </>
        ) : (
          <p role="status">Checking {ws.host}…</p>
        )}
      </div>
    );
  const git = primary.data;
  if (checkView?.id === ws.id && git.validation)
    return (
      <Checks
        ws={ws}
        summary={git}
        fromDiscussion={!!threads.opened}
        review={() => {
          threads.show("");
          compare("working");
          dismissCheck();
        }}
      />
    );
  if (!git.is_git)
    return (
      <div className="shell-empty">
        <p>{git.warning}</p>
        <CheckRows ws={ws} summary={git} />
        <button className="w-btn" onClick={refresh}>
          Refresh
        </button>
      </div>
    );
  const staged = git.files.filter((f) => f.staged && !f.conflict);
  const conflicts = git.files.filter((f) => f.conflict).length;
  const merge = git.operation === "Merge" && !!git.merge_heads?.length;
  const canResolve = !!git.merge_heads; // Older peers have no explicit resolution action.
  const canTerminal = !controls.locked && machines.get(ws.node)?.can_terminal;
  function action(kind: FormKind, path?: string) {
    present({ kind, snapshot: git, path });
  }
  function stage(file: ChangeFile) {
    if (file.conflict) return action("resolve", file.path);
    if (file.staged && file.unstaged) return action("partial", file.path);
    const kind = file.staged ? "unstage" : "stage";
    void controls.apply({ kind, path: file.path }, file.staged ? "Unstage" : "Stage", git.stamp);
  }
  const stageable = !controls.blocked && !git.warning;
  const mutable = stageable && !git.operation;
  const toggle = (file: ChangeFile) => {
    if (!file.version) return;
    const viewed = { ...value.viewed };
    if (viewed[file.path] === file.version) delete viewed[file.path];
    else viewed[file.path] = file.version;
    buffer.edit({ viewed });
  };
  const multi = (current?.workspaces.length || 0) > 1;
  return (
    <div className="changes-panel">
      {controls.notice}
      {!controls.locked && <DraftNotice buffer={buffer} />}
      {form ? (
        <GitForm
          key={form.kind + form.snapshot.stamp}
          ws={ws}
          summary={git}
          form={form}
          controls={controls}
          close={() => present(undefined)}
          update={() => present({ ...form, snapshot: git })}
        />
      ) : threads.opened && data ? (
        <DiscussionBoard ws={ws} summary={data} working={git} d={threads} />
      ) : notes && data ? (
        <Feedback ws={ws} summary={data} buffer={buffer} threads={threads} close={() => feedback(false)} />
      ) : selected && data ? (
        <DiffReview
          threads={threads}
          key={selected.path + "." + selected.version + "." + scope}
          ws={ws}
          file={selected}
          summary={data}
          locked={controls.locked}
          buffer={buffer}
          select={select}
          feedback={() => feedback(true)}
          toggle={() => toggle(selected)}
          viewed={!!selected.version && value.viewed[selected.path] === selected.version}
          reload={refresh}
          stage={
            scope === "working" &&
            (selected.conflict ? canResolve && !controls.blocked && !primary.busy : stageable)
              ? () => stage(selected)
              : undefined
          }
          discard={
            scope === "working" && mutable && selected.unstaged && !selected.untracked
              ? () => action("discard", selected.path)
              : undefined
          }
        />
      ) : (
        <>
          <div className="git-tools">
            <button
              className="w-btn w-btn-ghost"
              onClick={() => action("branch")}
              disabled={!mutable}
              title="Create or switch branch"
            >
              <GitBranch size={15} />
              <span className="truncate">{git.branch || "Detached"}</span>
            </button>
            <span className="task-sub truncate">
              {short(git.head)} {git.ahead ? "↑" + git.ahead : ""} {git.behind ? "↓" + git.behind : ""}
            </span>
            {!controls.locked && activeSession && (
              <button
                className="nav-icon"
                title="Hand off work"
                aria-label="Hand off work from this checkout"
                onClick={() =>
                  open({
                    kind: "continue",
                    id: ws.agents[0]?.session_id || activeSession.session_id,
                    workspace: ws.id,
                  })
                }
              >
                <Send size={15} />
              </button>
            )}
            <button
              className="nav-icon"
              onClick={refreshAll}
              aria-label="Refresh changes"
              disabled={!!primary.busy}
            >
              <RefreshCw className={primary.busy ? "w-spin" : ""} size={15} />
            </button>
          </div>
          <div className="change-modes">
            {versions.map((k) => (
              <button key={k} aria-pressed={scope === k} onClick={() => compare(k)}>
                {k === "working" ? "Working tree" : k === "branch" ? "Branch" : "Staged · " + staged.length}
              </button>
            ))}
          </div>
          <div className="changes-scroll">
            {scope === "branch" && (
              <label className="compare-branch">
                Compare to
                <select
                  className="w-input"
                  value={base || data?.base || git.base || ""}
                  onChange={(e) => choose(e.target.value)}
                >
                  <option value="">Choose branch</option>
                  {git.branches.map((b) => (
                    <option key={b}>{b}</option>
                  ))}
                </select>
              </label>
            )}
            {scope === "branch" && (
              <p className="task-sub">Changes since the common ancestor, including local edits.</p>
            )}
            {(git.warning || git.operation) && (
              <div role="alert" className="git-notice">
                {git.operation && <strong>{git.operation} in progress</strong>}
                {git.warning ? (
                  <p>{git.warning}</p>
                ) : (
                  <p>
                    {merge
                      ? "Review the staged files before finishing the merge."
                      : "Continue in this checkout’s terminal."}
                  </p>
                )}
                {canTerminal && (
                  <button className="w-btn" onClick={() => openWorkbench("terminal")}>
                    Open checkout terminal
                  </button>
                )}
              </div>
            )}
            {state?.error && <p role="alert">{state.error}</p>}
            {state?.busy && !data ? (
              <p role="status" className="nav-empty">
                Reading files…
              </p>
            ) : (
              data && (
                <>
                  <div className="change-count">
                    <strong>
                      {data.files.length} {data.files.length === 1 ? "file" : "files"}
                    </strong>
                    {data.files.length > 0 && !controls.locked && (
                      <small>
                        {data.files.filter((f) => f.version && value.viewed[f.path] === f.version).length} viewed
                      </small>
                    )}
                    <span className="flex-1" />
                    <DiscussionButton d={threads} />
                    {value.comments.length > 0 && !controls.locked && (
                      <button className="w-btn" disabled={!!conflict} onClick={() => feedback(true)}>
                        <MessageSquare size={14} />
                        Notes · {value.comments.length}
                      </button>
                    )}
                  </div>
                  {data.files.length > 9 && (
                    <input
                      className="w-input"
                      type="search"
                      aria-label="Filter changed files"
                      value={query}
                      onChange={(e) => search(e.target.value)}
                      placeholder="Filter files…"
                    />
                  )}
                  {!files.length && (
                    <p className="nav-empty">
                      {query
                        ? "No files match"
                        : scope === "working"
                          ? "Working tree clean"
                          : scope === "staged"
                            ? "Stage files from the working tree."
                            : "No branch changes"}
                    </p>
                  )}
                  {files.slice(0, limit).map((file) => {
                    const viewed = !!file.version && value.viewed[file.path] === file.version;
                    const partial = !file.conflict && file.staged && file.unstaged;
                    const action = file.conflict
                      ? "Resolve "
                      : partial
                        ? "Review partial staging of "
                        : file.staged
                          ? "Unstage "
                          : "Stage ";
                    return (
                      <div key={file.path} className="change-file">
                        <button
                          type="button"
                          className="change-open"
                          onClick={() => select(file.path)}
                        >
                          {file.conflict ? (
                            <AlertTriangle color="var(--w-red)" size={16} />
                          ) : viewed ? (
                            <CircleCheck size={16} color="var(--w-accent)" />
                          ) : (
                            <FileDiff size={16} />
                          )}
                          <span>
                            <span className="sr-only">Review </span>
                            <strong>{file.path}</strong>
                            <small>
                              <span className="sr-only"> · </span>
                              {value.viewed[file.path] && !viewed && (
                                <span className="git-warning">Changed since review · </span>
                              )}
                              {file.conflict
                                ? "Unmerged"
                                : partial
                                  ? "Partially staged"
                                  : file.staged
                                    ? "Staged"
                                    : file.status}
                              {file.binary ? (
                                " · Binary"
                              ) : (
                                <>
                                  {" "}
                                  <ins>+{file.insertions}</ins> <del>−{file.deletions}</del>
                                </>
                              )}
                            </small>
                          </span>
                        </button>
                        {!controls.locked && scope !== "branch" && (
                          <button
                            type="button"
                            title={action + file.path}
                            aria-label={action + file.path}
                            className="w-btn w-btn-ghost change-stage"
                            disabled={
                              file.conflict
                                ? controls.blocked || primary.busy || !canResolve || scope !== "working"
                                : !stageable
                            }
                            onClick={() => stage(file)}
                          >
                            {file.conflict ? (
                              "Resolve"
                            ) : (
                              <>
                                {file.staged ? <Minus size={14} /> : <Plus size={14} />}
                                {partial ? "Partial" : file.staged ? "Unstage" : "Stage"}
                              </>
                            )}
                          </button>
                        )}
                      </div>
                    );
                  })}
                  {files.length > limit && (
                    <button className="w-btn" onClick={() => more(limit + 100)}>
                      More files
                    </button>
                  )}
                </>
              )
            )}
            {!controls.locked && (
              <div className="git-links">
                <button className="w-btn w-btn-ghost" disabled={!mutable} onClick={() => action("pull")}>
                  <ArrowDown size={15} />
                  Pull
                </button>
                <button className="w-btn w-btn-ghost" disabled={!mutable} onClick={() => action("push")}>
                  <ArrowUp size={15} />
                  Push
                </button>
                <button className="w-btn w-btn-ghost" disabled={!mutable} onClick={() => action("create_pr")}>
                  <GitPullRequest size={15} />
                  Open PR
                </button>
              </div>
            )}
            <CheckRows ws={ws} summary={git} />
            {git.pulls.map((pr) => (
              <PullRow key={pr.url} pr={pr} ws={ws} />
            ))}
            {!controls.locked && git.remotes.length > 0 && (
              <button
                className="w-btn w-btn-ghost"
                disabled={controls.blocked || !git.branch}
                onClick={() => void controls.apply({ kind: "refresh_pr" }, "Refresh pull request")}
              >
                <RefreshCw size={14} />
                Check PR and CI
              </button>
            )}
            {multi && (
              <details className="changes-details">
                <summary>All workspaces · {current?.workspaces.length}</summary>
                <RelatedChanges />
              </details>
            )}
            {git.recent.length > 0 && (
              <details className="changes-details">
                <summary>Recent Git activity</summary>
                {git.recent.map((r) => (
                  <p key={r.id}>
                    <strong>{r.label}</strong> · {r.status} · {new Date(r.at_ms).toLocaleTimeString()}
                    <br />
                    {r.message}
                  </p>
                ))}
              </details>
            )}
          </div>
          {!controls.locked && (
            <div className="review-actions">
              <span className="task-sub">
                {conflicts
                  ? conflicts + " unmerged"
                  : staged.length
                    ? staged.length + " staged"
                    : merge
                      ? "All conflicts resolved"
                      : "Stage files to commit"}
              </span>
              <button
                className="w-btn w-btn-primary"
                disabled={!stageable || (!merge && (!mutable || !staged.length))}
                onClick={() => action("commit")}
              >
                <GitCommitHorizontal size={16} />
                {merge ? "Finish merge…" : "Commit…"}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
