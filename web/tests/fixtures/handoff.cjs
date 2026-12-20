// WISP_TEST_HANDOFF=1 node web/tests/portals.cjs
// Two hosts, a deterministic app-server, actual MCP calls and a live terminal.
const assert = require("node:assert/strict");
const { readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { createServer } = require("node:http");
module.exports = async ({
  desktop,
  phone,
  paired,
  laptop,
  cluster,
  lead,
  tmp,
  repo,
  api,
  listen,
  button,
  shot,
  jump,
  type,
  waitOutput,
  fits,
}) => {
  const grant = cluster.url + "/api/access/" + laptop.node_id;
  const update = await fetch(grant, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...(await api(grant)), commands: true }),
  });
  assert(update.ok);
  const previewPort = await listen(
    createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(
        "<style>body{font:17px system-ui;margin:32px;color:#183f38;background:#fafaf6}label{display:block;font-size:14px}input{font:inherit;display:block;width:100%;box-sizing:border-box;padding:12px;margin-top:8px;border:1px solid #ddd;border-radius:8px}</style><h2>Encore</h2><label>Booking name<input></label>",
      );
    }),
  );
  writeFileSync(join(repo, "worker.json"), JSON.stringify({ previewPort }));
  await button(desktop, "Choose lead").click();
  await desktop.getByRole("combobox", { name: "Agent", exact: true }).selectOption("codex");
  await desktop.getByLabel("Use an isolated Git worktree").uncheck();
  await button(desktop, "Start chat").click();
  const draft = (page) => page.getByPlaceholder("Message Codex…", { exact: true });
  const send = async (text) => {
    await draft(desktop).fill(text);
    await button(desktop, "Send message").click();
  };
  const chat = (page) => button(page, "Main chat").first().click();
  const field = (page) => page.frameLocator('iframe[title="Cluster checkout"]').getByLabel("Booking name");
  const log = (page) => page.locator(".wl-terminal:visible");
  writeFileSync(join(repo, "checkout.log"), "Encore is ready.\nPrivate note: local-test-value\n");
  await send("Show me the worker app and logs side by side.");
  await field(desktop).fill("Ada");
  await waitOutput(desktop, "Encore is ready");
  const { worker, app } = JSON.parse(readFileSync(join(repo, "presented.json"), "utf8"));
  assert.equal(app.session_id, worker.session_id);
  assert.equal(worker.owner_node, cluster.node_id);
  assert.equal(app.app_port, previewPort);
  await fits(desktop);
  await shot(desktop, "worker-pair");
  if (paired) {
    await paired.pair(phone, laptop);
    await paired.pair(phone, cluster);
  } else {
    await phone.addInitScript(() => {
      const send = window.fetch;
      window.fetch = async (url, init) => {
        if (url === "/api/work" && JSON.parse(init.body).action?.op === "overview")
          await new Promise((done) => setTimeout(done, 350));
        return send(url, init);
      };
    });
    await phone.goto(laptop.url);
  }
  const notes = "Leave the checkout running while I review the form.";
  await draft(phone).fill(notes);
  const chip = phone.locator('button[data-live="pair"]');
  await chip.waitFor();
  assert.equal(await chip.count(), 1);
  assert.equal(await draft(phone).inputValue(), notes);
  assert.equal(await phone.locator(".wc-portal").count(), 0);
  assert.equal(await phone.locator("iframe").count(), 0);
  await shot(phone, "worker-handoff");
  await chip.tap();
  await field(phone).fill("Grace");
  await button(phone, "Logs").tap();
  await waitOutput(phone, "Encore is ready");
  await button(phone, "Ask about this terminal").tap();
  const question = phone.getByRole("dialog", { name: "Ask Codex" });
  await question.getByText("No terminal output attached.").waitFor();
  await button(question, "Include visible lines").tap();
  const excerpt = question.getByLabel("Terminal output");
  assert((await excerpt.inputValue()).includes("local-test-value"));
  await excerpt.clear();
  await excerpt.fill("Encore is ready.");
  await question.getByLabel("Message to lead").fill("Is checkout ready?");
  await fits(phone);
  await shot(phone, "terminal-question");
  await button(question, "Send to Codex").tap();
  await question.waitFor({ state: "detached" });
  await button(phone, "Take control").waitFor();
  await button(phone, "App").tap();
  assert.equal(await field(phone).inputValue(), "Grace");
  await shot(phone, "worker-preview");
  console.log(
    "One worker handoff opened the app and logs on the requesting client. Phone kept its own draft and form.",
  );
  const create = (props) =>
    api(laptop.url + "/api/sessions", {
      driver: "mock",
      workspace: { path: repo },
      permission_mode: "ask",
      ...props,
    });
  const root = await create({
    title: "Atlas rollout",
    thread_id: lead.thread_id,
    parent_session_id: lead.session_id,
  });
  await create({
    title: "Check Atlas migration",
    thread_id: lead.thread_id,
    parent_session_id: root.session_id,
    node_id: cluster.node_id,
    initial_prompt: "Run a deploy check",
  });
  const review = (page) => page.locator(".wc-attention button:visible");
  await review(phone).waitFor();
  assert.match(
    await review(phone).innerText(),
    /Check Atlas migration[\s\S]*kubernetes[\s\S]*Review command/i,
  );
  await shot(phone, "review-notice");
  await button(phone, "Jump to").first().tap();
  const menu = phone.getByRole("dialog", { name: "Jump to" });
  const option = menu.getByRole("option", { name: /Check Atlas migration/ });
  await option.first().waitFor();
  assert.equal(await option.count(), 1);
  await button(phone, "Close switcher").tap();
  await review(phone).tap();
  const dialog = phone.getByRole("dialog");
  await button(dialog, "Deny").waitFor();
  assert.equal(await button(dialog, "Allow once").count(), 1);
  await fits(phone);
  await shot(phone, "review-command");
  await button(dialog, "Close").tap();
  await review(desktop).click();
  await button(desktop.getByRole("dialog"), "Deny").click();
  await review(phone).waitFor({ state: "hidden" });
  assert.equal(await field(phone).inputValue(), "Grace");
  assert.equal(await field(desktop).inputValue(), "Ada");
  await log(desktop).waitFor();
  await jump(phone, "Main chat", /Main chat/);
  assert.equal(await draft(phone).inputValue(), notes);
  await phone.getByText("The server reports that Encore is ready.").waitFor();
  const transcript = await api(laptop.url + "/api/sessions/" + app.presented_by + "/events?after_seq=0");
  assert(!JSON.stringify(transcript).includes("local-test-value"));
  console.log(
    "Terminal question sent only the edited excerpt, without taking control or changing the main draft.",
  );
  await chat(desktop);
  await log(desktop).waitFor({ state: "hidden" });
  await jump(desktop, "Cluster checkout", /Cluster checkout.*App & logs/);
  await log(desktop).waitFor();
  assert.equal(await field(desktop).inputValue(), "Ada");
  await chat(desktop);
  const link = desktop.locator('button[data-live="session"]').last();
  await link.click();
  const workerDraft = desktop.getByPlaceholder("Message Codex directly…");
  const uploads = [];
  const message = "Check this CSV against the screenshot.";
  await workerDraft.fill(message);
  desktop.on("request", (request) => {
    if (request.method() === "POST" && request.url().endsWith("/api/blobs"))
      uploads.push(request.postDataJSON().name);
  });
  const png = await phone.screenshot();
  const drag = await desktop.evaluateHandle((raw) => {
    const data = new DataTransfer();
    data.items.add(new File(["tickets,unit_price\n2,42\n"], "tickets.csv", { type: "text/csv" }));
    data.items.add(
      new File([Uint8Array.from(atob(raw), (c) => c.charCodeAt(0))], "checkout.png", { type: "image/png" }),
    );
    return data;
  }, png.toString("base64"));
  for (const event of ["dragover", "drop"])
    await desktop.locator(".wc-messages").dispatchEvent(event, { dataTransfer: drag });
  await drag.dispose();
  const chips = desktop.locator(".wi-file");
  await chips.nth(1).waitFor();
  assert.deepEqual(uploads, []);
  await shot(desktop, "file-draft");
  await chat(desktop);
  assert.equal(await chips.count(), 0);
  await jump(desktop, "Verify checkout", /Verify checkout on Kubernetes/);
  await chips.nth(1).waitFor();
  assert.equal(await workerDraft.inputValue(), message);
  assert.deepEqual(uploads, []);
  const events = async () => api(cluster.url + "/api/sessions/" + worker.session_id + "/events?after_seq=0");
  const accepted = async () => (await events()).filter((ev) => ev.kind.type === "prompt_accepted");
  // Interrupt just the second request once. Corrupt its encoding so the
  // actual daemon rejects it, even with the app's service worker active.
  await desktop.evaluate(() => {
    const send = window.fetch;
    window.fetch = (url, init) => {
      if (url === "/api/blobs" && JSON.parse(init.body).name === "checkout.png") {
        window.fetch = send;
        init = { ...init, body: JSON.stringify({ ...JSON.parse(init.body), data_base64: "!" }) };
      }
      return send(url, init);
    };
  });
  await button(desktop, "Send message").click();
  await desktop.getByText(/Couldn’t attach checkout.png/).waitFor();
  assert.deepEqual(uploads, ["tickets.csv", "checkout.png"]);
  assert.equal(await workerDraft.inputValue(), message);
  assert.equal(await chips.count(), 2);
  await shot(desktop, "retained-files");
  assert.equal((await accepted()).length, 0);
  await button(desktop, "Send message").click();
  await desktop.getByText(/I received the screenshot/).waitFor();
  assert.equal(await desktop.getByText(/Couldn’t attach checkout.png/).count(), 0);
  const prompts = await accepted();
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].kind.text, message);
  assert.equal(prompts[0].kind.attachments.length, 2);
  assert.equal(await chips.count(), 0);
  assert.equal(await desktop.locator("a[download='tickets.csv']").count(), 1);
  await shot(desktop, "files-delivered");
  console.log(
    "No pre-send uploads. Interrupted upload kept the draft. Remote agent read the CSV and PNG once, in the correct formats.",
  );
  await chat(desktop);
  // Check the same route from the main composer. Switching away must not
  // move either the recipient or the file to the newly active conversation.
  await draft(desktop).fill("@Verify");
  await desktop.getByRole("button", { name: /@kubernetes \/ Verify checkout/ }).click();
  const routed = "Confirm the revised ticket count.";
  await draft(desktop).fill(routed);
  const revision = {
    name: "revision.csv",
    mimeType: "text/csv",
    buffer: Buffer.from("qty,price\n3,42\n"),
  };
  await desktop.getByLabel("Choose files").setInputFiles(revision);
  await button(desktop, "Envelope").click();
  await button(desktop, "Send message").click();
  await button(desktop, "Use Direct").click();
  assert(!uploads.includes("revision.csv"));
  await link.click();
  await workerDraft.waitFor();
  assert.equal(await chips.count(), 0);
  assert.equal(await button(desktop, "Clear route").count(), 0);
  await chat(desktop);
  assert.equal(await draft(desktop).inputValue(), routed);
  await button(desktop, "Remove revision.csv").waitFor();
  await button(desktop, "Clear route").waitFor();
  await button(desktop, "Send message").click();
  await desktop.getByText(/Sent to @kubernetes/).waitFor();
  await button(desktop.getByRole("status").filter({ hasText: /Sent to @kubernetes/ }), "Open").click();
  await workerDraft.waitFor();
  await button(desktop, "Open full session").waitFor();
  await desktop.getByText("The revision has three tickets.").waitFor();
  assert.equal((await accepted()).filter((e) => e.kind.text === routed).length, 1);
  assert.equal(uploads.filter((name) => name === "revision.csv").length, 1);
  await chat(desktop);
  console.log(
    "The file and its recipient stayed together. A direct message sent it once to the remote worker.",
  );
  // A lost prompt after successful creation should retry against that same
  // session. Never spawn another worker or silently lower isolation.
  await draft(desktop).fill("@kubernetes");
  await desktop.getByRole("button", { name: /New session on @kubernetes/ }).click();
  await draft(desktop).fill(routed);
  await desktop.getByLabel("Choose files").setInputFiles(revision);
  await button(desktop, "Send message").click();
  await button(desktop, "Send here").waitFor();
  assert.equal(uploads.filter((name) => name === revision.name).length, 1);
  await desktop.evaluate(() => {
    const send = window.fetch;
    window.fetch = (url, init) => {
      if (typeof url === "string" && url.endsWith("/prompt")) {
        window.fetch = send;
        return Promise.reject(new Error("Connection lost before sending."));
      }
      return send(url, init);
    };
  });
  await button(desktop, "Send here").click();
  await desktop
    .locator(".wi-send-error")
    .getByText(/Connection lost/)
    .waitFor();
  await button(desktop, "Direct").waitFor();
  await button(desktop, "Remove revision.csv").waitFor();
  assert.equal(await draft(desktop).inputValue(), routed);
  const created = async () =>
    (await api(cluster.url + "/api/sessions")).filter(
      (s) => s.owner_node === cluster.node_id && s.title === routed,
    );
  const [target] = await created();
  assert(target);
  await button(desktop, "Send message").click();
  await button(desktop.getByRole("status").filter({ hasText: /Sent to @kubernetes/ }), "Open").click();
  await workerDraft.waitFor();
  await desktop.getByText("The revision has three tickets.").waitFor();
  assert.deepEqual(
    (await created()).map((s) => s.session_id),
    [target.session_id],
  );
  await chat(desktop);
  assert.equal(await draft(desktop).inputValue(), "");
  console.log("A failed first message retained the draft and retried against the same new session.");
  const local = await api(laptop.url + "/api/work", {
    node_id: laptop.node_id,
    action: {
      op: "portal",
      command: {
        action: "open",
        name: "Laptop checkout",
        session_id: app.presented_by,
        app_port: previewPort,
      },
    },
  });
  await desktop.locator(".wc-portal").filter({ hasText: "Laptop checkout" }).waitFor();
  await send("Which host has the worker URL?");
  const requests = [];
  desktop.on("request", (r) => {
    if (r.url().endsWith("/api/work") && r.postDataJSON()?.action?.command?.action === "fetch")
      requests.push(r.postDataJSON().action.command.portal_id);
  });
  await desktop.locator("button[data-loopback]").last().click();
  const where = desktop.getByRole("dialog", { name: "Where is the app running?" });
  await where.waitFor();
  assert.deepEqual(requests, []);
  await shot(desktop, "choose-origin");
  await where.getByRole("button", { name: /Cluster checkout/ }).click();
  await field(desktop).waitFor();
  assert(!requests.includes(local.id));
  console.log("Ambiguous port prompted before any requests and opened only the chosen host.");
  await button(desktop, "Hide preview").click();

  let visits = 0;
  const extraPort = await listen(
    createServer((req, res) => {
      ++visits;
      res.writeHead(200, { "content-type": "text/html" }).end("<h1>Worker development server</h1>");
    }),
  );
  writeFileSync(join(repo, "worker.json"), JSON.stringify({ previewPort, extraPort }));
  await api(cluster.url + "/api/sessions/" + worker.session_id + "/prompt", {
    text: "Report your dev port to the lead.",
  });
  const echo = desktop.locator('button[data-loopback$=":' + extraPort + '"]');
  await echo.waitFor();
  assert.match(await echo.innerText(), /@kubernetes/);
  assert.equal(await desktop.locator(".wi-offer").count(), 0);
  assert.equal(visits, 0);
  await shot(desktop, "worker-echo");
  await echo.click();
  const extra = desktop.frameLocator('iframe[title*=":' + extraPort + '"]');
  await extra.getByText("Worker development server").waitFor();
  const matches = async (host) =>
    (
      await api(laptop.url + "/api/work", {
        node_id: host.node_id,
        action: { op: "portal", command: { action: "list" } },
      })
    ).portals.filter((p) => p.app_port === extraPort);
  assert.equal((await matches(laptop)).length, 0);
  assert.equal((await matches(cluster))[0].session_id, worker.session_id);
  assert.equal((await matches(cluster))[0].operator_only, true);
  await shot(desktop, "owner-preview");
  await button(desktop, "Hide preview").click();
  console.log("Resolved the repeated localhost URL from the worker’s own message. No preview before click.");
  writeFileSync(
    join(repo, "display.py"),
    String.raw`
import sys, time, os
def paint():
    sys.stdout.write("\033[?1049h\033[2J\033[H\033[1;36mATLAS  /  deployment monitor\033[0m\033[3;1HRelease candidate 42    |    staging only")
def update(n,status):
    for i in range(n):
        sys.stdout.write("\033[5;1H\033[2KBuild stage %05d   %s"% (i, "..."*6))
        if i % 90 == 89:
            sys.stdout.flush()
            time.sleep(.035)
    print("\033[5;1H\033[2K"+status+"\033[7;1H\033[2KWaiting for a key",end="",flush=True)
paint()
update(9000,"large: 9000")
input()
print("\033[9;1H\033[2KSame process / pid %s" % os.getpid(), end="",flush=True)
input()
print("\033[?1049l")
for i in range(12000):
    print("ordinary output / line %05d / test passed"%i)
    if i%400 == 399:
        time.sleep(.005)
print("ordinary output finished",flush=True)
input()
`,
  );
  await jump(desktop, "New shell in repo", /New shell in repo.*macbook/);
  await desktop.getByText("In control").waitFor();
  await type(desktop, "python3 -u display.py");
  const monitor = async (page) => {
    await waitOutput(page, "large: 9000");
    const screen = await page.locator(".wl-terminal .xterm-rows").textContent();
    assert.match(screen, /ATLAS/);
    assert.match(screen, /staging only/);
  };
  const reconnect = async () => {
    await button(desktop, "Hide terminal").click();
    await desktop.locator(".wl-terminal").waitFor({ state: "detached" });
    await jump(desktop, "shell", /Shell.*Terminal.*macbook/);
    await desktop.getByText("In control").waitFor();
  };
  await monitor(desktop);
  await jump(phone, "shell", /Shell.*Terminal.*macbook/);
  await monitor(phone);
  await button(phone, "Take control").waitFor();
  await shot(phone, "monitor-phone");
  await reconnect();
  await monitor(desktop);
  await shot(desktop, "monitor-desktop");
  const enter = () => desktop.locator(".wl-terminal textarea").press("Enter");
  await enter();
  await waitOutput(desktop, "Same process");
  await enter();
  await waitOutput(desktop, "ordinary output finished");
  await reconnect();
  await waitOutput(desktop, "ordinary output finished");
  const text = await desktop.locator(".wl-terminal .xterm-rows").textContent();
  assert(text.includes("11999"));
  assert(!text.includes("ATLAS"));
  await enter();
  console.log(
    "Restored the live terminal after 9,000 cursor updates and 12,000 lines, with a second watcher on mobile.",
  );
};
