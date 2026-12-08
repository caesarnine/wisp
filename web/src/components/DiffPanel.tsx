import React, { useEffect, useMemo, useRef, useState } from "react";
import { api, formatBytes, formatWorkspaceTail } from "../api";
import { useStore } from "../store";
import {
  buildSplitRows,
  detectLangFromPath,
  highlightCodeLine,
  parseUnifiedDiff,
  renderPairedWordDiffHtml,
  type DiffLine,
} from "../utils/highlight";
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Columns2,
  FileDiff,
  GitCommitHorizontal,
  GitPullRequest,
  MessageSquare,
  Plus,
  RefreshCw,
  RotateCcw,
  Sparkles,
  WrapText,
  X,
} from "./Icons";

const AUTO_COLLAPSE_THRESHOLD = 10;
const INITIAL_EXPANDED_FILES = 8;

function splitFilePath(path: string): { dir: string; base: string } {
  const idx = path.lastIndexOf("/");
  if (idx === -1) return { dir: "", base: path };
  return { dir: path.slice(0, idx + 1), base: path.slice(idx + 1) };
}

function statusTag(st: string): { letter: string; color: string } {
  switch (st) {
    case "added":
      return { letter: "A", color: "var(--w-green)" };
    case "deleted":
      return { letter: "D", color: "var(--w-red)" };
    case "renamed":
      return { letter: "R", color: "var(--w-blue)" };
    case "untracked":
      return { letter: "?", color: "var(--w-amber)" };
    default:
      return { letter: "M", color: "var(--w-amber)" };
  }
}

