const { showTasks, runLab, assert, until, button, field, noOverflow } = require("./lab.cjs");

runLab("moved-draft", async ({ daemon, pair, page, shot }) => {
  const studio = await daemon("studio"),
    staging = await daemon("staging");
  await pair(studio, staging);
  const session = await studio.create({ title: "Compare pricing tiers", workspace: { path: "" } });
  const id = session.session_id;
  const draft = { op: "draft", scope: "agent", id };
  const original = () => studio.work(draft);
  const moved = () => staging.work(draft);
  const offline = await page(studio, 320, 710, "light", { serviceWorkers: "block" });
  await showTasks(offline);
  const control = await page(studio, 390, 844, "dark");
  await showTasks(control);
  const input = (p) => field(p, "Message agent");
  for (const p of [offline, control]) {
    await p.locator(".task-link").filter({ hasText: session.title }).first().tap();
    await input(p).waitFor();
  }
  const tap = (label) => button(control, label).first().tap();
  await offline.route("**/api/work**", (route) => {
    const b = route.request().postData() || "";
    if (b.includes('"op":"draft"') && b.includes('"value"')) return route.abort("failed");
    return route.continue();
  });
  const text = "Keep this from the train";
  await input(offline).fill(text);
  await field(offline, "Choose attachments").setInputFiles([
    { name: "train.txt", mimeType: "text/plain", buffer: Buffer.from("Price tiers\n") },
  ]);
  await button(offline, "Remove train.txt").waitFor();
  await offline.context().setOffline(true);
  await offline.getByText("Draft hasn’t synced", { exact: true }).waitFor();
  assert.equal((await original()).text, "");
  await input(control).fill("Take both drafts");
  await tap("More options");
  await tap("Hand off work");
  await tap("Move this session");
  await tap("Check destination");
  await control.getByText(/Includes the synced draft/).waitFor();
  assert.equal((await original()).text, "Take both drafts");
  const newer = "Compare these options.";
  await studio.work({ ...draft, value: { ...(await original()), text: newer } });
  await tap("Move session");
  await tap("Check outcome");
  await control.getByText(/original host still owns/).waitFor();
  assert.equal((await staging.call("sessions")).filter((s) => s.owner_node === staging.info.node_id).length, 0);
  await tap("Check destination");
  await tap("Move session");
  await until(async () => (await staging.call("sessions")).find((s) => s.session_id === id && s.generation === 2));
  await until(async () => (await input(control).inputValue()) === newer);
  await offline.context().setOffline(false);
  await offline.unroute("**/api/work**");
  await offline.reload();
  await offline.getByText("Compare drafts", { exact: true }).tap();
  await offline.locator(".draft-alert pre").filter({ hasText: text }).waitFor();
  await offline.locator(".draft-alert pre").filter({ hasText: newer }).waitFor();
  await noOverflow(offline);
  await shot(offline, "compare");
  assert.equal((await moved()).text, newer);
  assert.equal((await moved()).attachments.length, 0);
  await button(offline, "Add to draft").tap();
  await button(offline, "Remove train.txt").waitFor();
  const merged = newer + "\n\n" + text;
  await until(async () => (await moved()).text === merged);
  assert.equal((await moved()).attachments.length, 1);
  await offline.reload();
  await until(async () => (await input(offline).inputValue()) === merged);
  assert.equal(await button(offline, "Add to draft").count(), 0);
  await button(offline, "Remove train.txt").waitFor();
  await shot(offline, "recovered");
  const events = await staging.call("sessions/" + id + "/events?after_seq=0");
  assert.equal(events.filter((e) => e.kind.type === "prompt_accepted").length, 0);
  console.log(
    "Draft changed after preview blocked transfer. Offline edits and an attachment survived move, reload and explicit recovery with no prompt sent."
  );
});
