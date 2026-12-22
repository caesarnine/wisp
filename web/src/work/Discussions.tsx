import { useState, useEffect, useRef } from "react";
import { ArrowLeft, ChevronRight, MessageSquare, RefreshCw, Send, Check, RotateCcw } from "lucide-react";
import { useStore } from "../store";
import { useWork } from "./context";
import type { InlineDiffComment, SessionSummary } from "../types";
import { uniqueId, type DraftBuffer } from "./drafts";
import { contact, type ContactReceipt } from "./messages";
import { stored, remember, type Summary, type ChangeScope } from "./delivery";
import { workspaceName, type Workspace } from "./model";
import { useWritingArea } from "./viewport";
import { useCurrentView } from "./useCurrentView";
import { currentExcerpt } from "./reviewAnchors";
import { CheckRows } from "./Checks";
import { renderMarkdownHtml } from "../utils/highlight";

type Entry = {
  request_id: string;
  author: string;
  session_id?: string;
  node: string;
  at_ms: number;
  body: string;
  resolved?: boolean | null;
};
type Thread = {
  id: string;
  agent: string;
  node: string;
  scope: ChangeScope;
  base?: string;
  anchor: InlineDiffComment;
  origin?: { head: string | null; working_revision: string | null; comparison: string };
  version: number;
  resolved: boolean;
  entries: Entry[];
};
type Book = { version: number; items: Thread[]; unchanged?: boolean };
type Pending = { id: string; agent?: string; stage: "posting" | "notify"; receipt?: ContactReceipt };
const range = (c: { start?: number | null; line: number }) =>
  c.start && c.start !== c.line ? c.start + "–" + c.line : String(c.line);
const draft = (id: string, thread: string) => "wisp.discuss." + id + "." + thread;

