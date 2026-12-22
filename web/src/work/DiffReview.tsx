import { InlineDiscussion, DiscussionStatus, DiscussionButton, type Discussions } from "./Discussions";
import { reviewAnchors } from "./reviewAnchors";
import { feedback } from "./feedback";
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  Check,
  ChevronLeft,
  ChevronRight,
  Columns2,
  MessageSquare,
  Send,
  WrapText,
  X,
} from "lucide-react";
import { useStore } from "../store";
import type { InlineDiffComment } from "../types";
import {
  buildSplitRows,
  detectLangFromPath,
  highlightCodeLine,
  parseUnifiedDiff,
  type DiffLine,
} from "../utils/highlight";
import { useWork } from "./context";
import { AgentFeedback } from "./GitForms";
import { git, remember, stored, type ChangeFile, type Summary, type Patch } from "./delivery";
import { workspaceName, type Workspace } from "./model";
import { type DraftBuffer, uniqueId } from "./drafts";

function range(c: InlineDiffComment) {
  return (c.start && c.start !== c.line ? c.start + "–" : "") + c.line;
}
export function Feedback({
  ws,
  summary,
  buffer,
  close,
  threads,
}: {
  threads: Discussions;
  ws: Workspace;
  summary: Summary;
  buffer: DraftBuffer;
  close: () => void;
}) {
  const { current } = useWork();
  const { value } = buffer.snapshot();
  const outdated = (c: InlineDiffComment) =>
    !summary.files.some((f) => f.path === c.file && f.version === c.version);
  const label = workspaceName(ws, current?.workspaces);
  const body = feedback(
    [
      "Please address these review notes for " + label + " on " + ws.host + ".",
      (summary.branch || "Detached HEAD") +
        " · " +
        summary.scope +
        " changes" +
        (summary.scope === "branch" && summary.base ? " against " + summary.base : ""),
      ...value.comments.map(
        (c) =>
          "- " +
          c.file +
          ":" +
          range(c) +
          " (" +
          c.side +
          (outdated(c) ? ", older revision" : "") +
          ") " +
          c.note +
          (c.snippet ? "\n  " + c.snippet : "")
      ),
    ].join("\n"),
    [{ path: ws.path, head: summary.head, revision: summary.revision }]
  );
  return (
    <div className="git-form">
      <div className="file-tools">
        <button className="nav-icon" aria-label="Back to review" onClick={close}>
          <ArrowLeft size={17} />
        </button>
        <strong>Feedback · {value.comments.length}</strong>
      </div>
      <div className="w-work-body">
        {value.comments.length ? (
          <>
            {value.comments.map((c) => (
              <div key={c.id} className="git-note">
                <button
                  className="nav-icon"
                  aria-label={"Remove note on " + c.file + ":" + range(c)}
                  onClick={() => buffer.edit({ comments: value.comments.filter((item) => item.id !== c.id) })}
                >
                  <X size={16} />
                </button>
                <strong>
                  {c.file}:{range(c)}
                </strong>{" "}
                · {c.side}
                {outdated(c) && <p className="git-warning">File changed since this note</p>}
                <pre>{c.snippet}</pre>
                <p>{c.note}</p>
              </div>
            ))}
            <AgentFeedback
              ws={ws}
              extra={(agent) =>
                threads.canAsk(agent) &&
                !value.comments.some(outdated) && (
                  <div className="start-discussion">
                    <button
                      className="w-btn w-btn-primary"
                      disabled={threads.busy || !!threads.pending || !!buffer.snapshot().conflict}
                      onClick={() => threads.start(agent, summary, buffer)}
                    >
                      <MessageSquare size={15} /> Discuss with {agent.title}
                    </button>
                    <p className="task-sub">
                      Publishes the selected lines and notes here and sends one prompt to {agent.title} on{" "}
                      {agent.owner_name}. Agents with Wisp tools can reply inline.
                    </p>
                  </div>
                )
              }
              label="Prepare feedback"
              body={body}
              done={() => {
                buffer.edit({ comments: [] });
                close();
              }}
            />
            <DiscussionStatus d={threads} />
          </>
        ) : (
          <>
            <DiscussionButton d={threads} />
            <p className="task-sub">Select a line in a diff to write feedback.</p>
          </>
        )}
      </div>
    </div>
  );
}

