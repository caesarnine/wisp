// Invoke the actual CLI in different working directories. A disposable
// browser launcher records its local URL instead of opening a system window.
const { execFileSync } = require("node:child_process");
const { resolve } = require("node:path");
const { runLab, fs, assert, until, button, field, join, noOverflow } = require("./lab.cjs");
runLab("checkout", async ({ tmp, bin, write, env, repo, page, daemon, shot }) => {
  const binary = resolve(process.env.WISP_BIN || join(__dirname, "../../target/debug/wisp"));
  for (const cmd of ["open", "xdg-open"]) {
    const tool = join(bin, cmd);
    write(tool, '#!/bin/sh\nprintf "%s" "$1" > "$TEST_BROWSER_OUTPUT"\n');
    fs.chmodSync(tool, 0o755);
  }
  const first = repo(join(tmp, "one", "api"));
  const second = repo(join(tmp, "second folder", "api"), { "src/plan.ts": "// second\n" });
  const host = await daemon("studio", { cwd: first });
  let seq = 0;
  async function launch(cwd, width = 1220) {
    const file = join(tmp, "url-" + seq++);
    execFileSync(binary, ["up", "--bind", new URL(host.url).host], {
      cwd,
      env: { ...env, TEST_BROWSER_OUTPUT: file },
      stdio: "pipe",
      timeout: 5000,
    });
    const url = await until(() => fs.existsSync(file) && fs.readFileSync(file, "utf8"));
    assert.equal(new URL(url).origin, host.url);
    assert(!url.includes(tmp));
    if (cwd !== tmp) assert.match(new URL(url).hash, /^#launch=[0-9A-Z]{26}$/);
    const p = await page({ url }, width, 840);
    await field(p, "Objective").waitFor();
    assert(!p.url().includes("#launch"));
    return p;
  }
  const f = await launch(first);
  const phone = await launch(join(second, "src"), 375);
  await f.getByTitle(first, { exact: true }).waitFor();
  await phone.getByTitle(second, { exact: true }).waitFor();
  await noOverflow(phone);
  await shot(phone, "nested-checkout");
  await field(phone, "Objective").fill("Improve the second API");
  await phone.getByRole("button", { name: /^Edit workspace api studio/ }).tap();
  await until(async () => (await field(phone, "Folder path").inputValue()) === second);
  await field(phone, "New branch").fill("billing");
  await button(phone, "Use worktree").tap();
  await phone.getByRole("button", { name: /^Edit workspace api studio/ }).tap();
  await until(async () => (await field(phone, "New branch").inputValue()) === "billing");
  await button(phone, "Back").tap();
  assert.equal(await field(phone, "Objective").inputValue(), "Improve the second API");
  await button(phone, "Send objective").tap();
  const view = async () => await host.work({ op: "overview" });
  const ws = await until(async () => Object.values((await view()).checkouts).find((w) => w.source === second));
  assert(ws.isolated);
  assert.notEqual(ws.path, second);
  assert(fs.existsSync(join(ws.path, "src", "plan.ts")));
  const task = Object.values((await view()).tasks)[0];
  assert.equal(task.project, "");
  await f.getByTitle(first, { exact: true }).waitFor();
  const blank = await launch(tmp);
  await button(blank, "Send objective").waitFor();
  await field(blank, "Objective").fill("How should we document the API?");
  await until(() => button(blank, "Send objective").isEnabled());
  assert.equal(await blank.locator(".new-folders").count(), 0);
  const invalid = await page({ url: host.url + "/#launch=" + encodeURIComponent(second) }, 390);
  await invalid.getByText(/Couldn’t open the checkout/).waitFor();
  assert.equal(await invalid.locator(".new-folders").count(), 0);

  await host.call("settings", { default_worktree: false }, "PATCH");
  await host.create({ title: "First review", workspace: { path: first }, isolate_worktree: false });
  const shared = await launch(first);
  await field(shared, "Objective").fill("Check the API");
  const agree = shared.getByRole("checkbox", { name: /Allow shared edits/ });
  await agree.waitFor();
  assert(await button(shared, "Send objective").isDisabled());
  await agree.check();
  assert(await button(shared, "Send objective").isEnabled());
  await shot(shared, "shared-confirmation");
  console.log(
    "CLI context is tab-specific. Nested checkout, isolation, unfiled work, scratch launch and shared-write confirmation passed."
  );
});
