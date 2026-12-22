import { useEffect, useRef, useState } from "react";
import { ArrowRightLeft, ChevronRight, FolderPlus, GitBranch, Send, UserPlus } from "lucide-react";
import type { SessionSummary } from "../types";
import { useWork, type Panel } from "./context";
import { job, workspaceName, agentWorkspaces, type Group, type Workspace } from "./model";
import { intents, type Mode } from "./handoff";
import { Move } from "./Move";
import { SendWork } from "./SendWork";
import "./transfer.css";

export interface TransferProps {
  group: Group;
  source: SessionSummary;
  start?: Workspace;
  back: () => void;
}
export function Transfer({
  source,
  group,
  preset,
}: {
  source: SessionSummary;
  group: Group;
  preset: Extract<Panel, { kind: "continue" }>;
}) {
  const { open, readOnly } = useWork();
  const [mode, choose] = useState<Mode | undefined>(preset.mode);
  const start =
    group.workspaces.find((w) => w.id === preset.workspace) ||
    agentWorkspaces(group, source)[0] ||
    group.workspaces[0];
  const back = () => choose(undefined);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const dialog = ref.current?.closest("dialog");
    dialog?.scrollTo(0, 0);
    dialog?.querySelector<HTMLElement>("[data-step]")?.focus({ preventScroll: true });
  }, [mode]);
  const routes = [
    {
      id: "clean",
      Icon: GitBranch,
      description: start
        ? "New agent at the same commit, without local edits."
        : "New agent in a private scratch folder.",
    },
    {
      id: "copy",
      Icon: Send,
      description: start
        ? "Choose files and workspaces for a new agent. Keep working here."
        : "Attach a workspace to send files.",
    },
    {
      id: "move",
      Icon: ArrowRightLeft,
      description: "Continue this conversation on another host. The original files stay here.",
    },
  ] as const;
  const props = { group, source, start, back };
  return (
    <div className="transfer" ref={ref}>
      {mode === "move" ? (
        <Move {...props} />
      ) : mode ? (
        <SendWork {...props} mode={mode} file={preset.file} />
      ) : (
        <div className="w-work-body">
          <div>
            <strong>{group.task.title}</strong>
            <p className="task-sub">
              {job(source, group)} · {source.driver} on {source.owner_name}
            </p>
          </div>
          <div>
            {routes.map(({ id, Icon, description }) => (
              <button
                key={id}
                type="button"
                aria-label={intents[id]}
                className="w-work-row intent"
                data-step={id === "clean" ? "" : undefined}
                disabled={readOnly(source.owner_node)}
                onClick={() => (id === "copy" && !start ? open({ kind: "attach" }) : choose(id))}
              >
                <Icon size={18} />
                <span>
                  <strong>{intents[id]}</strong>
                  <span className="task-sub">{description}</span>
                </span>
                <ChevronRight size={16} />
              </button>
            ))}
          </div>
          {!!start && (
            <details>
              <summary>Work in an existing folder</summary>
              <p className="task-sub">Direct editing shares files with anyone using this checkout.</p>
              {group.workspaces.map((w) => (
                <button
                  key={w.id}
                  onClick={() => open({ kind: "delegate", id: w.id })}
                  disabled={readOnly(w.node)}
                  className="w-work-row intent"
                >
                  <UserPlus size={16} />
                  <span>
                    {workspaceName(w, group.workspaces)} · {w.host}
                    <span className="task-sub">{w.path}</span>
                  </span>
                  <ChevronRight size={16} />
                </button>
              ))}
              <button className="w-btn" onClick={() => open({ kind: "attach" })}>
                <FolderPlus size={14} />
                Add workspace
              </button>
            </details>
          )}
        </div>
      )}
    </div>
  );
}
