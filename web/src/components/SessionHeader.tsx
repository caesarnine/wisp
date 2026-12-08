import React, { useEffect, useMemo, useRef, useState } from "react";
import { copyText, driverShortTag, formatElapsed, formatRepoName, formatStateLabel } from "../api";
import { useStore } from "../store";
import { collectSessionPorts, extractNativeSubagents } from "../utils/inbox";
import {
  Archive,
  ArchiveRestore,
  ArrowLeft,
  ClipboardCopy,
  Code2,
  CornerDownRight,
  FileDiff,
  GitBranch,
  GitFork,
  Globe,
  MessageSquare,
  MoreHorizontal,
  PanelLeft,
  Pause,
  Pencil,
  Server,
  Share2,
  Square,
  Terminal,
  Trash2,
} from "./Icons";

export function SessionHeader() {
  const {
    info,
    activeSession,
    sessions,
    eventsBySession,
    diffBySession,
    tunnels,
    sidebarCollapsed,
    setSidebarCollapsed,
    workbenchOpen,
    workbenchTab,
    inspectTarget,
    toggleWorkbenchTab,
    openWorkbench,
    interruptSession,
    hibernateSession,
    archiveSession,
    deleteSession,
    openInEditor,
    selectSession,
    setActiveModal,
    showToast,
    nowMs,
  } = useStore();

  const [menuOpen, setMenuOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
        setConfirmDelete(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, []);

  if (!activeSession) return null;

  const isLocal = Boolean(info && activeSession.owner_node === info.node_id);
  const isRunning = activeSession.state === "running";
  const isArchived = Boolean(activeSession.archived_at_ms);
  const diff = diffBySession.get(activeSession.session_id);
  const events = eventsBySession.get(activeSession.session_id) || [];
  const ports = useMemo(
    () => collectSessionPorts(activeSession, events, tunnels),
    [activeSession, events, tunnels]
  );

  const fileCount = diff?.files?.length || 0;
  const branch = diff?.branch || null;
  const repoName = formatRepoName(
    activeSession.workspace_path,
    activeSession.repo_url,
    isLocal ? info?.cwd : null
  );

  const parentSession = activeSession.parent_session_id
    ? sessions.get(activeSession.parent_session_id) || null
    : null;

  const inspectLabel = useMemo(() => {
    if (!inspectTarget) return null;
    if (inspectTarget.kind === "linked") {
      return sessions.get(inspectTarget.sessionId)?.title || "Linked";
    }
    const subs = extractNativeSubagents(
      inspectTarget.parentSessionId,
      eventsBySession.get(inspectTarget.parentSessionId) || []
    );
    return subs.find((s) => s.callId === inspectTarget.callId)?.title || "Subagent";
  }, [inspectTarget, sessions, eventsBySession]);

  const statusTone =
    activeSession.pending_approvals > 0 || activeSession.state === "waiting_approval"
      ? { bg: "var(--w-amber-soft)", color: "var(--w-amber)", border: "var(--w-amber-border)" }
      : isRunning
        ? { bg: "var(--w-green-soft)", color: "var(--w-green)", border: "var(--w-green-border)" }
        : activeSession.state === "failed"
          ? { bg: "var(--w-red-soft)", color: "var(--w-red)", border: "var(--w-red-border)" }
          : null;

  return (
    <header
      className="flex items-center justify-between gap-3 px-4 h-[54px] shrink-0 border-b"
      style={{ borderColor: "var(--w-border)", background: "var(--w-bg)" }}
    >
      {/* Left: relaxed 2-line title + metadata so title is ALWAYS clearly legible */}
      <div className="flex items-center gap-2.5 min-w-0 flex-1">
        {sidebarCollapsed && (
          <button
            type="button"
            onClick={() => setSidebarCollapsed(false, true)}
            className="w-btn w-btn-ghost w-btn-icon shrink-0"
            title="Show sidebar (⌘\)"
            aria-label="Show sidebar"
          >
            <PanelLeft size={15} />
          </button>
        )}

        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 min-w-0">
            {parentSession && (
              <button
                type="button"
                onClick={() => selectSession(parentSession.session_id)}
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] w-muted hover:text-[var(--w-text)] hover:bg-[var(--w-bg-hover)] transition-colors shrink-0 max-w-[110px]"
                title={`Back to parent: ${parentSession.title}`}
              >
                <ArrowLeft size={11} className="shrink-0" />
                <span className="truncate">{parentSession.title}</span>
              </button>
            )}

            <h2
              className="text-[14px] font-semibold tracking-[-0.01em] truncate cursor-pointer hover:underline decoration-[var(--w-border-strong)]"
              title={`${activeSession.title} — click to rename`}
              onClick={() => setActiveModal({ kind: "rename", sessionId: activeSession.session_id })}
            >
              {activeSession.title}
            </h2>

            {statusTone && (
              <span
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10.5px] font-medium border shrink-0 w-mono"
                style={{
                  background: statusTone.bg,
                  color: statusTone.color,
                  borderColor: statusTone.border,
                }}
              >
                <span>{formatStateLabel(activeSession.state)}</span>
                {isRunning && activeSession.turn_started_at_ms && (
                  <span>· {formatElapsed(activeSession.turn_started_at_ms, nowMs)}</span>
                )}
              </span>
            )}
          </div>

          <div className="flex items-center gap-1.5 text-[11.5px] w-mono w-muted truncate mt-0.5">
            <span>@{activeSession.owner_name || "local"}</span>
            <span className="opacity-50">·</span>
            <span>{driverShortTag(activeSession.driver)}</span>
            {repoName && (
              <>
                <span className="opacity-50">·</span>
                <span className="truncate">{repoName}</span>
              </>
            )}
            {branch && (
              <>
                <span className="opacity-50 hidden xl:inline">·</span>
                <span className="hidden xl:inline-flex items-center gap-1 truncate max-w-[160px]">
                  <GitBranch size={10} className="shrink-0" />
                  <span className="truncate">{branch}</span>
                </span>
              </>
            )}
          </div>
        </div>
      </div>

      {/* Right: Clean workbench controls with restrained hairline framing */}
      <div className="flex items-center gap-1 shrink-0">
        <button
          type="button"
          onClick={() => toggleWorkbenchTab("diff")}
          className="w-btn w-btn-ghost w-btn-sm"
          style={{
            background: workbenchOpen && workbenchTab === "diff" ? "var(--w-bg-active)" : undefined,
            borderColor:
              workbenchOpen && workbenchTab === "diff"
                ? "var(--w-border-strong)"
                : fileCount > 0
                  ? "var(--w-border)"
                  : "transparent",
            color: workbenchOpen && workbenchTab === "diff" ? "var(--w-text)" : "var(--w-text-secondary)",
          }}
          title="Toggle Changes / Diff (⌘⇧D)"
        >
          <FileDiff size={13} />
          <span>Changes</span>
          {fileCount > 0 && (
            <span
              className="text-[10.5px] w-mono px-1.5 py-[1px] rounded-full"
              style={{
                background: "var(--w-bg-surface)",
                color: "var(--w-text-secondary)",
              }}
            >
              {fileCount}
            </span>
          )}
        </button>

        <button
          type="button"
          onClick={() => toggleWorkbenchTab("terminal")}
          className="w-btn w-btn-ghost w-btn-sm"
          style={{
            background: workbenchOpen && workbenchTab === "terminal" ? "var(--w-bg-active)" : undefined,
            borderColor: workbenchOpen && workbenchTab === "terminal" ? "var(--w-border-strong)" : "transparent",
            color: workbenchOpen && workbenchTab === "terminal" ? "var(--w-text)" : "var(--w-text-secondary)",
          }}
          title="Toggle Terminal"
        >
          <Terminal size={13} />
          <span className={workbenchOpen ? "hidden 2xl:inline" : "hidden lg:inline"}>Terminal</span>
        </button>

        <button
          type="button"
          onClick={() => toggleWorkbenchTab("preview")}
          className="w-btn w-btn-ghost w-btn-sm"
          style={{
            background: workbenchOpen && workbenchTab === "preview" ? "var(--w-bg-active)" : undefined,
            borderColor: workbenchOpen && workbenchTab === "preview" ? "var(--w-border-strong)" : "transparent",
            color: workbenchOpen && workbenchTab === "preview" ? "var(--w-text)" : "var(--w-text-secondary)",
          }}
          title="Toggle Port Preview"
        >
          <Globe size={13} />
          <span className={workbenchOpen ? "hidden 2xl:inline" : "hidden lg:inline"}>Preview</span>
          {ports.length > 0 && (
            <span className="w-1.5 h-1.5 rounded-full" style={{ background: "var(--w-green)" }} />
          )}
        </button>

        {inspectTarget && inspectLabel && (
          <button
            type="button"
            onClick={() => openWorkbench("inspect")}
            className="w-btn w-btn-ghost w-btn-sm max-w-[130px]"
            style={{
              background: workbenchOpen && workbenchTab === "inspect" ? "var(--w-accent-soft)" : undefined,
              borderColor: workbenchOpen && workbenchTab === "inspect" ? "var(--w-accent-border)" : "transparent",
              color: workbenchOpen && workbenchTab === "inspect" ? "var(--w-accent-text)" : "var(--w-text-secondary)",
            }}
            title={`Inspect: ${inspectLabel}`}
          >
            <CornerDownRight size={12} className="shrink-0" />
            <span className="truncate">{inspectLabel}</span>
          </button>
        )}

        <span className="w-px h-3.5 mx-1" style={{ background: "var(--w-border)" }} />

        {isRunning && (
          <button
            type="button"
            onClick={() => interruptSession(activeSession.session_id)}
            className="w-btn w-btn-danger w-btn-sm"
            title="Stop current turn (Esc)"
          >
            <Square size={10} fill="currentColor" />
            <span>Stop</span>
          </button>
        )}

        {isLocal && (
          <button
            type="button"
            onClick={() => openInEditor(activeSession.session_id)}
            className="w-btn w-btn-ghost w-btn-icon hidden xl:inline-flex"
            title="Open workspace in local editor"
            aria-label="Open in editor"
          >
            <Code2 size={14} />
          </button>
        )}

        <button
          type="button"
          onClick={() => archiveSession(activeSession.session_id, !isArchived)}
          className="w-btn w-btn-ghost w-btn-icon"
          title={isArchived ? "Restore from archive" : "Archive session (e)"}
          aria-label={isArchived ? "Restore session" : "Archive session"}
        >
          {isArchived ? <ArchiveRestore size={14} /> : <Archive size={14} />}
        </button>

        {/* Overflow menu */}
        <div className="relative" ref={menuRef}>
          <button
            type="button"
            onClick={() => {
              setMenuOpen((o) => !o);
              setConfirmDelete(false);
            }}
            className="w-btn w-btn-ghost w-btn-icon"
            aria-label="More session actions"
            aria-expanded={menuOpen}
          >
            <MoreHorizontal size={15} />
          </button>

          {menuOpen && (
            <div
              className="absolute right-0 mt-1.5 w-48 rounded-lg border py-1 z-40 text-[12.5px]"
              style={{
                background: "var(--w-bg-panel)",
                borderColor: "var(--w-border-strong)",
                boxShadow: "var(--w-shadow)",
              }}
            >
              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false);
                  setActiveModal({ kind: "move", sessionId: activeSession.session_id });
                }}
                className="flex items-center gap-2 w-full px-3 py-1.5 w-row-hover text-left"
              >
                <Server size={13} className="w-muted" />
                <span>Move to machine…</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false);
                  setActiveModal({ kind: "fork", sessionId: activeSession.session_id });
                }}
                className="flex items-center gap-2 w-full px-3 py-1.5 w-row-hover text-left"
              >
                <GitFork size={13} className="w-muted" />
                <span>Fork session…</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false);
                  setActiveModal({ kind: "message", fromSessionId: activeSession.session_id });
                }}
                className="flex items-center gap-2 w-full px-3 py-1.5 w-row-hover text-left"
              >
                <MessageSquare size={13} className="w-muted" />
                <span>Message session…</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false);
                  hibernateSession(activeSession.session_id);
                }}
                className="flex items-center gap-2 w-full px-3 py-1.5 w-row-hover text-left"
              >
                <Pause size={13} className="w-muted" />
                <span>Pause (hibernate)</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false);
                  setActiveModal({ kind: "rename", sessionId: activeSession.session_id });
                }}
                className="flex items-center gap-2 w-full px-3 py-1.5 w-row-hover text-left"
              >
                <Pencil size={13} className="w-muted" />
                <span>Rename</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false);
                  setActiveModal({ kind: "share", sessionId: activeSession.session_id });
                }}
                className="flex items-center gap-2 w-full px-3 py-1.5 w-row-hover text-left"
              >
                <Share2 size={13} className="w-muted" />
                <span>Share file artifact…</span>
              </button>
              {isLocal && (
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    openInEditor(activeSession.session_id);
                  }}
                  className="flex xl:hidden items-center gap-2 w-full px-3 py-1.5 w-row-hover text-left"
                >
                  <Code2 size={13} className="w-muted" />
                  <span>Open in editor</span>
                </button>
              )}
              <button
                type="button"
                onClick={async () => {
                  setMenuOpen(false);
                  await copyText(activeSession.session_id);
                  showToast(`Copied ${activeSession.session_id}`);
                }}
                className="flex items-center gap-2 w-full px-3 py-1.5 w-row-hover text-left"
              >
                <ClipboardCopy size={13} className="w-muted" />
                <span>Copy session ID</span>
              </button>

              <div className="my-1 border-t" style={{ borderColor: "var(--w-border)" }} />

              {!confirmDelete ? (
                <button
                  type="button"
                  onClick={() => setConfirmDelete(true)}
                  className="flex items-center gap-2 w-full px-3 py-1.5 hover:bg-[var(--w-red-soft)] text-left"
                  style={{ color: "var(--w-red)" }}
                >
                  <Trash2 size={13} />
                  <span>Delete session…</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    setConfirmDelete(false);
                    deleteSession(activeSession.session_id);
                  }}
                  className="flex items-center gap-2 w-full px-3 py-1.5 font-semibold text-left"
                  style={{ background: "var(--w-red-soft)", color: "var(--w-red)" }}
                >
                  <Trash2 size={13} />
                  <span>Confirm delete</span>
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </header>
  );
}