type Anchor = Omit<InlineDiffComment, "id" | "note">;
function anchorOf(str: string): Anchor | undefined {
  try {
    const anchor = JSON.parse(str);
    if (anchor?.file && anchor?.line) return anchor;
  } catch {}
}
const Code = React.memo(function Code({ line, lang }: { line: DiffLine; lang: string | null }) {
  return line.text.length > 6000 ? (
    <code>{line.text}</code>
  ) : (
    <code dangerouslySetInnerHTML={{ __html: highlightCodeLine(line.text, lang) }} />
  );
});
const PAGE = 360;
export function DiffReview({
  threads,
  ws,
  summary,
  file,
  buffer,
  select,
  viewed,
  toggle,
  feedback,
  locked,
  reload,
  stage,
  discard,
}: {
  ws: Workspace;
  summary: Summary;
  threads: Discussions;
  file: ChangeFile;
  buffer: DraftBuffer;
  select: (path: string) => void;
  viewed: boolean;
  toggle: () => void;
  feedback: () => void;
  locked: boolean;
  reload: () => void;
  stage?: () => void;
  discard?: () => void;
}) {
  const { open } = useWork();
  const { transport, activeSession, diffWrap, setDiffWrap, diffViewMode, setDiffViewMode } = useStore();
  const { value, conflict } = buffer.snapshot();
  const { scope, base } = summary;
  const path = file.path;
  const key = "wisp.changes.read." + ws.id + "." + scope + "." + path;
  const [saved] = useState(() =>
    stored<{ version: string; offset?: number; start: number; top: number } | null>(key, null)
  );
  const [page, go] = useState(saved?.version === file.version ? saved.start : 0);
  const [patch, render] = useState<Patch>();
  const [error, fail] = useState("");
  const [loading, load] = useState(false);
  const request = useRef(0);
  const restoreTop = useRef(saved?.version === file.version ? saved.top : 0);
  const scroll = useRef<HTMLDivElement>(null);
  const [wide, resize] = useState(false);
  const anchor = anchorOf(value.title);
  const commenting = anchor?.file === path ? anchor : undefined;
  const lang = detectLangFromPath(path);
  const split = wide && diffViewMode === "split";
  const i = summary.files.indexOf(file);
  const previous = value.viewed[path] && !viewed;
  const restoreOffset = saved?.version === file.version ? saved.offset || 0 : 0;
  async function fetchPage(offset = 0, from = 0, top = 0) {
    const token = ++request.current;
    load(true);
    fail("");
    try {
      const result = await git<Patch>(transport, ws, {
        action: "patch",
        scope,
        base,
        path,
        version: file.version,
        offset,
      });
      if (request.current !== token) return;
      if (offset && !result.pages) {
        // Older hosts only emit consecutive chunks. Keep their append path.
        if (!patch) {
          void fetchPage();
          return;
        }
        render({ ...result, patch: patch.patch + result.patch });
      } else {
        restoreTop.current = top;
        restored.current = false;
        go(from);
        render(result);
      }
    } catch (err) {
      if (request.current === token) fail((err as Error).message);
    } finally {
      if (request.current === token) load(false);
    }
  }
  useEffect(() => {
    void fetchPage(restoreOffset, page, restoreTop.current);
    const observer = new ResizeObserver(([e]) => resize(e.contentRect.width >= 605));
    if (scroll.current) observer.observe(scroll.current);
    return () => {
      request.current++;
      observer.disconnect();
    };
  }, []);
  const section = patch?.pages?.findIndex((p) => p.offset === patch.offset) ?? 0;
  const cursor = section > 0 ? patch?.pages?.[section] : undefined;
  const rows = useMemo(() => {
    const result: Array<string | (DiffLine | null)[]> = [];
    for (const part of parseUnifiedDiff(patch?.patch || "", cursor))
      for (const h of part.hunks) {
        result.push(h.header);
        if (split) for (const pair of buildSplitRows(h.lines)) result.push([pair.left, pair.right]);
        else for (const line of h.lines) result.push([line]);
      }
    return result;
  }, [patch, split, cursor]);
  const anchored = useMemo(
    () => reviewAnchors(threads.items, path, scope, base, patch, rows),
    [threads.items, path, scope, base, patch, rows]
  );
  const start = Math.min(page, Math.max(0, Math.floor((rows.length - 1) / PAGE) * PAGE));
  const restored = useRef(false);
  function savePosition(top: number) {
    remember(key, { version: file.version, offset: patch?.offset || 0, start, top });
  }
  useLayoutEffect(() => {
    if (!patch || !scroll.current || restored.current) return;
    restored.current = true;
    scroll.current.scrollTop = restoreTop.current;
    savePosition(scroll.current.scrollTop);
  }, [patch, start]);
  function jump(to: number) {
    restoreTop.current = 0;
    restored.current = false;
    go(to);
  }
  const changeLine = (a: Anchor) => {
    if (locked || conflict) return;
    if (anchor && value.text.trim() && anchor.file !== path) {
      fail("Finish the pending comment on " + anchor.file + " before starting another.");
      return;
    }
    buffer.edit({ title: JSON.stringify(a) });
  };
  function cell(line: DiffLine | null, side: number) {
    if (!line) return <div className="patch-cell blank" key={side} />;
    const old = line.newLine === null || (split && side === 0);
    const num = (old ? line.oldLine : line.newLine)!;
    const which = old ? "old" : "new";
    const discussion = anchored.get(which + ":" + num);
    // Unified context lines represent both sides of the comparison.
    const previousSide = !split && line.type === "ctx" ? anchored.get("old:" + line.oldLine) : undefined;
    const active =
      commenting?.side === which && num >= (commenting.start || commenting.line) && num <= commenting.line;
    const notes = value.comments.filter((c) => c.file === path && c.side === which && c.line === num);
    return (
      <div
        key={side}
        className={"patch-cell " + line.type}
        data-active={active}
        onClick={(e) => {
          if (locked || window.getSelection()?.toString()) return;
          const start = e.shiftKey && commenting?.side === which ? commenting.line : num;
          changeLine({
            file: path,
            side: which,
            start: Math.min(start, num),
            line: Math.max(start, num),
            snippet: line.text.slice(0, 210),
            version: file.version,
          });
        }}
      >
        <button type="button" disabled={locked} aria-label={"Comment on " + which + " line " + num}>
          {!split ? (
            <>
              <span>{line.oldLine}</span>
              <span>{line.newLine}</span>
            </>
          ) : (
            <span>{num}</span>
          )}
          <span>{line.type === "add" ? "+" : line.type === "del" ? "−" : " "}</span>
        </button>
        <Code line={line} lang={lang} />
        {discussion && <InlineDiscussion d={threads} threads={discussion} version={file.version} />}
        {previousSide && <InlineDiscussion d={threads} threads={previousSide} version={file.version} />}
        {notes.map((n) => (
          <div key={n.id} className="inline-note">
            {n.version !== file.version ? "Older revision · " : ""}
            {n.note}
          </div>
        ))}
      </div>
    );
  }
  const invalid =
    !!commenting &&
    (commenting.version !== file.version ||
      !value.text.trim() ||
      !commenting.start ||
      commenting.start < 1 ||
      commenting.line < commenting.start ||
      !!conflict);
  const notes = value.comments.length;
  return (
    <div className="git-review">
      <div className="file-tools">
        <button type="button" className="nav-icon" onClick={() => select("")} aria-label="Back to changes">
          <ArrowLeft size={16} />
        </button>
        <select
          className="bench-chooser flex-1 min-w-0"
          aria-label="Changed file"
          value={path}
          onChange={(e) => select(e.target.value)}
        >
          {summary.files.map((f) => (
            <option key={f.path} value={f.path}>
              {f.path}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="nav-icon"
          aria-label="Previous change"
          disabled={!i}
          onClick={() => select(summary.files[i - 1].path)}
        >
          <ChevronLeft size={17} />
        </button>
        <button
          type="button"
          className="nav-icon"
          aria-label="Next change"
          disabled={i === summary.files.length - 1}
          onClick={() => select(summary.files[i + 1].path)}
        >
          <ChevronRight size={17} />
        </button>
      </div>
      <div className="review-state">
        <span className="truncate">
          {summary.files.length > 1 && i + 1 + " / " + summary.files.length + " · "}
          {previous ? "Changed since review" : file.status}
        </span>
        {patch?.pages && patch.pages.length > 1 && (
          <label className="diff-sections">
            <span aria-hidden>
              Part {section + 1} / {patch.pages.length}
            </span>
            <select
              aria-label="Diff section"
              value={patch.offset}
              disabled={loading}
              onChange={(e) => void fetchPage(Number(e.target.value))}
            >
              {patch.pages.map((p, k) => (
                <option value={p.offset} key={p.offset}>
                  {k + 1} / {patch.pages!.length}
                  {k > 0 ? " · −" + p.old + " +" + p.new : " · Start"}
                </option>
              ))}
            </select>
          </label>
        )}
        {wide && (
          <button
            className="nav-icon"
            aria-label="Split diff"
            aria-pressed={split}
            onClick={() => setDiffViewMode(split ? "unified" : "split")}
          >
            <Columns2 size={15} />
          </button>
        )}
        <button
          type="button"
          className="nav-icon"
          aria-pressed={diffWrap}
          aria-label="Wrap diff"
          onClick={() => setDiffWrap(!diffWrap)}
        >
          <WrapText size={16} />
        </button>
        {!locked && (
          <button
            type="button"
            className="w-btn w-btn-ghost"
            aria-pressed={viewed}
            aria-label="Viewed"
            disabled={!!error || !patch || loading || !!conflict}
            onClick={toggle}
          >
            <Check size={15} />
            Viewed
          </button>
        )}
      </div>
      {error && (
        <div role="alert" className="git-notice">
          {error}{" "}
          <button
            className="w-btn"
            onClick={() => {
              fail("");
              reload();
              void fetchPage();
            }}
          >
            Refresh
          </button>
        </div>
      )}
      <div
        className={"patch-lines w-mono" + (diffWrap ? " wrap" : "") + (split ? " split" : "")}
        ref={scroll}
        tabIndex={0}
        aria-label="File diff"
        role="region"
        aria-busy={loading}
        onScroll={(e) => {
          if (restored.current) savePosition(e.currentTarget.scrollTop);
        }}
      >
        {start > 0 ? (
          <button className="w-btn load-conversation" onClick={() => jump(start - PAGE)}>
            Previous lines
          </button>
        ) : (
          section > 0 && (
            <button
              className="w-btn load-conversation"
              disabled={loading}
              onClick={() => void fetchPage(patch!.pages![section - 1].offset, Number.MAX_SAFE_INTEGER)}
            >
              Previous section
            </button>
          )
        )}
        {rows.slice(start, start + PAGE).map((row, index) =>
          typeof row === "string" ? (
            <div key={start + index} className="patch-hunk">
              {row}
            </div>
          ) : (
            <div key={start + index} className="patch-line">
              {row.map(cell)}
            </div>
          )
        )}
        {patch && !rows.length && (
          <p className="nav-empty">
            {file.binary
              ? "Binary file · " + file.bytes + " bytes"
              : file.status === "index only"
                ? "Changes are only in the index. Open Staged to inspect."
                : patch.patch || "No text changes"}
          </p>
        )}
        {patch?.patch.includes("\\ No newline at end of file") && (
          <p className="task-sub">No newline at end of file</p>
        )}
        {start + PAGE < rows.length ? (
          <button className="w-btn load-conversation" onClick={() => jump(start + PAGE)}>
            Next lines
          </button>
        ) : (
          patch?.next && (
            <button
              className="w-btn load-conversation"
              disabled={loading}
              onClick={() => void fetchPage(patch.next!)}
            >
              {patch.pages ? "Next section" : "Load more diff"}
            </button>
          )
        )}
        {loading && (
          <p role="status" className="nav-empty">
            Loading diff…
          </p>
        )}
      </div>
      {!locked &&
        (commenting ? (
          <div className="line-comment">
            <div className="inline-actions">
              <span>{commenting.side === "old" ? "Old" : "New"} lines</span>
              <input
                className="w-input"
                type="number"
                aria-label="Range start"
                min={1}
                max={commenting.line}
                value={commenting.start || ""}
                onChange={(e) => changeLine({ ...commenting, start: +e.target.value })}
              />
              –
              <input
                className="w-input"
                type="number"
                aria-label="Range end"
                min={commenting.start || 1}
                value={commenting.line || ""}
                onChange={(e) => changeLine({ ...commenting, line: +e.target.value })}
              />
              <button
                className="nav-icon"
                aria-label="Cancel comment"
                onClick={() => buffer.edit({ title: "", text: "" })}
              >
                <X size={15} />
              </button>
            </div>
            {commenting.version !== file.version && (
              <p role="alert">File changed. Select a line to reattach this draft.</p>
            )}
            <textarea
              className="w-input"
              aria-label="Line comment"
              placeholder="Leave a note…"
              value={value.text}
              rows={2}
              onChange={(e) => buffer.edit({ text: e.target.value })}
            />
            <button
              className="w-btn w-btn-primary"
              disabled={invalid}
              onClick={() =>
                buffer.edit({
                  comments: [...value.comments, { ...commenting, id: uniqueId(), note: value.text.trim() }],
                  text: "",
                  title: "",
                })
              }
            >
              Add note
            </button>
          </div>
        ) : (
          <div className="review-actions">
            <DiscussionButton d={threads} />
            {notes ? (
              <button className="w-btn" onClick={feedback}>
                <MessageSquare size={14} />
                Notes · {notes}
              </button>
            ) : (
              !threads.items.length && <span className="task-sub">Tap a line to comment</span>
            )}
            {activeSession && summary.scope === "working" && (
              <button
                className="nav-icon"
                title="Send this file"
                aria-label="Send this file"
                onClick={() =>
                  open({
                    kind: "continue",
                    id: ws.agents[0]?.session_id || activeSession.session_id,
                    workspace: ws.id,
                    file: file.path,
                    mode: "copy",
                  })
                }
              >
                <Send size={15} />
              </button>
            )}
            {discard && (
              <button className="w-btn w-btn-ghost" onClick={discard}>
                Discard…
              </button>
            )}
            {stage && (
              <button className="w-btn" onClick={stage}>
                {file.conflict
                  ? "Resolve…"
                  : file.staged && !file.unstaged
                    ? "Unstage"
                    : file.staged
                      ? "Partial…"
                      : "Stage"}
              </button>
            )}
          </div>
        ))}
    </div>
  );
}
