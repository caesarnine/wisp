import "./team.css";
import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ChevronRight, History, MessagesSquare, Plus, RefreshCw, Search } from "lucide-react";
import { useStore } from "../store";
import { tabState } from "../utils/storage";
import type { SessionSummary } from "../types";
import { useWork } from "./context";
import { uniqueId } from "./drafts";
import type { Group } from "./model";

type Scope = "task" | "project" | "personal" | "agent";
type Request = <T>(session: SessionSummary, command: Record<string, unknown>) => Promise<T>;
type Scopes = Partial<Record<string, string>>;
const kinds = {
  post: "Post",
  decision: "Decision",
  observation: "Observation",
  convention: "Convention",
  question: "Question",
};
type Kind = keyof typeof kinds;
interface Note {
  id: string;
  revision: number;
  cursor: number;
  kind: Kind;
  retired: boolean;
  author: { session_id?: string; node: string; label: string };
  at_ms: number;
  body: string;
  reason: string;
  evidence: string;
  reply_to?: string;
  references: string[];
}
interface Page {
  items: Note[];
  cursor: number;
  more: boolean;
  scope: string;
}
interface Edit {
  request_id: string;
  body: string;
  kind: Kind;
  evidence: string;
  original?: Note;
  reply?: Note;
  reason: string;
  retired: boolean;
}

export function SharedNotes({
  focused,
  session,
  group,
  scopes,
  home,
  request,
}: {
  session: SessionSummary;
  group: Group;
  focused?: boolean;
  scopes: Scopes;
  home?: Scopes;
  request: Request;
}) {
  const { machines } = useWork();
  const [open, setOpen] = useState(!!focused);
  const [scope, choose] = useState<Scope>(focused ? "agent" : "task");
  const labels: Record<Scope, string> = {
    task: "Task",
    project: "Project · " + group.task.project,
    personal: "Personal · " + session.owner_name,
    agent:
      "Agent · " + (machines.get(session.owner_node)?.agent_names?.[session.session_id] || session.title),
  };
  const { transport } = useStore();
  const owner = group.task.project_node;
  const id = group.task.project_id;
  const remote = !!(owner && id && owner !== group.root.owner_node);
  const keys = {
    task: home?.task,
    project: remote ? "project:" + id : home?.project,
    personal: scopes.personal,
    agent: scopes.agent,
  };
  const selected = keys[scope] ? scope : "task";
  const crossHost = remote && selected === "project" && owner;
  const target = crossHost
    ? { ...group.root, owner_node: crossHost, owner_name: machines.get(crossHost)?.name || "Project host" }
    : selected === "task" || selected === "project"
      ? group.root
      : session;
  const requestProject = React.useCallback<Request>(
    (_, command) =>
      transport.work(owner!, { op: "project_notes", project_id: id, operation: command.operation }),
    [transport, owner, id]
  );
  const key = keys[selected];
  return (
    <details
      open={focused || undefined}
      className="team-fold"
      onToggle={(e) => {
        const el = e.currentTarget;
        setOpen(el.open);
        if (el.open) requestAnimationFrame(() => el.scrollIntoView({ block: "nearest" }));
      }}
    >
      <summary>
        <MessagesSquare size={15} />
        Shared notes
        <span />
        <ChevronRight size={15} />
      </summary>
      {open && (
        <div className="team-stack">
          <select
            aria-label="Notes for"
            className="w-input"
            value={selected}
            onChange={(e) => choose(e.target.value as Scope)}
          >
            {(Object.keys(keys) as Scope[]).map(
              (scope) =>
                (scope === "task" || keys[scope]) && (
                  <option key={scope} value={scope}>
                    {labels[scope]}
                  </option>
                )
            )}
          </select>
          {key && !(selected === "task" && group.missingOwner) ? (
            <Board
              key={target.owner_node + ":" + key}
              home={target}
              scope={selected}
              board={key}
              request={crossHost ? requestProject : request}
            />
          ) : (
            <p className="w-muted">Reconnect the task’s original host to open its notes.</p>
          )}
        </div>
      )}
    </details>
  );
}

