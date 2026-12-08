import { formatRepoName, formatToolDisplayName } from "../api";
import type {
  ChildRowItem,
  EventRecord,
  InboxBucket,
  NativeSubagent,
  PeerInfo,
  PortTunnelInfo,
  SessionSummary,
  TokenUsage,
} from "../types";

const SUBAGENT_TOOL_NAMES = new Set([
  "agent",
  "task",
  "spawn_agent",
  "subagent",
  "delegate",
  "dispatch_agent",
  "run_subagent",
]);

export function isSubagentToolName(name: string): boolean {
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

export function extractNativeSubagents(sessionId: string, events: EventRecord[]): NativeSubagent[] {
  const byCall = new Map<string, NativeSubagent>();
  const order: string[] = [];

  for (const ev of events) {
    const k = ev.kind;
    if (k.type === "tool_call_started" && isSubagentToolName(k.name)) {
      const inp = k.input || {};
      const title = String(
        inp.description || inp.title || inp.role || inp.name || inp.subagent_type || k.name || "Subagent"
      )
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 64);
      const agentType = String(inp.subagent_type || inp.agent_type || inp.model || k.name || "subagent");
      const prompt = String(inp.prompt || inp.task || inp.instructions || inp.input || "");
      byCall.set(k.call_id, {
        id: `${sessionId}:${k.call_id}`,
        parentSessionId: sessionId,
        callId: k.call_id,
        title: title || "Subagent",
        agentType,
        prompt,
        output: null,
        status: "running",
        startedAtMs: ev.timestamp_ms,
        seq: ev.seq,
      });
      order.push(k.call_id);
    } else if (k.type === "tool_call_output") {
      const sub = byCall.get(k.call_id);
      if (sub) {
        sub.output = formatToolOutputText(k.output);
        sub.status = k.is_error ? "error" : "done";
      }
    }
  }

  return order.map((id) => byCall.get(id)!).filter(Boolean);
}

export function getChildRowsForParent(
  parentId: string,
  allSessions: SessionSummary[],
  eventsBySession: Map<string, EventRecord[]>
): ChildRowItem[] {
  const rows: ChildRowItem[] = [];

  // 1. Linked sessions spawned via wisp_spawn (parent_session_id === parentId)
  const linked = allSessions
    .filter((s) => s.parent_session_id === parentId && !s.archived_at_ms)
    .sort((a, b) => a.updated_at_ms - b.updated_at_ms);

  for (const s of linked) {
    const status: "needs_you" | "working" | "done" | "error" =
      s.pending_approvals > 0 || s.state === "waiting_approval"
        ? "needs_you"
        : s.state === "failed"
          ? "error"
          : s.state === "running" || s.state === "migrating"
            ? "working"
            : "done";
    rows.push({ kind: "linked", session: s, status });
  }

  // 2. Native in-harness subagents parsed from tool calls
  const nativeSubs = extractNativeSubagents(parentId, eventsBySession.get(parentId) || []);
  for (const sub of nativeSubs) {
    rows.push({ kind: "subagent", subagent: sub });
  }

  return rows;
}

export function childNeedsAttention(child: ChildRowItem): boolean {
  if (child.kind === "linked") return child.status === "needs_you" || child.status === "error";
  return child.subagent.status === "error";
}

export function childIsWorking(child: ChildRowItem): boolean {
  if (child.kind === "linked") return child.status === "working";
  return child.subagent.status === "running";
}

export function classifySessionBucket(
  session: SessionSummary,
  children: ChildRowItem[],
  unreadDoneIds: Set<string>
): InboxBucket {
  if (session.archived_at_ms) return "archived";

  const selfNeeds =
    session.pending_approvals > 0 ||
    session.state === "waiting_approval" ||
    session.state === "failed";
  const anyChildNeeds = children.some(childNeedsAttention);

  if (selfNeeds || anyChildNeeds) return "needs_you";

  if (
    session.state === "running" ||
    session.state === "migrating" ||
    children.some(childIsWorking)
  ) {
    return "working";
  }

  if (unreadDoneIds.has(session.session_id)) return "ready";

  return "open";
}

export interface InboxGroupEntry {
  session: SessionSummary;
  bucket: InboxBucket;
  children: ChildRowItem[];
  repoName: string;
  parentSession?: SessionSummary | null;
}

export interface InboxFilters {
  query: string;
  repo: string | null;
  machine: string | null;
}

export interface MachineGroup {
  peer: PeerInfo;
  entries: InboxGroupEntry[];
}

