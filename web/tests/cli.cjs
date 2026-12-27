const { execFileSync } = require("node:child_process");
const { resolve } = require("node:path");
const { showTasks, runLab, assert, until, join, button, field } = require("./lab.cjs");

runLab("cli", async ({ daemon, repo, env, page, shot }) => {
  const host = await daemon("studio");
  const dir = repo(join(host.home, "payments-api"));
  const bin = resolve(process.env.WISP_BIN || join(__dirname, "../../target/debug/wisp"));
  const opts = { cwd: dir, env: { ...env, HOME: host.home }, encoding: "utf8", timeout: 28000 };
  const command = (...args) => execFileSync(bin, ["--daemon", host.url, ...args], opts);
  const title = "Price plans";
  const spawned = command("spawn", "--driver", "mock", "--title", title);
  const [s] = await host.call("sessions");
  assert(spawned.includes(s.session_id));
  assert.equal(s.workspace_path, dir);
  assert(command("ls").includes(title));
  command("send", s.session_id, "Hello from the CLI");
  const events = () => host.call("sessions/" + s.session_id + "/events?after_seq=0");
  const accepted = async () => (await events()).filter((ev) => ev.kind.type === "prompt_accepted");
  await until(async () => (await accepted()).length === 1 && (await host.call("sessions"))[0].state === "idle");
  execFileSync("python3", [join(__dirname, "tui.py"), bin, host.url], opts);
  await until(async () => (await accepted()).length === 2, "TUI prompt not received");
  const p = await page(host, 375, 800, "light");
  await showTasks(p);
  await p.locator(".task-link").filter({ hasText: title }).first().tap();
  for (const message of ["Hello from the CLI", "Hello from the terminal"])
    await p.getByText(message, { exact: true }).first().waitFor();
  await field(p, "Message agent").fill("Hello from the phone");
  await button(p, "Send message").tap();
  await until(async () => (await accepted()).length === 3);
  assert(command("logs", s.session_id).includes("Hello from the phone"));
  assert.equal((await host.call("sessions")).length, 1);
  await shot(p, "conversation");
  console.log("CLI → PTY TUI (help, palette, resize, send, quit) → 375px → CLI history with one session.");
});
