const {
  activate,
  toggleCheck,
  runLab,
  assert,
  button,
  field,
  until,
  fs,
  join,
  noOverflow,
} = require("./lab.cjs");
runLab("environments", async ({ daemon, repo, write, page, shot, pair }) => {
  const host = await daemon("workstation");
  const remote = await daemon("phone-host");
  await pair(host, remote);
  const root = repo(join(host.home, "billing"));
  const secondary = repo(join(host.home, "shared"));
  const op = (command) => host.work({ op: "environments", command });
  const before = {
    id: "environment",
    name: "Tests",
    driver: "mock",
    folders: [{ path: root, isolated: true }],
    setup: ["echo ready"],
  };
  await assert.rejects(op({ action: "save", expected: 0, environment: before }), /command/);
  host.cli("access", "local", "--allow", "commands");
  const p = await page(host, 1250, 800, "light", { serviceWorkers: "block" });
  const dialog = p.getByRole("dialog", { name: "Environments" });
  const tap = (name, where = dialog) => activate(button(where, name));
  await tap("Environments", p);
  await tap("New environment");
  await field(dialog, "Name").fill("Billing tests");
  await field(dialog, "Description").fill("Review invoice calculations");
  for (const dir of ["billing", "shared"]) {
    await tap("Add folder");
    await tap(dir);
    await tap("Use worktree");
  }
  await field(dialog, "Agent").selectOption("mock");
  await field(dialog, "Model").selectOption("mock-fast");
  await field(dialog, "Setup commands").fill(
    'test -f "$WISP_INPUT_2/readme.md" && printf "%s" "$REGION" > setup.log'
  );
  await field(dialog, "Verification commands").fill("grep west setup.log");
  await field(dialog, "Name").focus();
  await field(dialog, "Name").scrollIntoViewIfNeeded();
  await shot(p, "environment-recipe");
  await activate(dialog.locator("summary").filter({ hasText: "Tools, variables" }));
  await field(dialog, "Required tools").fill("grep");
  await field(dialog, "Project variables").fill("REGION=west");
  await field(dialog, "Initialization instructions").fill("Use UTC for dates.");
  await toggleCheck(field(dialog, "Allow authorized agents to choose this environment"));
  await noOverflow(p);
  await shot(p, "environment-edit");
  await tap("Save environment");
  await button(dialog, "Use").waitFor();
  const catalog = await op({ action: "list" });
  const env = catalog.items[0];
  assert.equal(env.model, "mock-fast");
  assert.deepEqual(
    env.folders.map((f) => f.path),
    [root, secondary]
  );
  assert.equal(env.permission_mode, "auto");
  assert(env.allow_agents);
  await assert.rejects(op({ action: "save", expected: 0, environment: env }), /changed/);
  await assert.rejects(
    op({ action: "save", expected: 1, environment: { ...env, variables: { PATH: "." } } }),
    /variable/
  );
  await assert.rejects(
    op({ action: "save", expected: 1, environment: { ...env, secrets: { TOKEN: "..\/unsafe" } } }),
    /reference/
  );
  await tap("Use");
  await field(p, "Objective").fill("Check the billing API");
  await shot(p, "environment-launch");
  await tap("Send objective", p);
  await field(p, "Message agent").waitFor();
  const session = (await host.call("sessions")).find((s) => s.title === "Check the billing API");
  assert(session);
  assert.notEqual(session.workspace_path, root);
  assert.equal(fs.readFileSync(join(session.workspace_path, "setup.log"), "utf8"), "west");
  assert(!fs.existsSync(join(root, "setup.log")));
  const events = (s) => host.call("sessions/" + s.session_id + "/events?after_seq=0");
  const types = (await events(session)).map((e) => e.kind.type);
  assert(
    types.includes("tool_call_output") && types.indexOf("tool_call_output") < types.indexOf("prompt_accepted")
  );
  const overview = () => host.work({ op: "overview" });
  const run = (await overview()).executions[session.session_id];
  assert.equal(run.checkouts.length, 2);
  const plan = {
    environment: { id: env.id, revision: env.revision },
    title: "Second run",
    driver: "mock",
    prompt: "Review dates",
  };
  const action = { op: "launch_configured", request_id: "replay", plan };
  await assert.rejects(host.work({ ...action, op: "launch" }), /configured/);
  const denied = await remote.work(action, host.info.node_id);
  assert.equal(denied.status, "failed");
  assert.equal((await host.call("sessions")).length, 1);
  const runs = await Promise.all([host.work(action), host.work(action)]);
  assert.equal(runs[0].prompt_status, "accepted");
  assert.equal(runs[0].session_id, runs[1].session_id);
  assert.equal((await host.call("sessions")).length, 2);
  host.cli("access", remote.info.node_id, "--allow", "commands");
  const supervisor = await remote.create({ title: "Payments", workspace: { path: "" } });
  const q = await page(remote, 1440, 900, "dark");
  await activate(q.locator(".task-link").filter({ hasText: "Payments" }).first());
  await q.waitForURL(new RegExp(supervisor.session_id));
  await tap("Direct work", q);
  const direct = q.getByRole("dialog", { name: "Direct work" });
  await field(direct, "Recipient").selectOption("worker");
  await field(direct, "Machine").selectOption(host.info.node_id);
  await field(direct, "Environment").selectOption(env.id);
  await field(direct, "Worker role").fill("Invoice reviewer");
  await field(direct, "Assignment objective").fill("Check rounding behavior");
  await shot(q, "environment-assignment");
  await tap("Assign work", direct);
  const job = await until(async () =>
    (await remote.work({ op: "assignments" })).assignments.find((a) => a.worker)
  );
  assert.equal(job.worker.node, host.info.node_id);
  assert.deepEqual(job.environment, { id: env.id, revision: env.revision });
  assert.equal(job.requester.session_id, supervisor.session_id);
  assert.equal((await overview()).executions[job.worker.session_id].setup.length, 1);
  assert.equal((await host.call("sessions")).filter((s) => s.title === "Invoice reviewer").length, 1);
  const managers = await page(host, 1400, 860);
  const managerDialog = managers.getByRole("dialog", { name: "New Manager" });
  await tap("New Manager", managers);
  await field(managerDialog, "Manager name").fill("Ledger");
  await field(managerDialog, "Environment").selectOption(env.id);
  await tap("Create Manager", managerDialog);
  await managerDialog.waitFor({ state: "detached" });
  const previous = (await host.call("sessions")).find((s) => s.title === "Ledger");
  await managers.waitForURL(new RegExp(previous.session_id));
  const identity = (await overview()).addresses.bindings[previous.session_id];
  const newChat = managers.getByRole("dialog", { name: "New conversation" });
  const startChat = async () => {
    const toggle = button(managers, "Manager overview");
    await toggle.waitFor();
    if ((await toggle.getAttribute("aria-expanded")) !== "true") await activate(toggle);
    await tap("New conversation", managers);
    await field(newChat, "Environment").waitFor();
  };
  await startChat();
  assert.equal(await field(newChat, "Environment").inputValue(), env.id);
  await shot(managers, "reuse-environment");
  await tap("Start new conversation", newChat);
  await newChat.waitFor({ state: "detached" });
  const next = await overview();
  const current = next.addresses.inboxes[identity];
  assert.notEqual(previous.session_id, current);
  await managers.waitForURL(new RegExp(current));
  assert.equal(next.addresses.bindings[current], identity);
  assert.deepEqual(next.executions[current].environment, plan.environment);
  assert.equal(next.executions[current].checkouts.length, 2);
  assert.equal(next.executions[current].setup.length, 1);
  assert(
    !next.executions[current].checkouts.some((k) =>
      next.executions[previous.session_id].checkouts.includes(k)
    )
  );
  const file = join(host.home, "db_data", "secrets", "token");
  write(file, "fixture-sensitive-payload");
  fs.chmodSync(file, 0o600);
  const update = await op({
    action: "save",
    expected: catalog.revision,
    environment: {
      ...env,
      secrets: { TEST_TOKEN: "token" },
      setup: ['test -n "$TEST_TOKEN" && echo "$TEST_TOKEN" && echo "$TEST_TOKEN" >&2'],
    },
  });
  const stale = await host.work({ ...action, request_id: "stale" });
  assert.equal(stale.status, "failed");
  assert.match(stale.message, /changed/);
  await assert.rejects(
    host.call("sessions/" + current + "/prompt", { text: "Do not start stale commands" }),
    /environment changed/
  );
  await managers.reload();
  const held = "Keep my next instruction until the new settings are reviewed.";
  await managers.locator(".execution-status").filter({ hasText: "Environment changed" }).waitFor();
  await field(managers, "Message agent").fill(held);
  assert(await button(managers, "Send message").isDisabled());
  await until(async () => (await host.work({ op: "draft", scope: "agent", id: current })).text === held);
  await managers.reload();
  await until(async () => (await field(managers, "Message agent").inputValue()) === held);
  assert(await button(managers, "Send message").isDisabled());
  await shot(managers, "environment-changed");
  // Old review receipts can be acknowledged, but never promoted to a
  // verified completion after the configuration changed under the user.
  const inbox = await page(host, 390, 844);
  await button(inbox, "Inbox").tap();
  const row = inbox.locator('[data-id="execution:' + session.session_id + '"]');
  await button(row, "Acknowledge").tap();
  const receipt = await until(async () => {
    const ack = (await overview()).acknowledgments["execution:" + session.session_id];
    return ack?.acknowledged && ack;
  });
  assert.equal((await overview()).executions[session.session_id].state, "review");
  assert.equal(receipt.revision, 1);
  await inbox.locator(".finished-inbox summary").tap();
  await button(row, "Reopen").tap();
  await button(row, "Acknowledge").waitFor();
  await inbox.close();
  await startChat();
  await newChat.getByText(/This environment changed/).waitFor();
  assert(await button(newChat, "Start new conversation").isDisabled());
  await field(newChat, "Environment").selectOption("");
  await newChat.getByText(/won’t use the previous environment/).waitFor();
  await field(newChat, "Agent").waitFor();
  await field(newChat, "Environment").selectOption(env.id);
  assert(await button(newChat, "Start new conversation").isEnabled());
  await managers.close();
  console.log(
    "Manager identity retained through fresh worktrees. A changed environment requires explicit selection."
  );
  const redacted = await host.work({
    ...action,
    request_id: "private",
    plan: { ...plan, environment: { id: env.id, revision: update.revision } },
  });
  assert.equal(redacted.prompt_status, "accepted", JSON.stringify(redacted));
  const execution = (await overview()).executions[redacted.session_id];
  const output = await host.work({
    op: "check",
    checkout_id: execution.checkouts[0],
    command: { action: "log", run_id: execution.setup[0] },
  });
  assert.equal(output.output.exit_code, 0);
  assert.match(output.output.stdout, /withheld/);
  assert(
    !JSON.stringify([output, await events(redacted), await overview()]).includes("fixture-sensitive-payload")
  );
  await op({
    action: "save",
    expected: update.revision,
    environment: { ...update.items[0], secrets: {}, setup: ["exit 19"] },
  });
  const failed = await host.work({
    ...action,
    request_id: "failure",
    plan: { ...plan, environment: { id: env.id, revision: update.revision + 1 } },
  });
  assert.match(failed.message, /Setup failed/);
  assert(!(await events(failed)).some((e) => e.kind.type === "prompt_accepted"));
  assert.equal((await overview()).executions[failed.session_id].state, "setup_failed");
  console.log(
    "Two worktrees, setup before prompt, revocation, secret isolation, optimistic edits and idempotency passed"
  );
});
