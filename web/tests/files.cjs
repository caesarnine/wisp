const { showTasks, runLab, assert, until, button, field, noOverflow, delay, fs, join } = require("./lab.cjs");

runLab("files", async ({ tmp, repo, write, daemon, page, shot }) => {
  const api = repo(join(tmp, "studio/api/service"), {
    "src/fees.ts": "const rate = 3;\nexport const fee = rate;\n",
  });
  const site = repo(join(tmp, "studio/site/service"), {
    "src/fees.ts": "export const title = 'Plans';\n",
    "rows.ts": Array.from({ length: 3000 }, (_, i) => "// number " + (i + 1)).join("\n"),
  });
  const host = await daemon("studio");
  const lead = await host.create({ title: "Subscription plans", workspace: { path: api } });
  const front = await host.create({
    title: "Pricing page",
    workspace: { path: site },
    thread_id: lead.thread_id,
    parent_session_id: lead.session_id,
  });
  const links = Object.values((await host.work({ op: "overview" })).checkouts);
  const checkout = (path) => links.find((w) => w.path === path).id;
  const phone = await page(host, 320, 740, "light", { serviceWorkers: "block" });
  await showTasks(phone);
  await phone.locator(".task-link").filter({ hasText: lead.title }).first().tap();
  await button(phone, "Files").tap();
  const files = phone.locator(".file-results");
  const choose = field(phone, "Working checkout");
  await until(async () => (await choose.inputValue()) === checkout(api));
  await field(phone, "Find files").fill("fees");
  await until(async () => (await files.getByText("src/fees.ts").count()) === 2);
  await shot(phone, "search-320");
  await files.locator("section").filter({ hasText: "api/service" }).getByText("src/fees.ts").tap();
  await button(phone, "Edit").tap();
  const editor = field(phone, "Edit file");
  const replacement = "const rate = 4;\nexport const fee = rate;\n";
  await editor.fill(replacement);
  await button(phone, "Review edit").tap();
  await shot(phone, "review-edit");
  await noOverflow(phone);
  write(join(api, "src/fees.ts"), "const rate = 5;\nexport const fee = rate;\n");
  await button(phone, "Save file").tap();
  await phone.getByText("File changed on studio.").waitFor();
  assert(await button(phone, "Save file").isDisabled());
  assert.match(fs.readFileSync(join(api, "src/fees.ts"), "utf8"), /rate = 5/);
  await shot(phone, "conflict");
  await choose.selectOption(checkout(site));
  await files.getByText("src/fees.ts").tap();
  await phone.getByText(/Plans/).first().waitFor();
  await button(phone, "Edit").tap();
  const html = "export const title = 'Subscription plans';\n";
  await editor.fill(html);
  await phone.reload();
  await until(async () => (await editor.inputValue()) === html, "Missing frontend edit");
  await choose.selectOption(checkout(api));
  await until(async () => (await editor.inputValue()) === replacement, "Missing API edit");
  await button(phone, "Review edit").tap();
  await button(phone, "Use latest as base").tap();
  await button(phone, "Save file").tap();
  await button(phone, "Line 2").tap();
  await button(phone, "Reference").tap();
  const composer = phone.locator(".phone-conversation textarea").last();
  await until(async () => (await composer.inputValue()).includes("src/fees.ts:2"), "Missing API reference");
  assert.match(await composer.inputValue(), /src\/fees.ts:2 \(api\/service on studio/);
  await button(phone, "Files").tap();
  await choose.selectOption(checkout(site));
  assert.equal(await editor.inputValue(), html);
  await button(phone, "Review edit").tap();
  await button(phone, "Save file").tap();
  await button(phone, "Back to files").tap();
  // A host can finish saving while its response is stuck on a slow network.
  // Reopening the same file must not let that response erase the next edit.
  await files.getByText("src/fees.ts", { exact: true }).tap();
  await button(phone, "Edit").tap();
  const saved = html + "// received on the host\n";
  const unsent = saved + "// draft while the response is delayed\n";
  await editor.fill(saved);
  await button(phone, "Review edit").tap();
  let release,
    received = false;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const delaySave = async (route) => {
    const { action } = route.request().postDataJSON();
    if (action.op !== "file" || action.command.action !== "save") return route.continue();
    const response = await route.fetch();
    assert(response.ok());
    received = true;
    await gate;
    return route.fulfill({ response });
  };
  await phone.route("**/api/work", delaySave);
  await button(phone, "Save file").tap();
  await until(() => received, "Missing delayed save");
  const busyEdit = await button(phone, "Edit").isEnabled();
  await button(phone, "Back to files").tap();
  await files.getByText("src/fees.ts", { exact: true }).tap();
  await button(phone, "Edit").tap();
  await editor.fill(unsent);
  release();
  await phone
    .getByText(/Saved src\/fees.ts on studio/)
    .first()
    .waitFor();
  await phone.unroute("**/api/work", delaySave);
  await phone.reload();
  await until(
    async () => (await editor.count()) && (await editor.inputValue()) === unsent,
    "Late response discarded the newer file draft",
    3000
  );
  assert.equal(busyEdit, false, "Edit must wait for the host while saving");
  assert.equal(fs.readFileSync(join(site, "src/fees.ts"), "utf8"), saved);
  await button(phone, "Cancel").tap();
  await button(phone, "Discard").tap();
  await button(phone, "Back to files").tap();
  await files.getByText("rows.ts").tap();
  await field(phone, "Line number").fill("2199");
  await button(phone, "Go").tap();
  await button(phone, "Line 2199").waitFor();
  await shot(phone, "lines");
  await button(phone, "Reference").tap();
  await until(async () => (await composer.inputValue()).includes("rows.ts:2199"), "Missing frontend reference");
  assert.match(await composer.inputValue(), /rows.ts:2199 \(site\/service on studio/);
  assert.equal(new URL(phone.url()).hash.includes(front.session_id), true);
  assert.equal(fs.readFileSync(join(api, "src/fees.ts"), "utf8"), replacement);
  assert.equal(fs.readFileSync(join(site, "src/fees.ts"), "utf8"), saved);
  const desktop = await page(host, 1440, 900, "dark");
  await desktop.locator(".task-link").filter({ hasText: lead.title }).first().click();
  await button(desktop, "Overview").first().click();
  await button(desktop, "Open files in site/service on studio").click();
  await desktop.locator(".file-results").getByText("src/fees.ts").click();
  await desktop
    .locator(".code-lines")
    .getByText(/Subscription plans/)
    .waitFor();
  await field(desktop, "Second pane").selectOption("terminal");
  await button(desktop, "Open shell").click();
  await desktop.locator("[data-status=connected]").waitFor();
  const send = async (cmd) => {
    await desktop.locator(".xterm-helper-textarea").focus();
    await desktop.keyboard.type(cmd);
    await desktop.keyboard.press("Enter");
  };
  await send("pwd > location");
  await until(() => fs.existsSync(join(site, "location")));
  await shot(desktop, "files-and-terminal");
  await field(desktop, "Working checkout").selectOption(checkout(api));
  await button(desktop, "Open shell").click();
  await desktop.locator("[data-status=connected]").waitFor();
  await send("pwd > location");
  await until(() => fs.existsSync(join(api, "location")));
  for (const path of [api, site]) assert.equal(fs.readFileSync(join(path, "location"), "utf8").trim(), path);
  const terminals = (await host.work({ op: "overview" })).terminals;
  assert.equal(new Set(terminals.map((t) => t.session_id)).size, 2);
  console.log(
    "Matched same paths in different checkouts, resolved host conflict, restored two edits, saved, navigated 3000 lines and referenced corresponding agent. Verified each shell cwd."
  );
});
