import type { SessionSummary } from "../types";
import type { Workspace } from "./model";

export type Location =
  | { tab: "diff"; id: string; path: string }
  | { tab: "files"; id: string; path: string; line?: number }
  | { tab: "preview"; id: string; port: number; path?: string };

export function filePosition(raw: string) {
  const parts = raw.trim().match(/^(.+?)(?:#L(\d+)(?:-L?\d+)?|:(\d+)(?::\d+)?)?$/);
  const path = (parts?.[1] || "").replace(/^\.\//, "");
  const line = Number(parts?.[2] || parts?.[3]);
  return { path, line: Number.isSafeInteger(line) && line > 0 ? line : undefined };
}

// A driver-relative path is relative to its own cwd even if the developer
// last inspected a different checkout. Absolute paths can also name one of
// this agent's explicitly granted directories. Never guess from the basename.
export function agentFile(agent: SessionSummary, workspaces: Workspace[], raw: string) {
  const { path, line } = filePosition(raw);
  if (
    !path ||
    path.length > 4096 ||
    path.includes("\0") ||
    path.startsWith("//") ||
    path.split("/").some((p) => p === ".." || p.toLowerCase() === ".git")
  )
    return;
  const absolute = path.startsWith("/");
  const workspace = workspaces
    .filter(
      (w) =>
        w.node === agent.owner_node &&
        (w.path === agent.workspace_path || w.agents.some((a) => a.session_id === agent.session_id)) &&
        (absolute ? path.startsWith(w.path + "/") : w.path === agent.workspace_path)
    )
    .sort((a, b) => b.path.length - a.path.length)[0];
  if (!workspace) return;
  const relative = absolute ? path.slice(workspace.path.length + 1) : path;
  if (relative && !relative.startsWith("/")) return { workspace, path: relative, line };
}

export function candidateFile(text: string) {
  if (!text || text.length > 4096 || /[\s<>"'\\?&]/.test(text)) return false;
  const { path } = filePosition(text);
  if (path.includes(":") || path.startsWith("//") || path.includes("..")) return false;
  return /(?:^|\/)(?:[A-Za-z0-9_+.-]+\.[A-Za-z][A-Za-z\d]{0,11}|Dockerfile|Makefile|Cargo\.lock)$/i.test(path);
}
