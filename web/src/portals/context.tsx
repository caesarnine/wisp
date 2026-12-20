import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "../store";
import type { DraftFile, SessionSummary } from "../types";
import { uploadFiles } from "../utils/files";
import { useWork } from "../work/context";
import {
  agentName,
  command,
  eligible,
  portalContext,
  type Attachment,
  type Panel,
  type Reference,
  type Question,
  type PreviewTools,
  type LocalView,
  type Portal,
} from "./model";
import { useLiveSpace } from "./live";
import { forView } from "./model";
import "./portals.css";
import "./live.css";
import "./continuity.css";

type NewLead = { node: string; driver: string; path: string; isolate: boolean };
type FirstMessage = { text: string; files: DraftFile[] };
type Changes = Record<string, unknown>;
interface PortalState extends ReturnType<typeof useLiveSpace> {
  lead: SessionSummary | null;
  creating: boolean;
  choose: (session: SessionSummary) => Promise<void>;
  start: (config: NewLead, first?: FirstMessage, keepPanel?: boolean) => Promise<SessionSummary>;
  home: () => void;
  workspace: () => void;
  panel: Panel;
  open: (panel: Panel) => void;
  portals: Portal[];
  refresh: (node: string) => Promise<void>;
  change: (node: string, data: Changes) => Promise<Portal>;
  errors: Record<string, string>;
  selectView: (portalId: string, viewId: string) => void;
  attachment: Attachment | null;
  detach: (attachment?: Attachment) => void;
  attach: (context: Reference, replace?: boolean) => void;
  ask: (p: Portal, intent?: "fix" | "trace") => void;
  views: React.RefObject<Map<string, PreviewTools>>;
  updateView: (id: string, view: LocalView | null) => void;
  askLead: (question: Question) => void;
  bring: (session: SessionSummary) => void;
  filePicker: React.RefObject<HTMLInputElement | null>;
}

const Context = createContext<PortalState | null>(null);
export function usePortals() {
  const value = useContext(Context);
  if (!value) throw new Error("Missing PortalProvider");
  return value;
}

