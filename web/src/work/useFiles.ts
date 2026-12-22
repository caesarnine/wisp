import { useEffect, useState } from "react";
import { useStore } from "../store";
import { useWork } from "./context";
import type { Workspace } from "./model";

interface FileList {
  files: string[];
  truncated?: boolean;
  error?: string;
}

// A slow or disconnected host must not hold up the other results. Keep the
// order fixed and bind every response to its exact checkout and search text.
export function useFiles(targets: Workspace[], query: string, refresh = 0) {
  const { transport } = useStore();
  const { machines, errors } = useWork();
  const [results, update] = useState<{ key: string; lists: Map<string, FileList> }>();
  const text = query.trim();
  const inputs = targets.map((w) => {
    const host = machines.get(w.node);
    const error =
      errors.get(w.node) ||
      (host?.access?.workspace === false
        ? "File access is disabled."
        : host && (host.work_version || 0) < 2
          ? "Update this host to browse files."
          : undefined);
    return { id: w.id, node: w.node, error };
  });
  const key = JSON.stringify([inputs, text, refresh]);
  useEffect(() => {
    if (!inputs.length) return;
    let live = true;
    const lists = new Map<string, FileList>();
    const timer = window.setTimeout(
      () => {
        for (const { id, node, error } of inputs) {
          if (error) continue;
          transport
            .work<FileList>(node, { op: "file", checkout_id: id, command: { action: "list", query: text } })
            .catch((e) => ({ files: [], error: (e as Error).message }))
            .then((result) => {
              if (!live) return;
              lists.set(id, result);
              update({ key, lists: new Map(lists) });
            });
        }
      },
      text ? 160 : 0
    );
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [key, transport]);
  const rows = targets.map((workspace, i) => {
    const error = inputs[i].error;
    const list = results?.key === key && results.lists.get(workspace.id);
    return { workspace, files: [] as string[], error, truncated: false, pending: !error && !list, ...(list || {}) };
  });
  return { rows, loading: rows.some((r) => r.pending) };
}
