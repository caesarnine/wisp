// Lose the response and the first receipt lookup. A second operator
// shares the source draft but has a different identity at the destination.
const { showTasks, runLab, button, field, until, assert, noOverflow } = require("./lab.cjs");
runLab("worker-receipts", async ({ page, daemon, pair, shot }) => {
  const studio = await daemon("studio"),
    builder = await daemon("builder");
  const title = "Investigate duplicate charges";
  const source = await studio.create({ title, workspace: { path: "" } });
  await pair(studio, builder);
  const view = async (host, width) => {
    const p = await page(host, width, 840, "light", { serviceWorkers: "block" });
    await showTasks(p);
    await p.locator(".task-row .task-link").filter({ hasText: title }).first().click();
    await p.waitForURL(new RegExp(source.session_id));
    return p;
  };
  const p = await view(studio, 1350);
  const message = "Find any duplicate charges";
  const draft = (p) => field(p, "Message agent");
  await draft(p).fill("@builder");
  await p.getByRole("option").filter({ hasText: "New agent on @builder" }).click();
  await p.locator(".worker-preview summary").click();
  const panel = p.locator(".worker-preview");
  assert.equal(await field(panel, "Approvals").inputValue(), "auto");
  await field(panel, "Model").selectOption("mock-deep");
  await field(panel, "Effort").selectOption("high");
  await draft(p).fill(message);
  await shot(p, "worker-preview");
  await p.locator(".worker-preview summary").click();
  let first,
    checks = 0;
  await p.route("**/api/work", async (route) => {
    const action = route.request().postDataJSON()?.action;
    if (action?.op !== "launch_worker") return route.continue();
    if (!action.plan) {
      checks++;
      return route.abort("connectionreset");
    }
    assert(!first);
    const response = await route.fetch();
    assert(response.ok(), await response.text());
    first = { action, receipt: await response.json() };
    await route.abort("connectionreset");
  });
  await button(p, "Send message").click();
  await button(p, "Check launch").waitFor();
  assert(first && checks >= 1);
  assert.equal(first.receipt.status, "complete");
  assert.equal(first.receipt.prompt_status, "accepted");
  await shot(p, "worker-unconfirmed");
  const jobs = async () => (await builder.call("sessions")).filter((s) => s.title === message);
  assert.equal((await jobs()).length, 1);
  const [worker] = await jobs();
  assert.equal(worker.parent_session_id, source.session_id);
  assert.equal(worker.model, "mock-deep");
  assert.equal(worker.effort, "high");
  assert.equal(worker.permission_mode, "auto");
  const phone = await view(builder, 390);
  await until(
    async () => (await draft(phone).inputValue()) === message,
    "Second operator did not receive the source draft"
  );
  await phone.locator(".worker-preview summary").waitFor();
  assert.match(await phone.locator(".worker-preview summary").innerText(), /Mock Deep/);
  await noOverflow(phone);
  await shot(phone, "worker-phone");
  await button(phone, "Send message").click();
  await phone.waitForURL(new RegExp(worker.session_id));
  await p.unroute("**/api/work");
  await p.reload();
  await button(p, "Check launch").click();
  await button(p, "Open conversation").click();
  await p.waitForURL(new RegExp(worker.session_id));
  const retry = await builder.work(first.action);
  assert.equal(retry.session_id, worker.session_id);
  await assert.rejects(
    builder.work({ ...first.action, plan: { ...first.action.plan, prompt: "Change the plan" } })
  );
  assert.equal((await jobs()).length, 1);
  const history = await builder.call("sessions/" + worker.session_id + "/events");
  assert.equal(history.filter((e) => e.kind.type === "prompt_accepted").length, 1);
  console.log("One shared worker, one accepted prompt, two hosts, two browsers and a lost response.");
});
