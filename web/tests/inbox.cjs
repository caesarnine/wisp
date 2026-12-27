// Acknowledgements belong to a single host and failure, never its label.
// An independently launched check with the same name must require review.
const { runLab, assert, button, until, join, noOverflow } = require("./lab.cjs");
runLab("inbox", async ({ daemon, repo, page, shot }) => {
  let host = await daemon("inbox");
  host.cli("access", "local", "--allow", "commands");
  const path = repo(join(host.home, "mobile"));
  const root = await host.create({ title: "Mobile release", workspace: { path } });
  const overview = () => host.work({ op: "overview" });
  const ws = Object.values((await overview()).checkouts).find((w) => w.path === path);
  async function fail(request_id) {
    const row = await host.work({
      op: "check",
      checkout_id: ws.id,
      command: { action: "start", request_id, name: "Test", command: "echo fixture; exit 6", inputs: [] },
    });
    return until(async () => (await overview()).acknowledgments[row.id]);
  }
  const first = await fail("one");
  const desktop = await page(host, 1280, 790, "dark");
  const phone = await page(host, 320, 700);
  const ack = (p) => button(p, "Acknowledge");
  await ack(desktop).waitFor();
  await ack(phone).waitFor();
  await noOverflow(phone);
  await shot(phone, "failure-320");
  await ack(phone).tap();
  await ack(desktop).waitFor({ state: "detached", timeout: 5000 });
  const old = {
    op: "acknowledge",
    session_id: root.session_id,
    checkout_id: ws.id,
    key: first.key,
    expected: 0,
    acknowledged: true,
  };
  await assert.rejects(host.work(old), /Another device/);
  await desktop.close();
  await phone.close();
  await host.stop();
  host = await daemon("inbox");
  const p = await page(host, 390, 844, "dark");
  await p.locator(".tab-bar button").nth(2).tap();
  await p.locator(".finished-inbox summary").tap();
  await button(p, "Reopen").waitFor();
  await noOverflow(p);
  await button(p, "Reopen").tap();
  await ack(p).waitFor();
  await ack(p).tap();
  await p.locator(".finished-inbox summary").tap();
  await button(p, "Reopen").waitFor();
  const second = await fail("two");
  assert(!second.acknowledged);
  assert.notEqual(first.key, second.key);
  await assert.rejects(host.work({ ...old, expected: 3, acknowledged: false }), /check changed/);
  await p.reload();
  await ack(p).waitFor();
  assert.equal(await p.locator(".action-row").count(), 1);
  await button(p, "Review check").tap();
  await p.locator(".run-output").filter({ hasText: "fixture" }).waitFor();
  await noOverflow(p);
  console.log(
    "Saved and restored the exact check acknowledgment. Stale edits rejected. New failure visible."
  );
});
