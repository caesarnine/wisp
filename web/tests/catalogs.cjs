// One running host across a CLI upgrade and changing account catalogs.
// All executables, homes, sign-in markers and application state are disposable.
const { activate, runLab, button, field, join, until, assert, noOverflow } = require("./lab.cjs");
const { setup } = require("./model-provider.cjs");
const values = (select) => select.locator("option").evaluateAll((rows) => rows.map((r) => r.value));

runLab("catalogs", async (lab) => {
  const { daemon, page, shot, write, tmp } = lab;
  const { env, trace } = setup(lab, "studio", { config: false });
  const state = join(tmp, "fixture.json");
  const change = (options) => write(state, JSON.stringify(options));
  change({ codex: "unavailable" });
  const host = await daemon("studio", { env: { ...env, FIXTURE_CATALOG: state, GEMINI_API_KEY: "fixture" } });
  const refresh = async () =>
    Object.fromEntries((await host.call("drivers/refresh", {})).map((d) => [d.name, d]));
  const old = await refresh();
  assert.match(old.codex.version, /0\.130\.0/);
  assert.equal(old.codex.model_source, "cached");
  assert.equal(
    old.codex.models.some((m) => m.is_default),
    false
  );
  assert.deepEqual(
    old.codex.models.map((m) => m.id),
    ["cached-pro", "cached-mini", "cached-basic"]
  );
  assert.equal(old.antigravity.model_source, "cli");
  assert.equal(trace().filter((r) => r.op === "thread/start").length, 0);
  // The first item has high effort. Automatic must not inherit its capabilities.
  await assert.rejects(
    host.create({ driver: "codex", effort: "high", initial_prompt: "Must not launch" }),
    /effort/i
  );
  assert.equal((await host.call("sessions")).length, 0);
  const p = await page(host, 1280, 800);
  const tap = (name) => activate(button(p, name));
  const agent = field(p, "Agent");
  const model = field(p, "Model");
  const effort = field(p, "Effort");
  await tap("New task");
  const draft = "Check the installed CLI before choosing a model";
  await field(p, "Objective").fill(draft);
  await tap("Agent settings");
  await agent.selectOption("codex");
  await p.getByText(/Cached list.*unconfirmed/).waitFor();
  assert.equal(await model.locator("option:checked").innerText(), "Automatic");
  assert.equal(await effort.count(), 0);
  await model.selectOption("cached-pro");
  await effort.selectOption("high");
  await shot(p, "cached-models");
  await model.selectOption("cached-mini");
  assert.deepEqual(await values(effort), ["", "low"]);
  assert.equal(await effort.inputValue(), "");
  await model.selectOption("cached-basic");
  assert.equal(await effort.count(), 0);
  await model.selectOption("");
  change({ version: "0.180.0", codex: "unmarked", google: "unavailable" });
  await tap("Refresh models");
  await p.getByText(/Codex 0\.180\.0/).waitFor();
  await p.getByText(/Live CLI/).waitFor();
  assert.equal(await model.locator("option:checked").innerText(), "Automatic");
  assert.equal(await effort.count(), 0);
  assert((await values(model)).includes("gpt-6.3-astra"));
  assert(!(await values(model)).includes("cached-pro"));
  const fresh = await refresh();
  assert.equal(fresh.antigravity.model_source, "cached");
  assert.deepEqual(fresh.antigravity.models, old.antigravity.models);
  assert.equal(
    fresh.codex.models.some((m) => m.is_default),
    false
  );
  await tap("Done");
  await tap("Send objective");
  await field(p, "Message agent").waitFor();
  const wire = await until(() => trace().find((r) => r.op === "turn/start"));
  for (const request of [trace().find((r) => r.op === "thread/start"), wire]) {
    assert.equal(
      request.model,
      undefined,
      "Automatic must stay with the CLI when there is no marked default"
    );
    assert.equal(request.effort, undefined);
  }
  await until(async () => (await host.call("sessions"))[0].state === "idle");

  // An account change while composing must never substitute another paid model.
  await activate(button(p, "New task").first());
  await field(p, "Objective").fill("Keep the selected recipient and my draft");
  await tap("Agent settings");
  await agent.selectOption("claude");
  await model.selectOption("sonnet");
  await effort.selectOption("high");
  write(join(host.home, ".claude/settings.json"), JSON.stringify({ availableModels: ["haiku"] }));
  change({ version: "0.180.0", codex: "empty", google: "empty" });
  await tap("Refresh models");
  await p.getByText(/sonnet is no longer offered/).waitFor();
  assert.equal(await model.inputValue(), "sonnet");
  assert.equal(await effort.count(), 0);
  assert(await button(p, "Send objective").isDisabled());
  assert.equal(await field(p, "Objective").inputValue(), "Keep the selected recipient and my draft");
  await shot(p, "restricted-model");
  await noOverflow(p);
  await model.selectOption("haiku");
  assert(await button(p, "Send objective").isEnabled());
  assert.equal((await host.call("sessions")).length, 1);
  const restricted = await refresh();
  for (const driver of [restricted.codex, restricted.antigravity]) {
    assert.equal(driver.model_source, "cli");
    assert.deepEqual(driver.models, []);
  }

  // A custom Codex endpoint owns its model IDs, with no first-party discovery.
  write(join(host.home, ".codex/config.toml"), 'model_provider = "company"\nmodel = "internal-v7"\n');
  const count = () => trace().filter((r) => r.op === "model/list").length;
  const previous = count();
  const custom = await refresh();
  assert.equal(custom.codex.model_source, "configured");
  assert.deepEqual(
    custom.codex.models.map((m) => m.id),
    ["internal-v7"]
  );
  assert.equal(count(), previous);
  await agent.selectOption("codex");
  await tap("Refresh models");
  await p.getByText(/Host settings.*unconfirmed/).waitFor();
  assert.equal(await effort.count(), 0);
  await model.selectOption("__custom");
  await field(p, "Custom model ID").fill("internal-v9");
  assert.equal(await effort.count(), 0);
  console.log(
    "Cache, two CLI versions, unmarked and empty inventories, changed account, custom endpoint and Automatic wire values verified."
  );
});
