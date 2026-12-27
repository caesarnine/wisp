const { showTasks, runLab, assert, until, button, field, noOverflow, delay } = require("./lab.cjs");

runLab("continuity", async ({ daemon, pair, page, shot }) => {
  const main = await daemon("studio");
  const worker = await daemon("builder");
  await pair(main, worker);
  const s = await worker.create({ title: "Estimate monthly costs", workspace: { path: "" } });
  const p = await page(main, 320, 708, "light", { serviceWorkers: "block" });
  await showTasks(p);
  const d = await page(worker, 1220, 760, "dark");
  const work = (action) => worker.work({ session_id: s.session_id, ...action });
  const remote = () => work({ op: "draft", scope: "agent", id: s.session_id });
  const queue = () => work({ op: "prompt", command: { action: "list" } });
  const events = async () =>
    (await worker.call("sessions/" + s.session_id + "/events?after_seq=0")).filter(
      (e) => e.kind.type === "prompt_accepted"
    );
  const compose = (p) => field(p, "Message agent");
  const saved = async (p, text) => until(async () => (await compose(p).inputValue()) === text, "Missing " + text);
  const enter = async (p) => {
    await p.locator(".task-link").filter({ hasText: s.title }).first().click();
    await compose(p).waitFor();
  };
  await enter(p);
  const start = "Compare plans. Check the attached sample.";
  await compose(p).fill(start);
  let continueUpload,
    uploads = 0;
  const stalled = new Promise((resolve) => {
    continueUpload = resolve;
  });
  await p.route("**/api/blobs", async (route) => {
    uploads++;
    if (uploads === 1) await stalled;
    await route.continue();
  });
  await field(p, "Choose attachments").setInputFiles([
    { name: "tiers.csv", mimeType: "text/csv", buffer: Buffer.from("name,cost\nA,5\n") },
    { name: "plans.png", mimeType: "image/png", buffer: await p.screenshot() },
  ]);
  await until(() => uploads === 1, "Upload didn't start");
  await button(p, "Back to tasks").tap();
  await enter(p);
  await p.getByText(/Uploading 1 of 2/).waitFor();
  assert.equal(await button(p, "Retry upload").count(), 0);
  assert(await button(p, "Send message").isDisabled());
  await shot(p, "pending-upload");
  continueUpload();
  await until(async () => (await remote()).attachments.length === 2, "Files did not reach builder");
  assert.equal(uploads, 2);
  await enter(d);
  await saved(d, start);
  await button(d, "Remove tiers.csv").waitFor();
  await button(d, "Remove image").waitFor();
  await shot(d, "restored");
  await p.reload();
  await saved(p, start);
  await button(p, "Remove image").waitFor();
  await shot(p, "phone-attachments");
  await noOverflow(p);

  // Simulate independent concurrent edits with no last-writer-wins.
  await p.context().setOffline(true);
  await compose(p).fill("Save a copy for the phone");
  await compose(d).fill("Keep the desktop draft");
  await until(async () => (await remote()).text === "Keep the desktop draft");
  await p.getByText("Draft hasn’t synced", { exact: true }).waitFor();
  await shot(p, "offline");
  await p.context().setOffline(false);
  await button(p, "Keep mine").waitFor();
  await p.getByText("Compare drafts", { exact: true }).tap();
  await p.locator(".draft-alert pre").filter({ hasText: "Keep the desktop draft" }).waitFor();
  await shot(p, "conflict");
  assert(await button(p, "Send message").isDisabled());
  await button(p, "Keep mine").tap();
  await until(async () => (await remote()).text === "Save a copy for the phone");
  await d.reload();
  await saved(d, "Save a copy for the phone");
  await compose(d).fill("wisp:ask");
  await button(d, "Send message").click();
  await until(async () => (await events()).length === 1, "No question");
  assert.equal((await events())[0].kind.attachments.length, 2);
  await until(async () => (await worker.call("sessions"))[0].pending_approvals);
  await p.reload();
  await saved(p, "");
  await compose(p).fill("Never run this");
  await button(p, "Send message").tap();
  await button(p, "Remove queued prompt").waitFor();
  await p.reload();
  await button(p, "Remove queued prompt").tap();
  await until(async () => (await queue()).pending.length === 0);
  await compose(p).fill("After the answer");
  await button(p, "Send message").tap();
  await button(p, "Remove queued prompt").waitFor();
  assert.equal((await events()).length, 1);
  await shot(p, "queued");
  await d.reload();
  await d.getByText("After the answer", { exact: true }).first().waitFor();
  await button(d, "Inbox").click();
  await button(d, "Review request").first().click();
  await d.locator("dialog").getByText("Debug", { exact: true }).first().click();
  await shot(d, "question");
  await d
    .locator("dialog")
    .getByRole("button", { name: /submit|send answer/i })
    .first()
    .click();
  await until(async () => (await events()).length === 2, "Queued follow-up was not delivered");
  await until(async () => (await worker.call("sessions"))[0].state === "idle");
  assert.deepEqual(
    (await events()).map((e) => e.kind.text),
    ["wisp:ask", "After the answer"]
  );

  // The host accepts a send. Lose that response and every queue query until
  // the tab reloads. Read receipts are the only recovery requests allowed.
  // Type before the first draft read comes back. A sent prompt leaves a
  // versioned, blank draft. It must not look like a competing edit.
  async function typeDuringRead(text) {
    let arrive,
      awaitingDraft = false;
    const waitForTyping = new Promise((resolve) => {
      arrive = resolve;
    });
    const slowRead = async (route) => {
      const { action } = route.request().postDataJSON();
      if (action.op !== "draft" || action.scope !== "agent" || action.value) return route.continue();
      awaitingDraft = true;
      await waitForTyping;
      return route.continue();
    };
    await p.route("**/api/work", slowRead);
    try {
      await p.reload();
      await saved(p, "");
      await until(() => awaitingDraft);
      await compose(p).fill(text);
    } finally {
      arrive();
      await p.unroute("**/api/work", slowRead);
    }
  }
  const beforeTyping = await remote();
  assert(beforeTyping.version > 0 && beforeTyping.text === "");
  await typeDuringRead("Deliver exactly once");
  await until(
    async () => (await remote()).text === "Deliver exactly once",
    "A versioned blank draft blocked early typing",
    3500
  );
  assert.equal(await button(p, "Keep mine").count(), 0);
  let sends = 0,
    dropped = false;
  const lost = async (route) => {
    const { action } = route.request().postDataJSON();
    if (action.op === "prompt" && action.command.action === "submit") {
      sends++;
      const response = await route.fetch();
      assert(response.ok());
      dropped = true;
      return route.abort();
    }
    if (dropped && action.op === "prompt") return route.abort();
    return route.continue();
  };
  await p.route("**/api/work", lost);
  await button(p, "Send message").tap();
  await p.getByText("Delivery unknown", { exact: true }).waitFor();
  assert(await button(p, "Send message").isDisabled());
  await shot(p, "unknown");
  await p.unroute("**/api/work", lost);
  await p.reload();
  await until(async () => (await worker.call("sessions"))[0].state === "idle");
  await saved(p, "");
  assert.equal(sends, 1);
  assert.equal((await events()).filter((e) => e.kind.text === "Deliver exactly once").length, 1);
  await shot(p, "confirmed");
  await noOverflow(p);

  // The same race with content from another device is a genuine conflict.
  await d.reload();
  await enter(d);
  await saved(d, "");
  await compose(d).fill("Desktop has notes");
  await until(async () => (await remote()).text === "Desktop has notes");
  await typeDuringRead("Keep my phone notes too");
  await button(p, "Use other draft").waitFor();
  assert.equal(await compose(p).inputValue(), "Keep my phone notes too");
  assert.equal((await remote()).text, "Desktop has notes");
  assert(await button(p, "Send message").isDisabled());
  await button(p, "Use other draft").tap();
  await saved(p, "Desktop has notes");

  await button(p, "Back to tasks").tap();
  await button(p, "New task").tap();
  await field(p, "Objective").fill("Unsent objective");
  await field(p, "Choose files").setInputFiles({
    name: "pending.log",
    mimeType: "text/plain",
    buffer: Buffer.from("log"),
  });
  await delay(100);
  await p.reload();
  await field(p, "Objective").waitFor();
  assert.equal(await field(p, "Objective").inputValue(), "Unsent objective");
  await button(p, "Remove pending.log").waitFor();
  console.log(
    "Two clients, host-side draft, remote image and CSV, conflict, offline, durable queue, lost acknowledgment and unsent files verified"
  );
});
