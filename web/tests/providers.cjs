// Model selection is tested at the wire, not just by reading a menu.
const { activate, runLab, button, field, join, until, assert, noOverflow } = require("./lab.cjs");
const { setup } = require("./model-provider.cjs");
const values = (select) => select.locator("option").evaluateAll((rows) => rows.map((r) => r.value));
runLab("providers", async (lab) => {
  const { daemon, page, shot, write } = lab;
  const { env, trace, release } = setup(lab);
  // When the only installed CLI is signed out, a normal task must not
  // silently run on the simulator. Recovery must retain the unsent text.
  const signIn = join(lab.tmp, "sign-in");
  const missing = join(lab.bin, "missing");
  const fresh = await daemon("locked", {
    env: { ...env, WISP_CODEX_BIN: missing, WISP_ANTIGRAVITY_BIN: missing, NEEDS_SETUP: signIn },
  });
  const ready = await page(fresh, 1300, 810);
  await activate(button(ready, "New task"));
  await field(ready, "Objective").fill("Keep this until sign-in");
  await activate(button(ready, "Agent settings"));
  const initial = field(ready, "Agent");
  await initial.locator('option[value="claude"]:disabled').waitFor({ state: "attached" });
  assert.equal(await initial.inputValue(), "");
  assert(await button(ready, "Send objective").isDisabled());
  assert.equal((await fresh.call("sessions")).length, 0);
  await shot(ready, "waiting-for-provider");
  write(signIn, "ok");
  await activate(button(ready, "Refresh models"));
  await until(async () => (await initial.inputValue()) === "claude", "Pick the real agent after sign-in");
  assert.equal(await field(ready, "Objective").inputValue(), "Keep this until sign-in");
  assert(await button(ready, "Send objective").isEnabled());
  await ready.close();
  await fresh.stop();
  const host = await daemon("studio", { env });
  assert.equal(host.info.settings.default_permission_mode, "auto");
  const catalogs = await host.call("drivers/refresh", {});
  const provider = (name) => catalogs.find((d) => d.name === name);
  const ids = (name) => provider(name).models.map((m) => m.id);
  const codexModels = [
    "gpt-6.3-astra",
    "gpt-6.2-sol",
    "gpt-6.2-astra",
    "gpt-6.1-terra",
    "gpt-6.1-sol",
    "gpt-6-astra",
    "gpt-6-sol",
  ];
  assert.deepEqual(ids("codex"), codexModels);
  assert.deepEqual(ids("claude"), ["sonnet", "haiku"]);
  assert.deepEqual(ids("antigravity"), ["gemini-4-carbon", "gemini-4-neon", "gemini-helium"]);
  for (const name of ["codex", "claude", "antigravity"]) {
    assert.equal(provider(name).model_source, "cli");
    assert(provider(name).model_checked_at_ms > 0);
  }
  const p = await page(host, 1360, 865, "light", { serviceWorkers: "block" });
  const choose = async (driver) => field(p, "Agent").selectOption(driver);
  const settings = () => activate(button(p, "Agent settings"));
  const model = field(p, "Model"),
    effort = field(p, "Effort"),
    approvals = field(p, "Approvals");
  const records = () => host.call("sessions");
  const session = async (title) => (await records()).find((s) => s.title === title);
  const launch = async (title) => {
    await activate(button(p, "Done"));
    await field(p, "Objective").fill(title);
    await activate(button(p, "Send objective"));
    await field(p, "Message agent").waitFor();
    return until(() => session(title));
  };
  await activate(button(p, "New task"));
  await settings();
  await choose("antigravity");
  assert.equal(await approvals.inputValue(), "auto");
  assert.equal(await model.locator("option:checked").innerText(), "Automatic");
  assert.equal(await effort.count(), 0, "An unmarked list conveys no default or guaranteed effort");

  await model.selectOption("gemini-4-carbon");
  assert.deepEqual(await values(effort), ["", "low", "high"]);
  await effort.selectOption("high");
  await model.selectOption("gemini-helium");
  assert.equal(await effort.count(), 0);
  await model.selectOption("gemini-4-neon");
  assert.equal(await effort.inputValue(), "");
  await model.selectOption("gemini-4-carbon");
  await effort.selectOption("high");
  const google = await launch("Confirm the Google selection");
  const received = await until(() => trace().find((r) => r.op === "session/prompt"));
  assert.deepEqual(
    [received.model, received.thought_level, received.mode, received.skipped],
    ["gemini-4-carbon", "high", "auto", false]
  );
  await until(async () => (await session(google.title)).state === "idle");
  await activate(p.locator('button[title="Model: gemini-4-carbon"]'));
  await p.getByText(/Last reported.*gemini-4-carbon.*high/i).waitFor();
  await shot(p, "google-live");
  await activate(p.locator(".model-row").filter({ hasText: "Gemini Helium" }));
  await until(async () => (await session(google.title)).model === "gemini-helium");
  assert(!(await session(google.title)).effort);
  await activate(button(p, "New task").first());
  await settings();
  await choose("claude");
  assert.deepEqual(await values(model), ["", "sonnet", "haiku"]);
  await model.selectOption("sonnet");
  assert((await values(effort)).includes("xhigh"));
  await model.selectOption("haiku");
  assert.equal(await effort.count(), 0);
  write(host.home + "/.claude/settings.json", "{}");
  await activate(button(p, "Refresh models"));
  await until(
    async () => (await values(model)).includes("fable"),
    "CLI refresh should replace the restricted catalog"
  );
  await choose("codex");
  assert.deepEqual(await values(model), ["", ...codexModels, "__custom"]);
  assert((await values(effort)).includes("persistent"));
  await shot(p, "codex-settings");
  const auto = await launch("Test current Codex");
  await until(async () => (await session(auto.title))?.state === "idle");
  const wire = trace().find((r) => r.op === "turn/start");
  assert.equal(wire.model, "gpt-6.3-astra");
  assert.equal(wire.reviewer, "auto_review");
  assert.equal(wire.sandbox, "workspaceWrite");
  const message = field(p, "Message agent");
  await message.fill("Confirm the selected");
  await activate(p.locator('button[title="Choose model"]'));
  const row = (pattern) => p.locator(".model-row").filter({ hasText: pattern });
  await row("GPT-6.2 Sol").waitFor();
  await p.getByText(/Last reported.*gpt-6.3-astra/i).waitFor();
  await shot(p, "codex-live");
  const filter = field(p, "Filter models");
  await filter.fill("unavailable");
  await p.getByText("No matching models").waitFor();
  await filter.fill("6.2 SOL");
  assert.equal(await row("GPT-6.1 Terra").count(), 0);
  await activate(row("GPT-6.2 Sol"));
  await until(async () => (await session(auto.title)).model === "gpt-6.2-sol");
  // The host can commit the change before the picker closes in this tab.
  await p.locator('button[title="Model: gpt-6.2-sol"][aria-expanded="false"]').waitFor();
  assert.equal(await message.inputValue(), "Confirm the selected", "Switching models must keep the draft");
  await message.press("End");
  await message.pressSequentially(" model");
  assert.equal(await message.inputValue(), "Confirm the selected model");
  await activate(button(p, "Send message"));
  await until(() => trace().some((r) => r.op === "turn/start" && r.model === "gpt-6.2-sol"));
  await activate(p.locator('button[title="Model: gpt-6.2-sol"]'));
  await p.getByText(/Last reported.*gpt-6.2-sol/i).waitFor();
  await activate(p.locator('button[title="Model: gpt-6.2-sol"]'));
  await activate(button(p, "New task").first());
  await settings();
  await choose("claude");
  await model.selectOption("sonnet");
  await effort.selectOption("xhigh");
  const claude = await launch("Hold for policy test");
  await until(() => trace().find((r) => r.op === "user" && r.permission === "auto" && r.effort === "xhigh"));
  const perm = p.locator('button[title="Approvals mode for this session"]');
  await activate(perm);
  await activate(row(/^Ask/));
  await until(async () => (await session(claude.title))?.permission_mode === "ask");
  const currentTurn = (await host.work({ op: "overview" })).current_turn[claude.session_id];
  assert.equal(currentTurn.permission, "auto");
  assert.equal(currentTurn.effort, "xhigh");
  const running = p.locator(".turn-configuration").filter({ hasText: /Current turn.*Auto/ });
  await running.waitFor();
  release();
  await until(async () => ["cold", "idle"].includes((await session(claude.title))?.state));
  await running.waitFor({ state: "hidden" });
  assert.equal(await message.inputValue(), "", "The new task must have its own draft");
  await message.pressSequentially("Use the narrower permission");
  assert.equal(await message.inputValue(), "Use the narrower permission");
  await activate(button(p, "Send message"));
  await until(() => trace().find((r) => r.op === "user" && r.permission === "manual"));
  await until(async () => (await session(claude.title)).state === "idle");
  await activate(p.locator('button[title="Model: sonnet"]'));
  await activate(row("Claude Fable"));
  await until(async () => (await session(claude.title)).model === "fable");
  await activate(p.locator('button[title="Model: fable"]'));
  await p.getByText(/Last accepted.*fable/i).waitFor();
  await activate(row("Claude Opus"));
  await p
    .getByRole("alert")
    .filter({ hasText: /not available/ })
    .first()
    .waitFor();
  assert.equal((await session(claude.title)).model, "fable");
  await shot(p, "claude-model-rejected");
  await activate(p.locator('button[title="Model: fable"]'));
  await activate(button(p, "More session actions"));
  await activate(button(p, "Fork session…"));
  await choose("codex");
  assert.equal(await model.inputValue(), "");
  assert.equal(await effort.inputValue(), "");
  await activate(button(p, "Fork"));
  const fork = await until(async () =>
    (await records()).find((s) => s.driver === "codex" && s.session_id !== auto.session_id)
  );
  assert(!fork.model && !fork.effort);
  assert.equal(fork.permission_mode, "auto");
  const failed = await host.create({
    title: "Recover model",
    driver: "codex",
    model: "invalid",
    permission_mode: undefined,
    workspace: { path: "" },
  });
  await activate(p.locator(".task-link").filter({ hasText: failed.title }).first());
  await p.waitForURL(new RegExp(failed.session_id));
  await field(p, "Message agent").fill("Try a supported model");
  await until(() => button(p, "Send message").isEnabled(), "Waiting for the conversation draft");
  await activate(button(p, "Send message"));
  await field(p, "Retry model").waitFor();
  await activate(p.locator('button[title="Model: invalid"]'));
  await activate(row("GPT-6.2 Sol"));
  await until(async () => (await field(p, "Retry model").inputValue()) === "gpt-6.2-sol");
  await activate(button(p, "Retry prompt"));
  await until(async () => (await session(failed.title)).state === "idle");
  assert.equal(
    trace()
      .filter((r) => r.op === "turn/start")
      .at(-1).model,
    "gpt-6.2-sol"
  );
  const phone = await page(host, 360, 750, "dark", { serviceWorkers: "block" });
  await activate(button(phone, "Managers"));
  await activate(phone.locator(".task-link").filter({ hasText: claude.title }).first());
  await activate(button(phone, "Agent settings"));
  await phone.locator(".model-menu").getByText("Claude Fable", { exact: false }).first().waitFor();
  await noOverflow(phone);
  await shot(phone, "models-phone");
  assert(await phone.locator(".model-list").evaluate((el) => el.scrollHeight <= el.clientHeight + 1));
  await activate(phone.locator(".model-row").filter({ hasText: "Claude Sonnet" }));
  await until(async () => (await session(claude.title)).model === "sonnet");
  // A Manager changes harness through the same picker on a phone. It
  // retains one identity while each conversation keeps its own draft.
  await activate(button(p, "New Manager"));
  const create = p.getByRole("dialog", { name: "New Manager" });
  await field(create, "Manager name").fill("Library");
  await field(create, "Agent").selectOption("claude");
  await field(create, "Model").selectOption("sonnet");
  await field(create, "Effort").selectOption("xhigh");
  await field(create, "Approvals").selectOption("ask");
  await activate(create.locator("summary").filter({ hasText: "Avatar, instructions" }));
  await field(create, "Standing instructions").fill("Always use a review branch.");
  await activate(button(create, "Create Manager"));
  await create.waitFor({ state: "detached" });
  const manager = await until(() => session("Library"));
  await p.waitForURL(new RegExp(manager.session_id));
  const overview = () => host.work({ op: "overview" });
  const first = await overview();
  const identity = first.addresses.bindings[manager.session_id];
  assert(identity);
  const draft = "This draft belongs to the Claude conversation";
  await field(p, "Message agent").fill(draft);
  const original = () => host.work({ op: "draft", scope: "agent", id: manager.session_id });
  await until(async () => (await original()).text === draft);

  const handset = await page(host, 390, 844, "light");
  await handset.locator(".quick-managers").getByText("Library", { exact: true }).tap();
  await until(async () => (await field(handset, "Message agent").inputValue()) === draft);
  await button(handset, "Agent settings").tap();
  await handset.locator(".model-row").filter({ hasText: "Change provider" }).tap();
  const next = handset.getByRole("dialog", { name: "New conversation" });
  await field(next, "Agent").selectOption("codex");
  await next.getByText(/Switching providers starts a new chat/).waitFor();
  assert.equal(await field(next, "Approvals").inputValue(), "auto");
  assert.equal(await field(next, "Model").inputValue(), "");
  assert.equal(await field(next, "Effort").inputValue(), "");
  await field(next, "Model").selectOption("gpt-6.2-sol");
  await noOverflow(handset);
  await shot(handset, "manager-provider-switch");
  await button(next, "Start new conversation").tap();
  await next.waitFor({ state: "hidden" });
  const second = await overview();
  const id = second.addresses.inboxes[identity];
  assert.notEqual(id, manager.session_id);
  assert.equal(second.addresses.bindings[id], identity);
  assert.equal(second.addresses.bindings[manager.session_id], identity);
  const continued = (await records()).find((s) => s.session_id === id);
  assert.equal(continued.driver, "codex");
  assert.equal(continued.model, "gpt-6.2-sol");
  assert(!continued.effort);
  assert.equal(continued.permission_mode, "auto");
  assert.equal(first.tasks[manager.thread_id].project_id, second.tasks[continued.thread_id].project_id);
  assert(second.tasks[continued.thread_id].summary.includes(manager.session_id));
  await handset.waitForURL(new RegExp(id));
  assert.equal(await field(handset, "Message agent").inputValue(), "");
  assert.equal((await original()).text, draft);
  await field(handset, "Message agent").fill("Confirm the Library instructions.");
  await button(handset, "Send message").tap();
  const updated = await until(() => trace().find((r) => r.op === "turn/start" && r.manager));
  assert(updated.instructions);
  assert.equal(updated.model, "gpt-6.2-sol");
  assert.equal(updated.reviewer, "auto_review");
  console.log(
    "A phone changed a Manager from Claude to Codex. Identity, instructions, project, original draft and handoff verified."
  );
  console.log(
    "Provider inventories, automatic launch, effort reset, live rejection, policy restart, fork, retry and phone passed."
  );
});
