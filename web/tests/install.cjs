// Installability, worker navigation and offline recovery on real Chromium.
// This tests the notification routing with a synthetic service worker
// message. It never enables OS notifications or changes device settings.
const { showTasks, runLab, assert, button, field, freePort, until, noOverflow, delay } = require("./lab.cjs");
runLab("install", async ({ daemon, page, shot }) => {
  const port = await freePort();
  let host = await daemon("studio", { port });
  const s = await host.create({ title: "Compare payment options", workspace: { path: "" } });
  const expired = await host.create({
    title: "Confirm pricing",
    thread_id: s.thread_id,
    parent_session_id: s.session_id,
    initial_prompt: "Approve this change",
    workspace: { path: "" },
  });
  await until(async () => (await host.call("sessions")).some((row) => row.pending_approvals === 1));
  const p = await page(host, 375, 812, "dark", { persistent: true });
  await showTasks(p);
  await p.locator(".task-link").first().tap();
  await p.waitForURL(new RegExp(s.session_id));
  await field(p, "Message agent").fill("Keep me after sleep.");
  await until(
    async () => (await host.work({ op: "draft", scope: "agent", id: s.session_id })).text === "Keep me after sleep."
  );
  const controlled = () =>
    p.evaluate(async () => {
      await navigator.serviceWorker.ready;
      return !!navigator.serviceWorker.controller;
    });
  await until(controlled);
  const cdp = await p.context().newCDPSession(p);
  const manifest = await cdp.send("Page.getAppManifest");
  assert.deepEqual(manifest.errors, []);
  const data = JSON.parse(manifest.data);
  assert.equal(data.shortcuts[0].url, "/#new");
  for (const icon of data.icons) {
    assert(
      await p.evaluate(async (src) => {
        const img = new Image();
        img.src = src;
        await img.decode();
        return img.naturalWidth > 0;
      }, icon.src)
    );
  }
  const result = await cdp.send("Page.getInstallabilityErrors");
  console.log("Installability", JSON.stringify(result));
  assert.deepEqual(result.installabilityErrors, []);
  const original = p.url();
  await host.stop();
  await p.reload({ waitUntil: "domcontentloaded" });
  await p.getByText("Unable to reach Wisp").waitFor();
  assert.equal(p.url(), original);
  await noOverflow(p);
  await shot(p, "offline");
  host = await daemon("studio", { port });
  await button(p, "Try again").tap();
  await p.locator(".phone-title").waitFor();
  await until(async () => (await field(p, "Message agent").inputValue()) === "Keep me after sleep.");
  assert.equal(p.url(), original);
  assert.deepEqual(await p.evaluate(() => caches.keys()), []);
  const decisions = async (id) =>
    (await host.call("sessions")).find((row) => row.session_id === id).pending_approvals;
  assert.equal(await decisions(expired.session_id), 0, "A restart expires the old driver request.");
  await p.locator(".attention-mini").tap();
  await p.getByText("Turn interrupted by a host restart").tap();
  await p.waitForURL(new RegExp(expired.session_id));
  await p.getByText(/Pending approvals expired/).waitFor();
  await shot(p, "interrupted");
  const decision = await host.create({
    title: "Approve updated pricing",
    thread_id: s.thread_id,
    parent_session_id: s.session_id,
    initial_prompt: "Approve this update",
    workspace: { path: "" },
  });
  await until(async () => (await decisions(decision.session_id)) === 1);
  const sw = p.context().serviceWorkers()[0];
  await sw.evaluate(
    async ({ sid, thread }) => {
      const clients = await self.clients.matchAll({ type: "window" });
      clients[0].postMessage({ type: "focus_session", session_id: sid, thread_id: thread });
    },
    { sid: decision.session_id, thread: s.thread_id }
  );
  await p.waitForURL(new RegExp(decision.session_id));
  await shot(p, "notification");
  await p.reload();
  await p.locator(".phone-title").waitFor();
  await delay(350);
  assert.equal(
    (await host.call("sessions")).find((a) => a.session_id === decision.session_id).pending_approvals,
    1
  );
  const shortcut = await page({ url: host.url + data.shortcuts[0].url }, 320, 720);
  await field(shortcut, "Objective").waitFor();
  assert.equal((await host.call("sessions")).length, 3);
  console.log(
    "Manifest, icons, New task shortcut, offline shell, saved draft, restored route and notification target passed."
  );
});
