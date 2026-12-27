const { showTasks, runLab, assert, until, button, field, noOverflow, delay, fs, join } = require("./lab.cjs");
const { setupProvider } = require("./provider.cjs");

runLab("git", async (lab) => {
  const { daemon, page, shot, tmp, repo, write, git } = lab;
  const { connect, pull } = setupProvider(lab);
  const src = "src/billing.ts";
  const projects = ["api", "site"].map((name) => {
    const dir = repo(join(tmp, "studio", name, "service"), {
      [src]: "export const total = 0;\n",
      "test.ts": "// old\n",
    });
    const remote = connect(dir, name);
    git(dir, "switch", "-qc", "pricing");
    write(join(dir, src), "export const total = 15;\nexport const currency = 'USD';\n");
    if (name === "api") {
      git(dir, "add", src);
      write(join(dir, src), "export const total = 18;\nexport const currency = 'USD';\n");
    }
    write(join(dir, "test.ts"), "// new\n");
    write(join(dir, "private.txt"), "not for review");
    return { name, dir, remote };
  });
  const [api, web] = projects;
  const host = await daemon("studio");
  const lead = await host.create({ workspace: { path: api.dir }, title: "Introduce subscription tiers" });
  await host.create({
    workspace: { path: web.dir },
    title: "Web pricing",
    thread_id: lead.thread_id,
    parent_session_id: lead.session_id,
  });
  const checkouts = Object.values((await host.work({ op: "overview" })).checkouts);
  for (const w of projects) w.id = checkouts.find((c) => c.path === w.dir).id;
  const phone = await page(host, 320, 720, "light", { serviceWorkers: "block" });
  await showTasks(phone);
  const tap = (name) => button(phone, name).first().tap();
  const changes = phone.getByRole("region", { name: "Changes", exact: true });
  const click = (name) => button(changes, name).first().tap();
  const pick = (w) => field(phone, "Working checkout").selectOption(w.id);
  const review = (path) => click("Review " + path);
  const visible = (path) => button(changes, "Review " + path).waitFor();
  await phone.locator(".task-link").filter({ hasText: lead.title }).first().tap();
  await tap("Changes");
  await visible(src);
  await noOverflow(phone);
  await shot(phone, "api-files");
  await click("Review partial staging of " + src);
  await changes.getByText("Partially staged file", { exact: true }).waitFor();
  await shot(phone, "partial");
  await click("Cancel");
  await click("Staged · 1");
  await review(src);
  const diff = changes.getByRole("region", { name: "File diff" });
  await diff.getByText(/15/).first().waitFor();
  assert.doesNotMatch(await diff.innerText(), /18/);
  await click("Back to changes");
  await click("Working tree");
  await review(src);
  await button(changes, "Comment on new line 2").waitFor();
  await click("Wrap diff");
  await click("Wrap diff");
  await click("Viewed");
  await click("Comment on new line 2");
  await field(phone, "Range start").fill("1");
  await field(phone, "Line comment").fill("Reject negative totals.");
  await shot(phone, "note");
  await phone.reload();
  await until(async () => (await field(phone, "Line comment").inputValue()) === "Reject negative totals.");
  await click("Add note");
  await click("Next change");
  await until(async () => (await field(phone, "Changed file").inputValue()) === "test.ts");
  await until(async () => await button(changes, "Viewed").isEnabled());
  await click("Viewed");
  await click("Back to changes");
  await changes.getByText("2 viewed", { exact: true }).waitFor();
  write(join(api.dir, src), "export const total = 19;\nexport const currency = 'USD';\n");
  await click("Refresh changes");
  await changes.getByText("1 viewed", { exact: true }).waitFor();
  await changes.getByText(/Changed since review/).waitFor();
  await click("Notes · 1");
  await changes.getByText(/File changed since this note/).waitFor();
  await shot(phone, "old-comment");
  await field(phone, "Receiving agent").selectOption({ index: 1 });
  await click("Prepare feedback");
  await changes.waitFor({ state: "detached" });
  const message = await field(phone, "Message agent").inputValue();
  assert(message.includes(api.dir) && message.includes("src/billing.ts:1–2") && message.includes("older revision"));
  await tap("Changes");
  await pick(web);
  await visible(src);
  // Save A completes on the host. Reopen the checkout and reconcile it.
  // Its delayed receipt must not drop B's unknown outcome after a reload.
  let release,
    staged = false,
    hideOutcomes = false,
    applications = 0;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const outOfOrder = async (r) => {
    const { action } = r.request().postDataJSON();
    if (action.op !== "git" || action.checkout_id !== web.id) return r.continue();
    if (action.command.action === "apply") {
      applications++;
      const response = await r.fetch();
      assert(response.ok());
      if (action.command.change.kind === "stage") {
        staged = true;
        await gate;
        return r.fulfill({ response });
      }
      hideOutcomes = true;
      return r.abort();
    }
    if (hideOutcomes && action.command.action === "outcome") return r.abort();
    return r.continue();
  };
  await phone.route("**/api/work", outOfOrder);
  await click("Stage " + src);
  await until(() => staged);
  await pick(api);
  await visible(src);
  await pick(web);
  await click("Unstage " + src);
  await button(changes, "Check outcome").waitFor();
  release();
  await delay(350);
  await phone.reload();
  await button(changes, "Check outcome").waitFor({ timeout: 4200 });
  hideOutcomes = false;
  await click("Check outcome");
  await button(changes, "Stage " + src).waitFor();
  assert.equal(applications, 2, "A storage or network interruption replayed a Git write");
  await phone.unroute("**/api/work", outOfOrder);
  await click("Stage " + src);
  await click("Commit…");
  await field(phone, "Commit message").fill("Change pricing page");
  await pick(api);
  await click("Commit…");
  assert.equal(await field(phone, "Commit message").inputValue(), "");
  await field(phone, "Commit message").fill("Change API pricing");
  await pick(web);
  await click("Commit…");
  await until(async () => (await field(phone, "Commit message").inputValue()) === "Change pricing page");
  await click("Cancel");
  await noOverflow(phone);

  let commits = 0;
  const drop = async (r) => {
    const { action } = r.request().postDataJSON();
    if (action.op === "git" && action.command.change?.kind === "commit") {
      commits++;
      await r.fetch();
      return r.abort();
    }
    return r.continue();
  };
  await phone.route("**/api/work", drop);
  for (const w of projects) {
    await pick(w);
    await click("Commit…");
    const title = w === api ? "Change API pricing" : "Change pricing page";
    await until(async () => (await field(phone, "Commit message").inputValue()) === title);
    await shot(phone, "commit-" + w.name);
    const target = changes.locator(".delivery-target");
    assert.match(await target.innerText(), /pricing/);
    await target.locator("summary").tap();
    assert((await target.innerText()).includes(w.dir));
    await target.locator("summary").tap();
    await click("Commit staged files");
    await visible("test.ts");
    assert.equal(git(w.dir, "log", "-1", "--format=%s"), title);
    assert.equal(git(w.dir, "show", "HEAD:" + src), "export const total = 15;\nexport const currency = 'USD';");
    assert.equal(git(w.dir, "show", "HEAD:test.ts"), "// old");
    assert.equal(git(w.dir, "rev-list", "--count", "HEAD"), "2");
    await click("Branch");
    await visible(src);
    await click("Working tree");
    await click("Push");
    const paths = changes.locator(".publish-review li code");
    await paths.first().waitFor();
    assert.deepEqual(await paths.allTextContents(), [src]);
    await shot(phone, "push-" + w.name);
    await click("Push to origin/pricing");
    await visible("test.ts");
    assert.equal(git(w.remote, "rev-parse", "pricing"), git(w.dir, "rev-parse", "HEAD"));
    await click("Open PR");
    await paths.first().waitFor();
    assert.deepEqual(await paths.allTextContents(), [src]);
    await until(async () => (await field(phone, "PR title").inputValue()) === title);
    await field(phone, "PR title").fill(title);
    await field(phone, "Description").fill("Test local PR for " + w.name);
    await shot(phone, "pr-" + w.name);
    if (w === api) {
      // The browser reports a shorter visual viewport when a keyboard opens.
      for (const [width, height] of [
        [320, 384],
        [740, 340],
        [320, 720],
      ]) {
        await phone.setViewportSize({ width, height });
        await field(phone, "Description").focus();
        await field(phone, "Description").scrollIntoViewIfNeeded();
        await noOverflow(phone);
        assert(await phone.locator(".bench-tools").evaluate((n) => n.scrollWidth <= n.clientWidth + 1));
        const confirm = await button(changes, "Create pull request").boundingBox();
        assert(
          confirm.y >= 0 && confirm.y + confirm.height <= height && confirm.height >= 44,
          JSON.stringify(confirm)
        );
        await shot(phone, "pr-" + width + "x" + height);
      }
    }
    await click("Create pull request");
    await visible("test.ts");
    assert.equal(pull(w.remote).title, title);
    if (w === web) write(join(w.remote, "ci-failed"), "");
    await click("Check PR and CI");
    await changes.getByText("#1 " + title, { exact: true }).waitFor();
    if (w === web) await changes.getByText("Unit tests", { exact: true }).waitFor();
    await shot(phone, "ci-" + w.name);
    await noOverflow(phone);
  }
  assert.equal(commits, 2);
  const failures = (await host.work({ op: "overview" })).issues;
  assert.equal(failures.length, 1);
  assert.equal(failures[0].source, "ci");
  assert.equal(failures[0].checkout_id, web.id);
  const global = await page(host, 375, 812, "dark");
  await button(global, "Inbox").tap();
  const ci = global.getByRole("button", { name: /Unit tests failed/ });
  await ci.waitFor();
  await ci.tap();
  await global.getByText("Unit tests", { exact: true }).first().waitFor();
  assert.equal(await field(global, "Working checkout").inputValue(), web.id);
  await global.close();
  await click("Draft CI feedback");
  await changes.waitFor({ state: "detached" });
  const sent = await field(phone, "Message agent").inputValue();
  assert(sent.includes("Unit tests") && sent.includes(web.dir) && sent.includes("negative totals."));
  const laptop = await page(host, 1340, 810, "dark");
  await laptop.locator(".task-link").filter({ hasText: lead.title }).first().click();
  await button(laptop, "Overview").first().click();
  await laptop.getByText("Pull requests · 2", { exact: true }).waitFor();
  await laptop.getByText("Pull requests · 2", { exact: true }).scrollIntoViewIfNeeded();
  assert.equal(await laptop.locator(".pull-row").count(), 2);
  await shot(laptop, "overview");
  await button(laptop.locator(".bench-tools"), "Changes").click();
  await button(laptop, "Review test.ts").click();
  await laptop.getByRole("region", { name: "File diff" }).getByText(/new/).first().waitFor();
  await shot(laptop, "review");
  await noOverflow(laptop);
  // Keep old check history in the PR, but clear closed items from active counts.
  write(join(web.remote, "test-pr.json"), JSON.stringify({ ...pull(web.remote), state: "CLOSED" }));
  await tap("Changes");
  await pick(web);
  await visible("test.ts");
  await click("Check PR and CI");
  await phone
    .getByText(/closed · pricing/)
    .first()
    .waitFor();
  assert.equal((await host.work({ op: "overview" })).issues.length, 0);
  await tap("Overview");
  await phone
    .getByText(/closed · pricing/)
    .first()
    .waitFor();
  const activeCI = phone.locator(".validation-summary");
  await activeCI.getByText("Hosted CI · 1 passed", { exact: true }).waitFor();
  await activeCI.getByText("1 checkout differs from its PR", { exact: true }).waitFor();
  assert.equal(await activeCI.getByText(/failed|failure/i).count(), 0);
  assert.equal(await phone.locator(".pull-row").getByText("Hosted CI · 1 failed", { exact: true }).count(), 1);
  console.log(
    "Two checkouts with identical relative paths, stale Viewed, range feedback, partial staging, two drafts, lost commit responses, actual local pushes and mock PR/CI verified"
  );
});
