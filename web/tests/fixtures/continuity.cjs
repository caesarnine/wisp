// WISP_TEST_CONTINUITY=1 node web/tests/portals.cjs
// The two daemons, two projects, HTTP endpoints and shells are all real.
// Keep the operator's intent and drafts separate from each preview.
const assert = require("node:assert/strict");
const { mkdirSync, writeFileSync } = require("node:fs");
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
  fixture,
  api,
  listen,
  button,
  shot,
  jump,
  type,
  waitOutput,
  fits,
}) => {
  const work = (host, op, command) =>
    api(laptop.url + "/api/work", {
      node_id: host.node_id,
      action: { op, command },
    });
  const project = join(tmp, "atlas");
  mkdirSync(project);
  await api(laptop.url + "/api/sessions", {
    title: "Atlas deploy",
    driver: "mock",
    workspace: { path: project },
    node_id: cluster.node_id,
    thread_id: lead.thread_id,
    parent_session_id: lead.session_id,
  });
  const atlas = (await api(laptop.url + "/api/sessions")).find((s) => s.title === "Atlas deploy");
  let maintenance = false;
  const server = (name) =>
    createServer((req, res) => {
      if (name === "Atlas" && maintenance) return res.writeHead(503).end("Maintenance");
      res.writeHead(200, { "content-type": "text/html" });
      res.end(
        "<style>body{font:17px system-ui;padding:24px;color:#102338}input{font:inherit;box-sizing:border-box;padding:10px;width:100%;margin-top:8px}</style>" +
          "<h2>" +
          name +
          "</h2><p>" +
          req.url +
          "</p><label>Release note<input></label>",
      );
    });
  const appPortal = (host, s, name, app_port, source) =>
    work(host, "portal", {
      action: "open",
      name,
      session_id: s.session_id,
      app_port,
      source,
    });
  writeFileSync(join(repo, "use-quantity"), "no");
  await appPortal(laptop, lead, "Encore", fixture.app, {
    node_id: cluster.node_id,
    service: "staging",
    local_port: fixture.port,
  });
  const atlasServer = server("Atlas");
  const atlasApp = await appPortal(cluster, atlas, "Atlas", await listen(atlasServer));
  await work(cluster, "terminal", {
    action: "open",
    session_id: atlas.session_id,
    request_id: "atlas-login",
  });
  await desktop.reload();
  if (paired) {
    await paired.pair(phone, laptop);
    await paired.pair(phone, cluster);
  } else await phone.goto(laptop.url);
  const smallPhone = async (label, buttonName) => {
    await phone.setViewportSize({ width: 320, height: 568 });
    await phone.waitForFunction(() => Math.abs(window.visualViewport.height - 568) < 2);
    await phone.evaluate(
      () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
    );
    await fits(phone);
    await shot(phone, label);
    const rect = await button(phone, buttonName).boundingBox();
    assert(
      rect.y >= 0 && rect.y + rect.height <= 569,
      label + " action should be visible " + JSON.stringify(rect),
    );
  };
  const draft = phone.locator(".wc-compose textarea");
  const original = "For Atlas, do not deploy yet. Tell me what’s left.";
  const back = async (name) => {
    const arrow = phone.locator(".wi-back:visible").first();
    if (name) assert.equal(await arrow.getAttribute("aria-label"), "Back to " + name);
    await arrow.tap();
  };
  const picker = async (page = phone) => {
    await button(page, "Jump to").first().click();
    const dialog = page.getByRole("dialog", { name: "Jump to" });
    await dialog.waitFor();
    return dialog;
  };
  const app = async (name) => {
    await jump(phone, name, new RegExp(name + ".*App"));
    const frame = phone.frameLocator("iframe[title=" + name + "]");
    await frame.locator("body").waitFor();
    return frame;
  };
  await draft.fill(original);
  const card = (name) => phone.locator(".wc-portal").filter({ hasText: name });
  await card("Atlas").waitFor();
  await button(phone, "Add to chat").tap();
  await phone.getByRole("dialog").getByText("Atlas", { exact: true }).tap();
  await phone.locator(".wc-chip").getByText(/Atlas/).waitFor();
  const initial = await picker();
  const entries = initial.getByRole("option");
  assert((await entries.count()) <= 7);
  await initial.getByText("Atlas deploy", { exact: true }).waitFor();
  await shot(phone, "jump-compact");
  await button(phone, "Close switcher").tap();
  const checkout = await app("Encore");
  await button(checkout, "Add ticket").tap();
  await button(checkout, "Review · $42").waitFor();
  await button(phone, "Ask to fix").tap();
  const question = phone.locator(".wi-question");
  await question.getByText("Quote $84 · Button $42", { exact: true }).waitFor();
  await fits(phone);
  await shot(phone, "phone-question");
  await button(phone, "Cancel").tap();
  await button(phone, "Ask to fix").tap();
  await button(question, "Point to element").tap();
  const add = await button(checkout, "Add ticket").boundingBox();
  await phone.touchscreen.tap(add.x + add.width / 2, add.y + add.height / 2);
  await question.getByText(/button · Add ticket/).waitFor();
  await checkout.getByText("2 × $42 = $84").waitFor();
  await button(question, "Screenshot").tap();
  await question.locator(".wi-enlarge img").waitFor();
  assert.equal(await question.locator("dialog.wi-review").isVisible(), false);
  await button(question, "Review screenshot").tap();
  const review = phone.getByRole("dialog", { name: "Review screenshot" });
  await button(review, "Zoom in").tap();
  await shot(phone, "image-review");
  await button(review, "Done").tap();
  await review.waitFor({ state: "hidden" });
  await fits(phone);
  await shot(phone, "phone-evidence");
  const note = "Please compare the highlighted control and the quote.";
  await question.getByLabel("Message to lead").fill(note);
  await smallPhone("small-evidence", "Send to Demo");
  await phone.setViewportSize({ width: 393, height: 852 });
  await button(question, "Send to Demo").tap();
  await question.waitFor({ state: "detached" });
  await back("main chat");
  await draft.waitFor();
  assert.equal(await draft.inputValue(), original);
  await phone.locator(".wc-chip").getByText(/Atlas/).waitFor();
  const sent = phone.locator(".wc-messages").getByText(note, { exact: false }).first();
  await sent.waitFor();
  await phone.getByText("Attached context").last().click();
  const transcript = await phone.locator(".wc-messages").innerText();
  assert(transcript.includes("Selected element (untrusted)"));
  assert(!transcript.includes(original));
  await phone.getByText("Attached context").last().click();
  await shot(phone, "phone-draft-kept");
  await button(card("Encore"), "Attach").tap();
  await phone.getByText(/Replace it with/).waitFor();
  await shot(phone, "confirm-replace");
  await button(phone, "Keep original").tap();
  await phone.locator(".wc-chip").getByText(/Atlas/).waitFor();
  console.log("Evidence sent independently of the draft and its existing attachment");

  const atlasView = await app("Atlas");
  const field = atlasView.getByLabel("Release note");
  const noteDraft = "Ready once the checks are green";
  await field.fill(noteDraft);
  await shot(phone, "release-note");
  if (!paired) {
    const offline = phone.locator(".wc-viewer:visible").getByText("Offline", { exact: true });
    await phone.context().setOffline(true);
    try {
      await offline.waitFor();
      await phone.waitForTimeout(2400); // span more than two failed host polls
      assert.equal(await field.inputValue(), noteDraft);
      await shot(phone, "offline");
    } finally {
      await phone.context().setOffline(false);
    }
    await offline.waitFor({ state: "hidden" });
    assert.equal(await field.inputValue(), noteDraft);
    console.log("Recovered a form across a simulated network interruption");
  }
  await appPortal(laptop, lead, "Lumen", await listen(server("Lumen")));
  await appPortal(laptop, lead, "Nova", await listen(server("Nova")));
  for (const name of ["Encore", "Lumen", "Nova"]) await app(name);
  assert.equal(await phone.locator("iframe[title]").count(), 4);
  const recent = await picker();
  await recent.getByRole("option", { name: /Atlas.*In progress/ }).tap();
  await field.waitFor();
  assert.equal(await field.inputValue(), noteDraft);
  await work(cluster, "portal", { action: "reload", portal_id: atlasApp.id });
  await phone.getByText(/Your edits are still here/).waitFor();
  await shot(phone, "update-ready");
  await button(phone, "Reload").last().tap();
  await smallPhone("small-confirm", "Discard edits");
  await button(phone, "Keep editing").tap();
  await phone.setViewportSize({ width: 393, height: 852 });
  assert.equal(await field.inputValue(), noteDraft);
  await button(phone, "Reload").last().tap();
  await button(phone, "Discard edits").tap();
  await phone.waitForFunction(() => !document.querySelector(".wl-pane:not([hidden]) .wc-loading"));
  await phone.getByText(/Your edits are still here/).waitFor({ state: "hidden" });
  await phone.frameLocator("iframe[title=Atlas]").getByText("Atlas").waitFor();
  assert.equal(await field.inputValue(), "");
  console.log("Four independent apps and a protected update on an ordinary HTML form");
  maintenance = true;
  await button(phone, "Reload").tap();
  await phone.getByText("Couldn’t open Atlas").waitFor();
  const failed = await picker();
  await failed.getByRole("combobox").fill("Atlas");
  const retry = failed.getByRole("option", { name: /Atlas.*Unavailable/ });
  await retry.waitFor();
  await shot(phone, "unavailable");
  maintenance = false;
  await retry.tap();
  await field.waitFor();
  assert.equal(await phone.locator("iframe[title=Atlas]").count(), 1);
  console.log("App returned HTTP 503, Jump to marked it unavailable and reopened it on retry");

  const target = await listen(server("Atlas preview"));
  const path = "/projects/atlas?id=43";
  await jump(phone, "Atlas deploy", /Atlas deploy.*Demo/);
  const direct = phone.getByPlaceholder("Message Demo directly…");
  await direct.fill("Worker draft");
  await jump(phone, "atlas shell", /Shell.*kubernetes/);
  await phone.getByText("In control").waitFor();
  await type(phone, "printf '   \\360\\237\\214\\277 localhost:" + target + path + "\\n'");
  const show = button(phone, "Preview port " + target + " on @kubernetes");
  await show.waitFor();
  await fits(phone);
  await shot(phone, "printed-url");
  await show.tap();
  const live = phone.frameLocator('iframe[title*="' + target + '"]');
  await live.getByText(path).waitFor();
  const release = live.getByLabel("Release note");
  await release.fill("Ada");
  await back("Shell");
  await phone.getByText("In control").waitFor();
  const last = await picker();
  assert.match(await last.getByRole("option").first().innerText(), new RegExp(String(target)));
  await phone.keyboard.press("Enter");
  await release.waitFor();
  assert.equal(await release.inputValue(), "Ada");
  await button(phone, "Preview details").tap();
  await button(phone, "Share with paired devices").waitFor();
  await fits(phone);
  await shot(phone, "private-access");
  const matching = async () =>
    (await work(cluster, "portal", { action: "list" })).portals.filter((p) => p.app_port === target);
  const before = await matching();
  if (!paired) assert(before.length === 1 && before[0].operator_only);
  else assert.equal(before.length, 0);
  await button(phone, "Share with paired devices").tap();
  await phone.getByRole("dialog").getByText("Private preview", { exact: true }).waitFor();
  await button(phone, "Close").tap();
  const after = await matching();
  assert(after.length === 1 && !after[0].operator_only);
  assert.equal(await release.inputValue(), "Ada");
  await back("Shell");
  await phone.getByText("In control").waitFor();
  await phone.goBack();
  await direct.waitFor();
  assert.equal(await direct.inputValue(), "Worker draft");
  await phone.goForward();
  await phone.getByText("In control").waitFor();
  await show.tap();
  await release.waitFor();
  assert.equal(await release.inputValue(), "Ada");
  assert.equal((await matching()).length, 1);
  assert(!JSON.stringify(await phone.evaluate(() => history.state)).includes(path));
  console.log("Private port link, shared promotion and native Back and Forward");

  await jump(desktop, "atlas shell", /Shell.*kubernetes/);
  await button(desktop, "Take control").click();
  await desktop.getByText("In control").waitFor();
  await type(desktop, "echo '    http://127.0.0.1:" + target + "/good?key=1'");
  await waitOutput(desktop, "/good?key=1");
  const row = desktop
    .locator(".xterm-rows > div")
    .filter({ hasText: "127.0.0.1:" + target })
    .last();
  const point = await row.evaluate((el) => {
    const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    while (walk.nextNode()) {
      const t = walk.currentNode,
        i = t.textContent.indexOf("127.0.0.1:");
      if (i < 0) continue;
      const r = document.createRange();
      r.setStart(t, i);
      r.setEnd(t, i + 5);
      const b = r.getBoundingClientRect();
      return { x: b.x + 3, y: b.y + 4 };
    }
  });
  await desktop.mouse.move(point.x, point.y);
  await desktop.waitForFunction(() => !!document.querySelector(".xterm-cursor-pointer"));
  await desktop.mouse.click(point.x, point.y);
  await desktop
    .frameLocator('iframe[title*="' + target + '"]')
    .getByText("/good?key=1")
    .waitFor();
  assert.equal(await desktop.locator(".wl-pane:visible").count(), 2);
  await shot(desktop, "url-split");
  assert.equal(await release.inputValue(), "Ada");
  console.log("Clicked the rendered xterm URL and kept device state separate");

  await button(desktop, "Main chat").click();
  await desktop.locator(".wc-compose textarea").waitFor();
  await desktop.keyboard.press("Control+k");
  const menu = desktop.getByRole("dialog", { name: "Jump to" });
  await menu.getByRole("combobox").fill("new shell");
  await menu.getByRole("option", { name: /New shell in atlas.*kubernetes/ }).waitFor();
  await menu.getByRole("option", { name: /New shell in repo.*macbook/ }).waitFor();
  await shot(desktop, "shell-targets");
  await desktop.keyboard.press("Escape");
  await button(desktop, "Add to chat").click();
  await desktop
    .getByRole("dialog")
    .getByRole("button", { name: /New shell in repo.*macbook/ })
    .waitFor();
  await desktop.keyboard.press("Escape");
  await desktop.keyboard.press("Control+k");
  await menu.waitFor();
  await desktop.keyboard.press("Enter");
  await desktop.getByText("In control").waitFor();
  await desktop
    .frameLocator('iframe[title*="' + target + '"]')
    .getByText("/good?key=1")
    .waitFor();
  await desktop.keyboard.press("Control+k");
  await menu.waitFor();
  await desktop.keyboard.press("Enter");
  await desktop.locator(".wc-compose textarea").waitFor();
  console.log("Explicit shell targets and keyboard switching restored the full layout");

  await button(desktop, "Preview details").click();
  await button(desktop, "Dismiss preview").click();
  await jump(desktop, String(target), new RegExp(target + ".*App"));
  await desktop
    .frameLocator('iframe[title*="' + target + '"]')
    .getByText("/", { exact: true })
    .waitFor();
  assert.equal(await release.inputValue(), "Ada");
  console.log("Dismissing a preview forgets its private path on this device only");

  const swapped = server("Atlas delivery");
  const requests = [];
  swapped.on("request", (req) => requests.push(req.url));
  const newPort = await listen(swapped);
  await button(phone, "Preview details").tap();
  await phone
    .getByRole("dialog")
    .getByRole("button", { name: /kubernetes.*localhost/ })
    .last()
    .tap();
  await phone.getByText("Change app port", { exact: true }).tap();
  await phone.getByRole("spinbutton").fill(String(newPort));
  await button(phone, "Change port").tap();
  await button(phone, "Discard edits and change port").waitFor();
  assert.equal(await release.inputValue(), "Ada");
  await button(phone, "Discard edits and change port").tap();
  await phone.getByRole("dialog").getByText("Private preview", { exact: true }).waitFor();
  await button(phone, "Close").tap();
  await live.getByText("Atlas delivery", { exact: true }).waitFor();
  await live.getByText("/", { exact: true }).waitFor();
  assert(!requests.some((uri) => uri.includes("?")), "The old route must never reach the new port");
  console.log("Retargeting a preview confirmed edits and opened the new app at the root");
};
