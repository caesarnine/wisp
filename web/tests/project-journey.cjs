// Multi-host operator journey. Only the provider subprocess is scripted.
// Run with the browser lab from tests/README.md.
const { activate, runLab, assert, button, field, until, fs, join, noOverflow } = require("./lab.cjs");

// Only the provider is scripted. Each session uses its own daemon-issued
// identity and the local tool endpoint used by the Wisp MCP bridge.
async function provider() {
  const assert = require("node:assert/strict");
  const { createInterface } = require("node:readline");
  const { randomUUID } = require("node:crypto");
  const { appendFileSync } = require("node:fs");
  const emit = (msg) => console.log(JSON.stringify(msg));
  const args = process.argv.slice(2);
  if (args[0] === "--version") return console.log("2.1.0 (local fixture)");
  if (args[0] === "auth") return emit({ loggedIn: true });
  assert(args.includes("stream-json"));
  const env = process.env;
  if (!env.WISP_SESSION_ID) {
    // The safe discovery process is deliberately unauthenticated with Wisp.
    for await (const line of createInterface({ input: process.stdin })) {
      const frame = JSON.parse(line);
      assert.equal(frame.request.subtype, "initialize");
      return emit({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: frame.request_id,
          response: { models: [{ value: "sonnet", displayName: "Sonnet" }] },
        },
      });
    }
    return;
  }
  const url = new URL("/api/mcp/call", env.WISP_DAEMON_URL);
  assert.equal(url.hostname, "127.0.0.1");
  const record = (value) => appendFileSync(env.JOURNEY_LOG, JSON.stringify(value) + "\n");
  async function call(tool, params = {}) {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-wisp-session": env.WISP_SESSION_ID,
        "x-wisp-mcp-token": env.WISP_MCP_TOKEN,
      },
      body: JSON.stringify({ tool, arguments: params }),
    });
    if (!response.ok) throw new Error(tool + " " + (await response.text()));
    return response.json();
  }
  async function assign(role, objective, destination, slots = 0) {
    const ctx = await call("wisp_context");
    const job = await call("wisp_delegate", {
      request_id: role.toLowerCase().replaceAll(" ", "-"),
      role,
      objective,
      ...destination,
      slots,
    });
    assert(job.worker, JSON.stringify(job.report));
    record({ role, available: ctx.delegation.available, passed: slots, id: job.id, parent: job.parent_id });
    return job.worker;
  }
  async function respond(text) {
    if (env.JOURNEY_FLOW) return require(env.JOURNEY_FLOW)(text,call,record);
    const target = "project:Payments";
    const question = "Should we round half cents up or to even?";
    if (text.startsWith("Round half cents to even")) {
      record({ answer: text, session: env.WISP_SESSION_ID });
      return "I will round ties to even.";
    }
    if (text.startsWith("Brief me on all projects")) {
      const brief=await call("wisp_briefing",{since_ms:Date.now()+1000,query:"second review"});
      const context=await call("wisp_context");
      const reports=brief.hosts.flatMap(h=>h.assignments||[]);
      record({brief:{hosts:brief.hosts.map(h=>h.host),unavailable:brief.hosts.filter(h=>h.unavailable),
        partial:brief.partial, managers:brief.hosts.flatMap(h=>h.managers||[]).map(m=>m.name),
        reports:reports.map(a=>[a.id,a.decision]),knowledge:brief.hosts.flatMap(h=>h.project_knowledge||[]),
        identity:context.identity, handoff:context.task?.summary,limits:context.delegation?.limits}});
      return "Read the current fleet briefing.";
    }
    if(text.startsWith("Try restricted work")) {
      const failures=[];
      for(const [name,args] of [
        ["wisp_spawn",{driver:"claude",title:"Untracked"}],
        ["wisp_delegate",{request_id:"excluded-host",node:"runner",role:"Test",objective:"Test the forbidden machine."}],
        ["wisp_delegate",{request_id:"excluded-depth",node:"builder",role:"Test",objective:"Reserve two levels.",slots:1}],
        ["wisp_delegate",{request_id:"excluded-env",node:"builder",role:"Test",objective:"Start without an allowed environment."}],
      ]) {
        try {await call(name,args);failures.push("allowed");} catch(e){failures.push(e.message);}
      }
      record({failures});
      return "Checked delegation restrictions.";
    }
    if(text.startsWith("Request a private briefing")) {
      try{await call("wisp_briefing");record({private:"allowed"});}catch(e){record({private:e.message});}
      return "Checked access.";
    }
    if (text.startsWith("Review release notes")) {
      await assign("Release notes", "Confirm that the examples are current.", {node:"builder"});
      return "I requested a release notes check.";
    }
    if (text.includes("Confirm that the examples are current.") && !text.includes("correlation_id: asn_")) {
      await call("wisp_report",{status:"completed",summary:"Three rounding examples match the policy."});
      return "I reviewed all three examples.";
    }
    if (text.startsWith("Recall the policy")) return "Invoice totals are rounded once.";
    if (text.startsWith("Check the decision")) {
      const { assignments } = await call("wisp_status");
      const top = assignments.find((j) => j.role === "Release review");
      assert(top?.check_decision);
      const status = await call("wisp_status", { assignment_id: top.id });
      assert.equal(status.report.phase, "blocked");
      assert(!JSON.stringify(status).includes("Round half cents to even."));
      record({ decision: status.decision });
      return "Decision state is " + status.decision + ".";
    }
    if (text.startsWith("Check release readiness")) {
      const route = await call("wisp_resolve", { target });
      assert.equal(route.status, "resolved");
      const history = await call("wisp_history", { session_id: route.recipient.session_id, scope: "all" });
      assert.match(JSON.stringify(history), /rounded once/);
      const lead = await assign("Release review", "Coordinate the payments release check.", { target }, 2);
      assert.equal(lead.session_id, route.recipient.session_id);
      return "I asked the Payments lead to review release readiness.";
    }
    if (text.startsWith("Find this project")) {
      const byName = await call("wisp_resolve", { target });
      const byContext = await call("wisp_resolve", { target: "lead:project" });
      assert.equal(byName.status, "resolved");
      assert.equal(byContext.status, "resolved", JSON.stringify(byContext.unavailable));
      assert.equal(byContext.recipient.session_id, byName.recipient.session_id);
      const notes = await call("wisp_read", { scope: "project" });
      assert.equal(notes.scope, "project:payments");
      assert.equal(notes.node, byName.recipient.node);
      const context = await call("wisp_context");
      assert.equal(context.project_notes.scope, notes.scope, JSON.stringify(context.project_unavailable));
      record({
        byName: byName.status,
        byContext: byContext.status,
        missing: byContext.unavailable.map((m) => m.reason),
      });
      return "Looked up the project lead.";
    }
    const result = text.match(/correlation_id: (asn_[\w-]+)/);
    if (result) {
      const job = await call("wisp_status", { assignment_id: result[1] });
      if(job.role==="Release notes" && job.report.phase==="completed") return "The release notes look current.";
      assert.equal(job.report.phase, "blocked");
      assert.equal(job.decision, "open");
      assert.equal(job.report.summary, question);
      if (job.role === "Release review") return "Payments is blocked. " + job.report.summary;
      const evidence =
        job.role === "Verify invoice totals"
          ? [JSON.parse(require("node:fs").readFileSync(env.JOURNEY_CHECK, "utf8"))]
          : [];
      await call("wisp_report", {
        status: "blocked",
        summary: job.report.summary,
        forwarded_from: job.id,
        evidence,
      });
      return "Sent the question to the requester.";
    }
    if (text.includes("Coordinate the payments release check.")) {
      await assign(
        "Verify invoice totals",
        "Check the rounding cases with a reviewer.",
        { node: "runner" },
        1
      );
      return "The reviewer is checking invoice totals.";
    }
    if (text.includes("Check the rounding cases with a reviewer.")) {
      await assign("Check half cents", "Find an approved half-cent example.", { node: "builder" });
      return "I asked for a second check.";
    }
    assert.match(text, /Find an approved half-cent example/);
    if(env.JOURNEY_NOTES) {
      const ctx=await call("wisp_context");
      const scope=ctx.assignment_notes.scope;
      assert.equal(scope,"assignment:"+ctx.delegation.assignment_id);
      await call("wisp_remember",{scope:"assignment",assignment_id:ctx.delegation.assignment_id,request_id:"rounding-fact",
        expected_scope:scope,kind:"observation",body:"The half-cent rule is on hold."});
      const notes=await call("wisp_read",{scope:"assignment",assignment_id:ctx.delegation.assignment_id,query:"half-cent"});
      assert.equal(notes.items[0].body,"The half-cent rule is on hold.");
      record({note:notes.items[0].author.node});
    }
    await call("wisp_report", { status: "blocked", summary: question, choices: ["Round half cents to even.", "Always round up."] });
    return "The rounding rule needs a decision.";
  }
  emit({ type: "system", subtype: "init", session_id: randomUUID(), model: "sonnet" });
  for await (const line of createInterface({ input: process.stdin })) {
    const frame = JSON.parse(line);
    if (frame.type !== "user") continue;
    const text = await respond(frame.message.content.find((part) => part.type === "text").text);
    emit({
      type: "stream_event",
      event: { type: "content_block_delta", delta: { type: "text_delta", text } },
    });
    emit({ type: "result", subtype: "success", stop_reason: "end_turn" });
  }
}