export function DiffPanel({ mobile = false }: { mobile?: boolean }) {
  const {
    activeSession,
    diffBySession,
    diffLoading,
    diffScope,
    setDiffScope,
    diffViewMode,
    setDiffViewMode,
    diffWrap,
    setDiffWrap,
    diffReviewedFiles,
    toggleFileReviewed,
    diffFocusFile,
    setDiffFocusFile,
    refreshDiff,
    addComposerComment,
    setSessionDraft,
    setActiveModal,
    showToast,
  } = useStore();

  const [collapsedFiles, setCollapsedFiles] = useState<Set<string>>(() => new Set());
  const [filesMenuOpen, setFilesMenuOpen] = useState(false);
  const [activeComment, setActiveComment] = useState<{
    file: string;
    line: number;
    side: "old" | "new";
    snippet: string;
  } | null>(null);
  const [commentNote, setCommentNote] = useState("");
  const [confirmRevertFile, setConfirmRevertFile] = useState<string | null>(null);
  const [commitMsg, setCommitMsg] = useState("");
  const [commitSelectedFile, setCommitSelectedFile] = useState<string | null>(null);
  const [committing, setCommitting] = useState(false);
  const [pushing, setPushing] = useState(false);
  const [pullOpen, setPullOpen] = useState(false);
  const [pullTarget, setPullTarget] = useState("");
  const [pulling, setPulling] = useState(false);

  const fileCardRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const filesMenuRef = useRef<HTMLDivElement | null>(null);
  const autoCollapseKeyRef = useRef<string>("");

  const sid = activeSession?.session_id || "";
  const data = diffBySession.get(sid) || null;
  const parsedFiles = useMemo(() => parseUnifiedDiff(data?.diff || ""), [data?.diff]);

  // Auto-collapse files beyond the first 8 on large diffs (>10 files) for snappy rendering
  useEffect(() => {
    const fileList = data?.files || [];
    if (!sid || fileList.length === 0) return;
    const key = `${sid}:${diffScope}:${fileList.length}`;
    if (autoCollapseKeyRef.current === key) return;
    autoCollapseKeyRef.current = key;
    if (fileList.length > AUTO_COLLAPSE_THRESHOLD) {
      setCollapsedFiles(new Set(fileList.slice(INITIAL_EXPANDED_FILES).map((f) => f.path)));
    } else {
      setCollapsedFiles(new Set());
    }
  }, [sid, diffScope, data?.files]);

  const parsedByPath = useMemo(() => {
    const m = new Map<string, (typeof parsedFiles)[number]>();
    for (const f of parsedFiles) m.set(f.path, f);
    return m;
  }, [parsedFiles]);

  // Mobile defaults to wrapped unified
  const effectiveWrap = mobile ? diffWrap : diffWrap;
  const effectiveMode = mobile ? "unified" : diffViewMode;

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (filesMenuRef.current && !filesMenuRef.current.contains(e.target as Node)) {
        setFilesMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, []);

  // Scroll to focused file when clicked from timeline
  useEffect(() => {
    if (!diffFocusFile) return;
    setCollapsedFiles((prev) => {
      if (!prev.has(diffFocusFile)) return prev;
      const next = new Set(prev);
      next.delete(diffFocusFile);
      return next;
    });
    const el = fileCardRefs.current.get(diffFocusFile);
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "start" });
      setDiffFocusFile(null);
    }
  }, [diffFocusFile, setDiffFocusFile, data]);

  // Reload when scope switches
  useEffect(() => {
    if (sid) refreshDiff(sid, diffScope);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [diffScope, sid]);

  if (!activeSession) return null;

  const files = data?.files || [];
  const reviewedCount = files.filter((f) => diffReviewedFiles.has(`${sid}::${f.path}`)).length;
  const collapsedCount = files.filter((f) => collapsedFiles.has(f.path)).length;
  const allCollapsed = files.length > 0 && collapsedCount === files.length;
  const anyCollapsed = collapsedCount > 0;

  const toggleExpandAll = () => {
    if (anyCollapsed) {
      setCollapsedFiles(new Set());
    } else {
      setCollapsedFiles(new Set(files.map((f) => f.path)));
    }
  };

  const toggleCollapse = (path: string) => {
    setCollapsedFiles((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const jumpToFile = (path: string) => {
    setFilesMenuOpen(false);
    setCollapsedFiles((prev) => {
      const next = new Set(prev);
      next.delete(path);
      return next;
    });
    setCommitSelectedFile(path);
    const el = fileCardRefs.current.get(path);
    if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const submitComment = (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeComment || !commentNote.trim()) return;
    addComposerComment({
      file: activeComment.file,
      line: activeComment.line,
      side: activeComment.side,
      snippet: activeComment.snippet.slice(0, 100),
      note: commentNote.trim(),
    });
    setActiveComment(null);
    setCommentNote("");
  };

  const handleRevert = async (filePath: string) => {
    try {
      await api(`/api/sessions/${encodeURIComponent(sid)}/revert`, {
        method: "POST",
        body: JSON.stringify({ path: filePath }),
      });
      setConfirmRevertFile(null);
      showToast(`Reverted ${filePath}`);
      await refreshDiff(sid, diffScope);
    } catch (err) {
      showToast(`Revert failed: ${(err as Error).message}`);
    }
  };

  const handleCommit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!commitMsg.trim() || committing) return;
    setCommitting(true);
    try {
      const paths = commitSelectedFile ? [commitSelectedFile] : [];
      const res = await api<{ commit_hash: string; summary: string }>(
        `/api/sessions/${encodeURIComponent(sid)}/commit`,
        {
          method: "POST",
          body: JSON.stringify({ message: commitMsg.trim(), paths }),
        }
      );
      setCommitMsg("");
      setCommitSelectedFile(null);
      showToast(`Committed ${res.commit_hash.slice(0, 8)} — ${res.summary}`);
      await refreshDiff(sid, diffScope);
    } catch (err) {
      showToast(`Commit failed: ${(err as Error).message}`);
    } finally {
      setCommitting(false);
    }
  };

  const handlePush = async () => {
    if (pushing) return;
    setPushing(true);
    try {
      const res = await api<{ summary: string }>(`/api/sessions/${encodeURIComponent(sid)}/push`, {
        method: "POST",
      });
      showToast(res.summary || "Pushed branch");
      await refreshDiff(sid, diffScope);
    } catch (err) {
      showToast(`Push failed: ${(err as Error).message}`);
    } finally {
      setPushing(false);
    }
  };

  const handlePull = async (e: React.FormEvent) => {
    e.preventDefault();
    if (pulling) return;
    setPulling(true);
    try {
      const res = await api<{ files_changed: number; patch_bytes: number; applied_to: string }>(
        `/api/sessions/${encodeURIComponent(sid)}/pull-back`,
        {
          method: "POST",
          body: JSON.stringify({ target_path: pullTarget.trim() || null }),
        }
      );
      setPullOpen(false);
      showToast(
        `Pulled ${res.files_changed} file(s) (${formatBytes(res.patch_bytes)}) → ${formatWorkspaceTail(res.applied_to) || res.applied_to}`
      );
    } catch (err) {
      showToast(`Pull failed: ${(err as Error).message}`);
    } finally {
      setPulling(false);
    }
  };

  const handleReviewWithAgent = () => {
    const scopeLabel =
      diffScope === "branch"
        ? `the branch diff${data?.base_ref ? ` against ${data.base_ref}` : ""}`
        : "the uncommitted workspace changes";
    const list = files
      .slice(0, 12)
      .map((f) => `- ${f.path} (+${f.insertions} -${f.deletions})`)
      .join("\n");
    setSessionDraft(
      sid,
      `Please review ${scopeLabel} for bugs, edge cases, regressions, and missing tests.${list ? `\n\nChanged files:\n${list}` : ""}`
    );
    showToast("Review prompt loaded in composer");
  };

  const renderUnifiedLines = (filePath: string, lines: DiffLine[], lang: string | null) => {
    // Pair adjacent del/add blocks for intra-line LCS word diff
    const htmlByIndex = new Map<number, string>();
    let idx = 0;
    while (idx < lines.length) {
      if (lines[idx].type === "del") {
        const delStart = idx;
        while (idx < lines.length && lines[idx].type === "del") idx++;
        const addStart = idx;
        while (idx < lines.length && lines[idx].type === "add") idx++;
        const pairs = Math.min(addStart - delStart, idx - addStart);
        for (let p = 0; p < pairs; p++) {
          const res = renderPairedWordDiffHtml(lines[delStart + p].text, lines[addStart + p].text, lang);
          htmlByIndex.set(delStart + p, res.oldHtml);
          htmlByIndex.set(addStart + p, res.newHtml);
        }
      } else {
        idx++;
      }
    }

    return lines.map((ln, i) => {
      const lineNum = ln.newLine ?? ln.oldLine ?? i + 1;
      const side: "old" | "new" = ln.type === "del" ? "old" : "new";
      const commentKey = `${filePath}:${side}:${lineNum}`;
      const isCommenting =
        activeComment && `${activeComment.file}:${activeComment.side}:${activeComment.line}` === commentKey;
      const codeHtml = htmlByIndex.get(i) ?? highlightCodeLine(ln.text, lang);
      const rowCls = ln.type === "add" ? "w-diff-row-add" : ln.type === "del" ? "w-diff-row-del" : "";
      const accentBorder =
        ln.type === "add"
          ? "3px solid var(--w-green)"
          : ln.type === "del"
            ? "3px solid var(--w-red)"
            : "3px solid transparent";

      return (
        <React.Fragment key={i}>
          <div
            onClick={
              mobile
                ? () => setActiveComment({ file: filePath, line: lineNum, side, snippet: ln.text })
                : undefined
            }
            className={`group flex items-stretch text-[12px] w-mono leading-[1.52] ${rowCls} ${
              mobile ? "cursor-pointer" : ""
            }`}
            style={{ borderLeft: mobile ? accentBorder : undefined }}
          >
            {mobile ? (
              <span
                className="w-8 shrink-0 text-right pr-1.5 select-none w-muted text-[10.5px] opacity-60 border-r mr-1.5"
                style={{ borderColor: "var(--w-border)" }}
              >
                {ln.newLine ?? ln.oldLine ?? ""}
              </span>
            ) : (
              <>
                <span className="w-9 shrink-0 text-right pr-1.5 select-none w-muted text-[11px] opacity-55">
                  {ln.oldLine ?? ""}
                </span>
                <span
                  className="w-9 shrink-0 text-right pr-2 select-none w-muted text-[11px] opacity-55 border-r"
                  style={{ borderColor: "var(--w-border)" }}
                >
                  {ln.newLine ?? ""}
                </span>
                <span
                  className="w-5 shrink-0 text-center select-none font-medium"
                  style={{
                    color:
                      ln.type === "add"
                        ? "var(--w-diff-add-ink)"
                        : ln.type === "del"
                          ? "var(--w-diff-del-ink)"
                          : "var(--w-muted)",
                  }}
                >
                  {ln.type === "add" ? "+" : ln.type === "del" ? "-" : " "}
                </span>
              </>
            )}
            <div
              className={`flex-1 min-w-0 pr-2 ${
                effectiveWrap ? "whitespace-pre-wrap break-words" : "whitespace-pre"
              }`}
              dangerouslySetInnerHTML={{ __html: codeHtml || "&nbsp;" }}
            />
            {!mobile && (
              <button
                type="button"
                onClick={() => setActiveComment({ file: filePath, line: lineNum, side, snippet: ln.text })}
                className="opacity-0 group-hover:opacity-100 focus:opacity-100 px-1.5 shrink-0 w-muted hover:text-[var(--w-accent-text)] transition-opacity"
                title={`Comment on line ${lineNum}`}
                aria-label={`Comment on line ${lineNum}`}
              >
                <Plus size={12} />
              </button>
            )}
          </div>

          {isCommenting && (
            <form
              onSubmit={submitComment}
              className="flex items-center gap-1.5 px-2.5 py-2 border-y"
              style={{ background: "var(--w-bg-panel)", borderColor: "var(--w-accent)" }}
            >
              <MessageSquare size={12} style={{ color: "var(--w-accent-text)", flexShrink: 0 }} />
              <input
                type="text"
                value={commentNote}
                onChange={(e) => setCommentNote(e.target.value)}
                placeholder={`Comment on ${filePath.split("/").pop()}:${lineNum}…`}
                className={`w-input h-7 flex-1 ${mobile ? "text-[16px]" : "text-xs"}`}
                autoFocus
              />
              <button type="submit" className="w-btn w-btn-primary w-btn-xs">
                Add
              </button>
              <button
                type="button"
                onClick={() => {
                  setActiveComment(null);
                  setCommentNote("");
                }}
                className="w-btn w-btn-ghost w-btn-xs px-1"
              >
                <X size={12} />
              </button>
            </form>
          )}
        </React.Fragment>
      );
    });
  };

  const renderSplitLines = (filePath: string, lines: DiffLine[], lang: string | null) => {
    const rows = buildSplitRows(lines);
    return rows.map((row, idx) => {
      const paired =
        row.left && row.right && row.left.type === "del" && row.right.type === "add"
          ? renderPairedWordDiffHtml(row.left.text, row.right.text, lang)
          : null;
      const leftHtml = row.left
        ? paired
          ? paired.oldHtml
          : highlightCodeLine(row.left.text, lang)
        : "";
      const rightHtml = row.right
        ? paired
          ? paired.newHtml
          : highlightCodeLine(row.right.text, lang)
        : "";

      return (
        <div
          key={idx}
          className="grid grid-cols-2 border-b text-[11.5px] w-mono leading-[1.5]"
          style={{ borderColor: "rgba(255,255,255,0.03)" }}
        >
          <div
            className={`flex min-w-0 border-r ${row.left?.type === "del" ? "w-diff-row-del" : ""}`}
            style={{ borderColor: "var(--w-border)" }}
          >
            <span className="w-8 shrink-0 text-right pr-1.5 select-none w-muted opacity-65">
              {row.left?.oldLine ?? ""}
            </span>
            <div
              className={`flex-1 min-w-0 px-1.5 ${
                effectiveWrap ? "whitespace-pre-wrap break-words" : "whitespace-pre overflow-x-auto"
              }`}
              dangerouslySetInnerHTML={{ __html: leftHtml || "&nbsp;" }}
            />
          </div>
          <div className={`group flex min-w-0 ${row.right?.type === "add" ? "w-diff-row-add" : ""}`}>
            <span className="w-8 shrink-0 text-right pr-1.5 select-none w-muted opacity-65">
              {row.right?.newLine ?? ""}
            </span>
            <div
              className={`flex-1 min-w-0 px-1.5 ${
                effectiveWrap ? "whitespace-pre-wrap break-words" : "whitespace-pre overflow-x-auto"
              }`}
              dangerouslySetInnerHTML={{ __html: rightHtml || "&nbsp;" }}
            />
            {row.right && (
              <button
                type="button"
                onClick={() =>
                  setActiveComment({
                    file: filePath,
                    line: row.right!.newLine ?? idx + 1,
                    side: "new",
                    snippet: row.right!.text,
                  })
                }
                className="opacity-0 group-hover:opacity-100 px-1 w-muted hover:text-[var(--w-accent-text)]"
                title="Add inline comment"
              >
                <Plus size={11} />
              </button>
            )}
          </div>
        </div>
      );
    });
  };

  return (
    <div className="flex flex-col flex-1 min-h-0">
      {/* Single Slim Diff Toolbar */}
      <div
        className="flex items-center justify-between gap-1.5 px-2.5 py-1.5 border-b shrink-0 flex-wrap"
        style={{ borderColor: "var(--w-border)", background: "var(--w-bg-elev)" }}
      >
        <div className="flex items-center gap-1.5 flex-wrap">
          {/* Changes | Branch scope */}
          <div className="inline-flex w-segment rounded-md text-[11.5px]">
            <button
              type="button"
              onClick={() => setDiffScope("working")}
              data-active={diffScope === "working"}
              className="w-segment-item px-2 py-0.5 rounded-[4px]"
            >
              Changes
            </button>
            <button
              type="button"
              onClick={() => setDiffScope("branch")}
              data-active={diffScope === "branch"}
              className="w-segment-item px-2 py-0.5 rounded-[4px]"
            >
              Branch
            </button>
          </div>

          {/* Files jump dropdown (scales to 20+ files cleanly) */}
          {files.length > 0 && (
            <div className="relative" ref={filesMenuRef}>
              <button
                type="button"
                onClick={() => setFilesMenuOpen((o) => !o)}
                className="w-btn w-btn-xs"
              >
                <span>Files ({files.length})</span>
                <ChevronDown size={11} />
              </button>
              {filesMenuOpen && (
                <div
                  className="absolute left-0 mt-1 w-72 max-h-72 overflow-y-auto rounded-lg border p-1 z-40"
                  style={{
                    background: "var(--w-bg-panel)",
                    borderColor: "var(--w-border-strong)",
                    boxShadow: "var(--w-shadow)",
                  }}
                >
                  {files.map((f) => {
                    const st = statusTag(f.status);
                    const rev = diffReviewedFiles.has(`${sid}::${f.path}`);
                    return (
                      <button
                        key={f.path}
                        type="button"
                        onClick={() => jumpToFile(f.path)}
                        className="flex items-center justify-between gap-2 w-full px-2 py-1.5 rounded text-xs hover:bg-[var(--w-bg-hover)] text-left"
                      >
                        <span className="flex items-center gap-1.5 min-w-0">
                          <span className="w-mono font-semibold text-[11px]" style={{ color: st.color }}>
                            {st.letter}
                          </span>
                          <span className="w-mono truncate">{f.path}</span>
                        </span>
                        <span className="flex items-center gap-1.5 shrink-0 text-[11px] w-mono">
                          {rev && <Check size={11} style={{ color: "var(--w-green)" }} />}
                          <span style={{ color: "var(--w-green)" }}>+{f.insertions}</span>
                          <span style={{ color: "var(--w-red)" }}>-{f.deletions}</span>
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {files.length > 1 && (
            <button
              type="button"
              onClick={toggleExpandAll}
              className="w-btn w-btn-ghost w-btn-xs gap-1"
              title={anyCollapsed ? `Expand all ${files.length} files` : "Collapse all files"}
            >
              {anyCollapsed ? <ChevronsUpDown size={11} /> : <ChevronsDownUp size={11} />}
              <span>
                {anyCollapsed
                  ? mobile
                    ? "Expand all"
                    : `Expand all (${files.length})`
                  : allCollapsed
                    ? "Expand all"
                    : "Collapse all"}
              </span>
            </button>
          )}

          {files.length > 0 && (
            <span className="text-[11px] w-mono w-muted hidden sm:inline">
              {reviewedCount}/{files.length} ✓
            </span>
          )}
        </div>

        <div className="flex items-center gap-1">
          {!mobile && (
            <button
              type="button"
              onClick={() => setDiffViewMode(diffViewMode === "unified" ? "split" : "unified")}
              className="w-btn w-btn-ghost w-btn-xs"
              style={{
                color: diffViewMode === "split" ? "var(--w-accent-text)" : "var(--w-muted)",
              }}
              title="Toggle split / unified diff"
            >
              <Columns2 size={12} />
              <span>{diffViewMode === "split" ? "Split" : "Unified"}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => setDiffWrap(!diffWrap)}
            className="w-btn w-btn-ghost w-btn-xs"
            style={{ color: diffWrap ? "var(--w-accent-text)" : "var(--w-muted)" }}
            title="Toggle line wrap"
          >
            <WrapText size={12} />
            {mobile && <span>{diffWrap ? "Wrap" : "Scroll"}</span>}
          </button>
          {mobile && (
            <button
              type="button"
              onClick={() => refreshDiff(sid, diffScope)}
              className="w-btn w-btn-ghost w-btn-xs px-1.5"
              disabled={diffLoading}
              title="Refresh diff"
              aria-label="Refresh diff"
            >
              <RefreshCw size={12} className={diffLoading ? "w-spin" : ""} />
            </button>
          )}
        </div>
      </div>

      {/* Scrollable File Diffs */}
      <div className="flex-1 overflow-y-auto p-2.5 space-y-2.5">
        {!data && diffLoading && (
          <div className="py-12 text-center text-xs w-muted">Loading git diff…</div>
        )}
        {data && !data.is_git && (
          <div className="py-12 text-center text-xs w-muted">
            Workspace is not a git repository.
          </div>
        )}
        {data && data.is_git && files.length === 0 && (
          <div className="py-12 text-center space-y-1.5">
            <FileDiff size={20} className="mx-auto w-muted opacity-60" />
            <div className="text-xs font-medium">Working tree clean</div>
            <div className="text-[11.5px] w-muted">
              {diffScope === "working"
                ? "No uncommitted edits yet. Switch to Branch to inspect committed changes."
                : `No diff against ${data.base_ref || "base branch"}.`}
            </div>
          </div>
        )}

        {files.map((file) => {
          const st = statusTag(file.status);
          const collapsed = collapsedFiles.has(file.path);
          const reviewed = diffReviewedFiles.has(`${sid}::${file.path}`);
          const parsed = parsedByPath.get(file.path);
          const lang = detectLangFromPath(file.path);
          const { dir, base } = splitFilePath(file.path);

          return (
            <div
              key={file.path}
              ref={(el) => {
                if (el) fileCardRefs.current.set(file.path, el);
                else fileCardRefs.current.delete(file.path);
              }}
              className="rounded-lg border overflow-hidden"
              style={{
                borderColor: reviewed ? "rgba(52, 211, 153, 0.28)" : "var(--w-border)",
                background: "var(--w-bg-input)",
              }}
            >
              {/* File header: SEPARATE Collapse chevron vs. Reviewed checkbox */}
              <div
                className={`flex items-center justify-between gap-2 px-2.5 py-1.5 text-xs ${collapsed ? "" : "border-b"}`}
                style={{ background: "var(--w-bg-elev)", borderColor: "var(--w-border)" }}
              >
                <div className="flex items-center gap-1.5 min-w-0 flex-1">
                  <button
                    type="button"
                    onClick={() => toggleCollapse(file.path)}
                    className="w-muted hover:text-[var(--w-text)] shrink-0 p-0.5"
                    aria-label={collapsed ? `Expand ${file.path}` : `Collapse ${file.path}`}
                  >
                    {collapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                  </button>
                  <span className="w-mono font-semibold text-[11px] shrink-0" style={{ color: st.color }}>
                    {st.letter}
                  </span>
                  <button
                    type="button"
                    onClick={() => toggleCollapse(file.path)}
                    className="w-mono text-[12px] truncate text-left hover:underline"
                    title={file.path}
                  >
                    {dir && <span className="w-muted">{dir}</span>}
                    <span className="font-medium w-text">{base}</span>
                  </button>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <span className="text-[11px] w-mono">
                    {file.insertions > 0 && <span style={{ color: "var(--w-green)" }}>+{file.insertions} </span>}
                    {file.deletions > 0 && <span style={{ color: "var(--w-red)" }}>-{file.deletions}</span>}
                  </span>

                  {/* Separate Reviewed checkmark */}
                  <button
                    type="button"
                    onClick={() => toggleFileReviewed(sid, file.path)}
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] border transition-colors"
                    style={{
                      background: reviewed ? "var(--w-green-soft)" : "transparent",
                      borderColor: reviewed ? "rgba(52,211,153,0.4)" : "var(--w-border)",
                      color: reviewed ? "var(--w-green)" : "var(--w-muted)",
                    }}
                    title="Mark file reviewed"
                  >
                    <Check size={10} />
                    {!mobile && <span>Viewed</span>}
                  </button>

                  {/* Two-step Revert */}
                  {diffScope === "working" &&
                    (confirmRevertFile === file.path ? (
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => handleRevert(file.path)}
                          className="w-btn w-btn-danger w-btn-xs"
                        >
                          Revert
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmRevertFile(null)}
                          className="w-btn w-btn-ghost w-btn-xs px-1"
                        >
                          <X size={11} />
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmRevertFile(file.path)}
                        className="w-muted hover:text-[var(--w-red)] p-0.5"
                        title={`Revert ${file.path}`}
                        aria-label={`Revert ${file.path}`}
                      >
                        <RotateCcw size={12} />
                      </button>
                    ))}
                </div>
              </div>

              {/* File hunks */}
              {!collapsed && (
                <div className={effectiveWrap ? "" : "overflow-x-auto"}>
                  {!parsed || parsed.hunks.length === 0 ? (
                    <div className="px-3 py-2 text-[11.5px] w-muted">
                      {parsed?.isBinary ? "Binary file changed" : "No textual diff hunks"}
                    </div>
                  ) : (
                    parsed.hunks.map((hunk, hIdx) => (
                      <div key={hIdx}>
                        <div
                          className={`px-3 py-1 text-[11px] w-mono ${hIdx === 0 ? "border-b" : "border-y"}`}
                          style={{
                            background: "var(--w-diff-hunk-bg)",
                            borderColor: "var(--w-border)",
                            color: "var(--w-diff-hunk-ink)",
                          }}
                        >
                          {hunk.header}
                        </div>
                        {effectiveMode === "split"
                          ? renderSplitLines(file.path, hunk.lines, lang)
                          : renderUnifiedLines(file.path, hunk.lines, lang)}
                      </div>
                    ))
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* Sticky Bottom Git Action Footer */}
      {data?.is_git && (
        <div
          className={`px-2.5 py-2 border-t space-y-2 shrink-0 ${mobile ? "safe-bottom" : ""}`}
          style={{ borderColor: "var(--w-border)", background: "var(--w-bg-elev)" }}
        >
          {files.length > 0 && diffScope === "working" && (
            <form onSubmit={handleCommit} className="flex items-center gap-1.5">
              <input
                type="text"
                value={commitMsg}
                onChange={(e) => setCommitMsg(e.target.value)}
                placeholder={
                  commitSelectedFile
                    ? `Commit ${commitSelectedFile.split("/").pop()}…`
                    : `Commit all ${files.length} changed files…`
                }
                className={`w-input h-7 flex-1 ${mobile ? "text-[16px]" : "text-xs"}`}
              />
              {commitSelectedFile && (
                <button
                  type="button"
                  onClick={() => setCommitSelectedFile(null)}
                  className="w-btn w-btn-ghost w-btn-xs"
                  title="Switch back to committing all files"
                >
                  All
                </button>
              )}
              <button
                type="submit"
                disabled={committing || !commitMsg.trim()}
                className="w-btn w-btn-primary w-btn-sm h-7"
              >
                <GitCommitHorizontal size={12} />
                <span>{committing ? "…" : "Commit"}</span>
              </button>
            </form>
          )}

          {pullOpen && (
            <form onSubmit={handlePull} className="flex items-center gap-1.5">
              <input
                type="text"
                value={pullTarget}
                onChange={(e) => setPullTarget(e.target.value)}
                placeholder="Target local path (blank = default)…"
                className={`w-input h-7 flex-1 w-mono ${mobile ? "text-[16px]" : "text-xs"}`}
              />
              <button type="submit" disabled={pulling} className="w-btn w-btn-primary w-btn-xs h-7">
                {pulling ? "Pulling…" : "Apply"}
              </button>
              <button type="button" onClick={() => setPullOpen(false)} className="w-btn w-btn-ghost w-btn-xs px-1">
                <X size={12} />
              </button>
            </form>
          )}

          <div className="flex items-center justify-between gap-1.5 flex-wrap">
            <div className="flex items-center gap-1.5 flex-wrap">
              <button
                type="button"
                onClick={handlePush}
                disabled={pushing}
                className="w-btn w-btn-xs"
                title="Push branch to origin"
              >
                <ArrowUp size={11} />
                <span>{pushing ? "Pushing…" : data.ahead > 0 ? `Push (${data.ahead})` : "Push"}</span>
              </button>
              <button
                type="button"
                onClick={() => setActiveModal({ kind: "pr", sessionId: sid })}
                className="w-btn w-btn-xs"
              >
                <GitPullRequest size={11} />
                <span>PR</span>
              </button>
              <button
                type="button"
                onClick={() => setPullOpen((v) => !v)}
                className="w-btn w-btn-xs"
                title="Pull diff back into local checkout"
              >
                <ArrowDown size={11} />
                <span>Pull</span>
              </button>
            </div>
            <button
              type="button"
              onClick={handleReviewWithAgent}
              className="w-btn w-btn-ghost w-btn-xs"
              style={{ color: "var(--w-text-secondary)" }}
            >
              <Sparkles size={11} className="w-muted" />
              <span>Review with Agent</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
