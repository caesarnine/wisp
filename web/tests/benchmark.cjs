// Same 24-session workload on the released binary and the working tree.
// Use an empty, disposable host. No credentials or model inference required.
const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const { mkdtempSync, writeFileSync, mkdirSync, rmSync } = require("node:fs");
const { spawn, execFileSync } = require("node:child_process");
const { join, resolve } = require("node:path");
const { tmpdir } = require("node:os");
const { createServer } = require("node:net");
const { setTimeout: delay } = require("node:timers/promises");
const dir = process.env.WISP_SHOTS || mkdtempSync(join(tmpdir(), "wisp-measurements-"));
const samples = Number(process.env.WISP_SAMPLES || 7);
assert(Number.isInteger(samples) && samples >= 1 && samples <= 100);
const tmp = mkdtempSync(join(tmpdir(), "wisp-baseline-"));
const repo = join(tmp, "payments-api");
mkdirSync(repo);
const children = [];
const binary = process.env.WISP_BIN || resolve(__dirname, "../../target/debug/wisp");
let browser;
async function api(url, body) {
  const response = await fetch(
    url,
    body
      ? {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }
      : {}
  );
  if (!response.ok) throw new Error(url + " " + (await response.text()));
  return response.json();
}
async function daemon(name) {
  const server = createServer();
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  const addr = "127.0.0.1:" + server.address().port;
  await new Promise((ok) => server.close(ok));
  const home = join(tmp, name);
  mkdirSync(home, { recursive: true });
  const started = performance.now();
  const proc = spawn(
    binary,
    ["daemon", "--local-only", "--bind", addr, "--node-name", name, "--db", join(home, "db")],
    {
      cwd: repo,
      env: { HOME: home, PATH: "/usr/bin:/bin", RUST_LOG: "warn" },
      stdio: ["ignore", "ignore", "inherit"],
    }
  );
  children.push(proc);
  const url = "http://" + addr;
  while (performance.now() - started < 15000 && proc.exitCode === null) {
    await delay(10);
    const info = await api(url + "/api/info").catch(() => null);
    if (info) return { url, ...info, proc, started };
  }
  throw new Error("Could not start isolated daemon " + name);
}
async function stop(proc) {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  const exited = new Promise((ok) => proc.once("exit", ok));
  proc.kill();
  await exited;
}

// Measure a real restart separately, after the browser workload. Approval
// requests expire during restart, so this uses the same stored tasks, idle.
async function measureRestarts(host) {
  await stop(host.proc);
  const results = [];
  for (let i = 0; i < samples; ++i) {
    const next = await daemon("studio");
    const rows = await api(next.url + "/api/sessions");
    const readyMs = performance.now() - next.started;
    assert.equal(rows.length, 24);
    await delay(400);
    const rssKiB = Number(
      execFileSync("ps", ["-p", String(next.proc.pid), "-o", "rss="], { encoding: "utf8" }).trim()
    );
    assert(rssKiB > 0);
    results.push({ readyMs, rssKiB, sessions: rows.length });
    await stop(next.proc);
  }
  const median = (key) => results.map((item) => item[key]).sort((a, b) => a - b)[Math.floor(results.length / 2)];
  console.log({ daemonReadyMs: median("readyMs"), daemonRSSMiB: median("rssKiB") / 1024 });
  writeFileSync(join(dir, "restarts.json"), JSON.stringify(results, null, 2));
}

