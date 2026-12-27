const {
  showTasks,
  runLab,
  assert,
  until,
  button,
  field,
  noOverflow,
  delay,
  fs,
  join,
  freePort,
} = require("./lab.cjs");

runLab("checks", async ({ daemon, tmp, repo, write, page, shot }) => {
  const files = (v) => ({ plan: v + "\n", ".gitignore": "report.log\nruns\n" });
  const api = repo(join(tmp, "studio/api"), files(5));
  const web = repo(join(tmp, "studio/frontend"), files(0));
  const host = await daemon("studio");
  host.cli("access", "local", "--allow", "commands");
  const session = await host.create({ title: "Add subscription billing", workspace: { path: api } });
  await host.create({
    title: "Pricing view",
    workspace: { path: web },
    thread_id: session.thread_id,
    parent_session_id: session.session_id,
  });
  const ids = Object.values((await host.work({ op: "overview" })).checkouts);
  const id = (dir) => ids.find((w) => w.path === dir).id;
  const phone = await page(host, 375, 740, "dark");
  await showTasks(phone);
  const region = phone.getByRole("region", { name: "Changes", exact: true });
  const tap = (name) => button(region, name).first().tap();
  const pick = (dir) => field(phone, "Working checkout").selectOption(id(dir));
  const command = field(phone, "Check command");
  const result = (label) =>
    region.locator(".check-details").getByText(label, { exact: true }).first().waitFor({ timeout: 12000 });
  const tests = (dir) => host.work({ op: "git", checkout_id: id(dir), command: { action: "summary" } });
  const launch = async (text) => {
    await tap("Run check");
    await command.fill(text);
    await tap("Run on studio");
  };
  const back = async () => {
    await tap("Back to checks");
    await tap("Back to changes");
  };
  await phone.locator(".task-link").filter({ hasText: session.title }).first().tap();
  await button(phone, "Changes").first().tap();
  await tap("Run check");
  const apiCmd =
    "printf 'Running tests\\n'; printf x >> runs; sleep 3; grep 5 plan > report.log && echo 'API passed'";
  await command.fill(apiCmd);
  await phone.getByText("Save command or collect a file", { exact: true }).tap();
  await field(phone, "Artifact path").fill("report.log");
  await tap("Save command");
  await tap("Run on studio");
  await region.getByText("Running tests", { exact: true }).waitFor();
  await shot(phone, "live");
  const cdp = await phone.context().newCDPSession(phone);
  await phone.context().setOffline(true);
  await cdp.send("Page.setWebLifecycleState", { state: "frozen" });
  await until(async () => (await tests(api)).validation.items[0]?.status === "passed");
  await cdp.send("Page.setWebLifecycleState", { state: "active" });
  await phone.context().setOffline(false);
  await phone.reload();
  await result("Passed");
  assert.equal(fs.readFileSync(join(api, "runs"), "utf8"), "x");
  await region.locator(".run-output").filter({ hasText: "API passed" }).waitFor();
  await region.getByText("report.log", { exact: true }).waitFor();
  await shot(phone, "resumed");
  await back();
  await pick(web);
  await launch("grep -q 5 plan || { echo 'Frontend shows the wrong price' >&2; exit 3; }");
  await result("Failed");
  await region.getByText("Frontend shows the wrong price", { exact: true }).waitFor();
  await shot(phone, "failure");
  const notices = (await host.work({ op: "overview" })).issues;
  assert.equal(notices.length, 1);
  assert.equal(notices[0].checkout_id, id(web));
  assert(!JSON.stringify(notices).includes("wrong price"));
  await host.create({ title: "Other research", workspace: { path: "" } });
  const attention = await page(host, 1260, 830);
  await attention.locator(".task-link").filter({ hasText: "Other research" }).first().click();
  const search = field(attention, "Search tasks");
  await search.fill("api");
  await attention.getByRole("button", { name: /Needs attention · 0 of 1/ }).waitFor();
  await search.fill("frontend failed");
  await attention.getByRole("button", { name: /Needs attention · 1 of 1/ }).waitFor();
  await search.blur();
  await attention.keyboard.press("!");
  await attention.locator(".run-output").filter({ hasText: "Frontend shows the wrong price" }).waitFor();
  assert.equal(await field(attention, "Working checkout").inputValue(), id(web));
  await shot(attention, "global-failure");
  await attention.close();
  await tap("Draft failure report");
  await region.waitFor({ state: "detached" });
  const feedback = await field(phone, "Message agent").inputValue();
  assert(feedback.includes(web) && feedback.includes("exit 3") && feedback.includes("wrong price"));
  await button(phone, "Overview").first().tap();
  await phone
    .getByRole("button", { name: /Test Passed/ })
    .first()
    .waitFor();
  await phone
    .getByRole("button", { name: /Test Failed/ })
    .first()
    .scrollIntoViewIfNeeded();
  await shot(phone, "both");
  await phone
    .getByRole("button", { name: /Test Failed/ })
    .first()
    .tap();
  write(join(web, "plan"), "5\n");
  await tap("Refresh checks");
  await result("Stale · was failed");
  await tap("Rerun on studio");
  await result("Passed");
  await until(async () => !(await host.work({ op: "overview" })).issues.length);
  await back();
  await pick(api);
  await tap("Run check");
  assert.equal(await command.inputValue(), apiCmd);
  await command.fill('cmp plan "$WISP_INPUT_2/plan" && echo "Both match"');
  await region.getByRole("checkbox", { name: /frontend/ }).check();
  await shot(phone, "integration");
  await tap("Run on studio");
  await result("Passed");
  await region.getByText("Both match", { exact: true }).waitFor();
  write(join(web, "plan"), "5\n\n");
  await tap("Refresh checks");
  await result("Stale · was passed");
  await shot(phone, "stale");
  await back();
  await region
    .getByRole("button", { name: /Test Passed/ })
    .first()
    .waitFor();
  const desktop = await page(host, 1366, 825);
  await desktop.locator(".task-link").filter({ hasText: session.title }).first().click();
  await button(desktop, "Overview").first().click();
  await desktop.locator(".task-changes").getByText("Stale · was passed", { exact: true }).first().waitFor();
  await desktop.locator(".task-changes").getByText("Passed", { exact: true }).first().waitFor();
  await desktop.locator(".task-changes").scrollIntoViewIfNeeded();
  await shot(desktop, "desktop");
  // A secondary overview is a verification boundary even when the
  // selected Files tab is focused on a different checkout.
  await button(desktop.locator(".bench-tools"), "Files").click();
  await field(desktop, "Working checkout").selectOption(id(api));
  write(join(web, "plan"), "5\n");
  await field(desktop, "Second pane").selectOption("task");
  const summary = desktop.locator(".validation-summary");
  await summary.getByText(/3 passed/).waitFor();
  assert.equal(await desktop.locator(".task-changes").getByText(/Stale/).count(), 0);
  write(join(web, "plan"), "5\n\n");
  await desktop.evaluate(() => window.dispatchEvent(new Event("focus")));
  await summary.getByText(/1 passed · 2 stale/).waitFor();
  await shot(desktop, "second-pane");
  await desktop.close();
  await region
    .getByRole("button", { name: /Integration/ })
    .first()
    .tap();
  await tap("Rerun on studio");
  await result("Failed");
  await back();
  const port = await freePort();
  await tap("Run check");
  await tap("Start server");
  await command.fill(
    'echo "http://127.0.0.1:' + port + '"; exec python3 -m http.server ' + port + " --bind 127.0.0.1"
  );
  await tap("Start on studio");
  await result("Running");
  await until(async () => (await fetch("http://127.0.0.1:" + port + "/plan")).ok, "Server did not start");
  await tap("Preview");
  await phone.getByText(":" + port, { exact: true }).waitFor();
  await phone.getByRole("button", { name: /Server logs/ }).tap();
  await tap("Stop command");
  await result("Stopped");
  await button(phone, "Overview").tap();
  await phone
    .locator(".validation-summary")
    .getByText(/1 stopped/)
    .waitFor();
  await noOverflow(phone);
  assert.equal((await tests(api)).validation.items.filter((r) => r.command === apiCmd).length, 1);
  console.log(
    "Froze and disconnected Chrome during a real check, verified one execution, collected artifact, directed failure, isolated staleness, reran and stopped a loopback server"
  );
});
