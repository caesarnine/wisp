// Deterministic local stream-json subprocess for the phone acceptance test.
// No SDK, credentials, model calls, shell execution or access to real checkouts.
const { join, fs, assert } = require("./lab.cjs");
function setupAgent({ bin, write }) {
  const path = join(bin, "claude");
  write(path, "#!" + process.execPath + "\n(" + simulate.toString() + ")();\n");
  fs.chmodSync(path, 0o755);
  fs.symlinkSync(process.execPath, join(bin, "node"));
  return { WISP_CLAUDE_BIN: path };
}

function simulate() {
  const fs = require("node:fs"),
    { join } = require("node:path"),
    assert = require("node:assert/strict");
  const args = process.argv.slice(2);
  const emit = (o) => console.log(JSON.stringify(o));
  if (args[0] === "--version") return console.log("2.1.0 (fixture)");
  if (args[0] === "auth" && args[1] === "status") return emit({ loggedIn: true, apiProvider: "Local test only" });
  assert(args.includes("stream-json"));
  const lab = fs.realpathSync(join(__dirname, ".."));
  const cwd = process.cwd();
  assert(cwd.startsWith(lab + "/studio/") || cwd.startsWith(lab + "/staging/"));
  const dirs = [];
  if (args.includes("--add-dir"))
    for (const path of args.slice(args.indexOf("--add-dir") + 1)) {
      if (path.startsWith("--")) break;
      assert(fs.realpathSync(path).startsWith(lab + "/"));
      dirs.push(path);
    }
  const log = (event) => fs.appendFileSync(join(lab, "agent-actions"), JSON.stringify({ cwd, ...event }) + "\n");
  const put = (path, text) => {
    assert(fs.realpathSync(".").startsWith(lab + "/"));
    assert(!fs.existsSync(path) || fs.realpathSync(path).startsWith(cwd + "/"));
    fs.writeFileSync(path, text);
    log({ file: path });
  };
  const stream = (text) =>
    emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } });
  const finish = (text) => {
    stream(text);
    emit({
      type: "result",
      subtype: "success",
      stop_reason: "end_turn",
      usage: { input_tokens: 68, output_tokens: 34 },
    });
  };
  const id = args.includes("--resume") ? args[args.indexOf("--resume") + 1] : require("node:crypto").randomUUID();
  emit({ type: "system", subtype: "init", session_id: id, model: "sonnet" });
  let pending = false;
  const question = "What should the call to action say?";
  const front = (correct) =>
    'function price({ monthly_cents }) {\n  return "$" + ' +
    (correct ? "monthly_cents / 100" : "monthly_cents") +
    ' + " / month";\n}\n\nmodule.exports = { price, action: "Subscribe" };\n';
  require("node:readline")
    .createInterface({ input: process.stdin })
    .on("line", (line) => {
      const msg = JSON.parse(line);
      if (msg.type === "control_response" && pending) {
        assert.equal(msg.response.response.behavior, "allow");
        assert.equal(msg.response.response.updatedInput.answers[question], "Subscribe");
        pending = false;
        put("pricing.cjs", front(false));
        put("private.txt", "Internal note. Leave on Studio.\n");
        return finish(
          "The price card now uses the API’s monthly amount and a **Subscribe** button. The frontend check is ready to run."
        );
      }
      if (msg.type !== "user") return;
      const text = msg.message.content.find((c) => c.type === "text").text;
      const image = msg.message.content.some((c) => c.type === "image" && c.source.data.length > 150);
      log({ text, image, dirs, id });
      if (text.startsWith("Add subscription billing")) {
        assert(image, "The pricing screenshot must reach the subprocess.");
        return finish(
          "## Subscription billing\n\nThe screenshot shows **Team at $19 per month**. I’d split this into two changes.\n\n1. Return a monthly amount in cents from the API.\n2. Use that amount on the pricing page and add a Subscribe button.\n\nCheck each repo, then test the page against a real API response."
        );
      }
      if (text.includes("Implement the backend")) {
        assert.equal(JSON.parse(fs.readFileSync("plan.json", "utf8")).monthly_cents, 1900);
        put(
          "billing.py",
          'import json\nfrom pathlib import Path\n\n\ndef subscription():\n    plan = json.loads(Path("plan.json").read_text())\n    return {"id": plan["id"], "monthly_cents": plan["monthly_cents"]}\n'
        );
        put("private.txt", "Internal note. Leave on Studio.\n");
        return finish(
          "The API now reads the Team plan from " +
            String.fromCharCode(96) +
            "plan.json" +
            String.fromCharCode(96) +
            " and returns 1,900 cents. I left the local note out of the implementation."
        );
      }
      if (text.includes("Build the pricing page")) return stream("I’m wiring up the Team price. ");
      if (text.includes("Show monthly prices")) {
        pending = true;
        return emit({
          type: "control_request",
          request_id: "choose_cta",
          request: {
            subtype: "can_use_tool",
            tool_name: "AskUserQuestion",
            input: {
              questions: [
                {
                  header: "Pricing page",
                  question,
                  options: [
                    { label: "Subscribe", description: "Start a monthly plan" },
                    { label: "Start trial", description: "Begin with a trial" },
                  ],
                },
              ],
            },
          },
        });
      }
      if (text.includes("Expected $19 / month") && text.includes("exit")) {
        put("pricing.cjs", front(true));
        return finish(
          "Fixed the unit conversion. **1,900 cents now renders as $19 / month.** The frontend check can run again."
        );
      }
      if (text.includes("Use a named constant")) {
        assert(text.includes("pricing.cjs:2"));
        put(
          "pricing.cjs",
          front(true)
            .replace("  return", "  const centsPerDollar = 100;\n  return")
            .replace(" / 100", " / centsPerDollar")
        );
        return finish("Named the conversion factor and kept the monthly price unchanged.");
      }
      if (text.includes("Check both folders")) {
        assert.equal(dirs.length, 1);
        assert(text.includes(dirs[0]));
        assert(fs.existsSync(join(dirs[0], "pricing.cjs")));
        return finish("Both authorized folders are available to this agent.");
      }
      if (text.includes("Suggest the SDK")) {
        void (async () => {
          assert.equal(dirs.length, 0);
          const env = process.env;
          const url = new URL("/api/mcp/call", env.WISP_DAEMON_URL);
          assert.equal(url.hostname, "127.0.0.1");
          const send = (name, token = env.WISP_MCP_TOKEN) =>
            fetch(url, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-wisp-session": env.WISP_SESSION_ID,
                "x-wisp-mcp-token": token,
              },
              body: JSON.stringify({
                tool: "wisp_suggest_workspace",
                arguments: { name, reason: "The SDK owns the billing response type." },
              }),
            });
          assert.equal((await send("shared-sdk", "invalid")).status, 401);
          assert.equal((await send("/other/folder")).status, 400);
          const proposal = await send("shared-sdk");
          assert(proposal.ok);
          assert.equal((await proposal.json()).access_granted, false);
          finish("I proposed the SDK. You can select the right checkout.");
        })();
        return;
      }
      if (text.includes("Verify primary only")) {
        assert.equal(dirs.length, 0);
        return finish("The additional folder is no longer supplied.");
      }
      return finish("Ready to review the selected changes on this host.");
    });
}
module.exports = { setupAgent };