function restore(key: string): Edit | null {
  try {
    return JSON.parse(tabState.getItem(key) || "null");
  } catch {
    return null;
  }
}

function Board({
  home,
  scope,
  board,
  request,
}: {
  home: SessionSummary;
  scope: Scope;
  board: string;
  request: Request;
}) {
  const { readOnly, machines } = useWork();
  const { sessions, closeWorkbench, selectSession } = useStore();
  const write = !readOnly(home.owner_node) && machines.get(home.owner_node)?.access?.prompt !== false;
  const key = "wisp.notes." + home.owner_node + "." + board;
  const [draft, setDraft] = useState<Edit | null>(() => restore(key));
  const [page, setPage] = useState<Page>();
  const [history, setHistory] = useState<Note>();
  const [query, setQuery] = useState("");
  const [retired, showRetired] = useState(false);
  const [tick, setTick] = useState(0);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState<Note>();
  const [success, setSuccess] = useState("");
  const [before, setBefore] = useState<number>();
  const editor = useRef<HTMLTextAreaElement>(null);
  const add = useRef<HTMLButtonElement>(null);
  const nextFocus = useRef<"editor" | "add" | null>(null);
  // Restore focus in the same commit as the form change. A delayed
  // callback can steal the next key from the newly selected control.
  useLayoutEffect(() => {
    if (nextFocus.current === "editor") editor.current?.focus();
    if (nextFocus.current === "add") add.current?.focus();
    nextFocus.current = null;
  }, [draft]);
  const current = useRef(home);
  current.current = home;
  function edit(next: Edit | null) {
    if (!next) setConflict(undefined);
    if (next) tabState.setItem(key, JSON.stringify(next));
    else tabState.removeItem(key);
    setDraft(next);
  }
  function begin(original?: Note, reply?: Note) {
    nextFocus.current = "editor";
    setError("");
    setSuccess("");
    edit({
      request_id: uniqueId(),
      body: original?.body || "",
      kind: original?.kind || "post",
      evidence: original?.evidence || "",
      reason: "",
      original,
      reply,
      retired: false,
    });
  }
  function reset() {
    setHistory(undefined);
    setBefore(undefined);
    setQuery("");
    setTick((n) => n + 1);
  }
  useEffect(() => {
    let disposed = false;
    setLoading(true);
    const timer = window.setTimeout(
      () => {
        const operation = {
          action: "read",
          query: history ? "" : query.trim(),
          history: history?.id,
          before,
          limit: 10,
          include_retired: retired,
        };
        void request<Page>(current.current, { action: "records", scope, operation })
          .then((result) => {
            if (disposed) return;
            if (result.scope !== board) throw new Error("The collection changed. Reopen Shared notes.");
            setPage((prev) =>
              before && prev ? { ...result, items: [...prev.items, ...result.items] } : result
            );
          })
          .catch((e) => {
            if (!disposed) setError(e.message);
          })
          .finally(() => {
            if (!disposed) setLoading(false);
          });
      },
      query ? 180 : 0
    );
    return () => {
      disposed = true;
      window.clearTimeout(timer);
    };
  }, [scope, board, request, history?.id, query, tick, retired, before, home.generation]);
  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!write || !draft || saving) return;
    setSaving(true);
    setError("");
    setSuccess("");
    const { original, reply, ...fields } = draft;
    const operation = {
      ...fields,
      action: "write",
      expected_scope: board,
      id: original?.id,
      expected: original?.revision,
      references: original?.references || [],
      reply_to: original?.reply_to || reply?.id,
    };
    try {
      await request(current.current, { action: "records", scope, operation });
      if (restore(key)?.request_id === draft.request_id) tabState.removeItem(key);
      nextFocus.current = "add";
      setDraft(null);
      reset();
      setSuccess(draft.retired ? "Entry retired." : original ? "Revision saved." : "Posted.");
    } catch (err) {
      setError((err as Error).message + " Your draft is still here.");
      if (original) {
        const latest = await request<Page>(current.current, {
          action: "records",
          scope,
          operation: { action: "read", history: original.id, limit: 1 },
        }).catch(() => undefined);
        const item = latest?.items[0];
        if (latest?.scope === board && item && item.revision > original.revision) setConflict(item);
      }
    } finally {
      setSaving(false);
    }
  }
  function author(row: Note) {
    const sid = row.author.session_id;
    const text =
      row.author.label + " · " + (machines.get(row.author.node)?.name || row.author.node.slice(0, 9));
    return sid && sessions.has(sid) ? (
      <button
        className="team-link"
        onClick={() => {
          closeWorkbench();
          void selectSession(sid);
        }}
      >
        {text}
      </button>
    ) : (
      <span>{text}</span>
    );
  }
  function change(fields: Partial<Edit>) {
    if (draft) edit({ ...draft, ...fields, request_id: uniqueId() });
  }
  return (
    <>
      <div className="team-line">
        {history ? (
          <button className="team-link" onClick={reset}>
            Back to current notes
          </button>
        ) : (
          <label className="note-search">
            <Search size={14} />
            <input
              type="search"
              aria-label="Search notes"
              className="w-input"
              placeholder="Search"
              value={query}
              onChange={(e) => {
                setBefore(undefined);
                setQuery(e.target.value);
                setSuccess("");
              }}
            />
          </label>
        )}
        <button
          aria-label="Refresh notes"
          className="w-btn w-btn-sm"
          disabled={loading}
          onClick={() => {
            setBefore(undefined);
            setError("");
            setTick((n) => n + 1);
          }}
        >
          <RefreshCw size={14} />
        </button>
        {write && !draft && !history && (
          <button className="w-btn w-btn-sm" ref={add} onClick={() => begin()}>
            <Plus size={14} />
            Add note
          </button>
        )}
      </div>
      {!history && (
        <label className="w-work-check">
          <input
            type="checkbox"
            checked={retired}
            onChange={(e) => {
              setBefore(undefined);
              showRetired(e.target.checked);
            }}
          />
          Include retired entries
        </label>
      )}
      {draft && write && (
        <form className="team-stack note-edit" onSubmit={save}>
          {conflict && (
            <div className="team-stack">
              <strong>
                Latest · v{conflict.revision} · {conflict.author.label}
              </strong>
              <blockquote>{conflict.body}</blockquote>
              {conflict.evidence && <p>{conflict.evidence}</p>}
              <p className="w-muted">
                {conflict.retired ? "Retired · " : ""}
                {conflict.reason}
              </p>
              <button
                type="button"
                className="w-btn"
                onClick={() => {
                  nextFocus.current = "editor";
                  change({ original: conflict, retired: false });
                  setConflict(undefined);
                  setError("");
                }}
              >
                Keep my draft and revise v{conflict.revision}
              </button>
            </div>
          )}
          {draft.original ? (
            <strong>
              {draft.original.retired ? "Restore" : "Correct"} {kinds[draft.kind].toLowerCase()} · v
              {draft.original.revision}
            </strong>
          ) : draft.reply ? (
            <blockquote>
              Reply to {draft.reply.author.label} · {draft.reply.body.slice(0, 120)}
            </blockquote>
          ) : (
            <select
              className="w-input"
              aria-label="Note type"
              disabled={saving}
              value={draft.kind}
              onChange={(e) => change({ kind: e.target.value as Kind })}
            >
              {Object.entries(kinds).map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </select>
          )}
          <textarea
            className="w-input"
            ref={editor}
            aria-label="Note text"
            placeholder="What should others know?"
            required
            rows={3}
            disabled={saving || draft.retired}
            value={draft.body}
            onChange={(e) => change({ body: e.target.value })}
          />
          {draft.kind !== "post" && (
            <input
              aria-label="Supporting evidence"
              placeholder="Evidence or source (optional)"
              className="w-input"
              disabled={saving || draft.retired}
              value={draft.evidence}
              onChange={(e) => change({ evidence: e.target.value })}
            />
          )}
          {draft.original && (
            <>
              {!draft.original.retired && (
                <label className="w-work-check">
                  <input
                    type="checkbox"
                    disabled={saving}
                    checked={draft.retired}
                    onChange={(e) => change({ retired: e.target.checked })}
                  />
                  Retire this entry
                </label>
              )}
              <label>
                Reason for this change
                <input
                  className="w-input"
                  value={draft.reason}
                  required
                  disabled={saving}
                  onChange={(e) => change({ reason: e.target.value })}
                />
              </label>
            </>
          )}
          <p className="w-muted">
            Shared with agents in this scope on {home.owner_name}. Posting won’t start a turn.
          </p>
          <div className="team-line">
            <button
              type="button"
              className="w-btn"
              disabled={saving}
              onClick={() => {
                nextFocus.current = "add";
                edit(null);
                setError("");
              }}
            >
              Cancel
            </button>
            <button
              className="w-btn w-btn-primary"
              disabled={
                saving || !!conflict || !draft.body.trim() || (!!draft.original && !draft.reason.trim())
              }
            >
              {saving
                ? "Saving…"
                : draft.retired
                  ? "Retire entry"
                  : draft.original
                    ? "Save revision"
                    : draft.reply
                      ? "Post reply"
                      : "Post note"}
            </button>
          </div>
        </form>
      )}
      {error && <p role="alert">{error}</p>}
      <span className="w-muted" role="status">
        {loading ? "Reading notes…" : success}
      </span>
      {!loading && !error && !page?.items.length && (
        <p className="w-muted">
          {query ? "No matching notes." : "No notes here yet. Share a question, decision or finding."}
        </p>
      )}
      {page?.items.map((row) => (
        <article key={row.cursor} className="team-note">
          <header>
            <strong>
              {kinds[row.kind]}
              {row.retired ? " · Retired" : ""}
              {history ? " · v" + row.revision : ""}
            </strong>
            <time
              className="w-muted"
              title={new Date(row.at_ms).toLocaleString()}
              dateTime={new Date(row.at_ms).toISOString()}
            >
              {new Date(row.at_ms).toLocaleDateString(undefined, { month: "short", day: "numeric" })}
            </time>
          </header>
          <div className="team-route">{author(row)}</div>
          {row.reply_to && (
            <blockquote>
              {page.items.find((n) => n.id === row.reply_to)?.body.slice(0, 150) ||
                "Reply to an earlier entry"}
            </blockquote>
          )}
          <p>{row.body}</p>
          {row.evidence && <p className="w-muted">{row.evidence}</p>}
          {row.reason && <p className="w-muted">Change · {row.reason}</p>}
          {row.references.map(
            (id) =>
              sessions.has(id) && (
                <button
                  key={id}
                  className="team-link"
                  onClick={() => {
                    closeWorkbench();
                    void selectSession(id);
                  }}
                >
                  @{sessions.get(id)?.title}
                </button>
              )
          )}
          {!history && (
            <div className="team-line">
              {!draft && write && !row.retired && (
                <button className="team-link" onClick={() => begin(undefined, row)}>
                  Reply
                </button>
              )}
              {!draft && write && (
                <button className="team-link" onClick={() => begin(row)}>
                  {row.retired ? "Restore" : "Correct"}
                </button>
              )}
              {row.revision > 1 && (
                <button
                  className="team-link"
                  onClick={() => {
                    setBefore(undefined);
                    setHistory(row);
                    setPage(undefined);
                    setSuccess("");
                  }}
                >
                  <History size={13} />
                  {row.revision} revisions
                </button>
              )}
            </div>
          )}
        </article>
      ))}
      {page?.more && (
        <button className="w-btn" disabled={loading} onClick={() => setBefore(page.cursor)}>
          Show older entries
        </button>
      )}
    </>
  );
}

export function AssignmentNotes({ session, id }: { session: SessionSummary; id: string }) {
  const { transport } = useStore();
  const request = React.useCallback<Request>(
    (s, command) =>
      transport.work(s.owner_node, {
        op: "team",
        session_id: s.session_id,
        generation: s.generation,
        command: { action: "assignment_records", assignment_id: id, operation: command.operation },
      }),
    [id, transport]
  );
  return (
    <div className="team-stack">
      <p className="w-muted">Shared with this assignment’s requester and worker.</p>
      <Board home={session} scope="task" board={"assignment:" + id} request={request} />
    </div>
  );
}
