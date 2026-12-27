// Real host stores and transports, deterministic simulator conversations.
const { showTasks, runLab, activate, assert, until, button, field, noOverflow } = require("./lab.cjs");
runLab("messages", async ({ daemon, pair, page, shot }) => {
  const studio = await daemon("studio"),
    builder = await daemon("builder");
  await pair(studio, builder);
  const token = "proration boundary";
  // Populate both SQLite stores through Wisp. No fake results or client-side
  // history injection for the cross-host and archived conversation cases.
  for (let i = 0; i < 22; i++) {
    const host = i % 2 ? studio : builder;
    const s = await host.create({
      title: "Invoice research " + (i + 1),
      initial_prompt:
        "Check the invoice retry window for customer " +
        (i + 1) +
        "." +
        (i === 1
          ? " The renewal grace period is five days." +
            " Reference details.".repeat(32) +
            " The cancellation period is two days."
          : ""),
    });
    if (i === 0)
      await host.work({ op: "save_task", session_id: s.session_id, task: { title: s.title, archived: true } });
  }
  const past = await builder.create({
    title: "Check the renewal window",
    initial_prompt: "Keep the proration boundary at midnight UTC, even in Tokyo.",
  });
  const active = await studio.create({
    title: "Billing settings",
    initial_prompt: "Where is the proration boundary shown?",
  });
  const events = (host, s) => host.call("sessions/" + s.session_id + "/events?after_seq=0");
  const draft = (host, s) => host.work({ op: "draft", scope: "agent", id: s.session_id }).then((r) => r.text);
  const task = (p, title) => p.locator(".task-link").filter({ hasText: title }).first();
  const p = await page(studio, 1366, 854, "dark");
  await activate(task(p, past.title));
  await field(p, "Message agent").fill("Keep this thought for tomorrow.");
  await until(async () => (await draft(builder, past)) === "Keep this thought for tomorrow.");
  await activate(task(p, active.title));
  await field(p, "Message agent").fill("Do not send this draft.");
  await until(async () => (await draft(studio, active)) === "Do not send this draft.");
  await p.keyboard.press("Control+Shift+f");
  const hits = p.locator(".message-hit");
  const started = performance.now();
  await field(p, "Message text").fill("invoice retry window");
  await until(async () => (await hits.count()) === 22, "Expected all 22 decisions");
  const firstSearchMs = Math.round(performance.now() - started);
  const archived = hits.filter({ hasText: "Archived" });
  assert.equal(await archived.count(), 1);
  await activate(archived.locator("[data-search-hit]"));
  await p.locator(".current-match").filter({ hasText: "customer 1." }).waitFor();
  await activate(button(p, "Results"));
  await until(async () => (await hits.count()) === 22);
  await field(p, "Message text").fill(token);
  await until(async () => (await hits.count()) === 2, "missing search results");
  await field(p, "Search machine").selectOption(builder.info.node_id);
  await until(async () => (await hits.count()) === 1);
  await field(p, "Message text").press("ArrowDown");
  assert(await p.locator("[data-search-hit]:focus").count());
  await shot(p, "search-desktop");
  await p.keyboard.press("Enter");
  await p.locator(".current-match").filter({ hasText: "midnight UTC" }).waitFor();
  await activate(button(p, "Results"));
  await until(async () => (await field(p, "Message agent").inputValue()) === "Do not send this draft.");
  await activate(button(p, "Ask this agent"));
  await field(p, "Question").fill("Does February use this rule?");
  await field(p, "Send from").selectOption(active.session_id);
  await activate(button(p, "Search results"));
  await p.locator(".ask-from-hit:focus").waitFor();
  // Activate the restored control as a keyboard user would. Avoid using
  // locator.press here, which would refocus the button and mask a race.
  await p.evaluate(() => new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(ok))));
  assert.equal(await p.locator(".ask-from-hit:focus").count(), 1);
  await p.keyboard.press("Enter");
  assert.equal(await field(p, "Question").inputValue(), "Does February use this rule?");
  await shot(p, "ask-desktop");
  await activate(button(p, "Send question"));
  await button(p, "View conversation").waitFor();
  const sent = async () => (await events(studio, active)).filter((e) => e.kind.type === "envelope_sent");
  await until(async () => (await sent()).length === 1, "Missing outbound question");
  const msg = (await sent())[0].kind.envelope;
  assert.match(msg.body, /midnight UTC/);
  assert.match(msg.body, /Does February/);
  assert(!msg.body.includes("Do not send"));
  await activate(button(p, "View conversation"));
  const phone = await page(studio, 360, 780, "light", { serviceWorkers: "block" });
  await showTasks(phone);
  await task(phone, active.title).tap();
  await button(phone, "More options").tap();
  await button(phone, "Search all messages").tap();
  let drop = true;
  await phone.route("**/api/work", async (route) => {
    const { action, node_id } = route.request().postDataJSON();
    if (drop && action.op === "search_messages" && node_id === builder.info.node_id) {
      return route.abort("failed");
    }
    return route.continue();
  });
  await field(phone, "Message text").fill("proration boundary");
  const issues = phone.locator(".search-issues");
  await issues.getByText(/builder/).waitFor();
  await phone.locator(".message-hit").filter({ hasText: active.title }).first().waitFor();
  assert.equal(await phone.locator(".message-hit").filter({ hasText: past.title }).count(), 0);
  drop = false;
  await button(issues, "Retry").tap();
  await phone.locator(".message-hit").filter({ hasText: past.title }).first().waitFor();
  await issues.waitFor({ state: "detached" });
  const phoneStart = performance.now();
  await field(phone, "Message text").fill("Tokyo");
  const hit = phone.locator(".message-hit").filter({ hasText: "You" }).first();
  await hit.waitFor();
  const phoneSearchMs = Math.round(performance.now() - phoneStart);
  assert.equal((await studio.call("sessions")).length, 24);
  console.log(JSON.stringify({ sessions: 24, hosts: 2, coldSearchMs: firstSearchMs, phoneSearchMs }));
  await noOverflow(phone);
  await shot(phone, "search-phone");
  await button(hit, "Ask this agent").tap();
  await field(phone, "Include this excerpt").tap();
  await field(phone, "Question").fill("How do clocks changing affect this?");
  await noOverflow(phone);
  await shot(phone, "ask-phone");
  let lost = false;
  await phone.route("**/api/work", async (route) => {
    const op = route.request().postDataJSON()?.action;
    if (op?.op === "prompt" && op.command?.action === "submit") {
      assert(!lost, "replayed a question");
      lost = true;
      await route.fetch();
      return route.abort("failed");
    }
    return route.continue();
  });
  await button(phone, "Send question").tap();
  await button(phone, "Check status").tap();
  await button(phone, "View conversation").waitFor();
  assert(lost);
  const matching = async () =>
    (await events(builder, past)).filter(
      (e) => e.kind.type === "prompt_accepted" && e.kind.text.includes("clocks changing")
    );
  await until(async () => (await matching()).length === 1, "Prompt did not reach recipient");
  assert.equal((await matching())[0].kind.text, "How do clocks changing affect this?");
  await button(phone, "View conversation").tap();
  await until(
    async () => (await field(phone, "Message agent").inputValue()) === "Keep this thought for tomorrow."
  );
  assert.equal(await draft(studio, active), "Do not send this draft.");
  assert.equal((await sent()).length, 1);
  await button(phone, "Back to tasks").tap();
  await field(phone, "Search tasks").fill("February");
  await button(phone, "Search messages").tap();
  await phone.locator("mark").first().waitFor();
  await noOverflow(phone);
  await builder.work({
    op: "inbox_policy",
    session_id: past.session_id,
    generation: past.generation,
    expected: false,
    replies_only: true,
  });
  const restricted = await page(studio, 320, 670, "dark");
  await showTasks(restricted);
  await task(restricted, active.title).tap();
  await button(restricted, "More options").tap();
  await button(restricted, "Search all messages").tap();
  await field(restricted, "Message text").fill("clocks changing");
  await button(restricted.locator(".message-hit").filter({ hasText: "You" }).first(), "Ask this agent").tap();
  await field(restricted, "Send from").selectOption(active.session_id);
  await field(restricted, "Question").fill("What about leap years?");
  await restricted.getByText(/only accepts replies/).waitFor();
  assert(await button(restricted, "Send question").isDisabled());
  await field(restricted, "Send from").selectOption("");
  assert(await button(restricted, "Send question").isEnabled());
  await noOverflow(restricted);
  assert.equal((await sent()).length, 1);
  // A failed overview removes the machine from the query. Retry must
  // actually contact it, even before the next periodic host refresh.
  const recovery = await page(studio, 320, 668, "dark", { serviceWorkers: "block" });
  await showTasks(recovery);
  let broken = true;
  let blockedOverview = false;
  await recovery.route("**/api/work", (route) => {
    const { action, node_id } = route.request().postDataJSON();
    if (broken && node_id === builder.info.node_id && action.op === "overview") {
      blockedOverview = true;
      return route.abort("failed");
    }
    return route.continue();
  });
  await recovery.reload();
  // Search the reloaded session list only once the intended host failure is in effect.
  await task(recovery, active.title).waitFor();
  await until(() => blockedOverview, "The recovery test must block an overview request");
  await field(recovery, "Search tasks").fill("clocks changing");
  await button(recovery, "Search messages").tap();
  await recovery
    .locator(".search-issues")
    .getByText(/builder.*Offline/)
    .waitFor();
  broken = false;
  await button(recovery, "Retry").tap();
  const row = recovery.locator("[data-search-hit]").filter({ hasText: "You" }).first();
  await row.waitFor({ timeout: 3500 });
  let missingHistory = true;
  await recovery.route("**/sessions/" + past.session_id + "/events?*", (route) =>
    missingHistory ? route.abort("failed") : route.continue()
  );
  await row.tap();
  await button(recovery, "Retry loading message").waitFor();
  await noOverflow(recovery);
  missingHistory = false;
  await button(recovery, "Retry loading message").tap();
  await recovery.locator(".current-match").filter({ hasText: "clocks changing" }).waitFor();
  await button(recovery, "Results").tap();
  await row.waitFor();
  assert.equal((await matching()).length, 1);
  // Two searches over one long answer reveal different excerpts. Never
  // silently replace the passage the user selected for an unfinished ask.
  await field(recovery, "Message text").fill("renewal grace period");
  await button(recovery.locator(".message-hit").filter({ hasText: "You" }).first(), "Ask this agent").tap();
  await field(recovery, "Question").fill("Is that in working days?");
  await button(recovery, "Search results").tap();
  await field(recovery, "Message text").fill("cancellation period");
  const other = recovery
    .locator(".message-hit")
    .filter({ hasText: "cancellation period" })
    .filter({ hasText: "You" })
    .first();
  await button(other, "Ask this agent").tap();
  assert.equal(await field(recovery, "Question").inputValue(), "Is that in working days?");
  assert.match(await recovery.locator("blockquote").innerText(), /renewal grace period/);
  await button(recovery, "Use current excerpt").tap();
  assert.match(await recovery.locator("blockquote").innerText(), /cancellation period/);
  await noOverflow(recovery);
  console.log(
    "Verified cross-host search, exact message, private and agent questions, draft isolation, lost acknowledgments and failed overview/history recovery"
  );
});
