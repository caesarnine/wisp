import { useCurrentView } from "./useCurrentView";
import type { Location } from "./locations";
import { tabState } from "../utils/storage";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useStore } from "../store";
import type { BlobAttachment, WorkbenchTab } from "../types";
import type { WispTransport } from "../transport";
import { useWork } from "./context";
import type { Workspace } from "./model";
import { uniqueId } from "./drafts";

export type ChangeScope = "working" | "branch" | "staged";
export type ChangeFile = {
  path: string;
  status: string;
  version: string;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
  conflict: boolean;
  binary: boolean;
  insertions: number;
  deletions: number;
  bytes: number;
};
export interface HostedCheck {
  name: string;
  status: string;
  url?: string;
  time?: string;
}
export interface Pull {
  url: string;
  title: string;
  number?: number;
  state: string;
  draft: boolean;
  branch: string;
  base: string;
  head: string;
  at_ms: number;
  checks: HostedCheck[];
}
export type Check = {
  id: string;
  request_id: string;
  execution?: string | null;
  name: string;
  command: string;
  status: string;
  host: string;
  session_id?: string;
  node: string;
  checkout_id: string;
  started_at_ms: number;
  finished_at_ms?: number;
  exit_code?: number | null;
  preview?: { port: number; desktop: boolean };
  artifact?: BlobAttachment;
  artifact_error?: string;
  artifact_path?: string;
  ports?: number[];
  inputs: { id: string; path: string; revision?: string; branch?: string; head?: string; warning?: string }[];
};
export interface Summary {
  validation?: {
    items: Check[];
    commands: Record<string, string>;
    options?: Record<string, { inputs: string[]; artifact?: string | null }>;
  };
  suggestions?: Record<string, string>;
  is_git: boolean;
  scope: ChangeScope;
  branch: string | null;
  branches: string[];
  head: string | null;
  upstream: string | null;
  remotes: { name: string; fetch: string; push: string }[];
  base: string | null;
  ahead: number;
  behind: number;
  files: ChangeFile[];
  revision?: string | null;
  stamp: string;
  warning?: string;
  operation?: string | null;
  merge_heads?: string[];
  pulls: Pull[];
  recent: Outcome[];
}
export interface DiffPage {
  offset: number;
  old: number;
  new: number;
}
export interface Patch {
  version: string;
  binary?: boolean;
  patch: string;
  next?: number;
  total: number;
  offset?: number;
  pages?: DiffPage[];
}
export interface Outcome {
  id: string;
  status: "running" | "complete" | "failed" | "unknown";
  label: string;
  message: string;
  url?: string;
  at_ms: number;
}

export const git = <T,>(transport: WispTransport, w: Workspace, command: Record<string, unknown>) =>
  transport.work<T>(w.node, { op: "git", checkout_id: w.id, command });
export const supported = (version?: number) => (version ?? 0) >= 3;
export { failedCI, freshness, recentChecks } from "./validation";
export const short = (head?: string | null) => head?.slice(0, 9) || "No commits";

