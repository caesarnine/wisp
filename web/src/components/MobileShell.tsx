import { useWork } from "../work/context";
import { TaskPanel } from "../work/TaskPanel";
import { AgentLinks, ControlLinks, useAddresses } from "../work/ControlCenter";
import { Decisions, MachineInfo, Projects, TaskBar } from "../work/Navigation";
import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  driverShortTag,
  formatEffortLabel,
  formatElapsed,
  formatModelDisplay,
  formatPermissionDesc,
  formatPermissionLabel,
  formatRelativeTime,
  formatStateLabel,
  formatTokensCompact,
  formatWorkspaceTail,
  getEffortOptionsFor,
  getPermissionModesFor,
  getRecentFolders,
  pickDefaultDriver,
} from "../api";
import { useStore } from "../store";
import type { ChildRowItem, InboxBucket, WorkbenchTab } from "../types";
import {
  buildInboxEntries,
  buildMachineGroups,
  computeSessionUsage,
  getLatestActivityLabel,
  type InboxGroupEntry,
} from "../utils/inbox";
import { Composer } from "./Composer";
import { DiffPanel } from "./DiffPanel";
import {
  Archive,
  ArchiveRestore,
  ArrowLeft,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  CornerDownRight,
  FileDiff,
  Filter,
  Folder,
  GitBranch,
  Mic,
  MicOff,
  Minimize2,
  Moon,
  MoreHorizontal,
  Plus,
  Search,
  Settings2,
  Square,
  StatusGlyph,
  Sun,
  WispLogo,
  X,
} from "./Icons";
import { InspectPanel } from "./InspectPanel";
import { PreviewPanel } from "./PreviewPanel";
import { TerminalPanel } from "./TerminalPanel";
import { Timeline } from "./Timeline";

