import { responsibility, summarize } from "../src/work/briefing.ts";
import { currentExcerpt, reviewAnchors } from "../src/work/reviewAnchors.ts";
import {
  fleetAssignments,
  workerAssignment,
  orderedAssignments,
  readAssignments,
  relatedAssignments,
  reportOrigin,
  reportState,
} from "../src/work/assignments.ts";
import { extractNativeSubagents } from "../src/utils/native.ts";
import { checkRelation, freshness, hostedSummary, recentChecks } from "../src/work/validation.ts";
import { agentFile, candidateFile, filePosition } from "../src/work/locations.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { resolveObjectURL } from "node:buffer";
import { BlobUrls } from "../src/transport/blobUrls.ts";
import {
  assignment,
  taskProject,
  resolveLead,
  attentionItems,
  decisionTargets,
  environmentNotice,
  collections,
  fileReference,
  groupTasks,
  inCollection,
  includesQuery,
  namedAddress,
  validAddress,
  searchable,
  workspaceName,
} from "../src/work/model.ts";

test("named routes prefer explicit inboxes and stay pinned to a lead, session and host", () => {
  const root = { session_id: "main", thread_id: "one", generation: 3, owner_node: "lab" };
  const other = { ...root, session_id: "alt" };
  const group = { id: "current", task: { project_id: "p" }, root };
  const host = {
    node_id: "lab", tasks: {}, projects: { items: [{id: "p",name: "Payments API"}] },
    addresses: { bindings: { main:"a", alt:"a" }, inboxes: { a:"main" }, leads: { "project:p":"a" } },
    agent_names: {main:"Kei",alt:"Kei"},
  };
  const resolve = (q, session = root) => namedAddress(session,host,group,q);
  const project = resolve("Payments API");
  assert.equal(project.address.scope, "project:p");
  assert.equal(resolve("project:Payments API").address.scope, "project:p");
  assert.equal(resolve("lead:project").label, "Project lead");
  assert.equal(resolve("lead:personal"), undefined);
  assert.equal(resolve("lead:project", { ...root, owner_node:"other" }), undefined);
  assert.equal(resolve("agent:Kei").address.scope, undefined);
  assert.equal(resolve("").label,"Kei");
  assert(resolve("Kei").rank < resolve("Kei",other).rank);
  assert.equal(validAddress("main",project.address,host),true);
  host.addresses.leads["project:p"] = "someone_else";
  assert.equal(validAddress("main",project.address,host),false);
  assert.equal(resolve("Payments API"),undefined);
  const direct = resolve("Kei");
  host.addresses.inboxes.a = "alt";
  assert.equal(validAddress("main",direct.address,host),false);
  assert.equal(resolve("kei", { ...root,archived_at_ms:123 }),undefined);
  assert.equal(namedAddress(root,{...host,addresses:undefined},group,"kei"),undefined);
});

test("nested assignments retain every level, recent receipts and participants on unreachable hosts", () => {
  const job = (id, parent_id, created_at_ms, version = 1) => ({ id, parent_id, created_at_ms, report: { version } });
  const hosts = [
    { assignments: [job("lead", null, 1), job("worker", "lead", 2), job("check", "worker", 4)] },
    { assignments: [job("check", "worker", 4, 3), job("other", "lead", 3), job("verify", "check", 5), job("partial", "offline", 6)] },
  ];
  const rows = orderedAssignments(hosts);
  assert.deepEqual(rows.map(a => [a.id, a.depth]), [
    ["partial", 0], ["lead", 0], ["other", 1], ["worker", 1], ["check", 2], ["verify", 3],
  ]);
  assert.equal(rows[4].report.version, 3);
  assert.deepEqual(orderedAssignments(hosts.reverse()), rows);
});

