// Reconcile an actual three-way merge through the phone UI. This is all local.
const { showTasks, runLab, assert, button, field, join, until, noOverflow } = require("./lab.cjs");
const { startDirect } = require("./direct-server.cjs");

runLab("merge", async (lab) => {
  const { repo, git, write, daemon, page, shot, tmp } = lab;
  const direct = process.env.WISP_DIRECT ? await startDirect(lab) : null;
  try {
    const root = repo(join(tmp, "studio", "billing"), { "price.txt": "Before\n" });
    git(root, "switch", "-qc", "yearly");
    write(join(root, "price.txt"), "Annual plan\n");
    git(root, "commit", "-qam", "Annual plan");
    const incoming = git(root, "rev-parse", "HEAD");
    git(root, "switch", "-q", "main");
    write(join(root, "price.txt"), "Monthly plan\n");
    git(root, "commit", "-qam", "Monthly plan");
    const original = git(root, "rev-parse", "HEAD");
    assert.throws(() => git(root, "merge", "yearly"));
    const host = await daemon("studio", { relay: direct?.relay });
    const title = "Combine pricing plans";
    await host.create({ title, workspace: { path: root } });
    const url = direct
      ? (await host.call("pair/web", { role: "client", web_app_url: direct.url })).pair_url
      : host.url;
    const p = await page({ url }, 320, 680, "light", { serviceWorkers: "block" });
    const tap = (name) => button(p, name).first().tap();
    const changes = p.getByRole("region", { name: "Changes", exact: true });
    if (direct) await tap("Connect to @studio");
    await showTasks(p);
    await p.locator(".task-link").filter({ hasText: title }).first().tap();
    await tap("Changes");
    await button(changes, "Resolve price.txt").waitFor();
    await changes.getByText("Merge in progress").waitFor();
    assert.match(await changes.innerText(), /Unmerged/);
    assert.doesNotMatch(await changes.innerText(), /Partially staged/);
    assert(await button(changes, "Finish merge…").isDisabled());
    await noOverflow(p);
    await shot(p, "unmerged");
    await tap("Review price.txt");
    await p
      .getByText(/<<<<<<< HEAD/)
      .first()
      .waitFor();
    await tap("Back to changes");
    await tap("Resolve price.txt");
    await tap("Stage resolution");
    await changes.getByText(/Conflict markers remain/).waitFor();
    assert(git(root, "ls-files", "-u").length > 0);
    await tap("Edit in Files");
    await tap("Edit");
    const editor = field(p, "Edit file");
    assert.match(await editor.inputValue(), /Annual plan/);
    await editor.fill("Monthly plan\nAnnual plan\n");
    await tap("Review edit");
    await tap("Save file");
    await button(p, "Edit").waitFor();
    await tap("Changes");
    await tap("Resolve price.txt");
    await tap("Stage resolution");
    await until(() => !git(root, "ls-files", "-u"), "Resolution was not staged.");
    const done = button(changes, "Finish merge…");
    await until(() => done.isEnabled(), "Merge did not become available.");
    await done.tap();
    await changes.getByText(incoming).waitFor();
    await field(p, "Commit message").fill("Merge annual pricing");
    await shot(p, "parents");
    await noOverflow(p);
    await tap("Create merge commit");
    await until(() => git(root, "rev-parse", "HEAD") !== original, "Merge not committed.");
    assert.equal(git(root, "rev-parse", "HEAD^1"), original);
    assert.equal(git(root, "rev-parse", "HEAD^2"), incoming);
    assert.equal(git(root, "show", "HEAD:price.txt"), "Monthly plan\nAnnual plan");
    assert.equal(git(root, "status", "--porcelain"), "");
    await changes.getByText("Working tree clean").waitFor();
    await shot(p, "complete");
    console.log("Phone merge, marker rejection, reviewed edit, explicit staging and parents verified.");
  } finally {
    direct?.close();
  }
});
