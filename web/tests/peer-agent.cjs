#!/usr/bin/env node
// Script only the two agent CLIs. Each one must use the real MCP server from
// its driver configuration. All messages, worktrees and checks are real.
const fs = require("node:fs");
const { join, basename, dirname } = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { createInterface } = require("node:readline");
const assert = require("node:assert/strict");

const claude = basename(process.argv[1]) === "claude";
const args = process.argv.slice(2);
const lab = dirname(__dirname);
const emit = (message) => console.log(JSON.stringify(message));
const trace = (event) => fs.appendFileSync(join(lab, "trace"), JSON.stringify(event) + "\n");

async function connect() {
  assert.equal(new URL(process.env.WISP_DAEMON_URL).hostname, "127.0.0.1");
  const override = (field) => {
    const key = "mcp_servers.wisp." + field + "=";
    return JSON.parse(args.find((arg) => arg.startsWith(key)).slice(key.length));
  };
  const config = claude
    ? JSON.parse(fs.readFileSync(args[args.indexOf("--mcp-config") + 1])).mcpServers.wisp
    : {
        command: override("command"),
        args: override("args"),
        env: { WISP_MCP_TOKEN: override("env.WISP_MCP_TOKEN") },
      };
  assert.equal(config.args[0], "mcp-bridge");
  assert(config.args.includes(process.env.WISP_SESSION_ID));
  assert(config.env.WISP_MCP_TOKEN === process.env.WISP_MCP_TOKEN);
  const bridge = spawn(config.command, config.args, {
    env: { ...config.env, HOME: process.env.HOME, PATH: process.env.PATH },
    stdio: ["pipe", "pipe", "inherit"],
  });
  process.on("exit", () => bridge.kill());
  const lines = createInterface({ input: bridge.stdout })[Symbol.asyncIterator]();
  let id = 0;
  async function rpc(method, params) {
    bridge.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
    const response = JSON.parse((await lines.next()).value);
    assert.equal(response.id, id);
    assert(!response.error);
    return response.result;
  }
  assert.equal(
    (
      await rpc("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "fixture", version: "1" },
      })
    ).serverInfo.name,
    "wisp-mcp"
  );
  bridge.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  const { tools } = await rpc("tools/list", {});
  return async (name, params = {}) => {
    assert(tools.some((tool) => tool.name === name));
    const result = await rpc("tools/call", { name, arguments: params });
    if (result.isError) throw new Error(result.content[0].text);
    trace({ name, id: result.structuredContent.msg_id });
    return result.structuredContent;
  };
}

function check(cwd, expected) {
  assert(fs.realpathSync(cwd).startsWith(join(lab, claude ? "laptop" : "builder") + "/"));
  const result = spawnSync(process.execPath, ["renewal.test.cjs"], { cwd, encoding: "utf8" });
  const output = result.stdout.trim();
  trace({ cwd, tz: process.env.TZ, exit: result.status, output });
  assert.equal(result.status, expected, result.stderr);
  return output;
}

async function implement(text, call) {
  if (text.includes("Review rounding")) {
    const result = await call("wisp_review", { action: "list" });
    const file = result.files.find((f) => f.file === "renewal.ts");
    await call("wisp_review", {
      action: "start",
      line: 1,
      side: "old",
      ...file,
      message: "Should the old rounding behavior stay for legacy invoices?",
    });
    return "I left a question on the old calculation.";
  }
  if (text.includes("Did you change the stored date?")) {
    const [, correlation_id, target_session] = text.match(/msg_id: ([\w-]+), from_session: ([\w-]+)/);
    assert(fs.readFileSync("renewal.cjs", "utf8").includes('timeZone: "UTC"'));
    const sender = async () =>
      (await call("wisp_list_peers")).sessions.find((s) => s.session_id === target_session);
    const inbox = await sender();
    if (inbox.agent_inbox === "replies_only") {
      assert.deepEqual(
        inbox.reply_options.map((m) => m.correlation_id),
        [correlation_id]
      );
      assert(inbox.reply_options[0].expires_at_ms > Date.now());
    }
    await call("wisp_reply", {
      target_session,
      correlation_id,
      message: "Only the display format changed. The stored date stayed the same.",
    });
    if (inbox.agent_inbox === "replies_only") {
      assert.deepEqual((await sender()).reply_options, []);
      trace({ reply_used: correlation_id });
    }
    return "Answered the support question.";
  }
  if (!text.startsWith("[Message from")) {
    assert.match(text, /renewal/i);
    fs.writeFileSync(
      "renewal.test.cjs",
      'const renewal = require("./renewal.cjs");\n' +
        'const actual = renewal("2026-03-01");\n' +
        "console.log(actual);\n" +
        'if (actual !== "March 1") process.exitCode = 1;\n'
    );
    assert.equal(check(".", 0), "March 1");
    const peers = await call("wisp_list_peers");
    assert(peers.profiles.some((peer) => peer.profile.capabilities.includes("pacific-time")));
    const reviewer = await call("wisp_spawn", {
      driver: "codex",
      title: "Date checks",
      workspace: process.env.REVIEW_CHECKOUT,
      required_capabilities: ["pacific-time"],
      attach_workspace: true,
    });
    assert.equal(reviewer.owner_name, "builder");
    assert(reviewer.workspace_blob);
    await call("wisp_send", {
      target_session: reviewer.session_id,
      message: "March 1 in UTC. What do you see in LA?",
    });
    return;
  }
  const target = text.match(/from_session: ([\w-]+)/)[1];
  if (text.includes("February 28")) {
    const path = "renewal.cjs";
    const current = fs.readFileSync(path, "utf8");
    fs.writeFileSync(path, current.replace("    month:", '    timeZone: "UTC",\n    month:'));
    assert.equal(check(".", 0), "March 1");
    const sent = await call("wisp_send", {
      target_session: target,
      message: "I fixed the formatter. Try this patch?",
      attach_workspace: true,
    });
    assert(sent.workspace_blob);
    return;
  }
  assert.match(text, /March 1/);
  return "The formatter now uses UTC for calendar dates. Both checks show **March 1**. The fix and test are ready for review.";
}

