// Keep one daemon at the old version for the entire exercise. Unlike the
// upgrade fixture, this checks live traffic in a mixed-version mesh.
const { runLab, assert, until, button, field, noOverflow, join } = require("./lab.cjs");
if (!process.env.WISP_PREVIOUS_BIN) throw new Error("Set WISP_PREVIOUS_BIN to a v0.3.0 binary.");
runLab("legacy", async ({ daemon, pair, page, repo, git, shot }) => {
  const host = await daemon("studio"),
    old = await daemon("garden", { binary: process.env.WISP_PREVIOUS_BIN });
  const path = repo(join(old.home, "billing-api"));
  const root = await old.create({ title: "Review invoices", workspace: { path } });
  await old.work({
    op: "save_task",
    session_id: root.session_id,
    task: { title: root.title, project: "Finance", decisions: "Collect in cents" },
  });
  await pair(host, old);
  await until(async () => (await host.call("sessions")).some((s) => s.session_id === root.session_id));
  assert.equal((await host.work({ op: "overview" }, old.info.node_id)).work_version, undefined);
  const p = await page(host, 360, 720);
  const tap = (name) => button(p, name).first().tap();
  const dialog = p.getByRole("dialog");
  await p.locator(".task-link").filter({ hasText: root.title }).first().tap();
  await tap("Overview");
  await p.getByText("Collect in cents", { exact: true }).waitFor();
  assert.equal(await button(p, "Detach billing-api").count(), 0);
  await tap("Back to conversation");
  await p.locator(".phone-title").tap();
  await dialog.getByText(/saves project names only/).waitFor();
  assert(await button(dialog, "Archive").isDisabled());
  await button(dialog, "Close").tap();
  await tap("Files");
  await p.getByText(/Update this host to browse files/).waitFor();
  await tap("Terminal");
  await p.getByText(/Update Wisp on garden to use persistent terminals/).waitFor();
  await tap("Back to conversation");
  await field(p, "Message agent").fill("Keep this local draft");
  await tap("Back to tasks");
  await tap("New task");
  await tap("Agent settings");
  await field(p, "Machine").selectOption(old.info.node_id);
  await tap("Done");
  await field(p, "Objective").fill("Count subscriptions");
  await p.getByText(/Choose one known folder/).waitFor();
  assert(await button(p, "Send objective").isDisabled());
  await tap("Add workspace");
  await tap("Recent folder " + path);
  await shot(p, "old-folder");
  await noOverflow(p);
  await tap("Use worktree");
  await tap("Send objective");
  const sessions = () => old.call("sessions");
  const created = await until(async () => (await sessions()).find((s) => s.title === "Count subscriptions"));
  assert.notEqual(created.workspace_path, path);
  assert.notEqual(created.thread_id, root.thread_id);
  assert.equal(git(created.workspace_path, "rev-parse", "HEAD"), git(path, "rev-parse", "HEAD"));
  await p.waitForURL(new RegExp(created.session_id));
  const events = () => old.call("sessions/" + created.session_id + "/events?after_seq=0");
  await until(async () => (await events()).some((e) => e.kind.type === "prompt_accepted"));
  await tap("Back to tasks");
  await p.locator(".task-link").filter({ hasText: root.title }).first().tap();
  assert.equal(await field(p, "Message agent").inputValue(), "Keep this local draft");
  await tap("More options");
  await tap("Search all messages");
  await field(p, "Message text").fill("subscriptions");
  await p
    .locator(".search-issues")
    .getByText(/garden · Update Wisp to search/)
    .waitFor();
  assert.equal(await p.locator(".message-hit").count(), 0);
  await noOverflow(p);
  await shot(p, "old-search");
  const desktop = await page(host, 1280, 790, "dark");
  await desktop.locator(".task-link").filter({ hasText: root.title }).first().click();
  await button(desktop, "Overview").first().click();
  await desktop.getByText("Collect in cents", { exact: true }).waitFor();
  await noOverflow(desktop);
  await shot(desktop, "old-desktop");
  assert.equal((await events()).filter((e) => e.kind.type === "prompt_accepted").length, 1);
  assert.equal((await sessions()).length, 2);
  const { tasks } = await old.work({ op: "overview" });
  assert.equal(tasks[root.thread_id].project, "Finance");
  assert.equal(tasks[created.thread_id].project, "");
  console.log(
    "Live v0.3.0 peer. Isolated launch from known folder, one prompt, local drafts, explicit projects, unsupported actions and cross-device reading verified."
  );
});
