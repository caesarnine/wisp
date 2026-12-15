import { useWork } from "../work/context";
import { CalendarClock } from "lucide-react";
import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  copyText,
  driverShortTag,
  formatElapsed,
  formatRepoName,
  formatStateLabel,
  formatTokensCompact,
} from "../api";
import { useStore } from "../store";
import { collectSessionPorts, computeSessionUsage, extractNativeSubagents } from "../utils/inbox";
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
  Minimize2,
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
  const { open } = useWork();
  const {
    info,
    activeSession,
    sessions,
    eventsBySession,
    diffBySession,
    tunnels,
    getPeerDrivers,
    sidebarCollapsed,
    setSidebarCollapsed,
    workbenchOpen,
    workbenchTab,
    inspectTarget,
    toggleWorkbenchTab,
    openWorkbench,
    compactSession,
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
  const [contextPopOpen, setContextPopOpen] = useState(false);
  const [compacting, setCompacting] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const contextRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
        setConfirmDelete(false);
      }
      if (contextRef.current && !contextRef.current.contains(e.target as Node)) {
        setContextPopOpen(false);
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
  const usage = useMemo(
    () => computeSessionUsage(events, activeSession),
    [events, activeSession]
  );
  const driverDesc = useMemo(
    () => getPeerDrivers(activeSession.owner_node).find((d) => d.name === activeSession.driver) || null,
    [getPeerDrivers, activeSession.owner_node, activeSession.driver]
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

  // Context window occupancy calculation (neutral <70%, amber 70–85%, red >85%)
  const ctxTokens = usage.contextTokens;
  const ctxWindow = usage.contextWindow;
  const ctxPct =
    ctxTokens && ctxWindow && ctxWindow > 0 ? Math.min(100, Math.round((ctxTokens / ctxWindow) * 100)) : null;
  const hasTelemetry =
    ctxPct !== null || usage.input + usage.output > 0 || usage.costUsd > 0 || Boolean(ctxTokens);
  const ctxTone =
    ctxPct !== null && ctxPct > 85
      ? { color: "var(--w-red)", bg: "var(--w-red-soft)", border: "var(--w-red-border)", bar: "var(--w-red)" }
      : ctxPct !== null && ctxPct >= 70
        ? { color: "var(--w-amber)", bg: "var(--w-amber-soft)", border: "var(--w-amber-border)", bar: "var(--w-amber)" }
        : { color: "var(--w-text-secondary)", bg: "transparent", border: "var(--w-border)", bar: "var(--w-accent)" };

  const cacheHitPct =
    usage.cacheRead > 0 && usage.input + usage.cacheRead > 0
      ? Math.round((usage.cacheRead / (usage.input + usage.cacheRead)) * 100)
      : null;

  const canCompact = driverDesc?.supports_compaction !== false;

  const triggerCompact = async () => {
    if (compacting) return;
    setCompacting(true);
    try {
      await compactSession(activeSession.session_id);
      setContextPopOpen(false);
    } catch (err) {
      showToast(`Compact failed: ${(err as Error).message}`);
    } finally {
      setCompacting(false);
    }
  };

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

      {/* Right: Quiet Context Gauge + Clean workbench controls */}
      <div className="flex items-center gap-1 shrink-0">
        {hasTelemetry && (
          <div className="relative" ref={contextRef}>
            <button
              type="button"
              onClick={() => setContextPopOpen((o) => !o)}
              className="w-btn w-btn-ghost w-btn-sm w-mono text-[11px] gap-1.5 hidden md:inline-flex"
              style={{
                color: ctxTone.color,
                background: contextPopOpen ? "var(--w-bg-active)" : ctxTone.bg,
                borderColor: contextPopOpen ? "var(--w-border-strong)" : ctxTone.border,
              }}
              title="Context window & token breakdown"
              aria-expanded={contextPopOpen}
            >
              {ctxPct !== null ? (
                <>
                  <span
                    className="w-6 h-1.5 rounded-full overflow-hidden shrink-0"
                    style={{ background: "var(--w-bg-surface)" }}
                  >
                    <span
                      className="block h-full rounded-full"
                      style={{ width: `${ctxPct}%`, background: ctxTone.bar }}
                    />
                  </span>
                  <span>{ctxPct}%</span>
                </>
              ) : (
                <span>
                  {formatTokensCompact(ctxTokens || usage.input + usage.output)} tok
                </span>
              )}
              {usage.costUsd > 0 && (
                <span className="hidden 2xl:inline opacity-80">· ${usage.costUsd.toFixed(2)}</span>
              )}
            </button>

            {contextPopOpen && (
              <div
                className="absolute right-0 mt-1.5 w-64 rounded-lg border p-3 z-40 text-xs space-y-2.5"
                style={{
                  background: "var(--w-bg-panel)",
                  borderColor: "var(--w-border-strong)",
                  boxShadow: "var(--w-card-highlight), var(--w-shadow)",
                }}
              >
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-semibold uppercase tracking-wider w-muted">
                      Context Window
                    </span>
                    {ctxPct !== null && (
                      <span className="w-mono font-medium" style={{ color: ctxTone.color }}>
                        {ctxPct}%
                      </span>
                    )}
                  </div>
                  {ctxPct !== null && ctxTokens !== null && ctxWindow !== null && (
                    <>
                      <div
                        className="w-full h-1.5 rounded-full overflow-hidden"
                        style={{ background: "var(--w-bg-surface)" }}
                      >
                        <div
                          className="h-full rounded-full transition-all"
                          style={{ width: `${ctxPct}%`, background: ctxTone.bar }}
                        />
                      </div>
                      <div className="text-[11px] w-mono w-muted">
                        {formatTokensCompact(ctxTokens)} / {formatTokensCompact(ctxWindow)} tokens
                      </div>
                    </>
                  )}
                </div>

                <div
                  className="space-y-1 pt-2 border-t text-[11.5px] w-mono"
                  style={{ borderColor: "var(--w-border)" }}
                >
                  <div className="flex justify-between">
                    <span className="w-muted">Input</span>
                    <span>{formatTokensCompact(usage.input)}</span>
                  </div>
                  {usage.cacheRead > 0 && (
                    <div className="flex justify-between">
                      <span className="w-muted">Cache read</span>
                      <span>
                        {formatTokensCompact(usage.cacheRead)}
                        {cacheHitPct !== null && (
                          <span className="w-muted"> ({cacheHitPct}%)</span>
                        )}
                      </span>
                    </div>
                  )}
                  {usage.cacheCreation > 0 && (
                    <div className="flex justify-between">
                      <span className="w-muted">Cache write</span>
                      <span>{formatTokensCompact(usage.cacheCreation)}</span>
                    </div>
                  )}
                  <div className="flex justify-between">
                    <span className="w-muted">Output</span>
                    <span>{formatTokensCompact(usage.output)}</span>
                  </div>
                  {usage.reasoning > 0 && (
                    <div className="flex justify-between">
                      <span className="w-muted">Reasoning</span>
                      <span>{formatTokensCompact(usage.reasoning)}</span>
                    </div>
                  )}
                  {usage.costUsd > 0 && (
                    <div
                      className="flex justify-between pt-1 mt-1 border-t font-medium"
                      style={{ borderColor: "var(--w-border)" }}
                    >
                      <span className="w-muted">Total cost</span>
                      <span>${usage.costUsd.toFixed(4)}</span>
                    </div>
                  )}
                </div>

                {canCompact && (
                  <button
                    type="button"
                    disabled={compacting || isRunning}
                    onClick={triggerCompact}
                    className="w-btn w-btn-sm w-full"
                    title={isRunning ? "Wait for current turn to finish" : "Summarize older turns to free context"}
                  >
                    <Minimize2 size={12} />
                    <span>{compacting ? "Compacting…" : "Compact context"}</span>
                  </button>
                )}
              </div>
            )}
          </div>
        )}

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
              {!isArchived && <button type="button"
                onClick={() => {
                  setMenuOpen(false);
                  open({ kind: "control", page: "Automations", session: activeSession.session_id });
                }}
                className="flex items-center gap-2 w-full px-3 py-1.5 w-row-hover text-left">
                <CalendarClock size={13} className="w-muted" /> Remind me…
              </button>}
              {canCompact && (
                <button
                  type="button"
                  disabled={compacting || isRunning}
                  onClick={() => {
                    setMenuOpen(false);
                    triggerCompact();
                  }}
                  className="flex items-center gap-2 w-full px-3 py-1.5 w-row-hover text-left disabled:opacity-40"
                >
                  <Minimize2 size={13} className="w-muted" />
                  <span>Compact context</span>
                </button>
              )}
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
