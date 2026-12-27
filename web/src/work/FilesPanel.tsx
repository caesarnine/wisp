import { useFiles } from "./useFiles";
import { tabState } from "../utils/storage";
import { useBackLayer } from "./back";
import { useDelivery } from "./delivery";
import { useAgentNotes } from "../work/DraftNotice";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  Copy,
  Edit3,
  FileText,
  FolderPlus,
  MessageSquarePlus,
  RefreshCw,
  Search,
  WrapText,
} from "lucide-react";
import { useStore } from "../store";
import { copyText } from "../api";
import { detectLangFromPath, highlightCodeLine } from "../utils/highlight";
import { useWork } from "./context";
import { fileReference, job, workspaceName, type Workspace } from "./model";

interface SourceFile {
  path: string;
  version: string;
  text: string;
  editable: boolean;
}
interface Edit {
  expected: string;
  text: string;
}
const pageSize = 400;
function stored<T>(key: string, fallback: T): T {
  try {
    return JSON.parse(tabState.getItem(key) || "null") ?? fallback;
  } catch {
    return fallback;
  }
}
function remember(key: string, value: unknown) {
  try {
    return tabState.setItem(key, JSON.stringify(value));
  } catch {
    return false;
  }
}

export function FilesPanel() {
  const { workspace, current, open, readOnly } = useWork();
  const id = workspace?.id;
  const [query, search] = useState("");
  const [refresh, reload] = useState(0);
  const [selection, select] = useState<{ id: string; file: string }>();
  const key = "wisp.file." + id;
  const file = id && selection?.id === id ? selection.file : stored(key, "");
  const { setWorkspace } = useWork();
  const { focus, reveal } = useDelivery();
  const [jump, requestLine] = useState<{ line: number; path: string; id: string }>();
  useLayoutEffect(() => {
    if (focus?.tab !== "files" || id !== focus.id) return;
    select({ id, file: focus.path });
    remember("wisp.file." + id, focus.path);
    requestLine({ line: focus.line || 1, path: focus.path, id });
    reveal();
  }, [focus, id, reveal]);
  const pick = (w: Workspace, path: string) => {
    remember("wisp.file." + w.id, path);
    setWorkspace(w);
    requestLine(undefined);
    select({ id: w.id, file: path });
    search("");
  };
  const targets = workspace && current ? (query.trim() ? current.workspaces : [workspace]) : [];
  const { rows: results, loading } = useFiles(file ? [] : targets, query, refresh);
  if (!workspace || !current)
    return (
      <div className="shell-empty">
        <strong>Browse the files you’re working on</strong>
        <p>Attach a folder or worktree to this task.</p>
        {current && !readOnly(current.root.owner_node) && (
          <button className="w-btn w-btn-primary" onClick={() => open({ kind: "attach" })}>
            <FolderPlus size={16} />
            Add workspace
          </button>
        )}
      </div>
    );
  if (file)
    return (
      <FileView
        key={key + "." + file}
        path={file}
        ws={workspace}
        jump={jump?.id === id && jump?.path === file ? jump : undefined}
        back={() => pick(workspace, "")}
      />
    );
  return (
    <div className="files-panel">
      <div className="file-tools">
        <label className="file-search">
          <Search size={16} />
          <input
            type="search"
            placeholder={current.workspaces.length > 1 ? "Find in all workspaces" : "Find files"}
            maxLength={240}
            aria-label="Find files"
            value={query}
            onChange={(e) => search(e.target.value)}
          />
        </label>
        <button className="nav-icon" aria-label="Refresh files" onClick={() => reload((v) => v + 1)}>
          <RefreshCw size={15} />
        </button>
      </div>
      <div className="file-results" aria-busy={loading}>
        {results.map((r) => (
          <section key={r.workspace.id}>
            <h3 className="w-work-heading">
              {workspaceName(r.workspace, current.workspaces)} · {r.workspace.host}
            </h3>
            {r.pending && (
              <p className="nav-empty" role="status">
                Looking for files…
              </p>
            )}
            {r.error && <p role="alert">{r.error}</p>}
            {!r.pending && !r.error && !r.files.length && (
              <p className="nav-empty">{query ? "No matching files" : "This folder is empty"}</p>
            )}
            {r.files.map((path) => (
              <button key={path} className="file-path" onClick={() => pick(r.workspace, path)}>
                <FileText size={15} />
                <span>{path}</span>
              </button>
            ))}
            {r.truncated && (
              <p className="task-sub">Showing the first {r.files.length} files. Refine your search for more.</p>
            )}
          </section>
        ))}
      </div>
    </div>
  );
}

