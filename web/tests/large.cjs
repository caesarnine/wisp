// Exercise paged Git review over a delayed daemon request. No file
// contents or patch bodies are fabricated in the browser.
const { showTasks, runLab, assert, until, button, field, noOverflow, delay, fs, join } = require("./lab.cjs");
runLab("large", async ({ tmp, repo, daemon, git, page, shot, write }) => {
  const source =
    Array.from(
      { length: 12500 },
      (_, i) => "export const price" + (i + 1) + " = " + (i + 1) + "; // Monthly subscription, quoted in € and ¥."
    ).join("\n") + "\n";
  const path = "src/prices.ts";
  const root = repo(join(tmp, "studio/store"), { [path]: "// Generated prices\n" });
  write(join(root, path), source);
  const host = await daemon("studio");
  const s = await host.create({ title: "Update the regional price list", workspace: { path: root } });
  const ws = Object.values((await host.work({ op: "overview" })).checkouts)[0];
  const request = (command) => host.work({ op: "git", checkout_id: ws.id, command });
  const { version } = (await request({ action: "summary", scope: "working" })).files[0];
  let chunks = [],
    offset = 0,
    pages = [];
  do {
    const result = await request({ action: "patch", path, scope: "working", version, offset });
    assert.equal(result.offset, offset);
    assert(Buffer.byteLength(result.patch) <= 160 * 1024);
    if (!offset) pages = result.pages;
    else assert.deepEqual(result.pages, pages);
    chunks.push(result.patch);
    offset = result.next;
  } while (offset);
  assert(pages.length >= 6);
  assert.equal(chunks.join("").trim(), git(root, "diff", "--no-color", "HEAD", "--", path));
  const stats = [];
  for (const [width, height] of [
    [320, 700],
    [390, 844],
    [1380, 840],
  ]) {
    const p = await page(host, width, height, width === 390 ? "dark" : "light", { serviceWorkers: "block" });
    await showTasks(p);
    const calls = [];
    await p.route("**/api/work", async (route) => {
      const { action } = route.request().postDataJSON();
      if (action.op === "git" && action.command.action === "patch") {
        calls.push(action.command.offset);
        await delay(100);
      }
      await route.continue();
    });
    await p.locator(".task-link").filter({ hasText: s.title }).first().click();
    await button(p, "Changes").first().click();
    const tools = p.locator(".bench-pane[aria-label=Changes]");
    const diff = tools.getByRole("region", { name: "File diff" });
    const sections = field(p, "Diff section");
    const start = Date.now();
    await button(tools, "Review " + path).click();
    await button(diff, "Comment on new line 1").waitFor();
    const openMs = Date.now() - start;
    const target = pages.at(-1);
    const line = target.new + 14;
    const jump = Date.now();
    await sections.selectOption("" + target.offset);
    await button(diff, "Comment on new line " + line).waitFor();
    const jumpMs = Date.now() - jump;
    const current = diff.locator(".patch-line").filter({ hasText: "price" + line + " " });
    assert((await current.locator("button").getAttribute("aria-label")).endsWith("line " + line));
    const maxRows = await diff.locator(".patch-line").count();
    assert(maxRows <= 360);
    assert.deepEqual(calls, [0, target.offset]);
    await diff.evaluate((el) => (el.scrollTop = 1180));
    await delay(150);
    const position = await diff.evaluate((el) => el.scrollTop);
    assert(position > 200);
    await noOverflow(p);
    await shot(p, "review-" + width);
    await p.reload();
    await current.waitFor();
    await until(async () => Math.abs(position - (await diff.evaluate((el) => el.scrollTop))) < 2);
    assert.deepEqual(calls, [0, target.offset, target.offset]);
    await button(diff, "Previous section").click();
    const previous = pages.at(-2);
    await until(async () => +(await sections.inputValue()) === previous.offset);
    await button(diff, "Next section").click();
    await current.waitFor();
    assert.equal(+(await sections.inputValue()), target.offset);
    const heap = await p.evaluate(() => Math.round(performance.memory?.usedJSHeapSize / 1048576));
    stats.push({
      width,
      openMs,
      jumpMs,
      sections: pages.length,
      sourceBytes: Buffer.byteLength(source),
      maxRows,
      usedHeapMiB: heap,
      delayMs: 100,
    });
    await p.close();
  }
  git(root, "add", path);
  const staged = (await request({ action: "summary", scope: "staged" })).files[0];
  const patch = await request({ action: "patch", scope: "staged", path, version: staged.version, offset: 0 });
  assert.equal(patch.patch, chunks[0]);
  write(join(root, path), "export const price1 = 19;\n");
  git(root, "add", path);
  await assert.rejects(
    () => request({ action: "patch", scope: "staged", path, version: staged.version, offset: pages[1].offset }),
    /changed/
  );
  console.log(JSON.stringify(stats));
  if (process.env.WISP_SHOTS)
    fs.writeFileSync(join(process.env.WISP_SHOTS, "large.json"), JSON.stringify(stats, null, 2));
});