test("project leads require one live conversation on the owning machine or an explicit inbox", () => {
  const s = { owner_node: "build", session_id: "s", thread_id: "t", generation: 2 };
  const sessions = new Map([
    ["s", s],
    ["alt", { ...s, session_id: "alt" }],
  ]);
  const addresses = {
    leads: { "project:p": "agent" },
    bindings: { s: "agent", alt: "agent" },
    names: { agent: "Mira" },
  };
  const host = { node_id: "build", tasks: {}, addresses };
  const resolve = () => resolveLead(host, "project:p", sessions, new Map());
  assert.equal(resolve().session, undefined);
  addresses.inboxes = { agent: "s" };
  assert.equal(resolve().session, s);
  assert.equal(resolve().address.generation, 2);
  for (const changes of [{ archived_at_ms: 1 }, { owner_node: "studio" }, { state: "moved" }]) {
    sessions.set("s", { ...s, ...changes });
    assert.equal(resolve().session, undefined);
  }
  sessions.set("s", s);
  host.tasks.t = { archived: true };
  assert.equal(resolve().session, undefined);
});

test("same project id on two independent hosts never redirects a filed task", () => {
  const projects = collections(
    new Map(),
    new Map(
      ["desk", "lab"].map((id) => [
        id,
        {
          node_id: id,
          name: id,
          projects: { items: [{ id: "abc", name: "Mobile", order: 1 }] },
        },
      ])
    )
  );
  assert.equal(projects.length, 2);
  const task = assignment(projects.find((p) => p.owner === "lab"));
  assert.equal(taskProject(task, projects), "Mobile · lab");
  assert.deepEqual(
    projects.filter((p) => inCollection(task, p)).map((p) => p.owner),
    ["lab"]
  );
  assert.equal(projects.filter((p) => inCollection({ ...task, project_node: null }, p)).length, 0);
});

const participant = (node) => ({ node, session_id: node + "-session", thread_id: node + "-thread" });
function blocked(id, requester, worker, parent_id, forwarded_from) {
  return {
    id,
    requester: participant(requester),
    worker: participant(worker),
    parent_id,
    created_at_ms: 1,
    report: { version: 1, phase: "blocked", summary: "Round up?", forwarded_from },
  };
}

test("follow only explicit blocked forwarding links and keep all branches visible", () => {
  const first = blocked("1", "studio", "build", null, "2");
  const second = blocked("2", "build", "runner", "1", "3");
  const last = blocked("3", "runner", "lab", "2");
  const sameText = blocked("4", "build", "test", "1");
  const separate = blocked("5", "x", "y");
  const rows = orderedAssignments([{ assignments: [separate, last, sameText, first, second] }]);
  const lookup = new Map(rows.map((a) => [a.id, a]));
  assert.equal(reportOrigin(first, lookup).id, "3");
  assert.equal(reportOrigin(sameText, lookup).id, "4");
  for (const replacement of [
    undefined,
    { ...last, parent_id: "x" },
    { ...last, requester: participant("x") },
    { ...last, report: { phase: "failed" } },
  ]) {
    lookup.set("3", replacement);
    assert.equal(reportOrigin(first, lookup).id, "2");
  }
  for (const scope of [{ id: "3" }, { thread: "studio-thread" }, { thread: "lab-thread" }]) {
    assert.deepEqual(
      relatedAssignments(rows, scope).map((a) => a.id),
      ["1", "2", "3", "4"]
    );
  }
  const a = blocked("a", "x", "y", "b", "b");
  const b = blocked("b", "y", "x", "a", "a");
  const cyclic = orderedAssignments([{ assignments: [a, b] }]);
  assert.equal(cyclic.length, 2);
  assert.equal(
    reportOrigin(
      a,
      new Map([
        ["a", a],
        ["b", b],
      ])
    ).id,
    "a"
  );
});

