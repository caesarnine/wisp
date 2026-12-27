const { activate, runLab, button, field, until, assert } = require("./lab.cjs");
const { setup } = require("./model-provider.cjs");
function codex(emit, randomUUID, params, turn) {
  const child = randomUUID(),
    caller = params.threadId || randomUUID();
  const emitItem = (method, item) => emit({ method, params: { threadId: caller, turnId: turn.id, item } });
  const activity = (kind) => {
    const item = {
      type: "subAgentActivity",
      kind,
      id: randomUUID(),
      agentThreadId: child,
      agentPath: "/invoice/reviewer",
      model: "gpt-6.2-sol",
      reasoningEffort: "high",
    };
    emitItem("item/started", item);
    emitItem("item/completed", item);
  };
  const action = (tool, status, message) => {
    const item = {
      type: "collabAgentToolCall",
      id: randomUUID(),
      tool,
      status: "inProgress",
      senderThreadId: caller,
      receiverThreadIds: tool === "spawnAgent" ? [] : [child],
      prompt: tool === "spawnAgent" ? "Check invoice rounding for half cents." : null,
      model: null,
      reasoningEffort: null,
      agentsStates: {},
    };
    emitItem("item/started", item);
    if (tool === "spawnAgent") activity("started");
    emitItem("item/completed", {
      ...item,
      status: "completed",
      receiverThreadIds: [child],
      agentsStates: { [child]: { status, message } },
    });
  };
  action("spawnAgent", "running", null);
  if (JSON.stringify(params).includes("Wait")) {
    action("wait", "completed", "Rounding unresolved.");
    activity("completed");
  }
}
function claude(emit) {
  const frame = (type, parent_tool_use_id, content) =>
    emit({ type, parent_tool_use_id, message: { content } });
  const spawn = (id, desc, prompt) => ({
    type: "tool_use",
    name: "Agent",
    id,
    input: { description: desc, prompt, subagent_type: "reviewer" },
  });
  const result = (id, text) => ({ type: "tool_result", tool_use_id: id, content: text, is_error: false });
  const text = (text) => ({ type: "text", text });
  frame("assistant", null, [spawn("native-a", "Invoice review", "Check the rounding rules.")]);
  frame("assistant", "native-a", [text("I checked the invoice. I asked about half cents.")]);
  frame("assistant", "native-a", [spawn("native-b", "Half-cent review", "Check one rounding case.")]);
  frame("assistant", "native-b", [text("A tie example is $5.125.")]);
  frame("user", "native-a", [result("native-b", "Round to even gives $5.12.")]);
  frame("user", null, [result("native-a", "A tie needs confirmation.")]);
}

runLab("native-subagents", async (lab) => {
  const { page, daemon, shot } = lab;
  const { env } = setup(lab, "studio", { codexWorkers: codex, claudeWorkers: claude });
  const h = await daemon("studio", { env });
  const open = async (title, driver, initial_prompt) => {
    const s = await h.create({ driver, title, workspace: { path: "" }, initial_prompt });
    await until(async () =>
      (await h.call("sessions")).find((x) => x.session_id === s.session_id && x.state === "idle")
    );
    const p = await page(h, 1330, 850, "light", { serviceWorkers: "block" });
    await activate(p.locator(".task-row .task-link").filter({ hasText: title }).first());
    await p
      .getByText(/Test driver received/)
      .first()
      .waitFor();
    const inspect = p.getByRole("button", { name: /subagent.*Inspect/i });
    await inspect.first().waitFor();
    assert.equal(await inspect.count(), 1);
    await activate(inspect);
    await button(p, "Draft to parent").waitFor();
    return p;
  };
  const p = await open("Check with one worker", "codex", "Wait for the invoice reviewer");
  await p.getByText("Rounding unresolved.", { exact: true }).waitFor();
  await p.getByText(/Inside Codex · Read-only · done/).waitFor();
  await shot(p, "native-codex");
  await activate(button(p, "Draft to parent"));
  await until(async () => (await field(p, "Message agent").inputValue()).includes("/invoice/reviewer"));
  const only = await open("Check one open worker", "codex", "Start the invoice reviewer");
  await only.getByText(/Inside Codex · Read-only · working/).waitFor();
  await shot(only, "native-codex-running");
  const example = await open("Review invoice rules", "claude", "Review invoice rules");
  await example.getByText(/Inside Claude · Read-only/).waitFor();
  await activate(button(example, "Half-cent review · Inspect"));
  await example.getByText("A tie example is $5.125.").waitFor();
  await example.getByText("Round to even gives $5.12.").waitFor();
  await shot(example, "native-claude");
  await activate(button(example, "↑ Parent subagent"));
  await example.getByText("A tie needs confirmation.").waitFor();
});
