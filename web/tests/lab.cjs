// Shared local fixture. No real agent credentials, remotes or user repositories.
const { chromium, webkit } = require("playwright");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { spawn, execFileSync } = require("node:child_process");
const { join, resolve } = require("node:path");
const { tmpdir } = require("node:os");
const { createServer } = require("node:net");
const { setTimeout: delay } = require("node:timers/promises");

const binary = resolve(process.env.WISP_BIN || join(__dirname, "../../target/debug/wisp"));
async function freePort() {
  const socket = createServer();
  await new Promise((ok) => socket.listen(0, "127.0.0.1", ok));
  const port = socket.address().port;
  await new Promise((ok) => socket.close(ok));
  return port;
}
async function api(url, body, method = "POST") {
  const res = await fetch(
    url,
    body === undefined
      ? {}
      : {
          method,
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }
  );
  if (!res.ok) throw new Error(res.status + " " + url + " " + (await res.text()));
  return res.json();
}
async function until(check, message = "Condition not met", timeout = 12000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try {
      const value = await check();
      if (value) return value;
    } catch (e) {
      last = e;
    }
    await delay(50);
  }
  throw new Error(message + (last ? "\n" + last.message : ""));
}
async function stop(proc) {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  const done = new Promise((ok) => proc.once("exit", ok));
  if (proc.kill()) await done;
}
async function runLab(name, exercise) {
  const tmp = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "wisp-" + name + "-")));
  const bin = join(tmp, "bin");
  fs.mkdirSync(bin);
  const children = [],
    errors = [],
    pages = [];
  const env = {
    HOME: tmp,
    PATH: bin + ":/usr/bin:/bin",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "Wisp Test",
    GIT_AUTHOR_EMAIL: "dev@example.test",
    GIT_COMMITTER_NAME: "Wisp Test",
    GIT_COMMITTER_EMAIL: "dev@example.test",
    RUST_LOG: "warn",
    SHELL: "/bin/sh",
  };
  let browser, profile;
  const git = (dir, ...args) =>
    execFileSync("git", args, { cwd: dir, env, encoding: "utf8", stdio: "pipe" }).trim();
  const write = (file, contents) => {
    fs.mkdirSync(require("node:path").dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
  };
  const repo = (folder, files = { "readme.md": "Notes\n" }) => {
    fs.mkdirSync(folder, { recursive: true });
    git(folder, "init", "-q", "-b", "main");
    for (const [file, content] of Object.entries(files)) write(join(folder, file), content);
    git(folder, "add", ".");
    git(folder, "commit", "-qm", "Initial");
    return folder;
  };
  const shots = process.env.WISP_SHOTS;
  if (shots) fs.mkdirSync(shots, { recursive: true });
  const shot = async (page, label) => {
    if (shots) await page.screenshot({ path: join(shots, label + ".png"), animations: "disabled" });
  };
  const daemon = async (label, opts = {}) => {
    const home = join(tmp, label);
    fs.mkdirSync(home, { recursive: true });
    const addr = "127.0.0.1:" + (opts.port || (await freePort()));
    const proc = spawn(
      opts.binary || binary,
      [
        "daemon",
        ...(opts.relay ? ["--private-relay-url", opts.relay] : ["--local-only"]),
        "--bind",
        addr,
        "--node-name",
        label,
        "--db",
        join(home, "db"),
        ...(opts.args || []),
      ],
      { cwd: opts.cwd || home, env: { ...env, HOME: home, ...opts.env }, stdio: ["ignore", "ignore", "inherit"] }
    );
    children.push(proc);
    const url = "http://" + addr;
    const info = await until(() => api(url + "/api/info"), "Could not start " + label);
    const call = (path, body, method) => api(url + "/api/" + path, body, method);
    const work = (action, node_id = info.node_id) => call("work", { node_id, action });
    const cli = (...args) =>
      JSON.parse(
        execFileSync(binary, ["--daemon", url, ...args], { env: { ...env, HOME: home }, encoding: "utf8" })
      );
    return {
      url,
      home,
      proc,
      info,
      call,
      work,
      cli,
      stop: () => stop(proc),
      create: (props) =>
        call("sessions", { driver: "mock", permission_mode: "ask", workspace: { path: home }, ...props }),
    };
  };
  const pair = async (host, worker) => {
    const { ticket } = await host.call("pair", { role: "server" });
    await worker.call("join", { ticket });
    await until(
      async () => (await host.call("peers")).some((p) => p.endpoint_id === worker.info.node_id && p.online),
      "Peer did not connect"
    );
  };
  const page = async (host, width = 390, height = 844, theme = "light", opts = {}) => {
    const m = width < 768;
    const { persistent, ...options } = opts;
    const settings = { viewport: { width, height }, hasTouch: m, isMobile: m, colorScheme: theme, ...options };
    if (persistent)
      profile = await chromium.launchPersistentContext(join(tmp, "test-profile"), {
        ...settings,
        executablePath: process.env.CHROME_BIN || undefined,
        headless: true,
      });
    const p = persistent ? profile.pages()[0] : await browser.newPage(settings);
    pages.push(p);
    if (process.env.WISP_WEB_DIST && host.info) {
      // Use a fresh local Vite production build while iterating on the UI.
      // Keep the document's address space intact so Chrome sees a loopback
      // document when opening the daemon's real /ws and terminal sockets.
      const assets = join(__dirname, "../dist/assets");
      const names = fs.readdirSync(assets);
      await p.route(/^http:\/\/127\.0\.0\.1:\d+\/assets\/[\w.-]+$/, (route) => {
        const name = new URL(route.request().url()).pathname.split("/").pop();
        const file = names.includes(name)
          ? name
          : names.find(
              (n) => n.split("-")[0] === name.split("-")[0] && n.split(".").pop() === name.split(".").pop()
            );
        // Lazy chunks import the canonical Vite entry by its new hash. Load
        // it once even if the embedded HTML still points at a prior build.
        if (file && file !== name && name.startsWith("index-") && name.endsWith(".js"))
          return route.fulfill({ contentType: "application/javascript", body: 'import "/assets/' + file + '";' });
        return file ? route.fulfill({ path: join(assets, file) }) : route.continue();
      });
    }
    p.setDefaultTimeout(7500);
    p.on("pageerror", (e) => {
      errors.push(String(e));
      console.error(e);
    });
    await p.goto(host.url, { waitUntil: "domcontentloaded" });
    return p;
  };
  try {
    browser =
      process.env.WISP_ENGINE === "webkit"
        ? await webkit.launch({ headless: true })
        : await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined, headless: true });
    await exercise({ tmp, bin, env, git, repo, write, daemon, pair, page, browser, shot, children });
    assert.deepEqual(errors, []);
    console.log("PASS " + name);
  } catch (err) {
    console.error(err);
    for (const [i, p] of pages.entries())
      if (!p.isClosed()) {
        console.error(
          (
            await p
              .locator("body")
              .innerText()
              .catch(() => "")
          ).slice(-1700)
        );
        await shot(p, name + "-failure-" + i).catch(() => {});
      }
    process.exitCode = 1;
  } finally {
    await profile?.close();
    await browser?.close();
    for (const proc of children.reverse()) await stop(proc);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
const button = (p, name) => p.getByRole("button", { name, exact: true });
const field = (p, name) => p.getByLabel(name, { exact: true });
const noOverflow = async (p) =>
  assert(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "Body overflow");
// Touch paths use tap. Desktop coverage can exercise keyboard-only activation.
const activate = (locator) => (process.env.WISP_KEYBOARD ? locator.press("Enter") : locator.click());
module.exports = { activate, runLab, api, freePort, until, button, field, noOverflow, delay, assert, fs, join };
