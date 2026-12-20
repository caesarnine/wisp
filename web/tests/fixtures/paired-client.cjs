// Optional standalone browser run. Build a disposable static client with
// the test relay as its only relay. Use the production pairing URL flow.
const { spawn } = require("node:child_process");
const { readFileSync, writeFileSync } = require("node:fs");
const { createServer } = require("node:net");
const { join, resolve } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const assert = require("node:assert/strict");

module.exports = async function pairedClient({ tmp, children, servers, api }) {
  const reservation = createServer();
  await new Promise((ok) => reservation.listen(0, "127.0.0.1", ok));
  const bind = "127.0.0.1:" + reservation.address().port;
  const url = "http://" + bind;
  await new Promise((ok) => reservation.close(ok));
  const config = join(tmp, "relay.toml");
  writeFileSync(config, 'http_bind_addr = "' + bind + '"\nenable_metrics = false\n');
  const relay = spawn(process.env.WISP_TEST_RELAY_BIN, ["--dev", "--config-path", config], {
    cwd: tmp,
    env: { HOME: tmp, PATH: "/usr/bin:/bin" },
    stdio: ["ignore", "ignore", "inherit"],
  });
  children.push(relay);
  for (let n = 0; n < 50; n++) {
    if (relay.exitCode !== null) throw new Error("Iroh relay exited early");
    if (await fetch(url).catch(() => null)) break;
    await delay(100);
  }

  const root = resolve(__dirname, "../..");
  const { build, preview } = await import("vite");
  const outDir = join(tmp, "static");
  const options = { root, logLevel: "warn", build: { outDir } };
  process.env.VITE_WISP_MODE = "iroh";
  process.env.VITE_WISP_RELAY_URL = url;
  await build(options);
  const policies = readFileSync(join(root, "public-app/_headers"), "utf8")
    .match(/^  Content-Security-Policy: .+$/gm)
    .map((line) => line.split(": ").slice(1).join(": "));
  const app = await preview({
    ...options,
    preview: { host: "127.0.0.1", port: 0 },
    plugins: [
      {
        name: "test-standalone-headers",
        configurePreviewServer(server) {
          server.middlewares.use((req, res, next) => {
            const policy = req.url.startsWith("/portal/")
              ? policies[1]
              : policies[0].replace(/connect-src [^;]+/, "connect-src 'self' ws://" + bind);
            res.setHeader("Content-Security-Policy", policy);
            next();
          });
        },
      },
    ],
  });
  servers.push(app);
  const origin = "http://127.0.0.1:" + app.httpServer.address().port;
  return {
    url,
    async pair(page, host) {
      const link = await api(host.url + "/api/pair/web", { role: "client", web_app_url: origin });
      assert.equal(new URL(link.pair_url).origin, origin);
      await page.goto(link.pair_url);
      const connect = page.getByRole("button", { name: "Connect to @" + link.node_name });
      await connect.tap();
      await page.getByLabel("Cancel pairing").waitFor({ state: "hidden", timeout: 15000 });
      assert.equal(new URL(page.url()).hash, "");
    },
  };
};
