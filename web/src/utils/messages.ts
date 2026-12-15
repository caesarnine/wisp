import type { PendingApproval, SessionSummary } from "../types";

export function cleanStandaloneEnvelopePrompt(text: string): string {
  const s = String(text || "");
  if (!s.startsWith("[Message from ")) return s;
  const nl = s.indexOf("\n");
  const firstLine = nl === -1 ? s : s.slice(0, nl);
  if (!firstLine.endsWith("]")) return s;
  const cleanedHeader = firstLine.replace(
    /\s*\((?:msg_id|from_session|correlation_id):[^)]*\)(?=\]$)/,
    ""
  );
  if (nl === -1) return cleanedHeader;
  return `${cleanedHeader}\n${s.slice(nl + 1)}`;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

// Claude supplies the arguments directly. Other clients can wrap them, or
// request permission for a tool without exposing its arguments at all.
export function messageApproval(approval: PendingApproval) {
  const match = /^(?:mcp__wisp__|wisp\/)?wisp_(reply|send)$/.exec(approval.tool);
  if (!match) return null;
  const raw = record(approval.args);
  const args = record(raw?.arguments) ?? record(record(raw?._meta)?.tool_arguments) ?? raw;
  return {
    reply: match[1] === "reply",
    target: typeof args?.target_session === "string" ? args.target_session : null,
    correlation: typeof args?.correlation_id === "string" ? args.correlation_id : null,
    message: typeof args?.message === "string" ? args.message : null,
    workspace: args?.attach_workspace === true,
    interrupt: args?.interrupt === true,
  };
}

export function decisionTitle(approval: PendingApproval, sessions: Map<string, SessionSummary>) {
  const msg = messageApproval(approval);
  if (!msg) return approval.summary || approval.tool;
  const action = msg.reply ? "Reply" : "Send message";
  if (!msg.target) return action + " via Wisp";
  const target = sessions.get(msg.target);
  return action + " to " + (target ? target.title + " · @" + target.owner_name : msg.target);
}