async function verify(text, call) {
  if (text.includes("Use wisp_review with host")) {
    const [, host, checkout_id] = text.match(/Use wisp_review with host (\S+) and checkout_id ([\w-]+)/);
    const list = await call("wisp_review", { action: "list", host, checkout_id });
    assert(list.items.length);
    assert(!list.files && !JSON.stringify(list).includes("legacy invoices"), "unrelated review disclosed");
    assert(
      list.items.every((t) => !t.origin),
      "checkout metadata must stay on the invited review host"
    );
    const thread = list.items.find((t) => text.includes(t.id));
    const row = { host, checkout_id, thread_id: thread.id, expected: thread.version };
    if (text.includes("Close when ready")) {
      await call("wisp_review", { ...row, action: "resolve", message: "Covered by the new regression test." });
      return "Resolved the thread.";
    }
    await call("wisp_review", {
      ...row,
      action: "reply",
      message:
        "Round once after the discount. I suggest " +
        String.fromCharCode(96) +
        "Math.round(total * rate)" +
        String.fromCharCode(96) +
        ".",
    });
    return "I’ve proposed a change on the diff.";
  }
  if (text === "Ask the renewal agent what changed.") {
    const { sessions } = await call("wisp_list_peers");
    const peer = sessions.find((s) => s.title === "Renewal fix" && s.owner_name === "laptop");
    await call("wisp_send", { target_session: peer.session_id, message: "Did you change the stored date?" });
    return "I asked the renewal agent.";
  }
  if (text.includes("The stored date stayed the same.")) return "Confirmed the change was display only.";
  const [, correlation_id, target_session] = text.match(/msg_id: ([\w-]+), from_session: ([\w-]+)/);
  const dir = text.match(/Attached workspace materialized at (.+?) \(git_worktree\)/)?.[1];
  const status = await call("wisp_thread_status");
  assert.equal(status.can_spawn, false);
  const output = check(dir || process.cwd(), dir ? 0 : 1);
  const message = dir
    ? "Passed. " + output + " in Los Angeles."
    : output + ". Midnight UTC is still the previous day here.";
  await call("wisp_reply", { target_session, correlation_id, message });
  return message;
}

async function main() {
  if (args[0] === "--version") return console.log(claude ? "2.1.0 (fixture)" : "codex-cli 0.130.0");
  if (args[0] === "auth") return emit({ loggedIn: true });
  if (!args.includes(claude ? "stream-json" : "app-server")) return;
  const call = await connect();
  const uuid = () => require("node:crypto").randomUUID();
  if (claude) emit({ type: "system", subtype: "init", session_id: uuid(), model: "sonnet" });
  for await (const line of createInterface({ input: process.stdin })) {
    const { type, message, id, method, params } = JSON.parse(line);
    if (claude) {
      if (type !== "user") continue;
      const text = await implement(message.content.find((part) => part.type === "text").text, call);
      if (text)
        emit({
          type: "stream_event",
          event: { type: "content_block_delta", delta: { type: "text_delta", text } },
        });
      emit({ type: "result", subtype: "success", stop_reason: "end_turn" });
    } else if (method === "turn/start") {
      const turn = { id: uuid(), status: "inProgress" };
      emit({ id, result: { turn } });
      emit({ method: "turn/started", params: { turn } });
      const delta = await verify(params.input[0].text, call);
      emit({ method: "item/agentMessage/delta", params: { itemId: uuid(), delta } });
      emit({ method: "turn/completed", params: { turn: { ...turn, status: "completed" } } });
    } else if (id !== undefined) {
      const result = method === "thread/start" ? { thread: { id: uuid() } } : { data: [] };
      emit({ id, result });
    }
  }
  process.exit(0);
}
main().catch((error) => {
  trace({ error: error.stack });
  process.exit(1);
});
