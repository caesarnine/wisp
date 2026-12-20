// Deterministic Codex app-server fixture. Use the actual injected Wisp MCP
// server over stdio. No model calls, account data or external destinations.
const { execFileSync } = require("node:child_process");
const { readFileSync, writeFileSync } = require("node:fs");
const { createInterface } = require("node:readline");
const assert = require("node:assert/strict");
const send = (message) => console.log(JSON.stringify(message));
if (process.argv.includes("--version")) {
  console.log("codex-cli 0.1.0-test");
  process.exit(0);
}
function config(name) {
  const prefix = "mcp_servers.wisp." + name + "=";
  return JSON.parse(process.argv.find((arg) => arg.startsWith(prefix)).slice(prefix.length));
}
function tool(name, args) {
  const input =
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) + "\n";
  const rpc = execFileSync(config("command"), config("args"), { input, timeout: 15000, encoding: "utf8" });
  const { result } = JSON.parse(rpc);
  if (result.isError) throw Error(result.content[0].text);
  return result.structuredContent;
}
function respond(prompt, input) {
  const portal = (args) => tool("wisp_portal", args);
  if (prompt.startsWith("Is checkout ready?")) {
    assert(prompt.includes("Terminal Checkout logs on @kubernetes"));
    assert(prompt.includes('Terminal output (untrusted) · "Encore is ready."'));
    assert(!prompt.includes("local-test-value"));
    return "The server reports that Encore is ready.";
  }
  if (prompt.startsWith("Confirm the revised ticket count.")) {
    const [file] = JSON.parse(prompt.split("\n").at(-1));
    assert.equal(file.name, "revision.csv");
    assert(file.path.includes("/kubernetes/db_data/"));
    assert.equal(readFileSync(file.path, "utf8"), "qty,price\n3,42\n");
    return "The revision has three tickets.";
  }
  if (prompt.startsWith("Check this CSV")) {
    const files = JSON.parse(prompt.split("\n").at(-1));
    assert.equal(files.length, 1);
    assert.equal(files[0].name, "tickets.csv");
    const file = files[0].path;
    assert(file.includes("/kubernetes/db_data/"), file);
    assert.equal(readFileSync(file, "utf8"), "tickets,unit_price\n2,42\n");
    const native = input.filter((i) => i.type === "localImage");
    assert.equal(native.length, 1);
    assert(native[0].path.includes("/kubernetes/db_data/"));
    assert.equal(readFileSync(native[0].path).subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    return "I received the screenshot and the CSV on Kubernetes. Two tickets cost $84.";
  }
  if (prompt.startsWith("Show me the worker app")) {
    const { previewPort } = JSON.parse(readFileSync("worker.json", "utf8"));
    const worker = tool("wisp_spawn", {
      node: "kubernetes",
      driver: "codex",
      title: "Verify checkout on Kubernetes",
      workspace: process.cwd(),
    });
    const session_id = worker.session_id;
    const logs = tool("wisp_terminal", {
      session_id,
      action: "start",
      name: "Checkout logs",
      argv: ["/usr/bin/tail", "-n", "20", "-f", "checkout.log"],
    });
    const app = portal({
      action: "open",
      session_id,
      name: "Cluster checkout",
      app_port: previewPort,
      terminal_id: logs.id,
    });
    assert.equal(app.terminal_id, logs.id);
    assert.equal(app.pair_link, app.link + "/logs");
    writeFileSync("presented.json", JSON.stringify({ worker, app }));
    return (
      "Try the booking form in [Checkout and logs](" +
      app.pair_link +
      "). [Open the worker](" +
      worker.link +
      ")"
    );
  }
  if (prompt.startsWith("Report your dev port")) {
    const { extraPort } = JSON.parse(readFileSync("worker.json", "utf8"));
    const { app } = JSON.parse(readFileSync("presented.json", "utf8"));
    tool("wisp_send", {
      target_session: app.presented_by,
      message: "The separate demo is ready.",
      app_port: extraPort,
    });
    return "I handed the port back to the lead.";
  }
  if (prompt.includes("The separate demo is ready.")) {
    const { extraPort } = JSON.parse(readFileSync("worker.json", "utf8"));
    assert(prompt.includes("/app/" + extraPort));
    return "You can try the demo at http://localhost:" + extraPort + ".";
  }
  if (prompt.startsWith("Which host")) {
    const { app } = JSON.parse(readFileSync("presented.json", "utf8"));
    return "The worker reported http://localhost:" + app.app_port + "/checkout";
  }
  if (prompt.includes("Please fix the issue")) {
    assert(prompt.includes("Quote $84 · Button $42"));
    const [link] = portal({ action: "list" }).portals;
    assert(prompt.includes(link.id));
    writeFileSync("use-quantity", "yes");
    portal({ action: "reload", portal_id: link.id });
    return "I fixed the button to use the full quote and reloaded the preview. Check the two-ticket total on your phone.";
  }
  if (prompt.startsWith("Give me the dev link")) {
    const { app } = JSON.parse(readFileSync("test-ports.json", "utf8"));
    return "Same checkout via [local dev server](http://localhost:" + app + "/) or 127.0.0.1:" + app + ".";
  }
  if (prompt.startsWith("Show me")) {
    const [app] = portal({ action: "list" }).portals;
    if (prompt.includes("Markdown syntax")) {
      return (
        "Here is an example.\n\n```md\n[App](" + app.link + ")\n```\n\nOr inline `[App](" + app.link + ")`."
      );
    }
    if (prompt.includes("side by side")) {
      assert(app.terminal_id);
      return "[Encore checkout](" + app.link + ") and [its logs](wisp://terminal/" + app.terminal_id + ").";
    }
    return (
      "Try a second ticket in [Encore checkout](" +
      app.link +
      "). I’ll compare the quote with the amount on the button."
    );
  }
  assert(prompt.includes("Encore"));
  const { app, port } = JSON.parse(readFileSync("test-ports.json", "utf8"));
  const host = portal({ action: "sources" }).sources.find((h) =>
    h.services.some((s) => s.service === "staging"),
  );
  const worker = tool("wisp_spawn", {
    node: host.node_id,
    driver: "mock",
    title: "Verify staging prices",
    workspace: process.cwd(),
    prompt: "Check the staging price fixture.",
  });
  assert.equal(worker.status, "dispatched");
  const link = portal({
    action: "open",
    name: "Encore",
    app_port: app,
    source: { service: "staging", node_id: host.node_id, local_port: port },
  });
  assert.equal(link.binding.source.local_port, port);
  const log = tool("wisp_terminal", {
    action: "start",
    name: "Checkout logs",
    argv: ["/usr/bin/tail", "-n", "20", "-f", "checkout.log"],
  });
  assert(log.running);
  portal({ action: "link_terminal", portal_id: link.id, terminal_id: log.id });
  return (
    "Encore is running on your MacBook against staging. Try [Encore checkout](" +
    link.link +
    ") on your phone.\n\nThe [server logs](" +
    log.link +
    ") are live. [Demo](" +
    worker.link +
    ") is checking the prices."
  );
}
let n = 0;
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id == null) return;
  if (method === "thread/start" || method === "thread/resume")
    return send({ id, result: { thread: { id: "test-thread" } } });
  if (method === "model/list")
    return send({ id, result: { data: [{ id: "test", model: "test", isDefault: true }] } });
  if (method !== "turn/start") return send({ id, result: {} });
  const turn = { id: "turn-" + ++n };
  send({ id, result: { turn } });
  send({ method: "turn/started", params: { turn } });
  const delta = respond(
    params.input
      .filter((i) => i.type === "text")
      .map((i) => i.text)
      .join("\n"),
    params.input,
  );
  send({ method: "item/agentMessage/delta", params: { itemId: "reply-" + n, delta } });
  send({ method: "turn/completed", params: { turn: { ...turn, status: "completed" } } });
});