export function buildInboxEntries(
  sessionsMap: Map<string, SessionSummary>,
  eventsBySession: Map<string, EventRecord[]>,
  unreadDoneIds: Set<string>,
  filters: InboxFilters,
  localNodeId?: string | null,
  localCwd?: string | null
): {
  buckets: Record<InboxBucket, InboxGroupEntry[]>;
  repos: string[];
  machines: string[];
  totalActive: number;
  needsYouCount: number;
  readyCount: number;
  workingCount: number;
} {
  const all = Array.from(sessionsMap.values());
  const sessionIds = new Set(all.map((s) => s.session_id));

  const repoFor = (s: SessionSummary) =>
    formatRepoName(s.workspace_path, s.repo_url, localNodeId && s.owner_node === localNodeId ? localCwd : null);

  // Collect facet values across all non-archived sessions (including linked children)
  const repoSet = new Set<string>();
  const machineSet = new Set<string>();
  for (const s of all) {
    if (s.archived_at_ms) continue;
    const rn = repoFor(s);
    if (rn) repoSet.add(rn);
    if (s.owner_name) machineSet.add(s.owner_name);
  }

  // Top-level sessions are those without a parent OR whose parent no longer exists
  const topLevel = all.filter(
    (s) => !s.parent_session_id || !sessionIds.has(s.parent_session_id)
  );

  const buckets: Record<InboxBucket, InboxGroupEntry[]> = {
    needs_you: [],
    ready: [],
    working: [],
    open: [],
    archived: [],
  };

  const q = filters.query.trim().toLowerCase();

  for (const s of topLevel) {
    const repoName = repoFor(s);
    const children = getChildRowsForParent(s.session_id, all, eventsBySession);

    if (filters.repo && repoName !== filters.repo) continue;
    if (filters.machine) {
      const childOnMachine = children.some(
        (c) => c.kind === "linked" && c.session.owner_name === filters.machine
      );
      if (s.owner_name !== filters.machine && !childOnMachine) continue;
    }
    if (q) {
      const childHay = children
        .map((c) =>
          c.kind === "linked"
            ? `${c.session.title} ${c.session.driver} ${c.session.owner_name}`
            : c.subagent.title
        )
        .join(" ");
      const hay = `${s.title} ${s.driver} ${s.owner_name} ${repoName} ${s.workspace_path} ${s.last_summary || ""} ${childHay}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }

    const bucket = classifySessionBucket(s, children, unreadDoneIds);
    buckets[bucket].push({ session: s, bucket, children, repoName });
  }

  const byRecent = (a: InboxGroupEntry, b: InboxGroupEntry) =>
    b.session.updated_at_ms - a.session.updated_at_ms;

  buckets.needs_you.sort(byRecent);
  buckets.ready.sort(byRecent);
  buckets.working.sort(byRecent);
  buckets.open.sort(byRecent);
  buckets.archived.sort(
    (a, b) => (b.session.archived_at_ms || b.session.updated_at_ms) - (a.session.archived_at_ms || a.session.updated_at_ms)
  );

  return {
    buckets,
    repos: Array.from(repoSet).sort(),
    machines: Array.from(machineSet).sort(),
    totalActive:
      buckets.needs_you.length +
      buckets.ready.length +
      buckets.working.length +
      buckets.open.length,
    needsYouCount: buckets.needs_you.length,
    readyCount: buckets.ready.length,
    workingCount: buckets.working.length,
  };
}

/**
 * Machines view grouping: lists EVERY non-archived session directly under the
 * machine that hosts it — including cross-machine linked child sessions spawned
 * via `wisp_spawn` (which carry `parentSession` provenance so users know who
 * spawned them while still managing all compute running on each server).
 */
export function buildMachineGroups(
  sessionsMap: Map<string, SessionSummary>,
  eventsBySession: Map<string, EventRecord[]>,
  unreadDoneIds: Set<string>,
  sortedPeers: PeerInfo[],
  filters: InboxFilters,
  localNodeId?: string | null,
  localCwd?: string | null
): MachineGroup[] {
  const all = Array.from(sessionsMap.values());
  const q = filters.query.trim().toLowerCase();
  const repoFor = (s: SessionSummary) =>
    formatRepoName(s.workspace_path, s.repo_url, localNodeId && s.owner_node === localNodeId ? localCwd : null);

  const byNode = new Map<string, InboxGroupEntry[]>();

  for (const s of all) {
    if (s.archived_at_ms) continue;
    const repoName = repoFor(s);
    const parentSession = s.parent_session_id ? sessionsMap.get(s.parent_session_id) || null : null;

    // In Machines view every linked session has its own first-class row under its host machine,
    // so only attach in-harness native subagents as child rows to avoid duplicating linked children.
    const nativeSubs = extractNativeSubagents(s.session_id, eventsBySession.get(s.session_id) || []);
    const children: ChildRowItem[] = nativeSubs.map((subagent) => ({ kind: "subagent", subagent }));

    if (filters.repo && repoName !== filters.repo) continue;
    if (filters.machine && s.owner_name !== filters.machine) continue;
    if (q) {
      const parentHay = parentSession ? parentSession.title : "";
      const hay = `${s.title} ${s.driver} ${s.owner_name} ${repoName} ${s.workspace_path} ${s.last_summary || ""} ${parentHay}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }

    const bucket = classifySessionBucket(s, children, unreadDoneIds);
    const entry: InboxGroupEntry = { session: s, bucket, children, repoName, parentSession };
    const list = byNode.get(s.owner_node) || [];
    list.push(entry);
    byNode.set(s.owner_node, list);
  }

  const bucketRank: Record<InboxBucket, number> = {
    needs_you: 0,
    working: 1,
    ready: 2,
    open: 3,
    archived: 4,
  };

  for (const list of byNode.values()) {
    list.sort((a, b) => {
      const r = bucketRank[a.bucket] - bucketRank[b.bucket];
      if (r !== 0) return r;
      return b.session.updated_at_ms - a.session.updated_at_ms;
    });
  }

  const groups: MachineGroup[] = [];
  const seenNodes = new Set<string>();
  for (const peer of sortedPeers) {
    if (filters.machine && peer.label !== filters.machine) continue;
    seenNodes.add(peer.endpoint_id);
    groups.push({
      peer,
      entries: byNode.get(peer.endpoint_id) || [],
    });
  }

  // Fallback for sessions whose owner_node isn't in sortedPeers (e.g., offline historical peer)
  for (const [nodeId, entries] of byNode.entries()) {
    if (seenNodes.has(nodeId)) continue;
    const sample = entries[0]?.session;
    groups.push({
      peer: {
        endpoint_id: nodeId,
        label: sample?.owner_name || nodeId.slice(0, 8),
        role: "server",
        is_local: false,
        online: false,
      },
      entries,
    });
  }

  return groups;
}

