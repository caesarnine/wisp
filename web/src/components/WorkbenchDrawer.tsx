import { deviceState } from "../utils/storage";
import { supported, useDelivery } from "../work/delivery";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  ClipboardList,
  FileDiff,
  Files,
  Globe,
  Maximize2,
  Minimize2,
  PanelBottom,
  SearchCode,
  Terminal,
  X,
} from "lucide-react";
import { useStore } from "../store";
import type { WorkbenchTab } from "../types";
import { useWork } from "../work/context";
import { workspaceName } from "../work/model";
import { AttentionButton } from "../work/Navigation";
import { deferred, TerminalPanel } from "./Setup";

// Home and conversations can open without loading file or review tools.
// A failed chunk download should leave the workbench close button available.
function ToolLoading({ error }: { error: boolean }) {
  return (
    <p role="status" className="nav-empty">
      {error ? "Couldn’t load this tool. Check the connection and refresh Wisp." : "Loading…"}
    </p>
  );
}
const TaskPanel = deferred(() => import("../work/TaskPanel").then((m) => m.TaskPanel), ToolLoading);
const FilesPanel = deferred(() => import("../work/FilesPanel").then((m) => m.FilesPanel), ToolLoading);
const InspectPanel = deferred(() => import("./InspectPanel").then((m) => m.InspectPanel), ToolLoading);
const PreviewPanel = deferred(() => import("./PreviewPanel").then((m) => m.PreviewPanel), ToolLoading);
const DiffPanel = deferred(() => import("./DiffPanel").then((m) => m.DiffPanel), ToolLoading);

// Load Git, review threads and check controls together when a checkout is opened.
const Changes = deferred(
  () => import("../work/Changes").then((m) => m.Changes),
  ({ error }) => (
    <p role="status" className="nav-empty">
      {error ? "Couldn’t load Changes. Check the connection and refresh Wisp." : "Loading changes…"}
    </p>
  )
);

const tools = [
  { tab: "task", label: "Overview", icon: ClipboardList },
  { tab: "files", label: "Files", icon: Files },
  { tab: "diff", label: "Changes", icon: FileDiff },
  { tab: "terminal", label: "Terminal", icon: Terminal },
  { tab: "preview", label: "Preview", icon: Globe },
  { tab: "inspect", label: "Inspect", icon: SearchCode },
] as const;

function Pane({ tab, mobile }: { tab: WorkbenchTab; mobile: boolean }) {
  const { workspace, current, machines, readOnly, open } = useWork();
  const { activeSession, selectSession } = useStore();
  if (!current || !activeSession) return null;
  const other = workspace && !workspace.agents.some((s) => s.session_id === activeSession.session_id);
  return (
    <section className="bench-pane" aria-label={tools.find((t) => t.tab === tab)?.label}>
      {tab === "task" && <TaskPanel />}
      {tab === "files" && <FilesPanel />}
      {tab === "diff" &&
        (!workspace ? (
          <div className="shell-empty">
            <p>Attach a checkout to review changes.</p>
            {!readOnly(activeSession.owner_node) && (
              <button className="w-btn" onClick={() => open({ kind: "attach" })}>
                Add workspace
              </button>
            )}
          </div>
        ) : machines.get(workspace.node)?.access?.workspace === false ? (
          <p className="nav-empty">Workspace access required on {workspace.host}</p>
        ) : supported(machines.get(workspace.node)?.work_version) ? (
          <Changes key={workspace.id} ws={workspace} />
        ) : readOnly(workspace.node) ? (
          <p className="nav-empty">Update this host for read-only checkout review.</p>
        ) : !other ? (
          <DiffPanel mobile={mobile} />
        ) : (
          <div className="shell-empty">
            <p>Select an agent in {workspaceName(workspace)} to see changes.</p>
            {workspace.agents.map((s) => (
              <button key={s.session_id} className="w-btn" onClick={() => selectSession(s.session_id)}>
                {s.title}
              </button>
            ))}
          </div>
        ))}
      {tab === "terminal" && <TerminalPanel />}
      {tab === "preview" && <PreviewPanel key={workspace?.id || activeSession.session_id} />}
      {tab === "inspect" && <InspectPanel />}
    </section>
  );
}

function WorkspaceChooser() {
  const { workspace, current, setWorkspace, machines } = useWork();
  const { activeSession } = useStore();
  if (!current || !activeSession) return null;
  if (!workspace)
    return (
      <span className="task-sub truncate">
        {machines.get(activeSession.owner_node)?.scratch?.includes(activeSession.session_id)
          ? "Scratch"
          : "Detached"}{" "}
        · {activeSession.owner_name}
      </span>
    );
  if (current.workspaces.length === 1)
    return (
      <span className="bench-single truncate" title={workspace.path}>
        {workspaceName(workspace)} · {workspace.host}
      </span>
    );
  return (
    <select
      className="bench-chooser"
      value={workspace.id}
      aria-label="Working checkout"
      title={workspace.path}
      onChange={(e) => {
        const next = current.workspaces.find((w) => w.id === e.target.value);
        if (next) setWorkspace(next);
      }}
    >
      {current.workspaces.map((w) => (
        <option key={w.id} value={w.id}>
          {workspaceName(w, current.workspaces)} · {w.host}
        </option>
      ))}
    </select>
  );
}

