const { showTasks, runLab, assert, until, button, field, fs, join, noOverflow } = require("./lab.cjs");
const { setupAgent } = require("./agent.cjs");

runLab("folders", async (lab) => {
  const { daemon, repo, shot, page } = lab;
  const host = await daemon("studio", { env: setupAgent(lab) });
  repo(join(host.home, "payments-api"), { "plan.json": "{}" });
  repo(join(host.home, "web-app"), { "plan.json": '{"id": 1}', "pricing.cjs": "module.exports = {}" });
  const p = await page(host, 375, 754);
  await showTasks(p);
  const tap = (name) => button(p, name).first().tap();
  await tap("New task");
  await field(p, "Objective").fill("Check both folders");
  for (const name of ["payments-api", "web-app"]) {
    await tap("Add workspace");
    await tap(name);
    await tap("Use worktree");
  }
  await p.getByRole("checkbox", { name: /Allow claude/ }).check();
  await shot(p, "launch");
  await tap("Send objective");
  await p
    .getByText(/Both authorized folders/)
    .first()
    .waitFor({ timeout: 15000 });
  const [s] = await host.call("sessions");
  assert.equal(s.driver, "claude");
  const state = await host.work({ op: "overview" });
  const extras = state.agent_workspaces[s.session_id];
  assert.equal(extras.checkout_ids.length, 1);
  assert.equal(Object.keys(state.checkouts).length, 2);
  const web = state.checkouts[extras.checkout_ids[0]];
  assert.equal(web.source, join(host.home, "web-app"));
  const compose = field(p, "Message agent");
  await compose.fill("Compare @plan");
  const list = p.getByRole("listbox", { name: "Suggestions" });
  const options = list.getByRole("option");
  await options.filter({ hasText: "web-app" }).waitFor();
  assert.equal(await options.count(), 2);
  await noOverflow(p);
  await shot(p, "mentions");
  await options.filter({ hasText: "web-app" }).tap();
  assert((await compose.inputValue()).includes("@plan.json (web-app on studio · " + web.path + ")"));
  await compose.fill("Compare @plan");
  await options.filter({ hasText: "payments-api" }).waitFor();
  await compose.press("Enter");
  assert.equal(await compose.inputValue(), "Compare @plan.json (payments-api on studio) ");
  await compose.fill("Check @plan");
  await compose.fill("Updated text");
  await compose.fill("");
  const desktop = await page(host, 1250, 850, "dark");
  await desktop.locator(".task-link").filter({ hasText: s.title }).first().click();
  await button(desktop, "Overview").first().click();
  await button(desktop, "Agent workspaces").click();
  assert(await field(desktop, "Work in web-app").isChecked());
  await shot(desktop, "desktop");
  await tap("Overview");
  await tap("Agent workspaces");
  await noOverflow(p);
  await shot(p, "agent");
  await field(p, "Work in web-app").uncheck();
  await tap("Save workspaces");
  await p.locator("dialog").waitFor({ state: "detached" });
  await button(desktop, "Save workspaces").waitFor();
  await desktop
    .locator("dialog")
    .getByRole("checkbox", { name: /Allow access/ })
    .check();
  await button(desktop, "Save workspaces").click();
  await desktop
    .locator("dialog")
    .getByText(/on another device/)
    .waitFor();
  await tap("Back to conversation");
  await compose.fill("Check @plan");
  await options.filter({ hasText: "payments-api" }).waitFor();
  assert.equal(await options.count(), 1, "Revoked directory should not be offered");
  await field(p, "Message agent").fill("Verify primary only");
  await tap("Send message");
  await p.getByText(/additional folder is no longer supplied/).waitFor();
  const log = fs
    .readFileSync(join(lab.tmp, "agent-actions"), "utf8")
    .trim()
    .split("\n")
    .map((s) => JSON.parse(s));
  assert.equal(log[0].dirs[0], web.path);
  assert.deepEqual(log[1].dirs, []);
  assert.equal(log[0].id, log[1].id);
  await until(async () => (await host.call("sessions"))[0].state === "idle");
  assert.equal((await host.call("sessions")).length, 1);
  console.log(
    "One subprocess-backed session, two explicitly authorized worktrees, stale desktop grant rejected, then one folder on resume."
  );
});
