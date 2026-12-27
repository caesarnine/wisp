import type { EventRecord, NativeSubagent } from "../types";

const SUBAGENT_TOOL_NAMES = new Set([
  "agent",
  "task",
  "spawn_agent",
  "subagent",
  "delegate",
  "dispatch_agent",
  "run_subagent",
  "collab_agent",
]);

export function isSubagentToolName(name: string, toolKind?: string | null): boolean {
  if ((toolKind || "").trim().toLowerCase() === "subagent") return true;
  const n = (name || "").trim().toLowerCase();
  if (SUBAGENT_TOOL_NAMES.has(n)) return true;
  return n.endsWith("_subagent") || n.endsWith(":agent") || n.endsWith(":task");
}

function formatToolOutputText(val: unknown): string {
  if (val === null || val === undefined) return "";
  if (typeof val === "string") return val;
  if (typeof val === "object") {
    const obj = val as Record<string, unknown>;
    if (typeof obj.output === "string") return obj.output;
    if (typeof obj.text === "string") return obj.text;
    if (typeof obj.result === "string") return obj.result;
    if (typeof obj.stdout === "string") return obj.stdout;
  }
  try {
    return JSON.stringify(val, null, 2);
  } catch {
    return String(val);
  }
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v.length > 0) : [];
}
export function nativeSource(driver?: string) {
  return (
    "Inside " +
    ({ codex: "Codex", claude: "Claude", antigravity: "Antigravity", pi: "Pi" }[driver || ""] ||
      driver ||
      "provider")
  );
}

// A Codex tool call is an operation on one or more threads. A completed
// spawn or wait does not by itself mean its recipient finished. Claude
// uses a distinct tool call per worker and identifies its parent directly.
export function extractNativeSubagents(sessionId: string, events: EventRecord[]): NativeSubagent[] {
  const results = new Map<string, Extract<EventRecord["kind"], { type: "tool_call_output" }>>();
  for (const { kind } of events) if (kind.type === "tool_call_output") results.set(kind.call_id, kind);
  const byCall = new Map<string, NativeSubagent[]>();
  const byThread = new Map<string, NativeSubagent>();
  const agents: NativeSubagent[] = [];
  for (const ev of events) {
    const k = ev.kind;
    if (
      (k.type === "tool_call_started" || k.type === "tool_call_output" || k.type === "message_delta") &&
      k.parent_call_id
    ) {
      for (const parent of byCall.get(k.parent_call_id) || []) parent.childEvents?.push(ev);
    }
    if (k.type === "tool_call_started" && isSubagentToolName(k.name, k.tool_kind)) {
      const inp = k.input || {};
      const activity = k.name === "subAgentActivity";
      const codex =
        activity ||
        Array.isArray(inp.receiverThreadIds) ||
        (typeof inp.tool === "string" && !k.parent_call_id);
      const output = object(results.get(k.call_id)?.output);
      // Older Wisp hosts sent just the agentsStates map.
      const states = object("agentsStates" in output ? output.agentsStates : output);
      const ids = new Set<string>();
      if (activity && typeof inp.agentThreadId === "string") ids.add(inp.agentThreadId);
      if (codex) {
        for (const id of [...strings(inp.receiverThreadIds), ...strings(output.receiverThreadIds)])
          ids.add(id);
        for (const [id, state] of Object.entries(states))
          if (typeof object(state).status === "string") ids.add(id);
      }
      const linked: NativeSubagent[] = [];
      for (const id of ids.size ? ids : [""]) {
        const prompt = String(inp.prompt || inp.task || inp.instructions || inp.input || "");
        const title = String(
          inp.description ||
            inp.title ||
            inp.role ||
            inp.name ||
            inp.subagent_type ||
            (codex ? prompt || inp.agentPath || "Codex worker" : k.name || "Subagent")
        )
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 64);
        let sub = id ? byThread.get(id) : undefined;
        if (!sub) {
          sub = {
            id: sessionId + ":" + (id || k.call_id),
            parentSessionId: sessionId,
            callId: k.call_id,
            callIds: [],
            threadId: id || undefined,
            parentCallId: k.parent_call_id || undefined,
            title,
            agentType: String(inp.subagent_type || inp.agent_type || inp.model || (codex ? "Codex" : k.name)),
            prompt,
            output: null,
            status: "running",
            startedAtMs: ev.timestamp_ms,
            seq: ev.seq,
            childEvents: [],
          };
          agents.push(sub);
          if (id) byThread.set(id, sub);
        }
        if (activity && typeof inp.agentPath === "string") sub.title = inp.agentPath;
        if (inp.model) sub.agentType = String(inp.model);
        if (prompt && !sub.prompt) sub.prompt = prompt;
        sub.callIds.push(k.call_id);
        linked.push(sub);
      }
      byCall.set(k.call_id, linked);
    } else if (k.type === "tool_call_output") {
      for (const sub of byCall.get(k.call_id) || []) {
        if (!sub.threadId) {
          sub.output = formatToolOutputText(k.output);
          sub.status = k.is_error ? "error" : "done";
          continue;
        }
        const raw = object(k.output);
        const states = object("agentsStates" in raw ? raw.agentsStates : raw);
        const state = object(states[sub.threadId]);
        const status = String(
          state.status || (raw.agentThreadId === sub.threadId ? raw.kind : "") || ""
        ).toLowerCase();
        if (["completed", "done", "closed", "shutdown"].includes(status)) sub.status = "done";
        else if (["failed", "error", "errored", "notfound", "cancelled", "canceled"].includes(status))
          sub.status = "error";
        else if (["started", "running", "inprogress", "pendinginit"].includes(status)) sub.status = "running";
        const answer = state.message ?? state.result ?? raw.result;
        if (answer) sub.output = formatToolOutputText(answer);
        if (k.is_error && !status && sub.callId === k.call_id) sub.status = "error";
      }
    }
  }
  return agents;
}