export function useDiscussions(ws: Workspace, visible: boolean) {
  const { transport, sessions } = useStore();
  const { machines, readOnly, errors } = useWork();
  const machine = machines.get(ws.node);
  const supported = (machine?.work_version || 0) >= 12 && machine?.access?.workspace !== false;
  const allowed = supported && !readOnly(ws.node) && machine?.access?.prompt !== false;
  const [book, save] = useState<Book>({ version: 0, items: [] });
  const version = useRef<number | undefined>(undefined);
  const [opened, open] = useState("");
  const [busy, wait] = useState(false);
  const [error, fail] = useState("");
  const [loadError, loadFailed] = useState("");
  const key = draft(ws.id, "receipt");
  const view = useCurrentView(ws.id);
  const [pending, set] = useState(() => stored<Pending | undefined>(key, undefined));
  const request = (command: unknown) =>
    transport.work<Book>(ws.node, { op: "discussion", checkout_id: ws.id, command });
  function update(next: Book) {
    if (!view.current || next.unchanged || next.version < (version.current || 0)) return;
    version.current = next.version;
    save(next);
  }
  function progress(next?: Pending) {
    remember(key, next);
    if (view.current) set(next);
  }
  function canAsk(s?: SessionSummary) {
    const m = s && machines.get(s.owner_node);
    return (
      !!s &&
      allowed &&
      !errors.has(s.owner_node) &&
      !readOnly(s.owner_node) &&
      m?.access?.prompt !== false &&
      (m?.work_version || 0) >= 12 &&
      s.driver !== "mock"
    );
  }
  async function refresh(all = false) {
    try {
      const next = await request({ action: "list", since: all ? undefined : version.current });
      if (view.current) {
        update(next);
        loadFailed("");
      }
      return next;
    } catch (e) {
      if (view.current) loadFailed((e as Error).message);
    }
  }
  useEffect(() => {
    if (!supported || !visible) return;
    let inFlight = false;
    const check = async () => {
      if (inFlight || document.hidden) return;
      inFlight = true;
      try {
        await refresh();
      } finally {
        inFlight = false;
      }
    };
    void check();
    const timer = window.setInterval(check, opened ? 2400 : 7500);
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", check);
    };
  }, [ws.id, visible, supported, !!opened, transport]);
  async function alertAgent(record: Pending, s: SessionSummary, text?: string) {
    const item: Pending = { ...record, agent: s.session_id, stage: "notify" };
    progress(item);
    try {
      const result = await contact(transport, s, undefined, item.id, text ? { text } : undefined);
      progress(result.status === "accepted" ? undefined : { ...item, receipt: result });
    } catch (e) {
      progress({ ...item, receipt: { status: "unknown", message: (e as Error).message } });
    }
  }
  // Persist the comment first. A lost prompt receipt must never duplicate it.
  async function post(command: Record<string, unknown>, s?: SessionSummary, done?: () => void) {
    if (!allowed || busy || pending) return;
    const id = uniqueId();
    wait(true);
    fail("");
    progress({ id, agent: s?.session_id, stage: "posting" });
    try {
      let result: Book;
      try {
        result = await request({ ...command, request_id: id });
      } catch (e) {
        const read = await refresh(true);
        if (!read) {
          fail((e as Error).message);
          return;
        }
        if (!read.items.some((item) => item.entries.some((r) => r.request_id === id))) {
          progress(undefined);
          fail((e as Error).message);
          return;
        }
        result = read;
      }
      update(result);
      const published = result.items.filter((item) => item.entries.some((r) => r.request_id === id));
      if (!published.length) {
        fail("Couldn’t confirm this post. Refresh to check the thread.");
        return;
      }
      done?.();
      if (s) {
        const text = [
          "Please respond in the line discussion" + (published.length > 1 ? "s" : "") + " on " + ws.host + ".",
          ...published.map((t) =>
            [
              t.anchor.file +
                ":" +
                range(t.anchor) +
                " · " +
                t.anchor.side +
                " · " +
                t.scope +
                " · thread " +
                t.id +
                " · version " +
                t.version,
              t.anchor.snippet
                .split("\n")
                .map((line) => "> " + line)
                .join("\n"),
              t.entries.find((r) => r.request_id === id)?.body,
            ].join("\n")
          ),
          "Use wisp_review with host " +
            ws.node +
            " and checkout_id " +
            ws.id +
            ". List first, then reply with thread_id and expected set to its latest version. If unavailable, answer in this conversation.",
        ].join("\n\n");
        await alertAgent({ id, stage: "notify" }, s, text);
      } else progress(undefined);
      if (view.current) open(published[0].id);
    } finally {
      if (view.current) wait(false);
    }
  }
  async function inspect() {
    if (!pending || busy) return;
    wait(true);
    try {
      if (pending.stage === "posting") {
        const next = await refresh(true);
        if (!next) return;
        const found = next.items.find((t) => t.entries.some((e) => e.request_id === pending.id));
        if (found) {
          open(found.id);
          fail("Post saved. Agent notification wasn’t confirmed. Check the conversation.");
        } else fail("This request is absent from the latest thread history. Verify before posting again.");
        progress(undefined);
      } else {
        const agent = sessions.get(pending.agent || "");
        if (agent) await alertAgent(pending, agent);
        else fail("The receiving agent isn’t available.");
      }
    } finally {
      wait(false);
    }
  }
  function start(s: SessionSummary, summary: Summary, buffer: DraftBuffer) {
    const notes = buffer.snapshot().value.comments;
    const ids = new Set(notes.map((n) => n.id));
    return post(
      {
        action: "start",
        notes,
        agent: s.session_id,
        node: s.owner_node,
        scope: summary.scope,
        base: summary.base,
      },
      s,
      () => {
        const state = buffer.snapshot();
        if (!state.conflict) buffer.edit({ comments: state.value.comments.filter((n) => !ids.has(n.id)) });
      }
    );
  }
  function reply(t: Thread, body: string, resolved?: boolean, s?: SessionSummary, done?: () => void) {
    return post({ action: "update", thread_id: t.id, expected: t.version, body, resolved }, s, done);
  }
  function show(id: string) {
    fail("");
    open(id);
  }
  const active = book.items.filter((t) => !t.resolved).length;
  return {
    supported,
    allowed,
    items: book.items,
    active,
    opened,
    busy,
    error,
    loadError,
    show,
    refresh,
    canAsk,
    start,
    reply,
    pending,
    inspect,
    progress,
  };
}
export type Discussions = ReturnType<typeof useDiscussions>;