export interface Load {
  data?: Summary;
  busy?: boolean;
  invalidated?: boolean;
  error?: string;
}
interface DeliveryState {
  compareWith: (tab?: WorkbenchTab) => void;
  focus?: Location;
  reveal: (target?: Location) => void;
  checkView?: { id: string; run?: string };
  check: (w: Workspace, run?: string, session?: string) => void;
  dismissCheck: () => void;
  states: Map<string, Load>;
  reload: (w: Workspace, invalidate?: boolean) => Promise<Summary | undefined>;
  refreshAll: () => void;
}
const Delivery = createContext<DeliveryState | null>(null);
export const useDelivery = () => useContext(Delivery)!;
export function DeliveryProvider({ children }: { children: ReactNode }) {
  const { transport, workbenchOpen, workbenchTab, wsConnected } = useStore();
  const { machines, current, workspace, errors, setWorkspace, exchangeReturn, returnToExchange } = useWork();
  const { openWorkbench, activeSession, showToast } = useStore();
  const [checkView, view] = useState<{ id: string; run?: string } | undefined>(() =>
    stored("wisp.active-check", undefined)
  );
  const dismissCheck = useCallback(() => {
    view(undefined);
    remember("wisp.active-check", null);
  }, []);
  useEffect(() => {
    if (
      exchangeReturn &&
      (!workbenchOpen ||
        workbenchTab !== "diff" ||
        checkView?.id !== exchangeReturn.checkout ||
        exchangeReturn.session !== activeSession?.session_id)
    )
      returnToExchange();
  }, [exchangeReturn, returnToExchange, workbenchOpen, workbenchTab, checkView?.id, activeSession?.session_id]);
  const [focus, focusOn] = useState<Location>();
  const reveal = useCallback(
    (target?: Location) => {
      if (!target) {
        focusOn(undefined);
        return;
      }
      const w = current?.workspaces.find((w) => w.id === target.id);
      if (w) setWorkspace(w);
      else if (target.tab !== "preview" || workspace || target.id !== activeSession?.session_id) {
        showToast("This location is outside the attached workspaces. Check the agent’s working directory.");
        return;
      }
      if (target.tab === "diff") dismissCheck();
      focusOn(target);
      openWorkbench(target.tab);
    },
    [current, workspace, activeSession?.session_id, setWorkspace, dismissCheck, showToast, openWorkbench]
  );
  useEffect(() => {
    if (
      focus &&
      (!workbenchOpen || focus.tab !== workbenchTab || focus.id !== (workspace?.id || activeSession?.session_id))
    )
      focusOn(undefined);
  }, [focus, workbenchOpen, workbenchTab, workspace?.id, activeSession?.session_id]);
  const check = useCallback(
    (ws: Workspace, run?: string, session?: string) => {
      const next = { id: ws.id, run };
      remember("wisp.active-check", next);
      view(next);
      setWorkspace(ws, session);
      openWorkbench("diff");
    },
    [setWorkspace, openWorkbench]
  );
  const [states, store] = useState(new Map<string, Load>());
  const requests = useRef(new Map<string, symbol>());
  const reload = useCallback(
    async (w: Workspace, invalidate = false) => {
      const id = w.id,
        token = Symbol();
      requests.current.set(id, token);
      // Keep the previous list visible. A known local write invalidates
      // confirmations immediately, even if the host takes time to rescan.
      store((old) =>
        new Map(old).set(id, { ...old.get(id), busy: true, invalidated: invalidate || old.get(id)?.invalidated })
      );
      try {
        const data = await git<Summary>(transport, w, { action: "summary" });
        if (requests.current.get(id) === token) store((old) => new Map(old).set(id, { data }));
        return data;
      } catch (err) {
        if (requests.current.get(id) === token)
          store((old) => new Map(old).set(id, { data: old.get(id)?.data, error: (err as Error).message }));
      } finally {
        if (requests.current.get(id) === token) requests.current.delete(id);
      }
    },
    [transport]
  );
  const [second, compareWith] = useState<WorkbenchTab>();
  const overview = workbenchOpen && (workbenchTab === "task" || second === "task");
  const all = overview || (workbenchOpen && (workbenchTab === "diff" || second === "diff"));
  const candidates = (current?.workspaces || []).filter(
    (w) =>
      (all || w.id === workspace?.id) &&
      supported(machines.get(w.node)?.work_version) &&
      machines.get(w.node)?.access?.workspace !== false &&
      !errors.has(w.node)
  );
  const relevant = JSON.stringify(
    candidates.map((w) => [w.id, ...w.agents.map((s) => [s.state, all && s.state !== "running" && s.last_seq])])
  );
  // A burst of tokens doesn't require rescanning every checkout. Read the
  // selected folder and expand to the whole task only in Overview/Changes.
  const refreshAll = useCallback(() => {
    for (const w of candidates) if (!requests.current.has(w.id)) void reload(w);
  }, [relevant, reload]);
  // Check cached results before the first paint of either review surface.
  // Both tabs cover the full task, but switching tabs is a verification boundary.
  useLayoutEffect(() => {
    if (all && !document.hidden) refreshAll();
  }, [all, workbenchTab, second, refreshAll, wsConnected]);
  useEffect(() => {
    const refresh = () => {
      if (!document.hidden) refreshAll();
    };
    const timer = all ? undefined : window.setTimeout(refresh, 50);
    const poll = all ? window.setInterval(refresh, 15000) : undefined;
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
      window.clearTimeout(timer);
      window.clearInterval(poll);
    };
  }, [refreshAll, all, wsConnected]);
  // Watch only workspaces with a finite run in progress. Log views
  // have their own incremental refresh and a hidden tab does no polling.
  const running = all
    ? candidates.filter((w) =>
        states.get(w.id)?.data?.validation?.items.some((r) => r.status === "running" && r.name !== "Start server")
      )
    : [];
  const runningIds = JSON.stringify(running.map((w) => w.id));
  useEffect(() => {
    if (!running.length) return;
    const poll = window.setInterval(() => {
      if (document.hidden) return;
      for (const ws of running) if (!requests.current.has(ws.id)) void reload(ws);
    }, 1800);
    return () => clearInterval(poll);
  }, [runningIds, reload]);
  const identity = JSON.stringify(current?.workspaces.map((w) => w.id));
  useEffect(() => {
    const ids = new Set<string>(identity ? JSON.parse(identity) : []);
    store((old) => new Map([...old].filter(([id]) => ids.has(id))));
    for (const id of requests.current.keys()) if (!ids.has(id)) requests.current.delete(id);
  }, [identity]);
  const value = useMemo(
    () => ({ compareWith, states, reload, refreshAll, checkView, check, dismissCheck, focus, reveal }),
    [states, reload, refreshAll, checkView, check, dismissCheck, focus, reveal]
  );
  return <Delivery.Provider value={value}>{children}</Delivery.Provider>;
}

