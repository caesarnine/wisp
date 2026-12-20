import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "../store";
import { groupTasks, type Group, type Overview } from "./model";
import type { PendingApproval, SessionSummary } from "../types";
import "./work.css";

type Panel =
  | { kind: "machine"; id: string }
  | { kind: "continue"; id: string }
  | { kind: "decision"; id: string }
  | null;

interface WorkState {
  machines: Map<string, Overview>;
  errors: Map<string, string>;
  groups: Map<string, Group>;
  current?: Group;
  pending: { session: SessionSummary; approval: PendingApproval }[];
  panel: Panel;
  open: (panel: Panel) => void;
  refresh: (id: string) => Promise<void>;
}

const Context = createContext<WorkState | null>(null);
export function useWork() {
  const value = useContext(Context);
  if (!value) throw new Error("Missing WorkProvider");
  return value;
}

function updated<T>(old: Map<string, T>, id: string, data?: T) {
  const next = new Map(old);
  if (data === undefined) next.delete(id);
  else next.set(id, data);
  return next;
}

export function WorkProvider({ children }: { children: React.ReactNode }) {
  const { hostPeers, sessions, activeSession, approvalsBySession, transport, transportReady, authRequired, wsConnected, showToast } = useStore();
  const [machines, setMachines] = useState(new Map<string, Overview>());
  const [errors, setErrors] = useState(new Map<string, string>());
  const [panel, open] = useState<Panel>(null);
  const requests = useRef(new Map<string, symbol>());
  const refresh = useCallback(async (id: string) => {
    const key = Symbol();
    requests.current.set(id, key);
    try {
      const result = await transport.work<Overview>(id, { op: "overview" });
      if (result?.node_id !== id) throw new Error("Machine did not confirm its identity");
      if (requests.current.get(id) !== key) return;
      setMachines(old => updated(old, id, result));
      setErrors(old => old.has(id) ? updated(old, id) : old);
    } catch (e) {
      if (requests.current.get(id) === key) setErrors(old => updated(old, id, (e as Error).message));
    } finally {
      if (requests.current.get(id) === key) requests.current.delete(id);
    }
  }, [transport]);

  const hosts = hostPeers.map(p => [p.endpoint_id, !!(p.is_local || p.online)] as const);
  const signature = JSON.stringify(hosts);
  useEffect(() => {
    const known = new Map<string, boolean>(JSON.parse(signature));
    if (authRequired || !transportReady) {
      known.clear();
      open(null);
    }
    setMachines(old => new Map([...old].filter(([id]) => known.has(id))));
    setErrors(old => new Map([...old].filter(([id]) => known.has(id))));
    const sync = () => {
      for (const [id, online] of known) if (online && !requests.current.has(id)) void refresh(id);
    };
    sync();
    const timer = window.setInterval(() => { if (!document.hidden) sync(); }, 15000);
    window.addEventListener("focus", sync);
    return () => {
      requests.current.clear();
      window.clearInterval(timer);
      window.removeEventListener("focus", sync);
    };
  }, [signature, authRequired, transportReady, refresh, wsConnected]);

  const previousSessions = useRef(sessions);
  useEffect(() => {
    const changed = new Set<string>();
    for (const [id,session] of sessions) {
      const previous = previousSessions.current.get(id)?.owner_node;
      if (previous && previous !== session.owner_node) {
        changed.add(previous);
        changed.add(session.owner_node);
      }
    }
    previousSessions.current = sessions;
    changed.forEach(id => void refresh(id));
  }, [sessions, refresh]);

  const groups = useMemo(() => groupTasks(sessions, machines), [sessions, machines]);
  const current = activeSession ? groups.get(activeSession.thread_id) : undefined;
  const pending = useMemo(() => [...sessions.values()].flatMap(session =>
    (approvalsBySession.get(session.session_id) ?? []).map(approval => ({ session, approval }))
  ).sort((a,b) => a.approval.created_at_ms - b.approval.created_at_ms), [sessions, approvalsBySession]);
  useEffect(() => {
    const review = (event: Event) => {
      if (authRequired) return;
      const id = (event as CustomEvent<string>).detail;
      if (!pending.some((item) => item.approval.approval_id === id)) {
        showToast("This request is no longer pending.");
      } else if (!document.querySelector("dialog[open]")) {
        open({ kind: "decision", id });
      }
    };
    window.addEventListener("wisp-review", review);
    return () => window.removeEventListener("wisp-review", review);
  }, [pending, authRequired, showToast]);
  return <Context.Provider value={{ machines, errors, groups, current, pending, panel, open, refresh }}>
    {children}
  </Context.Provider>;
}
