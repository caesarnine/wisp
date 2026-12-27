const { showTasks, runLab, assert, button, field, join, until, noOverflow, delay } = require("./lab.cjs");
runLab("back", async ({ daemon, repo, write, page, shot }) => {
  const host = await daemon("studio");
  const dir = repo(join(host.home, "payments-api"), { "price.ts": "export const price = 18;\n" });
  write(join(dir, "price.ts"), "export const price = 19;\n");
  const task = await host.create({ title: "Add subscription billing", workspace: { path: dir } });
  const child = await host.create({
    title: "Pricing review",
    workspace: { path: dir },
    thread_id: task.thread_id,
    parent_session_id: task.session_id,
  });
  await host.create({
    title: "Investigate billing delays",
    workspace: { path: dir },
    initial_prompt: "Approve this one",
  });
  await until(async () => (await host.call("sessions")).some((s) => s.pending_approvals));
  const p = await page(host, 375, 760);
  await showTasks(p);
  const tap = (name) => button(p, name).first().tap();
  const back = async () => {
    await delay(110);
    await p.goBack();
    await delay(70);
  };
  const dialog = p.getByRole("dialog");
  const draft = "Keep this draft while reviewing edits.";
  await tap("New task");
  await field(p, "Objective").fill(draft);
  await tap("Add workspace");
  await button(p, "Home folder").waitFor();
  await back();
  assert.equal(await field(p, "Objective").inputValue(), draft);
  await back();
  const taskLink = p.locator(".task-link").filter({ hasText: task.title }).first();
  await taskLink.tap();
  await p.locator(".phone-title").waitFor();
  await field(p, "Message agent").fill(draft);
  await tap("More options");
  await button(p, "Organize task").waitFor();
  await back();
  await button(p, "Organize task").waitFor({ state: "hidden" });
  await tap("Agent settings");
  await button(p, "Close settings").waitFor();
  await back();
  await button(p, "Close settings").waitFor({ state: "hidden" });
  await tap("Hand off work");
  await tap("Send current changes");
  await dialog.locator(".transfer-pick").first().tap();
  await button(p, "Use selection").waitFor();
  await back();
  await button(p, "Review handoff").waitFor();
  await back();
  await button(p, "Move this session").waitFor();
  await back();
  await dialog.waitFor({ state: "hidden" });
  await tap("Files");
  await p.getByText("price.ts", { exact: true }).first().tap();
  await tap("Edit");
  await field(p, "Edit file").fill("export const price = 200;\n");
  await tap("Review edit");
  await button(p, "Save file").waitFor();
  await back();
  assert.equal(await field(p, "Edit file").inputValue(), "export const price = 200;\n");
  await back();
  await p.locator(".file-results").waitFor();
  await back();
  await p.locator(".phone-conversation:not([inert])").waitFor();
  assert.equal(await field(p, "Message agent").inputValue(), draft);
  await tap("Changes");
  await p.getByText("price.ts", { exact: true }).first().tap();
  await button(p, "Comment on new line 1").waitFor();
  await back();
  await button(p, "Stage price.ts").waitFor();
  await back();
  await p.locator(".phone-conversation:not([inert])").waitFor();
  await p.locator(".phone-head [data-attention]").tap();
  await dialog.getByRole("button").filter({ hasText: "Investigate billing delays" }).first().tap();
  await dialog
    .getByText(/Approve|Allow once/)
    .first()
    .waitFor();
  await back();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(await field(p, "Message agent").inputValue(), draft);
  assert.equal((await host.call("sessions")).filter((s) => s.pending_approvals).length, 1);
  await shot(p, "back");
  await noOverflow(p);
  await back();
  await taskLink.waitFor();
  assert(await taskLink.evaluate((el) => el === document.activeElement), "Touch Back lost the task row");
  await button(p, "Expand Add subscription billing").tap();
  const row = p.locator(".agent-list .task-link").filter({ hasText: child.title }).first();
  await row.focus();
  await p.keyboard.press("Enter");
  await p.waitForURL(new RegExp(child.session_id));
  await back();
  await row.waitFor();
  assert(await row.evaluate((el) => el === document.activeElement), "Keyboard Back lost the agent row");
  await tap("Command palette");
  await field(p, "Search tasks and actions").fill("Pricing review");
  await p.locator("[role=option][aria-selected=true]").filter({ hasText: "Pricing review" }).tap();
  await p.waitForURL(new RegExp(child.session_id));
  await back();
  await taskLink.waitFor();

  const d = await page(host, 1280, 765, "dark");
  const key = (k) => d.keyboard.press(k);
  const filter = field(d, "Search tasks and actions");
  const control = button(d, "Command palette");
  await control.focus();
  await key("Enter");
  await filter.waitFor();
  await key("Escape");
  await filter.waitFor({ state: "detached" });
  await until(() => control.evaluate((el) => document.activeElement === el), "Palette did not restore focus");
  await key("Control+k");
  await filter.fill("subscription billing");
  await d.locator("[role=option][aria-selected=true]").filter({ hasText: task.title }).waitFor();
  await key("Enter");
  await d.waitForURL(new RegExp(task.session_id));
  await key("Control+k");
  await filter.fill("> files");
  await key("Enter");
  await d.locator(".file-results").waitFor();
  await key("Control+k");
  await filter.fill(">");
  await key("ArrowUp");
  const current = d.locator("[role=option][aria-selected=true]");
  await current.filter({ hasText: "Keyboard shortcuts" }).waitFor();
  assert(
    await current.evaluate(
      (el) => el.getBoundingClientRect().bottom <= el.parentElement.getBoundingClientRect().bottom + 1
    )
  );
  await shot(d, "commands");
  await key("Escape");
  console.log(
    "Browser Back preserved file edits, task drafts and approval boundaries. Palette focus, ranking, task, agent and action navigation passed."
  );
});
