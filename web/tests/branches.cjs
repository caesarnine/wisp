// Branch selection is a local operation. A moving ref fails before worktree
// creation. No current checkout is changed to satisfy an isolation request.
const { showTasks, runLab, assert, button, field, join, fs, noOverflow } = require("./lab.cjs");
runLab("branches", async ({ daemon, repo, git, write, shot, page }) => {
  const host = await daemon("studio");
  const path = repo(join(host.home, "payments"), { "fees.py": "fee = 1\n" });
  git(path, "branch", "release/1");
  const first = git(path, "rev-parse", "HEAD");
  write(join(path, "fees.py"), "fee = 2\n");
  git(path, "commit", "-qam", "New structure");
  const main = git(path, "rev-parse", "HEAD");
  write(join(path, "fees.py"), "fee = 3\n");
  const p = await page(host, 320, 700, "dark");
  await showTasks(p);
  const tap = (name) => button(p, name).first().tap();
  await tap("New task");
  await field(p, "Objective").fill("Fix the release");
  async function choose(branch) {
    await tap("Add workspace");
    await tap("payments");
    await field(p, "Start from").selectOption("refs/heads/release/1");
    await field(p, "New branch").fill(branch);
    await noOverflow(p);
    await shot(p, "pick");
    await tap("Use worktree");
  }
  await choose("patch/payments");
  git(path, "branch", "-f", "release/1", main);
  await tap("Send objective");
  await p.getByText(/starting branch changed/).waitFor();
  assert.equal((await host.call("sessions")).length, 0);
  assert.equal(await field(p, "Objective").inputValue(), "Fix the release");
  assert(!git(path, "branch", "--list", "patch/payments"));
  git(path, "branch", "-f", "release/1", first);
  await choose("main");
  await tap("Send objective");
  await p.getByText(/Could not create worktree/).waitFor();
  assert.equal((await host.call("sessions")).length, 0);
  await choose("patch/payments");
  await tap("Send objective");
  await p.locator(".phone-title").waitFor();
  const [s] = await host.call("sessions");
  assert.equal(git(s.workspace_path, "branch", "--show-current"), "patch/payments");
  assert.equal(git(s.workspace_path, "rev-parse", "HEAD"), first);
  assert.equal(fs.readFileSync(join(s.workspace_path, "fees.py"), "utf8"), "fee = 1\n");
  await tap("Add workspace");
  await tap("payments");
  await field(p, "Start from").selectOption("refs/heads/release/1");
  await field(p, "New branch").fill("review/payments");
  await tap("Use worktree");
  await tap("Attach only");
  await p.locator("dialog").waitFor({ state: "hidden" });
  const workspaces = Object.values((await host.work({ op: "overview" })).checkouts);
  assert.equal(workspaces.length, 2);
  const second = workspaces.find((w) => w.path !== s.workspace_path);
  assert.equal(git(second.path, "branch", "--show-current"), "review/payments");
  assert.equal(git(second.path, "rev-parse", "HEAD"), first);
  assert.equal(git(path, "branch", "--show-current"), "main");
  assert.equal(git(path, "rev-parse", "HEAD"), main);
  assert.equal(fs.readFileSync(join(path, "fees.py"), "utf8"), "fee = 3\n");
  await tap("Overview");
  await p.locator(".checkout-row").first().waitFor();
  assert.equal(new Set(await p.locator(".checkout-name strong").allInnerTexts()).size, 2);
  await shot(p, "two-worktrees");
  console.log(
    "Stale branch and duplicate branch rejected, separate worktrees at chosen revision, original branch and edits preserved."
  );
});
