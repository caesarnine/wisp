// A standalone, CSP-restricted WebAssembly client on a local Iroh relay.
// No daemon API is hosted or proxied from the app origin.
const { assert, button, until, join, fs, freePort } = require("./lab.cjs");
const { execFileSync, spawn } = require("node:child_process");
const { createServer } = require("node:http");
const { resolve, extname } = require("node:path");

async function startDirect({ tmp, env, children, write }) {
  const port = await freePort(),
    relay = "http://127.0.0.1:" + port;
  const config = join(tmp, "relay.toml");
  write(config, 'http_bind_addr = "127.0.0.1:' + port + '"\nenable_metrics = false\n');
  const program = resolve(process.env.IROH_RELAY_BIN || join(__dirname, "../../target/debug/iroh-relay"));
  const relayServer = spawn(program, ["-c", config], { cwd: tmp, env, stdio: ["ignore", "ignore", "inherit"] });
  children.push(relayServer);
  await until(async () => (await fetch(relay + "/")).ok, "Relay unavailable");
  const web = resolve(__dirname, ".."),
    out = join(tmp, "web");
  const opts = {
    cwd: web,
    env: { ...process.env, VITE_WISP_MODE: "iroh", VITE_WISP_RELAY_URL: relay },
    stdio: "pipe",
  };
  execFileSync(process.execPath, ["node_modules/vite/bin/vite.js", "build", "--outDir", out], opts);
  execFileSync(process.execPath, ["scripts/app-headers.mjs", out], opts);
  const headers = fs.readFileSync(join(out, "_headers"), "utf8");
  const csp = headers.match(/Content-Security-Policy: (.+)/)[1];
  assert(csp.includes("ws://127.0.0.1:" + port));
  assert(!csp.includes("dns.iroh.link"));
  const types = {
    ".js": "text/javascript",
    ".css": "text/css",
    ".wasm": "application/wasm",
    ".html": "text/html",
    ".svg": "image/svg+xml",
    ".webmanifest": "application/manifest+json",
  };
  let leaked = 0;
  const server = createServer((req, res) => {
    const path = new URL(req.url, relay).pathname;
    if (path.startsWith("/api/") || path.startsWith("/ws")) leaked++;
    const file = join(out, path === "/" ? "index.html" : path);
    if (!file.startsWith(out + "/") || !fs.existsSync(file)) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, {
      "content-type": types[extname(file)] || "application/octet-stream",
      "content-security-policy": csp,
    });
    fs.createReadStream(file).pipe(res);
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  const url = "http://127.0.0.1:" + server.address().port;
  return {
    url,
    relay,
    close() {
      server.closeAllConnections();
      server.close();
      assert.equal(leaked, 0, "Browser-direct client should never call a daemon HTTP API");
    },
  };
}

// Connect the phone separately to both hosts. Only the second one grants
// permission to run commands. Neither exposes a daemon route to the browser.
async function pairPhone(lab, first, second, url, ...others) {
  const temporary = !!process.env.WISP_TEMPORARY;
  let phone;
  for (const host of [first, second, ...others]) {
    const ticket = await host.call("pair/web", { role: "client", web_app_url: url });
    if (!phone) phone = await lab.page({ url: ticket.pair_url }, 390, 844);
    else await phone.goto(ticket.pair_url);
    const consent = button(phone, "Connect to @" + host.info.node_name);
    if (temporary && host === first) {
      if (!(await phone.locator(".pair-temporary input").isChecked()))
        await phone.locator(".pair-temporary").tap();
      assert(await phone.getByRole("checkbox", { name: /Forget the key/ }).isChecked());
    }
    await consent.tap({ timeout: 15000 });
    await consent.waitFor({ state: "hidden" });
    assert.equal(new URL(phone.url()).hash, "");
    const client = await until(async () => (await host.call("peers")).find((p) => p.role === "client"));
    if (host === second) host.cli("access", client.endpoint_id, "--allow", "commands");
  }
  if (!temporary) await phone.reload();
  return phone;
}

module.exports = { startDirect, pairPhone };
