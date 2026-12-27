// Two tabs, one device. Keep browser and OS notification settings untouched.
const { runLab, assert, until, button, field, noOverflow, delay } = require("./lab.cjs");
runLab("notifications", async ({ daemon, page, pair, shot }) => {
  const host = await daemon("desk");
  const peer = await daemon("builder");
  await pair(host, peer);
  const first = await page(host, 390, 844, "dark", { serviceWorkers: "block", sharedContext: true });
  const context = first.context();
  await context.addInitScript(() => {
    window.alerts = [];
    Object.defineProperty(document, "hasFocus", { value: () => false });
    window.Notification = class {
      static permission = "granted";
      constructor(title, options) {
        this.title = title;
        this.options = options;
        window.alerts.push(this);
      }
      close() {}
    };
  });
  // Exercise snapshots independent of the approval_requested event. A
  // machine can deliver just the new pending count after reconnection.
  let omit = false;
  await context.routeWebSocket(/\/ws$/, (socket) => {
    const server = socket.connectToServer();
    server.onMessage((message) => {
      if (omit && String(message).includes("approval_requested")) return;
      socket.send(message);
    });
  });
  const second = await context.newPage();
  second.setDefaultTimeout(7500);
  await Promise.all([first.reload(), second.goto(host.url)]);
  const tabs = [first, second];
  for (const tab of tabs) await button(tab, "2 machines").waitFor();
  const snapshots = async () =>
    (
      await Promise.all(
        tabs.map((tab, index) =>
          tab.evaluate(
            (index) =>
              window.alerts
                .filter((n) => n.options.data?.approval_id)
                .map((n) => ({ index, title: n.title, ...n.options })),
            index
          )
        )
      )
    ).flat();
  async function request(machine) {
    const session = await machine.create({
      workspace: { path: "" },
      title: "Private billing prompt",
      initial_prompt: "wisp:ask",
    });
    const pending = await until(
      async () => (await machine.call("sessions/" + session.session_id + "/approvals"))[0]
    );
    for (const tab of tabs) await tab.locator('[data-id="' + pending.approval_id + '"]').waitFor();
    return pending;
  }
  const local = await request(host);
  omit = true;
  const remote = await request(peer);
  assert.notEqual(local.approval_id, remote.approval_id);
  await until(async () => (await snapshots()).length >= 2, "Expected a local and a remote alert");
  for (const tab of tabs) await tab.evaluate(() => window.dispatchEvent(new Event("focus")));
  await delay(600);
  const captured = await snapshots();
  assert.deepEqual(
    captured.map((m) => m.data.approval_id).sort(),
    [local.approval_id, remote.approval_id].sort()
  );
  assert(!/billing|Which build profile|profile should|wisp:ask/i.test(JSON.stringify(captured)));
  const { index, data } = captured.find((m) => m.data.approval_id === remote.approval_id);
  assert.equal(data.session_id, remote.session_id);
  const picked = tabs[index];
  await picked.evaluate(
    (id) => window.alerts.find((m) => m.options.data?.approval_id === id).onclick(),
    remote.approval_id
  );
  await picked.waitForURL(new RegExp("#approval=" + remote.approval_id));
  const dialog = picked.getByRole("dialog", { name: /Decision .*builder/ });
  await dialog.getByText("Which build profile should we run?", { exact: false }).first().waitFor();
  await noOverflow(picked);
  await shot(picked, "approval-route");
  await picked.reload();
  await button(dialog, "+ Other…").tap();
  await field(dialog, "Answer · Which build profile should we run?").fill("Test on Linux");
  await button(dialog, "Submit answers").tap();
  await until(async () => !(await peer.call("sessions/" + remote.session_id + "/approvals")).length);
  assert.equal((await host.call("sessions/" + local.session_id + "/approvals")).length, 1);
  const other = tabs[1 - index];
  await other.locator('[data-id="' + remote.approval_id + '"]').waitFor({ state: "detached" });
  await other.locator('[data-id="' + local.approval_id + '"]').waitFor();
  await delay(400);
  assert.equal(
    await picked.evaluate(() => window.alerts.filter((m) => m.options.data?.approval_id).length),
    0
  );
  console.log(
    "Independent identical approvals, remote snapshot, one delivery per browser profile, private body, deep link and reload passed."
  );
  await second.close();
});
