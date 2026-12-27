import type { AssignmentRow, ReportPage } from "./assignments";
import type { DriverDescriptor, PendingApproval, SessionSummary } from "../types";

export interface Task {
  title: string;
  project: string;
  project_id?: string | null;
  project_node?: string | null;
  objective: string;
  summary: string;
  decisions: string;
  next: string;
  pinned: boolean;
  archived?: boolean;
  revision: number;
  anchor: string;
  updated_at_ms: number;
}

export interface Profile {
  display_name?: string;
  group?: string;
  description: string;
  capabilities: string[];
  revision: number;
  notes: { text: string; session_id: string; driver: string; at_ms: number }[];
}

export interface Project {
  id: string;
  name: string;
  instructions: string;
  driver: string;
  host: string;
  folders: string[];
  commands: Record<string, string>;
  order: number;
}

export interface Collection extends Project {
  owner: string;
  key?: string;
  legacy?: boolean;
  label?: string;
}

export interface Checkout {
  id: string;
  thread_id: string;
  path: string;
  source: string;
  isolated: boolean;
  detached: boolean;
  received_patch?: string;
}

export interface Workspace extends Checkout {
  node: string;
  host: string;
  agents: SessionSummary[];
}

export interface LiveTerminal {
  id: string;
  session_id: string;
  name: string;
  created_at_ms: number;
  running: boolean;
  exit_code: number | null;
  agent_id?: string;
  taken_over: boolean;
  ports?: number[];
}

interface Acknowledgment {
  key: string;
  actor: string;
  acknowledged: boolean;
  revision: number;
  at_ms: number;
}
interface Issue {
  source: "command" | "ci";
  id: string;
  at: number;
  session_id?: string;
  title: string;
  checkout_id: string;
}

export interface Suggestion {
  session_id: string;
  seq?: number;
  name: string;
  reason: string;
}
export interface ResourceRef {
  node: string;
  id: string;
}
export interface DelegationLimits {
  workers: number;
  depth: number;
  machines?: string[] | null;
  environments?: ResourceRef[] | null;
}
export interface ManagerPreferences {
  limits?: DelegationLimits;
  avatar: number;
  environments: ResourceRef[];
  supervisor?: ResourceRef | null;
}
export type EnvironmentRef = { id: string; revision: number };
export interface EnvironmentSummary extends EnvironmentRef {
  name: string;
  description: string;
  driver: string;
  model?: string | null;
  effort?: string | null;
  permission_mode?: string | null;
  tools: string[];
  isolated: boolean;
  folder_count: number;
  setup: number;
  checks: number;
  credentials: number;
  allow_agents: boolean;
  requires_commands: boolean;
  retries: number;
  publish: boolean;
}
export interface Execution {
  id: string;
  environment: EnvironmentRef;
  name: string;
  generation: number;
  state: string;
  reason: string;
  revision: number;
  started_at_ms: number;
  updated_at_ms: number;
  checkouts: string[];
  setup: string[];
  verification: string[];
  attempts: number;
  retries: number;
  check_count: number;
  publishing: boolean;
  share_writes?: boolean;
  active_run?: string | null;
  assignment?: string | null;
  verified_at_ms?: number | null;
  review_actor?: string | null;
  archive_merged: boolean;
  publish_target: string;
  publish_base: string;
  inputs: {
    id: string;
    path: string;
    revision?: string | null;
    branch?: string | null;
    head?: string | null;
  }[];
  pr?: {
    url: string;
    number: number;
    head: string;
    state: string;
    review?: string;
    checks: { name: string; status: string; url?: string }[];
    at_ms: number;
    branch: string;
    base: string;
  } | null;
}

