// A user can deny a browser access to all local storage. In that case the
// current tab must remain usable and Wisp must not promise recovery on reload.
const { showTasks, runLab, assert, button, field, until, noOverflow } = require("./lab.cjs");

runLab("storage", async ({ daemon, page, shot }) => {
  const host = await daemon("studio");
  const phone = await page(host, 320, 712, "dark", { serviceWorkers: "block" });
  await showTasks(phone);
  await phone.addInitScript(() => {
    for (const k of ["sessionStorage", "localStorage", "indexedDB"]) {
      Object.defineProperty(window, k, {
        get() {
          throw new DOMException("Storage denied", "SecurityError");
        },
      });
    }
  });
  await phone.reload();
  const tap = (name) => button(phone, name).first().tap();
  await phone.getByText(/Browser storage is limited/).waitFor();
  await tap("New task");
  const title = "What changed in our pricing plan?";
  const objective = field(phone, "Objective");
  await objective.fill(title);
  await field(phone, "Choose files").setInputFiles({
    name: "billing.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("Plan change"),
  });
  await button(phone, "Remove billing.txt").waitFor();
  await noOverflow(phone);
  await shot(phone, "temporary");
  await tap("Dismiss storage warning");
  await tap("Back to tasks");
  await tap("New task");
  assert.equal(await objective.inputValue(), title);
  await button(phone, "Remove billing.txt").waitFor();
  await tap("Send objective");
  await phone.locator(".phone-title").filter({ hasText: title }).waitFor();
  const follow = "Check the annual plan too.";
  await field(phone, "Message agent").fill(follow);
  const [session] = await host.call("sessions");
  const read = () => host.work({ op: "draft", scope: "agent", id: session.session_id });
  await until(async () => (await read()).text === follow);
  await tap("Back to tasks");
  await phone.locator(".task-link").filter({ hasText: title }).first().tap();
  assert.equal(await field(phone, "Message agent").inputValue(), follow);
  const desktop = await page(host, 1280, 780);
  await desktop.locator(".task-link").filter({ hasText: title }).first().click();
  await until(async () => (await field(desktop, "Message agent").inputValue()) === follow);
  assert.equal((await host.call("sessions")).length, 1);
  // Quota exhaustion during editing must not lose the new value in the tab.
  await desktop.evaluate(() => {
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, ...args) {
      if (key.startsWith("wisp.new-")) throw new DOMException("Full", "QuotaExceededError");
      return set.call(this, key, ...args);
    };
  });
  await button(desktop, "New task").first().click();
  await field(desktop, "Objective").fill("Test a new tier");
  await desktop.getByText(/Browser storage is limited/).waitFor();
  await desktop.locator(".task-link").filter({ hasText: title }).first().click();
  await field(desktop, "Message agent").waitFor();
  await button(desktop, "New task").first().click();
  assert.equal(await field(desktop, "Objective").inputValue(), "Test a new tier");
  await shot(desktop, "full");
  console.log(
    "No local storage, unavailable IndexedDB, preserved in-tab objective and file, host draft, desktop continuation and quota failure."
  );
});
