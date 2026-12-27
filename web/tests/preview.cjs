const { createServer } = require("node:http");
const { showTasks, runLab, assert, until, button, field, noOverflow, join } = require("./lab.cjs");
runLab("preview", async ({ tmp, repo, daemon, pair, page, shot, children }) => {
  const server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html", "set-cookie": "shouldNotReachTheDaemon=1" });
    res.end(
      '<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width"><title>Local fixture</title></head><body><h2>Subscription plans</h2><p>Frontend is ready</p></body></html>'
    );
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  const port = server.address().port;
  try {
    const dir = repo(join(tmp, "builder/web-app"));
    const host = await daemon("studio"),
      worker = await daemon("builder");
    await pair(host, worker);
    const session = await worker.create({ title: "Test pricing page", workspace: { path: dir } });
    await until(async () => (await host.call("sessions")).find((s) => s.session_id === session.session_id));
    const p = await page(host, 390, 844, "light");
    await showTasks(p);
    await p.locator(".task-link").first().tap();
    await button(p, "Overview").first().tap();
    const tab = (name) => button(p.locator("[aria-label=Workbench]"), name);
    await tab("Terminal").tap();
    await button(p, "Open shell").tap();
    await p.locator("[data-status=connected]").waitFor();
    await p.locator(".xterm-helper-textarea").focus();
    await p.keyboard.type("echo http://localhost:" + port + "/");
    await p.keyboard.press("Enter");
    await until(async () => (await worker.work({ op: "overview" })).terminals[0].ports.includes(port));
    await tab("Preview").tap();
    const link = p.locator(".preview-body button").filter({ hasText: ":" + port });
    await link.waitFor();
    assert.equal((await host.call("tunnels")).length, 0);
    await shot(p, "ports");
    await link.tap();
    const frame = p.frameLocator("iframe");
    await frame.getByText("Frontend is ready").waitFor();
    const [tunnel] = await host.call("tunnels");
    assert.equal(tunnel.node_id, worker.info.node_id);
    assert.equal(tunnel.remote_port, port);
    assert.match(tunnel.local_url, /^http:\/\/127\.0\.0\.1:/);
    await button(p, "Direct").tap();
    await frame.getByText("Frontend is ready").waitFor();
    await shot(p, "preview");
    await noOverflow(p);
    const res = await fetch(host.url + tunnel.preview_path);
    assert.equal(res.headers.get("set-cookie"), null);
    assert.match(res.headers.get("content-security-policy"), /sandbox/);
    await button(p, "Close port tunnel").tap();
    await until(async () => (await host.call("tunnels")).length === 0);
    await p.setViewportSize({ width: 1280, height: 790 });
    await field(p, "Port number").fill(String(port));
    await button(p, "Open").click();
    await frame.getByText("Subscription plans").waitFor();
    await shot(p, "preview-desktop");
    console.log(
      "Shell port discovery, explicit loopback-only tunnel, direct and proxied preview, close and desktop reopen verified."
    );
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
