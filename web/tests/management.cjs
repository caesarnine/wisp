// Create Managers using the UI, delegate across three real daemon databases
// and answer the original question from a fresh device.
const {
  activate,
  toggleCheck,
  runLab,
  assert,
  button,
  field,
  until,
  fs,
  join,
  noOverflow,
} = require("./lab.cjs");
const { provider } = require("./project-journey.cjs");
const { startDirect, pairPhone } = require("./direct-server.cjs");
runLab("management", async (lab) => {
  const direct = process.env.WISP_DIRECT && (await startDirect(lab));
  try {
    await manage(lab, direct);
  } finally {
    direct?.close();
  }
});
async function manage(lab, direct) {
  const { daemon, pair, bin, tmp, write, page, shot, repo } = lab;
  const relay = direct?.relay;
  const executable = join(bin, "claude");
  const log = join(tmp, "journey.jsonl");
  write(executable, "#!" + process.execPath + "\n(" + provider.toString() + ")();\n");
  fs.chmodSync(executable, 0o755);
  write(log, "");
  const trace = () => fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map(JSON.parse);
  const evidence = join(tmp, "recorded-check.json");
  const env = { WISP_CLAUDE_BIN: executable, JOURNEY_LOG: log, JOURNEY_CHECK: evidence, JOURNEY_NOTES: "1" };
  const studio = await daemon("studio", { env, relay });
  const builder = await daemon("builder", { env, relay });
  const runner = await daemon("runner", { env, relay });
  await pair(studio, builder);
  await pair(studio, runner);
  await pair(builder, runner);
  repo(join(builder.home, "payments"), { "rounding.txt": "Half-cent case identified\n" });
  const p = await page(studio, 1370, 842, "light", { serviceWorkers: "block" });
  const dialog = p.getByRole("dialog", { name: "New Manager" });
  const click = (name, root = p) => activate(button(root, name));
  async function create(name, host, personal) {
    await click("New Manager");
    if (personal) await click("Personal Manager", dialog);
    await field(dialog, "Manager name").fill(name);
    await field(dialog, "Machine").selectOption(host.info.node_id);
    if (!personal) {
      await click("Choose folder", dialog);
      await click("payments", dialog);
      await click("Use worktree", dialog);
    }
    await field(dialog, "Agent").selectOption("claude");
    await field(dialog, "Model").selectOption("sonnet");
    await shot(p, "new-" + name);
    await click("Create Manager", dialog);
    await dialog.waitFor({ state: "detached" });
    await field(p, "Message agent").waitFor();
    const s = (await host.call("sessions")).find((s) => s.title === name);
    assert(s);
    await p.waitForURL(new RegExp(s.session_id));
    assert.equal(s.model, "sonnet");
    return s;
  }
  await p.locator(".first-steps").waitFor();
  await shot(p, "first-launch");
  const atlas = await create("Atlas", studio, true);
  const setLimits = async () => {
    await click("Instructions & identity");
    const settings = p.getByRole("dialog", { name: "Instructions & identity" });
    await activate(settings.getByText("Delegation & resources", { exact: true }));
    return settings;
  };
  let limits = await setLimits();
  await field(limits, "Concurrent workers").selectOption("3");
  await field(limits, "Delegation depth").selectOption("3");
  await toggleCheck(limits.getByLabel("Limit machines", { exact: true }));
  for (const machine of ["studio", "builder", "runner"])
    await toggleCheck(limits.getByLabel(machine, { exact: true }));
  await shot(p, "delegation-limits");
  await click("Save Manager settings", limits);
  await until(async () =>
    Object.values((await studio.work({ op: "overview" })).addresses.managers).some(
      (m) => m.limits.workers === 3
    )
  );
  await click("Close", limits);
  const payments = await create("Payments", builder, false);
  const teamNotes = p.getByRole("dialog", { name: "Knowledge" });
  await click("Knowledge");
  await field(teamNotes, "Notes for").selectOption("project");
  await click("Add note", teamNotes);
  await field(teamNotes, "Note text").fill("Payments requires a second review for tax changes.");
  await click("Post note", teamNotes);
  await teamNotes
    .locator(".team-note")
    .getByText(/requires a second review/)
    .waitFor();
  await click("Close", teamNotes);
  await field(p, "Message agent").fill("Request a private briefing");
  await click("Send message");
  await until(() => trace().some((t) => t.private));
  assert.match(trace().find((t) => t.private).private, /reading across projects/);
  await p.getByText("Checked access.", { exact: true }).first().waitFor();
  await field(p, "Message agent").fill("Recall the policy");
  await click("Send message");
  await p
    .getByText(/Invoice totals are rounded once/)
    .first()
    .waitFor();
  builder.cli("access", "local", "--allow", "commands");
  const ws = Object.values((await builder.work({ op: "overview" })).checkouts).find(
    (w) => w.path === payments.workspace_path
  );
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
  }, "Waiting for the recorded checkout result");
  write(evidence, JSON.stringify({ checkout_id: ws.id, run_id: check.id }));
  await click("Home");
  // Collect simulated OS delivery on a background window without touching
  // browser permissions, system settings or installing a real subscription.
  // Install the stub before the first navigation. An immediate reload
  // interrupts the initial host requests in WebKit.
  const simulateNotifications = () => {
    window.captured = [];
    Object.defineProperty(document, "hasFocus", { value: () => false });
    window.Notification = class {
      static permission = "granted";
      constructor(title, options) {
        this.title = title;
        this.options = options;
        window.captured.push(this);
      }
      close() {}
    };
  };
  const alerts = await page(studio, 1080, 740, "dark", {
    serviceWorkers: "block",
    initScript: simulateNotifications,
  });
  await alerts.locator(".personal-dock textarea").last().waitFor();
  const ask = p.locator(".personal-dock textarea").last();
  await ask.fill("Check release readiness with Payments.");
  await click("Send message");
  await p.waitForURL(new RegExp(atlas.session_id));
  await p
    .getByText(/Payments is blocked\. Should we round half cents up or to even\?/)
    .first()
    .waitFor({ timeout: 25000 });
  // A delegated worker may log before its caller receives the response.
  // Check the actual assignment chain, independent of process scheduling.
  const records = trace().filter((item) => item.role);
  const roles = ["Release review", "Verify invoice totals", "Check half cents"];
  assert.deepEqual(records.map((item) => item.role).sort(), [...roles].sort());
  const jobs = roles.map((role) => records.find((item) => item.role === role));
  assert.equal(new Set(jobs.map((item) => item.id)).size, roles.length);
  assert.equal(jobs[0].parent, null);
  console.log("Assignments", jobs);
  assert.deepEqual(
    jobs.map((j) => j.passed),
    [2, 1, 0]
  );
  assert.deepEqual(
    jobs.map((j) => j.available),
    [3, 2, 1]
  );
  assert.equal(jobs[2].parent, jobs[1].id);
  assert.equal(jobs[1].parent, jobs[0].id);
  const all = await studio.call("sessions");
  assert.equal(all.length, 4);
  const leaf = (await builder.work({ op: "assignments" })).assignments.find((a) => a.id === jobs[2].id);
  assert.equal(leaf.worker.node, builder.info.node_id);
  assert.equal(leaf.limits.depth, 0);
  assert.equal(leaf.limits.machines.length, 3);
  const overview = p.locator(".manager-rail");
  const nested = overview.getByRole("button", { name: /Inspect Check half cents/ });
  await nested.waitFor();
  await shot(p, "manager-tree");
  const separator = p.getByRole("separator", { name: "Resize overview" });
  const before = await overview.boundingBox();
  await separator.press("ArrowLeft");
  assert.equal((await overview.boundingBox()).width, before.width + 20);
  await separator.press("ArrowRight");
  await click("Collapse Release review", overview);
  assert.equal(await nested.count(), 0);
  await click("Expand Release review", overview);
  const conversation = field(p, "Message agent");
  await conversation.fill("Ask again after the review");
  await activate(nested);
  const report = p.getByRole("dialog", { name: "Assignment report" });
  await button(report, "Open full workspace").waitFor();
  await shot(p, "nested-worker");
  assert.equal(trace().find((t) => t.note)?.note, builder.info.node_id);
  await activate(report.getByText("Assignment notes", { exact: true }));
  async function checkNotes(panel) {
    const note = panel.getByText("The half-cent rule is on hold.", { exact: true });
    const search = field(panel, "Search notes");
    await note.waitFor();
    await search.fill("unrelated");
    await panel.getByText("No matching notes.", { exact: true }).waitFor();
    await search.fill("half-cent");
    await note.waitFor();
    await note.evaluate((el) => el.scrollIntoView({ block: "center" }));
    const box = await search.boundingBox();
    const icon = await panel.locator(".note-search svg").boundingBox();
    assert(
      box &&
        box.height <= 48 &&
        icon &&
        icon.x >= box.x &&
        icon.x + icon.width <= box.x + box.width &&
        icon.y >= box.y &&
        icon.y + icon.height <= box.y + box.height,
      "Search icon must be inside the notes field."
    );
  }
  await checkNotes(report);
  await shot(p, "assignment-notes");
  await click("Close", report);
  assert.equal(await conversation.inputValue(), "Ask again after the review");
  await activate(nested);
  await click("Open full workspace", report);
  await p.waitForURL(new RegExp(leaf.worker.session_id));
  const trail = p.getByRole("navigation", { name: "Assignment path" });
  await button(trail, "Verify invoice totals").waitFor();
  await shot(p, "nested-workspace");
  await click("Atlas", trail);
  await p.waitForURL(new RegExp(atlas.session_id));
  assert.equal(await conversation.inputValue(), "Ask again after the review");
  await click("Close overview");
  await click("Manager overview");
  await click("Knowledge", overview);
  const knowledge = p.getByRole("dialog", { name: "Knowledge" });
  await button(knowledge, "Add note").waitFor();
  assert.equal(await field(knowledge, "Notes for").inputValue(), "agent");
  await click("Add note", knowledge);
  const memo = "Roll out rounding changes after a second review.";
  await field(knowledge, "Note text").fill(memo);
  await click("Post note", knowledge);
  await knowledge.getByText(memo, { exact: true }).waitFor();
  await click("Close", knowledge);
  await click("New conversation", overview);
  const restart = p.getByRole("dialog", { name: "New conversation" });
  await click("Start new conversation", restart);
  await restart.waitFor({ state: "detached" });
  const state = await studio.work({ op: "overview" });
  const identity = state.addresses.leads.personal;
  const successor = state.addresses.inboxes[identity];
  assert.notEqual(successor, atlas.session_id);
  assert.equal(identity, state.addresses.bindings[atlas.session_id]);
  assert.equal(identity, state.addresses.bindings[successor]);
  await p.waitForURL(new RegExp(successor));
  await nested.waitFor();
  assert.equal(await conversation.inputValue(), "");
  await click("Knowledge", overview);
  await knowledge.getByText(memo, { exact: true }).waitFor();
  await click("Close", knowledge);
  const current = (await studio.call("sessions")).find((s) => s.session_id === successor);
  assert(state.tasks[current.thread_id].summary.includes(atlas.session_id));
  assert.equal(state.addresses.managers[identity].limits.workers, 3);
  await conversation.fill("Brief me on all projects");
  await click("Send message");
  const brief = await until(() => trace().find((t) => t.brief)?.brief);
  assert.equal(brief.partial, false, JSON.stringify(brief.unavailable));
  assert.deepEqual(brief.hosts.sort(), ["builder", "runner", "studio"]);
  assert.deepEqual(brief.managers.sort(), ["Atlas", "Payments"]);
  assert.equal(brief.reports.filter((row) => row[1] === "open").length, 1);
  assert.equal(brief.reports.find((row) => row[1] === "open")[0], leaf.id);
  assert.equal(brief.reports.filter((row) => row[1] === "forwarded").length, 2);
  assert.equal(brief.knowledge.length, 1);
  assert.match(brief.knowledge[0].excerpt, /tax changes/);
  assert(brief.identity.notes.recent.some((n) => n.excerpt === memo));
  assert(brief.identity.earlier_assignments.some((a) => a.id === jobs[0].id));
  assert(brief.handoff.includes(atlas.session_id));
  assert.equal(brief.limits.depth, 3);
  console.log("Global briefing, scoped notes, read-only policy and inherited limits passed");
  console.log("Resizing, tree, inspection, breadcrumbs, draft and identity continuity passed");
  await alerts.waitForFunction(() => window.captured.some((n) => n.options.data.assignment_id));
  const deliveries = await alerts.evaluate(() => window.captured.map((n) => n.options));
  assert.deepEqual(
    deliveries.filter((m) => m.data.assignment_id).map((m) => m.data.assignment_id),
    [leaf.id]
  );
  assert(!JSON.stringify(deliveries).includes("round half cents"));
  await alerts.evaluate(() => window.captured.find((n) => n.options.data.assignment_id).onclick());
  await alerts.waitForURL(new RegExp("assignment=" + leaf.id));
  await alerts.getByRole("dialog", { name: "Assignment report" }).waitFor();
  console.log("Escalation delivered once with an actionable ID and private body");
  await click("Home");
  const choice = "Round half cents to even.";
  await button(p, choice).waitFor({ timeout: 20000 });
  assert.equal(await p.locator('[data-kind="report"]').count(), 1);
  await shot(p, "home-decision");
  const phone = direct
    ? await pairPhone(lab, studio, builder, direct.url, runner)
    : await page(studio, 390, 844, "dark");
  await button(phone, choice).waitFor({ timeout: 16000 });
  await noOverflow(phone);
  await shot(phone, "phone-home");
  // Three taps from Home, even after the originating Manager changed conversations.
  const shortcuts = phone.getByRole("navigation", { name: "Open a Manager" });
  await button(shortcuts, "Atlas").tap();
  await phone.waitForURL(new RegExp(successor));
  await button(phone, "Manager overview").tap();
  const tree = phone.getByRole("dialog", { name: "Manager overview" });
  const target = tree.getByRole("button", { name: /Inspect Check half cents/ });
  await target.waitFor();
  await noOverflow(phone);
  await shot(phone, "phone-nested-tree");
  await target.tap();
  const detail = phone.getByRole("dialog", { name: "Assignment report" });
  await button(detail, "Open full workspace").waitFor();
  await phone.waitForURL(new RegExp("assignment=" + leaf.id));
  await shot(phone, "phone-nested-report");
  await detail.getByText("Assignment notes", { exact: true }).tap();
  await checkNotes(detail);
  await noOverflow(phone);
  await shot(phone, "phone-assignment-notes");
  await button(detail, "Open full workspace").tap();
  await phone.waitForURL(new RegExp(leaf.worker.session_id));
  const path = phone.getByRole("navigation", { name: "Assignment path" });
  for (const name of ["Atlas", "Release review", "Verify invoice totals", "Check half cents"])
    await button(path, name).waitFor();
  await noOverflow(phone);
  const anchor = button(path, "Atlas");
  assert(await anchor.evaluate((b) => b.clientWidth >= b.scrollWidth), "The requester must remain readable");
  assert(await path.evaluate((nav) => nav.scrollWidth <= nav.clientWidth + 1), "The three levels should fit");
  await shot(phone, "phone-nested-worker");
  await button(phone, "Back to tasks").tap();
  await button(phone.locator(".tab-bar"), "Inbox").tap();
  console.log("Three taps to the nested worker report after handoff. Reading kept the decision open.");
  await phone.getByRole("heading", { name: "Inbox" }).waitFor();
  await shot(phone, "phone-inbox");
  await button(phone, choice).tap();
  await until(() => trace().some((t) => t.answer), "No reply");
  assert.deepEqual(
    trace().filter((t) => t.answer),
    [{ answer: choice, session: leaf.worker.session_id }]
  );
  await button(p, choice).waitFor({ state: "detached", timeout: 20000 });
  await button(phone, choice).waitFor({ state: "detached" });
  const history = await builder.work({ op: "assignments" });
  assert(history.decisions[leaf.id].resolved);
  assert(history.assignments.find((a) => a.id === leaf.id).report.summary.includes("half cents"));
  console.log("One reply, accepted by original worker and synchronized");
  await ask.fill("Review release notes");
  await click("Send message");
  const ready = phone.getByRole("region", { name: "Ready for review" });
  await ready.getByText("Three rounding examples match the policy.").waitFor({ timeout: 20000 });
  await click("Home");
  const desktopReview = p.getByRole("region", { name: "Ready for review" });
  await desktopReview.getByText("Three rounding examples match the policy.").waitFor();
  await activate(desktopReview.getByRole("button").last());
  const resultRow = (await builder.work({ op: "assignments" })).assignments.find(
    (a) => a.role === "Release notes"
  );
  assert(resultRow && resultRow.report.phase === "completed");
  await p.waitForURL(new RegExp("assignment=" + resultRow.id));
  await p.reload();
  await button(report, "Mark reviewed").waitFor();
  assert.equal((await builder.work({ op: "assignments" })).decisions[resultRow.id], undefined);
  await shot(p, "review-report");
  const stamp = Date.now();
  await click("Mark reviewed", report);
  await ready.waitFor({ state: "detached", timeout: 5000 });
  console.log("Cross-device mark reviewed (ms)", Date.now() - stamp);
  await assert.rejects(
    builder.work({
      op: "decision",
      assignment_id: resultRow.id,
      version: resultRow.report.version,
      expected: 0,
      action: "resolve",
    }),
    /updated this decision/
  );
  await click("Reopen review", report);
  await ready.waitFor({ timeout: 5000 });
  await click("Assign follow-up", report);
  const redirect = p.getByRole("dialog", { name: "Direct work" });
  await field(redirect, "Recipient").selectOption("worker");
  assert.match(await field(redirect, "Assignment objective").inputValue(), /Three rounding examples/);
  await click("Close", redirect);
  await ready.getByRole("button").last().tap();
  await button(phone, "Mark reviewed").tap();
  await desktopReview.waitFor({ state: "detached", timeout: 5000 });
  await click("Automations");
  const auto = p.getByRole("dialog", { name: "Automations" });
  await click("Manage follow-ups", auto);
  await click("Add follow-up", auto);
  const text = "Check the release in one hour";
  await field(auto, "Follow-up instructions").fill(text);
  await click("Set follow-up", auto);
  await button(auto, "Cancel follow-up").waitFor();
  await click("All automations", auto);
  await activate(auto.getByRole("button").filter({ hasText: text }).first());
  await click("Cancel follow-up", auto);
  await auto.getByText("Cancelled", { exact: true }).waitFor();
  await click("Close", auto);
  await click("Machines");
  await activate(p.locator(".w-profile").filter({ hasText: "runner" }));
  const profile = p.getByRole("dialog", { name: /Machine · @runner/ });
  await field(profile, "Machine name").fill("Review host");
  await field(profile, "Group", { exact: true }).fill("Office");
  await click("Save profile", profile);
  await profile.getByText("Saved", { exact: true }).waitFor();
  await click("Close", profile);
  await click("Machines");
  await p.getByText("Office", { exact: true }).waitFor();
  await p.locator(".w-profile").filter({ hasText: "Review host" }).waitFor();
  assert.equal((await runner.work({ op: "overview" })).profile.display_name, "Review host");
  await shot(p, "machine-list");
  console.log("Follow-up, cancellation and machine organization passed");
  await click("Close", p.getByRole("dialog", { name: "Machines" }));
  await activate(p.locator(".coordinator-line .lead-link").first());
  limits = await setLimits();
  await field(limits, "Delegation depth").selectOption("1");
  await toggleCheck(limits.getByLabel("Review host", { exact: true }), false);
  await toggleCheck(limits.getByLabel("Require approved environments for new workers", { exact: true }));
  await click("Save Manager settings", limits);
  await until(
    async () => (await studio.work({ op: "overview" })).addresses.managers[identity].limits.depth === 1
  );
  await click("Close", limits);
  await conversation.fill("Try restricted work");
  await click("Send message");
  const denied = await until(() => trace().find((t) => t.failures)?.failures);
  assert.equal(denied.length, 4);
  assert.match(denied[0], /wisp_delegate/);
  assert.match(denied[1], /machine/);
  assert.match(denied[2], /depth|environment/);
  assert.match(denied[3], /environment/);
  assert.equal((await studio.call("sessions")).length, 6);
  console.log("Untracked launch and non-allowlisted assignments blocked");

  if (!direct) {
    await runner.stop();
    await until(
      async () =>
        (await studio.call("peers")).some((h) => h.endpoint_id === runner.info.node_id && !h.online),
      "The stopped host should be marked offline",
      25000
    );
    await click("Home");
    await p
      .locator(".home-content .coverage-note")
      .filter({ hasText: /runner · offline/ })
      .waitFor();
    await button(p, "2 of 3 online").waitFor();
    await ask.fill("Brief me on all projects with one host offline");
    await click("Send message");
    const partial = await until(() => trace().filter((t) => t.brief)[1]?.brief);
    assert.equal(partial.partial, true);
    assert.equal(partial.unavailable.length, 1);
    assert.equal(partial.unavailable[0].node, runner.info.node_id);
    assert.equal(partial.unavailable[0].unavailable, "offline");
    assert.deepEqual(partial.managers.sort(), ["Atlas", "Payments"]);
    await shot(p, "partial-briefing");
    console.log("Briefing identifies the offline host and keeps available projects");
  }
}