const { startDirect, pairPhone } = require("./direct-server.cjs");

module.exports = { provider };
if (require.main === module) runLab("project-journey", async (lab) => {
  const direct = process.env.WISP_DIRECT && (await startDirect(lab));
  try {
    await journey(lab, direct);
  } finally {
    direct?.close();
  }
});

async function journey(lab, direct) {
  const { daemon, pair, bin, tmp, write, page, shot } = lab;
  const executable = join(bin, "claude");
  const log = join(tmp, "journey.jsonl");
  write(executable, "#!" + process.execPath + "\n(" + provider.toString() + ")();\n");
  fs.chmodSync(executable, 0o755);
  write(log, "");
  const trace = () => fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map(JSON.parse);
  const evidence = join(tmp, "recorded-check.json");
  const env = { WISP_CLAUDE_BIN: executable, JOURNEY_LOG: log, JOURNEY_CHECK: evidence };
  const studio = await daemon("studio", { env, relay: direct?.relay });
  const builder = await daemon("builder", { env, relay: direct?.relay });
  const runner = await daemon("runner", { env, relay: direct?.relay });
  await pair(studio, builder);
  await pair(studio, runner);
  await pair(builder, runner);

  const create = (host, title, initial_prompt) =>
    host.create({
      driver: "claude",
      title,
      workspace: { path: "" },
      initial_prompt,
      permission_mode: undefined,
    });
  const chief = await create(studio, "Plan this week");
  const path = lab.repo(join(builder.home, "payments"), { "rounding.txt": "Half-cent case identified\n" });
  const payments = await builder.create({
    driver: "claude",
    title: "Review invoices",
    workspace: { path },
    initial_prompt: "Recall the policy",
    permission_mode: undefined,
  });
  builder.cli("access", "local", "--allow", "commands");
  const ws = Object.values((await builder.work({ op: "overview" })).checkouts).find((w) => w.path === path);
  assert(ws);
  const check = await builder.work({
    op: "check",
    checkout_id: ws.id,
    command: {
      action: "start",
      request_id: "rounding",
      name: "Test",
      command: "grep Half-cent rounding.txt",
      inputs: [],
    },
  });
  await until(async () => {
    const { validation } = await builder.work({
      op: "git",
      checkout_id: ws.id,
      command: { action: "summary" },
    });
    return validation.items.some((row) => row.id === check.id && row.status === "passed");
  }, "Waiting for the real checkout result");
  write(evidence, JSON.stringify({ checkout_id: ws.id, run_id: check.id }));
  const project = { id: "payments", name: "Payments" };
  await builder.work({ op: "save_projects", projects: { revision: 0, items: [project] } });
  await builder.work({
    op: "save_task",
    session_id: payments.session_id,
    task: { title: payments.title, project: project.name, project_id: project.id },
  });
  const team = (host, s, command = { action: "snapshot" }) =>
    host.work({ op: "team", session_id: s.session_id, generation: s.generation, command });
  for (const [host, s, name, scope] of [
    [studio, chief, "Chief", "personal"],
    [builder, payments, "Mira", "project"],
  ]) {
    const before = await team(host, s);
    await team(host, s, { action: "bind", profile: { name }, expected: before.directory.revision });
    const linked = await team(host, s);
    await team(host, s, {
      action: "lead",
      scope,
      expected_scope: linked.scopes[scope],
      enabled: true,
      expected: linked.directory.revision,
    });
  }
  const idle = async (s) =>
    (await studio.call("sessions")).some((v) => v.session_id === s.session_id && v.state === "idle");
  await until(() => idle(payments), "Waiting for the existing project conversation");
  const open = async (s) => {
    const p = await page(studio, 1370, 842, "light", { serviceWorkers: "block" });
    const row = p.locator(
      s.session_id === chief.session_id ? ".coordinator-line .lead-link" : ".project-line .lead-link"
    );
    await activate(row.filter({ hasText: s.session_id === chief.session_id ? "Chief" : "Mira" }).first());
    await p.waitForURL(new RegExp(s.session_id));
    await field(p, "Message agent").waitFor();
    return p;
  };
  const overview = async (p, label) => {
    const rows = p.locator(".manager-rail .branch-item");
    await until(async () => (await rows.count()) === 3, "All cross-project assignments should be visible");
    await noOverflow(p);
    await shot(p, label);
    console.log(label, await rows.allInnerTexts());
  };
  const inbox = async (p, label) => {
    await activate(button(p,"Inbox"));
    const list = p.locator('.home-page .home-block[aria-label="Needs you"]');
    await list.getByText(/Should we round half cents up or to even\?/).first().waitFor();
    assert.equal(await list.locator('[data-kind="report"]').count(), 1);
    await shot(p, label);
    console.log(label, await list.innerText());
    await activate(p.locator(".coordinator-line .lead-link"));
    await p.waitForURL(new RegExp(chief.session_id));
  };
  const desk = await open(chief);
  const blocker = /Payments is blocked\. Should we round half cents up or to even\?/;
  await field(desk, "Message agent").fill("Check release readiness with Payments.");
  await activate(button(desk, "Send message"));
  await desk.getByText(blocker).first().waitFor({ timeout: 25000 });
  const jobs = trace().filter((item) => item.role);
  const job = (role) => jobs.find((item) => item.role === role);
  assert.equal(jobs.length, 3);
  assert.equal(job("Check half cents").parent, job("Verify invoice totals").id);
  assert.equal(job("Verify invoice totals").parent, job("Release review").id);
  await until(async () => {
    const rows = (await team(builder, payments)).assignments;
    return rows.length === 3 && rows.every((row) => row.report.phase === "blocked") && (await idle(chief));
  }, "Waiting for the complete report chain");
  console.log(
    "Role, available slots, passed on",
    jobs.map((j) => [j.role, j.available, j.passed])
  );
  const tree = desk.locator(".manager-rail");
  await until(
    async () => (await tree.getByText("Question forwarded").count()) === 2,
    "Delegation view must show a single decision"
  );
  assert.equal(await tree.getByText("Blocked", { exact: true }).count(), 1);
  await shot(desk, "coordinator-home");
  await overview(desk, "coordinator");
  await overview(await open(payments), "payments");
  await inbox(desk, "watching");
  // The check is on the project lead's machine, outside the coordinator's task.
  const inspector = await open(chief);
  await activate(inspector.getByRole("button", { name: /Inspect Release review.*Question forwarded/ }));
  const proof = inspector.locator(".report-view button").filter({ hasText: check.id });
  assert.match(await proof.innerText(), /Exit 0/);
  await activate(proof);
  await inspector.waitForURL(new RegExp(payments.session_id));
  await inspector
    .locator(".check-details")
    .getByText(/Host command · Exit 0/)
    .waitFor();
  await inspector.getByText(/Viewing the log requires command and workspace access on builder/).waitFor();
  assert.equal(await inspector.locator(".run-output").count(), 0);
  builder.cli("access", studio.info.node_id, "--allow", "commands");
  await activate(button(inspector, "Refresh access"));
  await inspector.locator(".run-output").filter({ hasText: "Half-cent case identified" }).waitFor();
  await noOverflow(inspector);
  await shot(inspector, "project-check");
  await activate(button(inspector, "Back to assignment report"));
  await inspector.waitForURL(new RegExp(chief.session_id));
  await proof.waitFor();
  await inspector.close();
  const fresh = await open(chief);
  await fresh.getByText(blocker).first().waitFor();
  await inbox(fresh, "fresh");
  await activate(button(fresh, "New task in Payments"));
  await activate(button(fresh, "Agent settings"));
  await field(fresh, "Machine").selectOption(studio.info.node_id);
  // This task needs the fixture's MCP tools. Confirm the driver on the
  // destination rather than relying on initial CLI probe timing.
  const driver = field(fresh, "Agent");
  const installed = driver.locator('option[value="claude"]');
  await installed.waitFor({ state: "attached" });
  if (await installed.isDisabled()) await activate(button(fresh, "Refresh models"));
  await until(async () => await installed.isEnabled(), "Waiting for the Claude fixture on studio");
  await driver.selectOption("claude");
  assert.equal(await driver.inputValue(), "claude");
  await activate(button(fresh, "Done"));
  await field(fresh, "Objective").fill("Find this project’s lead.");
  await activate(button(fresh, "Send objective"));
  await fresh.getByText("Looked up the project lead.").first().waitFor();
  console.log(
    "From a Payments task on studio",
    trace().find((entry) => entry.byName)
  );
  await shot(fresh, "project-on-another-host");
  const phone = direct
    ? await pairPhone(lab, studio, builder, direct.url, runner)
    : await page(studio, 390, 844, "dark", { serviceWorkers: "block" });
  await activate(button(phone,"Inbox"));
  await activate(phone.locator('[data-kind="report"] .action-detail').filter({ hasText: "Should we round" }));
  const form = phone.locator(".report-view");
  await form.waitFor();
  await until(async () => (await form.locator(".branch-item").count()) === 3, "Phone needs all three hosts");
  assert.equal(await form.getByText("Question forwarded").count(), 2);
  await noOverflow(phone);
  await shot(phone, "decision-phone");
  const leaf = (await builder.work({ op: "assignments" })).assignments.find(
    (r) => r.role === "Check half cents"
  );
  assert(leaf.worker);
  const before = (await builder.work({ op: "assignments" })).decisions[leaf.id];
  assert(!before, "Reading a blocker must not resolve it");
  await form.getByRole("textbox").fill("Round half cents to even.");
  await activate(button(phone, "Reply & resolve"));
  await form.getByText("Reply accepted · Resolved").waitFor();
  await until(() => trace().some((row) => row.answer));
  await shot(phone, "decision-receipt");
  const request = {
    op: "decision",
    assignment_id: leaf.id,
    version: leaf.report.version,
    expected: 0,
    action: "reply",
    text: "Round half cents to even again.",
  };
  await assert.rejects(builder.work(request), /updated this decision/i);
  assert.deepEqual(
    trace().filter((row) => row.answer),
    [{ answer: "Round half cents to even.", session: leaf.worker.session_id }]
  );
  const reload = await page(studio, 390, 844, "light", { serviceWorkers: "block" });
  // Home renders before the remote assignment requests have finished.
  // Confirm the saved decision on this device, then reload the settled page.
  const decisions = reload.locator(".home-page");
  await activate(button(reload, "Inbox"));
  await decisions.getByText(/Resolved & reviewed/).waitFor();
  await decisions.getByText(/Checking machines and decisions/).waitFor({ state: "hidden" });
  assert.equal(await decisions.locator('[data-kind="report"]').count(), 0);
  await reload.waitForLoadState("networkidle");
  // The requester and the middle worker can supply all three assignment
  // rows. Delay the owner's decision on purpose. No stale question should
  // be presented for a second reply during this window.
  let release, waitingForOwner = false;
  const ownerReady = new Promise((resolve) => {
    release = resolve;
  });
  await reload.route("**/api/work", async (route) => {
    const { node_id, action } = route.request().postDataJSON();
    if (node_id === builder.info.node_id && action.op === "assignments") {
      waitingForOwner = true;
      await ownerReady;
    }
    return route.continue();
  });
  try {
    await reload.reload({ waitUntil: "domcontentloaded" });
    await activate(button(reload, "Inbox"));
    await until(() => waitingForOwner, "Request the decision from its owner after reload");
    await decisions.getByText(/Checking machines and decisions/).waitFor();
    assert.equal(await decisions.locator('[data-kind="report"]').count(), 0);
  } finally {
    release();
  }
  await decisions.getByText(/Resolved & reviewed/).waitFor();
  await reload.unroute("**/api/work");
  assert.equal(await decisions.locator('[data-kind="report"]').count(), 0);
  await activate(button(reload, "Assignments"));
  await until(
    async () => (await reload.getByText("Decision resolved").count()) === 2,
    "Forwarders reflect the resolved decision"
  );
  await activate(reload.getByRole("button", { name: /Inspect Check half cents.*Resolved/ }));
  const monitor = await open(chief);
  const inspect = async (expected) => {
    const seen = trace().filter((row) => row.decision).length;
    await field(monitor, "Message agent").fill("Check the decision without waking the worker.");
    await activate(button(monitor, "Send message"));
    await until(
      async () => trace().filter((row) => row.decision).length > seen && (await idle(chief)),
      "Coordinator decision lookup"
    );
    assert.equal(
      trace()
        .filter((row) => row.decision)
        .at(-1).decision,
      expected
    );
  };
  await inspect("resolved");
  builder.cli("access", runner.info.node_id, "--deny", "workspace");
  await inspect("unavailable");
  builder.cli("access", runner.info.node_id, "--allow", "workspace");
  await activate(button(reload, "Reopen"));
  await reload.locator(".report-view").getByRole("textbox").waitFor();
  await inspect("open");
  await activate(button(reload, "Mark resolved"));
  await button(reload, "Reopen").waitFor();
  await inspect("resolved");
  assert.equal(trace().filter((row) => row.answer).length, 1);
  assert.equal(trace().filter((row) => row.role).length, 3);
  console.log(
    "Coordinator saw resolved, unavailable, open and resolved without reading the answer or starting work."
  );
  console.log(
    "Verified phone reply to the reporting worker, stale reply rejection and durable resolve/reopen."
  );
}