test("paging uses the first revision and accepts only a matching decision from the owner", async () => {
  const first = blocked("a", "x", "y");
  const next = blocked("b", "x", "z");
  const ignored = blocked("c", "w", "z");
  const resolved = { version: 1, resolved: true };
  const cursors = [];
  const work = async (_, { after }) => {
    cursors.push(after);
    return after
      ? { revision: 8, assignments: [next, ignored], decisions: { b: resolved } }
      : { revision: 7, assignments: [first], decisions: { a: resolved }, next: "a" };
  };
  const reports = await readAssignments({ work }, "x");
  assert.equal(reports.revision, 7);
  assert.deepEqual(cursors, [undefined, "a"]);
  assert.deepEqual(reports.assignments, [first, next]);
  assert.deepEqual(reports.decisions, {});
  const partial = new Map([["x", { reports }]]);
  const pending = fleetAssignments(partial, new Set(["y"]));
  assert.equal(reportState(pending[0]), "Checking decision");
  assert.equal(reportState(pending[1]), "Blocked", "Unreachable hosts still show known issues");
  assert.equal(reportState(fleetAssignments(partial)[0]), "Blocked");
  const fleet = new Map([
    ["x", { reports }],
    ["y", { reports: { assignments: [first], decisions: { a: resolved } } }],
  ]);
  assert.deepEqual(
    fleetAssignments(fleet).map((a) => a.decision),
    [resolved, undefined]
  );
  first.report.version++;
  assert.equal(fleetAssignments(fleet)[0].decision, undefined);
  await assert.rejects(readAssignments({ work: () => ({ assignments: [], next: "stuck" }) }, "x"), /cursor/);
});

test("provider workers use thread identities and keep nested tool activity with the parent", () => {
  const call = (id, name, input, parent_call_id) => ({
    kind: { type: "tool_call_started", name, call_id: id, input, parent_call_id, tool_kind: "subagent" },
  });
  const output = (id, output) => ({ kind: { type: "tool_call_output", call_id: id, output } });
  const spawn = call("create", "spawn_agent", { receiverThreadIds: ["child"], prompt: "Review" });
  const activity = call("run", "subAgentActivity", { agentThreadId: "child", agentPath: "review" });
  const wait = call("wait", "wait_agent", { receiverThreadIds: ["child"] });
  const events = [
    spawn,
    output("create", { agentsStates: { child: { status: "running" } } }),
    activity,
    wait,
  ];
  assert.equal(extractNativeSubagents("x", events)[0].status, "running");
  const agents = extractNativeSubagents("x", [
    ...events,
    output("wait", { child: { status: "completed", message: "OK" } }),
  ]);
  assert.equal(agents.length, 1);
  assert.equal(agents[0].output, "OK");
  assert.deepEqual(agents[0].callIds, ["create", "run", "wait"]);
  const child = call("two", "Agent", { prompt: "Check" }, "one");
  const nested = extractNativeSubagents("y", [call("one", "Agent", {}), child, output("two", "OK")]);
  assert.equal(nested[0].childEvents[0], child);
  assert.equal(nested[1].parentCallId, "one");
  assert.equal(nested[1].output, "OK");
});

test("direct thumbnails share downloads while mounted and release idle data under pressure", async () => {
  const cache = new BlobUrls(7, 2);
  let transfers = 0;
  const get = (id, host = "local", size = 4) =>
    cache.acquire(host, id, "image/png", async () => {
      transfers++;
      return new ArrayBuffer(size);
    });
  const [first, second] = await Promise.all([get("a"), get("a")]);
  assert.equal(transfers, 1);
  assert.equal(first, second);
  cache.release(first);
  const other = await get("a", "other");
  assert.notEqual(second, other);
  assert.equal(resolveObjectURL(second).size, 4);
  cache.release(other);
  assert.equal(resolveObjectURL(other), undefined);
  cache.release(second);
  const huge = await get("b", "local", 1024);
  assert.equal(resolveObjectURL(first), undefined);
  assert.equal(resolveObjectURL(huge).size, 1024);
  cache.release(huge);
  assert.equal(resolveObjectURL(huge), undefined);
  const small = [];
  for (const id of ["x", "y", "z"]) {
    const url = await get(id, "other", 1);
    small.push(url);
    cache.release(url);
  }
  assert.deepEqual(
    small.map((url) => resolveObjectURL(url)?.size),
    [undefined, 1, 1]
  );
  cache.clear();
  assert.equal(resolveObjectURL(small[2]), undefined);
});