function usePortalList(extra: string[], viewingId: string | null) {
  const { authRequired, transport, transportReady, peers, wsConnected } = useStore();
  const { machines } = useWork();
  const [lists, setLists] = useState<Record<string, Portal[]>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const pending = useRef(new Map<string, symbol>());
  const [online, setOnline] = useState(() => navigator.onLine);
  useEffect(() => {
    const change = () => setOnline(navigator.onLine);
    window.addEventListener("online", change);
    window.addEventListener("offline", change);
    return () => {
      window.removeEventListener("online", change);
      window.removeEventListener("offline", change);
    };
  }, []);
  // A preview opened in a worker session must survive the jump home, even
  // before that worker's next machine overview reports its first portal.
  const liveHosts = Object.keys(lists).filter((id) => lists[id].length);
  const ids = new Set([
    ...extra,
    ...liveHosts,
    ...[...machines.values()].filter((m) => m.lead || m.portal_count).map((m) => m.node_id),
  ]);
  // A peer that is still paired can be temporarily offline. Losing a
  // connection must not tear down a local, half-edited document.
  const hosts = authRequired || !transportReady ? [] : [...ids].filter((id) => peers.has(id)).sort();
  const reachable = hosts.filter((id) => {
    const peer = peers.get(id)!;
    return peer.is_local || peer.online;
  });
  const key = JSON.stringify({ hosts, reachable });
  const refresh = useCallback(
    async (node: string) => {
      const nonce = Symbol();
      pending.current.set(node, nonce);
      try {
        const result = await command<{ node_id: string; portals: Portal[] }>(transport, node, {
          action: "list",
        });
        if (pending.current.get(node) !== nonce) return;
        if (result.node_id !== node || !Array.isArray(result.portals))
          throw new Error("Unexpected portal response");
        setLists((old) => {
          const next = result.portals.map((p) => ({ ...p, node }));
          if (JSON.stringify(old[node]) === JSON.stringify(next)) return old;
          return { ...old, [node]: next };
        });
        setErrors((old) => (!old[node] ? old : { ...old, [node]: "" }));
      } catch (err) {
        if (pending.current.get(node) !== nonce) return;
        const message = (err as Error).message;
        setErrors((old) => (old[node] === message ? old : { ...old, [node]: message }));
        // Only retain views across transport errors. Access revocation,
        // unpairing and confirmed empty lists release them immediately.
        if (
          !/offline|network|fetch|timed? ?out|transport|connection|closed|unreachable|disconnect|load failed|failed to dial/i.test(
            message,
          ) ||
          /denied|forbid|access|auth|permission|unpaired|unknown peer|401|403/i.test(message)
        ) {
          setLists((old) => (old[node]?.length ? { ...old, [node]: [] } : old));
        }
      } finally {
        if (pending.current.get(node) === nonce) pending.current.delete(node);
      }
    },
    [transport],
  );
  const active = Object.values(lists).some((list) => list.length);
  useEffect(() => {
    const { hosts, reachable } = JSON.parse(key) as { hosts: string[]; reachable: string[] };
    const sync = () => {
      setLists((old) => {
        const now = Date.now();
        const current = Object.entries(old);
        if (!current.some(([id, items]) => !hosts.includes(id) || items.some((p) => p.expires_at_ms <= now)))
          return old;
        return Object.fromEntries(
          current
            .filter(([id]) => hosts.includes(id))
            .map(([id, items]) => [id, items.filter((p) => p.expires_at_ms > now)]),
        );
      });
      if (document.hidden) return;
      for (const id of reachable) if (!pending.current.has(id)) void refresh(id);
    };
    sync();
    if (!hosts.length) return;
    const timer = window.setInterval(sync, viewingId ? 950 : active ? 1500 : 4500);
    document.addEventListener("visibilitychange", sync);
    window.addEventListener("focus", sync);
    return () => {
      pending.current.clear();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", sync);
      window.removeEventListener("focus", sync);
    };
  }, [key, active, viewingId, refresh, wsConnected, online]);
  const portals = useMemo(
    () =>
      Object.values(lists)
        .flat()
        .map((p) => {
          const peer = peers.get(p.node);
          return {
            ...p,
            host: peer?.label || "Host",
            offline: (!peer?.online && !peer?.is_local) || !!errors[p.node],
          };
        })
        .sort((a, b) => b.created_at_ms - a.created_at_ms),
    [lists, peers, errors],
  );
  const change = useCallback(
    async (node: string, data: Changes) => {
      const result = await command<Portal>(transport, node, data);
      await refresh(node);
      return result;
    },
    [refresh, transport],
  );
  return { portals, refresh, errors, change };
}

