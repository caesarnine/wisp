// No network or credentials. Exercise discovery and turns through the real driver processes.
const { fs, join } = require("./lab.cjs");
function setup({ bin, tmp, write }, host = "studio", options = {}) {
  const home = join(tmp, host),
    log = join(home, "wire.jsonl");
  for (const name of ["claude", "codex", "agy"]) {
    const file = join(bin, name);
    const children = options[name + "Workers"]?.toString() || "()=>{}";
    write(file, "#!" + process.execPath + "\n(" + mock.toString() + ")(" + children + ");\n");
    fs.chmodSync(file, 0o755);
  }
  const cache = {
    models: [
      {
        slug: "cached-pro",
        display_name: "Cached Pro",
        visibility: "list",
        supported_in_api: true,
        priority: 1,
        default_reasoning_level: "medium",
        supported_reasoning_levels: ["low", "medium", "high", "xhigh"],
      },
      {
        slug: "cached-mini",
        display_name: "Cached Mini",
        visibility: "list",
        supported_in_api: true,
        priority: 2,
        default_reasoning_level: "low",
        supported_reasoning_levels: ["low"],
      },
      {
        slug: "cached-basic",
        display_name: "Basic",
        visibility: "list",
        supported_in_api: true,
        priority: 3,
        supported_reasoning_levels: [],
      },
    ],
  };
  if (options.cache !== false)
    write(join(home, ".codex/models_cache.json"), JSON.stringify(options.cache || cache));
  write(join(home, ".codex/auth.json"), "{}\n");
  if (options.config !== false)
    write(
      join(home, ".codex/config.toml"),
      options.config || 'model = "cached-pro"\nmodel_reasoning_effort = "high"\n'
    );
  write(
    join(home, ".claude/settings.json"),
    JSON.stringify(options.claude || { availableModels: ["sonnet", "haiku"] })
  );
  return {
    env: {
      WISP_CLAUDE_BIN: join(bin, "claude"),
      WISP_CODEX_BIN: join(bin, "codex"),
      WISP_PI_BIN: join(bin, "disabled"),
      WISP_ANTIGRAVITY_BIN: join(bin, "agy"),
      TRACE: log,
    },
    trace: () =>
      fs.existsSync(log)
        ? fs
            .readFileSync(log, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((s) => JSON.parse(s))
        : [],
    release: () => write(join(home, "release"), "ok"),
    cache,
  };
}
async function mock(workers) {
  const fs = require("node:fs"),
    { join, basename } = require("node:path"),
    { randomUUID } = require("node:crypto");
  const name = basename(process.argv[1]);
  // Optional on-disk configuration lets one running daemon see account and
  // CLI changes. Each probe and each driver process gets its own snapshot.
  const catalog = process.env.FIXTURE_CATALOG
    ? JSON.parse(fs.readFileSync(process.env.FIXTURE_CATALOG, "utf8"))
    : {};
  const args = process.argv.slice(2);
  const opt = (s) => (args.includes(s) ? args[args.indexOf(s) + 1] : null);
  const emit = (msg) => console.log(JSON.stringify(msg));
  const log = (row) => fs.appendFileSync(process.env.TRACE, JSON.stringify({ name, ...row }) + "\n");
  if (name === "agy") {
    if (args[0] === "models" && catalog.google === "unavailable") process.exit(1);
    if (args[0] === "models" && catalog.google === "empty") return emit([]);
    if (args[0] === "models")
      return emit(["gemini-4-carbon-high", "gemini-4-carbon-low", "gemini-4-neon-medium", "gemini-helium"]);
    if (args[0] === "--version" || args[0] === "version") return console.log("1.5.27");
    if (args[0] !== "acp") throw Error("Unsupported Google fixture request");
    const sessionId = randomUUID();
    let model = "gemini-4-carbon",
      thought_level = "low",
      mode;
    const options = () => [
      { id: "model", currentValue: model },
      ...(model === "gemini-helium" ? [] : [{ id: "thought_level", currentValue: thought_level }]),
    ];
    for await (const line of require("node:readline").createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      if (id === undefined) continue;
      let result = {};
      if (method === "initialize") result = { protocolVersion: 1, agentCapabilities: { loadSession: true } };
      else if (["session/new", "session/load", "session/resume"].includes(method))
        result = {
          sessionId: params.sessionId || sessionId,
          configOptions: options(),
          modes: { currentModeId: "default", availableModes: [{ id: "auto" }, { id: "default" }] },
        };
      else if (method === "session/set_config_option") {
        if (params.configId === "model") model = params.value;
        if (params.configId === "thought_level") thought_level = params.value;
        result = { configOptions: options() };
      } else if (method === "session/set_mode") {
        mode = params.modeId;
      } else if (method === "session/prompt") {
        log({
          op: method,
          model,
          thought_level,
          mode,
          skipped: args.includes("--dangerously-skip-permissions"),
        });
        emit({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Received " + model + " in " + mode + " mode." },
            },
          },
        });
        result = { stopReason: "end_turn" };
      }
      emit({ jsonrpc: "2.0", id, result });
    }
    return;
  }
  if (args[0] === "--version")
    return console.log(name === "claude" ? "2.1.0 (fixture)" : "codex-cli " + (catalog.version || "0.130.0"));
  if (args[0] === "auth")
    return emit({ loggedIn: !process.env.NEEDS_SETUP || fs.existsSync(process.env.NEEDS_SETUP) });
  if (!args.includes(name === "claude" ? "stream-json" : "app-server")) return;
  let model = opt("--model") || "sonnet";
  const effort = opt("--effort");
  let permission = opt("--permission-mode");
  if (name === "claude" && !args.includes("--safe-mode")) {
    log({ op: "start", model, effort, permission });
    emit({ type: "system", subtype: "init", session_id: opt("--resume") || randomUUID(), model });
  }
  for await (const line of require("node:readline").createInterface({ input: process.stdin })) {
    const { type, message, id, method, params, request, request_id } = JSON.parse(line);
    if (name === "claude") {
      if (type === "control_request") {
        if (request.subtype === "initialize") {
          const models = ["default", "opus", "sonnet", "fable", "haiku"].map((value) => ({
            value,
            displayName: value[0].toUpperCase() + value.slice(1),
            supportsEffort: value !== "haiku",
            supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
          }));
          emit({
            type: "control_response",
            response: { subtype: "success", request_id, response: { models } },
          });
          continue;
        }
        log({ op: request.subtype, model: request.model, mode: request.mode });
        if (request.model === "opus")
          emit({
            type: "control_response",
            response: { subtype: "error", request_id, error: "That selection is not available." },
          });
        else {
          if (request.subtype === "set_model") model = request.model || "sonnet";
          if (request.subtype === "set_permission_mode") permission = request.mode;
          emit({ type: "control_response", response: { subtype: "success", request_id, response: {} } });
        }
        continue;
      }
      if (type !== "user") continue;
      const input = message.content.find((c) => c.type === "text")?.text || "";
      log({
        op: "user",
        model,
        effort,
        permission,
        prior: input.includes("[Context checkpoint"),
        head: input.slice(0, 75),
      });
      if (input.startsWith("Hold"))
        for (let i = 0; i < 400 && !fs.existsSync(join(process.env.HOME, "release")); i++)
          await new Promise((r) => setTimeout(r, 50));
      workers(emit);
      const text =
        "Test driver received " +
        model +
        " at " +
        (effort || "default") +
        " effort with " +
        (permission || "default") +
        " permissions.";
      emit({
        type: "stream_event",
        event: { type: "content_block_delta", delta: { type: "text_delta", text } },
      });
      emit({ type: "result", subtype: "success", stop_reason: "end_turn" });
      continue;
    }
    if (id === undefined) continue;
    log({
      op: method,
      model: params?.model,
      manager: JSON.stringify(params?.input || []).includes("[Wisp Manager]"),
      instructions: JSON.stringify(params?.input || []).includes("Always use a review branch"),
      effort: params?.effort,
      reviewer: params?.approvalsReviewer,
      approval: params?.approvalPolicy,
      sandbox: params?.sandboxPolicy?.type,
    });
    if (method === "model/list") {
      if (catalog.codex === "unavailable") {
        emit({ id, error: { code: -32601, message: "Method not found" } });
        continue;
      }
      if (catalog.codex === "empty") {
        emit({ id, result: { data: [], nextCursor: null } });
        continue;
      }
      const top = {
        id: "astra",
        model: "gpt-6.3-astra",
        displayName: "GPT-6.3 Astra",
        isDefault: catalog.codex !== "unmarked",
        defaultReasoningEffort: "high",
        supportedReasoningEfforts: ["low", "high", "ultra", "persistent"].map((reasoningEffort) => ({
          reasoningEffort,
        })),
      };
      const prev = {
        ...top,
        id: "sol",
        model: "gpt-6.2-sol",
        displayName: "GPT-6.2 Sol",
        isDefault: false,
        upgrade: "astra",
        supportedReasoningEfforts: [{ reasoningEffort: "high" }],
      };
      const others = ["GPT-6.2 Astra", "GPT-6.1 Terra", "GPT-6.1 Sol", "GPT-6 Astra", "GPT-6 Sol"].map(
        (displayName) => {
          const model = displayName.toLowerCase().replace(" ", "-");
          return { ...prev, id: model, model, displayName };
        }
      );
      emit({
        id,
        result: params.cursor
          ? {
              data: [prev, ...others, top, { ...prev, id: "hidden", model: "hidden", hidden: true }],
              nextCursor: null,
            }
          : { data: [top], nextCursor: "more" },
      });
    } else if (method === "thread/start" || method === "thread/resume") {
      emit({
        id,
        result: {
          thread: { id: params.threadId || randomUUID() },
          model: params.model || "gpt-6.3-astra",
          reasoningEffort: "high",
        },
      });
    } else if (method === "turn/start") {
      if (params.model === "cached-mini" || params.model === "invalid") {
        emit({ id, error: { code: -32602, message: "Unavailable model: " + params.model } });
        continue;
      }
      const turn = {
        id: randomUUID(),
        status: "inProgress",
        model: params.model,
        reasoningEffort: params.effort,
      };
      emit({ id, result: { turn } });
      emit({ method: "turn/started", params: { turn } });
      workers(emit, randomUUID, params, turn);
      emit({
        method: "item/agentMessage/delta",
        params: {
          itemId: randomUUID(),
          delta:
            "Test driver received " +
            (params.model || "no model") +
            " and " +
            (params.effort || "no explicit") +
            " effort.",
        },
      });
      emit({ method: "turn/completed", params: { turn: { ...turn, status: "completed" } } });
    } else emit({ id, result: {} });
  }
}
module.exports = { setup };
