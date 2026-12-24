import { useCurrentView } from "./useCurrentView";
import { deviceState } from "../utils/storage";
import { useRef, useState } from "react";
import { ArrowRightLeft } from "lucide-react";
import { draftFor } from "./drafts";
import { useLocalFiles } from "./localFiles";
import { useStore } from "../store";
import { useWork } from "./context";
import { job, workspaceName } from "./model";
import { FolderPicker } from "./WorkspacePicker";
import { Destination, FileSummary, Machines, Step, useTargets } from "./TransferFields";
import type { TransferProps } from "./Transfer";
import { short, type ChangeFile } from "./delivery";
import { bytes, suggestion } from "./handoff";

interface Preview {
  confirmation: string;
  target: string;
  workspace: string;
  base?: string;
  branch?: string;
  bytes: number;
  files: ChangeFile[];
  revision: string;
  kind: string;
  has_bundle?: boolean;
  has_draft?: boolean;
  draft_files?: number;
  identity?: string;
  note_revisions?: number;
  assignment_count?: number;
  native?: boolean;
  pending?: boolean;
}
type Pending = { session: string; from: string; to: string; generation: number };

export function Move({ group, source: live, back }: TransferProps) {
  const { transport, reloadControlPlane, showToast } = useStore();
  const { machines, open, refresh, readOnly } = useWork();
  const source = useRef(live).current;
  const targets = useTargets(source);
  const machine = machines.get(source.owner_node);
  const s = source.session_id;
  const ws = group.workspaces.find((w) => w.node === source.owner_node && w.path === source.workspace_path);
  const scratch = machine?.scratch?.includes(s);
  const { files, ready, uploading } = useLocalFiles("agent." + s);
  const key = "wisp.move." + s;
  const visible = useCurrentView(key);
  const [pending, mark] = useState<Pending | undefined>(() => {
    try {
      return JSON.parse(deviceState.getItem(key) || "null") || undefined;
    } catch {
      return;
    }
  });
  const [node, setNode] = useState(pending?.to || targets.find((t) => !t.reason)?.id || "");
  const target = targets.find((t) => t.id === node);
  const hint = ws && suggestion(ws, machines, node);
  const [path, edit] = useState<string>();
  const [browsing, browse] = useState(false);
  const [preview, confirm] = useState<Preview>();
  const [busy, working] = useState(false);
  const [problem, fail] = useState("");
  const workspace = (path ?? hint)?.trim() || null;
  const blocked = readOnly(source.owner_node) || (machine?.work_version || 0) < 5 || !machine?.access?.migrate;
  const active = live.state === "running" || live.state === "waiting_approval" || !!live.pending_approvals;
  const save = (v?: Pending) => {
    if (!visible.current) return;
    mark(v);
    try {
      if (v) deviceState.setItem(key, JSON.stringify(v));
      else deviceState.removeItem(key);
    } catch {}
  };
  const finish = async (from: string, to: string, mode?: boolean) => {
    save();
    await Promise.all([refresh(from), refresh(to), reloadControlPlane()]);
    const label = machines.get(to)?.name || "destination";
    showToast(
      "Moved to " + label + (mode == null ? "" : mode ? " · native session restored" : " · checkpoint restored")
    );
    if (visible.current) open(null);
  };
  async function run() {
    if (busy) return;
    working(true);
    fail("");
    try {
      if (!pending && !preview?.pending && machine?.access?.prompt !== false) {
        if (!ready || uploading || files.length)
          throw new Error("Finish or remove pending uploads in the conversation first.");
        const draft = draftFor(transport, source.owner_node, s, "agent", true);
        if (draft.snapshot().sending || !(await draft.flush()))
          throw new Error("Resolve the draft or pending message in the conversation first.");
      }
      if (!visible.current) return;
      if (pending) {
        const { from, to, generation } = pending;
        const result = await transport.work<{ status: string }>(from, {
          op: "move_status",
          session_id: s,
          target: to,
          generation,
        });
        if (result.status === "complete") return await finish(from, to);
        if (result.status === "pending") {
          const next = await transport.work<Preview>(from, {
            op: "preflight",
            session_id: s,
            target: to,
            workspace,
          });
          if (!next.pending) throw new Error("The source changed. Check again.");
          save();
          confirm(next);
          return;
        }
        if (result.status === "original") {
          save();
          confirm(undefined);
          fail("The original host still owns this session. Review a new preview before retrying.");
          return;
        }
        fail(
          result.status === "running"
            ? "The source is still busy. Check again in a moment."
            : "Ownership is unconfirmed. Check both machines before retrying."
        );
      } else if (!preview) {
        const response = await transport.work<Preview>(source.owner_node, {
          op: "preflight",
          session_id: s,
          target: node,
          workspace,
        });
        if (!response.confirmation) throw new Error("Update both hosts before moving.");
        confirm(response);
      } else {
        save({ session: s, from: source.owner_node, to: node, generation: source.generation });
        const ack = await transport.work<{ tier1_teleported: boolean }>(source.owner_node, {
          op: "move_confirmed",
          session_id: s,
          target: node,
          workspace,
          confirmation: preview.confirmation,
        });
        await finish(source.owner_node, node, ack.tier1_teleported);
      }
    } catch (err) {
      fail((err as Error).message);
    } finally {
      working(false);
    }
  }
  if (browsing)
    return (
      <FolderPicker
        initial={node}
        fixedHost
        destination
        onBack={() => browse(false)}
        onPick={(to) => {
          edit(to.path);
          browse(false);
        }}
      />
    );
  return (
    <div className="w-work-body transfer-review">
      <Step
        title={preview ? "Review move" : "Move this session"}
        back={preview && !pending ? () => confirm(undefined) : back}
        disabled={busy}
      />
      <div>
        <strong>
          {group.task.title} · {job(source, group)}
        </strong>
        <p className="task-sub">
          {source.driver} on {source.owner_name} ·{" "}
          {scratch ? "Private scratch" : ws ? workspaceName(ws, group.workspaces) : "Detached folder"}
        </p>
        {!scratch && (
          <details className="task-sub">
            <summary>Source path</summary>
            {source.workspace_path}
          </details>
        )}
      </div>
      {pending ? (
        <p role="status">
          {busy
            ? "Checking ownership…"
            : "The move has no confirmed response yet. Check ownership without sending it again."}
        </p>
      ) : !preview ? (
        <>
          <p>
            This agent stops here and resumes on another machine. Its conversation, history and synced draft travel
            with it. The original files, terminals, checks and other agents stay here.
          </p>
          <Machines
            targets={targets}
            node={node}
            choose={(to) => {
              setNode(to);
              edit(undefined);
              fail("");
            }}
          />
          {!scratch && node && (
            <Destination
              label="Destination folder"
              value={path ?? (hint || "")}
              change={edit}
              browse={() => browse(true)}
              saved={!!hint && path == null}
            />
          )}
          <p className="task-sub">
            Use a matching Git checkout with the same base commit. For a plain folder Wisp creates a private copy.
            Both hosts must be paired and allow moves.
          </p>
          {blocked ? (
            <p role="alert">Moving requires an updated host with migration access.</p>
          ) : (
            active && <p role="alert">Finish the active turn and answer pending decisions first.</p>
          )}
        </>
      ) : preview.pending ? (
        <p>
          Ownership transfer to {preview.target} is pending. Wisp will check the receipt first and only send the
          original, locked transfer if it is missing.
        </p>
      ) : (
        <>
          <p>
            {preview.native
              ? "Wisp will try native resume with a checkpoint as fallback."
              : "The agent will resume from a conversation checkpoint."}
          </p>
          <div className="transfer-line">
            <strong>To {preview.target}</strong>
            <p>
              {preview.kind === "git_delta" ? preview.workspace + " · new isolated worktree" : "New private folder"}
            </p>
            <p className="task-sub">
              {preview.branch && preview.branch + " · "}
              {preview.base ? short(preview.base) + " · " : ""}
              {bytes(preview.bytes)} · {preview.revision.slice(0, 10)}
            </p>
          </div>
          {preview.has_draft && (
            <p>
              Includes the synced draft
              {preview.draft_files
                ? " and " + preview.draft_files + (preview.draft_files === 1 ? " attachment" : " attachments")
                : ""}
              .
            </p>
          )}
          {preview.has_bundle && <p>Includes unpushed commits needed for this branch.</p>}
          {(preview.identity || preview.note_revisions || preview.assignment_count) ? (
            <p>
              {preview.identity && <>Includes {preview.identity}’s profile and instructions. </>}
              Copies {preview.note_revisions || 0} note revisions and {preview.assignment_count || 0} past
              assignments. Later edits stay on each host. Personal and project notes stay here.
            </p>
          ) : null}
          <FileSummary files={preview.files} plain={preview.kind !== "git_delta"} />
          {preview.kind === "git_delta" && (
            <p className="task-sub">
              The destination starts at a detached commit. Create a branch in Changes before pushing.
            </p>
          )}
        </>
      )}
      {problem && <p role="alert">{problem}</p>}
      <div className="dialog-actions">
        <button
          className="w-btn w-btn-primary"
          onClick={run}
          disabled={busy || (!pending && (blocked || active || !target || !!target.reason))}
        >
          <ArrowRightLeft size={15} />
          {busy
            ? "Working…"
            : pending
              ? "Check outcome"
              : preview?.pending
                ? "Reconcile move"
                : preview
                  ? "Move session"
                  : "Check destination"}
        </button>
      </div>
    </div>
  );
}
