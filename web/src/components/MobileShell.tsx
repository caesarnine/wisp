import { useWideLayout } from "../work/viewport";
import { Overlay } from "./Overlay";
import { useBackLayer } from "../work/back";
import { taskProject, agentWorkspaces } from "../work/model";
import { useEffect, useState } from "react";
import { ArrowLeft, FileDiff, Files, Minimize2, MoreHorizontal, Plus, Settings2, Square } from "lucide-react";
import {
  formatEffortLabel,
  formatPermissionLabel,
  formatModelDisplay,
  formatPermissionDesc,
  formatTokensCompact,
  getEffortOptionsFor,
  getPermissionModesFor,
} from "../api";
import { useStore } from "../store";
import { useWork } from "../work/context";
import { workspaceName } from "../work/model";
import { AttentionButton, TaskBar } from "../work/Navigation";
import { computeSessionUsage } from "../utils/inbox";
import { Check, X } from "./Icons";
import { Composer } from "./Composer";
import { Timeline } from "./Timeline";
import { Sidebar } from "./Sidebar";
import { NewSessionCanvas } from "./NewSessionCanvas";
import { WorkbenchDrawer } from "./WorkbenchDrawer";

function MobileConfigSheet({ onClose }: { onClose: () => void }) {
  const { activeSession, eventsBySession, settings, getPeerDrivers, updateSessionConfig, compactSession } =
    useStore();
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
    <Overlay title="Agent settings" close={onClose} sheet>
      <div
        className="rounded-t-2xl border-t max-h-[82vh] overflow-y-auto p-4 space-y-4 safe-bottom"
        style={{
          background: "var(--w-bg-panel)",
          borderColor: "var(--w-border-strong)",
          boxShadow: "var(--w-shadow)",
        }}
      >
        <div className="flex items-center justify-between">
          <span className="text-sm font-semibold">Session settings</span>
          <button
            type="button"
            onClick={onClose}
            className="w-btn w-btn-ghost w-btn-icon"
            aria-label="Close settings"
          >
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
                  ? `${ctxPct === 0 && usage.contextTokens ? "<1" : ctxPct}% (${formatTokensCompact(usage.contextTokens)}/${formatTokensCompact(usage.contextWindow || 0)})`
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
    </Overlay>
  );
}

export function MobileShell() {
  const {
    activeSession: s,
    selectSession,
    openWorkbench,
    closeWorkbench,
    workbenchOpen,
    setActiveModal,
    setThreadSearchOpen,
    mobileNewSheetOpen,
    settings,
    interruptSession,
  } = useStore();
  const { current, readOnly, open, start, machines, launchHosts, projects } = useWork();
  const wide = useWideLayout();
  const [expanded, expand] = useState(false);
  const split = wide && !expanded;
  const [config, settingsOpen] = useState(false);
  const [more, menu] = useState(false);
  useBackLayer(
    config || more,
    () => {
      settingsOpen(false);
      menu(false);
    },
    3
  );
  useEffect(() => {
    settingsOpen(false);
    menu(false);
  }, [s?.session_id]);
  if (mobileNewSheetOpen)
    return (
      <main className="flex min-h-0 min-w-0 flex-1">
        <NewSessionCanvas mobile />
      </main>
    );
  if (!s || !current)
    return (
      <main className="flex min-h-0 min-w-0 flex-1">
        <h1 className="sr-only">Tasks</h1>
        <Sidebar mobile />
      </main>
    );
  const ws = agentWorkspaces(current, s)[0];
  const locked = readOnly(s.owner_node);
  const back = () => {
    closeWorkbench();
    void selectSession(null);
  };
  return (
    <main className="phone-task" data-split={split && workbenchOpen}>
      <h1 className="sr-only">{current.task.title || current.root.title}</h1>
      <div className="phone-conversation" inert={workbenchOpen && !split}>
        <header className="phone-head">
          <button className="nav-icon" aria-label="Back to tasks" onClick={back}>
            <ArrowLeft size={20} />
          </button>
          <button className="phone-title" onClick={() => open({ kind: "organize", id: current.id })}>
            <strong className="truncate">{current.task.title || current.root.title}</strong>
            <span className="task-sub phone-context">
              <span className="truncate">
                {ws
                  ? workspaceName(ws, current.workspaces)
                  : machines.get(s.owner_node)?.scratch?.includes(s.session_id)
                    ? "Scratch"
                    : "Detached"}
              </span>
              <span className="truncate"> · {s.owner_name}</span>
              {current.task.project && <span className="truncate"> · {taskProject(current.task, projects)}</span>}
            </span>
          </button>
          <AttentionButton compact />
          <button className="nav-icon" aria-label="More options" aria-expanded={more} onClick={() => menu(!more)}>
            <MoreHorizontal size={20} />
          </button>
        </header>
        {more && (
          <div className="mobile-more" onClick={() => menu(false)}>
            <button className="w-btn" onClick={() => setThreadSearchOpen(true)}>
              Find in conversation
            </button>
            <button className="w-btn" onClick={() => open({ kind: "messages" })}>
              Search all messages
            </button>
            <button className="w-btn" onClick={() => open({ kind: "organize", id: current.id })}>
              Organize task
            </button>
            {!locked && (
              <>
                <button
                  className="w-btn"
                  onClick={() => setActiveModal({ kind: "rename", sessionId: s.session_id })}
                >
                  Rename agent
                </button>
                <button className="w-btn" onClick={() => open({ kind: "continue", id: s.session_id })}>
                  Hand off work
                </button>
                <button className="w-btn" onClick={() => setActiveModal({ kind: "fork", sessionId: s.session_id })}>
                  Fork
                </button>
                <button
                  className="w-btn"
                  onClick={() => setActiveModal({ kind: "message", fromSessionId: s.session_id })}
                >
                  Message agent
                </button>
              </>
            )}
            <button className="w-btn" disabled={!launchHosts.length} onClick={() => start()}>
              <Plus size={15} />
              New task
            </button>
          </div>
        )}
        <TaskBar mobile />
        <Timeline key={"timeline-" + s.session_id} compactMobile />
        <div className="mobile-tools">
          {locked ? (
            <span className="w-muted">Read only · {s.owner_name}</span>
          ) : (
            <button className="w-btn w-btn-ghost" aria-label="Agent settings" onClick={() => settingsOpen(true)}>
              <Settings2 size={16} />
              <span className="truncate">
                {s.model || s.driver} ·{" "}
                {formatPermissionLabel(s.permission_mode || settings.default_permission_mode)}
              </span>
            </button>
          )}
          {s.state === "running" && !locked && (
            <button className="w-btn w-btn-danger" onClick={() => interruptSession(s.session_id)}>
              <Square size={12} fill="currentColor" />
              Stop
            </button>
          )}
          <button className="w-btn w-btn-ghost" onClick={() => openWorkbench("files")}>
            <Files size={16} />
            Files
          </button>
          <button className="w-btn w-btn-ghost" onClick={() => openWorkbench("diff")}>
            <FileDiff size={16} />
            Changes
          </button>
        </div>
        {!locked && <Composer key={"composer-" + s.session_id} mobile />}
        {config && <MobileConfigSheet onClose={() => settingsOpen(false)} />}
      </div>
      {workbenchOpen && (
        <WorkbenchDrawer mobile expanded={expanded} onExpand={wide ? () => expand(!expanded) : undefined} />
      )}
    </main>
  );
}
