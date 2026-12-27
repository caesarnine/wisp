// The child host can remain reachable after the phone loses the task owner.
// It must not claim the brief, fork a second identity or assign a project.
const { showTasks, runLab, assert, until, button, field } = require("./lab.cjs");
runLab("ownership", async ({ daemon, pair, page, shot }) => {
  const before = await daemon("studio", { binary: process.env.WISP_PREVIOUS_BIN });
  const root = await before.create({ title: "Review billing" });
  const fork = await before.call("sessions/" + root.session_id + "/fork", { title: "Read the invoice" });
  await before.work({
    op: "save_task",
    session_id: root.session_id,
    task: {
      title: "Review subscription billing",
      project: "Finance",
      decisions: "Round only at display time",
    },
  });
  await before.stop();
  const owner = await daemon("studio");
  const agents = await owner.call("sessions");
  const now = agents.find((s) => s.session_id === fork.session_id);
  assert.equal(now.parent_session_id, root.session_id);
  assert.equal(now.thread_id, root.thread_id);
  assert.equal(now.last_seq, fork.last_seq);
  const childHost = await daemon("staging");
  const child = await childHost.create({
    title: "Frontend review",
    thread_id: root.thread_id,
    parent_session_id: root.session_id,
  });
  const view = () => childHost.work({ op: "overview" });
  assert.equal((await view()).tasks[root.thread_id], undefined);
  await assert.rejects(
    childHost.work({ op: "save_task", session_id: child.session_id, task: { title: "Renamed on child" } }),
    /original task owner/
  );
  const p = await page(childHost, 375, 740);
  await showTasks(p);
  await p.locator(".task-link").filter({ hasText: child.title }).first().tap();
  const text = field(p, "Message agent");
  await text.fill("Can we use integer cents?");
  await until(
    async () =>
      (await childHost.work({ op: "draft", scope: "agent", id: child.session_id })).text ===
      "Can we use integer cents?"
  );
  await button(p, "Overview").tap();
  await p.getByText(/connect to the machine that started this task/i).waitFor();
  assert(await button(p, "Edit task").isDisabled());
  await shot(p, "owner-offline");
  await pair(childHost, owner);
  await until(async () => (await childHost.call("sessions")).some((s) => s.session_id === root.session_id));
  await p.reload();
  await p.getByText("Round only at display time", { exact: true }).waitFor();
  assert(await button(p, "Edit task").isEnabled());
  assert(p.url().includes(root.thread_id));
  assert(p.url().includes(child.session_id));
  await shot(p, "owner-connected");
  await button(p, "Back to conversation").tap();
  await until(async () => (await text.inputValue()) === "Can we use integer cents?");
  await button(p, "Back to tasks").tap();
  await p.getByRole("button", { name: /^All tasks\s*1$/ }).tap();
  assert.equal(await p.locator(".task-link").filter({ hasText: "Review subscription billing" }).count(), 1);
  assert.equal((await view()).tasks[root.thread_id], undefined);
  console.log(
    "Legacy fork restored. Only the owner can edit the brief. Phone draft and agent selection survived reconnect."
  );
});
