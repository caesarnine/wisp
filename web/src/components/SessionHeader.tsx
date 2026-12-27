import { workerAssignment } from "../work/assignments";
import { managerRole, Portrait } from "../work/Manager";
import { driverLabel, modelLabel } from "../work/ModelFields";
import { OverviewToggle } from "../work/Overview";
import { ShieldCheck } from "lucide-react";
import { Files } from "lucide-react";
import { useSaveTask } from "../work/Projects";
import { taskProject, agentWorkspaces } from "../work/model";
import { useDelivery } from "../work/delivery";
import { useWork } from "../work/context";
import { workspaceName } from "../work/model";
import { AttentionButton } from "../work/Navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { copyText, driverShortTag, formatElapsed, formatStateLabel, formatTokensCompact } from "../api";
import { useStore } from "../store";
import { collectSessionPorts, computeSessionUsage, extractNativeSubagents } from "../utils/inbox";
import {
  Archive,
  ArchiveRestore,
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

  const { current, workspace, open, readOnly, machines, projects, assignments } = useWork();
  const saveTask = useSaveTask();
  const { states } = useDelivery();
  if (!activeSession) return null;
  const activeWorkspace = agentWorkspaces(current, activeSession)[0];
  const locked = readOnly(activeSession.owner_node);
  const taskName = current?.task.title || current?.root.title || activeSession.title;

  const owner = machines.get(activeSession.owner_node);
  const name = owner?.agent_names?.[activeSession.session_id];
  const manager = managerRole(owner, activeSession);
  const displayName =
    manager?.name ||
    workerAssignment(assignments, activeSession)?.role ||
    (name && name !== taskName ? name + " · " + taskName : taskName);
  const coordinating = !!manager;
  const compactTools = coordinating;
  const isLocal = Boolean(!locked && info && activeSession.owner_node === info.node_id);
  const isRunning = activeSession.state === "running";
  const isArchived = !!(current && (current.task.archived || !current.active.length));
  const diff = states.get(activeWorkspace?.id || "")?.data ?? diffBySession.get(activeSession.session_id);
  const events = eventsBySession.get(activeSession.session_id) || [];
  const ports = useMemo(
    () => collectSessionPorts(activeSession, events, tunnels),
    [activeSession, events, tunnels]
  );
  const usage = useMemo(() => computeSessionUsage(events, activeSession), [events, activeSession]);
  const driverDesc = useMemo(
    () => getPeerDrivers(activeSession.owner_node).find((d) => d.name === activeSession.driver) || null,
    [getPeerDrivers, activeSession.owner_node, activeSession.driver]
  );

  const sameCheckout = workspace?.id === activeWorkspace?.id;
  const fileCount = sameCheckout ? diff?.files?.length || 0 : 0;
  const branch = diff?.branch || null;
  const inspectLabel = useMemo(() => {
    if (!inspectTarget) return null;
    if (inspectTarget.kind === "linked") {
      return sessions.get(inspectTarget.sessionId)?.title || "Linked";
    }
    const subs = extractNativeSubagents(
      inspectTarget.parentSessionId,
      eventsBySession.get(inspectTarget.parentSessionId) || []
    );
    return (
      subs.find((s) =>
        inspectTarget.threadId
          ? s.threadId === inspectTarget.threadId
          : s.callIds.includes(inspectTarget.callId)
      )?.title || "Subagent"
    );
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
  const contextLabel = ctxPct === 0 && ctxTokens ? "<1%" : ctxPct + "%";
  const hasTelemetry = ctxPct !== null || usage.input + usage.output > 0 || usage.costUsd > 0 || Boolean(ctxTokens);
  const ctxTone =
    ctxPct !== null && ctxPct > 85
      ? { color: "var(--w-red)", bg: "var(--w-red-soft)", border: "var(--w-red-border)", bar: "var(--w-red)" }
      : ctxPct !== null && ctxPct >= 70
        ? {
            color: "var(--w-amber)",
            bg: "var(--w-amber-soft)",
            border: "var(--w-amber-border)",
            bar: "var(--w-amber)",
          }
        : {
            color: "var(--w-text-secondary)",
            bg: "transparent",
            border: "var(--w-border)",
            bar: "var(--w-accent)",
          };

  const cacheHitPct =
    usage.cacheRead > 0 && usage.input + usage.cacheRead > 0
      ? Math.round((usage.cacheRead / (usage.input + usage.cacheRead)) * 100)
      : null;

  const canCompact = !locked && driverDesc?.supports_compaction !== false;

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
      className="task-head flex items-center justify-between gap-3 px-4 shrink-0 border-b"
      data-bench={workbenchOpen}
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

        {manager && <Portrait index={manager.settings?.avatar} size={32} />}
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 min-w-0">
            <h1 className="min-w-0 truncate">
              <button
                className="header-title truncate max-w-full"
                title={displayName + " · Organize task"}
                onClick={() => open({ kind: "organize", id: activeSession.thread_id })}
              >
                {displayName}
              </button>
            </h1>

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

          <div className="context-line">
            {manager ? (
              <>
                <span className="truncate">{owner?.name || activeSession.owner_name}</span>
                <button
                  className="truncate"
                  title="Agent settings"
                  onClick={() => open({ kind: "provider", id: activeSession.session_id })}
                >
                  · {driverLabel(activeSession.driver)} · {modelLabel(driverDesc, activeSession.model)}
                </button>
              </>
            ) : (
              <>
                <span className="truncate" title={activeSession.workspace_path}>
                  {activeWorkspace
                    ? workspaceName(activeWorkspace, current?.workspaces)
                    : machines.get(activeSession.owner_node)?.scratch?.includes(activeSession.session_id)
                      ? "Scratch"
                      : "Detached"}
                </span>
                <span className="truncate context-host">{activeSession.owner_name}</span>
                <span className="context-detail">{driverShortTag(activeSession.driver)}</span>
                {current?.task.project && (
                  <span className="truncate context-detail">{taskProject(current.task, projects)}</span>
                )}
                {branch && (
                  <span className="context-branch items-center gap-1" title={branch}>
                    <GitBranch size={11} className="shrink-0" />
                    <span className="truncate">{branch}</span>
                  </span>
                )}
              </>
            )}
          </div>
        </div>
      </div>

      {/* Right: Quiet Context Gauge + Clean workbench controls */}
      <div className="flex items-center gap-1 shrink-0">
        {sidebarCollapsed && <AttentionButton compact />}
        {hasTelemetry && (
          <div className="relative context-gauge" ref={contextRef}>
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
              aria-label={"Context usage" + (ctxPct != null ? " · " + contextLabel : "")}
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
                      style={{ width: `${contextLabel}`, background: ctxTone.bar }}
                    />
                  </span>
                  <span>{contextLabel}</span>
                </>
              ) : (
                <span>{formatTokensCompact(ctxTokens || usage.input + usage.output)} tok</span>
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
                        {contextLabel}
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
                          style={{ width: `${contextLabel}`, background: ctxTone.bar }}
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
                        {cacheHitPct !== null && <span className="w-muted"> ({cacheHitPct}%)</span>}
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

        {!locked && (machines.get(activeSession.owner_node)?.work_version || 0) >= 13 && !isArchived && (
          <button
            type="button"
            className={"w-btn w-btn-sm direct-entry " + (coordinating ? "w-btn-primary" : "w-btn-ghost")}
            aria-label="Direct work"
            title="Inspect, ask or assign to an agent"
            onClick={() => open({ kind: "direct", id: activeSession.session_id })}
          >
            <GitFork size={15} />
            <span>Direct work</span>
          </button>
        )}
        {!compactTools && (
          <div className="task-tools">
            {(
              [
                ["files", "Files", Files],
                ["diff", "Changes", FileDiff],
                ["terminal", "Terminal", Terminal],
                ["preview", "Preview", Globe],
              ] as const
            ).map(([tab, label, Icon]) => (
              <button
                key={tab}
                type="button"
                className="w-btn w-btn-ghost w-btn-sm"
                title={label + (tab === "diff" ? " (⌘⇧D)" : "")}
                aria-pressed={workbenchOpen && workbenchTab === tab}
                onClick={() => toggleWorkbenchTab(tab)}
              >
                <Icon size={15} />
                <span>{label}</span>
                {tab === "diff" && fileCount > 0 && (
                  <small className="row-count">
                    <span className="sr-only"> · </span>
                    {fileCount}
                    <span className="sr-only">{fileCount === 1 ? " file" : " files"}</span>
                  </small>
                )}
                {tab === "preview" && ports.length > 0 && (
                  <i className="w-1.5 h-1.5 rounded-full" style={{ background: "var(--w-green)" }} />
                )}
              </button>
            ))}
          </div>
        )}

        {inspectTarget && inspectLabel && (
          <button
            type="button"
            onClick={() => openWorkbench("inspect")}
            className="w-btn w-btn-ghost w-btn-sm max-w-[130px]"
            style={{
              background: workbenchOpen && workbenchTab === "inspect" ? "var(--w-accent-soft)" : undefined,
              borderColor: workbenchOpen && workbenchTab === "inspect" ? "var(--w-accent-border)" : "transparent",
              color:
                workbenchOpen && workbenchTab === "inspect" ? "var(--w-accent-text)" : "var(--w-text-secondary)",
            }}
            title={`Inspect: ${inspectLabel}`}
          >
            <CornerDownRight size={12} className="shrink-0" />
            <span className="truncate">{inspectLabel}</span>
          </button>
        )}

        {!locked && isRunning && (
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

        {manager && <OverviewToggle />}
        {isLocal && !manager && (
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

        {!locked && (
          <>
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
                  className="absolute right-0 mt-1.5 w-52 rounded-lg border py-1 z-40 text-[.94rem] overflow-auto max-h-[75dvh]"
                  style={{
                    background: "var(--w-bg-panel)",
                    borderColor: "var(--w-border-strong)",
                    boxShadow: "var(--w-shadow)",
                  }}
                >
                  {compactTools &&
                    (
                      [
                        ["files", "Files", Files],
                        ["diff", "Changes", FileDiff],
                        ["terminal", "Terminal", Terminal],
                        ["preview", "Preview", Globe],
                      ] as const
                    ).map(([tab, label, Icon]) => (
                      <button
                        type="button"
                        className="flex items-center gap-2 w-full px-3 py-1.5 w-row-hover text-left"
                        key={tab}
                        onClick={() => {
                          setMenuOpen(false);
                          toggleWorkbenchTab(tab);
                        }}
                      >
                        <Icon size={14} />
                        {label}
                      </button>
                    ))}
                  {(machines.get(activeSession.owner_node)?.work_version || 0) >= 13 && (
                    <button
                      type="button"
                      className="flex items-center gap-2 w-full px-3 py-1.5 w-row-hover text-left"
                      onClick={() => {
                        setMenuOpen(false);
                        open({ kind: "coordination", id: activeSession.session_id });
                      }}
                    >
                      <ShieldCheck size={14} />
                      Agent permissions
                    </button>
                  )}
                  {current && !readOnly(current.root.owner_node) && (
                    <button
                      type="button"
                      className="flex items-center gap-2 w-full px-3 py-1.5 w-row-hover text-left"
                      onClick={() => {
                        setMenuOpen(false);
                        void saveTask(current, current.task, true).catch((err) => showToast(err.message));
                      }}
                    >
                      {isArchived ? <ArchiveRestore size={14} /> : <Archive size={14} />}
                      <span>{isArchived ? "Restore task" : "Archive task"}</span>
                      <kbd className="ml-auto w-muted">E</kbd>
                    </button>
                  )}
                  {current && current.members.length > 1 && (
                    <button
                      type="button"
                      className="flex items-center gap-2 w-full px-3 py-1.5 w-row-hover text-left"
                      onClick={() => {
                        setMenuOpen(false);
                        void archiveSession(activeSession.session_id, !activeSession.archived_at_ms);
                      }}
                    >
                      {activeSession.archived_at_ms ? <ArchiveRestore size={14} /> : <Archive size={14} />}
                      <span>{activeSession.archived_at_ms ? "Restore agent" : "Archive agent"}</span>
                    </button>
                  )}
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
                      open({ kind: "continue", id: activeSession.session_id, mode: "move" });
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
                      className={
                        "flex items-center gap-2 w-full px-3 py-1.5 w-row-hover text-left" +
                        (manager ? "" : " xl:hidden")
                      }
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
          </>
        )}
      </div>
    </header>
  );
}
