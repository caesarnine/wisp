import type { WispTransport } from "../transport";
import type { Overview } from "./model";

export interface Decision {
  actor?: string;
  version: number;
  revision: number;
  at_ms: number;
  resolved: boolean;
  delivery?: "accepted" | "failed" | "sending" | "unconfirmed" | null;
  message?: string | null;
  prompt_seq?: number | null;
}

export interface ReportPage {
  revision: number;
  assignments: Assignment[];
  decisions: Record<string, Decision>;
  next?: string;
}
export interface Participant {
  node: string;
  title: string;
  session_id: string;
  thread_id: string;
  generation?: number;
}

export interface Assignment {
  environment?: { id: string; revision: number };
  id: string;
  created_at_ms: number;
  role: string;
  objective: string;
  slots?: number;
  decision?: Decision;
  checkingDecision?: boolean;
  ancestors?: string[];
  acceptance: string;
  requester: Participant;
  worker?: Participant;
  parent_id?: string;
  report: {
    version: number;
    turn: number;
    phase: string;
    summary: string;
    forwarded_from?: string;
    choices?: string[];
    updated_at_ms: number;
    evidence: Array<{
      run_id: string;
      finished_at_ms?: number | null;
      exit_code: number | null;
      revision?: string;
      node: string;
      checkout_id?: string;
      session_id?: string;
    }>;
  };
}

export type AssignmentRow = Assignment & { depth: number };

// A reusable worker can have several reports in the same or different
// trees. A current assignment takes precedence over older history.
export function workerAssignment(
  rows: AssignmentRow[],
  session: { session_id: string; owner_node: string; generation?: number }
) {
  let best: AssignmentRow | undefined;
  const active = (a: AssignmentRow) =>
    ["queued", "preparing", "running", "waiting", "needs_approval", "stopping"].includes(a.report.phase);
  for (const row of rows) {
    const worker = row.worker;
    if (
      !worker ||
      worker.session_id !== session.session_id ||
      worker.node !== session.owner_node ||
      (worker.generation && session.generation && worker.generation !== session.generation)
    )
      continue;
    if (
      !best ||
      (active(row) && !active(best)) ||
      (active(row) === active(best) && row.created_at_ms > best.created_at_ms)
    )
      best = row;
  }
  return best;
}

// A requester and worker may both report the same job. Use the newest
// receipt and order by creation so progress doesn't reorder conversations.
export function orderedAssignments(snapshots: Iterable<{ assignments: Assignment[] }>): AssignmentRow[] {
  const jobs = new Map<string, Assignment>();
  for (const snapshot of snapshots) {
    for (const a of snapshot.assignments) {
      if ((jobs.get(a.id)?.report.version ?? -1) < a.report.version) jobs.set(a.id, a);
    }
  }
  const all = Array.from(jobs.values()).sort(
    (a, b) => b.created_at_ms - a.created_at_ms || a.id.localeCompare(b.id)
  );
  const children = new Map<string, Assignment[]>();
  const roots = [];
  for (const a of all) {
    if (a.parent_id && jobs.has(a.parent_id)) {
      const siblings = children.get(a.parent_id) ?? [];
      siblings.push(a);
      children.set(a.parent_id, siblings);
    } else roots.push(a);
  }
  const rows: AssignmentRow[] = [];
  function add(a: Assignment, depth: number) {
    if (!jobs.delete(a.id)) return;
    rows.push({ ...a, depth });
    for (const child of children.get(a.id) ?? []) add(child, depth + 1);
  }
  roots.forEach((a) => add(a, 0));
  // An inconsistent chain from a peer must not hide its members.
  for (const a of jobs.values()) add(a, 0);
  return rows;
}

export const reportOwner = (row: Assignment) => row.worker || row.requester;
export const actionable = (row: Assignment) => ["blocked", "failed", "unknown"].includes(row.report.phase);

export async function readAssignments(transport: WispTransport, node: string): Promise<ReportPage> {
  const result: ReportPage = { revision: 0, assignments: [], decisions: {} };
  let after: string | undefined;
  do {
    const page: ReportPage = await transport.work<ReportPage>(node, { op: "assignments", after });
    // Keep the FIRST revision. Changes during paging trigger a refresh on
    // the next overview, including insertions before the current cursor.
    if (!after) result.revision = page.revision;
    if (page.next && page.next <= (after || "")) throw Error("Invalid report cursor");
    for (const a of page.assignments) {
      if (a.worker?.node !== node && a.requester.node !== node) continue;
      result.assignments.push(a);
      const d = page.decisions?.[a.id];
      if (d && reportOwner(a).node === node && d.version === a.report.version) result.decisions[a.id] = d;
    }
    after = page.next;
  } while (after);
  return result;
}

export function fleetAssignments(machines: Map<string, Overview>, loading: ReadonlySet<string> = new Set()) {
  const pages = [...machines.values()].flatMap((m) => (m.reports ? [m.reports] : []));
  return orderedAssignments(pages).map((a) => {
    const owner = reportOwner(a).node;
    const decision = machines.get(owner)?.reports?.decisions[a.id];
    // A requester often has a copy of the blocked report before the owner
    // has confirmed whether another device already answered it.
    return {
      ...a,
      decision: decision?.version === a.report.version ? decision : undefined,
      checkingDecision: (actionable(a) || a.report.phase === "completed") && loading.has(owner),
    };
  });
}

// A question is owned by the deepest linked report. A missing, unrelated or
// stale child must never hide a decision.
export function reportOrigin(job: Assignment, byId: Map<string, Assignment>) {
  const seen = new Set<string>();
  while (job.report.phase === "blocked" && job.report.forwarded_from) {
    if (seen.has(job.id)) break;
    seen.add(job.id);
    const child = byId.get(job.report.forwarded_from);
    if (
      !child ||
      child.parent_id !== job.id ||
      child.report.phase !== "blocked" ||
      child.requester.session_id !== job.worker?.session_id ||
      child.requester.node !== job.worker?.node ||
      child.requester.thread_id !== job.worker.thread_id ||
      (child.requester.generation != null &&
        job.worker.generation != null &&
        child.requester.generation !== job.worker.generation)
    )
      break;
    job = child;
  }
  return job;
}

const phases: Record<string, string> = {
  preparing: "Preparing",
  queued: "Queued",
  running: "Working",
  needs_approval: "Needs a decision",
  waiting: "Waiting for replies",
  stopping: "Stopping",
  returned: "Turn ended",
  completed: "Reported done",
  blocked: "Blocked",
  failed: "Failed",
  stopped: "Stopped",
  unknown: "Outcome unknown",
};

export function reportState(job: Assignment, origin: Assignment = job) {
  if (origin.checkingDecision) return "Checking decision";
  if (origin.id !== job.id) return origin.decision?.resolved ? "Decision resolved" : "Question forwarded";
  if (job.report.phase === "completed" && job.decision?.resolved) return "Reviewed";
  return job.decision?.resolved ? "Resolved" : phases[job.report.phase] || job.report.phase;
}

// Return the complete connected component, even when delegation reuses a
// project lead already working in a different task.
export function relatedAssignments(rows: AssignmentRow[], scope: { thread?: string; id?: string }) {
  const roots = new Map<string, string>();
  const selected = new Set<string>();
  for (const row of rows) {
    const root = (row.parent_id && roots.get(row.parent_id)) || row.id;
    roots.set(row.id, root);
    if (
      scope.id === row.id ||
      (scope.thread && (row.requester.thread_id === scope.thread || row.worker?.thread_id === scope.thread))
    )
      selected.add(root);
  }
  return rows.filter((row) => selected.has(roots.get(row.id)!));
}