test("forgetting a machine cancels in-flight ownership without invalidating another machine", async () => {
  const cache = new BlobUrls();
  const other = await cache.acquire("other", "a", "text/plain", async () => new ArrayBuffer(1));
  let finish;
  const loading = new Promise((resolve) => {
    finish = resolve;
  });
  const previous = cache.acquire("local", "a", "text/plain", () => loading);
  cache.clear("local");
  const fresh = await cache.acquire("local", "a", "text/plain", async () => new ArrayBuffer(2));
  finish(new ArrayBuffer(1));
  await assert.rejects(previous, /disconnected/);
  assert.equal(resolveObjectURL(fresh).size, 2);
  assert.equal(resolveObjectURL(other).size, 1);
  await assert.rejects(
    cache.acquire("local", "bad", "text/plain", async () => {
      throw Error("Offline");
    }),
    /Offline/
  );
  const retried = await cache.acquire("local", "bad", "text/plain", async () => new ArrayBuffer(3));
  assert.equal(resolveObjectURL(retried).size, 3);
  cache.clear();
});

const base = {
  thread_id: "task",
  session_id: "root",
  title: "Build the plan picker",
  driver: "pi",
  workspace_path: "/projects/api",
  owner_node: "studio",
  owner_name: "Studio",
  state: "idle",
};
const child = {
  ...base,
  session_id: "child",
  parent_session_id: "root",
  title: "Review rollout",
  driver: "codex",
  owner_node: "stage",
  owner_name: "Staging",
  state: "running",
};
const sessionMap = (...rows) => new Map(rows.map((s) => [s.session_id, s]));
const checkout = (id, path, source = path) => ({ id, thread_id: "task", path, source, isolated: path !== source });
const machine = {
  node_id: "studio",
  name: "Studio",
  tasks: { task: { anchor: "root", project: "Legacy", title: "Billing", objective: "Plan picker" } },
  checkouts: { one: checkout("one", "/projects/api"), two: checkout("two", "/another/api") },
};
const staging = {
  node_id: "stage",
  name: "Staging",
  tasks: {},
  checkouts: { three: checkout("three", "/projects/api") },
};
const hosts = new Map([
  ["stage", staging],
  ["studio", machine],
]);

test("the anchor stays first across hosts and three similarly named checkouts", () => {
  const unrelated = { ...base, session_id: "second", thread_id: "other" };
  const groups = groupTasks(sessionMap(child, unrelated, base), hosts);
  assert.equal(groups.size, 2);
  const task = groups.get("task");
  assert.equal(task.members[0].session_id, "root");
  assert.equal(task.workspaces.length, 3);
  assert(includesQuery(searchable(task), "billing Legacy CODEX Staging rollout api"));
  const projects = collections(groups, hosts);
  assert.equal(projects.length, 1);
  assert.equal(projects[0].name, "Legacy");
  assert(inCollection(task.task, projects[0]));
  assert(!inCollection(groups.get("other").task, projects[0]));
  assert.equal(groups.get("other").task.project, "");
  const byId = (id) => task.workspaces.find((w) => w.id === id);
  assert.equal(workspaceName(byId("one"), task.workspaces), "projects/api");
  assert.equal(workspaceName(byId("two"), task.workspaces), "another/api");
  assert.match(
    fileReference(byId("two"), base, "index.ts", task.workspaces, 7),
    /index.ts:7 .*another\/api on Studio/
  );
  assert.match(fileReference(byId("three"), child, "index.ts", task.workspaces), /on Staging/);
  assert(groupTasks(sessionMap(child), hosts).get("task").missingOwner);
});

test("same-name projects keep IDs and do not duplicate old name-only assignments", () => {
  const catalog = new Map(
    [...hosts].map(([id, host]) => [id, { ...host, projects: { items: [{ id, name: "Legacy", order: 1 }] } }])
  );
  const groups = groupTasks(sessionMap(base), catalog);
  const projects = collections(groups, catalog);
  assert.equal(projects.length, 3);
  assert.equal(new Set(projects.map((p) => p.label)).size, 3);
  const matches = (t) => projects.filter((p) => inCollection(t, p));
  const { task } = groups.get("task");
  assert.deepEqual(
    matches(task).map((p) => p.id),
    ["legacy:Legacy"]
  );
  assert.equal(taskProject(task, projects), "Legacy · Name only");
  const selected = assignment(projects.find((p) => p.owner === "stage" && !p.legacy));
  assert.deepEqual(selected, { project_id: "stage", project_node: "stage", project: "Legacy" });
  assert.deepEqual(
    matches(selected).map((p) => p.id),
    ["stage"]
  );
  const disconnected = collections(new Map([["task", { task: selected, root: base }]]), hosts);
  assert.equal(assignment(disconnected[0]).project_id, "stage");
});

