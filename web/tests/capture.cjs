const { createServer } = require("node:http");
const { showTasks, runLab, assert, until, button, field, noOverflow, join, delay } = require("./lab.cjs");
const { startDirect } = require("./direct-server.cjs");

runLab("capture", async (lab) => {
  const direct = process.env.WISP_DIRECT && (await startDirect(lab));
  let visits = 0;
  const server = createServer(async (req, res) => {
    if (req.url !== "/") {
      res.writeHead(404);
      res.end();
      return;
    }
    visits++;
    await delay(1400);
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(
      "<!DOCTYPE html><html><head><title>Pricing</title><style>body{margin:0;background:#f8faf9;color:#13352f;font:16px system-ui;padding:48px 24px}h1{font-weight:620;letter-spacing:-1px;line-height:1.15}strong{font-size:15px;color:#187665}</style></head><body><strong>ACORN · PLANS</strong><h1>Pick a plan for your team</h1><p>Try all features free for 14 days.</p></body></html>"
    );
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  const port = server.address().port;
  try {
    const dir = lab.repo(join(lab.tmp, "studio/web-app"));
    const host = await lab.daemon("studio", {
      relay: direct?.relay,
      env: { WISP_PREVIEW_BROWSER: process.env.CHROME_BIN },
    });
    await host.create({ title: "Test pricing page", workspace: { path: dir } });
    const overview = await host.work({ op: "overview" });
    assert.equal(overview.can_capture, false);
    const checkout_id = Object.values(overview.checkouts)[0].id;
    const history = async () =>
      (await host.work({ op: "git", checkout_id, command: { action: "summary" } })).validation.items;
    const request = {
      op: "check",
      checkout_id,
      command: { action: "preview", port, desktop: false, request_id: "first" },
    };
    await assert.rejects(host.work(request), /access|permission|denied/i);
    host.cli("access", "local", "--allow", "commands");
    assert((await host.work({ op: "overview" })).can_capture);
    let p;
    if (direct) {
      const ticket = await host.call("pair/web", { role: "client", web_app_url: direct.url });
      p = await lab.page({ url: ticket.pair_url }, 360, 800);
      const consent = button(p, "Connect to @studio");
      await consent.tap({ timeout: 15000 });
      await consent.waitFor({ state: "hidden" });
      const client = await until(async () => (await host.call("peers")).find((p) => p.role === "client"));
      host.cli("access", client.endpoint_id, "--allow", "commands");
      await p.reload();
    } else p = await lab.page(host, 360, 800, "light");
    p.setDefaultTimeout(13000);
    await showTasks(p);
    await p.locator(".task-link").first().tap();
    await button(p, "Overview").first().tap();
    const tab = (name) => button(p.locator("[aria-label=Workbench]"), name);
    await tab("Preview").tap();
    if (!direct) await p.locator(".host-preview summary").first().tap();
    await field(p, "Screenshot port").fill(String(port));
    await button(p, "Capture screenshot").tap();
    await until(async () => (await history())[0]?.status === "running");
    await p.reload();
    const shot = p.locator(".capture-scroll img");
    const done = await until(
      async () => {
        const r = (await history())[0];
        if (r && r.status !== "running") return r;
      },
      "No host capture result",
      35000
    );
    if (done.status !== "passed") {
      const log = await host.work({ op: "check", checkout_id, command: { action: "log", run_id: done.id } });
      console.log(log.output, done.artifact_error);
    }
    assert.equal(done.status, "passed");
    assert.equal(done.artifact.mime, "image/png");
    await shot.waitFor();
    await until(() => shot.evaluate((el) => el.complete && el.naturalWidth === 390 && el.naturalHeight === 844));
    assert.equal((await history()).length, 1);
    assert.equal(visits, 1, "Browser reconnect should not cause another visit");
    assert.equal(lab.git(dir, "status", "--porcelain"), "");
    assert.equal((await host.call("tunnels")).length, 0);
    await shot.scrollIntoViewIfNeeded();
    await noOverflow(p);
    await lab.shot(p, "phone");
    await button(p, "View at actual size").tap();
    await button(p, "Fit screenshot").tap();
    await noOverflow(p);
    await p.setViewportSize({ width: 1320, height: 900 });
    assert.equal(await field(p, "Screenshot port").inputValue(), String(port));
    await p.locator(".host-preview select").first().selectOption("desktop");
    await button(p, "Capture screenshot").click();
    await until(
      () => shot.evaluate((el) => el.complete && el.naturalWidth === 1366 && el.naturalHeight === 900),
      "Expected desktop screenshot",
      30000
    );
    assert.equal((await history()).length, 2);
    assert.equal(visits, 2);
    await lab.shot(p, "desktop");
    await tab("Changes").click();
    await p.getByText("No checks yet", { exact: false }).first().waitFor();
    assert.equal((await host.work({ op: "overview" })).issues.length, 0);
    console.log(
      "Verified " +
        (direct ? "browser-direct" : "daemon") +
        " phone and desktop browser captures, permission check, single visit across reload, no tunnel or checkout changes."
    );
  } finally {
    server.closeAllConnections();
    server.close();
    direct?.close();
  }
});