export function DiscussionStatus({ d }: { d: Discussions }) {
  const pending = d.pending;
  return (
    <>
      {d.loadError && (
        <div role="alert">
          Discussions unavailable · {d.loadError}{" "}
          <button className="w-btn" onClick={() => d.refresh(true)}>
            Retry
          </button>
        </div>
      )}
      {d.error && <div role="alert">{d.error}</div>}
      {d.busy ? (
        <div role="status">Contacting host…</div>
      ) : (
        pending && (
          <div className="review-receipt" role="status">
            {pending.stage === "posting"
              ? "Post status unknown."
              : pending.receipt?.status === "queued"
                ? "Comment saved. Agent prompt queued."
                : "Comment saved. Check prompt delivery before asking again."}
            {pending.receipt?.message && <p>{pending.receipt.message}</p>}
            <button className="w-btn" onClick={d.inspect}>
              Check status
            </button>
            {pending.stage === "notify" && (
              <button className="w-btn" onClick={() => d.progress(undefined)}>
                Dismiss
              </button>
            )}
          </div>
        )
      )}
    </>
  );
}
export function DiscussionButton({ d }: { d: Discussions }) {
  if (!d.items.length && !d.pending && !d.loadError) return null;
  return (
    <button className="w-btn threads-button" onClick={() => d.show("all")}>
      <MessageSquare size={14} />
      {d.loadError ? "Discussions unavailable" : "Discussions · " + d.items.length}
    </button>
  );
}
export function InlineDiscussion({ d, threads, version }: { d: Discussions; threads: Thread[]; version: string }) {
  if (!threads.length) return null;
  return (
    <div className="inline-discussions">
      {threads.map((t) => {
        const last = t.entries[t.entries.length - 1];
        const comment = t.entries.findLast((e) => e.body.trim());
        return (
          <button
            key={t.id}
            className="inline-discussion"
            onClick={(e) => {
              e.stopPropagation();
              d.show(t.id);
            }}
          >
            {t.resolved ? <Check size={15} /> : <MessageSquare size={15} />}
            <span>
              <strong>{last.author}</strong> ·{" "}
              {t.resolved
                ? "Resolved"
                : last.resolved === false
                  ? "Reopened"
                  : t.entries.length + " " + (t.entries.length === 1 ? "comment" : "comments")}
              {t.anchor.version !== version && " · Earlier revision"}
              {comment && (
                <span>
                  {last.author === comment.author ? "" : comment.author + " · "}
                  {comment.body}
                </span>
              )}
            </span>
            <ChevronRight size={16} />
          </button>
        );
      })}
    </div>
  );
}