test("one task can need two decisions, one failed check and an independent result", () => {
  const issue = { source: "command", checkout_id: "two", id: "test", at: 3, title: "Test" };
  const machines = new Map(hosts).set("studio", { ...machine, issues: [issue] });
  const sessions = sessionMap({ ...child, state: "idle" }, { ...base, pending_approvals: 2 });
  const groups = groupTasks(sessions, machines);
  const approvals = new Map([
    ["root", [2, 1].map((n) => ({ approval_id: "r" + n, created_at_ms: n, summary: "Confirm step " + n }))],
  ]);
  const items = attentionItems(groups, approvals, new Set(["child"]), machines);
  assert.deepEqual(
    items.map((i) => i.id),
    ["r1", "r2", "test", "child"]
  );
  assert.deepEqual(
    items.map((i) => i.kind),
    ["approval", "approval", "failure", "result"]
  );
  assert.equal(items[2].workspace.id, "two");
  assert(items.every((i) => i.group.id === "task"));
});

test("file jumps use the session's machine and grants, never similarly named paths", () => {
  const root = { ...checkout("api", "/code/service"), node: "studio", agents: [] };
  const same = { ...root, id: "other", node: "stage" };
  const nested = { ...root, id: "nested", path: "/code/service/packages/billing" };
  const offLimits = { ...root, id: "blocked", path: "/opt/service" };
  const agent = { ...base, workspace_path: root.path };
  nested.agents = [agent];
  const workspaces = [same, offLimits, root, nested];
  const locate = (raw) => agentFile(agent, workspaces, raw);
  assert.equal(locate("./app.ts:20:5").workspace.id, "api");
  assert.equal(locate("./app.ts:20:5").line, 20);
  assert.equal(locate("/code/service/packages/billing/app.ts#L27-L31").workspace.id, "nested");
  assert.deepEqual(filePosition("src/main.rs#L110"), { path: "src/main.rs", line: 110 });
  for (const raw of [
    "/opt/service/index.ts",
    "/code/services/app.ts",
    "../other/.git/log",
    "/code/service/../other",
    "/code/service/.git/HEAD",
  ]) {
    assert.equal(locate(raw), undefined);
  }
  for (const t of ["http://example.test/plan.html", "//example.test", "npm test", "1.2.3", "./../other.ts"]) {
    assert(!candidateFile(t));
  }
  for (const t of ["price.ts:8", "./lib/main.rs#L10", "Dockerfile", "src/app.go"]) assert(candidateFile(t));
});

test("decisions keep remote lookalikes and outside folders separate", () => {
  const group = groupTasks(sessionMap(child, base), hosts).get("task");
  const targets = (args) => decisionTargets(group, base, { args });
  const files = targets({
    changes: { "/projects/api/main.ts": {}, "/another/api/main.ts": {}, "/opt/third.ts": {} },
  });
  assert.deepEqual(
    files.workspaces.map((w) => w.id),
    ["one", "two"]
  );
  assert.deepEqual(files.other, ["/opt/third.ts"]);
  assert.deepEqual(
    targets({ cwd: "../../another/api", file_path: "./main.ts" }).workspaces.map((w) => w.id),
    ["two"]
  );
  assert.deepEqual(targets({ cwd: "/projects/api2" }).other, ["/projects/api2"]);
});

