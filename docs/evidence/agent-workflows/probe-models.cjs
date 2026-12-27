// Inventory a local CLI's clean-profile choices. No user prompts or session creation.
// node probe-models.cjs claude|claude-limited|codex [path-to-executable]
const { execFileSync, spawn } = require("node:child_process");
const { once } = require("node:events");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { createInterface } = require("node:readline");

async function inventory(mode, executable, cwd) {
  const claude = mode !== "codex";
  const env = {
    HOME: cwd,
    CODEX_HOME: cwd,
    CLAUDE_CONFIG_DIR: cwd,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
    PATH: process.env.PATH,
    TERM: "dumb",
  };
  const version = execFileSync(executable, ["--version"], { env, cwd, timeout: 10000, encoding: "utf8" }).trim();
  const args = claude
    ? ["--bare", "--no-session-persistence", "--strict-mcp-config", "-p",
       "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"]
    : ["app-server", "--listen", "stdio://"];
  if (mode === "claude-limited")
    args.push("--settings", JSON.stringify({ availableModels: ["sonnet", "haiku"] }));
  const child = spawn(executable, args, { env, cwd, stdio: ["pipe", "pipe", "ignore"] });
  const closed = once(child, "close");
  const timer = setTimeout(() => child.kill("SIGKILL"), 20000);
  const send = (frame) => child.stdin.write(JSON.stringify(frame) + "\n");
  child.stdin.on("error", () => {}); // An early exit is reported by the reader below.
  const lines = createInterface({ input: child.stdout });
  const models = [];
  let id = 1;
  function list(cursor) {
    send({ id: ++id, method: "model/list", params: { cursor, limit: 100, includeHidden: false } });
  }
  try {
    if (claude) send({ type: "control_request", request_id: "catalog", request: { subtype: "initialize" } });
    else send({
      id,
      method: "initialize",
      params: { clientInfo: { name: "wisp", title: "Wisp", version: "0.5.0" }, capabilities: { experimentalApi: true } },
    });
    for await (const line of lines) {
      const frame = JSON.parse(line);
      if (claude) {
        if (frame.type !== "control_response" || frame.response?.request_id !== "catalog") continue;
        const rows = frame.response.response?.models;
        if (!Array.isArray(rows)) throw new Error("No model list in the Claude initialization response.");
        for (const row of rows)
          models.push({ id: row.value, label: row.displayName, effort: row.supportedEffortLevels });
      } else {
        if (frame.id !== id) continue;
        if (frame.error) throw new Error("Codex catalog request failed with code " + frame.error.code);
        if (id === 1) {
          send({ method: "initialized" });
          list(null);
          continue;
        }
        for (const row of frame.result.data)
          models.push({
            id: row.model,
            default: row.isDefault,
            defaultEffort: row.defaultReasoningEffort,
            effort: row.supportedReasoningEfforts?.map((e) => e.reasoningEffort),
            hasUpgrade: row.upgrade != null,
          });
        if (frame.result.nextCursor) {
          list(frame.result.nextCursor);
          continue;
        }
      }
      return { mode, version, count: models.length, models };
    }
    throw new Error("CLI closed or timed out without returning its model list.");
  } finally {
    lines.close();
    child.stdin.end();
    child.kill();
    await closed;
    clearTimeout(timer);
  }
}

async function main() {
  const [mode, path] = process.argv.slice(2);
  if (!["claude", "claude-limited", "codex"].includes(mode))
    throw new Error("Usage: node probe-models.cjs claude|claude-limited|codex [path-to-executable]");
  const executable = path ? resolve(path) : mode.split("-")[0];
  const cwd = mkdtempSync(join(tmpdir(), "wisp-catalog-"));
  try {
    console.log(JSON.stringify(await inventory(mode, executable, cwd), null, 2));
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
