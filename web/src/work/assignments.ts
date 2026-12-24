export interface Participant {
  node: string;
  title: string;
  session_id: string;
  thread_id: string;
}

export interface Assignment {
  id: string;
  created_at_ms: number;
  role: string;
  objective: string;
  acceptance: string;
  requester: Participant;
  worker?: Participant;
  parent_id?: string;
  report: {
    version: number;
    turn: number;
    phase: string;
    summary: string;
    updated_at_ms: number;
    evidence: Array<{ run_id: string; exit_code: number | null; revision?: string; node: string }>;
  };
}

export type AssignmentRow = Assignment & { depth: number };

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
