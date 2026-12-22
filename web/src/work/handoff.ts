import { deviceState } from "../utils/storage";
import type { WispTransport } from "../transport";
import type { WorkspaceDeltaRef } from "../types";
import type { ChangeFile } from "./delivery";
import type { Workspace, Overview } from "./model";

export type Mode = "clean" | "copy" | "move";
export const intents = { clean: "Start clean", copy: "Send current changes", move: "Move this session" };
export interface Source {
  is_git: boolean;
  stamp: string;
  files: ChangeFile[];
  branch?: string;
  head?: string;
  warning?: string;
}
export interface Selection {
  id: string;
  label: string;
  source?: Workspace;
  data?: Source;
  paths: string[];
  destination: string;
  error?: string;
}
export interface Package {
  source_key: string;
  delta: WorkspaceDeltaRef;
}

export interface Ready extends Selection {
  packed?: Package;
  title: string;
}
export interface Result {
  status: "complete" | "failed" | "running" | "unknown" | "skipped";
  session_id?: string;
  path?: string;
  message?: string;
  warning?: string;
}
export interface Item extends Result {
  id: string;
  label: string;
  destination: string;
  paths: string[];
  request: string;
}
export interface Batch {
  target: string;
  host: string;
  mode: "copy" | "clean";
  items: Item[];
}
export const handoff = <T>(transport: WispTransport, node: string, command: Record<string, unknown>) =>
  transport.work<T>(node, { op: "handoff", command });

export function suggestion(w: Workspace, machines: Map<string, Overview>, target: string) {
  const key = machines.get(w.node)?.source_keys?.[w.id];
  return (key && machines.get(target)?.destinations?.[key]) || (target === w.node ? w.source : "");
}

export function detail(f: ChangeFile) {
  return f.untracked
    ? "Untracked"
    : f.staged && f.unstaged
      ? "Partially staged"
      : f.staged
        ? "Staged"
        : f.status === "deleted"
          ? "Deleted"
          : "Unstaged";
}

export async function prepare(
  transport: WispTransport,
  target: string,
  driver: string,
  row: Selection,
  mode: "clean" | "copy"
) {
  if (!row.source) return;
  const data = row.data;
  if (!data) throw new Error("Read this workspace before continuing.");
  if (!data.is_git && mode === "clean") return;
  if (data.is_git && !row.destination) throw new Error("Choose the matching checkout on the destination.");
  if (mode === "copy" && !row.paths.length) throw new Error("Select at least one file or start clean.");
  const packed = await handoff<Package>(transport, row.source.node, {
    action: "prepare",
    checkout_id: row.id,
    stamp: data.stamp,
    paths: row.paths,
  });
  await handoff(transport, target, { action: "inspect", driver, workspace: row.destination, delta: packed.delta });
  return packed;
}

export const bytes = (size: number) =>
  size < 1024
    ? size + " B"
    : size < 1024 * 1024
      ? (size / 1024).toFixed(1) + " KiB"
      : (size / 1048576).toFixed(1) + " MiB";

// Store only the receipt IDs, destinations and explicit file selection on
// this device. A history read never sends a command or replays instructions.
export function readBatch(key: string): Batch | undefined {
  try {
    const batch = JSON.parse(deviceState.getItem(key) || "null");
    if (batch?.items?.length) return batch;
  } catch {
    /* disabled storage */
  }
}

export function recordBatch(key: string, batch?: Batch) {
  try {
    if (batch) deviceState.setItem(key, JSON.stringify(batch));
    else deviceState.removeItem(key);
  } catch {
    /* the destination keeps the receipt */
  }
}
