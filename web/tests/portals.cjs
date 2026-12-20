// Run with a current debug build of wisp and Playwright available to Node.
const { chromium, webkit } = require("playwright");
const {
  mkdtempSync,
  appendFileSync,
  writeFileSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  realpathSync,
  readFileSync,
} = require("node:fs");
const { spawn } = require("node:child_process");
const { join, resolve } = require("node:path");
const { tmpdir } = require("node:os");
const { createServer, connect } = require("node:net");
const { setTimeout: delay } = require("node:timers/promises");
const assert = require("node:assert/strict");
const tmp = realpathSync(mkdtempSync(join(tmpdir(), "wisp-portals-")));
const repo = join(tmp, "repo");
mkdirSync(repo);
writeFileSync(join(repo, "report.txt"), "example");
writeFileSync(join(repo, "checkout.log"), "Encore is ready.\n");
writeFileSync(join(repo, "use-quantity"), "yes");
const driver = join(tmp, "codex");
writeFileSync(
  driver,
  "#!" + process.execPath + "\n" + readFileSync(join(__dirname, "fixtures/portal-agent.cjs"), "utf8"),
  { mode: 0o700 },
);
const children = [];
const binary = process.env.WISP_BINARY || resolve(__dirname, "../../target/debug/wisp");
async function api(url, body) {
  const response = await fetch(
    url,
    body
      ? {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }
      : {},
  );
  if (!response.ok) throw new Error(url + " " + (await response.text()));
  return response.json();
}
async function daemon(name, relay) {
  const server = createServer();
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  const addr = "127.0.0.1:" + server.address().port;
  await new Promise((ok) => server.close(ok));
  const home = join(tmp, name);
  mkdirSync(home);
  mkdirSync(join(home, ".codex"));
  writeFileSync(join(home, ".codex/auth.json"), '{"test":true}');
  const proc = spawn(
    binary,
    [
      "daemon",
      ...(relay ? ["--relay-url", relay.url] : ["--local-only"]),
      "--bind",
      addr,
      "--node-name",
      name,
      "--db",
      join(home, "db"),
    ],
    {
      cwd: repo,
      env: { HOME: home, PATH: "/usr/bin:/bin", WISP_CODEX_BIN: driver },
      stdio: ["ignore", "ignore", "inherit"],
    },
  );
  children.push(proc);
  const url = "http://" + addr;
  for (let i = 0; i < 150 && proc.exitCode === null; ++i) {
    await delay(100);
    const info = await api(url + "/api/info").catch(() => null);
    if (info) return { url, ...info };
  }
  throw new Error("Could not start isolated daemon " + name);
}
let browser;

const { createServer: http } = require("node:http");
const servers = [];
let desktop, phone;
const button = (page, name) => page.getByRole("button", { name, exact: true });
async function fits(page) {
  const clipped = await page.evaluate(() => {
    const selector =
      ".wc-header, .wc-messages, .wc-compose, .wc-frame, .wc-actions, .wc-sheet-body, .wc-viewer header, .wc-viewer footer, .wl-search, .wl-results, .wl-option, .wl-keys, .wl-termfoot";
    return [...document.querySelectorAll(selector)]
      .filter((el) => el.clientWidth && el.scrollWidth > el.clientWidth + 1)
      .map((el) => [el.className, el.scrollWidth, el.clientWidth]);
  });
  assert.deepEqual(clipped, []);
}
const shot = async (page, name) => {
  if (process.env.WISP_SHOTS && page)
    await page.screenshot({ animations: "disabled", path: join(process.env.WISP_SHOTS, name + ".png") });
};
async function listen(server) {
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  servers.push(server);
  return server.address().port;
}

