// Synthetic driver event shapes and two real Git checkouts with identical
// basenames. The last tool selection deliberately differs from the agent.
const { runLab, assert, button, field, join, until, noOverflow } = require("./lab.cjs");
runLab("locations", async ({ daemon, tmp, repo, write, page, shot }) => {
  const relative = "src/price.ts";
  const dirs = ["api", "client"].map((name) => {
    const dir = repo(join(tmp, "studio", name, "service"), { [relative]: "// Original\n" });
    write(
      join(dir, relative),
      Array.from({ length: 510 }, (_, i) => "// " + name + " row " + (i + 1)).join("\n") + "\n"
    );
    return dir;
  });
  const host = await daemon("studio");
  const lead = await host.create({ workspace: { path: dirs[0] }, title: "Introduce new pricing" });
  await host.create({
    workspace: { path: dirs[1] },
    thread_id: lead.thread_id,
    parent_session_id: lead.session_id,
    title: "Frontend review",
  });
  const ids = Object.values((await host.work({ op: "overview" })).checkouts);
  const [api, client] = dirs.map((path) => ids.find((c) => c.path === path).id);
  const history = [
    {
      type: "prompt_accepted",
      source: { node: "studio", label: "Me" },
      text: "Update the plan",
      mode: "follow_up",
      attachments: [],
    },
    {
      type: "tool_call_started",
      call_id: "edit",
      name: "Edit",
      tool_kind: "edit",
      input: { file_path: relative, old_string: "// Original", new_string: "// api row 1" },
    },
    { type: "tool_call_output", call_id: "edit", is_error: false, output: "Updated the pricing table" },
    {
      type: "message_delta",
      channel: "assistant",
      text:
        "Compare `src/price.ts:481` with [the first plan](" +
        dirs[0] +
        "/src/price.ts#L2). Keep `npm test` available.",
    },
    { type: "port_exposed", port: 4204, label: "Pricing demo" },
    { type: "turn_completed", stop_reason: "end_turn" },
  ].map((kind, i) => ({
    kind,
    session_id: lead.session_id,
    generation: 1,
    thread_id: lead.thread_id,
    seq: i + 1,
    timestamp_ms: Date.now() - 6000 + i * 80,
  }));
  for (const width of [375, 1280]) {
    const touch = width === 375;
    const p = await page(host, width, 800, touch ? "dark" : "light", { serviceWorkers: "block" });
    await p.route("**/api/sessions/" + lead.session_id + "/events?*", (r) => {
      const after = +new URL(r.request().url()).searchParams.get("after_seq");
      return r.fulfill({ json: history.slice(after) });
    });
    const hit = (loc) => (touch ? loc.tap() : loc.click());
    const act = (name) => hit(button(p, name).first());
    const region = p.getByRole("region", { name: "Conversation" });
    const choose = field(p, "Working checkout");
    const close = () => act(touch ? "Back to conversation" : "Close panel");
    await p.reload();
    await hit(p.locator(".task-link").filter({ hasText: lead.title }).first());
    await region.locator("[data-wisp-file]").first().waitFor();
    assert.equal(await region.locator("[data-wisp-file]").count(), 2);
    if (!touch) await act("Overview");
    await act("Files");
    await choose.selectOption(client);
    await p.locator(".file-results").getByText(relative).waitFor();
    await close();
    await shot(p, "thread-" + width);
    await hit(button(region, "src/price.ts:481"));
    const at = async (n) => {
      await until(async () => (await field(p, "Line number").inputValue()) === String(n));
      assert.equal(await choose.inputValue(), api);
      assert.match(await p.locator(".code-lines [aria-current=true]").innerText(), new RegExp("api row " + n));
    };
    await at(481);
    await noOverflow(p);
    await shot(p, "jump-" + width);
    if (touch) await close();
    await hit(button(region, "the first plan"));
    await at(2);
    await choose.selectOption(client);
    await close();
    await hit(button(region, "Diff"));
    await field(p, "Changed file").waitFor();
    assert.equal(await choose.inputValue(), api);
    assert.equal(await field(p, "Changed file").inputValue(), relative);
    await p.getByText("// api row 1", { exact: true }).first().waitFor();
    await shot(p, "changes-" + width);
    await choose.selectOption(client);
    await close();
    await hit(region.getByRole("button", { name: /Preview :4204/ }));
    await until(async () => (await field(p, "Port number").inputValue()) === "4204");
    assert.equal(await choose.inputValue(), api);
    assert.equal((await host.call("tunnels")).length, 0);
    await shot(p, "service-" + width);

    // The client checkout answers first. A late response from the API
    // must not steal the keyboard selection from the highlighted file.
    let release;
    const waiting = new Promise((resolve) => {
      release = resolve;
    });
    await p.route("**/api/work", async (route) => {
      const task = route.request().postDataJSON()?.action;
      if (task?.checkout_id === api && task.op === "file" && task.command.query === "price.ts") await waiting;
      await route.continue();
    });
    if (touch) {
      await act("Files");
      await act("Find another file");
    } else await p.keyboard.press("Control+p");
    const input = field(p, "Find a file");
    await input.fill("price.ts:501");
    const options = p.locator(".palette [role=option]");
    const active = p.locator(".palette [role=option][aria-selected=true]");
    await p.getByRole("option", { name: /client\/service.*price.ts.*501/ }).waitFor();
    assert.equal(await options.count(), 1);
    assert.match(await active.getAttribute("aria-label"), /client\/service/);
    release();
    await until(async () => (await options.count()) === 2);
    assert.match(await active.getAttribute("aria-label"), /client\/service/);
    await shot(p, "picker-" + width);
    if (touch) await active.tap();
    else await p.keyboard.press("Enter");
    await until(async () => (await field(p, "Line number").inputValue()) === "501");
    assert.equal(await choose.inputValue(), client);
    assert.match(await p.locator(".code-lines [aria-current=true]").innerText(), /client row 501/);
    if (!touch) {
      await p.keyboard.press("Control+k");
      await field(p, "Search tasks and actions").fill("> find a file");
      await p.keyboard.press("Enter");
      await input.fill("src/price.ts:123");
      await p.getByRole("option", { name: /api\/service.*price.ts.*123/ }).waitFor();
      await until(async () => (await options.count()) === 2);
      if (!/api\/service/.test(await active.getAttribute("aria-label"))) await p.keyboard.press("ArrowUp");
      await p.keyboard.press("Enter");
      await at(123);
    }
  }
  console.log("Markdown, line 481, absolute line 2, tool diff and preview select the originating checkout.");
});
