import { useCurrentView } from "./useCurrentView";
import { tabState } from "../utils/storage";
import { useRef, useState } from "react";
import type { BlobAttachment } from "../types";
import { useStore } from "../store";
import { useWork } from "./context";
import { uniqueId } from "./drafts";
import type { Destination } from "./WorkspacePicker";
import type { ManagerPreferences, EnvironmentRef } from "./model";

interface Plan {
  environment?: EnvironmentRef;
  title: string;
  driver: string;
  model?: string | null;
  effort?: string | null;
  permission_mode?: string;
  thread_id?: string;
  parent_session_id?: string;
  project?: string;
  project_id?: string | null;
  project_node?: string | null;
  manager?: {
    catalog_revision: number;
    preferences: ManagerPreferences;
    previous?: string;
    handoff: boolean;
    create_project: boolean;
    coordination?: Record<string, boolean>;
  };
  lead?: {
    expected: number;
    identity_id?: string;
    profile?: { name: string; purpose: string; instructions: string };
  };
  prompt: string;
  attachments?: BlobAttachment[];
  folders: Destination[];
  share_writes?: boolean;
}
interface Pending {
  node: string;
  id: string;
  title: string;
  host: string;
  remote: boolean;
  workerRevision?: number;
  configured?: boolean;
}
interface Receipt {
  status: "running" | "complete" | "unknown" | "failed";
  session_id?: string;
  thread_id?: string;
  draft_saved?: boolean;
  prompt_status?: string;
  message?: string;
}

function read(key: string): Pending | undefined {
  try {
    return JSON.parse(tabState.getItem(key) || "null") ?? undefined;
  } catch {
    return;
  }
}

// A suspended tab only retains a lookup key and a human label. Recovery
// cannot submit the plan, re-attach a folder or resend a first prompt.
export function useLaunch(scope: string, onCreated?: (saved: boolean, revision?: number) => void) {
  const {
    transport,
    peers,
    reloadControlPlane,
    selectSession,
    setMobileNewSheetOpen,
    showToast,
    closeWorkbench,
  } = useStore();
  const { open, refresh } = useWork();
  const key = "wisp.launch." + scope;
  const [pending, store] = useState(() => read(key));
  const [busy, working] = useState(false);
  const [error, fail] = useState("");
  const [checked, verified] = useState(false);
  const [receipt, report] = useState<Receipt>();
  const mounted = useCurrentView(key);
  const sending = useRef(false);
  const current = useRef(pending);
  function op(item: Pending) {
    return item.configured ? "launch_configured" : item.workerRevision != null ? "launch_worker" : "launch";
  }

  function remember(item?: Pending) {
    try {
      if (item) tabState.setItem(key, JSON.stringify(item));
      else tabState.removeItem(key);
    } catch {
      /* Still allow recovery while this tab stays open. */
    }
    current.current = item;
    store(item);
    report(undefined);
    verified(false);
  }
  async function finish(item: Pending, r: Receipt, remote?: Destination[]) {
    if (!r.session_id || !r.thread_id) return;
    const warnings = r.message ? [r.message] : [];
    if (item.remote && !remote) warnings.push("Check the other hosts in Overview. No attachment was replayed.");
    for (const folder of remote || []) {
      const { node, ...workspace } = folder;
      try {
        await transport.work(node, { op: "attach", thread_id: r.thread_id, ...workspace });
        void refresh(node);
      } catch (err) {
        warnings.push(folder.path + " · " + (err as Error).message);
      }
    }
    await Promise.allSettled([refresh(item.node), reloadControlPlane()]);
    // Returning to the launcher after a navigation offers the receipt
    // instead of pulling the user out of another task.
    if (!mounted.current || current.current?.id !== item.id) return;
    onCreated?.(!!r.draft_saved, item.workerRevision);
    remember();
    open(null);
    closeWorkbench();
    setMobileNewSheetOpen(false);
    await selectSession(r.session_id);
    if (warnings.length) showToast(warnings.join(" "));
    else if (item.workerRevision != null)
      showToast(
        r.prompt_status === "accepted"
          ? "Worker created · First prompt accepted"
          : "Worker created · Check the first prompt"
      );
  }
  async function lookup(item: Pending, initial = false) {
    try {
      const r = await transport.work<Receipt>(item.node, { op: op(item), request_id: item.id });
      report(r);
      if (initial && r.status === "complete") await finish(item, r);
    } catch (err) {
      fail((err as Error).message);
    }
  }
  async function check() {
    if (!pending || sending.current) return;
    working(true);
    fail("");
    sending.current = true;
    try {
      await lookup(pending);
    } finally {
      working(false);
      sending.current = false;
    }
  }
  async function launch(node: string, plan: Plan, worker?: { id: string; version: number }) {
    if (pending || sending.current) return;
    const remote = plan.folders.filter((f) => f.node !== node);
    const folders = plan.folders
      .filter((f) => f.node === node)
      .map(({ path, branch, isolated, base }) => ({ path, branch, isolated, base }));
    const item = {
      node,
      id: worker?.id || uniqueId(),
      workerRevision: worker?.version,
      configured: !!(plan.manager || plan.environment),
      title: plan.title,
      host: peers.get(node)?.label || "the host",
      remote: !!remote.length,
    };
    sending.current = true;
    working(true);
    fail("");
    remember(item);
    try {
      let r: Receipt;
      try {
        r = await transport.work<Receipt>(node, {
          op: op(item),
          request_id: item.id,
          plan: { ...plan, folders },
        });
      } catch {
        await lookup(item, true);
        return;
      }
      if (r.status === "failed") {
        if (mounted.current && current.current?.id === item.id) remember();
        throw new Error(r.message || "The agent could not start.");
      }
      if (r.status === "complete") await finish(item, r, remote);
      else report(r);
    } finally {
      sending.current = false;
      working(false);
    }
  }
  const notice = pending && (
    <section className="launch-notice" role="status">
      <strong>
        {pending.title} · {pending.host}
      </strong>
      {error && <p>{error}</p>}
      {busy ? (
        <p>Starting or checking the agent…</p>
      ) : receipt?.session_id && receipt.status !== "running" ? (
        <>
          <p>
            {receipt.status === "complete"
              ? "The host created the agent."
              : "The host created a session. Check the conversation before sending anything."}
          </p>
          <button type="button" className="w-btn w-btn-primary" onClick={() => finish(pending, receipt)}>
            Open conversation
          </button>
        </>
      ) : receipt?.status === "failed" ? (
        <>
          <p>{receipt.message}</p>
          <button type="button" className="w-btn" onClick={() => remember()}>
            Return to draft
          </button>
        </>
      ) : (
        <>
          <p>
            {receipt?.status === "running"
              ? "Starting on the host…"
              : "Launch not confirmed. Check before sending again."}
          </p>
          <button type="button" className="w-btn w-btn-primary" onClick={check}>
            Check launch
          </button>
          {receipt?.status === "unknown" && (
            <>
              <label className="w-work-check">
                <input type="checkbox" checked={checked} onChange={(e) => verified(e.target.checked)} />I checked
                for this agent in recent tasks
              </label>
              {checked && (
                <button type="button" className="w-btn" onClick={() => remember()}>
                  Return to draft
                </button>
              )}
            </>
          )}
        </>
      )}
    </section>
  );
  return { launch, notice, pending: !!pending };
}
