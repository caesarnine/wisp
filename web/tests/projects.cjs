// Upgrade a catalog lazily. A partial rename cannot strand tasks even when
// the response to a write is lost or another device edits the same project.
const { showTasks, runLab, assert, button, field, until, noOverflow } = require("./lab.cjs");
runLab("projects", async ({ page, daemon, pair, shot }) => {
  const host = await daemon("studio");
  const tasks = [];
  for (const title of ["Learn about pricing", "Apply promo codes"]) {
    const s = await host.create({ title });
    tasks.push(s);
    await host.work({
      op: "save_task",
      session_id: s.session_id,
      task: { title, project: "Legacy", decisions: "Keep " + title },
    });
  }
  const view = () => host.work({ op: "overview" });
  const initial = await view();
  const phone = await page(host, 360, 700, "light", { serviceWorkers: "block" });
  await showTasks(phone);
  const dialog = phone.locator("dialog");
  await button(phone, "Edit project Legacy").tap();
  const name = field(dialog, "Project name");
  await name.fill("Billing");
  const save = () => button(dialog, "Save project").tap();
  let stage = 0;
  const intercept = async (route) => {
    const op = route.request().postDataJSON().action.op;
    if (op === "save_projects" && stage === 0) {
      stage++;
      return route.abort(); // never delivered
    }
    if ((op === "save_projects" && stage === 1) || (op === "save_task" && stage === 2)) {
      stage++;
      await route.fetch(); // accepted, but the response is lost
      return route.abort();
    }
    return route.continue();
  };
  await phone.route("**/api/work", intercept);
  await save();
  await dialog.getByRole("alert").first().waitFor();
  assert.equal((await view()).projects.items.length, 0);
  assert.equal(await name.inputValue(), "Billing");
  await save();
  await button(dialog, "Keep editing the linked project").waitFor();
  const linked = (await view()).projects.items[0];
  assert.equal(linked.name, "Legacy");
  await shot(phone, "linked");
  await button(dialog, "Keep editing the linked project").tap();
  assert.equal(await name.inputValue(), "Billing");
  await save();
  await until(() => stage === 3);
  await dialog.getByRole("alert").first().waitFor();
  assert.equal(Object.values((await view()).tasks).filter((t) => t.project_id === linked.id).length, 1);
  await save();
  await dialog.waitFor({ state: "detached" });
  await button(phone, "Edit project Billing").waitFor();
  const final = await view();
  assert.equal(final.projects.items.length, 1);
  assert.equal(final.projects.items[0].id, linked.id);
  assert.equal(final.projects.items[0].name, "Billing");
  assert.deepEqual(initial.checkouts, final.checkouts);
  for (const { thread_id } of tasks) {
    assert.equal(final.tasks[thread_id].project_id, linked.id);
    assert.equal(final.tasks[thread_id].decisions, initial.tasks[thread_id].decisions);
    assert.equal(final.tasks[thread_id].revision, initial.tasks[thread_id].revision + 1);
  }
  const desktop = await page(host, 1380, 810, "dark");
  await button(phone, "Edit project Billing").tap();
  await name.fill("Customer billing");
  await button(desktop, "Edit project Billing").click();
  await field(desktop, "Project name").fill("Accounts");
  await button(desktop, "Save project").click();
  await button(desktop, "Edit project Accounts").waitFor();
  const saveButton = button(dialog, "Save project");
  if (await saveButton.isEnabled()) await save();
  await button(dialog, "Load saved project").waitFor();
  assert.equal((await view()).projects.items[0].name, "Accounts");
  assert.equal(await name.inputValue(), "Customer billing");
  await shot(phone, "conflict");
  await button(dialog, "Load saved project").tap();
  assert.equal(await name.inputValue(), "Accounts");
  await name.fill("New accounts");
  await save();
  await button(phone, "Edit project New accounts").waitFor();
  await noOverflow(phone);
  await phone.reload();
  await field(phone, "Search tasks").fill("New accounts");
  await until(async () => (await phone.locator(".task-row").count()) === 2);
  assert.equal((await view()).projects.items[0].id, linked.id);
  // A second machine might have created an identically named project
  // before pairing. Do not file a name-only task under either ID by guess.
  const other = await daemon("staging");
  const peerId = "project_staging";
  await other.work({
    op: "save_projects",
    projects: { revision: 0, items: [{ id: peerId, name: "New accounts", order: 1 }] },
  });
  const legacy = await host.create({ title: "Assess foreign currencies" });
  const read = async () => (await view()).tasks[legacy.thread_id];
  await host.work({
    op: "save_task",
    session_id: legacy.session_id,
    task: { title: legacy.title, project: "New accounts" },
  });
  await pair(host, other);
  await phone.reload();
  const list = (label) => phone.getByRole("list", { name: label, exact: true });
  await list("New accounts · Name only").getByText(legacy.title, { exact: true }).waitFor();
  assert.equal(await list("New accounts · studio").locator(".task-link").count(), 2);
  assert.equal(await list("New accounts · staging").locator(".task-link").count(), 0);
  await shot(phone, "separate-projects");
  await button(phone, "Organize " + legacy.title)
    .first()
    .tap();
  await field(dialog, "Project").selectOption(peerId);
  await button(dialog, "Save task").tap();
  await until(async () => (await read()).project_id === peerId);
  await list("New accounts · staging").getByText(legacy.title, { exact: true }).tap();
  await button(phone, "Overview").tap();
  await button(phone, "Edit task").tap();
  assert.equal(await field(phone, "Project").inputValue(), "New accounts · staging");
  await field(phone, "Decisions").fill("Support EUR and USD");
  await button(phone, "Save task").tap();
  await until(async () => (await read()).decisions === "Support EUR and USD");
  assert.equal((await read()).project_id, peerId);
  assert.equal((await read()).project, "New accounts");
  await noOverflow(phone);
  console.log(
    "Interrupted legacy rename, two lost replies, concurrent project change, explicit reload and assignment identity verified."
  );
});