// One exact replacement span, with a little unchanged context around it.
// Preserve whitespace and make a missing final newline apparent.
function EditPreview({ before, after }: { before: string; after: string }) {
  const a = before.split("\n"),
    b = after.split("\n");
  let start = 0,
    tail = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  while (tail < Math.min(a.length, b.length) - start && a[a.length - tail - 1] === b[b.length - tail - 1]) tail++;
  const mark = (prefix: string, lines: string[]) => lines.map((s) => prefix + " " + s).join("\n") + "\n";
  return (
    <div className="file-preview">
      <p className="task-sub">Replacement starting at line {start + 1}</p>
      <pre className="w-mono">
        {start > 0 && mark(" ", a.slice(Math.max(start - 2, 0), start))}
        {a.length - tail > start && <del>{mark("−", a.slice(start, a.length - tail))}</del>}
        {b.length - tail > start && <ins>{mark("+", b.slice(start, b.length - tail))}</ins>}
        {tail > 0 && mark(" ", a.slice(a.length - tail, a.length - tail + 2))}
      </pre>
      {!after.endsWith("\n") && <p className="task-sub">No newline at the end of the file</p>}
    </div>
  );
}

function FileView({
  path,
  ws,
  jump,
  back,
}: {
  path: string;
  ws: Workspace;
  jump?: { line: number };
  back: () => void;
}) {
  const { transport, showToast, closeWorkbench, selectSession, activeSession, setPaletteOpen } = useStore();
  const { current, readOnly, open } = useWork();
  const addNotes = useAgentNotes();
  const { reload } = useDelivery();
  const suffix = ws.id + "." + path;
  const key = "wisp.editor." + suffix;
  // A file called report.line or report.scroll must have its own draft.
  const lineKey = "wisp.editor-line." + suffix;
  const scrollKey = "wisp.editor-scroll." + suffix;
  const [source, load] = useState<SourceFile>();
  const [draft, edit] = useState<Edit | undefined>(() => stored(key, undefined));
  const currentEdit = useRef(draft);
  const [mode, view] = useState<"read" | "edit" | "preview">(draft ? "edit" : "read");
  const [confirm, discard] = useState(false);
  const [busy, saving] = useState(false);
  const [error, fail] = useState("");
  const [attempt, retry] = useState(0);
  const [line, focus] = useState(() => stored(lineKey, 1));
  const [lineInput, input] = useState(String(line));
  useBackLayer(true, () => {
    if (busy) return;
    if (confirm) discard(false);
    else if (mode === "preview") view("edit");
    else back();
  });
  const [wrap, toggle] = useState(() => stored("wisp.code.wrap", window.innerWidth < 768));
  const code = useRef<HTMLDivElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const request = (command: Record<string, unknown>) =>
    transport.work<SourceFile>(ws.node, { op: "file", checkout_id: ws.id, command: { path, ...command } });
  useEffect(() => {
    let active = true;
    fail("");
    request({ action: "read" })
      .then((f) => {
        if (active) {
          load(f);
          if (currentEdit.current?.text === f.text) reset();
        }
      })
      .catch((err) => {
        if (active) fail(err.message);
      });
    return () => {
      active = false;
    };
  }, [attempt, transport]);
  const lines = useMemo(() => source?.text.split(/\r?\n/) ?? [], [source]);
  const first = Math.floor((line - 1) / pageSize) * pageSize;
  const lang = detectLangFromPath(path);
  const visible = useMemo(
    () =>
      lines
        .slice(first, first + pageSize)
        .map((text) =>
          text.length > 1000 ? (
            text
          ) : (
            <span dangerouslySetInnerHTML={{ __html: highlightCodeLine(text, lang) || " " }} />
          )
        ),
    [lines, first, lang]
  );
  const go = (number: number) => {
    const value = Math.min(Math.max(Math.round(number) || 1, 1), lines.length || 1);
    focus(value);
    input(String(value));
    remember(lineKey, value);
    requestAnimationFrame(() =>
      code.current?.querySelector("[aria-current=true]")?.scrollIntoView({ block: "center" })
    );
  };
  const visited = useRef<typeof jump>(undefined);
  useLayoutEffect(() => {
    if (source && mode === "read" && code.current) {
      if (jump && visited.current !== jump) {
        visited.current = jump;
        go(jump.line);
        return;
      }
      if (line > lines.length) go(lines.length);
      else code.current.scrollTop = stored(scrollKey, 0);
    }
    if (mode === "edit" && editor.current && line > 1) {
      const offset = lines.slice(0, line - 1).join("\n").length + 1;
      editor.current.setSelectionRange(offset, offset);
      editor.current.scrollTop = Math.max(0, line - 4) * 22;
    }
  }, [source, mode, jump]);
  const change = (v: Edit) => {
    currentEdit.current = v;
    edit(v);
    if (!remember(key, v)) fail("Device storage unavailable. Copy your edit before reloading.");
  };
  function reset() {
    // A previous view may still be waiting for its save receipt when the
    // same checkout and file reopen. Retire only the version that view saw.
    const pending = stored<Edit | undefined>(key, undefined);
    if (pending && pending.expected === currentEdit.current?.expected && pending.text === currentEdit.current.text)
      tabState.removeItem(key);
    currentEdit.current = undefined;
    edit(undefined);
    discard(false);
    view("read");
    fail("");
  }
  const locked = readOnly(ws.node);
  const conflict = source && draft && source.version !== draft.expected;
  const save = async () => {
    if (!source || !draft || locked || conflict || busy) return;
    saving(true);
    try {
      const result = await request({ action: "save", ...draft });
      load({ ...source, text: draft.text, version: result.version });
      reset();
      showToast("Saved " + path + " on " + ws.host);
      void reload(ws, true);
    } catch (err) {
      void reload(ws, true);
      fail((err as Error).message + " Check the host before retrying.");
      try {
        const latest = await request({ action: "read" });
        if (latest.text === draft.text) {
          reset();
          showToast("Confirmed saved on " + ws.host);
        } else if (latest.version !== draft.expected) fail("");
        load(latest);
      } catch {
        /* keep the edit */
      }
    } finally {
      saving(false);
    }
  };
  const recipient =
    ws.agents.find((a) => a.session_id === activeSession?.session_id) || ws.agents.find((a) => !a.archived_at_ms);
  const reference = async () => {
    if (!recipient) {
      open({ kind: "delegate", id: ws.id, reference: path + ":" + line });
      return;
    }
    const ref = fileReference(ws, recipient, path, current?.workspaces, line);
    if (!(await addNotes(recipient.session_id, ref + " "))) return;
    void selectSession(recipient.session_id);
    closeWorkbench();
    if (recipient.session_id !== activeSession?.session_id)
      showToast("Added reference for " + job(recipient, current));
  };
  return (
    <div className="files-panel">
      <div className="file-tools">
        <button className="nav-icon" aria-label="Back to files" onClick={back}>
          <ArrowLeft size={17} />
        </button>
        <button
          className="flex-1 min-w-0 flex items-center gap-1 text-left w-mono"
          title={path + " · Find another file"}
          aria-label={"Find another file · " + path}
          onClick={() => setPaletteOpen("files")}
        >
          <span className="truncate">{path}</span>
          <Search size={13} className="shrink-0" />
        </button>
        {mode === "read" && source && (
          <>
            <button
              className="nav-icon"
              aria-label="Wrap lines"
              aria-pressed={wrap}
              onClick={() => {
                toggle(!wrap);
                remember("wisp.code.wrap", !wrap);
              }}
            >
              <WrapText size={16} />
            </button>
            <button
              className="nav-icon"
              aria-label="Copy file"
              onClick={() =>
                copyText(source.text)
                  .then((ok) => (ok ? showToast("Copied " + path) : fail("Select the text and copy it manually.")))
                  .catch(() => fail("Select the text and copy it manually."))
              }
            >
              <Copy size={15} />
            </button>
            {!locked && source.editable && (
              <button
                className="w-btn"
                onClick={() => {
                  change({ expected: source.version, text: source.text });
                  view("edit");
                }}
              >
                <Edit3 size={14} />
                Edit
              </button>
            )}
          </>
        )}
      </div>
      {error && (
        <p role="alert" className="file-warning">
          {error}{" "}
          <button className="w-btn" onClick={() => retry((v) => v + 1)}>
            Reload
          </button>
        </p>
      )}
      {!source && !error && (
        <p role="status" className="nav-empty">
          Opening file…
        </p>
      )}
      {source &&
        (mode === "read" || !draft ? (
          <>
            <div
              className={"code-lines w-mono" + (wrap ? " wrapped" : "")}
              ref={code}
              onScroll={(e) => remember(scrollKey, e.currentTarget.scrollTop)}
            >
              {first > 0 && (
                <button className="w-btn" onClick={() => go(first)}>
                  Earlier lines
                </button>
              )}
              {visible.map((html, i) => (
                <div key={first + i} aria-current={first + i + 1 === line}>
                  <button aria-label={"Line " + (first + i + 1)} onClick={() => go(first + i + 1)}>
                    {first + i + 1}
                  </button>
                  <code>{html}</code>
                </div>
              ))}
              {first + pageSize < lines.length && (
                <button className="w-btn" onClick={() => go(first + pageSize + 1)}>
                  More lines
                </button>
              )}
            </div>
            <form
              className="file-tools"
              onSubmit={(e) => {
                e.preventDefault();
                go(Number(lineInput));
              }}
            >
              <label>
                Line{" "}
                <input
                  className="w-input"
                  inputMode="numeric"
                  aria-label="Line number"
                  value={lineInput}
                  onChange={(e) => input(e.target.value)}
                  onFocus={(e) => e.target.select()}
                />
              </label>
              <button className="w-btn">Go</button>
              <span className="flex-1 task-sub">/ {lines.length}</span>
              {!locked && (
                <button
                  className="w-btn"
                  type="button"
                  onClick={reference}
                  title={recipient && job(recipient, current)}
                >
                  <MessageSquarePlus size={15} />
                  {recipient ? "Reference" : "Ask agent"}
                </button>
              )}
            </form>
          </>
        ) : (
          <>
            {conflict && (
              <div className="file-warning" role="alert">
                <strong>File changed on {ws.host}.</strong> Compare your draft with the latest file first.
                {mode === "preview" && (
                  <button className="w-btn" onClick={() => change({ ...draft, expected: source.version })}>
                    Use latest as base
                  </button>
                )}
              </div>
            )}
            {mode === "preview" ? (
              <EditPreview before={source.text} after={draft.text} />
            ) : (
              <textarea
                className="file-editor w-mono"
                aria-label="Edit file"
                value={draft.text}
                ref={editor}
                spellCheck={false}
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === "s") {
                    e.preventDefault();
                    view("preview");
                  }
                }}
                onChange={(e) => {
                  const crlf = source.text.includes("\r\n") && !source.text.replaceAll("\r\n", "").includes("\n");
                  change({ ...draft, text: crlf ? e.target.value.replaceAll("\n", "\r\n") : e.target.value });
                }}
              />
            )}
            <div className="file-tools">
              {confirm ? (
                <>
                  <span className="flex-1">Discard your edit?</span>
                  <button className="w-btn" onClick={() => discard(false)}>
                    Keep
                  </button>
                  <button className="w-btn w-btn-danger" onClick={reset}>
                    Discard
                  </button>
                </>
              ) : (
                <>
                  <button
                    className="w-btn w-btn-ghost"
                    disabled={busy}
                    onClick={() => (draft.text === source.text ? reset() : discard(true))}
                  >
                    Cancel
                  </button>
                  <span className="flex-1 task-sub truncate">
                    {workspaceName(ws, current?.workspaces)} · {ws.host}
                  </span>
                  {mode === "edit" ? (
                    <button
                      className="w-btn w-btn-primary"
                      disabled={draft.text === source.text}
                      onClick={() => view("preview")}
                    >
                      Review edit
                    </button>
                  ) : (
                    <>
                      <button className="w-btn" disabled={busy} onClick={() => view("edit")}>
                        Edit
                      </button>
                      <button
                        className="w-btn w-btn-primary"
                        disabled={!!conflict || busy || locked || !source.editable || draft.text === source.text}
                        onClick={save}
                      >
                        {busy ? "Saving…" : "Save file"}
                      </button>
                    </>
                  )}
                </>
              )}
            </div>
          </>
        ))}
    </div>
  );
}
