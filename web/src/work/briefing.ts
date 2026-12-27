import type { SessionSummary } from "../types";
import type { AssignmentRow, Participant } from "./assignments";
import type { Attention, Group, Overview } from "./model";

// Use the nearest responsible Manager, including their earlier conversations.
// An agent can participate in multiple assignments, so follow the actual chain.
export function responsibility(
  row: AssignmentRow,
  rows: Map<string, AssignmentRow>,
  hosts: Map<string, Overview>
) {
  const seen = new Set<string>();
  let at: AssignmentRow | undefined = row;
  while (at && !seen.has(at.id)) {
    seen.add(at.id);
    const dir = hosts.get(at.requester.node)?.addresses;
    const identity = dir?.bindings[at.requester.session_id];
    if (dir && identity && Object.values(dir.leads).includes(identity)) {
      return {
        label: dir.names?.[identity] || at.requester.title,
        id: at.requester.node + "/" + identity,
        avatar: dir.managers?.[identity]?.avatar,
      };
    }
    const parent: AssignmentRow | undefined = (at.parent_id && rows.get(at.parent_id)) || undefined;
    if (
      parent?.worker?.session_id !== at.requester.session_id ||
      parent.worker.node !== at.requester.node ||
      parent.worker.thread_id !== at.requester.thread_id ||
      (parent.worker.generation != null &&
        at.requester.generation != null &&
        parent.worker.generation !== at.requester.generation)
    )
      break;
    at = parent;
  }
  return {
    label: row.requester.title,
    id: row.requester.node + "/" + row.requester.session_id,
    avatar: undefined,
  };
}

export function participantName(agent: Participant, hosts: Map<string, Overview>) {
  return hosts.get(agent.node)?.agent_names?.[agent.session_id] || agent.title;
}

export function summarize(
  groups: Map<string, Group>,
  jobs: AssignmentRow[],
  attention: Attention[],
  hosts: Map<string, Overview>,
  since: Record<string, number>
) {
  const byId = new Map(jobs.map((a) => [a.id, a]));
  const recent = new Map<
    string,
    { label: string; summary: string; at: number; job?: string; session?: string }
  >();
  const working: { session: SessionSummary; phase?: string }[] = [];
  const progress: Record<string, string> = {
    preparing: "Preparing workspace",
    verifying: "Running checks",
    repairing: "Repairing",
    publishing: "Publishing",
    monitoring: "Monitoring pull request",
  };
  const workers = new Set<string>();
  const seen = new Map<string, number>();
  const owners = new Set(attention.filter((a) => a.kind !== "result").map((a) => a.session.session_id));
  function observed(node: string, at: number) {
    if (!Number.isSafeInteger(at) || at <= 0) return false;
    seen.set(node, Math.max(seen.get(node) || 0, at));
    return at > (since[node] || 0);
  }
  for (const a of jobs) {
    if (a.worker) workers.add(a.worker.session_id);
    if (a.report.phase === "blocked") owners.add(a.requester.session_id);
    const current = a.worker || a.requester;
    if (
      !observed(current.node, a.report.updated_at_ms) ||
      owners.has(current.session_id) ||
      !["returned", "completed", "stopped"].includes(a.report.phase) ||
      !a.report.summary
    )
      continue;
    const { label, id } = responsibility(a, byId, hosts);
    if (a.report.updated_at_ms > (recent.get(id)?.at || 0))
      recent.set(id, { label, summary: a.report.summary, at: a.report.updated_at_ms, job: a.id });
  }
  for (const g of groups.values())
    for (const s of g.active) {
      const host = hosts.get(s.owner_node);
      const run = host?.executions?.[s.session_id];
      const phase = run && run.generation === s.generation ? progress[run.state] : undefined;
      if (s.state === "running" || phase) working.push({ session: s, phase });
      if (
        !observed(s.owner_node, s.updated_at_ms) ||
        !s.last_summary ||
        owners.has(s.session_id) ||
        s.state === "running" ||
        phase ||
        workers.has(s.session_id)
      )
        continue;
      const identity = host?.addresses?.bindings[s.session_id];
      const key = identity
        ? s.owner_node + "/" + identity
        : g.task.project_id
          ? (g.task.project_node || s.owner_node) + "/" + g.task.project_id
          : g.id;
      if (s.updated_at_ms > (recent.get(key)?.at || 0))
        recent.set(key, {
          label: host?.agent_names?.[s.session_id] || g.task.project || g.task.title,
          summary: s.last_summary,
          at: s.updated_at_ms,
          session: s.session_id,
        });
    }
  return { recent: [...recent.values()].sort((a, b) => b.at - a.at), seen, working };
}