// The browser loads an actual app. Its API must talk to the service through
// the new laptop listener to get a price. No network requests are intercepted.
async function testApp() {
  let reads = 0;
  const service = await listen(
    createServer((socket) => {
      socket.on("error", () => {});
      socket.on("data", () => {
        reads++;
        socket.end("42");
      });
    }),
  );
  let postgres;
  if (process.env.WISP_TEST_POSTGRES) {
    await new Promise((ok) => servers.pop().close(ok));
    postgres = await require("./fixtures/postgres.cjs")(tmp, service, children);
  }
  const port = await listen(createServer());
  await new Promise((ok) => servers.pop().close(ok));
  const query = () =>
    new Promise((resolve, reject) => {
      const db = connect(port, "127.0.0.1", () => db.write("price"));
      db.on("data", (bytes) => {
        resolve(Number(bytes));
        db.destroy();
      });
      db.on("error", reject);
      db.setTimeout(3000, () => db.destroy(new Error("timeout")));
    });
  let priceGate;
  const pausePrices = () => {
    let resume;
    priceGate = new Promise((resolve) => (resume = resolve));
    return () => {
      priceGate = null;
      resume();
    };
  };
  const app = await listen(
    http(async (req, res) => {
      const send = (type, data) => res.writeHead(200, { "content-type": type }).end(data);
      if (req.url === "/")
        return send(
          "text/html",
          `<!doctype html>
      <link rel="stylesheet" href="/main.css">
      <main>
        <header><b>encore</b><small>Test checkout</small></header>
        <article><span>LIVE AT THE TERRACE</span>Blue Hour</article>
        <h2>Tickets</h2>
        <section><div>General admission<small>$42 per ticket</small></div>
          <button id="remove" aria-label="Remove ticket">−</button><output></output>
          <button id="add" aria-label="Add ticket">+</button>
        </section>
        <section>Total<strong id="total"></strong></section>
        <button id="review"></button>
      </main>
      <script type="module" src="/app.js"></script>`,
        );
      if (req.url === "/main.css")
        return send(
          "text/css",
          `body{font:15px system-ui;color:#1d2337;margin:0;background:#fcfaf6}
          main{max-width:460px;padding:22px;margin:auto;display:grid;gap:18px}
          header,section{display:flex;align-items:center;justify-content:space-between}
          header b{font-size:24px;letter-spacing:-1px}small{display:block;color:#676a75}
          article{isolation:isolate;overflow:hidden;position:relative;padding:25px;color:#fff8eb;
            height:24vh;min-height:125px;border-radius:20px;font:italic 49px Georgia;
            background:radial-gradient(circle at 73% 64%,#ffddaa 8%,transparent 8.5%),linear-gradient(#263759,#7e7cb2 49%,#fa9369 76%,#ffcb9f)}
          article span{display:block;letter-spacing:2px;font:10px system-ui;margin-bottom:7px}
          article:after,article:before{content:"";z-index:-1;position:absolute;inset:55% 0 0;background:#494d74;
            clip-path:polygon(0 10%,33% 32%,63% 67%,77% 42%,100% 8%,100% 100%,0 100%)}
          article:after{background:#26334b;inset:67% 0 0;transform:scaleX(-1)}
          section{border-bottom:1px solid #dfdcd9;padding-bottom:22px}
          h2{margin:4px 0 0}section div{margin-right:auto;font-weight:550}
          section small{font-weight:400;margin-top:5px}output{padding:0 12px}
          button{height:36px;width:36px;background:none;color:inherit;border:1px solid #d9d8da;border-radius:50%;font-size:21px}
          button:disabled{opacity:.35}#review{width:100%;height:52px;background:#1d2337;color:white;border-radius:14px;border:0;font:600 16px system-ui}`,
        );
      if (req.url === "/price.js")
        return send(
          "text/javascript",
          'export const price=async()=>Number(await(await fetch("/api/price",{method:"POST",body:"{}"})).text());',
        );
      if (req.url === "/app.js")
        return send(
          "text/javascript",
          `
      import {price} from "./price.js";
      let quantity=window.wisp.state?.quantity ?? 1;
      const render=async()=>{
        const total=await price()*quantity;
        const shown = ${readFileSync(join(repo, "use-quantity"), "utf8") === "yes" ? "total" : 42};
        document.querySelector("output").textContent=quantity;
        document.querySelector("#remove").disabled=quantity===1;
        document.querySelector("#total").textContent=quantity+" × $42 = $"+total;
        document.querySelector("#review").textContent="Review · $"+shown;
        await window.wisp.saveState({quantity});
        await window.wisp.report({title:shown===total?"Totals match":"The total didn’t update",detail:"Quote $"+total+" · Button $"+shown,
          tone:shown===total?"success":"warning",options:[{id:"three",label:"Try three tickets",value:"$126"}]});
      };
      document.querySelector("#add").onclick=()=>{quantity++;render()};
      document.querySelector("#remove").onclick=()=>{quantity--;render()};
      document.querySelector("#review").onclick=()=>window.wisp.report({title:"Review",detail:quantity+" tickets"});
      window.addEventListener("wisp:choose",e=>{if(e.detail.id==="three"){quantity=3;render();}});
      await render();
    `,
        );
      if (req.url === "/api/price" && req.method === "POST") {
        assert(!req.headers.cookie && !req.headers.authorization);
        try {
          if (priceGate) await priceGate;
          const price = await (postgres ? postgres(port) : query());
          if (postgres) reads++;
          appendFileSync(join(repo, "checkout.log"), "POST /api/price   200   $" + price + "\n");
          return send("text/plain", String(price));
        } catch {
          return res.writeHead(503).end();
        }
      }
      return res.writeHead(404).end();
    }),
  );
  return { app, service, port, pausePrices, count: () => reads };
}

// This is a regular dev server with the React refresh preamble, module graph
// and injected CSS. No changes to the app's build configuration are required.
async function reactApp() {
  const { createServer } = await import("vite");
  const { default: react } = await import("@vitejs/plugin-react");
  const root = join(tmp, "vite");
  mkdirSync(root);
  symlinkSync(resolve(__dirname, "../node_modules"), join(root, "node_modules"), "dir");
  writeFileSync(
    join(root, "index.html"),
    '<!doctype html><div id="root"></div><script type="module" src="/main.jsx"></script>',
  );
  writeFileSync(join(root, "style.css"), "button { color: rgb(1, 2, 3) }");
  writeFileSync(
    join(root, "main.jsx"),
    `
    import {useState} from "react";
    import {createRoot} from "react-dom/client";
    import "./style.css";
    function Counter() {
      const [count,set] = useState(0);
      return <button onClick={()=>set(count+1)}>Count {count}</button>;
    }
    createRoot(document.getElementById("root")).render(<Counter/>);
  `,
  );
  const dev = await createServer({
    root,
    configFile: false,
    cacheDir: join(tmp, "node_modules/.vite"),
    plugins: [react()],
    server: { host: "127.0.0.1", port: 0 },
    logLevel: "warn",
  });
  servers.push(dev);
  await dev.listen();
  return dev.httpServer.address().port;
}