export function DiscussionBoard({
  ws,
  summary,
  working,
  d,
}: {
  ws: Workspace;
  summary: Summary;
  working: Summary;
  d: Discussions;
}) {
  const { current } = useWork();
  const writing = useWritingArea();
  const selected = d.items.find((t) => t.id === d.opened);
  const outdated = (t: Thread) =>
    t.scope !== summary.scope || (t.scope === "branch" && t.base !== summary.base)
      ? "Another comparison"
      : summary.files.some((file) => file.path === t.anchor.file && file.version === t.anchor.version)
        ? ""
        : "Earlier revision";
  const threads = [...d.items].sort(
    (a, b) => Number(a.resolved) - Number(b.resolved) || b.entries.at(-1)!.at_ms - a.entries.at(-1)!.at_ms
  );
  return (
    <div className="git-form discussion-board">
      <div className="file-tools">
        <button className="nav-icon" aria-label="Back to review" onClick={() => d.show("")}>
          <ArrowLeft size={17} />
        </button>
        <strong className="flex-1 truncate">
          {selected ? "Line discussion" : "Discussions · " + d.active + " open"}
        </strong>
        {selected && (
          <button className="w-btn w-btn-ghost" onClick={() => d.show("all")}>
            All threads
          </button>
        )}
        <button aria-label="Refresh discussions" className="nav-icon" onClick={() => d.refresh(true)}>
          <RefreshCw size={16} />
        </button>
      </div>
      <div className="w-work-body" ref={writing}>
        <p className="task-sub">
          {workspaceName(ws, current?.workspaces)} · {ws.host} · {summary.branch || "Detached HEAD"}
        </p>
        <DiscussionStatus d={d} />
        {selected ? (
          <ThreadView
            key={selected.id}
            thread={selected}
            d={d}
            ws={ws}
            working={working}
            older={outdated(selected)}
          />
        ) : (
          threads.map((t) => (
            <button className="thread-row" key={t.id} onClick={() => d.show(t.id)}>
              <span>
                <strong>
                  {t.anchor.file}:{range(t.anchor)}
                </strong>
                <span className="task-sub">
                  {[t.scope, t.anchor.side, t.resolved ? "Resolved" : "Open", outdated(t)]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
                <span>{t.entries[0].body}</span>
              </span>
              <ChevronRight size={17} />
            </button>
          ))
        )}
      </div>
    </div>
  );
}

function ThreadView({
  ws,
  thread: t,
  d,
  working,
  older,
}: {
  ws: Workspace;
  thread: Thread;
  d: Discussions;
  working: Summary;
  older: string;
}) {
  const { sessions, peers } = useStore();
  const key = draft(ws.id, t.id);
  const [text, change] = useState(() => stored(key, ""));
  const [version, viewVersion] = useState(() => stored(key + ".version", t.version));
  const [notify, choose] = useState(true);
  const agent = sessions.get(t.agent);
  const available = agent?.owner_node === t.node && d.canAsk(agent);
  const editable = d.allowed && !d.busy && !d.pending && !d.loadError;
  const newer = !!text && t.version !== version;
  const edit = (body: string) => {
    if (!text) {
      viewVersion(t.version);
      remember(key + ".version", t.version);
    }
    change(body);
    remember(key, body || null);
  };
  function respond() {
    if (!editable || newer || !text.trim()) return;
    void d.reply(t, text.trim(), undefined, available && notify ? agent : undefined, () => {
      if (stored(key, "") === text) edit("");
    });
  }
  return (
    <>
      <div className="thread-location">
        <strong>
          {t.anchor.file}:{range(t.anchor)}
        </strong>
        <div className="task-sub">
          {t.anchor.side} · {t.scope}
          {t.base ? " · " + t.base : ""} · {t.resolved ? "Resolved" : "Open"}
        </div>
        {older && <div className="git-warning">{older} · Showing the original lines</div>}
        <pre className="w-mono">{t.anchor.snippet}</pre>
        <RevisionDetails ws={ws} thread={t} working={working} />
      </div>
      {t.entries.map((e) => (
        <article className="discussion-comment" key={e.request_id}>
          <div>
            <strong>{e.author}</strong>
            {e.session_id && <span> · Agent</span>}
            <span title={e.node}>
              {" "}
              · {e.node === ws.node ? ws.host : peers.get(e.node)?.label || e.node.slice(0, 8)}
            </span>{" "}
            <time>
              {new Date(e.at_ms).toLocaleString(undefined, {
                month: "short",
                day: "numeric",
                hour: "numeric",
                minute: "2-digit",
              })}
            </time>
          </div>
          {e.resolved != null && (
            <p className="task-sub">{e.resolved ? "Resolved" : "Reopened"} this discussion</p>
          )}
          {e.body && (
            <div className="w-prose" dangerouslySetInnerHTML={{ __html: renderMarkdownHtml(e.body, false) }} />
          )}
        </article>
      ))}
      {d.allowed && (
        <div className="thread-reply" data-writing-group>
          {!t.resolved && (
            <>
              <textarea
                rows={3}
                className="w-input"
                aria-label="Reply in thread"
                placeholder="Reply in this thread…"
                value={text}
                disabled={d.busy}
                onChange={(e) => edit(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && !e.nativeEvent.isComposing) respond();
                }}
              />
              {available && agent ? (
                <label className="w-work-check">
                  <input type="checkbox" checked={notify} onChange={(e) => choose(e.target.checked)} />
                  Ask {agent.title} · {agent.owner_name}
                </label>
              ) : (
                <p className="task-sub">
                  Posting here won’t wake the agent. Check the receiving machine and prompt access.
                </p>
              )}
              {newer && (
                <div role="status">
                  New entries arrived while you were writing.{" "}
                  <button
                    className="w-btn"
                    onClick={() => {
                      viewVersion(t.version);
                      remember(key + ".version", t.version);
                    }}
                  >
                    I’ve read them
                  </button>
                </div>
              )}
            </>
          )}
          <div className="thread-controls">
            <button className="w-btn" disabled={!editable} onClick={() => d.reply(t, "", !t.resolved)}>
              {t.resolved ? <RotateCcw size={14} /> : <Check size={15} />}
              {t.resolved ? "Reopen" : "Resolve"}
            </button>
            {!t.resolved && (
              <button
                className="w-btn w-btn-primary"
                disabled={!editable || newer || !text.trim()}
                onClick={respond}
              >
                <Send size={14} />
                {available && notify ? "Reply & ask" : "Post reply"}
              </button>
            )}
          </div>
        </div>
      )}
    </>
  );
}