export function PortalProvider({ children }: { children: React.ReactNode }) {
  const {
    transport,
    activeSessionId,
    activeSession,
    sessions,
    eventsBySession,
    sessionsLoaded,
    selectSession,
    chatHome,
    connectModal,
    closeWorkbench,
    setSidebarCollapsed,
    spawnSession,
    sendPrompt,
    moveComposerFiles,
    setSessionDraft,
    setSendingDraft,
    setDraftError,
    showToast,
    info,
    authRequired,
  } = useStore();
  const { machines, refresh: refreshMachine } = useWork();
  const [panel, open] = useState<Panel>(null);
  const [creating, setCreating] = useState(false);
  const [pendingLead, setPendingLead] = useState<string | null>(null);
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [selectedViews, setViews] = useState<Record<string, string>>({});
  const [attachments, setAttachments] = useState<Record<string, Attachment>>({});
  const views = useRef(new Map<string, PreviewTools>());
  const [local, setLocal] = useState<Record<string, LocalView>>({});
  const updateView = useCallback((id: string, view: LocalView | null) => {
    setLocal((old) => {
      const next = { ...old };
      if (view) next[id] = view;
      else delete next[id];
      return next;
    });
  }, []);
  const filePicker = useRef<HTMLInputElement>(null);
  const opening = useRef(false);
  const deepLink = useRef(new URLSearchParams(window.location.search).get("session"));

  const lead = useMemo(() => {
    const current = pendingLead && sessions.get(pendingLead);
    if (current && eligible(current)) return current;
    const saved = [...machines.values()].sort(
      (a, b) => (b.lead?.selected_at_ms ?? 0) - (a.lead?.selected_at_ms ?? 0),
    );
    for (const m of saved) {
      const s = m.lead && sessions.get(m.lead.session_id);
      if (s && s.owner_node === m.node_id && eligible(s)) return s;
    }
    return null;
  }, [pendingLead, sessions, machines]);
  const latest = useRef(lead);
  latest.current = lead;
  useEffect(() => {
    if (pendingLead && [...machines.values()].some((m) => m.lead?.session_id === pendingLead)) {
      setPendingLead(null);
    }
  }, [machines, pendingLead]);

  const list = usePortalList(
    [lead?.owner_node, activeSession?.owner_node, info?.node_id].filter((n): n is string => !!n),
    previewId,
  );
  const portals = useMemo(
    () => list.portals.map((p) => ({ ...forView(p, selectedViews[p.id]), local: local[p.id] })),
    [list.portals, selectedViews, local],
  );
  const live = useLiveSpace(lead, portals, previewId, setPreviewId, open, list.refresh);
  const runningLead = useRef<string | undefined>(undefined);
  useEffect(() => {
    // Show a newly created portal alongside the answer, even when the
    // next idle poll is still a few seconds away.
    if (lead && lead.state !== "running" && runningLead.current === lead.session_id && !authRequired) {
      void list.refresh(lead.owner_node);
      void refreshMachine(lead.owner_node);
      // A lead can present a new app on a worker. Refresh its task's hosts
      // now, without polling every idle host or opening the app on other clients.
      const events = eventsBySession.get(lead.session_id);
      const after =
        events?.findLastIndex(({ kind }) => kind.type === "prompt_accepted" && !kind.source.session_id) ?? -1;
      if (
        events
          ?.slice(after + 1)
          .map(({ kind }) =>
            kind.type === "message_delta" && !kind.parent_call_id && kind.channel !== "reasoning"
              ? kind.text
              : "",
          )
          .join("")
          .includes("wisp://")
      ) {
        const workers = new Set<string>();
        for (const session of sessions.values()) {
          if (
            session.parent_session_id === lead.session_id &&
            session.thread_id === lead.thread_id &&
            session.owner_node !== lead.owner_node &&
            eligible(session) &&
            machines.has(session.owner_node)
          )
            workers.add(session.owner_node);
        }
        for (const node of workers) {
          void refreshMachine(node);
          void list.refresh(node);
        }
      }
    }
    runningLead.current = lead?.state === "running" ? lead.session_id : undefined;
  }, [lead, authRequired, list.refresh, refreshMachine, sessions, eventsBySession, machines]);
  useEffect(() => {
    if (connectModal) live.returnToWork(false);
  }, [connectModal]);
  useEffect(() => {
    if (!sessionsLoaded || authRequired || creating || opening.current) return;
    if (deepLink.current) {
      const id = deepLink.current;
      deepLink.current = null;
      const url = new URL(window.location.href);
      url.searchParams.delete("session");
      window.history.replaceState(window.history.state, "", url);
      if (sessions.has(id)) {
        void selectSession(id);
        return;
      }
    }
    if (chatHome && activeSessionId !== (lead?.session_id ?? null)) {
      void selectSession(lead?.session_id ?? null, true);
    }
  }, [chatHome, activeSessionId, lead, sessionsLoaded, sessions, selectSession, creating, authRequired]);
  useEffect(() => {
    if (!chatHome || authRequired) open(null);
    if (authRequired) {
      setViews({});
      setPreviewId(null);
      setAttachments({});
      setLocal({});
      setPendingLead(null);
    }
  }, [chatHome, authRequired]);

  const home = () => {
    open(null);
    live.returnToWork();
    closeWorkbench();
    void selectSession(latest.current?.session_id ?? null, true);
  };
  const workspace = () => {
    open(null);
    live.returnToWork(false);
    setSidebarCollapsed(false, true);
    void selectSession(null);
  };

  const focusComposer = () =>
    window.requestAnimationFrame(() =>
      document.querySelector<HTMLTextAreaElement>(".wc-compose textarea")?.focus(),
    );
  const attachment = lead ? (attachments[lead.session_id] ?? null) : null;
  const detach = (expected = attachment ?? undefined) => {
    if (!expected) return;
    setAttachments((old) => {
      if (old[expected.sessionId] !== expected) return old;
      const next = { ...old };
      delete next[expected.sessionId];
      return next;
    });
  };
  // Only the explicit Attach action edits a chat draft. A question always
  // starts a separate compose operation, even when the lead is already open.
  const askLead = (question: Question) => {
    open(
      lead ? { kind: "question", question, recipient: lead.session_id } : { kind: "lead", from: question },
    );
  };
  const attach = (context: Reference, replace = false) => {
    if (!lead) return askLead({ context });
    if (attachment && attachment.body !== context.body && !replace) {
      open({ kind: "replace", context });
      return;
    }
    const sessionId = lead.session_id;
    setAttachments((old) => ({ ...old, [sessionId]: { ...context, sessionId } }));
    home();
    focusComposer();
  };
  const choose = async (s: SessionSummary, keepPanel = false) => {
    opening.current = true;
    try {
      await transport.work(s.owner_node, { op: "set_lead", session_id: s.session_id });
      setPendingLead(s.session_id);
      if (!keepPanel) open(null);
      const from = panel?.kind === "lead" && panel.from;
      if (from) open({ kind: "question", question: from, recipient: s.session_id });
      else {
        closeWorkbench();
        await selectSession(s.session_id, true);
      }
      await refreshMachine(s.owner_node);
    } finally {
      opening.current = false;
    }
  };

  const start = async ({ node, driver, path, isolate }: NewLead, first?: FirstMessage, keepPanel = false) => {
    setCreating(true);
    try {
      const prompt = first?.text.trim() ?? "";
      const files = first?.files ?? [];
      const created = await spawnSession(
        {
          node_id: node,
          driver,
          title: `${agentName(driver)} · Main chat`,
          workspace: { path: path.trim() || "." },
          isolate_worktree: isolate,
        },
        "home",
      );
      // Verify the folder and lead before transferring any bytes. Show
      // the first draft while it sends and preserve it if the upload fails.
      const sid = created.session_id;
      if (prompt) setSessionDraft(sid, prompt);
      moveComposerFiles(files, sid);
      if (prompt || files.length) setSendingDraft(true, sid);
      try {
        await choose(created, keepPanel);
      } catch (err) {
        setSendingDraft(false, sid);
        await selectSession(created.session_id);
        showToast(`Couldn't set the lead. Opened the session directly. ${(err as Error).message}`);
        throw err;
      }
      if (prompt || files.length) {
        try {
          const uploaded = await uploadFiles(transport, created.owner_node, files);
          live.onPrompt(created, prompt);
          await sendPrompt(sid, prompt, undefined, uploaded);
          setSessionDraft(sid, "", prompt);
          moveComposerFiles(files, undefined, sid);
        } catch (err) {
          setDraftError(`Message kept as a draft. ${(err as Error).message}`, sid);
        } finally {
          setSendingDraft(false, sid);
        }
      }
      return created;
    } finally {
      setCreating(false);
    }
  };

  const ask = (p: Portal, intent?: "fix" | "trace") =>
    askLead({
      context: portalContext(p, true),
      fix: intent === "fix",
      draft:
        intent === "fix"
          ? "Please fix the issue in the app and reload this preview."
          : intent === "trace"
            ? "What happened during this interaction?"
            : "",
    });
  const bring = (s: SessionSummary) =>
    askLead({
      context: {
        label: s.title,
        title: "Worker session",
        detail: `${agentName(s.driver)} on @${s.owner_name}`,
        body: `Session ${s.title} · ${agentName(s.driver)} on @${s.owner_name}\nSession ID ${s.session_id}\nThread ID ${s.thread_id}`,
      },
    });
  return (
    <Context.Provider
      value={{
        ...list,
        ...live,
        portals,
        selectView: (id, view) => setViews((old) => ({ ...old, [id]: view })),
        panel,
        open,
        lead,
        choose,
        start,
        creating,
        home,
        workspace,
        attachment,
        attach,
        detach,
        views,
        updateView,
        ask,
        askLead,
        bring,
        filePicker,
      }}
    >
      {children}
    </Context.Provider>
  );
}
