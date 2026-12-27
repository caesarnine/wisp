// Only provisioning and read-only assertions use system/host APIs. Every
// action from the first prompt through both test PRs uses the phone UI.
const { showTasks, runLab, assert, until, button, field, noOverflow, delay, fs, join } = require("./lab.cjs");
const { provision } = require("./billing-fixture.cjs");

const temporary = !!(process.env.WISP_DIRECT && process.env.WISP_TEMPORARY);
const { startDirect, pairPhone } = require("./direct-server.cjs");

runLab("billing", async (lab) => {
  const direct = process.env.WISP_DIRECT && (await startDirect(lab));
  try {
    const fixture = await provision(lab, direct?.relay);
    const showcase = !!process.env.WISP_SHOWCASE && !direct;
    const theme = showcase && process.env.WISP_SHOWCASE === "dark" ? "dark" : "light";
    const p = direct
      ? await pairPhone(lab, fixture.studio, fixture.staging, direct.url)
      : await lab.page(fixture.studio, 390, 844, theme, showcase ? { deviceScaleFactor: 2 } : {});
    await walk(lab, fixture, p);
    if (showcase) await require("./showcase.cjs").captureShowcase(lab, fixture);
  } finally {
    direct?.close();
  }
});

async function walk({ page, shot, git, tmp }, { studio, staging, repos, screenshot, pull }, p) {
  const [api, web] = repos;
  p.setDefaultTimeout(11500);
  const title = "Add subscription billing";
  const dialog = p.getByRole("dialog");
  const overview = p.locator(".w-task-panel");
  const changes = p.getByRole("region", { name: "Changes", exact: true });
  const conversation = field(p, "Message agent");
  const actions = {};
  let step;
  function count() {
    actions[step]++;
  }
  function begin(name) {
    if (step) console.log(step + " · " + actions[step] + " interactions");
    step = name;
    actions[step] = 0;
  }
  const touch = (loc) => {
    count();
    return loc.first().tap();
  };
  const tap = (name, scope = p) => touch(button(scope, name));
  const dt = (name) => tap(name, dialog);
  const ct = (name) => tap(name, changes);
  const fill = (name, text, scope = p) => {
    count();
    return field(scope, name).fill(text);
  };
  const capture = async (name) => {
    await noOverflow(p);
    await shot(p, name);
  };
  const idle = async (host, name) =>
    until(
      async () =>
        (await host.call("sessions")).find(
          (s) => s.owner_node === host.info.node_id && s.title === name && s.state === "idle"
        ),
      "Agent did not finish on " + host.info.node_name + " · " + name,
      20000
    );
  const view = (host) => host.work({ op: "overview" });
  const show = async (re) => p.getByText(re).first().waitFor({ timeout: 16000 });
  const switchTo = async (name) => {
    await tap("Switch agent");
    await touch(dialog.locator(".w-work-row strong").filter({ hasText: name }));
  };
  const ask = async (text) => {
    await fill("Message agent", text);
    await tap("Send message");
  };
  const add = async (w) => {
    await tap("Add workspace");
    await dt(w.name);
    await dt("Use worktree");
    await fill("Agent name", w.job, dialog);
    await dt("Start agent");
    await dialog.waitFor({ state: "detached" });
    await until(async () =>
      p.url().includes((await studio.call("sessions")).find((s) => s.title === w.job)?.session_id)
    );
  };
  const back = () => tap("Back to conversation");
  const working = field(p, "Working checkout");
  const pick = async (w) => {
    if ((await working.inputValue()) !== w.id) {
      const options = working.locator("option");
      const names = await options.allTextContents();
      const target = names.find((s) => s.includes("staging") && s.includes(w.name));
      assert(target, "Missing target in " + names.join(", "));
      count();
      await working.selectOption({ label: target });
    }
    assert.equal(await working.inputValue(), w.id);
  };
  const sendWork = async (w) => {
    await tap("Hand off work");
    await dt("Send current changes");
    await dt("Browse");
    await dt(w.name);
    await dt("Use this checkout");
    await fill("Agent name", w.reviewer, dialog);
    await fill("Context and instructions", "Review the " + w.name + " change. Wait for tests.", dialog);
    await dt("Review handoff");
    await button(dialog, "Start agent").waitFor();
    assert.match(await dialog.innerText(), /1 excluded/);
    await capture("04-send-" + w.name);
    await dt("Start agent");
    await dt("Open agent");
    const s = await idle(staging, w.reviewer);
    w.session = s;
    w.id = Object.values((await view(staging)).checkouts).find((c) => c.path === s.workspace_path).id;
    w.path = s.workspace_path;
    assert(!fs.existsSync(join(w.path, "private.txt")));
    assert.equal(git(w.destination, "status", "--porcelain"), "");
    assert.deepEqual(git(w.path, "diff", "--name-only").split("\n"), w.stage);
  };
  begin("1 · Plan with image");
  await showTasks(p);
  await tap("New task");
  const settings = button(p, "Agent settings");
  await settings.filter({ hasText: /claude/i }).waitFor();
  if (!(await settings.innerText()).includes("studio")) {
    await tap("Agent settings");
    count();
    await field(p, "Machine").selectOption({ label: "studio" });
    await tap("Agent settings");
  }
  await fill("Objective", title + "\nPlan the API and pricing page changes from this screenshot.");
  const picker = p.waitForEvent("filechooser");
  await tap("Attach image or file");
  count();
  await (await picker).setFiles(screenshot);
  await p.locator(".draft-files").waitFor();
  await capture("01-prompt");
  await tap("Send objective");
  const root = await idle(studio, title);
  await show("The screenshot shows");
  const initial = await view(studio);
  assert.equal(initial.tasks[root.thread_id].project, "");
  assert.deepEqual(initial.scratch, [root.session_id]);
  assert.equal(Object.keys(initial.checkouts).length, 0);
  assert.equal(root.driver, "claude");
  await capture("01-plan");

  begin("2 · Attach API, edit, delegate");
  await add(api);
  await tap("Files");
  await touch(p.locator(".file-results").getByText("plan.json", { exact: true }));
  await tap("Edit");
  await fill("Edit file", '{"id":"team","monthly_cents":1900}\n');
  await tap("Review edit");
  await capture("02-plan-edit");
  await tap("Save file");
  await button(p, "Reference").waitFor();
  await tap("Reference");
  await until(async () => (await conversation.inputValue()).includes("plan.json:"));
  await ask("Implement the backend subscription endpoint using " + (await conversation.inputValue()));
  api.source = await idle(studio, api.job);
  assert(fs.readFileSync(join(api.source.workspace_path, "billing.py"), "utf8").includes("monthly_cents"));
  const draft = "Add a trial period in a later change.";
  await fill("Message agent", draft);

  begin("3 · Add frontend, steer, answer, restore draft");
  await add(web);
  await ask("Build the pricing page for the Team plan.");
  await show(/wiring up the Team price/);
  await fill("Message agent", "Show monthly prices only.");
  await tap("Steer");
  await tap("Send message");
  await p.locator("[data-attention=blocked]").first().waitFor();
  await touch(p.locator("[data-attention=blocked]"));
  await touch(dialog.locator(".w-work-row"));
  await touch(dialog.getByText("Subscribe", { exact: true }));
  await capture("03-question");
  await dt("Submit answers");
  web.source = await idle(studio, web.job);
  await switchTo(api.job);
  await until(async () => (await conversation.inputValue()) === draft, "Lost the API draft");
  await capture("03-agents");

  begin("4 · Send selected patches");
  await sendWork(api);
  assert.equal(git(web.destination, "status", "--porcelain"), "");
  assert.equal(Object.keys((await view(staging)).checkouts).length, 1);
  await switchTo(web.job);
  await sendWork(web);
  for (const w of repos) assert.equal(w.session.thread_id, root.thread_id);
  assert((await studio.call("sessions")).every((s) => s.thread_id === root.thread_id));
  await tap("Overview");
  await overview.getByText(/Workspaces · 4/).waitFor();
  await capture("04-overview");
  await back();

  const result = (label) =>
    changes.locator(".check-details").getByText(label, { exact: true }).first().waitFor({ timeout: 16000 });
  const history = async (w) =>
    (await staging.work({ op: "git", checkout_id: w.id, command: { action: "summary" } })).validation.items;
  const leave = () => ct("Review changes");
  const check = async (text) => {
    await ct("Run check");
    await fill("Check command", text);
  };
  const run = () => ct("Run on staging");
  const row = (scope, name) => scope.getByRole("button", { name }).first();
  const refresh = () => ct("Refresh changes");
  begin("5 · Host check across suspension");
  await tap("Changes");
  await pick(api);
  await check(
    "echo 'Testing monthly billing'; printf x >> runs; sleep 3; python3 test.py > report.log && cat report.log"
  );
  await touch(changes.getByText("Save command or collect a file", { exact: true }));
  await fill("Artifact path", "report.log");
  await ct("Save command");
  await run();
  await changes.getByText("Testing monthly billing", { exact: true }).waitFor();
  await capture("05-running");
  // Lifecycle freeze is a Chromium debugging API. WebKit gets the same
  // offline/reload check without claiming to suspend a physical device.
  const cdp = process.env.WISP_ENGINE === "webkit" ? null : await p.context().newCDPSession(p);
  await p.context().setOffline(true);
  await cdp?.send("Page.setWebLifecycleState", { state: "frozen" });
  await until(
    async () => (await history(api))[0]?.status === "passed",
    "Host check did not finish while phone offline"
  );
  await cdp?.send("Page.setWebLifecycleState", { state: "active" });
  await p.context().setOffline(false);
  // A RAM-only identity intentionally expires on reload. Its separate
  // re-pair + shell takeover path is exercised by direct.cjs.
  if (!temporary) await p.reload();
  await result("Passed");
  await changes.getByText("report.log", { exact: true }).waitFor();
  await changes.locator(".run-output").filter({ hasText: "monthly_cents" }).waitFor();
  assert.equal(fs.readFileSync(join(api.path, "runs"), "utf8"), "x");
  assert.equal((await history(api)).length, 1);
  await capture("05-restored");
  await leave();

  begin("6 · Failure, fix, line review and rerun");
  await pick(web);
  await check("node test.cjs");
  await run();
  await result("Failed");
  await changes.getByText(/Expected \$19 \/ month/).waitFor();
  await capture("06-log");
  await tap("Overview");
  const taskRows = overview.locator(".task-changes");
  await row(taskRows, /Test Passed/).waitFor();
  await row(taskRows, /Test Failed/).waitFor();
  const rollup = taskRows.locator(".validation-summary");
  await rollup.getByText(/1 failed · 1 passed/).waitFor();
  await rollup.scrollIntoViewIfNeeded();
  await delay(400);
  await rollup.getByText(/1 failed · 1 passed/).waitFor();
  await capture("06-both");
  await touch(row(rollup, /Test · web-app · staging/));
  await result("Failed");
  assert.equal(await field(p, "Receiving agent").inputValue(), web.session.session_id);
  await ct("Draft failure report");
  await until(async () => (await conversation.inputValue()).includes("Expected $19 / month"));
  assert((await conversation.inputValue()).includes(web.path));
  assert(p.url().includes(web.session.session_id));
  await tap("Send message");
  await show(/Fixed the unit conversion/);
  const context = p.locator(".prompt-context").last();
  await context.waitFor();
  assert((await context.textContent()).includes(web.path));
  assert.equal(await context.getAttribute("open"), null);
  await capture("06-report");
  await tap("Changes");
  await pick(web);
  await leave();
  await ct("Review pricing.cjs");
  await ct("Comment on new line 2");
  await fill("Line comment", "Use a named constant for cents per dollar.");
  await capture("06-line");
  await ct("Add note");
  await ct("Notes · 1");
  await ct("Prepare feedback");
  await until(async () => (await conversation.inputValue()).includes("pricing.cjs:2"));
  await tap("Send message");
  await show(/Named the conversion factor/);
  await tap("Changes");
  await pick(web);
  if (await button(changes, "Back to changes").count()) await ct("Back to changes");
  await touch(row(changes, /Test Stale/));
  await result("Stale · was failed");
  await ct("Rerun on staging");
  await result("Passed");
  await changes.locator(".run-output").filter({ hasText: "Team price matches" }).waitFor();
  await leave();

  begin("7 · Integration and selective staleness");
  await pick(api);
  await check('response=$(python3 test.py) && node "$WISP_INPUT_2/test.cjs" "$response"');
  await touch(changes.getByRole("checkbox", { name: /web-app/ }));
  await capture("07-integration");
  await run();
  await result("Passed");
  assert.equal((await history(api))[0].inputs.length, 2);
  await tap("Files");
  await pick(web);
  const pricing = p.locator(".file-results").getByText("pricing.cjs", { exact: true });
  await touch(pricing.first());
  await tap("Edit");
  const old = await field(p, "Edit file").inputValue();
  assert(old.includes("centsPerDollar"));
  await fill(
    "Edit file",
    old.replace("const centsPerDollar", "// Keep amounts in integer cents until display.\n  const centsPerDollar")
  );
  await tap("Review edit");
  await tap("Save file");
  await button(p, "Reference").waitFor();
  await tap("Overview");
  await row(taskRows, /Integration.*Stale/).waitFor();
  await row(taskRows, /^Test Passed/).waitFor();
  await row(taskRows, /^Test Stale/).waitFor();
  await row(rollup, /Stale · Integration · Test · payments-api \+ web-app · staging/).waitFor();
  await taskRows.scrollIntoViewIfNeeded();
  await capture("07-stale");
  const rerunAffected = async (count) => {
    await tap("Rerun affected checks");
    await button(dialog, "Run " + count + " checks").waitFor();
    assert.equal(await dialog.getByRole("checkbox").count(), count);
    assert((await dialog.innerText()).includes("$WISP_INPUT_2"));
    await capture("rerun-" + count);
    await dt("Run " + count + " checks");
    await dialog.waitFor({ state: "hidden" });
    await until(
      async () => (await taskRows.getByText("Passed", { exact: true }).count()) === 3,
      "Checks did not finish",
      18000
    );
  };
  await rerunAffected(2);
  await tap("Changes");
  if (await button(changes, "Review changes").count()) await leave();
  assert.equal((await history(api)).filter((r) => r.inputs.length === 1).length, 1);
  assert.equal((await history(api)).filter((r) => r.inputs.length === 2).length, 2);
  assert.equal((await history(web)).length, 3);

  begin("8 · Branch, stage, commit, push and PR twice");
  for (const w of repos) {
    await pick(w);
    await ct("Detached");
    assert.equal(await button(changes, "Create branch").getAttribute("aria-pressed"), "true");
    await fill("New branch", "subscription-billing");
    await ct("Create and switch");
    await button(changes, "subscription-billing").waitFor();
    for (const path of w.stage) {
      await ct("Stage " + path);
      await button(changes, "Unstage " + path).waitFor();
    }
    await ct("Commit…");
    await fill("Commit message", w.title);
  }
  for (const w of repos) {
    await pick(w);
    for (const file of w.stage) await button(changes, "Unstage " + file).waitFor();
    await ct("Commit…");
    await until(async () => (await field(p, "Commit message").inputValue()) === w.title, "Lost commit draft");
    await capture("08-commit-" + w.name);
    await ct("Commit staged files");
    await changes.getByText("Working tree clean").first().waitFor();
    assert.equal(git(w.path, "log", "-1", "--format=%s"), w.title);
    assert.deepEqual(git(w.path, "diff", "--name-only", "HEAD~1", "HEAD").split("\n"), w.stage);
    await ct("Push");
    await ct("Push to origin/subscription-billing");
    await button(changes, "Open PR").waitFor();
    assert.equal(git(w.remote, "rev-parse", "subscription-billing"), git(w.path, "rev-parse", "HEAD"));
    await ct("Open PR");
    assert.equal(await field(p, "Base branch").inputValue(), "main");
    await until(async () => (await field(p, "PR title").inputValue()) === w.title, "Incorrect commit suggestion");
    assert.deepEqual(
      (await changes.locator(".publish-review li code").allTextContents()).sort(),
      [...w.stage].sort()
    );
    await fill("Description", "Part of " + title + ". Verified the Team plan at $19 per month.");
    await capture("08-pr-" + w.name);
    await ct("Create pull request");
    await changes
      .getByText("#1 " + w.title, { exact: true })
      .first()
      .waitFor();
    await ct("Check PR and CI");
    await changes
      .locator(".pull-row")
      .getByText(/Hosted CI · 1 passed/)
      .waitFor();
    assert.match(await changes.locator(".pull-row").textContent(), /Unit tests/);
    assert.equal(pull(w.remote).headRefOid, git(w.path, "rev-parse", "HEAD"));
    assert(pull(w.remote).body.includes(title));
    await capture("08-pushed-" + w.name);
  }

  // A new commit is a different input revision. Re-run the three affected
  // checks from the task summary before considering the tested PRs ready.
  begin("Recheck committed revisions");
  await tap("Overview");
  await rerunAffected(3);
  await until(async () => (await taskRows.getByText("Passed", { exact: true }).count()) === 3);
  await overview.getByText("Pull requests · 2", { exact: true }).scrollIntoViewIfNeeded();
  await capture("08-pulls");
  assert.equal(await overview.locator(".pull-row").count(), 2);
  console.log(step + " · " + actions[step] + " interactions");
  if (process.env.WISP_SHOTS)
    fs.writeFileSync(join(process.env.WISP_SHOTS, "billing-counts.json"), JSON.stringify(actions, null, 2));
  assert.equal(new Set((await studio.call("sessions")).map((s) => s.thread_id)).size, 1);
  assert.equal((await view(studio)).tasks[root.thread_id].project, "");
  assert(fs.readFileSync(join(tmp, "agent-actions"), "utf8").includes('"image":true'));
  await back();

  const desktop = await page(studio, 1440, 930, "dark");
  // Include keyboard-only desktop continuation, as well as mouse navigation.
  const activate = (locator) => (process.env.WISP_KEYBOARD ? locator.press("Enter") : locator.click());
  await activate(desktop.locator(".task-link").filter({ hasText: title }).first());
  await activate(button(desktop, "Overview").first());
  const summary = desktop.locator(".w-task-panel");
  await summary.getByText("Agents · 5", { exact: false }).first().waitFor();
  await summary.getByText(/Workspaces · 4/).waitFor();
  await summary.getByText("Pull requests · 2", { exact: true }).waitFor();
  assert.equal(await summary.locator(".pull-row").count(), 2);
  await until(async () => (await summary.getByText("Passed", { exact: true }).count()) === 3);
  await summary.getByText("Pull requests · 2", { exact: true }).scrollIntoViewIfNeeded();
  assert(desktop.url().includes(root.thread_id));
  await shot(desktop, "09-desktop");
  await activate(desktop.locator(".w-agents button").filter({ hasText: api.job }));
  await until(async () => (await field(desktop, "Message agent").inputValue()) === draft);
  await activate(desktop.locator(".w-agents button").filter({ hasText: web.reviewer }));
  await desktop
    .getByText(/Named the conversion factor/)
    .first()
    .waitFor();
  await desktop
    .getByRole("button", { name: /commands passed/ })
    .first()
    .waitFor();
  await activate(button(summary, "Open files in web-app on staging"));
  await activate(desktop.locator(".file-results .file-path").filter({ hasText: "pricing.cjs" }).first());
  await desktop
    .locator(".code-lines")
    .getByText(/integer cents until display/)
    .first()
    .waitFor();
  await shot(desktop, "09-review");
  await field(desktop, "Message agent").fill("Please confirm the final price.");
  await switchTo(web.reviewer);
  await until(
    async () => (await conversation.inputValue()) === "Please confirm the final price.",
    "Missing desktop draft",
    20000
  );
  await tap("Send message");
  await show(/Ready to review/);
  await until(
    async () => (await field(desktop, "Message agent").inputValue()) === "",
    "Desktop draft did not reconcile",
    20000
  );
  await noOverflow(desktop);
  await capture("09-return");
  console.log("Phone → two hosts, 4 checkouts, 5 agents, 3 current checks and 2 mock PRs → desktop → phone.");
}
