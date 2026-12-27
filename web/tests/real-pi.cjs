// Real installed Pi CLI, disposable home and a scripted chat-completions
// provider on loopback. The CLI chooses the workspace, calls its own tools
// and resumes its native session. No external model or API key is used.
const { createServer } = require("node:http");
const { execFileSync } = require("node:child_process");
const { showTasks, runLab, assert, fs, join, until, button, field, delay } = require("./lab.cjs");

runLab("real-pi", async ({ tmp, bin, daemon, write, page, shot, pair }) => {
  const pi = process.env.WISP_TEST_PI;
  assert(pi && fs.existsSync(pi), "Set WISP_TEST_PI to the absolute path of an installed Pi CLI");
  const home = join(tmp, "studio");
  const config = join(home, ".pi", "agent");
  fs.symlinkSync(pi, join(bin, "pi"));
  fs.symlinkSync(process.execPath, join(bin, "node"));
  let turns = 0,
    resumed = false,
    result = false,
    carried = false,
    checked = false;
  const requests = [];
  const model = "wisp-fixture";
  const title = "Check the billing calculation";
  const message = "Verified the monthly price with the local CLI.";
  const response = "The original calculation returned nineteen dollars.";
  const movedReply = "I ran the same file successfully on the new host.";
  // Hold back the first tool call until the only browser tab is gone.
  const tabClosed = Promise.withResolvers();
  const tool = (id, name, args) => ({
    index: 0,
    type: "function",
    id,
    function: { name, arguments: JSON.stringify(args) },
  });
  const provider = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
      res.writeHead(404);
      res.end();
      return;
    }
    let raw = "";
    for await (const part of req) raw += part;
    const data = JSON.parse(raw);
    requests.push({ model: data.model, stream: data.stream, tools: data.tools?.map((t) => t.function.name) });
    turns++;
    if (data.model !== model || turns > 6) {
      res.writeHead(400);
      res.end();
      return;
    }
    let calls, text;
    if (turns === 1) {
      await tabClosed.promise;
      calls = [
        tool("call_write", "write", {
          path: "price.cjs",
          content:
            "const cents = 1900;\nconst dollars = cents / 100;\nif (dollars !== 19) process.exit(1);\nconsole.log('WISP_PRICE_OK', dollars);\n",
        }),
      ];
    }
    if (turns === 2) calls = [tool("call_verify", "bash", { command: "node price.cjs" })];
    if (turns === 3) {
      result = data.messages.some(
        (m) => m.role === "tool" && JSON.stringify(m.content).includes("WISP_PRICE_OK 19")
      );
      text = message;
    }
    if (turns === 4) {
      resumed = data.messages.some((m) => m.role === "assistant" && JSON.stringify(m.content).includes(message));
      text = response;
    }
    if (turns === 5) {
      carried = [response, message].every((previous) =>
        data.messages.some((m) => m.role === "assistant" && JSON.stringify(m.content).includes(previous))
      );
      calls = [tool("call_again", "bash", { command: "node price.cjs > moved.log && cat moved.log" })];
    }
    if (turns === 6) {
      checked = data.messages.some(
        (m) =>
          m.role === "tool" &&
          m.tool_call_id === "call_again" &&
          JSON.stringify(m.content).includes("WISP_PRICE_OK 19")
      );
      text = movedReply;
    }
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
    const emit = (delta, finish_reason = null) =>
      res.write(
        "data: " +
          JSON.stringify({
            id: "chatcmpl-local-" + turns,
            created: Math.floor(Date.now() / 1000),
            model,
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta, finish_reason }],
          }) +
          "\n\n"
      );
    emit({ role: "assistant" });
    if (calls) emit({ tool_calls: calls });
    else
      for (const word of text.match(/\S+\s*/g)) {
        emit({ content: word });
        await delay(24);
      }
    emit({}, calls ? "tool_calls" : "stop");
    res.end("data: [DONE]\n\n");
  });
  await new Promise((ok) => provider.listen(0, "127.0.0.1", ok));
  try {
    write(
      join(config, "settings.json"),
      JSON.stringify({ defaultProvider: "fixture", defaultModel: model, defaultThinkingLevel: "off" })
    );
    write(join(config, "auth.json"), "{}");
    write(
      join(config, "models.json"),
      JSON.stringify({
        providers: {
          fixture: {
            api: "openai-completions",
            baseUrl: "http://127.0.0.1:" + provider.address().port + "/v1",
            apiKey: "wisp-local-fixture",
            models: [{ id: model, contextWindow: 32768, maxTokens: 4096 }],
          },
        },
      })
    );
    const env = { PI_CODING_AGENT_DIR: config, PI_SKIP_VERSION_CHECK: "1", PI_OFFLINE: "1", WISP_PI_BIN: pi };
    const version = execFileSync(pi, ["--version"], {
      env: { ...env, HOME: home, PATH: bin + ":/usr/bin:/bin" },
      encoding: "utf8",
    }).trim();
    const studio = await daemon("studio", { env });
    const t0 = performance.now();
    const desktop = await page(studio, 1280, 800);
    await button(desktop, "Start a task").click();
    const settings = button(desktop, "Agent settings");
    await settings.filter({ hasText: /Pi controls tools/ }).waitFor();
    await settings.click();
    const modes = field(desktop, "Approvals");
    assert(await modes.isDisabled());
    assert.deepEqual(await modes.locator("option").allTextContents(), ["Pi controls tools"]);
    await shot(desktop, "pi-permissions");
    await button(desktop, "Done").click();
    await field(desktop, "Objective").fill(
      title + "\nCreate price.cjs, check that 1900 cents converts to 19 dollars, and run it with Node."
    );
    await field(desktop, "Objective").press("Enter");
    const summary = async () => (await studio.call("sessions"))[0];
    const s = await until(async () => await summary());
    const sent = performance.now() - t0;
    assert.equal(s.driver, "pi");
    assert.equal(s.permission_mode ?? null, null);
    assert(s.workspace_path.startsWith(home + "/"));
    assert(s.workspace_path.includes("/scratch/"));
    await until(() => turns === 1, "Pi did not reach the local provider", 22000);
    await shot(desktop, "actual-cli");
    await desktop.close();
    assert(!fs.existsSync(join(s.workspace_path, "price.cjs")));
    tabClosed.resolve();
    await until(async () => result && (await summary()).state === "idle", "Pi stopped with the tab closed", 22000);
    assert.equal(turns, 3);
    assert(result, "Pi did not return the expected local command output");
    assert(fs.existsSync(join(s.workspace_path, "price.cjs")));
    const events = await studio.call("sessions/" + s.session_id + "/events?after_seq=0");
    assert(events.filter((e) => e.kind.type === "tool_call_started").length >= 2);
    const original = await summary();
    assert(original.native_session_id);
    const review = await page(studio, 390, 844);
    await showTasks(review);
    await review.locator(".task-link").filter({ hasText: title }).first().tap();
    await review.getByText(message, { exact: false }).first().waitFor();
    assert(review.url().includes(s.session_id));
    await shot(review, "actual-cli-away");
    await review.close();
    await studio.stop();
    const host = await daemon("studio", { env });
    const phone = await page(host, 375, 812, "dark");
    await showTasks(phone);
    // Search after restart without waking a driver. The first new prompt
    // should resume the exact native session that answered the old question.
    await field(phone, "Search tasks").fill("monthly price");
    await button(phone, "Search messages").tap();
    const found = phone.locator(".message-hit").filter({ hasText: message });
    await found.waitFor();
    assert.equal(turns, 3);
    await shot(phone, "actual-cli-search");
    await button(found, "Ask this agent").tap();
    await field(phone, "Question").fill("What was the result of the original check?");
    await shot(phone, "actual-cli-ask");
    await button(phone, "Send question").tap();
    await button(phone, "View conversation").tap();
    await phone.getByText(response, { exact: false }).first().waitFor({ timeout: 20000 });
    assert.equal(turns, 4);
    assert(resumed, "Pi did not recover the native conversation");
    const [after] = await host.call("sessions");
    assert.equal(after.session_id, s.session_id);
    assert.equal(after.thread_id, s.thread_id);
    assert.equal(after.native_session_id, original.native_session_id);
    assert.equal((await host.work({ op: "overview" })).tasks[s.thread_id].project, "");
    const resumedEvents = await host.call("sessions/" + s.session_id + "/events?after_seq=0");
    assert.equal(
      resumedEvents.filter((e) => e.kind.type === "error").length,
      0,
      "Operator restart reported as a driver failure"
    );
    await shot(phone, "actual-cli-resumed");
    const stagingConfig = join(tmp, "staging/.pi/agent");
    for (const file of ["models.json", "settings.json", "auth.json"]) {
      write(join(stagingConfig, file), fs.readFileSync(join(config, file)));
    }
    const staging = await daemon("staging", { env: { ...env, PI_CODING_AGENT_DIR: stagingConfig } });
    await pair(host, staging);
    await until(async () => (await host.call("sessions"))[0].state === "idle");
    const follow = "Check the same price file here too.";
    const composer = field(phone, "Message agent");
    await composer.fill(follow);
    await until(async () => (await host.work({ op: "draft", scope: "agent", id: s.session_id })).text === follow);
    const tap = (label) => button(phone, label).first().tap();
    await tap("More options");
    await tap("Hand off work");
    await tap("Move this session");
    await tap("Check destination");
    await phone.getByText(/Wisp will try native resume/).waitFor();
    await shot(phone, "move");
    await tap("Move session");
    const moved = await until(
      async () =>
        (await staging.call("sessions")).find(
          (a) => a.session_id === s.session_id && a.owner_node === staging.info.node_id && a.generation === 2
        ),
      "Session not moved"
    );
    assert.equal(moved.thread_id, s.thread_id);
    assert(moved.workspace_path.startsWith(staging.home + "/"));
    assert(fs.existsSync(join(moved.workspace_path, "price.cjs")));
    assert(
      moved.native_session_id?.startsWith(stagingConfig + "/"),
      "Expected native Pi session in the destination profile"
    );
    const history = fs.readFileSync(moved.native_session_id, "utf8");
    assert(history.includes(moved.workspace_path));
    assert(history.includes(response));
    const overview = await staging.work({ op: "overview" });
    assert(overview.scratch.includes(s.session_id));
    assert.equal(overview.tasks[s.thread_id].project, "");
    await until(async () => (await composer.inputValue()) === follow, "Draft did not move");
    await phone.locator(".phone-title").filter({ hasText: "staging" }).waitFor();
    await tap("Send message");
    await phone.getByText(movedReply, { exact: false }).first().waitFor({ timeout: 22000 });
    assert.equal(turns, 6);
    assert(carried && checked, "Moved CLI did not see original messages and verify its new checkout");
    assert.equal(fs.readFileSync(join(moved.workspace_path, "moved.log"), "utf8").trim(), "WISP_PRICE_OK 19");
    assert(!fs.existsSync(join(s.workspace_path, "moved.log")));
    await until(async () =>
      (await staging.call("sessions")).find((entry) => entry.session_id === s.session_id && entry.state === "idle")
    );
    assert.equal(await phone.getByText(/pi exited with status/).count(), 0);
    await shot(phone, "native-moved");
    console.log(
      "Pi " +
        version +
        " · scripted local provider, " +
        turns +
        " requests, three tool calls, native restart and ownership transfer with the synced draft, first task " +
        Math.round(sent) +
        " ms."
    );
  } catch (e) {
    console.error("Local provider request count", requests.length, requests[0]);
    throw e;
  } finally {
    tabClosed.resolve();
    provider.closeAllConnections();
    provider.close();
  }
});