// An execution is pinned to an immutable environment revision. Keep its
// history and drafts available, but do not invite a prompt the host must reject.
export function environmentNotice(host?: Overview, run?: Execution) {
  if (!host || !run) return "";
  if (!host.environments) return "Check workspace access on this machine.";
  const template = host.environments.items.find(
    (e) => e.id === run.environment.id && e.revision === run.environment.revision
  );
  if (!template) return "Environment changed · Start a new conversation with reviewed settings.";
  if (template.requires_commands && !host.can_run) return "Command access is required on this machine.";
  if ((template.publish || template.credentials || run.share_writes) && !host.access?.manage)
    return "Management access is required for this environment.";
  if (run.share_writes !== undefined && host.agent_workspaces) {
    const expected = run.share_writes ? run.checkouts.slice(1) : [];
    const granted = host.agent_workspaces[run.id]?.checkout_ids || [];
    if (expected.length !== granted.length || expected.some((id) => !granted.includes(id)))
      return "Folder access changed · Review Agent workspaces or start a new conversation.";
  }
  return "";
}

export interface Automation {
  id: string;
  owner: string;
  purpose: string;
  created: number;
  expires: number;
  state: import("./FollowUps").FollowUp["state"];
  wakes: number;
}

export interface Overview {
  automations?: Automation[] | null;
  delegation_version?: number;
  environment_version?: number;
  lifecycle_version?: number;
  environments?: { revision: number; items: EnvironmentSummary[] };
  executions?: Record<string, Execution>;
  suggestions?: Suggestion[];
  issues?: Issue[];
  acknowledgments?: Record<string, Acknowledgment>;
  terminals?: LiveTerminal[];
  interrupted?: Record<string, number>;
  can_terminal?: boolean;
  can_capture?: boolean;
  work_version?: number;
  host_version?: string;
  default_permission_mode?: string;
  current_turn?: Record<
    string,
    { model?: string | null; effort?: string | null; permission?: string | null }
  >;
  agent_protocol?: number;
  assignment_revision?: number;
  reports?: ReportPage;
  report_error?: string;
  reports_checked_at_ms?: number;
  agent_names?: Record<string, string>;
  addresses?: {
    revision?: number;
    names?: Record<string, string>;
    purposes?: Record<string, string>;
    managers?: Record<string, ManagerPreferences>;
    bindings: Record<string, string>;
    inboxes: Record<string, string>;
    leads: Record<string, string>;
  };
  restricted_inboxes?: string[];
  source_keys?: Record<string, string>;
  agent_workspaces?: Record<string, { revision: number; checkout_ids: string[] }>;
  destinations?: Record<string, string>;
  read_only?: boolean;
  access?: Record<string, boolean>;
  projects?: { revision: number; items: Project[] };
  checkouts?: Record<string, Checkout>;
  scratch?: string[];
  launch_path?: string | null;
  node_id: string;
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
  names?: Record<string, string>;
  id: string;
  task: Task;
  root: SessionSummary;
  missingOwner: boolean;
  members: SessionSummary[];
  active: SessionSummary[];
  workspaces: Workspace[];
}

