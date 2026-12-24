import { currentExcerpt, reviewAnchors } from "../src/work/reviewAnchors.ts";
import { orderedAssignments } from "../src/work/assignments.ts";
import { checkRelation, freshness, hostedSummary, recentChecks } from "../src/work/validation.ts";
import { agentFile, candidateFile, filePosition } from "../src/work/locations.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { resolveObjectURL } from "node:buffer";
import { BlobUrls } from "../src/transport/blobUrls.ts";
import {
  assignment,
  taskProject,
  attentionItems,
  decisionTargets,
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
  assert.deepEqual(selected, { project_id: "stage", project: "Legacy" });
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
