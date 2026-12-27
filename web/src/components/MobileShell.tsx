import { workerAssignment } from "../work/assignments";
import { ExecutionStatus } from "../work/ExecutionStatus";
import { managerRole, Portrait } from "../work/Manager";
import { OverviewToggle, WorkerTrail } from "../work/Overview";
import { driverLabel, approvalLabel, modelLabel, SessionChoices } from "../work/ModelFields";
import { useWideLayout } from "../work/viewport";
import { Overlay } from "./Overlay";
import { useBackLayer } from "../work/back";
import { taskProject, agentWorkspaces } from "../work/model";
import { useEffect, useState } from "react";
import { ArrowLeft, FileDiff, Files, Minimize2, MoreHorizontal, Plus, Settings2, Square } from "lucide-react";
import { formatTokensCompact } from "../api";
import { useStore } from "../store";
import { useWork } from "../work/context";
import { workspaceName } from "../work/model";
import { AttentionButton, TaskBar } from "../work/Navigation";
import { computeSessionUsage } from "../utils/inbox";
import { X } from "./Icons";
import { Composer } from "./Composer";
import { Timeline } from "./Timeline";
import { MobileLanding } from "../work/Home";
import { NewSessionCanvas } from "./OptionalViews";
import { WorkbenchDrawer } from "./WorkbenchDrawer";

function MobileConfigSheet({ onClose }: { onClose: () => void }) {
  const { activeSession, eventsBySession, getPeerDrivers, compactSession } = useStore();
  if (!activeSession) return null;

  const desc = getPeerDrivers(activeSession.owner_node).find((d) => d.name === activeSession.driver) || null;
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

        <SessionChoices key={activeSession.session_id} session={activeSession} agent={desc} leave={onClose} />
      </div>
    </Overlay>
  );
}

export function MobileShell() {
  const {
    activeSession: s,
    getPeerDrivers,
    selectSession,
    openWorkbench,
    closeWorkbench,
    workbenchOpen,
    setActiveModal,
    setThreadSearchOpen,
    mobileNewSheetOpen,
    interruptSession,
  } = useStore();
  const { current, readOnly, open, start, machines, launchHosts, projects, assignments } = useWork();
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
  if (!s || !current) return <MobileLanding />;
  const ws = agentWorkspaces(current, s)[0];
  const locked = readOnly(s.owner_node);
  const back = () => {
    closeWorkbench();
    void selectSession(null);
  };
  const name = machines.get(s.owner_node)?.agent_names?.[s.session_id];
  const title = current.task.title || current.root.title;
  const manager = managerRole(machines.get(s.owner_node), s);
  const assignment = workerAssignment(assignments, s);
  const heading =
    manager?.name || assignment?.role || (name && name !== title ? name + " · " + title : title);
  return (
    <main className="phone-task" data-split={split && workbenchOpen}>
      <h1 className="sr-only">{heading}</h1>
      <div className="phone-conversation" inert={workbenchOpen && !split}>
        <header className="phone-head">
          <button className="nav-icon" aria-label="Back to tasks" onClick={back}>
            <ArrowLeft size={20} />
          </button>
          {manager && <Portrait index={manager.settings?.avatar} size={28} />}
          <button className="phone-title" onClick={() => open({ kind: "organize", id: current.id })}>
            <strong className="truncate">{heading}</strong>
            <span className="task-sub phone-context">
              <span className="truncate">
                {manager || assignment
                  ? driverLabel(s.driver)
                  : ws
                    ? workspaceName(ws, current.workspaces)
                    : machines.get(s.owner_node)?.scratch?.includes(s.session_id)
                      ? "Scratch"
                      : "Detached"}
              </span>
              <span className="truncate"> · {machines.get(s.owner_node)?.name || s.owner_name}</span>
              {!manager && current.task.project && (
                <span className="truncate"> · {taskProject(current.task, projects)}</span>
              )}
            </span>
          </button>
          <AttentionButton compact />
          <button
            className="nav-icon"
            aria-label="More options"
            aria-expanded={more}
            onClick={() => menu(!more)}
          >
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
            {(machines.get(s.owner_node)?.work_version || 0) >= 13 && (
              <>
                {!manager && !locked && (
                  <button className="w-btn" onClick={() => open({ kind: "direct", id: s.session_id })}>
                    Direct work
                  </button>
                )}
                <button
                  className="w-btn"
                  onClick={() => {
                    menu(false);
                    open({ kind: "coordination", id: s.session_id });
                  }}
                >
                  Agent permissions
                </button>
                <button
                  className="w-btn"
                  onClick={() => {
                    menu(false);
                    open({ kind: "work", thread: s.thread_id });
                  }}
                >
                  View delegation tree
                </button>
              </>
            )}
            {manager && (
              <>
                <button className="w-btn" onClick={() => openWorkbench("files")}>
                  Files
                </button>
                <button className="w-btn" onClick={() => openWorkbench("diff")}>
                  Changes
                </button>
                <button className="w-btn" onClick={() => openWorkbench("task")}>
                  Task details
                </button>
              </>
            )}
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
        {manager ? (
          <div className="mobile-overview">
            <OverviewToggle mobile />
            {!locked && (machines.get(s.owner_node)?.work_version || 0) >= 13 && (
              <button
                className="w-btn w-btn-ghost"
                onClick={() => open({ kind: "direct", id: s.session_id })}
              >
                Direct work
              </button>
            )}
          </div>
        ) : (
          <>
            <WorkerTrail />
            <TaskBar mobile />
          </>
        )}
        <ExecutionStatus session={s} />
        <Timeline key={"timeline-" + s.session_id} compactMobile />
        <div className="mobile-tools">
          {locked ? (
            <span className="w-muted">Read only · {s.owner_name}</span>
          ) : (
            <button className="w-btn w-btn-ghost agent-settings-toggle" onClick={() => settingsOpen(true)}>
              <Settings2 size={16} />
              <span className="sr-only">Agent settings · </span>
              <span className="truncate">
                {modelLabel(
                  getPeerDrivers(s.owner_node).find((d) => d.name === s.driver),
                  s.model
                )}{" "}
                · {approvalLabel(s.driver, s.permission_mode)}
              </span>
            </button>
          )}
          {s.state === "running" && !locked && (
            <button className="w-btn w-btn-danger" onClick={() => interruptSession(s.session_id)}>
              <Square size={12} fill="currentColor" />
              Stop
            </button>
          )}
          {!manager && (
            <>
              <button
                className="w-btn w-btn-ghost tool-shortcut"
                aria-label="Files"
                onClick={() => openWorkbench("files")}
              >
                <Files size={17} />
                <span>Files</span>
              </button>
              <button
                className="w-btn w-btn-ghost tool-shortcut"
                aria-label="Changes"
                onClick={() => openWorkbench("diff")}
              >
                <FileDiff size={17} />
                <span>Changes</span>
              </button>
            </>
          )}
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