test("freshness depends on every selected input, with distinct ordered integrations", () => {
  const ids = ["api", "ui", "sdk"],
    states = new Map(ids.map((id) => [id, { data: { revision: "old" } }]));
  const run = (...ids) => ({
    inputs: ids.map((id) => ({ id, revision: "old" })),
    name: "Test",
    status: "passed",
    node: "build",
  });
  const api = run("api"),
    integration = run(...ids),
    reverse = run("api", "sdk", "ui");
  const items = [api, integration, reverse, run(...ids)];
  assert.deepEqual(recentChecks({ validation: { items } }), [api, integration, reverse]);
  assert.equal(freshness(integration, states, new Map()), "Current");
  assert.equal(freshness(api, states, new Map([["build", "offline"]])), "Unverified");
  states.get("ui").invalidated = true;
  assert.equal(freshness(integration, states, new Map()), "Checking");
  states.get("ui").data.revision = "new";
  assert.equal(freshness(integration, states, new Map()), "Stale");
  assert.equal(freshness(api, states, new Map()), "Current");
  states.delete("ui");
  assert.equal(freshness(integration, states, new Map()), "Unverified");
});

test("a pending or unknown CI conclusion never counts as a pass", () => {
  const status = (...values) => hostedSummary(values.map((status) => ({ status })));
  assert.equal(status(), "No reported checks");
  assert.equal(
    status("SUCCESS", "PENDING", "SKIPPED", "COMPLETED"),
    "1 pending · 1 passed · 1 skipped · 1 unknown"
  );
  assert.equal(status("FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "NEUTRAL"), "4 failed · 1 neutral");
});

test("review quotes follow one exact range, never guesses across sides, files or partial pages", () => {
  const anchor = {
    file: "price.ts",
    side: "new",
    line: 2,
    start: 1,
    version: "a",
    snippet: "const value = price;\nreturn value;",
  };
  const thread = { anchor, scope: "working" };
  const row = (n, text) => [{ newLine: n, oldLine: null, text }];
  const lines = [row(5, "const value = price;"), row(6, "return value;")];
  const match = (rows, opts = {}, target = thread) =>
    reviewAnchors([target], "price.ts", "working", null, { version: "b", ...opts }, rows);
  assert.deepEqual(match(lines).get("new:6"), [thread]);
  assert.equal(anchor.line, 2);
  assert.equal(match(lines, { next: 20 }).size, 0);
  assert.equal(match(lines, { pages: [{}, {}] }).size, 0);
  assert.equal(match(lines, {}, { ...thread, anchor: { ...anchor, file: "other.ts" } }).size, 0);
  assert.equal(match(lines, {}, { ...thread, scope: "staged" }).size, 0);
  assert.equal(match(lines, {}, { ...thread, anchor: { ...anchor, side: "old" } }).size, 0);
  assert.equal(match([...lines, row(8, "const value = price;"), row(9, "return value;")]).size, 0);
  assert.equal(match([lines[0], row(9, "return value;")]).size, 0);
  assert.equal(match([lines[0], row(6, "return 12;")]).size, 0);
  assert.deepEqual(match(lines, { version: "a", next: 20 }).get("new:2"), [thread]);
});

test("after commit the current excerpt identifies exact moves and labels replacements as unverified", () => {
  const anchor = { start: 2, line: 3, snippet: "const value = price;\nreturn value;" };
  const file = "before\nmore\n" + anchor.snippet + "\nafter";
  assert.deepEqual(currentExcerpt(file.replaceAll("\n", "\r\n"), anchor), {
    start: 3,
    line: 4,
    exact: true,
    text: anchor.snippet,
  });
  assert.equal(currentExcerpt(file + "\n" + anchor.snippet, anchor).exact, false);
  assert.equal(currentExcerpt("before\nreturn other;\n", anchor).text, "return other;");
  assert.equal(currentExcerpt("before\n", anchor), undefined);
  assert.equal(currentExcerpt("a\na\na", { start: 1, line: 2, snippet: "a\na" }).exact, false);
  assert.equal(currentExcerpt("old line\n", { line: 1, snippet: "old line…" }).exact, false);
});

test("patch checks distinguish command evidence, integration inputs, unknown hosts and the original source", () => {
  const stamp = {
    transfer: "copy",
    snapshot: { revision: "v1" },
    workspace: { id: "b" },
    current: { b: "v1", c: "v2" },
  };
  const run = {
    status: "passed",
    exit_code: 0,
    inputs: [
      { id: "b", revision: "v1" },
      { id: "c", revision: "v2" },
    ],
  };
  assert.equal(checkRelation(run, stamp, "copy", false), "Matches sent patch");
  assert.equal(checkRelation(run, stamp, "copy", true), "Source changed");
  assert.match(checkRelation(run, stamp, "copy", null), /source unverified/);
  assert.equal(checkRelation(run, stamp, "other", false), "Unverified revision");
  assert.equal(checkRelation({ ...run, exit_code: null }, stamp, "copy", false), "No recorded exit");
  assert.equal(checkRelation({ ...run, status: "running" }, stamp, "copy", false), "In progress");
  assert.equal(checkRelation({ ...run, status: "unknown" }, stamp, "copy", false), "Unverified revision");
  assert.equal(checkRelation(run, { ...stamp, current: { b: "v1" } }, "copy", false), "Unverified revision");
  assert.equal(checkRelation(run, { ...stamp, current: { b: "v1", c: "updated" } }, "copy", false), "Stale");
  assert.equal(
    checkRelation(run, { ...stamp, snapshot: { revision: "new" } }, "copy", false),
    "Different revision"
  );
});

test("received patches use the transfer revision and disambiguate copies on one machine", () => {
  const first = {
    id: "ws_02ab3c",
    node: "builder",
    source: "/tmp/private",
    path: "/tmp/env_msg_01",
    received_patch: "abcd1234abcd",
    isolated: true,
  };
  const second = { ...first, id: "ws_c0ffee", path: "/tmp/env_msg_02" };
  const other = { ...second, node: "elsewhere" };
  assert.equal(workspaceName(first), "Patch abcd1234");
  assert.equal(workspaceName(first, [first, other]), "Patch abcd1234");
  assert.equal(workspaceName(first, [first, second]), "Patch abcd1234 · 02ab3c");
  assert.notEqual(workspaceName(first, [first, second]), workspaceName(second, [first, second]));
});

test("the worker breadcrumb follows the active assignment on this exact machine and generation", () => {
  const session = { session_id: "lab-session", owner_node: "lab", generation: 7 };
  const row = (id, phase, generation, created_at_ms) => {
    const job = blocked(id, "studio", "lab");
    job.created_at_ms = created_at_ms;
    job.report.phase = phase;
    job.worker.generation = generation;
    return job;
  };
  const active = row("assigned", "waiting", 7, 1);
  const recent = row("recent", "returned", 7, 2);
  const elsewhere = row("moved", "running", 7, 5);
  elsewhere.worker.node = "remote";
  const past = row("past", "needs_approval", 6, 4);
  assert.equal(workerAssignment([elsewhere, past], session), undefined);
  assert.equal(workerAssignment([recent, elsewhere, past, active], session), active);
  assert.equal(workerAssignment([active, recent], session), active);
  active.report.phase = "completed";
  assert.equal(workerAssignment([active, recent], session), recent);
});

test("a nested question stays with its actual requester if a link names an older conversation", () => {
  const root = blocked("review", "studio", "lab", undefined, "rounding");
  const nested = blocked("rounding", "lab", "builder", "review");
  root.worker.generation = 3;
  nested.requester.generation = 3;
  nested.requester.title = "Reviewer";
  const rows = new Map([
    [root.id, root],
    [nested.id, nested],
  ]);
  const hosts = new Map([
    [
      "studio",
      {
        addresses: {
          bindings: { "studio-session": "payments" },
          inboxes: { payments: "newer-conversation" },
          leads: { "project:api": "payments" },
          names: { payments: "Payments" },
        },
      },
    ],
  ]);
  assert.equal(responsibility(nested, rows, hosts).label, "Payments");
  assert.equal(reportOrigin(root, rows), nested);
  nested.requester.generation++;
  assert.equal(reportOrigin(root, rows), root);
  assert.equal(responsibility(nested, rows, hosts).label, "Reviewer");
  nested.requester.generation--;
  nested.requester.thread_id = "another";
  assert.equal(reportOrigin(root, rows), root);
  assert.equal(responsibility(nested, rows, hosts).label, "Reviewer");
});

test("the digest groups old and current conversations by identity and respects independent machine clocks", () => {
  const previous = { ...base, generation: 3, last_summary: "First conversation", updated_at_ms: 10 };
  const current = { ...previous, session_id: "new", updated_at_ms: 30, last_summary: "Current result" };
  const remote = { ...child, generation: 2, state: "idle", last_summary: "Checking", updated_at_ms: 500 };
  const machines = new Map([
    [
      "studio",
      { ...machine, addresses: { bindings: { root: "alice", new: "alice" } }, agent_names: { new: "Alice" } },
    ],
    ["stage", { ...staging, executions: { child: { state: "verifying", generation: 2 } } }],
  ]);
  const groups = new Map([["task", { active: [current, previous, remote], task: { title: "API" } }]]);
  const snapshot = summarize(groups, [], [], machines, { studio: 2, stage: 100 });
  assert.deepEqual(
    snapshot.recent.map((item) => [item.label, item.summary]),
    [["Alice", "Current result"]]
  );
  assert.deepEqual(snapshot.working, [{ session: remote, phase: "Running checks" }]);
  assert.deepEqual(Object.fromEntries(snapshot.seen), { studio: 30, stage: 500 });
  assert.deepEqual(summarize(groups, [], [], machines, Object.fromEntries(snapshot.seen)).recent, []);
  machines.get("stage").executions.child.generation = 1;
  assert.deepEqual(summarize(groups, [], [], machines, {}).working, []);
});

test("only this execution revision can be acknowledged, and a completed report owns one review", () => {
  const session = { ...base, generation: 3, updated_at_ms: 101, last_seq: 10 };
  const run = {
    id: "root",
    generation: 3,
    state: "needs_input",
    revision: 7,
    updated_at_ms: 100,
    reason: "Exit 1",
  };
  const ack = { acknowledged: true, revision: 2, key: "execution:root:3:7" };
  const machines = new Map(hosts).set("studio", {
    ...machine,
    executions: { root: run },
    acknowledgments: { "execution:root": ack },
  });
  const groups = groupTasks(sessionMap(session), machines);
  const entries = (jobs = []) => attentionItems(groups, new Map(), new Set(["root"]), machines, jobs);
  assert.equal(entries().length, 1);
  assert.equal(entries()[0].acknowledgment, ack);
  run.revision++;
  assert.equal(entries()[0].acknowledgment, undefined);
  run.state = "review";
  run.assignment = "a";
  const report = {
    id: "a",
    worker: { node: "studio", session_id: "root", thread_id: "task" },
    report: { phase: "completed", summary: "Passed", updated_at_ms: 101 },
  };
  assert.deepEqual(
    entries().map((item) => item.id),
    ["execution:root"]
  );
  assert.deepEqual(
    entries([report]).map((item) => item.id),
    ["a"]
  );
  report.decision = { resolved: true };
  assert.deepEqual(entries([report]), []);
  run.state = "needs_input";
  assert.deepEqual(
    entries([report]).map((item) => item.id),
    ["execution:root"]
  );
});

test("an environment checks the exact writable subset without confusing check inputs with grants", () => {
  const template = { id: "sdk", revision: 4 };
  const run = { id: "review", environment: template, checkouts: ["main", "api", "web"], share_writes: true };
  const host = {
    environments: { items: [template] },
    access: { manage: true },
    agent_workspaces: { review: { checkout_ids: ["web", "api"] } },
  };
  assert.equal(environmentNotice(host, run), "");
  assert.match(environmentNotice({ ...host, access: {} }, run), /Management access/);
  host.agent_workspaces.review.checkout_ids = ["api", "different"];
  assert.match(environmentNotice(host, run), /Folder access changed/);
  host.agent_workspaces = {};
  assert.match(environmentNotice(host, run), /Folder access changed/);
  assert.equal(environmentNotice(host, { ...run, share_writes: false }), "");
  host.environments.items = [{ ...template, revision: 5 }];
  assert.match(environmentNotice(host, run), /Environment changed/);
});
