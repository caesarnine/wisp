// A task attachment, a writable folder and a verification input have
// different owners. Check the actual directories given to the subprocess.
const { showTasks, runLab, assert, until, button, field, join, noOverflow, fs } = require("./lab.cjs");
const { setupAgent } = require("./agent.cjs");
runLab("workspace-access", async (lab) => {
  const { daemon, repo, page, shot, tmp } = lab;
  const host = await daemon("studio", { env: setupAgent(lab) });
  const overview = () => host.work({ op: "overview" });
  const sessions = () => host.call("sessions");
  const root = repo(join(host.home, "payments"));
  const sdk = repo(join(host.home, "shared-sdk"), { "pricing.cjs": "module.exports = {}" });
  const other = repo(join(host.home, "unrelated"));
  const current = await host.create({
    title: "Payments review",
    driver: "claude",
    permission_mode: "auto",
    workspace: { path: "" },
  });
  assert(current.workspace_path.includes("/scratch/"));
  for (let i = 1; i <= 12; i++) {
    await host.create({
      parent_session_id: current.session_id,
      thread_id: current.thread_id,
      workspace: { path: "" },
      title: "Sample " + i,
    });
  }
  const phone = await page(host, 320, 680, "dark");
  const tap = (name, where = phone) => button(where, name).first().tap();
  await showTasks(phone);
  await phone.locator(".task-link").filter({ hasText: current.title }).first().tap();
  await phone.waitForURL(new RegExp(current.session_id));
  await tap("Add workspace");
  const attach = phone.getByRole("dialog", { name: "Add workspace" });
  await tap("shared-sdk", attach);
  await tap("Use worktree", attach);
  const draft = attach.getByRole("textbox", { name: "Instructions", exact: true });
  await draft.fill("Review the fee calculation");
  assert(await button(attach, "Attach only").isDisabled());
  assert(await button(attach, "Attach & review access").isDisabled());
  assert.equal(await draft.inputValue(), "Review the fee calculation");
  await draft.fill("");
  await button(attach, "Attach only").scrollIntoViewIfNeeded();
  await noOverflow(phone);
  const comfortablyVisible = async (control) => {
    const bounds = await control.boundingBox();
    assert(
      bounds &&
        bounds.height >= 44 &&
        bounds.y >= 0 &&
        bounds.y + bounds.height <= phone.viewportSize().height,
      JSON.stringify(bounds)
    );
  };
  await comfortablyVisible(button(attach, "Attach & review access"));
  await comfortablyVisible(button(attach, "Start agent"));
  await shot(phone, "folder-choices");
  await tap("Attach & review access", attach);
  const review = phone.getByRole("dialog", { name: "Agent workspaces" });
  await field(review, "Work in shared-sdk").waitFor();
  assert(await field(review, "Work in shared-sdk").isChecked());
  assert(await button(review, "Save workspaces").isDisabled());
  const official = await overview();
  assert.deepEqual(official.agent_workspaces, {});
  const added = Object.values(official.checkouts).find((w) => w.source === sdk);
  assert(added?.isolated && added.path !== sdk);
  await comfortablyVisible(button(review, "Save workspaces"));
  await shot(phone, "grant-review");
  await review.getByRole("checkbox", { name: /Allow access/ }).tap();
  await tap("Save workspaces", review);
  await review.waitFor({ state: "detached" });
  assert.deepEqual((await overview()).agent_workspaces[current.session_id].checkout_ids, [added.id]);
  assert.equal((await sessions()).length, 13);
  const prompt = field(phone, "Message agent");
  await prompt.fill("Find @pric");
  await phone.getByRole("option").filter({ hasText: "pricing.cjs" }).waitFor();
  await prompt.fill("Check both folders");
  await tap("Send message");
  await phone
    .getByText(/Both authorized folders/)
    .first()
    .waitFor({ timeout: 15000 });
  const trace = () => fs.readFileSync(join(tmp, "agent-actions"), "utf8").trim().split("\n").map(JSON.parse);
  assert.deepEqual(trace()[0].dirs, [added.path]);
  await tap("Overview");
  const jump = phone.getByRole("navigation", { name: "Jump within overview" });
  await phone.locator(".team-follow-ups").waitFor({ state: "attached" });
  await tap("Follow-ups", jump);
  const purpose = "Review all results before the next release.";
  await tap("Add follow-up");
  await field(phone, "Follow-up instructions").fill(purpose);
  await tap("Back to conversation");
  await tap("Overview");
  await until(
    async () =>
      (await phone.getByRole("textbox", { name: "Follow-up instructions" }).inputValue()) === purpose
  );
  await noOverflow(phone);
  await shot(phone, "follow-up-restored");
  await phone.close();
  console.log(
    "Scratch folder, retained instructions, explicit grant, file suggestions, CLI arguments and a restored follow-up with 13 agents passed."
  );

  const saved = await host.work({
    op: "environments",
    command: {
      action: "save",
      expected: 0,
      environment: {
        id: "pair",
        name: "Release tests",
        driver: "claude",
        share_writes: true,
        folders: [
          { path: root, isolated: true },
          { path: sdk, isolated: true },
        ],
      },
    },
  });
  const receipt = await host.work({
    op: "launch_configured",
    request_id: "locked_pair",
    plan: {
      driver: "claude",
      title: "Review releases",
      prompt: "Prepare to verify the release",
      environment: { id: "pair", revision: saved.items[0].revision },
    },
  });
  assert.equal(receipt.status, "complete", receipt.message);
  const sid = receipt.session_id;
  const owner = await until(async () =>
    (await sessions()).find((s) => s.session_id === sid && s.state === "idle")
  );
  const extra = await host.work({ op: "attach", thread_id: owner.thread_id, path: other, isolated: true });
  const grant = async () => (await overview()).agent_workspaces[sid];
  const writable = (await grant()).checkout_ids;
  assert.equal(writable.length, 1);
  const change = async (ids) =>
    host.work({
      op: "agent_workspaces",
      session_id: sid,
      generation: owner.generation,
      expected: (await grant()).revision,
      checkout_ids: ids,
      share_writes: !!ids.length,
    });
  await assert.rejects(change([...writable, extra.id]), /approved for this environment/);
  await change([]);
  const message = "Check both folders";
  await assert.rejects(host.call("sessions/" + sid + "/prompt", { text: message }), /folder access changed/);
  assert.equal(trace().length, 2);
  const p = await page(host, 1280, 800);
  await p.locator(".task-link").filter({ hasText: "Review releases" }).first().press("Enter");
  await p.waitForURL(new RegExp(sid));
  await p.locator(".execution-status").filter({ hasText: "Folder access changed" }).waitFor();
  await field(p, "Message agent").fill(message);
  assert(await button(p, "Send message").isDisabled());
  await shot(p, "paused-grant");
  await change(writable);
  await until(async () => await button(p, "Send message").isEnabled());
  assert.equal(await field(p, "Message agent").inputValue(), message);
  await button(p, "Send message").press("Enter");
  await p
    .getByText(/Both authorized folders/)
    .first()
    .waitFor({ timeout: 15000 });
  assert.equal(trace().length, 3);
  assert.deepEqual(trace()[2].dirs, [(await overview()).checkouts[writable[0]].path]);
  console.log(
    "Environment accepted revocation, blocked a new grant and resumed only after restoring the approved paths."
  );
});
