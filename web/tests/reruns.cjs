// Wisp host, disposable Git inputs and real shell checks. The response loss
// is injected only after the two reviewed submissions reach the daemon.
const { showTasks, runLab, assert, until, button, field, noOverflow, delay, fs, join } = require("./lab.cjs");
runLab("reruns", async ({ tmp, daemon, page, repo, write, shot }) => {
  const host = await daemon("studio");
  host.cli("access", "local", "--allow", "commands");
  const paths = ["backend", "app"].map((n) => repo(join(tmp, "studio", n)));
  const root = await host.create({ title: "Check two revisions", workspace: { path: paths[0] } });
  await host.create({
    title: "Frontend",
    workspace: { path: paths[1] },
    thread_id: root.thread_id,
    parent_session_id: root.session_id,
  });
  const links = Object.values((await host.work({ op: "overview" })).checkouts);
  const [api, web] = paths.map((dir) => links.find((w) => w.path === dir));
  const history = async (w) =>
    (await host.work({ op: "git", checkout_id: w.id, command: { action: "summary" } })).validation;
  const log = (w) => fs.readFileSync(join(w.path, ".git/count"), "utf8");
  const command = 'test -f "$WISP_INPUT_2/readme.md" && printf x >> .git/count';
  const enter = async (p) => {
    await p.locator(".task-link").filter({ hasText: root.title }).first().click();
    await button(p, "Changes").first().click();
    await field(p, "Working checkout").selectOption(api.id);
    await button(p, "Run check").first().click();
  };
  const p = await page(host, 320, 676, "light", { serviceWorkers: "block" });
  await showTasks(p);
  await enter(p);
  await field(p, "Check command").fill(command);
  const include = p.getByRole("checkbox", { name: /app/ });
  await include.check();
  await p.getByText("Save command or collect a file").tap();
  await field(p, "Artifact path").fill("readme.md");
  await field(p, "Working checkout").selectOption(web.id);
  await field(p, "Working checkout").selectOption(api.id);
  assert(await include.isChecked());
  assert.equal(await field(p, "Artifact path").inputValue(), "readme.md");
  assert.equal(await field(p, "Check command").inputValue(), command);
  await button(p, "Save command").tap();
  await until(async () => (await history(api)).options?.Test?.inputs?.[0] === web.id);
  const desktop = await page(host, 1280, 746, "dark");
  await enter(desktop);
  assert.equal(await field(desktop, "Check command").inputValue(), command);
  assert(await desktop.getByRole("checkbox", { name: /app/ }).isChecked());
  assert.equal(await field(desktop, "Artifact path").inputValue(), "readme.md");
  await desktop.close();
  await button(p, "Run on studio").tap();
  await p.locator(".check-details").getByText("Passed", { exact: true }).waitFor();
  await host.work({
    op: "check",
    checkout_id: web.id,
    command: { action: "start", request_id: "first", name: "Test", command: "printf x >> .git/count", inputs: [] },
  });
  await until(async () => (await history(web)).items[0].status === "passed");
  write(join(web.path, "readme.md"), "changed\n");
  await button(p, "Overview").tap();
  const review = button(p, "Rerun affected checks");
  await review.tap();
  const run = button(p, "Run 2 checks");
  const dialog = p.getByRole("dialog", { name: "Review checks" });
  await run.waitFor();
  await noOverflow(p);
  await shot(p, "retry-320");
  const first = dialog.getByRole("checkbox").first();
  await first.uncheck();
  assert(await button(p, "Run 1 check").isEnabled());
  await first.check();
  let drop = true,
    count = 0;
  await p.route("**/api/work", async (route) => {
    const body = route.request().postDataJSON().action;
    if (body.op === "check" && body.command.action === "start") {
      count++;
      assert.equal(body.command.expected_revisions.length, body.command.inputs.length + 1);
      const response = await route.fetch();
      if (drop) {
        assert(response.ok());
        return route.abort();
      }
      return route.fulfill({ response });
    }
    if (count && drop && body.op === "git") return route.abort();
    await route.continue();
  });
  await run.tap();
  await button(dialog, "Check outcomes").waitFor();
  assert.equal(count, 2);
  await until(() => log(api) === "xx" && log(web) === "xx");
  await shot(p, "missing-receipts");
  drop = false;
  await p.reload();
  const results = p.locator(".task-changes").getByText("Passed", { exact: true });
  await until(async () => (await results.count()) === 2);
  assert.equal(await button(p, "Check outcomes").count(), 0);
  assert.equal(count, 2);

  // The frontend changes after review and before the host gets the
  // requests. Both checks depend on it and must refuse to execute.
  write(join(web.path, "readme.md"), "again\n");
  await p.reload();
  await review.tap();
  await run.waitFor();
  write(join(web.path, "readme.md"), "newer\n");
  await run.tap();
  await dialog
    .getByText(/input changed since review/)
    .first()
    .waitFor();
  await button(dialog, "Check outcomes").tap();
  await button(dialog, "I checked the host").tap();
  await delay(300);
  assert.equal(count, 4);
  assert.equal(log(api), "xx");
  assert.equal(log(web), "xx");
  console.log(
    "Saved inputs and artifact across devices. Lost responses reconciled once. A changed input blocked both reruns."
  );
});
