// Two pending decisions in one objective. Override just the shell request
// metadata to represent a tool aimed at another attached checkout.
const { showTasks, runLab, assert, button, field, join, until, noOverflow } = require("./lab.cjs");
runLab("decisions", async ({ daemon, page, repo, shot, tmp }) => {
  const api = repo(join(tmp, "studio/api/service"));
  const other = repo(join(tmp, "studio/site/service"));
  const host = await daemon("studio");
  const lead = await host.create({
    workspace: { path: api },
    title: "Subscription plans",
    initial_prompt: "Approve changes",
  });
  const link = { thread_id: lead.thread_id, parent_session_id: lead.session_id };
  await host.create({ ...link, workspace: { path: other }, title: "Frontend review" });
  await host.create({ ...link, workspace: { path: api }, title: "API tests", initial_prompt: "wisp:ask" });
  await until(async () => (await host.call("sessions")).filter((s) => s.pending_approvals).length === 2);
  const all = Object.values((await host.work({ op: "overview" })).checkouts);
  const p = await page(host, 320, 700, "light", { serviceWorkers: "block" });
  const command = "npm run check -- --filter 'new plan'\nprintf 'done\\n'";
  await p.route("**/api/sessions/" + lead.session_id + "/approvals", async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      json: (await response.json()).map((item) => ({
        ...item,
        tool: "bash",
        summary: "Run shell command: " + command,
        args: { description: "Check the pricing page", command, cwd: other },
      })),
    });
  });
  let submissions = 0;
  await p.route("**/api/sessions/*/approvals/*", async (route) => {
    submissions++;
    await route.continue();
  });
  await p.reload();
  const dialog = p.locator("dialog[open]");
  const filter = field(p, "Filter by workspace");
  const select = async (root) => {
    await filter.selectOption(all.find((c) => c.path === root).id);
    await filter.blur();
    await p.locator("[data-attention]").filter({ hasText: "1 of 2" }).first().waitFor();
    await p.keyboard.press("!");
    await dialog.waitFor();
  };
  const leave = async () => {
    await p.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
  };
  await showTasks(p);
  await button(p, "Filter tasks").tap();
  await select(other);
  await dialog.getByText("site/service", { exact: true }).waitFor();
  await dialog.getByText("Check the pricing page").waitFor();
  assert.equal(await dialog.locator(".w-approval-code").textContent(), command);
  assert.equal(await dialog.locator(".w-approval-code").count(), 1);
  await button(dialog, "More").tap();
  const note = dialog.locator("textarea");
  await note.fill("Please wait for the API.");
  await noOverflow(p);
  await shot(p, "command");
  await leave();
  await select(api);
  await button(dialog, "+ Other…").tap();
  const answer = field(dialog, "Answer · Which build profile should we run?");
  await answer.fill("Test profiles on Linux");
  await leave();
  await select(other);
  assert.equal(await note.inputValue(), "Please wait for the API.");
  assert(await button(dialog, "Allow for session").isDisabled());
  await leave();
  await select(api);
  assert.equal(await answer.inputValue(), "Test profiles on Linux");
  await noOverflow(p);
  await shot(p, "restored");
  assert.equal(submissions, 0);
  await button(dialog, "Submit answers").tap();
  await until(async () => (await host.call("sessions")).filter((s) => s.pending_approvals).length === 1);
  assert.equal(submissions, 1);
  await p.reload();
  await p.locator(".tab-bar button span").filter({ hasText: /^1$/ }).waitFor();
  assert.equal(submissions, 1);
  console.log(
    "Two scoped decisions, exact command, correct filtered shortcut, restored note and answer, one submission."
  );
});
