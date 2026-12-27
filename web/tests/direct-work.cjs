// Converting a shared draft should protect its recipient and recover an
// uncertain response without opening a second assignment.
const { activate, runLab, button, field, until, assert, noOverflow } = require("./lab.cjs");
runLab("direct-work", async ({ page, daemon, pair, shot }) => {
  const studio = await daemon("studio"),
    builder = await daemon("builder");
  const source = await studio.create({
    title: "Planning",
    workspace: { path: "" },
    permission_mode: undefined,
  });
  await builder.call("settings", { default_permission_mode: "ask" }, "PATCH");
  const worker = await builder.create({
    title: "Invoices",
    workspace: { path: "" },
    permission_mode: undefined,
  });
  assert.equal(source.permission_mode, "auto");
  assert.equal(worker.permission_mode, "ask");
  await pair(studio, builder);
  const view = async () => {
    const p = await page(studio, 1360, 850, "light", { serviceWorkers: "block" });
    await activate(p.locator(".task-row .task-link").filter({ hasText: "Planning" }).first());
    await p.waitForURL(new RegExp(source.session_id));
    await button(p, "Direct work").waitFor();
    return p;
  };
  const p = await view(),
    panel = p.locator("dialog[open]");
  const msg = (p) => field(p, "Message agent");
  async function address(text) {
    await activate(button(p, "Direct work"));
    await activate(button(panel, "Ask"));
    await field(panel, "Recipient").selectOption({ label: "Invoices · builder" });
    await activate(button(panel, "Compose question"));
    await button(p, "Assign work…").waitFor();
    await msg(p).fill(text);
  }
  const text = "Review the totals";
  await address(text);
  await activate(button(p, "Direct work"));
  await field(panel, "Recipient").selectOption("worker");
  await field(panel, "Machine").selectOption(builder.info.node_id);
  await field(panel, "Agent").selectOption("mock");
  assert.equal(await field(panel, "Approvals").inputValue(), "ask", "Use destination policy");
  await field(panel, "Assignment objective").fill("Save this other draft");
  await activate(button(panel, "Close"));
  await activate(button(p, "Assign work…"));
  const to = field(panel, "Recipient");
  assert.equal(await to.inputValue(), worker.session_id);
  assert(await to.isDisabled());
  assert.equal(await field(panel, "Assignment objective").inputValue(), text);
  await noOverflow(p);
  await shot(p, "convert-assignment");
  const jobs = async () => (await studio.work({ op: "assignments" })).assignments;
  let ignore = true,
    direct = 0;
  await p.route("**/api/work", async (route) => {
    const op = route.request().postDataJSON()?.action?.command?.action;
    if (op === "direct_receipt" && ignore) return route.abort("connectionreset");
    if (op !== "direct") return route.continue();
    direct++;
    const response = await route.fetch();
    assert(response.ok(), await response.text());
    await route.abort("connectionreset");
  });
  await activate(button(panel, "Assign work"));
  await panel.getByText("Assignment not confirmed").waitFor();
  await until(() => button(panel, "Check assignment").isEnabled());
  assert.equal((await jobs()).length, 1);
  ignore = false;
  await activate(button(panel, "Check assignment"));
  await button(panel, "View assignment").waitFor();
  assert.equal(direct, 1);
  const [job] = await jobs();
  assert.equal(job.objective, text);
  assert.equal(job.worker.session_id, worker.session_id);
  await activate(button(panel, "Close"));
  await until(async () => (await msg(p).inputValue()) === "", "Converted text is still in the composer");
  assert.equal(await button(p, "Clear route").count(), 0);
  await activate(button(p, "Direct work"));
  assert.equal(await field(panel, "Recipient").inputValue(), "worker");
  assert.equal(await field(panel, "Assignment objective").inputValue(), "Save this other draft");
  await activate(button(panel, "Close"));

  await address("First draft");
  await activate(button(p, "Assign work…"));
  await until(
    async () =>
      (await studio.work({ op: "draft", scope: "agent", id: source.session_id })).text === "First draft",
    "Initial draft has not synced"
  );
  const other = await view();
  await until(async () => (await msg(other).inputValue()) === "First draft");
  const saved = other.waitForResponse((res) => {
    if (!res.url().endsWith("/api/work") || res.request().method() !== "POST") return false;
    return res.request().postData()?.includes("Newer instructions") && res.ok();
  });
  await msg(other).fill("Newer instructions");
  await saved;
  await activate(button(panel, "Assign work"));
  await panel.getByRole("alert").filter({ hasText: "changed on another device" }).waitFor();
  await activate(button(panel, "Close"));
  assert.equal(await msg(p).inputValue(), "Newer instructions");
  assert.equal((await jobs()).length, 1);
  assert.equal(direct, 1);
  console.log("Destination permissions, assignment recovery and concurrent draft edits passed.");
});