async function run() {
  const paired = process.env.WISP_TEST_RELAY_BIN
    ? await require("./fixtures/paired-client.cjs")({ tmp, children, servers, api })
    : null;
  const laptop = await daemon("macbook", paired);
  const cluster = await daemon("kubernetes", paired);
  const { ticket } = await api(laptop.url + "/api/pair", { role: "server" });
  await api(cluster.url + "/api/join", { ticket });
  const fixture = await testApp();
  writeFileSync(join(repo, "test-ports.json"), JSON.stringify(fixture));
  writeFileSync(
    join(tmp, "kubernetes", "db_data", "portal-services.json"),
    JSON.stringify({
      staging: { label: "Staging DB", host: "127.0.0.1", port: fixture.service, allow: [laptop.node_id] },
    }),
  );

  const engine = process.env.WISP_WEBKIT ? webkit : chromium;
  browser = await engine.launch({
    headless: true,
    executablePath: engine === chromium ? process.env.CHROME_BIN : undefined,
  });
  const errors = [];
  function observe(page) {
    page.setDefaultTimeout(9500);
    page.on("response", async (response) => {
      if (response.status() >= 400 && response.url().endsWith("/api/work")) {
        const { action } = response.request().postDataJSON();
        errors.push("Failed work request " + action?.command?.action);
        console.error("Work error", action?.command?.action, await response.text().catch(() => ""));
      }
    });
    page.on("pageerror", (e) => {
      errors.push(e);
      console.error(e.message);
    });
    page.on("console", (m) => {
      if (m.type() === "error") console.error("Console", m.text().slice(0, 270));
    });
  }
  desktop = await browser.newPage({ viewport: { width: 1380, height: 900 } });
  observe(desktop);
  await desktop.goto(laptop.url);
  await button(desktop, "Open a portal").waitFor();
  await shot(desktop, "welcome");
  if (process.env.WISP_TEST_HANDOFF) {
    await desktop.getByLabel("Message your lead").fill("Check the ticket quote.");
    await desktop.getByLabel("Choose files").setInputFiles({
      name: "prices.csv",
      mimeType: "text/csv",
      buffer: Buffer.from("price\n42\n"),
    });
    await desktop.locator(".wi-file").waitFor();
    await fits(desktop);
    await shot(desktop, "first-file");
    // The disposable default folder is not a Git checkout. Make sure
    // sending never reduces isolation or uploads before the user chooses.
    const uploads = [];
    const watch = (r) => {
      if (r.url().endsWith("/api/blobs") && r.method() === "POST") uploads.push(r.postDataJSON().name);
    };
    desktop.on("request", watch);
    await button(desktop, "Send message").click();
    await button(desktop, "Send here").waitFor();
    assert.equal(await button(desktop, "Send message").isEnabled(), false);
    assert.equal((await api(laptop.url + "/api/sessions")).length, 0);
    assert.deepEqual(uploads, []);
    desktop.off("request", watch);
    await shot(desktop, "choose-folder");
    await button(desktop, "Choose folder").click();
    assert(await desktop.getByLabel("Use an isolated Git worktree").isChecked());
  } else await button(desktop, "Choose lead").click();
  await desktop.getByRole("combobox", { name: "Agent", exact: true }).selectOption("mock");
  await shot(desktop, "choose-lead");
  await button(desktop, "Start chat").click();
  await desktop.locator(".wc-compose textarea").waitFor();
  if (process.env.WISP_TEST_HANDOFF) {
    assert.equal(await desktop.locator(".wc-compose textarea").inputValue(), "Check the ticket quote.");
    await button(desktop, "Remove prices.csv").click();
    await desktop.locator(".wc-compose textarea").fill("");
  }
  const sessions = await api(laptop.url + "/api/sessions");
  const lead = sessions.find((s) => s.title === "Demo · Main chat");
  assert(lead);
  const jump = async (page, search, match) => {
    await button(page, "Jump to").first().click();
    const list = page.getByRole("dialog", { name: "Jump to" });
    const input = list.getByRole("combobox");
    await input.pressSequentially(search);
    assert.equal(await input.inputValue(), search);
    await list.getByRole("option", { name: match }).first().click();
    await list.waitFor({ state: "detached" });
  };
  const waitOutput = (page, text) =>
    page.waitForFunction(
      (t) => document.querySelector(".wl-terminal .xterm-rows")?.textContent.includes(t),
      text,
    );
  const type = (page, command) =>
    page
      .locator(".wl-terminal textarea")
      .pressSequentially(command)
      .then(() => page.keyboard.press("Enter"));
  if (process.env.WISP_TEST_CONTINUITY || process.env.WISP_TEST_HANDOFF) {
    phone = await browser.newPage({
      viewport: { width: 393, height: 852 },
      isMobile: true,
      hasTouch: true,
      colorScheme: "dark",
    });
    observe(phone);
    const scenario = process.env.WISP_TEST_HANDOFF
      ? require("./fixtures/handoff.cjs")
      : require("./fixtures/continuity.cjs");
    await scenario({
      desktop,
      phone,
      paired,
      laptop,
      cluster,
      lead,
      tmp,
      repo,
      fixture,
      api,
      listen,
      button,
      shot,
      jump,
      type,
      waitOutput,
      fits,
    });
    assert.deepEqual(errors, []);
    return;
  }
  await api(laptop.url + "/api/sessions", {
    title: "Check staging",
    driver: "mock",
    workspace: { path: repo },
    node_id: cluster.node_id,
    thread_id: lead.thread_id,
    parent_session_id: lead.session_id,
  });
  const work = (command) =>
    api(laptop.url + "/api/work", { node_id: laptop.node_id, action: { op: "portal", command } });
  const current = async () => (await work({ action: "list" })).portals[0];

  await button(desktop, "Open a portal").click();
  const create = desktop.getByRole("dialog", { name: "New portal" });
  await create.getByLabel("Portal name").fill("Encore");
  await create.getByLabel("Private service").selectOption({ label: "Staging DB · @kubernetes" });
  await create.getByLabel("Local port on @macbook").fill(String(fixture.port));
  await create.getByLabel("App port on @macbook").fill(String(fixture.app));
  await shot(desktop, "portal-form");
  await button(create, "Open portal").click();
  await desktop.locator(".wc-portal").waitFor();
  const portal = await current();
  assert.equal(portal.binding.source.local_port, fixture.port);
  assert.equal(portal.sharing, true);
  await shot(desktop, "portal");
  await button(desktop, "Jump to").click();
  await desktop.getByRole("dialog").getByText("Check staging").click();
  await desktop.getByRole("button", { name: "Bring session to lead" }).first().click();
  await desktop.getByRole("dialog").getByText("Worker session").waitFor();
  await button(desktop, "Cancel").click();
  await button(desktop, "Main chat").first().click();
  await desktop.locator(".wc-portal").waitFor();
  await desktop.reload();
  await desktop.locator(".wc-portal").waitFor();

  phone = await browser.newPage({
    viewport: { width: 393, height: 852 },
    isMobile: true,
    hasTouch: true,
    colorScheme: "dark",
  });
  observe(phone);
  if (paired) {
    // The service behind the app must work without pairing the phone to
    // the cluster. Direct access to its worker is paired separately below.
    await paired.pair(phone, laptop);
  } else await phone.goto(laptop.url);
  await button(phone, "Open preview").waitFor();
  await shot(phone, "portal-phone");
  await desktop.keyboard.press("Control+k");
  const switcher = desktop.getByRole("dialog", { name: "Jump to" });
  await switcher.waitFor();
  await shot(desktop, "jump");
  await switcher.getByRole("combobox").fill("New shell");
  await desktop.keyboard.press("Enter");
  await desktop.getByText("In control").waitFor();
  await type(desktop, "export WISP_MARK=39521; echo ready-$WISP_MARK");
  await waitOutput(desktop, "ready-39521");
  await shot(desktop, "terminal");
  await jump(desktop, "Archive active session", /Archive active session/);
  await desktop.getByText("Stop running terminals and archive?").waitFor();
  await button(desktop, "Cancel").click();
  await button(desktop, "Hide terminal").click();
  await desktop.reload();
  await button(desktop, "Open preview").waitFor();
  await jump(desktop, "Shell", /Shell.*Terminal/);
  await waitOutput(desktop, "ready-39521");
  await type(desktop, "echo resumed-$WISP_MARK");
  await waitOutput(desktop, "resumed-39521");
  await jump(phone, "Shell", /Shell.*Terminal/);
  await button(phone, "Take control").waitFor();
  await waitOutput(phone, "resumed-39521");
  await shot(phone, "watching");
  await button(phone, "Take control").tap();
  await button(desktop, "Take control").waitFor();
  await phone.getByText("In control").waitFor();
  await type(phone, "echo phone-$WISP_MARK");
  await phone
    .locator(".wl-terminal .wl-title")
    .getByText(/@macbook · repo/)
    .waitFor();
  await waitOutput(desktop, "phone-39521");
  await fits(phone);
  await shot(phone, "terminal-phone");
  await type(phone, "sleep 20");
  await delay(200);
  await button(phone, "Ctrl C").tap();
  await type(phone, "echo keys-$WISP_MARK");
  await waitOutput(phone, "keys-39521");
  await phone.setViewportSize({ width: 844, height: 390 });
  await fits(phone);
  assert.equal(await phone.locator(".wl-pane:visible").count(), 1);
  await shot(phone, "shell-landscape");
  await phone.setViewportSize({ width: 393, height: 852 });
  await phone.locator(".wl-terminal .wi-back:visible").tap();
  await button(desktop, "Take control").click();
  await desktop.getByText("In control").waitFor();
  await button(desktop, "Hide terminal").click();
  await button(desktop, "Manage portal").click();
  await desktop.getByLabel("Server terminal").selectOption({ label: "Shell" });
  await desktop.keyboard.press("Escape");
  await button(phone, "Open preview").click();
  const app = phone.frameLocator("iframe[title=Encore]");
  await app.getByText("1 × $42 = $42").waitFor();
  const isolated = await app.locator("body").evaluate(() => {
    try {
      return parent.document.body ? false : false;
    } catch {
      return self.origin === "null";
    }
  });
  assert.equal(isolated, true);
  await button(app, "Add ticket").tap();
  await app.getByText("2 × $42 = $84").waitFor();
  await desktop.getByText("Quote $84 · Button $84").waitFor();
  assert(fixture.count() >= 2);
  if (process.env.WISP_TEST_POSTGRES)
    console.log("PostgreSQL via Wisp service forward · verified " + fixture.count() + " checkout queries");
  await button(phone, "Logs").tap();
  await waitOutput(phone, "phone-39521");
  await button(phone, "App").tap();
  await app.getByText("2 × $42 = $84").waitFor();
  await fits(phone);
  await shot(phone, "preview");
  await shot(desktop, "portal-live");
  await button(desktop, "Trace tap").click();
  await shot(desktop, "trace-tap");
  await desktop.keyboard.press("Escape");
  await desktop.getByText("Try three tickets").click();
  await app.getByText("3 × $42 = $126").waitFor();
  await button(phone, "Ask Demo").click();
  await phone.getByLabel("Message to lead").waitFor();
  await shot(phone, "ask");
  await button(phone, "Cancel").click();
  await app.getByText("3 × $42 = $126").waitFor();
  await work({ action: "reload", portal_id: portal.id });
  await app.getByText("3 × $42 = $126").waitFor();
  await desktop.getByText("Quote $126 · Button $126").waitFor();
  // Reload changes the view ID. Do not label the next fresh request as
  // a tap from the old iframe.
  await button(desktop, "Trace").click();
  await shot(desktop, "trace");
  await button(desktop, "Attach to chat").click();
  await desktop.locator(".wc-chip button").first().click();
  await desktop.getByRole("dialog").locator("summary").click();
  await desktop
    .getByRole("dialog")
    .getByText(/App data/)
    .waitFor();
  await button(desktop, "Done").click();
  await desktop.locator(".wc-compose textarea").fill("Explain this total.");
  await button(desktop, "Send message").click();
  await desktop.getByText("Attached context").waitFor();
  await desktop.locator(".wc-author").first().waitFor();
  await button(desktop, "Manage portal").click();
  await desktop.locator(".wc-map").getByText("Staging DB").click();
  await button(desktop, "Disconnect").click();
  await button(desktop, "Reconnect").waitFor();
  await desktop.locator(".wc-status").filter({ hasText: "Disconnected" }).waitFor();
  assert.equal((await current()).sharing, true);
  await button(desktop, "Reconnect").click();
  await button(desktop, "Disconnect").waitFor();
  await desktop.keyboard.press("Escape");
  await button(desktop, "Manage portal").click();
  await desktop.getByText("Viewing now").click();
  await button(desktop, "Stop sharing").click();
  await phone.locator("iframe[title=Encore]").waitFor({ state: "detached" });
  // Stopping a preview neither ends a shell nor deletes the service.
  await phone.getByText("In control").waitFor();
  await button(phone, "Stop terminal").tap();
  await button(phone, "Cancel").tap();
  await type(phone, "echo still-$WISP_MARK");
  await waitOutput(phone, "still-39521");
  await button(phone, "Stop terminal").tap();
  await button(phone, "Stop").tap();
  await phone.getByText("Exited", { exact: true }).waitFor();
  await phone.locator(".wl-terminal .wi-back:visible").tap();
  assert.equal((await current()).binding.connected, true);
  await desktop.keyboard.press("Escape");
  await button(desktop, "Manage portal").click();
  await button(desktop, "Close portal").click();
  await button(desktop, "Close portal").click();
  await desktop.locator(".wc-portal").waitFor({ state: "detached" });
  assert.equal(await current(), undefined);

  // Start from a worker without a chosen lead. Asking from its preview
  // should survive the lead picker, with no context sent automatically.
  await api(laptop.url + "/api/work", {
    node_id: laptop.node_id,
    action: { op: "set_lead", session_id: null },
  });
  await desktop.reload();
  await desktop.getByLabel("Message your lead").waitFor();
  const workerApp = await listen(
    http((_, res) => res.writeHead(200, { "content-type": "text/html" }).end("<p>Worker app</p>")),
  );
  await button(desktop, "Jump to").click();
  await desktop.getByRole("dialog").getByText("Check staging").click();
  await desktop.getByPlaceholder("Message Demo directly…").waitFor();
  // Exercise named attachments over the real Iroh hop to a paired host.
  await jump(desktop, "New shell", /New shell.*kubernetes/);
  await desktop.getByText("In control").waitFor();
  await type(desktop, "export PEER_MARK=6378; echo remote-$PEER_MARK");
  await waitOutput(desktop, "remote-6378");
  await desktop.keyboard.press("Control+k");
  await switcher.getByRole("combobox").fill("kubernetes shell");
  await shot(desktop, "jump-remote");
  await desktop.keyboard.press("Escape");
  await button(desktop, "Hide terminal").click();
  await jump(desktop, "kubernetes shell", /Shell.*Terminal.*kubernetes/);
  await desktop.getByText("In control").waitFor();
  await type(desktop, "echo back-$PEER_MARK");
  await waitOutput(desktop, "back-6378");
  await type(desktop, "exit 7");
  await desktop.getByText("Exited", { exact: true }).waitFor();
  await button(desktop, "Hide terminal").click();
  await jump(desktop, "kubernetes shell", /Shell.*Exited.*kubernetes/);
  await waitOutput(desktop, "back-6378");
  await desktop.getByText("Exited", { exact: true }).waitFor();
  await button(desktop, "Hide terminal").click();
  await desktop.getByTitle("Toggle Port Preview").click();
  await button(desktop, "Open a portal").click();
  const remote = desktop.getByRole("dialog", { name: "New portal" });
  await remote.getByLabel("App port on @kubernetes").fill(String(workerApp));
  await remote.getByLabel("Portal name").fill("Worker");
  await button(remote, "Open portal").click();
  const frame = desktop.frameLocator("iframe[title=Worker]");
  await frame.getByText("Worker app").waitFor();
  await button(desktop, "Ask lead").click();
  const picker = desktop.getByRole("dialog", { name: "Your lead" });
  await picker.getByText("Demo · Main chat").click();
  await desktop
    .locator(".wi-question")
    .getByText(/Worker · Desktop/)
    .waitFor();
  assert.equal(await desktop.getByLabel("Message to lead").inputValue(), "");
  await button(desktop, "Cancel").click();
  await frame.getByText("Worker app").waitFor();
  await button(desktop, "Preview details").click();
  await button(desktop, "Dismiss preview").click();
  await button(desktop, "Main chat").first().click();
  assert.equal(await desktop.locator(".wc-chip").count(), 0);
  await button(desktop, "Manage portal").click();
  await button(desktop, "Close portal").click();
  await button(desktop, "Close portal").click();
  await desktop.locator(".wc-portal").waitFor({ state: "detached" });
  const port = await reactApp();
  const react = await work({ action: "open", session_id: lead.session_id, name: "React", app_port: port });
  await button(phone.locator(".wc-portal").filter({ hasText: "React" }), "Open preview").click();
  const counter = phone.frameLocator("iframe[title=React]");
  await button(counter, "Count 0").tap();
  const count = button(counter, "Count 1");
  await count.waitFor();
  assert.equal(await count.evaluate((el) => getComputedStyle(el).color), "rgb(1, 2, 3)");
  // Real HMR must reach the preview and preserve the mounted component.
  writeFileSync(join(tmp, "vite/style.css"), "button { color: rgb(9, 8, 7) }");
  await count.evaluate(async (el) => {
    for (let i = 0; i < 100; i++) {
      if (getComputedStyle(el).color === "rgb(9, 8, 7)") return;
      await new Promise((ok) => setTimeout(ok, 80));
    }
    throw new Error("The Vite update didn't reach the phone");
  });
  await button(phone, "Preview details").click();
  await button(phone, "Dismiss preview").click();
  await work({ action: "close", portal_id: react.id });

  // Switch leads in the UI, then use only chat and the real MCP channel.
  writeFileSync(join(repo, "use-quantity"), "no");
  // Allow command terminals on this temporary test daemon only.
  const grants = laptop.url + "/api/access/" + laptop.node_id;
  const grant = await fetch(grants, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...(await api(grants)), commands: true }),
  });
  assert(grant.ok);
  await button(desktop, "Choose lead").click();
  await desktop.getByRole("combobox", { name: "Agent", exact: true }).selectOption("codex");
  await desktop.getByLabel("Use an isolated Git worktree").uncheck();
  await button(desktop, "Start chat").click();
  // Allow the agent's reply to arrive before the next host overview.
  // Delay the real requests and let the link itself trigger a refresh.
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const delayOverview = async (route) => {
    if (route.request().postDataJSON()?.action?.op === "overview") await gate;
    await route.continue();
  };
  await desktop.route("**/api/work", delayOverview);
  await desktop
    .getByPlaceholder("Message Codex…", { exact: true })
    .fill(
      "Run Encore locally against the staging database in Kubernetes. I want to test checkout on my phone.",
    );
  await button(desktop, "Send message").click();
  await desktop.getByText(/Encore is running on your MacBook/).waitFor();
  const previewLink = desktop.getByRole("button", { name: /Encore checkout/ });
  await previewLink.waitFor();
  assert.equal(await desktop.locator(".wc-portal, iframe[title=Encore]").count(), 0);
  const active = await current();
  assert(active.terminal_id);
  await desktop.locator("button[data-live=terminal]").click();
  release();
  await desktop.unrouteAll({ behavior: "wait" });
  await waitOutput(desktop, "Encore is ready.");
  await button(desktop, "Take control").waitFor();
  await button(desktop, "Hide terminal").click();
  const all = await api(laptop.url + "/api/sessions");
  assert(
    all.some(
      (s) =>
        s.title === "Verify staging prices" &&
        s.parent_session_id === active.session_id &&
        s.owner_node === cluster.node_id,
    ),
  );
  await desktop.locator(".wc-compose textarea").fill("Does the quote match the button?");
  await desktop.locator("button[data-live=session]").click();
  await desktop.getByPlaceholder("Message Demo directly…").fill("Worker draft");
  await desktop.getByText("Check the staging price fixture.", { exact: true }).waitFor();
  assert.doesNotMatch(await desktop.locator(".wc-messages").innerText(), /wisp_send|target_session=/);
  await shot(desktop, "direct");
  await button(desktop, "Main chat").first().click();
  assert.equal(
    await desktop.locator(".wc-compose textarea").inputValue(),
    "Does the quote match the button?",
  );
  await desktop.locator(".wc-compose textarea").fill("");
  if (paired) await paired.pair(phone, cluster);
  await phone.reload();
  await phone.getByText(/Encore is running on your MacBook/).waitFor();
  await shot(phone, "chat-links");
  await phone.getByRole("button", { name: /Encore checkout/ }).tap();
  await button(app, "Add ticket").tap();
  await button(desktop, "Ask to fix").waitFor();
  await button(app, "Review · $42").waitFor();
  await shot(phone, "checkout-before");
  await shot(desktop, "lead-issue");
  const leadDraft = desktop.locator(".wc-compose textarea");
  const unsent = "For Atlas, do not deploy yet. Tell me what’s left.";
  await leadDraft.fill(unsent);
  await button(desktop, "Ask to fix").click();
  assert.match(await desktop.getByLabel("Message to lead").inputValue(), /Please fix the issue/);
  await button(desktop, "Cancel").click();
  assert.equal(await leadDraft.inputValue(), unsent);
  await button(desktop, "Ask to fix").click();
  await desktop
    .locator(".wi-question")
    .getByText(/Encore · Phone/)
    .waitFor();
  await shot(desktop, "ask-to-fix");
  await button(desktop, "Send to Codex").click();
  assert.equal(await leadDraft.inputValue(), unsent);
  await desktop.getByText(/I fixed the button/).waitFor();
  await app.getByText("2 × $42 = $84").waitFor();
  await desktop.getByText("Quote $84 · Button $84").waitFor();
  await button(app, "Review · $84").waitFor();
  await desktop.getByText("Updated on phone", { exact: true }).waitFor();
  const observation = desktop.locator(".wi-observation").last();
  assert.equal(await observation.innerText(), "Quote $84 · Button $42");
  assert.equal(await desktop.locator(".wc-portal").count(), 1);
  assert(
    await desktop.locator(".wc-messages").evaluate((el) => {
      const text = el.innerText;
      return (
        text.indexOf("Quote $84 · Button $42") < text.indexOf("I fixed the button") &&
        text.indexOf("I fixed the button") < text.indexOf("Quote $84 · Button $84")
      );
    }),
  );
  assert.equal(await leadDraft.inputValue(), unsent);
  await shot(phone, "checkout-fixed");
  await shot(desktop, "lead-fixed");
  // Only a local "Show me" turn may present a resource. Repeated
  // references in the transcript resolve to a single running view.
  await leadDraft.fill("Show me the Markdown syntax for an app link.");
  await button(desktop, "Send message").click();
  await desktop.getByText("Here is an example.").waitFor();
  await desktop.locator(".wc-messages .w-code-wrap").last().waitFor();
  assert.equal(await desktop.locator("iframe[title=Encore]").count(), 0);
  assert.equal(await desktop.locator(".wc-portal").count(), 1);
  // Hold the first report so the transition from phone to desktop is
  // deterministic even when the dev server and the UI run on the same host.
  const resumePrices = fixture.pausePrices();
  await desktop.locator(".wc-compose textarea").fill("Show me what happens when I add a second ticket.");
  await button(desktop, "Send message").click();
  const checkout = desktop.frameLocator("iframe[title=Encore]");
  const liveCard = desktop.locator(".wc-portal");
  try {
    await checkout.getByText("Tickets", { exact: true }).waitFor();
    await liveCard.getByText("No result from Desktop yet").waitFor();
    assert.equal(await liveCard.count(), 1);
    assert.equal(await liveCard.getByText("Quote $84 · Button $84").count(), 0);
    await desktop.getByLabel("View results from").selectOption({ label: "Phone" });
    await liveCard.getByText("Quote $84 · Button $84").waitFor();
    await desktop.getByLabel("View results from").selectOption({ label: "Desktop" });
    await liveCard.getByText("No result from Desktop yet").waitFor();
  } finally {
    resumePrices();
  }
  await checkout.getByText("1 × $42 = $42").waitFor();
  await liveCard.getByText("Quote $42 · Button $42").waitFor();
  console.log("The device picker stayed available while the desktop price was pending");
  assert.equal(await liveCard.count(), 1);
  await button(app, "Review · $84").waitFor();
  await button(checkout, "Add ticket").click();
  await checkout.getByText("2 × $42 = $84").waitFor();
  await fits(desktop);
  await shot(desktop, "guided");
  const results = desktop.getByLabel("View results from");
  await results.selectOption({ label: "Phone" });
  await desktop.getByText("Try three tickets").click();
  await app.getByText("3 × $42 = $126").waitFor();
  await checkout.getByText("2 × $42 = $84").waitFor();
  await results.selectOption({ label: "Desktop" });
  await button(app, "Remove ticket").tap();
  await app.getByText("2 × $42 = $84").waitFor();
  await button(checkout, "Review · $84").focus();
  await desktop.setViewportSize({ width: 768, height: 730 });
  await fits(desktop);
  await shot(desktop, "tablet");
  await desktop.setViewportSize({ width: 1380, height: 900 });
  await desktop.keyboard.press("Control+k");
  await switcher.waitFor();
  await desktop.keyboard.press("Escape");
  await button(desktop, "Logs").click();
  await waitOutput(desktop, "POST /api/price");
  await button(desktop, "Take control").waitFor();
  await shot(desktop, "beside");
  await button(desktop, "Take control").click();
  await desktop.getByText(/permanently lose access/).waitFor();
  await button(desktop, "Cancel").click();
  await desktop.getByRole("button", { name: /New shell in repo on @macbook/ }).click();
  await desktop.getByText("In control").waitFor();
  await checkout.getByText("2 × $42 = $84").waitFor();
  await type(desktop, "echo project-$(basename $PWD)");
  await waitOutput(desktop, "project-repo");
  await button(desktop, "Logs").click();
  await waitOutput(desktop, "POST /api/price");
  await button(desktop, "Hide terminal").click();
  await button(desktop, "Keep beside").click();
  await desktop.locator("button[data-live=session]").first().click();
  await desktop.getByPlaceholder("Message Demo directly…").waitFor();
  assert.equal(await desktop.locator(".wc-compose textarea").inputValue(), "Worker draft");
  await checkout.getByText("2 × $42 = $84").waitFor();
  await shot(desktop, "direct-beside");
  await button(desktop, "Main chat").first().click();
  await button(desktop, "Hide preview").click();
  await desktop.keyboard.press("Control+k");
  await switcher.getByRole("combobox").fill("Encore");
  await desktop.keyboard.press("Shift+Enter");
  await checkout.getByText("2 × $42 = $84").waitFor();
  assert.equal(await button(desktop, "Unpin").getAttribute("aria-pressed"), "true");
  await button(desktop, "Unpin").click();
  await button(desktop, "Hide preview").click();
  await leadDraft.fill("Show me the app and its logs side by side.");
  await button(desktop, "Send message").click();
  await waitOutput(desktop, "POST /api/price");
  await checkout.getByText("2 × $42 = $84").waitFor();
  await button(app, "Review · $84").waitFor();
  assert.equal(await desktop.locator(".wl-pane:visible").count(), 2);
  await desktop.getByText("Sent to the phone preview").waitFor({ state: "hidden" });
  await shot(desktop, "guided-pair");
  await desktop.setViewportSize({ width: 390, height: 844 });
  await button(desktop, "Logs").click();
  await button(desktop, "App").click();
  assert.equal(await desktop.locator(".wl-pane:visible").count(), 1);
  await desktop.setViewportSize({ width: 1380, height: 900 });
  await button(desktop, "Hide terminal").click();
  await button(desktop, "Hide preview").click();
  await leadDraft.fill("Give me the dev link for Encore.");
  await button(desktop, "Send message").click();
  const printed = desktop.locator("button[data-loopback]");
  await printed.nth(1).waitFor();
  assert.equal(await desktop.locator(".wl-pane:visible").count(), 1);
  for (const link of [printed.first(), printed.nth(1)]) {
    await link.click();
    await checkout.getByText("2 × $42 = $84").waitFor();
    assert.equal(await desktop.locator(".wc-portal").count(), 1);
    await button(desktop, "Hide preview").click();
  }
  await previewLink.first().click();
  await checkout.getByText("2 × $42 = $84").waitFor();
  assert.equal(await desktop.locator("iframe[title=Encore]").count(), 1);
  // Switch live apps without reparenting their iframes or losing state.
  const atlas = await work({
    action: "open",
    session_id: active.session_id,
    name: "Atlas deploy checks",
    app_port: port,
  });
  await jump(desktop, "Atlas deploy", /Atlas deploy checks/);
  const second = desktop.frameLocator('iframe[title="Atlas deploy checks"]');
  await button(second, "Count 0").click();
  await button(second, "Count 1").waitFor();
  await jump(desktop, "Encore", /Encore.*App/);
  await checkout.getByText("2 × $42 = $84").waitFor();
  await jump(desktop, "Atlas deploy", /Atlas deploy checks/);
  await button(second, "Count 1").waitFor();
  assert.equal(await desktop.locator(".wl-pane:visible").count(), 2);
  await button(desktop, "Hide preview").click();
  await work({ action: "close", portal_id: atlas.id });
  await phone.locator(".wc-viewer .wi-back:visible").click();
  await jump(phone, "Verify staging", /Verify staging prices/);
  await phone.getByPlaceholder("Message Demo directly…").waitFor();
  await phone.locator(".wl-brief").waitFor();
  await fits(phone);
  await shot(phone, "worker-phone");
  await button(phone, "Main chat").tap();
  await shot(phone, "lead-phone");
  for (const width of [320, 375, 768]) {
    await phone.setViewportSize({ width, height: 720 });
    await fits(phone);
    if (width === 320) {
      await shot(phone, "small");
      await button(phone, "Choose lead").click();
      await phone.getByRole("dialog").waitFor();
      await fits(phone);
      await shot(phone, "small-lead");
      await button(phone, "Close").click();
      await button(phone, "Jump to").click();
      await phone.getByRole("dialog", { name: "Jump to" }).getByRole("combobox").fill("Encore");
      await fits(phone);
      await shot(phone, "jump-small");
      await button(phone, "Close switcher").click();
      await button(phone, "Jump to").click();
      await phone.getByRole("option", { name: /More actions/ }).click();
      await phone.getByRole("option", { name: /Open a portal/ }).click();
      await phone.getByText("How do I share a cluster service?").click();
      await fits(phone);
      await shot(phone, "small-service");
      await button(phone, "Close").click();
    }
  }
  await phone.setViewportSize({ width: 393, height: 852 });
  await button(phone, "Return to preview").click();
  await app.getByText("2 × $42 = $84").waitFor();
  await phone.setViewportSize({ width: 844, height: 390 });
  await app.getByText("2 × $42 = $84").waitFor();
  assert.equal(await phone.locator(".wl-pane:visible").count(), 1);
  await fits(phone);
  await shot(phone, "checkout-landscape");
  await work({ action: "close", portal_id: active.id });
  await phone.locator("iframe[title=Encore]").waitFor({ state: "detached" });

  // Forward all traffic to the real host. Drop only the selected PTY
  // connection while the page and the rest of Wisp stay online.
  const client = await browser.newPage({ viewport: { width: 1120, height: 780 } });
  observe(client);
  let disconnect;
  let connections = 0;
  await client.routeWebSocket(/\/ws\/terminal\//, (route) => {
    connections++;
    const host = route.connectToServer();
    disconnect = () => Promise.all([route.close(), host.close()]);
  });
  await client.goto(laptop.url);
  await client.locator(".wc-compose textarea").waitFor();
  await jump(client, "New shell", /New shell/);
  await client.getByText("In control").waitFor();
  await type(client, "export RESTORE=6827; echo before-$RESTORE");
  await waitOutput(client, "before-6827");
  await disconnect();
  await client.getByText("Reconnecting…").waitFor();
  const reconnecting = await client.locator(".xterm").evaluate((term) => ({
    text: term.querySelector(".xterm-rows").textContent,
    readOnly: term.querySelector("textarea").readOnly,
  }));
  assert(reconnecting.text.includes("before-6827"));
  assert.equal(reconnecting.readOnly, true);
  await client.getByText("In control").waitFor();
  await type(client, "echo after-$RESTORE");
  await waitOutput(client, "after-6827");
  assert.equal(connections, 2);
  assert.equal((await client.locator(".xterm-rows").textContent()).match(/before-6827/g)?.length, 1);
  // Opening the full session must resume the same process on both devices.
  const full = /Full session.*Codex/;
  await jump(client, "Full session Codex", full);
  await client.getByTitle("Toggle Terminal", { exact: true }).click();
  await client.locator(".wl-embedded").getByText("In control").waitFor();
  await client
    .locator(".wl-embedded .xterm-rows")
    .getByText(/after-6827/)
    .first()
    .waitFor();
  await shot(client, "workspace-shell");
  await client.close();
  await phone.setViewportSize({ width: 375, height: 730 });
  await jump(phone, "Full session Codex", full);
  await phone.getByRole("button", { name: /^Tools/ }).tap();
  await phone.getByRole("button", { name: /^terminal$/i }).tap();
  await phone.locator(".wl-embedded").getByText("In control").waitFor();
  await phone
    .locator(".wl-embedded .xterm-rows")
    .getByText(/after-6827/)
    .first()
    .waitFor();
  await fits(phone);
  await shot(phone, "workspace-shell-phone");
  await button(phone, "Jump to").last().tap();
  const finder = phone.getByRole("dialog", { name: "Jump to" });
  await finder.getByRole("combobox").fill("terminal");
  assert.match(await finder.locator('[aria-selected="true"]').innerText(), /Shell/);
  await finder.locator('[aria-selected="true"]').tap();
  await phone.locator(".wl-terminal").getByText("In control").waitFor();
  assert.equal(await phone.locator(".wl-embedded").count(), 0);
  await type(phone, "echo jumped-$RESTORE");
  await waitOutput(phone, "jumped-6827");
  await phone.locator(".wl-terminal .wi-back:visible").tap();
  await shot(phone, "full-phone");
  assert.deepEqual(errors, []);
  console.log(
    "Jump to, lead and worker drafts, local and remote PTY replay, takeover, stop, mobile keys, app switching, private service, per-view results, React HMR, MCP and responsive layouts passed",
  );
}
run()
  .catch(async (e) => {
    console.error(e);
    process.exitCode = 1;
    for (const [name, page] of [
      ["desktop", desktop],
      ["phone", phone],
    ])
      if (page) {
        console.error((await page.locator("body").innerText()).slice(-920));
        await shot(page, "error-" + name);
      }
  })
  .finally(async () => {
    await browser?.close();
    for (const server of servers) await server.close();
    // Shut the hosts down before their local relay.
    for (const child of children.reverse())
      if (child.exitCode === null && child.kill()) await new Promise((ok) => child.once("exit", ok));
    rmSync(tmp, { recursive: true, force: true });
  });