export function useComparison(ws: Workspace, scope: ChangeScope, base: string) {
  const { transport } = useStore();
  const { states } = useDelivery();
  const primary = states.get(ws.id);
  const key = [ws.id, scope, base, primary?.data?.stamp].join(":");
  const [state, set] = useState<Load & { key: string }>({ key: "" });
  useEffect(() => {
    if (!primary?.data?.is_git || scope === "working") return;
    let active = true;
    git<Summary>(transport, ws, { action: "summary", scope, base: base || null })
      .then((data) => {
        if (active) set({ key, data });
      })
      .catch((err) => {
        if (active) set({ key, error: err.message });
      });
    return () => {
      active = false;
    };
  }, [key, transport, primary?.data]);
  return scope === "working" || primary?.error || !primary?.data?.is_git
    ? primary
    : state.key === key
      ? state
      : ({ busy: true } as Load);
}

type Pending = { id: string; label: string; at: number };
export function remember(key: string, value: unknown) {
  try {
    if (value == null) tabState.removeItem(key);
    else tabState.setItem(key, JSON.stringify(value));
  } catch {
    /* state still survives in this view */
  }
}
export function stored<T>(key: string, fallback: T): T {
  try {
    return JSON.parse(tabState.getItem(key) || "null") ?? fallback;
  } catch {
    return fallback;
  }
}

export function useGitAction(ws: Workspace) {
  const { states, reload } = useDelivery();
  const { transport, showToast } = useStore();
  const { readOnly, machines, errors, refresh } = useWork();
  const summary = states.get(ws.id);
  const key = "wisp.pending-git." + ws.id;
  const [pending, record] = useState<Pending | null>(() => stored(key, null));
  const [busy, setBusy] = useState(false);
  const [failure, fail] = useState("");
  const action = useRef(false);
  const locked = readOnly(ws.node) || machines.get(ws.node)?.access?.workspace === false || errors.has(ws.node);
  function save(value: Pending | null) {
    remember(key, value);
    record(value);
  }
  // A remounted checkout may have reconciled this write and started a
  // different one. Keep the receipt until the current view confirms it.
  const mounted = useCurrentView(key);
  function owns(ticket: Pending) {
    return mounted.current && stored<Pending | null>(key, null)?.id === ticket.id;
  }
  async function finish(ticket: Pending, outcome: Outcome) {
    if (!owns(ticket)) return false;
    if (outcome.status === "running" || outcome.status === "unknown") {
      fail("Outcome unconfirmed. Check the host before repeating this action.");
      return false;
    }
    save(null);
    if (outcome.status === "failed") fail(outcome.message);
    else {
      fail("");
      if (!["Stage", "Unstage", "Refresh pull request"].includes(outcome.label))
        showToast(outcome.message + " · " + ws.host);
    }
    if (outcome.label?.endsWith("pull request")) void refresh(ws.node);
    await reload(ws);
    return outcome.status === "complete";
  }
  async function reconcile(value = pending) {
    if (!value) return false;
    try {
      return await finish(value, await git<Outcome>(transport, ws, { action: "outcome", request_id: value.id }));
    } catch (err) {
      if (owns(value)) fail("Couldn’t check this action. " + (err as Error).message);
      return false;
    }
  }
  useEffect(() => {
    if (!pending || busy) return;
    void reconcile(pending);
  }, [ws.id]);
  async function apply(change: Record<string, unknown>, label: string, stamp = summary?.data?.stamp) {
    if (!stamp || locked || pending || action.current || summary?.error || summary?.invalidated) return false;
    const ticket = { id: uniqueId(), label, at: Date.now() };
    action.current = true;
    setBusy(true);
    fail("");
    save(ticket);
    try {
      const result = await git<Outcome>(transport, ws, { action: "apply", request_id: ticket.id, stamp, change });
      return await finish(ticket, result);
    } catch {
      return await reconcile(ticket);
    } finally {
      setBusy(false);
      action.current = false;
    }
  }
  const notice =
    failure || pending ? (
      <div role={failure ? "alert" : "status"} className="git-notice">
        {pending && (
          <strong>
            {pending.label} · {ws.host} {busy ? "…" : ""}
          </strong>
        )}{" "}
        {failure}
        {!busy && pending && (
          <>
            <button type="button" className="w-btn" onClick={() => void reconcile()}>
              Check outcome
            </button>
            <button
              type="button"
              className="w-btn"
              onClick={() => {
                save(null);
                fail("");
                void reload(ws);
              }}
            >
              I checked the host
            </button>
          </>
        )}
        {!busy && !pending && (
          <button type="button" className="w-btn" onClick={() => fail("")}>
            Dismiss
          </button>
        )}
      </div>
    ) : null;
  return {
    apply,
    notice,
    locked,
    blocked: locked || busy || !!pending || !!summary?.error || !!summary?.invalidated,
  };
}
export type GitControls = ReturnType<typeof useGitAction>;
