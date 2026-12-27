// Exercise failure states before and after a real browser-direct pairing.
// Observe only transaction outcomes and paired-machine counts.
const { showTasks, runLab, assert, button, field, noOverflow } = require("./lab.cjs");
const { startDirect } = require("./direct-server.cjs");

runLab("pairing", async (lab) => {
  const { url, relay, close } = await startDirect(lab);
  try {
    const host = await lab.daemon("studio", { relay });
    await host.create({ title: "Check the receipt", workspace: { path: "" } });
    const ticket = async () => (await host.call("pair/web", { role: "client", web_app_url: url })).pair_url;
    const p = await lab.page({ url }, 375, 812, "dark", { serviceWorkers: "block" });
    const connect = button(p, "Connect to @studio");
    const link = field(p, "Pairing link or ticket");
    const start = async () => {
      await link.fill(await ticket());
      await button(p, "Review & Connect").tap();
      await connect.waitFor();
    };
    await link.waitFor();
    await p.route("**/*.wasm", (route) => route.abort());
    await p.reload();
    await button(p, "Try again").waitFor({ timeout: 18000 });
    await noOverflow(p);
    await lab.shot(p, "connection-unavailable");
    await p.unroute("**/*.wasm");
    await button(p, "Try again").tap();
    await link.waitFor();

    // A storage commit can fail after the individual writes succeeded.
    await p.evaluate(() => {
      const original = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (record, key) {
        const request = original.call(this, record, key);
        if (this.transaction.db.name === "wisp-iroh-v1" && key === "paired-nodes") {
          IDBObjectStore.prototype.put = original;
          this.transaction.abort();
        }
        return request;
      };
    });
    await start();
    await connect.tap();
    await p.getByText(/Couldn’t save this key/).waitFor();
    const clients = async () => (await host.call("peers")).filter((n) => n.role === "client").length;
    assert.equal(await clients(), 0);
    await lab.shot(p, "save-failed");
    await connect.tap();
    const task = p.locator(".task-link").filter({ hasText: "Check the receipt" }).first();
    await showTasks(p);
    await task.waitFor({ timeout: 15000 });
    assert.equal(await clients(), 1);

    // Unavailable storage must never silently replace an existing identity
    // or pass a fresh key to any previously paired machine.
    await p.addInitScript(() => {
      if (sessionStorage.getItem("block-database") === "1") {
        const open = IDBFactory.prototype.open;
        IDBFactory.prototype.open = function (name, ...rest) {
          if (name === "wisp-iroh-v1") throw Error("Storage blocked");
          return open.call(this, name, ...rest);
        };
      }
    });
    await p.evaluate(() => sessionStorage.setItem("block-database", "1"));
    await p.reload();
    await start();
    await p.getByText(/Saved connections are unavailable/).waitFor();
    const temporary = p.getByRole("checkbox", { name: /Forget the key/ });
    assert(await temporary.isChecked());
    assert(await temporary.isDisabled());
    assert.equal(await task.count(), 0);
    await lab.shot(p, "storage-unavailable");
    await connect.tap();
    await showTasks(p);
    await task.waitFor();
    assert.equal(await clients(), 2);
    await p.evaluate(() => sessionStorage.removeItem("block-database"));
    await p.reload();
    await showTasks(p);
    await task.waitFor({ timeout: 15000 });
    assert.equal(await clients(), 2);
    assert.equal(await link.count(), 0);
    // Simulate a browser that was terminated during the first synchronous
    // IndexedDB put. No pairing link or identity is in the marker.
    const recovery = await lab.page({ url }, 320, 708, "light", { serviceWorkers: "block" });
    await recovery.evaluate(() => sessionStorage.setItem("wisp-iroh-saving", "1"));
    await recovery.reload();
    await field(recovery, "Pairing link or ticket").fill(await ticket());
    await button(recovery, "Review & Connect").tap();
    await recovery.getByText(/Saving this device was interrupted/).waitFor();
    assert(await recovery.getByRole("checkbox", { name: /Forget the key/ }).isChecked());
    await noOverflow(recovery);
    await lab.shot(recovery, "interrupted-save");
    await button(recovery, "Connect to @studio").tap();
    await showTasks(recovery);
    await recovery.locator(".task-link").first().waitFor({ timeout: 15000 });
    assert.equal(await clients(), 3);
    await p.evaluate(() => sessionStorage.setItem("wisp-iroh-saving", "1"));
    await p.reload();
    await showTasks(p);
    await task.waitFor({ timeout: 15000 });
    assert.equal(await p.evaluate(() => sessionStorage.getItem("wisp-iroh-saving")), null);
    assert.equal(await clients(), 3);
    console.log("Initialization, aborted and interrupted writes, temporary device, original identity restored.");
  } finally {
    close();
  }
});
