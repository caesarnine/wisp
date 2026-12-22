import { useState, useSyncExternalStore, type Dispatch, type SetStateAction } from "react";
import type { PendingApproval } from "../types";

// An approval can be open in a conversation and the global queue. Keep
// unfinished answers together in the tab, never serialize sensitive form
// fields, and never retain a submitted decision to send after reconnect.
const drafts = new Map<string, Map<string, unknown>>();
const listeners = new Set<() => void>();

function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
function key(a: PendingApproval) {
  return a.session_id + "." + a.approval_id;
}

export function retainPendingResponses(pending: Map<string, PendingApproval[]>) {
  if (!drafts.size) return;
  const current = new Set([...pending.values()].flatMap((rows) => rows.map(key)));
  for (const id of drafts.keys()) if (!current.has(id)) drafts.delete(id);
}

export function useResponseField<T>(
  approval: PendingApproval,
  field: string,
  initial: T | (() => T)
): [T, Dispatch<SetStateAction<T>>] {
  const id = key(approval);
  const [start] = useState(initial);
  const get = () => (drafts.get(id)?.get(field) as T | undefined) ?? start;
  const value = useSyncExternalStore(subscribe, get);
  const set: Dispatch<SetStateAction<T>> = (next) => {
    const fields = drafts.get(id) ?? new Map<string, unknown>();
    fields.set(field, typeof next === "function" ? (next as (old: T) => T)(get()) : next);
    drafts.set(id, fields);
    listeners.forEach((fn) => fn());
  };
  return [value, set];
}