/* Swipe-Right-to-Archive Inbox Card for Mobile */
function MobileInboxCard({
  entry,
  nowMs,
  inMachineView = false,
  onOpen,
  onArchive,
  onInspectChild,
}: {
  entry: InboxGroupEntry;
  nowMs: number;
  inMachineView?: boolean;
  onOpen: () => void;
  onArchive: () => void;
  onInspectChild: (child: ChildRowItem) => void;
}) {
  const { eventsBySession } = useStore();
  const { session, bucket, children, repoName, parentSession } = entry;
  const startXRef = useRef<number | null>(null);
  const [swipeDx, setSwipeDx] = useState(0);

  const events = eventsBySession.get(session.session_id) || [];
  const fallbackSubtitle = repoName || formatStateLabel(session.state).toLowerCase();
  const subtitle =
    bucket === "working"
      ? getLatestActivityLabel(session, events) || fallbackSubtitle
      : session.last_summary || fallbackSubtitle;
  const timeText =
    bucket === "working" && session.turn_started_at_ms
      ? formatElapsed(session.turn_started_at_ms, nowMs)
      : formatRelativeTime(session.updated_at_ms, nowMs);

  const onTouchStart = (e: React.TouchEvent) => {
    if (e.touches.length !== 1) return;
    startXRef.current = e.touches[0].clientX;
  };
  const onTouchMove = (e: React.TouchEvent) => {
    if (startXRef.current === null) return;
    const dx = e.touches[0].clientX - startXRef.current;
    if (dx > 12) setSwipeDx(Math.min(110, dx));
  };
  const onTouchEnd = () => {
    if (swipeDx > 78) {
      onArchive();
    }
    startXRef.current = null;
    setSwipeDx(0);
  };

  return (
    <div className="relative rounded-xl overflow-hidden">
      {/* Swipe reveal backdrop */}
      {swipeDx > 8 && (
        <div
          className="absolute inset-0 flex items-center pl-4 text-xs font-medium gap-1.5"
          style={{ background: "var(--w-accent-soft)", color: "var(--w-accent-text)" }}
        >
          {bucket === "archived" ? <ArchiveRestore size={15} /> : <Archive size={15} />}
          <span>{bucket === "archived" ? "Restore" : "Archive"}</span>
        </div>
      )}

      <div
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
        style={{
          transform: swipeDx > 0 ? `translateX(${swipeDx}px)` : undefined,
          transition: swipeDx === 0 ? "transform 160ms ease" : "none",
          background: "var(--w-bg-panel)",
          boxShadow: "var(--w-shadow-sm)",
          borderColor:
            bucket === "needs_you"
              ? "rgba(245, 158, 11, 0.35)"
              : bucket === "ready"
                ? "rgba(96, 165, 250, 0.30)"
                : "var(--w-border)",
        }}
        className="relative rounded-xl border"
      >
        <button
          type="button"
          onClick={onOpen}
          className="w-full text-left px-3.5 py-3 flex flex-col gap-1 min-h-[56px]"
        >
          <div className="flex items-center gap-2 min-w-0">
            <StatusGlyph kind={bucket} size={14} />
            <span className="font-medium text-[14.5px] truncate flex-1">{session.title}</span>
            <span className="text-[11.5px] w-mono w-muted shrink-0">{timeText}</span>
          </div>
          <div className="flex items-center gap-2 pl-5.5 min-w-0">
            <span className="text-[12.5px] w-muted truncate flex-1">
              {inMachineView && parentSession ? (
                <span className="inline-flex items-center gap-1 truncate max-w-full">
                  <CornerDownRight size={11} className="shrink-0 opacity-80" />
                  <span className="truncate">from {parentSession.title}</span>
                </span>
              ) : (
                subtitle
              )}
            </span>
            <span className="text-[11px] w-mono w-muted shrink-0">
              {!inMachineView && <span className="inline-block max-w-20 truncate align-bottom">@{session.owner_name} · </span>} {driverShortTag(session.driver)}
            </span>
          </div>
        </button>

        {/* Compact 34px tappable child rows inside parent card */}
        {children.length > 0 && (
          <div className="border-t px-2 py-1 space-y-0.5" style={{ borderColor: "var(--w-border)" }}>
            {children.slice(0, 4).map((child) => {
              const isLinked = child.kind === "linked";
              const key = isLinked ? child.session.session_id : child.subagent.id;
              const title = isLinked ? child.session.title : child.subagent.title;
              const crossMachine = isLinked && child.session.owner_node !== session.owner_node;
              const glyphKind = isLinked
                ? child.status === "needs_you"
                  ? "needs_you"
                  : child.status === "error"
                    ? "error"
                    : child.status === "working"
                      ? "working"
                      : "done"
                : child.subagent.status === "running"
                  ? "working"
                  : child.subagent.status === "error"
                    ? "error"
                    : "done";

              return (
                <button
                  key={key}
                  type="button"
                  onClick={() => onInspectChild(child)}
                  className="flex items-center gap-2 w-full px-2 h-[34px] rounded-lg text-left text-[12.5px] active:bg-[var(--w-bg-hover)]"
                >
                  <CornerDownRight size={12} className="w-muted shrink-0" />
                  <StatusGlyph kind={glyphKind} size={12} />
                  <span className="truncate flex-1 w-text-secondary">{title}</span>
                  <span className="text-[11px] w-mono w-muted shrink-0">
                    {isLinked
                      ? crossMachine && child.session.owner_name
                        ? `@${child.session.owner_name} · ${driverShortTag(child.session.driver)}`
                        : `⇄ ${driverShortTag(child.session.driver)}`
                      : "sub"}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

/* Voice-First + New Dispatch Sheet (mounted at root so it never blind-dispatches) */
export function MobileNewDispatchSheet() {
  const { machines } = useWork();
  const {
    info,
    settings,
    hostPeers,
    getPeerDrivers,
    spawnSession,
    mobileNewSheetOpen,
    setMobileNewSheetOpen,
    showToast,
  } = useStore();

  const [nodeId, setNodeId] = useState("");
  const [driver, setDriver] = useState("");
  const [workspace, setWorkspace] = useState("");
  const [prompt, setPrompt] = useState("");
  const [worktree, setWorktree] = useState(settings.default_worktree);
  const [permMode, setPermMode] = useState(settings.default_permission_mode);
  const [launching, setLaunching] = useState(false);
  const [dictating, setDictating] = useState(false);
  const speechRef = useRef<{ stop: () => void } | null>(null);

  const resolvedNode = nodeId || hostPeers.find((p) => p.is_local)?.endpoint_id || hostPeers[0]?.endpoint_id || "";
  const drivers = useMemo(() => getPeerDrivers(resolvedNode || info?.node_id), [getPeerDrivers, resolvedNode, info?.node_id]);
  const resolvedDriver = driver && drivers.some((d) => d.name === driver) ? driver : pickDefaultDriver(drivers);
  const recentFolders = useMemo(() => getRecentFolders(), []);

  if (!mobileNewSheetOpen) return null;

  const toggleVoice = () => {
    if (dictating) {
      speechRef.current?.stop();
      setDictating(false);
      return;
    }
    const Win = window as unknown as {
      SpeechRecognition?: new () => {
        continuous: boolean;
        interimResults: boolean;
        lang: string;
        onresult: ((ev: { results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null;
        onerror: (() => void) | null;
        onend: (() => void) | null;
        start: () => void;
        stop: () => void;
      };
      webkitSpeechRecognition?: new () => {
        continuous: boolean;
        interimResults: boolean;
        lang: string;
        onresult: ((ev: { results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null;
        onerror: (() => void) | null;
        onend: (() => void) | null;
        start: () => void;
        stop: () => void;
      };
    };
    const SR = Win.SpeechRecognition || Win.webkitSpeechRecognition;
    if (!SR) {
      showToast("Voice dictation isn't supported in this browser");
      return;
    }
    const rec = new SR();
    rec.continuous = true;
    rec.interimResults = false;
    rec.lang = navigator.language || "en-US";
    rec.onresult = (ev) => {
      let added = "";
      for (let i = 0; i < ev.results.length; i++) {
        if (ev.results[i].isFinal) added += (ev.results[i][0]?.transcript || "") + " ";
      }
      if (added.trim()) setPrompt((p) => (p ? `${p.trimEnd()} ` : "") + added.trim());
    };
    rec.onerror = () => setDictating(false);
    rec.onend = () => setDictating(false);
    speechRef.current = rec;
    rec.start();
    setDictating(true);
  };

  const launch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (launching || !resolvedDriver) return;
    if (!hostPeers.some(p => p.endpoint_id === resolvedNode && (p.is_local || p.online))) return showToast("Select an online machine.");
    setLaunching(true);
    try {
      const trimmed = prompt.trim();
      await spawnSession({
        node_id: resolvedNode || null,
        title: trimmed ? trimmed.replace(/\s+/g, " ").slice(0, 44) : undefined,
        driver: resolvedDriver,
        permission_mode: permMode,
        workspace: { path: workspace.trim() || "." },
        initial_prompt: trimmed || null,
        isolate_worktree: worktree,
      });
      setPrompt("");
      setMobileNewSheetOpen(false);
    } catch (err) {
      showToast(`Launch failed: ${(err as Error).message}`);
    } finally {
      setLaunching(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex flex-col justify-end w-backdrop">
      <div className="flex-1" onClick={() => setMobileNewSheetOpen(false)} />
      <form
        onSubmit={launch}
        className="rounded-t-2xl border-t p-4 space-y-3 safe-bottom"
        style={{ background: "var(--w-bg-panel)", borderColor: "var(--w-border-strong)", boxShadow: "var(--w-shadow)" }}
      >
        <div className="flex items-center justify-between">
          <span className="text-sm font-semibold">New agent session</span>
          <button
            type="button"
            onClick={() => setMobileNewSheetOpen(false)}
            className="w-btn w-btn-ghost w-btn-icon w-9 h-9"
            aria-label="Close"
          >
            <X size={16} />
          </button>
        </div>

        {/* 16px textarea so iOS Safari never auto-zooms */}
        <textarea
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          rows={3}
          placeholder="Tap mic or type what the agent should work on…"
          className="w-input text-[16px] leading-relaxed resize-none"
          autoFocus
        />

        {/* Workspace path */}
        <div className="space-y-1.5">
          <div className="flex items-center gap-2 px-2.5 h-10 rounded-lg border" style={{ borderColor: "var(--w-border)", background: "var(--w-bg-input)" }}>
            <Folder size={14} className="w-muted shrink-0" />
            <input
              type="text"
              value={workspace}
              onChange={(e) => setWorkspace(e.target.value)}
              placeholder={formatWorkspaceTail(info?.cwd) || "Default workspace"}
              className="flex-1 bg-transparent border-0 w-unstyled-input text-[16px] w-mono placeholder:text-[var(--w-muted)]"
            />
          </div>
          {recentFolders.length > 0 && (
            <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
              {recentFolders.slice(0, 4).map((dir) => (
                <button
                  key={dir}
                  type="button"
                  onClick={() => setWorkspace(dir)}
                  className="px-2.5 py-1 rounded-full text-xs w-mono border shrink-0"
                  style={{
                    borderColor: workspace === dir ? "var(--w-border-strong)" : "var(--w-border)",
                    background: workspace === dir ? "var(--w-bg-active)" : undefined,
                    color: workspace === dir ? "var(--w-text)" : "var(--w-muted)",
                  }}
                >
                  {formatWorkspaceTail(dir)}
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Selectors */}
        <div className="grid grid-cols-2 gap-2">
          <select
            value={resolvedNode}
            onChange={(e) => {setNodeId(e.target.value); setWorkspace("");}}
            className="w-input h-10 text-[16px]"
            aria-label="Machine"
          >
            {hostPeers.map((p) => (
              <option key={p.endpoint_id} value={p.endpoint_id} disabled={!(p.online || p.is_local)}>
                @{p.label}{p.online || p.is_local ? " " + (machines.get(p.endpoint_id)?.profile.capabilities.join(" · ") ?? "") : " · offline"}
              </option>
            ))}
          </select>
          <select
            value={resolvedDriver}
            onChange={(e) => setDriver(e.target.value)}
            className="w-input h-10 text-[16px]"
            aria-label="Agent"
          >
            {drivers.map((d) => (
              <option key={d.name} value={d.name}>
                {d.name === "mock" ? "demo" : d.name}
              </option>
            ))}
          </select>
        </div>

        <div className="flex items-center justify-between gap-2 pt-1">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={toggleVoice}
              className="w-btn h-11 px-3"
              style={{
                borderColor: dictating ? "var(--w-red)" : undefined,
                color: dictating ? "var(--w-red)" : undefined,
              }}
            >
              {dictating ? <MicOff size={16} /> : <Mic size={16} />}
              <span>{dictating ? "Stop" : "Dictate"}</span>
            </button>
            <button
              type="button"
              onClick={() => setWorktree((w) => !w)}
              className="w-btn h-11 px-3"
              style={{
                borderColor: worktree ? "var(--w-border-strong)" : undefined,
                background: worktree ? "var(--w-bg-active)" : undefined,
                color: worktree ? "var(--w-text)" : "var(--w-muted)",
              }}
            >
              <GitBranch size={14} />
              <span>Worktree</span>
            </button>
            <select
              value={permMode}
              onChange={(e) => setPermMode(e.target.value)}
              className="w-input h-11 w-24 text-[14px]"
              aria-label="Approvals"
            >
              <option value="auto">Auto</option>
              <option value="accept_edits">Edits</option>
              <option value="ask">Ask</option>
              <option value="plan">Plan</option>
            </select>
          </div>
          <button
            type="submit"
            disabled={launching}
            className="w-btn w-btn-primary h-11 px-4"
          >
            <span>{launching ? "Starting…" : "Start"}</span>
            <ArrowUp size={15} />
          </button>
        </div>
      </form>
    </div>
  );
}

/* Mobile Config Bottom Sheet (Model / Effort / Approvals / Context) */
function MobileConfigSheet({ onClose }: { onClose: () => void }) {
  const { activeSession, eventsBySession, settings, getPeerDrivers, updateSessionConfig, compactSession } = useStore();
  if (!activeSession) return null;

  const desc = getPeerDrivers(activeSession.owner_node).find((d) => d.name === activeSession.driver) || null;
  const effortOpts = getEffortOptionsFor(desc, activeSession.model);
  const permModes = getPermissionModesFor(desc);
  const effectivePerm = activeSession.permission_mode || settings.default_permission_mode || "auto";
  const usage = computeSessionUsage(eventsBySession.get(activeSession.session_id) || [], activeSession);
  const totalTokens = usage.input + usage.output;
  const ctxPct =
    usage.contextTokens !== null && usage.contextWindow && usage.contextWindow > 0
      ? Math.min(100, Math.round((usage.contextTokens / usage.contextWindow) * 100))
      : null;
  const ctxColor =
    ctxPct !== null && ctxPct >= 85
      ? "var(--w-red)"
      : ctxPct !== null && ctxPct >= 70
        ? "var(--w-amber)"
        : "var(--w-text-secondary)";

  return (
    <div className="fixed inset-0 z-50 flex flex-col justify-end w-backdrop">
      <div className="flex-1" onClick={onClose} />
      <div
        className="rounded-t-2xl border-t max-h-[82vh] overflow-y-auto p-4 space-y-4 safe-bottom"
        style={{ background: "var(--w-bg-panel)", borderColor: "var(--w-border-strong)", boxShadow: "var(--w-shadow)" }}
      >
        <div className="flex items-center justify-between">
          <span className="text-sm font-semibold">Session settings</span>
          <button type="button" onClick={onClose} className="w-btn w-btn-ghost w-btn-icon w-9 h-9">
            <X size={16} />
          </button>
        </div>

        {/* Context & Compaction */}
        {(totalTokens > 0 || usage.contextWindow !== null) && (
          <div
            className="rounded-lg border p-3 space-y-2"
            style={{ background: "var(--w-bg-elev)", borderColor: "var(--w-border)" }}
          >
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="font-medium w-muted">Context</span>
              <span className="w-mono" style={{ color: ctxColor }}>
                {ctxPct !== null && usage.contextTokens !== null
                  ? `${ctxPct}% (${formatTokensCompact(usage.contextTokens)}/${formatTokensCompact(usage.contextWindow || 0)})`
                  : `${formatTokensCompact(totalTokens)} tok`}
                {usage.costUsd > 0 ? ` · $${usage.costUsd.toFixed(usage.costUsd < 0.01 ? 4 : 2)}` : ""}
              </span>
            </div>
            {ctxPct !== null && (
              <div className="h-1.5 rounded-full overflow-hidden" style={{ background: "var(--w-bg-active)" }}>
                <div
                  className="h-full rounded-full transition-all"
                  style={{ width: `${Math.min(100, ctxPct)}%`, background: ctxColor }}
                />
              </div>
            )}
            <button
              type="button"
              disabled={activeSession.state === "running"}
              onClick={() => {
                onClose();
                compactSession(activeSession.session_id);
              }}
              className="w-btn w-btn-sm w-full justify-center"
            >
              <Minimize2 size={13} />
              <span>Compact conversation context</span>
            </button>
          </div>
        )}

        {/* Model */}
        <div className="space-y-1.5">
          <div className="text-xs font-medium w-muted">Model</div>
          <div className="grid grid-cols-1 gap-1.5">
            <button
              type="button"
              onClick={() => updateSessionConfig(activeSession.session_id, { model: null })}
              className="flex items-center justify-between px-3 py-2.5 rounded-lg border text-sm"
              style={{
                borderColor: !activeSession.model ? "var(--w-border-strong)" : "var(--w-border)",
                background: !activeSession.model ? "var(--w-bg-active)" : "var(--w-bg-input)",
              }}
            >
              <span>Default</span>
              {!activeSession.model && <Check size={14} />}
            </button>
            {activeSession.model && !(desc?.models || []).some((m) => m.id === activeSession.model) && (
              <div
                className="flex items-center justify-between px-3 py-2.5 rounded-lg border text-sm text-left"
                style={{
                  borderColor: "var(--w-border-strong)",
                  background: "var(--w-bg-active)",
                }}
              >
                <div className="min-w-0">
                  <div className="font-medium truncate">{formatModelDisplay(desc, activeSession.model)}</div>
                  <div className="text-[11px] w-mono w-muted truncate">{activeSession.model}</div>
                </div>
                <Check size={14} className="shrink-0" />
              </div>
            )}
            {(desc?.models || []).map((m) => (
              <button
                key={m.id}
                type="button"
                onClick={() => updateSessionConfig(activeSession.session_id, { model: m.id })}
                className="flex items-center justify-between px-3 py-2.5 rounded-lg border text-sm text-left"
                style={{
                  borderColor: activeSession.model === m.id ? "var(--w-border-strong)" : "var(--w-border)",
                  background: activeSession.model === m.id ? "var(--w-bg-active)" : "var(--w-bg-input)",
                }}
              >
                <span>{m.label}</span>
                {activeSession.model === m.id && <Check size={14} />}
              </button>
            ))}
          </div>
        </div>

        {/* Effort */}
        {effortOpts.levels.length > 0 && (
          <div className="space-y-1.5">
            <div className="text-xs font-medium w-muted">Reasoning effort</div>
            <div className="flex flex-wrap gap-1.5">
              {effortOpts.levels.map((lv) => (
                <button
                  key={lv}
                  type="button"
                  onClick={() => updateSessionConfig(activeSession.session_id, { effort: lv })}
                  className="w-btn h-10 px-3"
                  style={{
                    borderColor: activeSession.effort === lv ? "var(--w-border-strong)" : undefined,
                    background: activeSession.effort === lv ? "var(--w-bg-active)" : undefined,
                  }}
                >
                  {formatEffortLabel(lv)}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Approvals */}
        <div className="space-y-1.5">
          <div className="text-xs font-medium w-muted">Approvals</div>
          <div className="grid grid-cols-1 gap-1.5">
            {permModes.map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => updateSessionConfig(activeSession.session_id, { permission_mode: m })}
                className="flex items-center justify-between px-3 py-2.5 rounded-lg border text-left"
                style={{
                  borderColor: effectivePerm === m ? "var(--w-border-strong)" : "var(--w-border)",
                  background: effectivePerm === m ? "var(--w-bg-active)" : "var(--w-bg-input)",
                }}
              >
                <div>
                  <div className="text-sm font-medium">{formatPermissionLabel(m)}</div>
                  <div className="text-xs w-muted">{formatPermissionDesc(m)}</div>
                </div>
                {effectivePerm === m && <Check size={14} />}
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

export function MobileShell() {
  const {
    info,
    activeSession,
    settings,
    sessions,
    eventsBySession,
    unreadDoneIds,
    diffBySession,
    hostPeers,
    getPeerDrivers,
    viewMode,
    setViewMode,
    filterQuery,
    setFilterQuery,
    filterRepo,
    setFilterRepo,
    filterMachine,
    setFilterMachine,
    selectSession,
    archiveSession,
    compactSession,
    interruptSession,
    workbenchOpen,
    workbenchTab,
    inspectTarget,
    openWorkbench,
    closeWorkbench,
    setConnectModal,
    setActiveModal,
    setMobileNewSheetOpen,
    theme,
    toggleTheme,
    nowMs,
  } = useStore();

  const [archivedOpen, setArchivedOpen] = useState(false);
  const [filterOpen, setFilterOpen] = useState(false);
  const [configSheetOpen, setConfigSheetOpen] = useState(false);
  const [toolsSheetTab, setToolsSheetTab] = useState<WorkbenchTab | null>(null);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);

  // Sync workbench requests from inside Timeline (e.g. tapping inline subagent cards or file diff pills)
  // straight into the full-screen Mobile Tools Sheet.
  useEffect(() => {
    if (workbenchOpen && activeSession) {
      setToolsSheetTab(workbenchTab);
    }
  }, [workbenchOpen, workbenchTab, inspectTarget, activeSession]);

  useEffect(() => {
    setMoreMenuOpen(false);
    if (!activeSession) {
      setToolsSheetTab(null);
    }
  }, [activeSession]);

  const filters = useMemo(
    () => ({ query: filterQuery, repo: filterRepo, machine: filterMachine }),
    [filterQuery, filterRepo, filterMachine]
  );

  const addresses = useAddresses();
  const inbox = useMemo(
    () =>
      buildInboxEntries(
        sessions,
        eventsBySession,
        unreadDoneIds,
        filters,
        info?.node_id,
        info?.cwd
      ),
    [sessions, eventsBySession, unreadDoneIds, filters, info?.node_id, info?.cwd]
  );

  const machineGroups = useMemo(
    () =>
      buildMachineGroups(
        sessions,
        eventsBySession,
        unreadDoneIds,
        hostPeers,
        filters,
        info?.node_id,
        info?.cwd
      ),
    [sessions, eventsBySession, unreadDoneIds, hostPeers, filters, info?.node_id, info?.cwd]
  );

  // Thread View when a session is selected
  if (activeSession) {
    const isRunning = activeSession.state === "running";
    const isArchived = Boolean(activeSession.archived_at_ms);
    const diff = diffBySession.get(activeSession.session_id);
    const fileCount = diff?.files?.length || 0;
    const desc = getPeerDrivers(activeSession.owner_node).find((d) => d.name === activeSession.driver) || null;
    const shortModel = formatModelDisplay(desc, activeSession.model).replace(/^Claude\s+/i, "");
    const effectivePerm = formatPermissionLabel(
      activeSession.permission_mode || settings.default_permission_mode
    );
    const usage = computeSessionUsage(
      eventsBySession.get(activeSession.session_id) || [],
      activeSession
    );
    const ctxPct =
      usage.contextTokens !== null && usage.contextWindow && usage.contextWindow > 0
        ? Math.min(100, Math.round((usage.contextTokens / usage.contextWindow) * 100))
        : null;
    const ctxTone =
      ctxPct !== null && ctxPct >= 85
        ? "var(--w-red)"
        : ctxPct !== null && ctxPct >= 70
          ? "var(--w-amber)"
          : "var(--w-muted)";

    return (
      <div className="flex flex-col h-full w-full">
        {/* Single 48px Thread Header (Archive ALWAYS visible!) */}
        <header
          className="flex items-center justify-between gap-1.5 px-2 h-12 border-b shrink-0 safe-top"
          style={{ borderColor: "var(--w-border)", background: "var(--w-bg)" }}
        >
          <button
            type="button"
            onClick={() => {
              closeWorkbench();
              selectSession(null);
            }}
            className="w-btn w-btn-ghost h-10 px-2 shrink-0"
            aria-label="Back to Inbox"
          >
            <ArrowLeft size={16} />
            <span className="text-xs">Inbox</span>
          </button>

          <div className="flex items-center gap-1.5 min-w-0 flex-1 justify-center">
            <StatusGlyph
              kind={
                activeSession.pending_approvals > 0 || activeSession.state === "waiting_approval"
                  ? "needs_you"
                  : activeSession.state === "running"
                    ? "working"
                    : activeSession.state === "failed"
                      ? "error"
                      : "open"
              }
              size={12}
            />
            <span className="text-[13.5px] font-semibold truncate">{activeSession.title}</span>
          </div>

          <div className="flex items-center gap-0.5 shrink-0">
            <button
              type="button"
              onClick={() => archiveSession(activeSession.session_id, !isArchived)}
              className="w-btn w-btn-ghost w-btn-icon w-10 h-10"
              aria-label={isArchived ? "Restore session" : "Archive session"}
              title={isArchived ? "Restore" : "Archive"}
            >
              {isArchived ? <ArchiveRestore size={16} /> : <Archive size={16} />}
            </button>
            <button
              type="button"
              onClick={() => setMoreMenuOpen((v) => !v)}
              className="w-btn w-btn-ghost w-btn-icon w-10 h-10"
              aria-label="More options"
            >
              <MoreHorizontal size={16} />
            </button>
          </div>
        </header>

        {/* Compact overflow drawer on mobile */}
        {moreMenuOpen && (
          <div
            className="px-3 py-2 border-b flex items-center gap-2 flex-wrap text-xs"
            style={{ background: "var(--w-bg-elev)", borderColor: "var(--w-border)" }}
          >
            <button
              type="button"
              disabled={isRunning}
              className="w-btn w-btn-sm"
              onClick={() => {
                setMoreMenuOpen(false);
                compactSession(activeSession.session_id);
              }}
            >
              <Minimize2 size={12} />
              <span>Compact</span>
            </button>
            <button
              type="button"
              className="w-btn w-btn-sm"
              onClick={() => {
                setMoreMenuOpen(false);
                setActiveModal({ kind: "move", sessionId: activeSession.session_id });
              }}
            >
              Move
            </button>
            <button
              type="button"
              className="w-btn w-btn-sm"
              onClick={() => {
                setMoreMenuOpen(false);
                setActiveModal({ kind: "fork", sessionId: activeSession.session_id });
              }}
            >
              Fork
            </button>
            <button
              type="button"
              className="w-btn w-btn-sm"
              onClick={() => {
                setMoreMenuOpen(false);
                setActiveModal({ kind: "rename", sessionId: activeSession.session_id });
              }}
            >
              Rename
            </button>
            <button
              type="button"
              className="w-btn w-btn-sm"
              onClick={() => {
                setMoreMenuOpen(false);
                setMobileNewSheetOpen(true);
              }}
            >
              + New
            </button>
            {(ctxPct !== null || usage.costUsd > 0) && (
              <span className="ml-auto text-[11px] w-mono" style={{ color: ctxTone }}>
                {ctxPct !== null ? `${ctxPct}% ctx` : ""}
                {ctxPct !== null && usage.costUsd > 0 ? " · " : ""}
                {usage.costUsd > 0 ? `$${usage.costUsd.toFixed(usage.costUsd < 0.01 ? 4 : 2)}` : ""}
              </span>
            )}
          </div>
        )}

        {/* Thread Timeline */}
        <TaskBar />
        <Timeline key={"timeline-" + activeSession.session_id} compactMobile />

        {/* Thumb-Zone Utility Bar right above Composer */}
        <div
          className="flex items-center justify-between gap-1.5 px-2.5 py-1.5 border-t shrink-0"
          style={{ borderColor: "var(--w-border)", background: "var(--w-bg-elev)" }}
        >
          <button
            type="button"
            onClick={() => setConfigSheetOpen(true)}
            title={activeSession.model || undefined}
            className="w-btn w-btn-xs h-8 px-2.5 max-w-[58%] truncate"
          >
            <Settings2 size={12} className="shrink-0 w-muted" />
            <span className="truncate">
              {shortModel} · {effectivePerm}
            </span>
            {ctxPct !== null && (
              <span className="text-[10.5px] w-mono shrink-0" style={{ color: ctxTone }}>
                · {ctxPct}%
              </span>
            )}
          </button>

          <div className="flex items-center gap-1.5">
            {isRunning && (
              <button
                type="button"
                onClick={() => interruptSession(activeSession.session_id)}
                className="w-btn w-btn-danger w-btn-xs h-8 px-2.5"
              >
                <Square size={10} fill="currentColor" />
                <span>Stop</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => setToolsSheetTab("diff")}
              className="w-btn w-btn-xs h-8 px-2.5"
            >
              <FileDiff size={12} />
              <span>Tools{fileCount > 0 ? ` (${fileCount})` : ""}</span>
            </button>
          </div>
        </div>

        {/* 16px Mobile Composer */}
        <Composer key={"composer-" + activeSession.session_id} mobile />

        {configSheetOpen && <MobileConfigSheet onClose={() => setConfigSheetOpen(false)} />}

        {/* Full-screen Mobile Tools Sheet (Diff | Terminal | Preview | Inspect) */}
        {toolsSheetTab && (
          <div className="fixed inset-0 z-50 flex flex-col" style={{ background: "var(--w-bg)" }}>
            <div
              className="flex items-center justify-between px-2.5 h-12 border-b shrink-0 safe-top"
              style={{ borderColor: "var(--w-border)", background: "var(--w-bg-elev)" }}
            >
              <div className="flex items-center gap-1 overflow-x-auto">
                {(["task", "diff", "terminal", "preview", "inspect"] as WorkbenchTab[]).filter(t => t !== "inspect" || inspectTarget).map((t) => (
                  <button
                    key={t}
                    type="button"
                    onClick={() => { setToolsSheetTab(t); openWorkbench(t); }}
                    className="px-2.5 h-8 rounded-md text-xs font-medium capitalize"
                    style={{
                      background: toolsSheetTab === t ? "var(--w-bg-active)" : "transparent",
                      color: toolsSheetTab === t ? "var(--w-text)" : "var(--w-muted)",
                    }}
                  >
                    {t}
                  </button>
                ))}
              </div>
              <button
                type="button"
                onClick={() => {
                  setToolsSheetTab(null);
                  closeWorkbench();
                }}
                className="w-btn w-btn-ghost w-btn-icon w-10 h-10"
                aria-label="Close tools"
              >
                <X size={17} />
              </button>
            </div>
            <div className="flex-1 flex flex-col min-h-0">
              {toolsSheetTab === "task" && <TaskPanel />}
              {toolsSheetTab === "diff" && <DiffPanel mobile />}
              {toolsSheetTab === "terminal" && <TerminalPanel />}
              {toolsSheetTab === "preview" && <PreviewPanel />}
              {toolsSheetTab === "inspect" && <InspectPanel />}
            </div>
          </div>
        )}
      </div>
    );
  }

  // Inbox Home Screen (default mobile entry point)
  const renderSection = (bucket: InboxBucket, label: string, entries: InboxGroupEntry[], tone?: string) => {
    if (entries.length === 0) return null;
    return (
      <section className="space-y-2">
        <div className="flex items-center justify-between px-1">
          <span className="text-[11.5px] font-semibold uppercase tracking-wider" style={{ color: tone || "var(--w-muted)" }}>
            {label}
          </span>
          <span className="text-[11.5px] w-mono w-muted">{entries.length}</span>
        </div>
        <div className="space-y-2">
          {entries.map((entry) => (
            <MobileInboxCard
              key={entry.session.session_id}
              entry={entry}
              nowMs={nowMs}
              onOpen={() => selectSession(entry.session.session_id)}
              onArchive={() => archiveSession(entry.session.session_id, bucket !== "archived")}
              onInspectChild={async (child) => {
                await selectSession(entry.session.session_id);
                if (child.kind === "linked") {
                  openWorkbench("inspect", { inspect: { kind: "linked", sessionId: child.session.session_id } });
                } else {
                  openWorkbench("inspect", {
                    inspect: {
                      kind: "subagent",
                      parentSessionId: entry.session.session_id,
                      callId: child.subagent.callId,
                    },
                  });
                }
                setToolsSheetTab("inspect");
              }}
            />
          ))}
        </div>
      </section>
    );
  };

  const onlineMachines = hostPeers.filter((p) => p.is_local || p.online).length;

  return (
    <div className="flex flex-col h-full w-full relative" style={{ background: "var(--w-bg-elev)" }}>
      {/* Sticky Inbox Header */}
      <header
        className="px-3.5 pt-2.5 pb-2.5 border-b space-y-2 shrink-0 safe-top"
        style={{ borderColor: "var(--w-border)", background: "var(--w-bg)" }}
      >
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <WispLogo size={22} />
            <span className="text-base font-semibold tracking-tight">
              {viewMode === "machine" ? "Machines" : viewMode === "project" ? "Projects" : "Inbox"}
            </span>
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => setConnectModal({ tab: "machines" })}
              className="w-btn w-btn-ghost h-9 px-2 text-xs"
            >
              <span className="w-2 h-2 rounded-full" style={{ background: "var(--w-green)" }} />
              <span>{onlineMachines}/{Math.max(1, hostPeers.length)}</span>
            </button>
            <button
              type="button"
              onClick={() => setFilterOpen((o) => !o)}
              className="w-btn w-btn-ghost w-btn-icon w-9 h-9"
              style={{ color: filterRepo || filterMachine ? "var(--w-accent-text)" : undefined }}
              aria-label="Filter inbox"
            >
              <Filter size={16} />
            </button>
            <button
              type="button"
              onClick={toggleTheme}
              className="w-btn w-btn-ghost w-btn-icon w-9 h-9"
              aria-label="Toggle theme"
            >
              {theme === "dark" ? <Sun size={16} /> : <Moon size={16} />}
            </button>
          </div>
        </div>

        {/* 16px Search input + Inbox | Machines switch */}
        <div className="relative">
          <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 w-muted pointer-events-none" />
          <input
            type="text"
            value={filterQuery}
            onChange={(e) => setFilterQuery(e.target.value)}
            placeholder="Search sessions…"
            className="w-input pl-9 pr-8 h-9 text-[16px]"
          />
          {filterQuery && (
            <button
              type="button"
              onClick={() => setFilterQuery("")}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 w-muted"
              aria-label="Clear search"
            >
              <X size={14} />
            </button>
          )}
        </div>

        <div className="grid grid-cols-3 w-segment text-[12.5px]">
          <button
            type="button"
            onClick={() => setViewMode("status")}
            data-active={viewMode === "status"}
            className="w-segment-item py-1"
          >
            Inbox
          </button>
          <button type="button" onClick={() => setViewMode("project")}
            data-active={viewMode === "project"} className="w-segment-item py-1">Projects</button>
          <button
            type="button"
            onClick={() => setViewMode("machine")}
            data-active={viewMode === "machine"}
            className="w-segment-item py-1"
          >
            Machines
          </button>
        </div>

        {filterOpen && (
          <div className="flex items-center gap-1.5 flex-wrap pt-1">
            {inbox.repos.map((r) => (
              <button
                key={r}
                type="button"
                onClick={() => setFilterRepo(filterRepo === r ? null : r)}
                className={`w-btn w-btn-xs h-7 ${filterRepo === r ? "w-btn-primary" : ""}`}
              >
                {r}
              </button>
            ))}
            {inbox.machines.map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => setFilterMachine(filterMachine === m ? null : m)}
                className={`w-btn w-btn-xs h-7 ${filterMachine === m ? "w-btn-primary" : ""}`}
              >
                @{m}
              </button>
            ))}
          </div>
        )}
      </header>

      <ControlLinks />
      {/* Scrollable Inbox / Machines Feed */}
      <div className="flex-1 overflow-y-auto px-3.5 pt-3 pb-24 space-y-5">
        {viewMode === "project" ? <Projects /> : viewMode === "status" ? (
          <>
            <Decisions />
            <AgentLinks />
            {renderSection("needs_you", "Needs you", inbox.buckets.needs_you, "var(--w-amber)")}
            {renderSection("ready", "Ready", inbox.buckets.ready, "var(--w-blue)")}
            {renderSection("working", "Working", inbox.buckets.working, "var(--w-green)")}
            {renderSection("open", "Recent", inbox.buckets.open.filter(e=> e.children.length || filterRepo || filterQuery ||
              !addresses.some(a=>a.agent.session_id===e.session.session_id)))}

            {inbox.totalActive === 0 && (
              <div className="py-14 text-center space-y-3">
                <WispLogo size={36} />
                <div className="text-sm font-medium">All caught up</div>
                <div className="text-xs w-muted">Tap + New to kick off an agent session.</div>
              </div>
            )}

            {inbox.buckets.archived.length > 0 && (
              <div className="pt-2 border-t" style={{ borderColor: "var(--w-border)" }}>
                <button
                  type="button"
                  onClick={() => setArchivedOpen((v) => !v)}
                  className="flex items-center justify-between w-full py-2 text-xs font-medium uppercase tracking-wider w-muted"
                >
                  <span className="flex items-center gap-1.5">
                    {archivedOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                    Archived ({inbox.buckets.archived.length})
                  </span>
                </button>
                {archivedOpen && (
                  <div className="space-y-2 mt-1">
                    {inbox.buckets.archived.map((entry) => (
                      <MobileInboxCard
                        key={entry.session.session_id}
                        entry={entry}
                        nowMs={nowMs}
                        onOpen={() => selectSession(entry.session.session_id)}
                        onArchive={() => archiveSession(entry.session.session_id, false)}
                        onInspectChild={() => selectSession(entry.session.session_id)}
                      />
                    ))}
                  </div>
                )}
              </div>
            )}
          </>
        ) : (
          <div className="space-y-5">
            {machineGroups.map(({ peer, entries }) => {
              const online = Boolean(peer.is_local || peer.online);
              return (
                <section key={peer.endpoint_id} className="space-y-2">
                  <div className="flex items-center justify-between px-1">
                    <div className="flex items-center gap-2 min-w-0">
                      <span
                        className="w-2 h-2 rounded-full shrink-0"
                        style={{ background: online ? "var(--w-green)" : "var(--w-muted)" }}
                      />
                      <span className="text-[12.5px] font-semibold truncate">@{peer.label}</span>
                      {peer.is_local && <span className="text-[11px] w-muted">local</span>}
                    </div>
                    <span className="text-[11.5px] w-mono w-muted">{entries.length}</span>
                  </div>
                  <MachineInfo peer={peer} />
                  {entries.length > 0 ? (
                    <div className="space-y-2">
                      {entries.map((entry) => (
                        <MobileInboxCard
                          key={entry.session.session_id}
                          entry={entry}
                          nowMs={nowMs}
                          inMachineView
                          onOpen={() => selectSession(entry.session.session_id)}
                          onArchive={() => archiveSession(entry.session.session_id, true)}
                          onInspectChild={async (child) => {
                            await selectSession(entry.session.session_id);
                            if (child.kind === "linked") {
                              openWorkbench("inspect", { inspect: { kind: "linked", sessionId: child.session.session_id } });
                            } else {
                              openWorkbench("inspect", {
                                inspect: {
                                  kind: "subagent",
                                  parentSessionId: entry.session.session_id,
                                  callId: child.subagent.callId,
                                },
                              });
                            }
                            setToolsSheetTab("inspect");
                          }}
                        />
                      ))}
                    </div>
                  ) : (
                    <div className="px-2 py-2 text-xs w-muted">No active sessions</div>
                  )}
                </section>
              );
            })}
          </div>
        )}
      </div>

      {/* Floating Monochrome Neutral Studio + New Dispatch FAB */}
      <button
        type="button"
        onClick={() => setMobileNewSheetOpen(true)}
        className="fixed right-4 bottom-5 z-30 flex items-center gap-2 px-4 h-12 rounded-full font-medium text-sm safe-bottom transition-transform active:scale-95"
        style={{
          background: "var(--w-cta-bg)",
          color: "var(--w-cta-ink)",
          boxShadow: "var(--w-shadow-fab)",
        }}
      >
        <Plus size={18} />
        <span>New</span>
      </button>
    </div>
  );
}