function RevisionDetails({ ws, thread, working }: { ws: Workspace; thread: Thread; working: Summary }) {
  const [expanded, expand] = useState(false);
  const before = thread.origin;
  const short = (id?: string | null) => id?.slice(0, 10) || "Unknown";
  const changed = before && before.head !== working.head;
  return (
    <details className="thread-revision" onToggle={(e) => expand(e.currentTarget.open)}>
      <summary>{changed ? "HEAD changed · Compare code & checks" : "Compare code & checks"}</summary>
      {expanded && (
        <>
          {before && (
            <p className="task-sub">
              HEAD {short(before.head)}
              {changed && " → " + short(working.head)}
              {thread.scope === "branch" && " · Base " + short(before.comparison)}
              <br />
              Working revision {short(before.working_revision)}
              {before.working_revision !== working.revision && " → " + short(working.revision)}
            </p>
          )}
          <CurrentFile key={working.stamp} ws={ws} anchor={thread.anchor} />
          <strong>Checkout checks</strong>
          {working.validation ? (
            <CheckRows ws={ws} summary={working} />
          ) : (
            <p className="task-sub">Checks unavailable. Check command access on {ws.host}.</p>
          )}
        </>
      )}
    </details>
  );
}

function CurrentFile({ ws, anchor }: { ws: Workspace; anchor: InlineDiffComment }) {
  const { transport } = useStore();
  const [state, setState] = useState<{ error?: string; current?: ReturnType<typeof currentExcerpt> }>();
  useEffect(() => {
    let active = true;
    transport
      .work<{ text: string }>(ws.node, {
        op: "file",
        checkout_id: ws.id,
        command: { action: "read", path: anchor.file },
      })
      .then((file) => {
        if (active) setState({ current: currentExcerpt(file.text, anchor) });
      })
      .catch((e) => {
        if (active) setState({ error: (e as Error).message });
      });
    return () => {
      active = false;
    };
  }, [transport, ws.node, ws.id, anchor.file, anchor.line, anchor.start, anchor.snippet]);
  const current = state?.current;
  if (!state) return <p role="status">Reading current file…</p>;
  if (state.error) return <p className="task-sub">Current file unavailable · {state.error}</p>;
  if (!current) return <p className="task-sub">The current file ends before these lines.</p>;
  if (current.exact) return <p>Exact match in the current file · {range(current)}</p>;
  return (
    <>
      <span className="git-warning">
        No unique match. Current {current.start === current.line ? "line" : "lines"} {range(current)}
      </span>
      <pre className="w-mono">{current.text}</pre>
    </>
  );
}
