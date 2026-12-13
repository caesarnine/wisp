import React, { useRef } from "react";
import { useStore } from "../store";
import { TaskPanel } from "../work/TaskPanel";
import { DiffPanel } from "./DiffPanel";
import { InspectPanel } from "./InspectPanel";
import { PreviewPanel } from "./PreviewPanel";
import { TerminalPanel } from "./TerminalPanel";
import { GitBranch, RefreshCw, X } from "./Icons";

export function WorkbenchDrawer() {
  const {
    openWorkbench, inspectTarget,
    workbenchOpen,
    workbenchTab,
    workbenchWidth,
    setWorkbenchWidth,
    workbenchPinned,
    setWorkbenchPinned,
    closeWorkbench,
    activeSession,
    diffBySession,
    diffLoading,
    diffScope,
    refreshDiff,
  } = useStore();

  const draggingRef = useRef(false);

  if (!workbenchOpen || !activeSession) return null;

  const diff = diffBySession.get(activeSession.session_id);
  const fileCount = diff?.files?.length || 0;
  const totalIns = diff?.files?.reduce((a, f) => a + (f.insertions || 0), 0) || 0;
  const totalDel = diff?.files?.reduce((a, f) => a + (f.deletions || 0), 0) || 0;

  const startResize = (e: React.MouseEvent) => {
    e.preventDefault();
    draggingRef.current = true;
    const onMove = (ev: MouseEvent) => {
      if (!draggingRef.current) return;
      const next = window.innerWidth - ev.clientX;
      setWorkbenchWidth(next);
    };
    const onUp = () => {
      draggingRef.current = false;
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const tabTitle =
    workbenchTab === "task" ? "Task" : workbenchTab === "diff"
      ? "Changes"
      : workbenchTab === "terminal"
        ? "Terminal"
        : workbenchTab === "preview"
          ? "Preview"
          : "Inspect";

  return (
    <div className="flex h-full shrink-0">
      {/* Draggable hairline split resizer */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize workbench panel"
        onMouseDown={startResize}
        className="w-1 cursor-col-resize hover:bg-[var(--w-accent)] transition-colors shrink-0 border-l"
        style={{ borderColor: "var(--w-border)", background: "transparent" }}
      />

      <aside
        className="flex flex-col h-full shrink-0"
        style={{
          width: workbenchWidth,
          maxWidth: "62vw",
          background: "var(--w-bg)",
        }}
      >
        {/* Single crisp 54px Drawer Header aligned seamlessly with SessionHeader */}
        <div
          className="flex items-center justify-between gap-2 px-3.5 h-[54px] border-b shrink-0"
          style={{ borderColor: "var(--w-border)", background: "var(--w-bg)" }}
        >
          <div className="min-w-0">
            <div className="flex items-center gap-2 min-w-0">
              <span className="text-[13.5px] font-semibold tracking-[-0.01em]">{tabTitle}</span>
              {workbenchTab === "diff" && fileCount > 0 && (
                <span className="text-[11.5px] w-mono inline-flex items-center gap-1.5 shrink-0">
                  <span className="w-muted">{fileCount} {fileCount === 1 ? "file" : "files"}</span>
                  {totalIns > 0 && (
                    <span style={{ color: "var(--w-green)" }}>+{totalIns.toLocaleString()}</span>
                  )}
                  {totalDel > 0 && (
                    <span style={{ color: "var(--w-red)" }}>-{totalDel.toLocaleString()}</span>
                  )}
                </span>
              )}
            </div>
            {workbenchTab === "diff" && diff?.branch && (
              <div className="flex items-center gap-1 text-[11px] w-mono w-muted truncate mt-0.5">
                <GitBranch size={10} className="shrink-0" />
                <span className="truncate">{diff.branch}</span>
                {diff.base_ref && diffScope === "branch" && (
                  <span className="opacity-70">← {diff.base_ref}</span>
                )}
              </div>
            )}
          </div>

          <div className="flex items-center gap-1 shrink-0">
            {workbenchTab === "diff" && (
              <>
                <button
                  type="button"
                  onClick={() => refreshDiff(activeSession.session_id, diffScope)}
                  className="w-btn w-btn-ghost w-btn-icon"
                  disabled={diffLoading}
                  title="Refresh diff"
                  aria-label="Refresh diff"
                >
                  <RefreshCw size={13} className={diffLoading ? "w-spin" : ""} />
                </button>
                <button
                  type="button"
                  onClick={() => setWorkbenchPinned(!workbenchPinned)}
                  className="w-btn w-btn-ghost w-btn-xs"
                  style={{
                    background: workbenchPinned ? "var(--w-bg-active)" : undefined,
                    borderColor: workbenchPinned ? "var(--w-border-strong)" : "transparent",
                    color: workbenchPinned ? "var(--w-text)" : "var(--w-muted)",
                  }}
                  title="Keep diff drawer open when switching to clean sessions"
                >
                  {workbenchPinned ? "Pinned" : "Pin"}
                </button>
              </>
            )}
            <button
              type="button"
              onClick={closeWorkbench}
              className="w-btn w-btn-ghost w-btn-icon"
              aria-label="Close panel"
            >
              <X size={14} />
            </button>
          </div>
        </div>

        <nav className="w-agents shrink-0 px-3 py-1 border-b border-[var(--w-border)]" aria-label="Workbench">
          {(["task", "diff", "terminal", "preview", "inspect"] as const).filter(t => t !== "inspect" || inspectTarget).map(t =>
            <button key={t} className="capitalize" aria-current={workbenchTab === t} onClick={() => openWorkbench(t)}>
              {t === "diff" ? "Changes" : t}
            </button>)}
        </nav>
        {/* Panel content */}
        <div className="flex-1 flex flex-col min-h-0">
          {workbenchTab === "task" && <TaskPanel />}
          {workbenchTab === "diff" && <DiffPanel />}
          {workbenchTab === "terminal" && <TerminalPanel />}
          {workbenchTab === "preview" && <PreviewPanel />}
          {workbenchTab === "inspect" && <InspectPanel />}
        </div>
      </aside>
    </div>
  );
}