export function computeSessionUsage(events: EventRecord[]): {
  input: number;
  output: number;
  costUsd: number;
  turns: number;
} {
  let input = 0;
  let output = 0;
  let costUsd = 0;
  let turns = 0;
  for (const ev of events) {
    if (ev.kind.type === "turn_completed") {
      turns++;
      const u: TokenUsage | null | undefined = ev.kind.usage;
      if (u) {
        input += u.input_tokens || 0;
        output += u.output_tokens || 0;
        if (typeof u.cost_usd === "number") costUsd += u.cost_usd;
      }
    }
  }
  return { input, output, costUsd, turns };
}

export interface DetectedPort {
  port: number;
  subpath: string;
  label: string | null;
  activeTunnel: boolean;
}

export function extractLoopbackPorts(text: string): { port: number; subpath: string }[] {
  if (!text) return [];
  const regex = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0):(\d{2,5})(\/[^\s)`"'<>]*)?/gi;
  const seen = new Map<number, string>();
  let m: RegExpExecArray | null;
  while ((m = regex.exec(text)) !== null) {
    const port = Number(m[1]);
    if (port >= 1 && port <= 65535 && !seen.has(port)) {
      seen.set(port, m[2] || "/");
    }
  }
  return Array.from(seen.entries()).map(([port, subpath]) => ({ port, subpath }));
}

export function collectSessionPorts(
  session: SessionSummary | undefined,
  events: EventRecord[],
  tunnels: PortTunnelInfo[]
): DetectedPort[] {
  const byPort = new Map<number, DetectedPort>();
  if (session) {
    for (const t of tunnels) {
      if (t.node_id === session.owner_node || (session.owner_name && t.node_name === session.owner_name)) {
        byPort.set(t.remote_port, {
          port: t.remote_port,
          subpath: "/",
          label: t.label || null,
          activeTunnel: true,
        });
      }
    }
  }
  let acc = "";
  for (const ev of events) {
    const k = ev.kind;
    if (k.type === "port_exposed") {
      const prev = byPort.get(k.port);
      byPort.set(k.port, {
        port: k.port,
        subpath: "/",
        label: k.label || prev?.label || null,
        activeTunnel: prev?.activeTunnel || false,
      });
    } else if (k.type === "message_delta" && k.channel === "assistant") {
      acc += k.text;
    } else if (k.type === "turn_completed") {
      for (const hit of extractLoopbackPorts(acc)) {
        if (!byPort.has(hit.port)) {
          byPort.set(hit.port, { port: hit.port, subpath: hit.subpath, label: null, activeTunnel: false });
        }
      }
      acc = "";
    }
  }
  for (const hit of extractLoopbackPorts(acc)) {
    if (!byPort.has(hit.port)) {
      byPort.set(hit.port, { port: hit.port, subpath: hit.subpath, label: null, activeTunnel: false });
    }
  }
  return Array.from(byPort.values());
}

export function getLatestActivityLabel(session: SessionSummary, events: EventRecord[]): string | null {
  if (session.state === "running") {
    for (let i = events.length - 1; i >= 0; i--) {
      const k = events[i].kind;
      if (k.type === "tool_call_started") {
        const inp = k.input || {};
        const fmt = formatToolDisplayName(k.name);
        const toolLabel = fmt.prefix ? `${fmt.prefix} · ${fmt.label}` : fmt.label;
        if (typeof inp.command === "string") return `$ ${inp.command.split("\n")[0].slice(0, 48)}`;
        if (typeof inp.file_path === "string" || typeof inp.path === "string") {
          const p = String(inp.file_path || inp.path);
          return `${toolLabel} ${p.split("/").pop() || p}`;
        }
        if (typeof inp.description === "string") return inp.description.slice(0, 52);
        return `Running ${toolLabel}…`;
      }
      if (k.type === "message_delta" && k.channel === "reasoning") return "Thinking…";
      if (k.type === "message_delta" && k.channel === "assistant") return "Writing response…";
      if (k.type === "prompt_accepted") break;
    }
    return "Working…";
  }
  return session.last_summary || null;
}
