import { formatRepoName, formatToolDisplayName, peerHostsSessions } from "../api";
import type { Group, Overview } from "../work/model";
import type {
  ChildRowItem,
  EventRecord,
  HarnessCommand,
  InboxBucket,
  NativeSubagent,
  PeerInfo,
  PlanItem,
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

export function extractNativeSubagents(sessionId: string, events: EventRecord[]): NativeSubagent[] {
  const byCall = new Map<string, NativeSubagent>();
  const order: string[] = [];

  for (const ev of events) {
    const k = ev.kind;
    if (k.type === "tool_call_started" && !k.parent_call_id && isSubagentToolName(k.name, k.tool_kind)) {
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
        childEvents: [],
      });
      order.push(k.call_id);
    } else if (k.type === "tool_call_output" && !k.parent_call_id) {
      const sub = byCall.get(k.call_id);
      if (sub) {
        sub.output = formatToolOutputText(k.output);
        sub.status = k.is_error ? "error" : "done";
      }
    } else if (
      (k.type === "message_delta" || k.type === "tool_call_started" || k.type === "tool_call_output") &&
      k.parent_call_id
    ) {
      const parent = byCall.get(k.parent_call_id);
      if (parent) {
        parent.childEvents = parent.childEvents || [];
        parent.childEvents.push(ev);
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
  const byId = new Map(allSessions.map(s => [s.session_id,s]));
  const linked = allSessions
    .filter(s => {
      if (s.archived_at_ms || s.session_id === parentId || byId.get(parentId)?.archived_at_ms) return false;
      let parent = s.parent_session_id;
      const seen = new Set<string>();
      while (parent && !seen.has(parent)) {
        if (parent === parentId) return true;
        seen.add(parent);
        const ancestor = byId.get(parent);
        if (!ancestor || ancestor.archived_at_ms) break;
        parent = ancestor.parent_session_id;
      }
      return false;
    })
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

  const priority = (child: ChildRowItem) => childNeedsAttention(child) ? 0 : childIsWorking(child) ? 1 : 2;
  return rows.sort((a,b) => priority(a) - priority(b));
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
  unreadDoneIds: Set<string>,
  displayedDecisions?: ReadonlySet<string>
): InboxBucket {
  // The inbox already shows actionable approvals in Decisions. Keep the
  // conversation in its usual group. Fall back to Needs you while loading.
  if ((session.pending_approvals > 0 || session.state === "waiting_approval") &&
      !displayedDecisions?.has(session.session_id)) return "needs_you";
  if (session.archived_at_ms) return "archived";

  if (session.state === "failed") return "needs_you";
  // Only this session can produce its Ready row. A sibling may still be working.
  if (unreadDoneIds.has(session.session_id) && (session.state === "idle" || session.state === "cold")) return "ready";
  if (children.some(child => childNeedsAttention(child) &&
    !(child.kind === "linked" && child.status === "needs_you" && displayedDecisions?.has(child.session.session_id))
  )) return "needs_you";
  if (session.state === "running" || session.state === "migrating" || children.some(childIsWorking)) return "working";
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
  machines: Map<string, Overview>;
  groups: Map<string, Group>;
}

export function hasFilters(filters: InboxFilters) {
  return !!(filters.query.trim() || filters.repo || filters.machine);
}

// Apply all facets to the same session, including nested conversations.
export function matchesSession(s: SessionSummary, repo: string, filters: InboxFilters, children: ChildRowItem[] = []) {
  if (filters.repo && repo !== filters.repo) return false;
  if (filters.machine && s.owner_name !== filters.machine) return false;
  const query = filters.query.trim().toLowerCase();
  if (!query) return true;
  const task = filters.groups.get(s.thread_id)?.task;
  const profile = filters.machines.get(s.owner_node)?.profile;
  return [
    s.title, s.session_id, s.driver, "@" + s.owner_name, repo, s.workspace_path, s.last_summary,
    task?.title, task?.project, task?.objective, task?.summary, profile?.description, ...(profile?.capabilities ?? []),
  ].some(field => field?.toLowerCase().includes(query)) ||
    children.some(c => c.kind === "subagent" && c.subagent.title.toLowerCase().includes(query));
}

function nativeRows(s: SessionSummary, events: Map<string, EventRecord[]>): ChildRowItem[] {
  return extractNativeSubagents(s.session_id, events.get(s.session_id) ?? [])
    .map(subagent => ({ kind: "subagent", subagent }));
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
  displayedDecisions: ReadonlySet<string>,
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
  const filtered = hasFilters(filters);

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

  // While searching, show matching conversations directly. During normal
  // browsing, pull unread results out of the tree until each is opened.
  const ready = new Set(all.filter(s =>
    unreadDoneIds.has(s.session_id) && classifySessionBucket(s, [], unreadDoneIds) === "ready"
  ).map(s => s.session_id));

  const buckets: Record<InboxBucket, InboxGroupEntry[]> = {
    needs_you: [],
    ready: [],
    working: [],
    open: [],
    archived: [],
  };

  for (const s of all) {
    const parentSession = s.parent_session_id ? sessionsMap.get(s.parent_session_id) : undefined;
    const nested = parentSession && !parentSession.archived_at_ms && !s.archived_at_ms;
    if (nested && !filtered && !ready.has(s.session_id)) continue;
    const repoName = repoFor(s);
    const children = filtered || nested
      ? nativeRows(s, eventsBySession)
      : getChildRowsForParent(s.session_id, all, eventsBySession)
          .filter(c => c.kind !== "linked" || !ready.has(c.session.session_id));
    if (!matchesSession(s, repoName, filters, children)) continue;
    const bucket = classifySessionBucket(s, children, unreadDoneIds, displayedDecisions);
    buckets[bucket].push({ session: s, bucket, children, repoName, parentSession });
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
  const repoFor = (s: SessionSummary) =>
    formatRepoName(s.workspace_path, s.repo_url, localNodeId && s.owner_node === localNodeId ? localCwd : null);

  const byNode = new Map<string, InboxGroupEntry[]>();

  for (const s of all) {
    if (s.archived_at_ms) continue;
    const repoName = repoFor(s);
    const parentSession = s.parent_session_id ? sessionsMap.get(s.parent_session_id) || null : null;

    // In Machines view every linked session has its own first-class row under its host machine,
    // so only attach in-harness native subagents as child rows to avoid duplicating linked children.
    const children = nativeRows(s, eventsBySession);
    if (!matchesSession(s, repoName, filters, children)) continue;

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
    if (!peerHostsSessions(peer)) continue;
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

export interface SessionUsageBreakdown {
  input: number;
  output: number;
  cacheRead: number;
  cacheCreation: number;
  reasoning: number;
  costUsd: number;
  contextTokens: number | null;
  contextWindow: number | null;
  turns: number;
}

export function computeSessionUsage(
  events: EventRecord[],
  session?: SessionSummary | null
): SessionUsageBreakdown {
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheCreation = 0;
  let reasoning = 0;
  let costUsd = 0;
  let contextTokens: number | null = session?.context_tokens ?? null;
  let contextWindow: number | null = session?.context_window ?? null;
  let turns = 0;

  const applyContext = (u: TokenUsage) => {
    if (typeof u.context_tokens === "number" && u.context_tokens > 0) {
      contextTokens = u.context_tokens;
    } else if (u.input_tokens > 0 || (u.cache_read_tokens || 0) > 0) {
      const est = u.input_tokens + (u.cache_read_tokens || 0) + (u.cache_creation_tokens || 0);
      if (est > 0) contextTokens = est;
    }
    if (typeof u.context_window === "number" && u.context_window > 0) {
      contextWindow = u.context_window;
    }
  };

  for (const ev of events) {
    if (ev.kind.type === "turn_completed") {
      turns++;
      const u: TokenUsage | null | undefined = ev.kind.usage;
      if (u) {
        input += u.input_tokens || 0;
        output += u.output_tokens || 0;
        cacheRead += u.cache_read_tokens || 0;
        cacheCreation += u.cache_creation_tokens || 0;
        reasoning += u.reasoning_tokens || 0;
        if (typeof u.cost_usd === "number" && Number.isFinite(u.cost_usd)) costUsd += u.cost_usd;
        applyContext(u);
      }
    } else if (ev.kind.type === "context_usage_updated") {
      applyContext(ev.kind.usage);
      if (typeof ev.kind.usage.cost_usd === "number" && ev.kind.usage.cost_usd > costUsd) {
        costUsd = ev.kind.usage.cost_usd;
      }
    } else if (ev.kind.type === "compaction_event" && ev.kind.phase === "completed") {
      if (typeof ev.kind.tokens_after === "number" && ev.kind.tokens_after > 0) {
        contextTokens = ev.kind.tokens_after;
      }
    }
  }

  if (typeof session?.total_cost_usd === "number" && session.total_cost_usd > costUsd) {
    costUsd = session.total_cost_usd;
  }

  return {
    input,
    output,
    cacheRead,
    cacheCreation,
    reasoning,
    costUsd,
    contextTokens,
    contextWindow,
    turns,
  };
}

export function extractLatestPlan(
  events: EventRecord[]
): { explanation: string | null; items: PlanItem[] } | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const k = events[i].kind;
    if (k.type === "plan_updated") {
      if (!Array.isArray(k.items) || k.items.length === 0) return null;
      return { explanation: k.explanation || null, items: k.items };
    }
  }
  return null;
}

export function extractSessionCommands(events: EventRecord[]): HarnessCommand[] {
  for (let i = events.length - 1; i >= 0; i--) {
    const k = events[i].kind;
    if (k.type === "commands_updated" && Array.isArray(k.commands)) {
      return k.commands;
    }
  }
  return [];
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
      if (k.type === "compaction_event" && k.phase === "started") {
        return "Compacting context…";
      }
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
    if (session.plan_summary?.active) {
      return `${session.plan_summary.completed}/${session.plan_summary.total} · ${session.plan_summary.active}`;
    }
    return "Working…";
  }
  return session.last_summary || null;
}
