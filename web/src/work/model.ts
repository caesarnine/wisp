import type { PendingApproval, SessionSummary } from "../types";

// Only label a request by what its typed permission actually asks for.
// Keep raw tool output, which can contain secrets, in the review itself.
export function reviewLabel(a: Pick<PendingApproval, "tool" | "prompt_kind">) {
  switch (a.prompt_kind?.kind) {
    case "plan_review": return "Review plan";
    case "questions": return a.prompt_kind.questions.length === 1 ? "Answer question" : "Answer questions";
    case "form": return "Review form";
  }
  if (/^(bash|shell|exec_command|command_execution|commandExecution|run_command)$/i.test(a.tool)) return "Review command";
  if (/^(edit|write|fileChange|file_change|apply_patch|multiedit)$/i.test(a.tool)) return "Review changes";
  return "Review request";
}

export interface Task {
  title: string;
  project: string;
  objective: string;
  summary: string;
  decisions: string;
  next: string;
  pinned: boolean;
  revision: number;
  anchor: string;
  updated_at_ms: number;
}

export interface Profile {
  description: string;
  capabilities: string[];
  revision: number;
  notes: { text: string; session_id: string; driver: string; at_ms: number }[];
}

export interface LiveTerminal {
  id: string;
  session_id: string;
  name: string;
  created_at_ms: number;
  running: boolean;
  exit_code: number | null;
  agent_id: string | null;
  taken_over?: boolean;
}

export interface Overview {
  can_terminal?: boolean;
  terminals?: LiveTerminal[];
  node_id: string;
  lead?: { session_id: string; selected_at_ms: number } | null;
  portal_count?: number;
  name: string;
  os: string;
  arch: string;
  profile: Profile;
  tasks: Record<string, Task>;
  reviews: Record<string, Review[]>;
  runs: Record<string, string>;
  can_run: boolean;
}

export interface Review {
  session_id: string;
  revision: string;
  result: string;
  notes: string;
  actor: string;
  at_ms: number;
}

export interface Group {
  id: string;
  task: Task;
  root: SessionSummary;
  members: SessionSummary[];
  active: SessionSummary[];
}

export function groupTasks(sessions: Map<string, SessionSummary>, machines: Map<string, Overview>) {
  const saved = new Map<string, Task>();
  for (const machine of machines.values()) {
    for (const [id, task] of Object.entries(machine.tasks)) {
      const anchor = sessions.get(task.anchor);
      if (anchor?.owner_node === machine.node_id && anchor.thread_id === id) saved.set(id, task);
    }
  }
  const byId = new Map<string, SessionSummary[]>();
  for (const s of sessions.values()) {
    if (s.state === "moved") continue;
    const members = byId.get(s.thread_id) ?? [];
    members.push(s);
    byId.set(s.thread_id, members);
  }
  const groups = new Map<string, Group>();
  for (const [id, members] of byId) {
    // Stable order while agents stream. Time-sortable session IDs preserve creation order.
    members.sort((a, b) => a.session_id.localeCompare(b.session_id));
    const task = saved.get(id);
    const root = members.find(s => s.session_id === task?.anchor) ??
      members.find(s => !s.parent_session_id) ?? members[0];
    const active = members.filter(s => !s.archived_at_ms || s.pending_approvals);
    groups.set(id, { id, members, active, root, task: task ?? {
      title: root.title, project: "", objective: "", summary: "", decisions: "", next: "",
      pinned: false, revision: 0, anchor: root.session_id, updated_at_ms: 0,
    }});
  }
  return groups;
}

export function progress(s: SessionSummary) {
  const plan = s.plan_summary;
  return [
    s.pending_approvals ? "Waiting for a decision" : "",
    plan ? [plan.completed + "/" + plan.total, plan.active].filter(Boolean).join(" · ") : "",
    s.last_summary?.trim(),
  ].filter(Boolean).join(" · ") || s.state;
}

export function handoffText(group: Group, source: SessionSummary, reviews: string[]) {
  const t = group.task;
  const others = group.members.filter(s => s !== source).sort((a,b) => b.updated_at_ms - a.updated_at_ms);
  return [
    "Continue work on " + (t.title || group.root.title),
    t.objective && "Goal\n" + t.objective,
    t.summary && "Findings\n" + t.summary,
    t.decisions && "Decisions\n" + t.decisions,
    "Recent agent reports (context only)\n" + [source, ...others].slice(0, 6).map(s =>
      s.title + " · " + s.driver + " @" + s.owner_name + "\n" + progress(s).slice(0, 1500)
    ).join("\n\n"),
    reviews.length > 0 && "Prior reviews by revision\n" + reviews.join("\n"),
    "Next steps\n" + t.next,
  ].filter(Boolean).join("\n\n");
}
