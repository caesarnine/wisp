import { AgentLinks, ControlLinks, useAddresses } from "../work/ControlCenter";
import { Decisions, MachineInfo, Projects } from "../work/Navigation";
import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  driverShortTag,
  formatElapsed,
  formatPermissionDesc,
  formatPermissionLabel,
  formatRelativeTime,
  formatStateLabel,
} from "../api";
import { useStore } from "../store";
import type { ChildRowItem, InboxBucket } from "../types";
import {
  buildInboxEntries,
  buildMachineGroups,
  childIsWorking,
  childNeedsAttention,
  getLatestActivityLabel,
  type InboxGroupEntry,
} from "../utils/inbox";
import {
  Archive,
  ArchiveRestore,
  Check,
  ChevronDown,
  ChevronRight,
  CornerDownRight,
  Filter,
  Moon,
  PanelLeft,
  Plus,
  Search,
  Smartphone,
  StatusGlyph,
  Sun,
  WispLogo,
  X,
  Zap,
} from "./Icons";

const GLOBAL_MODES = ["auto", "accept_edits", "ask", "plan", "bypass"];

export function Sidebar() {
  const {
    info,
    settings,
    hostPeers,
    sessions,
    eventsBySession,
    unreadDoneIds,
    activeSessionId,
    selectSession,
    viewMode,
    setViewMode,
    filterQuery,
    setFilterQuery,
    filterRepo,
    setFilterRepo,
    filterMachine,
    setFilterMachine,
    setSidebarCollapsed,
    theme,
    toggleTheme,
    nowMs,
    openWorkbench,
    archiveSession,
    updateGlobalSettings,
    setConnectModal,
    setActiveModal,
  } = useStore();

  const [filterPopoverOpen, setFilterPopoverOpen] = useState(false);
  const [settingsPopoverOpen, setSettingsPopoverOpen] = useState(false);
  const [archivedExpanded, setArchivedExpanded] = useState(false);
  const [expandedChildParents, setExpandedChildParents] = useState<Set<string>>(() => new Set());

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const filterPopRef = useRef<HTMLDivElement | null>(null);
  const settingsPopRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (filterPopRef.current && !filterPopRef.current.contains(e.target as Node)) {
        setFilterPopoverOpen(false);
      }
      if (settingsPopRef.current && !settingsPopRef.current.contains(e.target as Node)) {
        setSettingsPopoverOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, []);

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

  const onlineMachines = hostPeers.filter((p) => p.is_local || p.online).length;
  const totalMachines = Math.max(1, hostPeers.length);
  const anyDriverNeedsAttention = useMemo(() => {
    const drivers = (info?.drivers || []).filter((d) => d.name !== "mock");
    return drivers.some((d) => d.health === "needs_auth" || d.health === "broken");
  }, [info]);

  const activeFilterCount = (filterRepo ? 1 : 0) + (filterMachine ? 1 : 0);

  const toggleParentChildren = (parentId: string) => {
    setExpandedChildParents((prev) => {
      const next = new Set(prev);
      if (next.has(parentId)) next.delete(parentId);
      else next.add(parentId);
      return next;
    });
  };

  const handleInspectChild = async (parentId: string, child: ChildRowItem) => {
    if (activeSessionId !== parentId) {
      await selectSession(parentId);
    }
    if (child.kind === "linked") {
      openWorkbench("inspect", { inspect: { kind: "linked", sessionId: child.session.session_id } });
    } else {
      openWorkbench("inspect", {
        inspect: { kind: "subagent", parentSessionId: parentId, callId: child.subagent.callId },
      });
    }
  };

  const renderChildTree = (entry: InboxGroupEntry) => {
    const { session, children } = entry;
    if (children.length === 0) return null;

    const isFocused = activeSessionId === session.session_id;
    const manuallyExpanded = expandedChildParents.has(session.session_id);
    const hasActiveChild = children.some((c) => childIsWorking(c) || childNeedsAttention(c));

    if (!isFocused && !manuallyExpanded && !hasActiveChild) {
      return (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            toggleParentChildren(session.session_id);
          }}
          className="flex items-center gap-1.5 pl-6 pr-2.5 py-1 text-[11.5px] w-muted hover:text-[var(--w-text)] w-full text-left rounded-md transition-colors"
        >
          <CornerDownRight size={11} />
          <span>{children.length} {children.length === 1 ? "agent" : "agents"} done</span>
          <ChevronRight size={11} />
        </button>
      );
    }

    const cap = manuallyExpanded ? children.length : 5;
    const visible = children.slice(0, cap);
    const remaining = children.length - visible.length;

    return (
      <div className="ml-4 pl-2.5 pr-1 pb-1 space-y-0.5 border-l" style={{ borderColor: "var(--w-border)" }}>
        {visible.map((child) => {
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
              onClick={(e) => {
                e.stopPropagation();
                handleInspectChild(session.session_id, child);
              }}
              className="group flex items-center gap-1.5 w-full px-2 py-1 rounded-md text-left text-[12px] w-row-hover transition-colors"
              title={
                isLinked
                  ? `Linked session on @${child.session.owner_name} (${child.session.driver})`
                  : `Subagent (${child.subagent.agentType})`
              }
            >
              <StatusGlyph kind={glyphKind} size={11} />
              <span className="truncate flex-1 w-text-secondary group-hover:text-[var(--w-text)]">
                {title}
              </span>
              {isLinked ? (
                <span className="text-[10.5px] w-mono w-muted shrink-0">
                  {crossMachine
                    ? `@${child.session.owner_name}`
                    : driverShortTag(child.session.driver)}
                </span>
              ) : (
                <span className="text-[10.5px] w-mono w-muted shrink-0">sub</span>
              )}
            </button>
          );
        })}
        {remaining > 0 && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              toggleParentChildren(session.session_id);
            }}
            className="px-2 py-0.5 text-[11px] w-muted hover:text-[var(--w-text)]"
          >
            +{remaining} more…
          </button>
        )}
      </div>
    );
  };

  const renderSessionRow = (entry: InboxGroupEntry, inMachineView = false) => {
    const { session, bucket, repoName, parentSession } = entry;
    const isActive = activeSessionId === session.session_id;
    const isArchived = bucket === "archived";
    const events = eventsBySession.get(session.session_id) || [];

    const fallbackSubtitle = repoName || formatStateLabel(session.state).toLowerCase();
    const subtitle =
      bucket === "working"
        ? getLatestActivityLabel(session, events) || fallbackSubtitle
        : session.last_summary || fallbackSubtitle;

    const timeBadge =
      bucket === "working" && session.turn_started_at_ms
        ? formatElapsed(session.turn_started_at_ms, nowMs)
        : formatRelativeTime(session.updated_at_ms, nowMs);

    return (
      <div key={session.session_id} className="rounded-lg">
        <div
          role="button"
          tabIndex={0}
          onClick={() => selectSession(session.session_id)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              selectSession(session.session_id);
            }
          }}
          className={`group relative flex flex-col gap-0.5 px-2.5 py-2 rounded-lg cursor-pointer transition-colors ${
            isActive ? "" : "w-row-hover"
          }`}
          style={{
            background: isActive ? "var(--w-sidebar-active-bg)" : undefined,
            boxShadow: isActive
              ? "inset 0 0 0 1px var(--w-sidebar-active-border), var(--w-sidebar-active-shadow)"
              : undefined,
          }}
        >
          {isActive && (
            <span
              className="absolute left-1 top-2.5 bottom-2.5 w-[2px] rounded-full opacity-70"
              style={{ background: "var(--w-text)" }}
            />
          )}
          <div className="flex items-center gap-2 min-w-0">
            <StatusGlyph kind={bucket} size={13} />
            <span
              className={`truncate flex-1 text-[13px] tracking-[-0.005em] ${
                bucket === "ready" || bucket === "needs_you" || isActive ? "font-medium" : "font-normal"
              }`}
              style={{ color: isArchived ? "var(--w-muted)" : "var(--w-text)" }}
            >
              {session.title}
            </span>
            <span className="text-[11px] w-mono w-muted shrink-0 group-hover:hidden">
              {timeBadge}
            </span>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                archiveSession(session.session_id, !isArchived);
              }}
              className="hidden group-hover:inline-flex items-center justify-center w-5 h-5 rounded hover:bg-[var(--w-bg-panel)] w-muted hover:text-[var(--w-text)] shrink-0"
              title={isArchived ? "Restore from archive" : "Archive (e)"}
              aria-label={isArchived ? "Restore session" : "Archive session"}
            >
              {isArchived ? <ArchiveRestore size={12} /> : <Archive size={12} />}
            </button>
          </div>

          <div className="flex items-center gap-1.5 pl-5 min-w-0">
            <span className="truncate flex-1 text-[11.5px] w-muted">
              {inMachineView && parentSession ? (
                <span className="inline-flex items-center gap-1 truncate max-w-full">
                  <CornerDownRight size={10} className="shrink-0 opacity-80" />
                  <span className="truncate">
                    from {parentSession.title}
                  </span>
                </span>
              ) : (
                subtitle
              )}
            </span>
            <span className="text-[10.5px] w-mono w-muted shrink-0 opacity-85">
              {!inMachineView && <span className="inline-block max-w-20 truncate align-bottom">@{session.owner_name} · </span>} {driverShortTag(session.driver)}
            </span>
          </div>
        </div>
        {renderChildTree(entry)}
      </div>
    );
  };

  const renderBucket = (key: InboxBucket, label: string, entries: InboxGroupEntry[], toneColor?: string) => {
    if (entries.length === 0) return null;
    return (
      <div className="mb-3.5">
        <div className="flex items-center justify-between px-2.5 mb-1.5">
          <span
            className="text-[10.5px] font-semibold uppercase tracking-[0.07em]"
            style={{ color: toneColor || "var(--w-muted)" }}
          >
            {label}
          </span>
          <span className="text-[11px] w-mono w-muted">{entries.length}</span>
        </div>
        <div className="space-y-0.5">{entries.map((e) => renderSessionRow(e, false))}</div>
      </div>
    );
  };

  return (
    <aside
      className="flex flex-col h-full shrink-0 border-r"
      style={{
        width: 276,
        background: "var(--w-bg-elev)",
        borderColor: "var(--w-border)",
      }}
    >
      {/* Top Bar (54px aligned cleanly with SessionHeader & WorkbenchDrawer) */}
      <div
        className="flex items-center justify-between px-3 h-[54px] shrink-0 border-b"
        style={{ borderColor: "var(--w-border)" }}
      >
        <button
          type="button"
          onClick={() => selectSession(null)}
          className="flex items-center gap-2 rounded-md px-1.5 py-1 hover:bg-[var(--w-bg-hover)] transition-colors"
          title="Wisp Home / New Session"
        >
          <WispLogo size={20} />
          <span className="font-semibold text-[14px] tracking-[-0.015em]">wisp</span>
        </button>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => selectSession(null)}
            className="w-btn w-btn-primary w-btn-sm h-7 px-2.5 rounded-md"
            title="New session (⌘N)"
          >
            <Plus size={12.5} />
            <span>New</span>
          </button>
          <button
            type="button"
            onClick={() => setSidebarCollapsed(true, true)}
            className="w-btn w-btn-ghost w-btn-icon h-7 w-7"
            title="Collapse sidebar (⌘\)"
            aria-label="Collapse sidebar"
          >
            <PanelLeft size={14} />
          </button>
        </div>
      </div>

      {/* Search + Composable Filter + Inbox | Machines Toggle */}
      <div className="px-2.5 pt-2.5 pb-2.5 space-y-2 shrink-0">
        <div className="flex items-center gap-1.5">
          <div className="relative flex-1">
            <Search
              size={13}
              className="absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
              style={{ color: "var(--w-muted)" }}
            />
            <input
              ref={searchInputRef}
              type="text"
              value={filterQuery}
              onChange={(e) => setFilterQuery(e.target.value)}
              placeholder="Search sessions…"
              className="w-input pl-8 pr-6 py-1 text-[12.5px] h-[30px]"
              aria-label="Filter sessions"
            />
            {filterQuery && (
              <button
                type="button"
                onClick={() => setFilterQuery("")}
                className="absolute right-2 top-1/2 -translate-y-1/2 w-muted hover:text-[var(--w-text)]"
                aria-label="Clear search"
              >
                <X size={12} />
              </button>
            )}
          </div>

          <div className="relative" ref={filterPopRef}>
            <button
              type="button"
              onClick={() => setFilterPopoverOpen((o) => !o)}
              className="w-btn w-btn-sm h-[30px] px-2"
              style={{
                borderColor: activeFilterCount > 0 ? "var(--w-accent-border)" : undefined,
                background: activeFilterCount > 0 ? "var(--w-accent-soft)" : undefined,
                color: activeFilterCount > 0 ? "var(--w-accent-text)" : "var(--w-text-secondary)",
              }}
              aria-expanded={filterPopoverOpen}
              title="Filter by repository or machine"
            >
              <Filter size={12} />
              {activeFilterCount > 0 && <span className="text-[11px] w-mono">{activeFilterCount}</span>}
            </button>

            {filterPopoverOpen && (
              <div
                className="absolute right-0 mt-1.5 w-60 rounded-lg border p-3 space-y-3 z-40"
                style={{
                  background: "var(--w-bg-panel)",
                  borderColor: "var(--w-border-strong)",
                  boxShadow: "var(--w-shadow)",
                }}
              >
                {inbox.repos.length > 0 && (
                  <div>
                    <div className="text-[11px] font-medium w-muted mb-1.5">Repository</div>
                    <div className="flex flex-wrap gap-1">
                      <button
                        type="button"
                        onClick={() => setFilterRepo(null)}
                        className={`w-btn w-btn-xs ${!filterRepo ? "w-btn-primary" : ""}`}
                      >
                        All
                      </button>
                      {inbox.repos.map((r) => (
                        <button
                          key={r}
                          type="button"
                          onClick={() => setFilterRepo(filterRepo === r ? null : r)}
                          className={`w-btn w-btn-xs ${filterRepo === r ? "w-btn-primary" : ""}`}
                        >
                          {r}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
                <div>
                  <div className="text-[11px] font-medium w-muted mb-1.5">Machine</div>
                  <div className="flex flex-wrap gap-1">
                    <button
                      type="button"
                      onClick={() => setFilterMachine(null)}
                      className={`w-btn w-btn-xs ${!filterMachine ? "w-btn-primary" : ""}`}
                    >
                      All
                    </button>
                    {inbox.machines.map((m) => (
                      <button
                        key={m}
                        type="button"
                        onClick={() => setFilterMachine(filterMachine === m ? null : m)}
                        className={`w-btn w-btn-xs ${filterMachine === m ? "w-btn-primary" : ""}`}
                      >
                        @{m}
                      </button>
                    ))}
                  </div>
                </div>
                {activeFilterCount > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setFilterRepo(null);
                      setFilterMachine(null);
                    }}
                    className="text-[11px] w-muted hover:text-[var(--w-text)] underline"
                  >
                    Reset filters
                  </button>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Active facet chips */}
        {activeFilterCount > 0 && (
          <div className="flex items-center gap-1 flex-wrap">
            {filterRepo && (
              <span
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] border"
                style={{
                  background: "var(--w-accent-soft)",
                  borderColor: "var(--w-accent-border)",
                  color: "var(--w-accent-text)",
                }}
              >
                {filterRepo}
                <button type="button" onClick={() => setFilterRepo(null)} aria-label="Remove repo filter">
                  <X size={10} />
                </button>
              </span>
            )}
            {filterMachine && (
              <span
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] border"
                style={{
                  background: "var(--w-accent-soft)",
                  borderColor: "var(--w-accent-border)",
                  color: "var(--w-accent-text)",
                }}
              >
                @{filterMachine}
                <button type="button" onClick={() => setFilterMachine(null)} aria-label="Remove machine filter">
                  <X size={10} />
                </button>
              </span>
            )}
          </div>
        )}

        {/* Quiet Inbox | Machines view toggle */}
        <div className="grid grid-cols-3 w-segment text-[12px]">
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
      </div>

      {/* Scrollable Session List */}
      <div className="flex-1 overflow-y-auto px-2 pb-3">
        {viewMode === "project" ? <Projects /> : viewMode === "status" ? (
          <>
            <Decisions />
            <AgentLinks />
            {renderBucket("needs_you", "Needs you", inbox.buckets.needs_you, "var(--w-amber)")}
            {renderBucket("ready", "Ready", inbox.buckets.ready, "var(--w-blue)")}
            {renderBucket("working", "Working", inbox.buckets.working, "var(--w-green)")}
            {renderBucket("open", "Recent", inbox.buckets.open.filter(e=> e.children.length || filterRepo || filterQuery ||
              !addresses.some(a=>a.agent.session_id===e.session.session_id)))}

            {inbox.totalActive === 0 && (
              <div className="px-3 py-10 text-center text-xs w-muted">
                {filterQuery || activeFilterCount > 0
                  ? "No sessions match your filters."
                  : "Inbox is clear. Start a new agent session."}
              </div>
            )}

            {/* Collapsible Archive section */}
            {inbox.buckets.archived.length > 0 && (
              <div className="mt-3 pt-2.5 border-t" style={{ borderColor: "var(--w-border)" }}>
                <button
                  type="button"
                  onClick={() => setArchivedExpanded((v) => !v)}
                  className="flex items-center justify-between w-full px-2.5 py-1 rounded text-[10.5px] font-semibold uppercase tracking-[0.07em] w-muted hover:text-[var(--w-text)]"
                >
                  <span className="flex items-center gap-1.5">
                    {archivedExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                    Archived
                  </span>
                  <span className="w-mono">{inbox.buckets.archived.length}</span>
                </button>
                {archivedExpanded && (
                  <div className="mt-1 space-y-0.5">
                    {inbox.buckets.archived.map((e) => renderSessionRow(e, false))}
                  </div>
                )}
              </div>
            )}
          </>
        ) : (
          <div className="space-y-4">
            {machineGroups.map(({ peer, entries }) => {
              const online = Boolean(peer.is_local || peer.online);
              return (
                <div key={peer.endpoint_id}>
                  <div className="flex items-center justify-between px-2.5 mb-1.5">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span
                        className="w-2 h-2 rounded-full shrink-0"
                        style={{ background: online ? "var(--w-green)" : "var(--w-muted)" }}
                      />
                      <span className="text-[11.5px] font-semibold truncate tracking-[-0.005em]">
                        @{peer.label}
                      </span>
                      {peer.is_local && (
                        <span
                          className="text-[10px] px-1.5 py-[1px] rounded-full w-muted border"
                          style={{ background: "var(--w-bg-surface)", borderColor: "var(--w-border)" }}
                        >
                          local
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      {peer.is_local && hostPeers.length > 1 && entries.length > 0 && (
                        <button
                          type="button"
                          onClick={() => setActiveModal({ kind: "drain", sourceNodeId: peer.endpoint_id })}
                          className="text-[10.5px] w-muted hover:text-[var(--w-text)] px-1.5 py-0.5 rounded border border-transparent hover:border-[var(--w-border)] hover:bg-[var(--w-bg-hover)] transition-colors"
                          title="Move all local sessions to another machine"
                        >
                          Drain
                        </button>
                      )}
                      <span className="text-[11px] w-mono w-muted min-w-[14px] text-right">
                        {entries.length}
                      </span>
                    </div>
                  </div>
                  <MachineInfo peer={peer} />
                  {entries.length > 0 ? (
                    <div className="space-y-0.5">
                      {entries.map((e) => renderSessionRow(e, true))}
                    </div>
                  ) : (
                    <div className="px-2.5 py-1.5 text-[11.5px] w-muted opacity-80">
                      No active sessions
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      <ControlLinks />
      {/* Interactive Footer: Machines | Global Default Approvals | Phone | Theme */}
      <div
        className="px-2.5 py-2 border-t flex items-center justify-between gap-1 shrink-0"
        style={{ borderColor: "var(--w-border)" }}
      >
        <button
          type="button"
          onClick={() => setConnectModal({ tab: anyDriverNeedsAttention ? "agents" : "machines" })}
          className="w-btn w-btn-ghost w-btn-xs gap-1.5 px-1.5 min-w-0"
          title="Machines & coding agents"
        >
          <span
            className="w-2 h-2 rounded-full shrink-0"
            style={{ background: anyDriverNeedsAttention ? "var(--w-amber)" : "var(--w-green)" }}
          />
          <span className="truncate text-[11.5px]">
            {totalMachines <= 1 ? info?.node_name || "local" : `${onlineMachines}/${totalMachines} online`}
          </span>
        </button>

        <div className="flex items-center gap-0.5">
          {/* Interactive Global UserSettings Popover */}
          <div className="relative" ref={settingsPopRef}>
            <button
              type="button"
              onClick={() => setSettingsPopoverOpen((o) => !o)}
              className="w-btn w-btn-ghost w-btn-xs gap-1 px-1.5"
              title="Default approvals & worktree settings for new sessions"
              aria-expanded={settingsPopoverOpen}
            >
              <Zap size={11} style={{ color: "var(--w-muted)" }} />
              <span className="text-[11.5px]">{formatPermissionLabel(settings.default_permission_mode)}</span>
            </button>

            {settingsPopoverOpen && (
              <div
                className="absolute bottom-8 right-0 w-64 rounded-lg border p-3 space-y-3 z-50"
                style={{
                  background: "var(--w-bg-panel)",
                  borderColor: "var(--w-border-strong)",
                  boxShadow: "var(--w-shadow)",
                }}
              >
                <div className="text-[11.5px] font-semibold">New Session Defaults</div>
                <div className="space-y-1">
                  <div className="text-[11px] w-muted">Default approvals</div>
                  {GLOBAL_MODES.map((m) => {
                    const active = settings.default_permission_mode === m;
                    return (
                      <button
                        key={m}
                        type="button"
                        onClick={() => updateGlobalSettings({ default_permission_mode: m })}
                        className="flex items-start gap-2 w-full text-left px-2 py-1.5 rounded-md w-row-hover transition-colors"
                        style={{ background: active ? "var(--w-bg-active)" : undefined }}
                      >
                        <span className="mt-0.5 w-3.5 shrink-0">
                          {active && <Check size={12} style={{ color: "var(--w-text)" }} />}
                        </span>
                        <span className="min-w-0">
                          <span className="block text-[12px] font-medium">{formatPermissionLabel(m)}</span>
                          <span className="block text-[10.5px] w-muted leading-snug">
                            {formatPermissionDesc(m)}
                          </span>
                        </span>
                      </button>
                    );
                  })}
                </div>
                <label
                  className="flex items-center justify-between pt-2 border-t text-[12px] cursor-pointer"
                  style={{ borderColor: "var(--w-border)" }}
                >
                  <span>Isolate git worktree</span>
                  <input
                    type="checkbox"
                    checked={settings.default_worktree}
                    onChange={(e) => updateGlobalSettings({ default_worktree: e.target.checked })}
                    className="accent-[var(--w-accent)]"
                  />
                </label>
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={() => setConnectModal({ tab: "phone" })}
            className="w-btn w-btn-ghost w-btn-icon w-6 h-6"
            title="Pair phone & alerts"
            aria-label="Pair phone"
          >
            <Smartphone size={13} />
          </button>
          <button
            type="button"
            onClick={toggleTheme}
            className="w-btn w-btn-ghost w-btn-icon w-6 h-6"
            title={`Switch to ${theme === "dark" ? "light" : "dark"} theme`}
            aria-label="Toggle theme"
          >
            {theme === "dark" ? <Sun size={13} /> : <Moon size={13} />}
          </button>
        </div>
      </div>
    </aside>
  );
}