async function start() {
  mkdirSync(dir, { recursive: true });
  const laptop = await daemon("studio");
  const git = (...args) =>
    execFileSync("git", args, { cwd: repo, env: { PATH: "/usr/bin:/bin", HOME: tmp }, stdio: "pipe" });
  git("init", "-b", "main");
  writeFileSync(join(repo, "checkout.js"), "export const retryLimit = 2;\n");
  git("add", ".");
  git("-c", "user.name=Demo", "-c", "user.email=demo@example.test", "commit", "-m", "start");
  writeFileSync(join(repo, "checkout.js"), "export const retryLimit = 3;\n");
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN, headless: true });
  console.log("Chromium " + browser.version() + " · " + samples + " samples per layout · " + dir);
  const sizes = [
    { width: 1440, height: 900 },
    { width: 390, height: 844 },
  ];
  const shot = (p, name) => p.screenshot({ path: join(dir, name + ".png") });
  for (const viewport of sizes) {
    const page = await browser.newPage({
      viewport,
      isMobile: viewport.width < 500,
      hasTouch: viewport.width < 500,
    });
    await page.goto(laptop.url);
    await delay(650);
    await shot(page, "first-" + viewport.width);
    await page.close();
  }
  const names = [
    "Rotate sample data",
    "Investigate cache invalidation",
    "Review index migration",
    "Update banner copy",
    "Improve account switching",
    "Report sales by country",
    "Review search performance",
    "Email overdue invoices",
    "Add subscription billing",
    "Identify slow endpoints",
    "Update client docs",
    "Audit user preferences",
    "Rename webhook routes",
    "Shorten first response time",
    "Remove unused styles",
    "Design receipt layout",
    "Fix signup loop",
    "Sample production traces",
    "Compare product tiers",
    "Explain currency conversion",
    "Tune pagination",
    "Trace login failures",
    "Regenerate fixtures",
    "Retry declined cards",
  ];
  for (const [i, title] of names.entries()) {
    const session = await api(laptop.url + "/api/sessions", {
      title,
      driver: "mock",
      workspace: { path: repo },
      permission_mode: "ask",
      initial_prompt: i < 8 ? "Approve " + title.toLowerCase() : null,
    });
    if (i >= 8 && i < 18)
      await api(laptop.url + "/api/work", {
        node_id: laptop.node_id,
        action: {
          op: "save_task",
          session_id: session.session_id,
          task: {
            title,
            project: i < 13 ? "Checkout" : "Core platform",
            pinned: i === 8 || i === 12,
            objective: title,
          },
        },
      });
  }
  await delay(1800);
  const metrics = [];
  for (const viewport of sizes) {
    const width = viewport.width;
    const page = await browser.newPage({ viewport, isMobile: width < 500, hasTouch: width < 500 });
    page.setDefaultTimeout(5500);
    page.on("pageerror", (e) => console.error(e));
    const cdps = await page.context().newCDPSession(page);
    await cdps.send("Performance.enable");
    for (let i = 0; i < samples; i++) {
      const t = performance.now();
      await page.goto(laptop.url, { waitUntil: "domcontentloaded" });
      const summary = page
        .locator('.home-block[aria-label="Needs you"] h2, .w-decisions, [data-attention]')
        .first();
      await summary.waitFor();
      const home = !!(await page.locator(".home-page").count());
      if (home) await page.locator('[data-kind="approval"] .action-detail').first().waitFor();
      else
        await page
          .getByText(/Rotate sample data|Retry declined cards|Add subscription billing/i)
          .first()
          .waitFor({ state: "attached" });
      const ready = performance.now() - t;
      const current = home || !!(await page.locator("[data-attention]").count());
      await summary.filter({ hasText: /8/ }).waitFor();
      const allDecisions = performance.now() - t;
      await delay(500);
      if (!i) await shot(page, "busy-" + width);
      await cdps.send("HeapProfiler.collectGarbage");
      const mem = (await cdps.send("Performance.getMetrics")).metrics.find(
        (m) => m.name === "JSHeapUsedSize"
      );
      const height = await summary.evaluate((e) => e.getBoundingClientRect().height);
      if (home && width < 768) await page.locator(".tab-bar").getByRole("button", { name: "Managers" }).tap();
      const search = page
        .locator('[aria-label="Search tasks"]')
        .or(page.getByPlaceholder(/Search (sessions|tasks)/i))
        .first();
      await search.focus();
      const latency = await search.evaluate(async (el) => {
        const t = performance.now();
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, "invoices");
        el.dispatchEvent(new Event("input", { bubbles: true }));
        await new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(ok)));
        return performance.now() - t;
      });
      await delay(100);
      if (!i) await shot(page, "filtered-" + width);
      await search.evaluate((el) => el.blur());
      await page.keyboard.press("!");
      await delay(180);
      const decisionText = (await page.locator("dialog").allTextContents()).join(" ");
      const decision = decisionText.slice(0, 140);
      const matches = /invoices/i.test(decisionText);
      if (current) assert(matches, "Filtered shortcut opened a different task or no task");
      if (!i) await shot(page, "decision-" + width);
      metrics.push({ width, i, ready, allDecisions, latency, heap: mem.value, height, matches, decision });
      await page.keyboard.press("Escape");
      await page.goto("about:blank");
    }
    const values = metrics.filter((m) => m.width === width);
    const median = (k) => values.map((v) => v[k]).sort((a, b) => a - b)[Math.floor(values.length / 2)];
    console.log({
      width,
      readyMs: median("ready"),
      allDecisionsMs: median("allDecisions"),
      filterMs: median("latency"),
      heapMiB: median("heap") / 1048576,
      height: median("height"),
      correctDecisions: values.filter((v) => v.matches).length,
    });
    await page.close();
  }
  writeFileSync(join(dir, "metrics.json"), JSON.stringify(metrics, null, 2));
  if (process.env.WISP_MEASURE_HOST === "1") {
    await browser.close();
    browser = null;
    await measureRestarts(laptop);
  }
}
start()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await browser?.close();
    for (const c of children) await stop(c);
    rmSync(tmp, { recursive: true, force: true });
  });