export function groupTasks(sessions: Map<string, SessionSummary>, machines: Map<string, Overview>) {
  const saved = new Map<string, Task>();
  for (const machine of machines.values()) {
    for (const [id, task] of Object.entries(machine.tasks)) {
      const anchor = sessions.get(task.anchor);
      if (
        anchor?.owner_node === machine.node_id &&
        anchor.thread_id === id &&
        (!saved.has(id) || !anchor.parent_session_id)
      )
        saved.set(id, task);
    }
  }
  const named = new Map<string, Project | undefined>();
  const attached = new Map<string, Workspace[]>();
  for (const machine of machines.values()) {
    for (const project of machine.projects?.items ?? []) {
      named.set(machine.node_id + ":" + project.id, project);
      named.set(project.id, named.has(project.id) ? undefined : project);
    }
    for (const item of Object.values(machine.checkouts ?? {})) {
      const refs = attached.get(item.thread_id) ?? [];
      refs.push({ ...item, node: machine.node_id, host: machine.name, agents: [] });
      attached.set(item.thread_id, refs);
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
    // Time-sortable IDs keep siblings in a stable order while agents stream.
    members.sort((a, b) => a.session_id.localeCompare(b.session_id));
    const original = saved.get(id);
    const project =
      original?.project_id &&
      named.get((original.project_node ? original.project_node + ":" : "") + original.project_id);
    const task = project && original ? { ...original, project: project.name } : original;
    const root =
      members.find((s) => s.session_id === task?.anchor) ??
      members.find((s) => !s.parent_session_id) ??
      members[0];
    // A skewed host clock or two IDs from one millisecond can put a child
    // before its parent. Keep the original task anchor at the top.
    if (root !== members[0]) members.unshift(...members.splice(members.indexOf(root), 1));
    const active = members.filter((s) => (!s.archived_at_ms && !task?.archived) || s.pending_approvals);
    const links = attached.get(id) ?? [];
    for (const session of members) {
      const host = machines.get(session.owner_node);
      if (host?.scratch?.includes(session.session_id)) continue;
      let ref = links.find((w) => w.node === session.owner_node && w.path === session.workspace_path);
      if (!ref) {
        // Old peers can still show their session directory without supporting edits.
        ref = {
          id: session.session_id,
          node: session.owner_node,
          host: session.owner_name,
          path: session.workspace_path,
          source: session.workspace_path,
          isolated: false,
          detached: false,
          thread_id: id,
          agents: [],
        };
        links.push(ref);
      }
      ref.agents.push(session);
    }
    // Resolve grants only after primary working directories, so a file
    // reference still prefers the agent whose checkout it is.
    for (const agent of members) {
      const extras = machines.get(agent.owner_node)?.agent_workspaces?.[agent.session_id]?.checkout_ids;
      if (extras?.length)
        for (const w of links) {
          if (w.node === agent.owner_node && extras.includes(w.id) && !w.agents.includes(agent))
            w.agents.push(agent);
        }
    }
    const workspaces = links
      .filter((w) => !w.detached)
      .sort((a, b) => (a.agents[0]?.session_id ?? a.id).localeCompare(b.agents[0]?.session_id ?? b.id));
    const missingOwner = !task && !members.some((s) => !s.parent_session_id);
    groups.set(id, {
      id,
      names: Object.fromEntries(members.map((s) => [s.session_id, machines.get(s.owner_node)?.agent_names?.[s.session_id] || ""])),
      members,
      active,
      root,
      missingOwner,
      workspaces,
      task: task ?? {
        title: root.title,
        project: "",
        objective: "",
        summary: "",
        decisions: "",
        next: "",
        pinned: false,
        revision: 0,
        anchor: root.session_id,
        updated_at_ms: 0,
      },
    });
  }
  return groups;
}

export function managerRole(machine?: Overview, session?: SessionSummary | null) {
  const dir = machine?.addresses;
  const id = session && dir?.bindings?.[session.session_id];
  if (!id || !session || !dir || (dir.inboxes[id] && dir.inboxes[id] !== session.session_id)) return;
  const scope = Object.keys(dir.leads).find(
    (key) => dir.leads[key] === id && (key === "personal" || key.startsWith("project:"))
  );
  if (!scope) return;
  return {
    id,
    scope,
    personal: scope === "personal",
    name: dir.names?.[id] || session.title,
    purpose: dir.purposes?.[id],
    settings: dir.managers?.[id],
  };
}

export function isReady(d: DriverDescriptor) {
  return d.health ? d.health === "ready" : d.available;
}

export function canShareFolders(host?: Overview, driver?: string) {
  return (
    !!host &&
    (host.work_version || 0) >= 6 &&
    !host.read_only &&
    host.access?.workspace &&
    host.access?.spawn &&
    host.access?.manage &&
    host.access?.prompt &&
    (driver === "codex" || driver === "claude")
  );
}

export function agentWorkspaces(group: Group | undefined, s: SessionSummary) {
  return (group?.workspaces || [])
    .filter((w) => w.agents.includes(s))
    .sort((a, b) => Number(b.path === s.workspace_path) - Number(a.path === s.workspace_path));
}

export function agentState(s: SessionSummary) {
  if (s.pending_approvals) return "Decision needed";
  return (
    {
      cold: "Paused",
      idle: "Ready",
      running: "Working",
      waiting_approval: "Decision needed",
      migrating: "Moving",
      moved: "Moved",
      failed: "Failed",
    }[s.state] ?? s.state
  );
}

export function progress(s: SessionSummary) {
  const plan = s.plan_summary;
  return (
    [
      s.pending_approvals ? "Waiting for a decision" : "",
      plan ? [plan.completed + "/" + plan.total, plan.active].filter(Boolean).join(" · ") : "",
      s.last_summary?.trim(),
    ]
      .filter(Boolean)
      .join(" · ") || s.state
  );
}

export function handoffText(group: Group, source: SessionSummary, reviews: string[]) {
  const t = group.task;
  const others = group.members.filter((s) => s !== source).sort((a, b) => b.updated_at_ms - a.updated_at_ms);
  return [
    "Continue work on " + (t.title || group.root.title),
    t.objective && "Goal\n" + t.objective,
    t.summary && "Findings\n" + t.summary,
    t.decisions && "Decisions\n" + t.decisions,
    "Recent agent reports (context only)\n" +
      [source, ...others]
        .slice(0, 6)
        .map((s) => s.title + " · " + s.driver + " @" + s.owner_name + "\n" + progress(s).slice(0, 1500))
        .join("\n\n"),
    reviews.length > 0 && "Prior reviews by revision\n" + reviews.join("\n"),
    "Next steps\n" + t.next,
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function collections(groups: Map<string, Group>, machines: Map<string, Overview>) {
  const all = new Map<string, Collection>();
  for (const host of machines.values())
    for (const project of host.projects?.items ?? []) {
      all.set(host.node_id + ":" + project.id, { ...project, owner: host.node_id });
    }
  // A file path, branch and machine name never determine membership. Even
  // two independently named collections called "Billing" retain separate IDs.
  const byName = new Map<string, Collection[]>();
  const index = (p: Collection) => {
    const group = byName.get(p.name) || [];
    group.push(p);
    byName.set(p.name, group);
  };
  for (const p of all.values()) index(p);
  const pending = new Map<string, string>();
  const byId = new Map<string, Collection[]>();
  function indexId(p: Collection) {
    const entries = byId.get(p.id) || [];
    entries.push(p);
    if (entries.length > 1) for (const project of entries) project.key = project.owner + ":" + project.id;
    byId.set(p.id, entries);
  }
  for (const p of all.values()) indexId(p);
  for (const { task, root } of groups.values()) {
    if (!task.project) continue;
    if (!task.project_id) pending.set(task.project, root.owner_node);
    else if (
      task.project_node ? !all.has(task.project_node + ":" + task.project_id) : !byId.has(task.project_id)
    ) {
      const orphan = {
        ...missingProject(task.project_id, task.project),
        owner: task.project_node || root.owner_node,
      };
      all.set(orphan.owner + ":" + orphan.id, orphan);
      index(orphan);
      indexId(orphan);
    }
  }
  for (const [name, owner] of pending) {
    const known = byName.get(name);
    if (known?.length === 1 && !known[0].legacy) continue;
    const entry = { ...missingProject("legacy:" + name, name), owner };
    index(entry);
    all.set(entry.id, entry);
  }
  for (const list of byName.values()) {
    if (list.length < 2) continue;
    const labels = list.map((p) =>
      p.legacy ? (p.id.startsWith("legacy:") ? "Name only" : "Offline") : machines.get(p.owner)?.name || "Project"
    );
    list.forEach((p, i) => {
      const suffix = labels.indexOf(labels[i]) === labels.lastIndexOf(labels[i]) ? "" : " · " + p.id.slice(-6);
      p.label = p.name + " · " + labels[i] + suffix;
    });
  }
  return Array.from(all.values()).sort(
    (a, b) => a.order - b.order || a.name.localeCompare(b.name) || a.id.localeCompare(b.id)
  );
}

function missingProject(id: string, name: string) {
  return {
    id,
    name,
    legacy: true,
    folders: [],
    host: "",
    driver: "",
    instructions: "",
    commands: {},
    order: 10000,
  };
}

export function inCollection(task: Task, project: Collection) {
  if (task.project_id)
    return (
      task.project_id === project.id &&
      (task.project_node ? task.project_node === project.owner : !project.key)
    );
  return task.project === project.name && (!project.label || project.id.startsWith("legacy:"));
}

export function assignment(project?: Collection) {
  return {
    project: project?.name ?? "",
    project_id: project && !project.id.startsWith("legacy:") ? project.id : null,
    project_node: project && !project.id.startsWith("legacy:") ? project.owner : null,
  };
}

export function taskProject(task: Task, catalog: Collection[]) {
  return catalog.find((p) => inCollection(task, p))?.label || task.project;
}

export const basename = (path: string) => path.split("/").filter(Boolean).at(-1) || path;

export function fileReference(
  ws: Workspace,
  agent: SessionSummary,
  path: string,
  siblings?: Workspace[],
  line?: number
) {
  const where = workspaceName(ws, siblings) + " on " + ws.host;
  const file = /[\s"()]/.test(path) ? JSON.stringify(path) : path;
  const target = agent.workspace_path === ws.path ? "" : " · " + ws.path;
  return "@" + file + (line ? ":" + line : "") + " (" + where + target + ")";
}

// Include just enough parent directories to tell identically named clones apart.
export function folderLabel(path: string, others: string[]) {
  const parts = path.split("/");
  for (let depth = 1; depth < parts.length; depth++) {
    const label = parts.slice(-depth).join("/");
    if (others.every((other) => other === path || other.split("/").slice(-depth).join("/") !== label)) return label;
  }
  return path;
}

export function workspaceName(ws: Workspace, siblings: Workspace[] = []) {
  if (ws.received_patch) {
    const digest = ws.received_patch.slice(0, 8);
    const duplicate = siblings.some(
      (w) => w.id !== ws.id && w.node === ws.node && w.received_patch?.startsWith(digest)
    );
    return "Patch " + digest + (duplicate ? " · " + ws.id.slice(-6) : "");
  }
  const short = basename(ws.source || ws.path);
  const same = siblings.filter((w) => w.node === ws.node && basename(w.source || w.path) === short);
  if (same.length < 2) return short;
  const path = ws.source || ws.path;
  const label = folderLabel(
    path,
    same.map((w) => w.source || w.path)
  );
  return ws.isolated && same.some((w) => w.id !== ws.id && (w.source || w.path) === path)
    ? label + " · " + basename(ws.path).slice(-6)
    : label;
}

export interface NamedAddress {
  identity_id: string;
  name: string;
  generation: number;
  preferred: boolean;
  scope?: string;
}

// Match only explicit leads. Similar paths, repositories and task titles
// never imply an identity. Keep the concrete host and session in the draft.
export function namedAddress(
  s: SessionSummary,
  host: Overview | undefined,
  group: Group | undefined,
  query: string
) {
  const d = host?.addresses;
  const id = d?.bindings?.[s.session_id];
  const name = host?.agent_names?.[s.session_id];
  if (!d || !id || !name || s.archived_at_ms || host?.tasks[s.thread_id]?.archived) return;
  const preferred = d.inboxes?.[id] === s.session_id;
  const q = query.toLowerCase();
  const roles: [string, string][] = [];
  if (group && group.root.owner_node === s.owner_node) {
    roles.push(["task:" + group.id, "Task lead"]);
  }
  if (group?.task.project_id && (group.task.project_node || group.root.owner_node) === s.owner_node)
    roles.push(["project:" + group.task.project_id, "Project lead"]);
  roles.push(["personal", "Personal lead"]);
  const projects = host?.projects?.items || [];
  const aliases: [string, string, boolean][] = [
    ...roles.map(([key, role]): [string, string, boolean] => [
      key, role, q.startsWith("lead:") && ("lead:" + key.split(":")[0]).startsWith(q),
    ]),
    ...projects.map((p): [string, string, boolean] => [
      "project:" + p.id, p.name, q.startsWith("project:") && ("project:" + p.name).toLowerCase().startsWith(q),
    ]),
  ];
  const direct = name.toLowerCase();
  const byName = direct.includes(q) || (q.startsWith("agent:") && ("agent:" + direct).startsWith(q));
  const lead = aliases
    .filter(([key, label, scoped]) => d.leads?.[key] === id && (scoped || label.toLowerCase().includes(q)))
    .sort((a, b) => Number(b[1].toLowerCase() === q) - Number(a[1].toLowerCase() === q))[0];
  if (!lead && !byName) return;
  const useLead = lead && (!byName || (direct !== q && lead[1].toLowerCase() === q));
  const address: NamedAddress = {
    identity_id: id, name, generation: s.generation, preferred, scope: useLead ? lead[0] : undefined,
  };
  const label = useLead ? lead[1] : name;
  const exact = label.toLowerCase() === q || direct === q;
  return { address, label, rank: (exact ? 0 : 4) + (preferred ? 0 : d.inboxes?.[id] ? 2 : 1) };
}

// Match resolve_local on the host. A disabled, moved or ambiguous endpoint
// is never substituted with another conversation, even in a fresh browser.
export function resolveLead(
  host: Overview | undefined,
  scope: string,
  sessions: Map<string, SessionSummary>,
  groups: Map<string, Group>
) {
  const dir = host?.addresses;
  const identity = dir?.leads?.[scope];
  const preferred = identity && dir?.inboxes?.[identity];
  const candidates: SessionSummary[] = [];
  if (identity && dir && host)
    for (const [sid, id] of Object.entries(dir.bindings || {})) {
      if (identity !== id || (preferred && sid !== preferred)) continue;
      const s = sessions.get(sid);
      if (
        !s ||
        s.owner_node !== host.node_id ||
        s.archived_at_ms ||
        s.state === "moved" ||
        s.state === "migrating" ||
        host.tasks[s.thread_id]?.archived ||
        groups.get(s.thread_id)?.task.archived
      )
        continue;
      candidates.push(s);
    }
  const session = candidates.length === 1 ? candidates[0] : undefined;
  const name = identity && (dir?.names?.[identity] || (session && host?.agent_names?.[session.session_id]));
  const address: NamedAddress | undefined =
    identity && name && session
      ? { identity_id: identity, name, scope, generation: session.generation, preferred: !!preferred }
      : undefined;
  return { session, name, identity, candidates, address, scope };
}

export function validAddress(sid: string, a: NamedAddress, host?: Overview) {
  const d = host?.addresses;
  return (
    !!d &&
    d.bindings?.[sid] === a.identity_id &&
    host?.agent_names?.[sid] === a.name &&
    (!a.preferred || d.inboxes?.[a.identity_id] === sid) &&
    (!a.scope || d.leads?.[a.scope] === a.identity_id) &&
    (!a.scope?.startsWith("project:") || !!host?.projects?.items.some((p) => "project:" + p.id === a.scope))
  );
}

export function agentTitle(s: Pick<SessionSummary, "session_id" | "title">, host?: Overview) {
  const name = host?.agent_names?.[s.session_id];
  return name && name !== s.title ? name + " · " + s.title : s.title;
}

export function job(s: SessionSummary, group?: Group) {
  const name = group?.names?.[s.session_id];
  if (name) return name === s.title ? name : name + " · " + s.title;
  if (group?.root.session_id === s.session_id && group.task.title === s.title && group.members.length > 1) {
    return group.workspaces.some((w) => w.agents.includes(s)) ? "Lead agent" : "Planning";
  }
  return s.title || s.driver;
}

export function searchable(group: Group) {
  const t = group.task;
  return [
    t.title,
    t.objective,
    t.project,
    t.summary,
    t.decisions,
    t.next,
    ...group.members.flatMap((s) => [
      group.names?.[s.session_id],
      s.title,
      s.driver,
      s.owner_name,
      s.model,
      s.workspace_path,
      s.repo_url,
      s.session_id,
    ]),
    ...group.workspaces.flatMap((w) => [
      w.host,
      w.source,
      w.path,
      w.received_patch && workspaceName(w, group.workspaces),
    ]),
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

export function includesQuery(text: string, query: string) {
  return query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .every((word) => text.includes(word));
}

export interface Attention {
  id: string;
  kind: "approval" | "failure" | "result" | "report" | "review";
  report?: AssignmentRow;
  execution?: Execution;
  acknowledgment?: Acknowledgment;
  group: Group;
  session: SessionSummary;
  approval?: PendingApproval;
  targets?: DecisionTargets;
  workspace?: Workspace;
  source?: "command" | "ci";
  title: string;
  at: number;
}

interface DecisionTargets {
  workspaces: Workspace[];
  other: string[];
}

// Describe the explicit locations the driver is requesting. Never interpret
// shell text, guess from a basename, or treat this display as authorization.
export function decisionTargets(
  group: Group | undefined,
  agent: SessionSummary,
  request: PendingApproval
): DecisionTargets {
  const args = request.args as Record<string, unknown> | null;
  const resolve = (base: string, raw: unknown) => {
    if (typeof raw !== "string" || !raw) return base;
    const parts: string[] = [];
    for (const part of (raw.startsWith("/") ? raw : base + "/" + raw).split("/")) {
      if (part === "..") parts.pop();
      else if (part && part !== ".") parts.push(part);
    }
    return "/" + parts.join("/");
  };
  const cwd = resolve(agent.workspace_path, args?.cwd || args?.working_directory);
  const paths: string[] = [];
  const add = (input: unknown) => {
    if (!input || typeof input !== "object") return;
    const row = input as Record<string, unknown>;
    const path = row.file_path || row.path || row.file;
    if (typeof path === "string" && path) paths.push(resolve(cwd, path));
  };
  if (Array.isArray(args?.changes)) args.changes.forEach(add);
  else if (args?.changes && typeof args.changes === "object")
    for (const path of Object.keys(args.changes)) add({ path });
  if (!paths.length) add(args);
  if (!paths.length) paths.push(cwd);
  const attached = (group?.workspaces || [])
    .filter((w) => w.node === agent.owner_node)
    .sort((a, b) => b.path.length - a.path.length);
  const workspaces = new Set<Workspace>();
  const other = new Set<string>();
  for (const path of paths) {
    const match = attached.find((w) => path === w.path || path.startsWith(w.path + "/"));
    if (match) workspaces.add(match);
    else if (!(path === agent.workspace_path && path.includes("/scratch/"))) other.add(path);
  }
  return { workspaces: [...workspaces], other: [...other] };
}

export function decisionTitle(a: PendingApproval) {
  const p = a.prompt_kind;
  if (p?.kind === "questions") return p.questions[0]?.prompt || a.summary;
  if (p?.kind === "plan_review") return "Review plan";
  if (p?.kind === "form") return p.title || a.summary;
  const args = a.args as Record<string, unknown> | null;
  const file = args?.file_path || args?.path;
  if (typeof file === "string") return a.tool + " " + basename(file);
  // The full, unmodified request is always shown before approval.
  return a.summary?.replace(/^Run shell command:\s*/i, "") || a.tool;
}

export function wasInterrupted(s: SessionSummary, machines: Map<string, Overview>) {
  return s.state === "cold" && machines.get(s.owner_node)?.interrupted?.[s.session_id] === s.last_seq;
}

export function attentionItems(
  groups: Map<string, Group>,
  approvals: Map<string, PendingApproval[]>,
  unread: Set<string>,
  machines: Map<string, Overview>,
  reports: AssignmentRow[] = [],
  forwarded = new Set<string>()
) {
  const items: Attention[] = [];
  // Assignment reports are shared across devices. Keep "read" separate from
  // "resolved" and hide transient completion badges for the reporting turn.
  const covered = new Set<string>();
  for (const report of reports) {
    const participant = report.worker || report.requester;
    const group = groups.get(participant.thread_id) || groups.get(report.requester.thread_id);
    if (!group) continue;
    const session = group.members.find((s) => s.session_id === participant.session_id) || group.root;
    if (
      session.session_id === participant.session_id &&
      session.updated_at_ms <= report.report.updated_at_ms + 15000
    )
      covered.add(session.session_id);
    if (forwarded.has(report.id) || report.checkingDecision || report.decision?.resolved) continue;
    const review = report.report.phase === "completed";
    if (review && (group.task.archived || !group.active.length)) continue;
    items.push({
      id: report.id,
      kind: review ? "review" : "report",
      report,
      group,
      session,
      title: report.report.summary || report.objective || report.role,
      at: report.report.updated_at_ms,
    });
  }
  for (const group of groups.values())
    for (const session of group.active) {
      const id = session.session_id;
      const pending = approvals.get(id) ?? [];
      const host = machines.get(session.owner_node);
      const run = host?.executions?.[id];
      if (run && run.generation === session.generation && !pending.length && !session.pending_approvals) {
        const reviewedByReport =
          run.assignment &&
          reports.some(
            (row) => row.id === run.assignment && (row.report.phase !== "completed" || run.state === "review")
          );
        const problem = ["setup_failed", "interrupted", "needs_input"].includes(run.state);
        if ((problem || run.state === "review") && !reviewedByReport && session.state !== "failed") {
          items.push({
            id: "execution:" + id,
            kind: problem ? "failure" : "review",
            execution: run,
            group,
            session,
            title: problem ? run.reason : environmentNotice(host, run) || run.reason,
            at: run.updated_at_ms,
          });
        }
        if (!["working", "ready"].includes(run.state) && session.state !== "failed") covered.add(id);
      }
      for (const approval of pending) {
        const targets = decisionTargets(group, session, approval);
        items.push({
          id: approval.approval_id,
          kind: "approval",
          group,
          session,
          approval,
          targets,
          workspace: targets.workspaces[0],
          title: decisionTitle(approval),
          at: approval.created_at_ms,
        });
      }
      if (!pending.length && (session.pending_approvals || session.state === "waiting_approval")) {
        items.push({ id, kind: "approval", group, session, title: "Awaiting decision", at: session.updated_at_ms });
      } else if (wasInterrupted(session, machines) && !covered.has(id)) {
        items.push({
          id,
          kind: "failure",
          group,
          session,
          title: "Turn interrupted by a host restart",
          at: session.updated_at_ms,
        });
      } else if (session.state === "failed" && !covered.has(id)) {
        items.push({
          id,
          kind: "failure",
          group,
          session,
          title: session.last_summary || "Agent failed",
          at: session.updated_at_ms,
        });
      } else if (unread.has(id) && !covered.has(id) && !pending.length && session.state !== "running") {
        items.push({
          id,
          kind: "result",
          group,
          session,
          title: session.last_summary || "Ready to review",
          at: session.updated_at_ms,
        });
      }
    }
  for (const machine of machines.values())
    for (const issue of machine.issues || []) {
      const link = machine.checkouts?.[issue.checkout_id];
      const group = link && groups.get(link.thread_id);
      if (!group?.active.length) continue;
      const workspace = group.workspaces.find(
        (w) => w.id === issue.checkout_id && w.node === machine.node_id
      );
      if (!workspace) continue;
      const session =
        workspace.agents.find((s) => s.session_id === issue.session_id) || workspace.agents[0] || group.root;
      const run = machine.executions?.[session.session_id];
      if (
        issue.source === "ci" &&
        run?.pr?.number &&
        issue.id === issue.checkout_id + ":pr:" + run.pr.number &&
        run.state !== "stopped"
      )
        continue;
      items.push({ ...issue, kind: "failure", group, workspace, session });
    }
  for (const item of items) {
    if (
      item.kind === "failure" ||
      (item.kind === "review" &&
        item.execution &&
        environmentNotice(machines.get(item.session.owner_node), item.execution))
    ) {
      const node = item.workspace?.node || item.session.owner_node;
      const ack = machines.get(node)?.acknowledgments?.[item.id];
      // An older overview must never dismiss a new failure on the same agent.
      const key = item.execution
        ? item.id + ":" + item.session.generation + ":" + item.execution.revision
        : "turn:" + item.id + ":" + item.session.generation + ":" + item.session.last_seq;
      if (item.source || ack?.key === key) item.acknowledgment = ack;
    }
  }
  const rank = { approval: 0, report: 1, failure: 2, review: 3, result: 4 };
  return items.sort((a, b) => rank[a.kind] - rank[b.kind] || a.at - b.at || a.id.localeCompare(b.id));
}