export function WorkbenchDrawer({
  mobile = false,
  expanded,
  onExpand,
}: { mobile?: boolean; expanded?: boolean; onExpand?: () => void } = {}) {
  const {
    openWorkbench,
    inspectTarget,
    workbenchOpen,
    workbenchTab,
    workbenchWidth,
    setWorkbenchWidth,
    closeWorkbench,
    activeSession,
  } = useStore();
  const { current } = useWork();
  const nav = useRef<HTMLElement>(null);
  const [mini, resize] = useState(() => window.innerHeight < 590);
  const pref = "wisp.compare." + current?.id;
  const { compareWith } = useDelivery();
  const [choice, setChoice] = useState<{ pref: string; tab: string }>();
  const compare = choice?.pref === pref ? choice.tab : deviceState.getItem(pref) || "";
  const second = (tab: string) => setChoice({ pref, tab });
  const available = tools.filter((t) => t.tab !== "inspect" || inspectTarget);
  const canCompare = !mobile && !mini;
  const extra =
    workbenchOpen &&
    !!current &&
    canCompare &&
    available.find((t) => t.tab === compare && compare !== workbenchTab);
  const secondary = extra ? extra.tab : undefined;
  useLayoutEffect(() => {
    compareWith(secondary);
    return () => compareWith(undefined);
  }, [secondary, compareWith]);
  useEffect(() => {
    const update = () => resize(window.innerHeight < 590);
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);
  useEffect(() => {
    nav.current?.querySelector("[aria-current=true]")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [workbenchTab, workbenchOpen, mobile]);
  useEffect(() => {
    if (!workbenchOpen || !mobile) return;
    const target = document.activeElement as HTMLElement | null;
    const close = document.querySelector<HTMLButtonElement>(".bench-close");
    close?.focus({ preventScroll: true });
    return () => {
      if (target?.isConnected) requestAnimationFrame(() => target.focus({ preventScroll: true }));
    };
  }, [workbenchOpen, mobile]);
  if (!workbenchOpen || !activeSession || !current) return null;
  const close = (
    <button
      className="nav-icon bench-close"
      type="button"
      onClick={closeWorkbench}
      aria-label={mobile ? "Back to conversation" : "Close panel"}
    >
      {mobile ? <ArrowLeft size={19} /> : <X size={16} />}
    </button>
  );
  return (
    <div
      role="region"
      aria-label="Task tools"
      className={"workbench flex h-full shrink-0" + (mobile ? " phone-workbench" : "")}
    >
      {!mobile && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize workbench"
          tabIndex={0}
          aria-valuemin={320}
          aria-valuemax={820}
          aria-valuenow={workbenchWidth}
          className="bench-handle"
          onKeyDown={(e) => {
            if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
              e.preventDefault();
              setWorkbenchWidth(workbenchWidth + (e.key === "ArrowLeft" ? 32 : -32));
            }
          }}
          onPointerDown={(e) => {
            e.preventDefault();
            e.currentTarget.setPointerCapture(e.pointerId);
          }}
          onPointerMove={(e) => {
            if (e.currentTarget.hasPointerCapture(e.pointerId)) setWorkbenchWidth(window.innerWidth - e.clientX);
          }}
        />
      )}
      <div className="bench" style={{ width: mobile ? "100%" : workbenchWidth }}>
        <div className="bench-head">
          {mobile && close}
          <div className="bench-context">
            {workbenchTab === "task" && !extra ? (
              <span className="truncate">{current.task.title || current.root.title}</span>
            ) : (
              <WorkspaceChooser />
            )}
          </div>
          {mobile ? (
            <>
              {onExpand && (
                <button
                  type="button"
                  className="nav-icon"
                  aria-label={expanded ? "Show conversation" : "Expand panel"}
                  onClick={onExpand}
                >
                  {expanded ? <Minimize2 size={17} /> : <Maximize2 size={17} />}
                </button>
              )}
              {(!onExpand || expanded) && <AttentionButton compact />}
            </>
          ) : (
            <>
              {canCompare && (
                <label className="nav-icon bench-compare" title="Compare two tools">
                  <PanelBottom size={16} />
                  <select
                    value={compare}
                    aria-label="Second pane"
                    onChange={(e) => {
                      second(e.target.value);
                      deviceState.setItem(pref, e.target.value);
                    }}
                  >
                    <option value="">Single pane</option>
                    {available.map((t) => (
                      <option key={t.tab} value={t.tab} disabled={t.tab === workbenchTab}>
                        {t.label} below
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {close}
            </>
          )}
        </div>
        <nav ref={nav} className="bench-tools" aria-label="Workbench">
          {available.map(({ tab, label, icon: Icon }) => (
            <button
              key={tab}
              aria-label={label}
              aria-current={workbenchTab === tab}
              title={label}
              onClick={() => openWorkbench(tab)}
            >
              <Icon size={16} />
              <span>{label}</span>
            </button>
          ))}
        </nav>
        <Pane tab={workbenchTab} mobile={mobile} />
        {extra && (
          <>
            <div className="bench-divider">
              <extra.icon size={14} />
              <span>{extra.label}</span>
              <button
                type="button"
                className="nav-icon"
                aria-label="Close second pane"
                onClick={() => {
                  second("");
                  deviceState.removeItem(pref);
                }}
              >
                <X size={15} />
              </button>
            </div>
            <Pane tab={extra.tab} mobile={false} />
          </>
        )}
      </div>
    </div>
  );
}
