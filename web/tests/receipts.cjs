// Simulate lost replies after the host has acted. Playwright routes must
// see the requests, so block the service worker in this fixture only.
const { showTasks, runLab, assert, until, button, field, fs, join, delay, noOverflow } = require("./lab.cjs");
runLab("receipts", async (lab) => {
  const host = await lab.daemon("studio");
  host.cli("access", "local", "--allow", "commands");
  const repo = lab.repo(join(host.home, "payments-api"));
  const mine = await host.create({ title: "Choose the next billing plan", workspace: { path: repo } });
  const other = await host.create({
    title: "Validate payment events",
    initial_prompt: "Approve simulated events",
    workspace: { path: "" },
  });
  await until(async () =>
    (await host.call("sessions")).find((s) => s.session_id === other.session_id && s.pending_approvals)
  );
  const events = () => host.call("sessions/" + other.session_id + "/events?after_seq=0");
  const resolved = async () => (await events()).filter((e) => e.kind.type === "approval_resolved").length;
  const p = await lab.page(host, 360, 778, "light", { serviceWorkers: "block" });
  await showTasks(p);
  const route = "/api/sessions/" + other.session_id + "/approvals/";
  let sends = 0;
  await p.route("**" + route + "*", async (r) => {
    sends++;
    const response = await r.fetch();
    assert(response.ok());
    await r.abort();
  });
  await p.locator(".task-link").filter({ hasText: mine.title }).first().tap();
  const composer = field(p, "Message agent");
  await composer.fill("Keep this exact place");
  await composer.blur();
  await p.keyboard.press("!");
  await p.locator("dialog").getByText("Validate payment events", { exact: true }).waitFor();
  await p.locator("dialog").getByText("Allow once", { exact: true }).tap();
  await until(async () => (await resolved()) === 1, "Approval was not resolved");
  await p.locator("dialog").waitFor({ state: "hidden" });
  assert.equal(await composer.inputValue(), "Keep this exact place");
  assert(p.url().includes(mine.session_id));
  await p.reload();
  await until(async () => (await composer.inputValue()) === "Keep this exact place");
  assert.equal(await resolved(), 1);
  assert.equal(sends, 1);

  let launches = 0;
  let lost = false;
  await p.route("**/api/work", async (r) => {
    const body = r.request().postDataJSON().action;
    if (body.op === "check" && body.command.action === "start") {
      launches++;
      const response = await r.fetch();
      assert(response.ok());
      lost = true;
      await r.abort();
    } else if (lost && body.op === "git") await r.abort();
    else await r.continue();
  });
  const output = join(repo, ".git/count");
  await button(p, "Changes").tap();
  await button(p, "Run check").tap();
  await field(p, "Check command").fill("printf 1 >> .git/count; echo verified");
  await button(p, "Run on studio").tap();
  await until(() => fs.existsSync(output));
  assert.equal(fs.readFileSync(output, "utf8"), "1");
  lost = false;
  await p.reload();
  await p.locator(".run-output").filter({ hasText: "verified" }).waitFor({ timeout: 14000 });
  await p.getByText("Passed", { exact: true }).waitFor();
  await noOverflow(p);
  await lab.shot(p, "confirmed-check");
  await p.evaluate(() => window.dispatchEvent(new Event("online")));
  await delay(500);
  assert.equal(fs.readFileSync(output, "utf8"), "1");
  assert.equal(launches, 1);
  assert.equal(await resolved(), 1);
  assert.equal(sends, 1);
  // A late host reply must not navigate away from work opened in the meantime.
  await p.unroute("**/api/work");
  await button(p, "Back to checks").tap();
  let release,
    accepted = false,
    delivered = false;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  await p.route("**/api/work", async (r) => {
    const { action } = r.request().postDataJSON();
    if (action.op !== "check" || action.command.action !== "start") return r.continue();
    launches++;
    const response = await r.fetch();
    assert(response.ok());
    accepted = true;
    await gate;
    await r.fulfill({ response });
    delivered = true;
  });
  await field(p, "Check command").fill("printf 2 >> .git/count; echo second-check");
  await button(p, "Run on studio").tap();
  await until(() => accepted);
  await button(p, "Files").tap();
  const browsing = field(p, "Find files");
  await browsing.waitFor();
  release();
  await until(() => delivered);
  await delay(500);
  assert(await browsing.isVisible(), "A late command reply stole the phone view");
  await button(p, "Changes").tap();
  await p.locator(".run-output").filter({ hasText: "second-check" }).waitFor();
  assert.equal(fs.readFileSync(output, "utf8"), "12");
  assert.equal(launches, 2);
  console.log(
    "Lost a decision response and command receipt. Reload and delayed receipts preserved the conversation, file browser and one execution per command."
  );
});
