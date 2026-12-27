// WISP_PREVIOUS_BIN can point to an actual 0.3.0 build for upgrade coverage.
const { showTasks, runLab, assert, until, button, field, noOverflow, delay, fs, join } = require("./lab.cjs");
runLab("navigation", async ({ tmp, daemon, repo, page, shot }) => {
  const dir = repo(join(tmp, "studio/service"));
  const other = repo(join(tmp, "studio/other/service"));
  const previous = await daemon("studio", { binary: process.env.WISP_PREVIOUS_BIN });
  const root = await previous.create({ title: "Find missing events", workspace: { path: dir } });
  const child = await previous.create({
    title: "Check worker logs",
    workspace: { path: dir },
    thread_id: root.thread_id,
    parent_session_id: root.session_id,
  });
  await previous.work({
    op: "save_task",
    session_id: root.session_id,
    task: { title: "Recover missing events", project: "Core", decisions: "Keep the event IDs", pinned: true },
  });
  await previous.stop();
  const host = await daemon("studio");
  let view = () => host.work({ op: "overview" });
  const before = await view();
  assert.equal(before.tasks[root.thread_id].project, "Core");
  assert.equal(before.tasks[root.thread_id].decisions, "Keep the event IDs");
  assert.equal(before.projects.items.length, 0);
  assert.equal(
    (await host.call("sessions")).find((s) => s.session_id === child.session_id).parent_session_id,
    root.session_id
  );
  const p = await page(host, 1366, 768);
  const task = (page, title) => page.locator(".task-link").filter({ hasText: title }).first();
  await task(p, "Recover missing events").click();
  await button(p, "Expand Recover missing events").first().click();
  await p.locator(".agent-list").first().getByText("Check worker logs").click();
  assert.equal(await p.locator(".header-title").innerText(), "Recover missing events");
  await field(p, "Message agent").fill("Restore this investigation.");
  await until(
    async () =>
      (await host.work({ op: "draft", scope: "agent", id: child.session_id })).text ===
      "Restore this investigation."
  );
  await field(p, "Message agent").blur();
  await p.keyboard.press("e");
  await p.getByText("Task archived", { exact: true }).waitFor();
  assert.equal((await view()).tasks[root.thread_id].archived, true);
  assert.equal(await task(p, "Recover missing events").count(), 0);
  assert((await host.call("sessions")).every((session) => !session.archived_at_ms));
  await button(p, "Undo").click();
  await p.waitForURL(new RegExp(child.session_id));
  await until(async () => (await field(p, "Message agent").inputValue()) === "Restore this investigation.");
  assert(!(await view()).tasks[root.thread_id].archived);
  assert.deepEqual((await view()).checkouts, before.checkouts);
  await button(p.locator(".task-nav"), "New task").click();
  const objective = field(p, "Objective");
  await objective.fill("Research proration policies");
  await until(() => button(p, "Send objective").isEnabled(), "Draft and workspace ready");
  await objective.press("Enter");
  await p.getByText("Research proration policies", { exact: true }).first().waitFor();
  await until(async () =>
    Object.values((await view()).tasks).some((t) => t.objective === "Research proration policies")
  );
  const research = (await host.call("sessions")).find((s) => s.title === "Research proration policies");
  assert(research.workspace_path.includes("/scratch/"));
  assert.equal((await view()).tasks[research.thread_id].project, "");
  await shot(p, "research");
  // Create a named collection with no repository and use isolated worktrees.
  await button(p, "New project").click();
  await field(p, "Project name").fill("Payments");
  await button(p.locator("dialog"), "Create project").click();
  await p.locator("dialog").waitFor({ state: "detached" });
  async function launch(title) {
    await button(p.locator(".task-nav"), "New task").click();
    await objective.fill(title);
    await button(p, "Add workspace").click();
    await button(p, "service").first().click();
    await button(p, "Use worktree").click();
    await button(p, "Send objective").click();
    await p.locator(".header-title").filter({ hasText: title }).waitFor();
    await until(async () => Object.values((await view()).tasks).some((t) => t.objective === title));
    return (await host.call("sessions")).find((s) => s.title === title);
  }
  const a = await launch("Check subscription pricing");
  const b = await launch("Write plugin docs");
  assert.notEqual(a.thread_id, b.thread_id);
  assert.notEqual(a.workspace_path, b.workspace_path);
  assert.equal((await view()).tasks[b.thread_id].project, "");
  await task(p, a.title).click();
  const draft = p.locator("main textarea").last();
  await draft.fill("Leave this here.");
  for (const project of ["Payments", "Core", "Unfiled"]) {
    await p.locator(".header-title").click();
    await field(p, "Project").selectOption({ label: project });
    await button(p, "Save task").click();
    await p.locator("dialog").waitFor({ state: "detached" });
    assert.equal((await view()).tasks[a.thread_id].project, project === "Unfiled" ? "" : project);
    assert.equal(await draft.inputValue(), "Leave this here.");
    const same = (await host.call("sessions")).find((s) => s.session_id === a.session_id);
    assert.equal(same.thread_id, a.thread_id);
    assert.equal(same.permission_mode, a.permission_mode);
    assert.equal(same.workspace_path, a.workspace_path);
  }
  await button(p, "Edit project Payments").click();
  await field(p, "Project name").fill("Growth");
  await button(p, "Save project").click();
  await button(p, "Edit project Growth").waitFor();
  await button(p, "Add workspace").click();
  const dialog = p.locator("dialog");
  await button(dialog, "other").click();
  await button(dialog, "service").last().click();
  await button(dialog, "Use worktree").click();
  await button(dialog, "Attach only").click();
  await dialog.waitFor({ state: "detached" });
  await button(p, "Overview").first().click();
  await p.getByText("Workspaces · 2").waitFor();
  let links = Object.values((await view()).checkouts).filter((w) => w.thread_id === a.thread_id);
  assert.equal(links.length, 2);
  assert(links.find((w) => w.source === other));
  await shot(p, "two-checkouts");
  await p.getByRole("button", { name: /Detach .*other\/service/ }).click();
  await button(p, "Detach workspace").click();
  await p.getByText("Workspaces · 1").waitFor();
  assert(fs.existsSync(links.find((w) => w.source === other).path));
  await p.close();
  await host.stop();
  const next = await daemon("studio");
  const after = await next.work({ op: "overview" });
  assert.equal(after.tasks[research.thread_id].project, "");
  assert.equal(after.tasks[root.thread_id].decisions, "Keep the event IDs");
  assert.equal(after.projects.items.length, 1);
  assert.equal(after.projects.items[0].name, "Growth");
  for (const width of [320, 375, 390, 768, 1280]) {
    const phone = await page(
      next,
      width,
      width < 768 ? 780 : 820,
      width === 375 || width === 768 ? "dark" : "light"
    );
    await showTasks(phone);
    await task(phone, research.title).waitFor();
    await noOverflow(phone);
    await shot(phone, "tasks-" + width);
    await task(phone, research.title).click();
    await phone.locator(".phone-title, .header-title").waitFor();
    await noOverflow(phone);
    await button(phone, "Overview").first().click();
    await phone.locator(".w-task-panel").waitFor();
    await shot(phone, "overview-" + width);
    await phone.waitForURL(/#task=.*tool=task/);
    await phone.reload();
    await phone.locator(".w-task-panel").waitFor();
    await phone.goBack();
    await phone.locator(".w-task-panel").waitFor({ state: "hidden" });
    await phone.locator(".phone-title, .header-title").waitFor();
    await phone.goBack();
    await phone.locator(".task-nav").waitFor();
    await phone.locator(".phone-title, .header-title").waitFor({ state: "hidden" });
    await noOverflow(phone);
    await phone.close();
  }
  const start = await page(next, 390, 844);
  await showTasks(start);
  await button(start, "New task").tap();
  await field(start, "Objective").fill("Design a pricing table");
  await field(start, "Choose files").setInputFiles({
    name: "design.png",
    mimeType: "image/png",
    buffer: await start.screenshot(),
  });
  await start.locator(".draft-files").waitFor();
  await shot(start, "phone-launch");
  await button(start, "Send objective").tap();
  await start.locator(".phone-title").filter({ hasText: "Design a pricing table" }).waitFor();
  await until(async () =>
    Object.values((await next.work({ op: "overview" })).tasks).find(
      (t) => t.title === "Design a pricing table" && !t.project
    )
  );
  await start.goBack();
  await start.locator(".task-nav").waitFor();
  const researchTask = research.title;
  const recent = start.getByRole("list", { name: "Recent" });
  await task(start, researchTask).tap();
  await start.locator(".phone-title").waitFor();
  await start.goBack();
  await until(async () => (await recent.locator(".task-link").first().innerText()).includes(researchTask));
  await button(start, "Organize " + researchTask)
    .first()
    .tap();
  const sheet = start.locator("dialog");
  await field(sheet, "Task title").fill("Research subscription pricing");
  await button(sheet, "New project").tap();
  await field(sheet, "New project name").fill("Research");
  await button(sheet, "Create & file task").tap();
  await sheet.waitFor({ state: "detached" });
  const filed = await next.work({ op: "overview" });
  const newTask = filed.tasks[research.thread_id];
  assert.equal(newTask.project, "Research");
  assert.equal(newTask.title, "Research subscription pricing");
  assert.equal(newTask.project_id, filed.projects.items.find((i) => i.name === "Research").id);
  await button(start, "Edit project Research").tap();
  await button(sheet, "Move project up").tap();
  await button(sheet, "Save project").tap();
  await sheet.waitFor({ state: "detached" });
  await button(start, "Edit project Core").tap();
  await field(sheet, "Project name").fill("Core platform");
  await button(sheet, "Save project").tap();
  await sheet.waitFor({ state: "detached" });
  await start.reload();
  await button(start, "Edit project Core platform").waitFor();
  // Filing a conversation moves it from unfiled recents into its project.
  assert.equal(await recent.locator(".task-link").filter({ hasText: newTask.title }).count(), 0);
  assert.equal(await start.locator(".collection .task-link").filter({ hasText: newTask.title }).count(), 1);
  const projectRows = start.locator(".collection .project-line .nav-link");
  assert.match(await projectRows.first().innerText(), /Core platform/);
  assert.match(await projectRows.nth(1).innerText(), /Research/);
  assert.match(await projectRows.nth(2).innerText(), /Growth/);
  const legacy = await next.work({ op: "overview" });
  assert.equal(
    legacy.tasks[root.thread_id].project_id,
    legacy.projects.items.find((i) => i.name === "Core platform").id
  );
  assert.equal(legacy.tasks[root.thread_id].decisions, "Keep the event IDs");
  assert.equal(
    (await next.work({ op: "draft", scope: "agent", id: child.session_id })).text,
    "Restore this investigation."
  );
  await start.close();
  await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      next.create({
        title: i === 7 ? "Email overdue invoices" : "Review prices " + i,
        initial_prompt: "Approve step " + i,
      })
    )
  );
  await until(async () => (await next.call("sessions")).filter((s) => s.pending_approvals).length === 8);
  for (const width of [320, 1440]) {
    const client = await page(next, width, 850);
    await showTasks(client);
    const search = field(client, "Search tasks");
    await search.fill("invoices");
    await client.locator("[data-attention]").filter({ hasText: "1 of 8" }).first().waitFor();
    await search.blur();
    await client.keyboard.press("!");
    await client.locator("dialog").getByText("Email overdue invoices").waitFor();
    await shot(client, "filtered-decision-" + width);
    await client.keyboard.press("Escape");
    await search.fill("no such task");
    await search.blur();
    await client.keyboard.press("!");
    await client.getByText("No matching items").waitFor();
    await client.close();
  }
  console.log(
    "Old thread, projects, scratch, isolated worktrees, duplicate names, detach, restart, filtered approvals, desktop/tablet/phone verified"
  );
});
