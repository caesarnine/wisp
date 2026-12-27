// Two paired Wisp daemons. One prompt starts the entire patch exchange.
// The two fixture CLIs talk over their injected stdio MCP connections.
const {
  showTasks,
  runLab,
  activate,
  fs,
  join,
  assert,
  until,
  button,
  field,
  noOverflow,
  delay,
} = require("./lab.cjs");
const { startDirect, pairPhone } = require("./direct-server.cjs");
runLab("collaboration", async (lab) => {
  const direct = process.env.WISP_DIRECT && (await startDirect(lab));
  try {
    await exchange(lab, direct);
  } finally {
    direct?.close();
  }
});

async function exchange(lab, direct) {
  const { tmp, bin, repo, git, daemon, pair, page, shot } = lab;
  const relay = direct?.relay;
  fs.symlinkSync(process.execPath, join(bin, "node"));
  for (const name of ["claude", "codex"]) {
    fs.copyFileSync(join(__dirname, "peer-agent.cjs"), join(bin, name));
    fs.chmodSync(join(bin, name), 0o755);
  }
  const local = repo(join(tmp, "laptop", "billing"), {
    "renewal.cjs": `function renewal(day) {
  const format = {
    month: "long",
    day: "numeric",
  };
  const date = new Date(day);
  return date.toLocaleDateString("en-US", format);
}

module.exports = renewal;
`,
  });
  const base = git(local, "rev-parse", "HEAD");
  const remote = join(tmp, "builder", "billing");
  git(tmp, "clone", "-q", local, remote);
  const env = { WISP_CODEX_BIN: join(bin, "codex"), WISP_CLAUDE_BIN: join(bin, "claude") };
  const laptop = await daemon("laptop", { relay, env: { ...env, TZ: "UTC", REVIEW_CHECKOUT: remote } });
  const builder = await daemon("builder", {
    relay,
    env: { ...env, TZ: "America/Los_Angeles", OPENAI_API_KEY: "local-fixture" },
  });
  builder.cli("profile", "--capabilities", "pacific-time");
  await pair(laptop, builder);
  const title = "Fix early renewal dates";
  const root = await laptop.create({
    driver: "claude",
    title: "Renewal fix",
    workspace: { path: local },
    initial_prompt: "March 1 renewals show up a day early. Fix it with Codex on builder.",
  });
  await laptop.work({ op: "save_task", session_id: root.session_id, task: { title, pinned: true } });
  const events = (host, session) => host.call("sessions/" + session.session_id + "/events?after_seq=0");
  const trace = () =>
    fs.existsSync(join(tmp, "trace"))
      ? fs.readFileSync(join(tmp, "trace"), "utf8").trim().split("\n").map(JSON.parse)
      : [];
  const messages = async (host, session) =>
    (await events(host, session)).filter((e) => e.kind.type.startsWith("envelope_")).map((e) => e.kind.envelope);
  try {
    await until(
      async () =>
        trace().some((row) => row.error) ||
        JSON.stringify(await events(laptop, root)).includes("ready for review"),
      "Missing final reply",
      22000
    );
    assert(!trace().some((row) => row.error));
    const [child] = (await builder.call("sessions")).filter((s) => s.driver === "codex");
    assert.equal(child.thread_id, root.thread_id);
    assert.equal(child.parent_session_id, root.session_id);
    assert.notEqual(child.workspace_path, remote);
    const sent = await messages(laptop, root);
    assert.equal(sent.length, 4);
    assert.deepEqual(await messages(builder, child), sent);
    assert.equal(sent[1].correlation_id, sent[0].msg_id);
    assert.equal(sent[3].correlation_id, sent[2].msg_id);
    assert(sent[2].workspace_ref.blob_hash);
    const runs = trace().filter((row) => row.tz);
    assert.deepEqual(
      runs.map(({ tz, exit, output }) => [tz, exit, output]),
      [
        ["UTC", 0, "March 1"],
        ["America/Los_Angeles", 1, "February 28"],
        ["UTC", 0, "March 1"],
        ["America/Los_Angeles", 0, "March 1"],
      ]
    );
    assert.equal(runs[1].cwd, child.workspace_path);
    assert.notEqual(runs[3].cwd, runs[1].cwd);
    assert.equal(git(remote, "status", "--porcelain"), "");
    assert.equal(git(local, "rev-parse", "HEAD"), base);
    assert.equal(git(local, "diff"), git(runs[3].cwd, "diff"));
    assert.match(git(local, "diff"), /timeZone: "UTC"/);
    assert(sent.every((m) => m.body.length && m.from.session_id));
    console.log(
      "One task, two drivers, two worktrees and four messages.",
      runs.map((r) => [r.tz, r.output, r.exit])
    );
  } catch (error) {
    console.error(trace(), JSON.stringify(await events(laptop, root)).slice(-900));
    throw error;
  }
  // Link a real host check to the exact checkout created by an agent message.
  const [, , patch, reply] = await messages(laptop, root);
  const child = (await builder.call("sessions")).find((s) => s.session_id === reply.from.session_id);
  const inspect = (host, session, id, node) =>
    host.work({ op: "exchange", session_id: session.session_id, msg_id: id }, node);
  const proof = await inspect(builder, child, reply.msg_id);
  assert.equal(proof.delivery?.transfer, patch.workspace_ref.revision, JSON.stringify(proof.delivery));
  assert.equal(proof.delivery.snapshot.files[0].path, "renewal.cjs");
  assert.equal(proof.replies[0].envelope.msg_id, reply.msg_id);
  assert.equal((await inspect(laptop, root, patch.msg_id)).source_changed, false);
  assert(!proof.delivery.runs, "command results require command access");
  builder.cli("access", laptop.info.node_id, "--allow", "commands");
  const phone = direct ? await pairPhone(lab, laptop, builder, direct.url) : await page(laptop, 375, 812);
  phone.setDefaultTimeout(12000);
  await showTasks(phone);
  await phone.locator(".task-link").filter({ hasText: title }).first().tap();
  await button(phone, "Patch & checks").first().tap();
  const box = phone.getByRole("dialog", { name: "Agent exchange" });
  await box.getByText("Received on builder").waitFor();
  await box.getByText("Agent reply", { exact: false }).first().waitFor();
  await box.getByText("Answered", { exact: true }).waitFor();
  await button(phone, "Run a check on builder").tap();
  const command =
    "node -e \"const renewal = require('./renewal.cjs'); console.log(renewal('2026-03-01')); process.exitCode = renewal('2026-03-01') === 'March 1' ? 0 : 1\"";
  await phone.getByLabel("Check command").fill(command);
  await button(phone, "Run on builder").tap();
  await phone.locator(".check-details").getByText("March 1", { exact: true }).first().waitFor();
  const label = "Patch " + patch.workspace_ref.revision.slice(0, 8);
  assert((await phone.locator(".check-details").innerText()).includes(label));
  await shot(phone, "received-check");
  await button(phone, "Back to agent exchange").tap();
  await box.getByText(/Matches sent patch/).waitFor();
  await noOverflow(phone);
  await shot(phone, "receipt-phone");
  // A log opened from the receipt should have one route back on both
  // native Back and the visible button, without starting a second run.
  await box.locator(".exchange-run").tap();
  await phone.locator(".check-details").getByText("March 1", { exact: true }).first().waitFor();
  await noOverflow(phone);
  await phone.waitForFunction(() => !!history.state?.wispLayer);
  await phone.goBack();
  await box.getByText(/Matches sent patch/).waitFor();
  await button(box, "Close").tap();
  await button(phone, "Back to tasks").waitFor();
  await phone.waitForURL(new RegExp(root.session_id));
  if (direct) await button(phone, "Back to tasks").tap();
  else await phone.close();
  const details = await inspect(laptop, child, patch.msg_id, builder.info.node_id);
  assert.equal(details.delivery.runs.length, 1);
  assert.equal(details.delivery.runs[0].inputs[0].revision, proof.delivery.snapshot.revision);
  const desk = await page(laptop, 1400, 900, "dark");
  await activate(desk.locator(".task-link").filter({ hasText: title }).first());
  await activate(button(desk, "Overview").first());
  await desk.locator(".w-task-panel").waitFor();
  await activate(button(desk, "Patch & checks").first());
  await desk.getByText(/Matches sent patch/).waitFor();
  await shot(desk, "receipt-desktop");
  const deskBox = desk.getByRole("dialog", { name: "Agent exchange" });
  const sourceFile = join(local, "renewal.cjs");
  const original = fs.readFileSync(sourceFile);
  fs.appendFileSync(sourceFile, "// Edit the sender only\n");
  await activate(button(deskBox, "Refresh"));
  await deskBox.getByText(/The source changed after sending/).waitFor();
  await deskBox
    .locator(".exchange-run")
    .getByText(/Source changed/)
    .waitFor();
  fs.writeFileSync(sourceFile, original);
  await activate(button(deskBox, "Refresh"));
  await deskBox.getByText(/Matches sent patch/).waitFor();
  await activate(desk.locator(".exchange-run"));
  await desk.locator(".check-details").getByText("March 1", { exact: true }).first().waitFor();
  const receivedFile = join(proof.delivery.workspace.path, "renewal.cjs");
  const old = fs.readFileSync(receivedFile);
  fs.appendFileSync(receivedFile, "// Edit the receiver only\n");
  await activate(button(desk, "Back to agent exchange"));
  await desk.locator(".exchange-run").getByText(/Stale/).first().waitFor();
  await shot(desk, "stale");
  fs.writeFileSync(receivedFile, old);
  await activate(button(deskBox, "Close"));
  await desk.locator(".w-task-panel").waitFor();
  await desk.close();
  console.log("Recorded exit 0 on a delivered patch, replayed the log on desktop, detected a later edit.");
  for (const [name, project] of [
    ["Check invoice totals", "Billing"],
    ["Support annual plans", "Billing"],
    ["Document webhooks", "Developer tools"],
    ["Improve mobile sign-in"],
  ]) {
    const s = await laptop.create({ title: name, workspace: { path: "" } });
    if (project) await laptop.work({ op: "save_task", session_id: s.session_id, task: { title: name, project } });
  }
  if (process.env.WISP_GALLERY && process.env.WISP_MAC_GALLERY) {
    const build = join(__dirname, "../../desktop/macos/.build");
    require("node:child_process").execFileSync(
      join(build, "WispTests"),
      [tmp, join(build, "Wisp.app/Contents/Resources")],
      {
        env: {
          ...lab.env,
          CFFIXED_USER_HOME: tmp,
          WISP_SHOTS: process.env.WISP_SHOTS,
          WISP_GALLERY_PORT: new URL(laptop.url).port,
        },
        stdio: "inherit",
        timeout: 60000,
      }
    );
  }
  for (const theme of ["light", "dark"]) {
    for (const mobile of [false, true]) {
      const p = await page(laptop, mobile ? 390 : 1440, mobile ? 844 : 912, theme, {
        deviceScaleFactor: mobile ? 2 : 1.5,
      });
      await showTasks(p);
      const choose = (locator) => (mobile ? locator.tap() : activate(locator));
      await choose(p.locator(".task-row .task-link").filter({ hasText: title }).first());
      await p
        .getByText(/ready for review/)
        .first()
        .waitFor();
      await p
        .getByText(/Midnight UTC/)
        .first()
        .waitFor();
      if (!mobile) {
        await choose(button(p, "Expand " + title).first());
        await choose(button(p, "Overview").first());
        await choose(button(p.locator(".bench-tools"), "Changes"));
        await choose(button(p, "Review renewal.cjs").first());
        await p
          .getByRole("region", { name: "File diff" })
          .getByText(/timeZone/)
          .first()
          .waitFor();
      }
      await p.evaluate(() => document.fonts.ready);
      await delay(200);
      await noOverflow(p);
      await shot(p, (mobile ? "exchange-phone-" : "exchange-") + theme);
      await p.close();
    }
  }
  // An independent session can initiate a conversation too, without joining
  // the other task or having a common parent. Wake the original agent.
  const cold = await laptop.call("sessions/" + root.session_id + "/hibernate", {});
  assert.equal(cold.state, "cold");
  const support = await builder.create({
    driver: "codex",
    title: "Support question",
    workspace: { path: remote },
    initial_prompt: "Ask the renewal agent what changed.",
  });
  await until(
    async () =>
      trace().some((row) => row.error) ||
      JSON.stringify(await events(builder, support)).includes("Confirmed the change was display only."),
    "No reply from hibernated session"
  );
  const [question, answer] = await messages(builder, support);
  assert(answer, JSON.stringify(trace()));
  assert(question.body && answer.body);
  assert.equal(question.from.session_id, support.session_id);
  assert.equal(answer.from.session_id, root.session_id);
  assert.equal(answer.correlation_id, question.msg_id);
  assert.notEqual(root.thread_id, support.thread_id);
  for (const [host, session] of [
    [laptop, root],
    [builder, support],
  ]) {
    const directory = await host.call("sessions");
    assert.equal(directory.find((s) => s.session_id === session.session_id).thread_id, session.thread_id);
  }
  assert.equal((await messages(laptop, root)).length, 6);

  // Capture the gallery from the same two machines, including a real shell.
  if (process.env.WISP_GALLERY) {
    for (const theme of ["light", "dark"]) {
      const wide = await page(laptop, 1440, 912, theme, { deviceScaleFactor: 1.5 });
      await activate(wide.locator(".task-link").filter({ hasText: "Support question" }).first());
      await wide
        .getByText(/Confirmed the change was display only/)
        .first()
        .waitFor();
      await wide.keyboard.press("Control+Shift+f");
      await field(wide, "Message text").fill("March 1");
      await wide.locator(".message-hit").filter({ hasText: "ready for review" }).waitFor();
      await wide.locator(".message-hit").filter({ hasText: "Los Angeles" }).first().waitFor();
      await wide.evaluate(() => document.fonts.ready);
      await noOverflow(wide);
      await shot(wide, "find-" + theme);
      await wide.close();
      const p = await page(laptop, 390, 844, theme, { deviceScaleFactor: 2 });
      await showTasks(p);
      await p.locator(".task-link").filter({ hasText: "Support question" }).first().tap();
      await button(p, "More options").tap();
      await button(p, "Search all messages").tap();
      await field(p, "Message text").fill("calendar dates");
      const hit = p.locator(".message-hit").filter({ hasText: "ready for review" });
      await button(hit, "Ask this agent").tap();
      await field(p, "Send from").selectOption(support.session_id);
      await field(p, "Question").fill("Do we still store renewal dates in UTC?");
      await noOverflow(p);
      await shot(p, "ask-" + theme);
      await p.close();

      const term = await page(laptop, 390, 844, theme, { deviceScaleFactor: 2 });
      await showTasks(term);
      await term.locator(".task-link").filter({ hasText: title }).first().tap();
      await button(term, "Overview").first().tap();
      await button(term.locator("[aria-label=Workbench]"), "Terminal").tap();
      if (theme === "light") await button(term, "Open shell").tap();
      await term.locator('[data-status="connected"]').waitFor();
      if (theme === "light") {
        await term.locator(".xterm-helper-textarea").focus();
        for (const cmd of ["git status --short", "git --no-pager diff --color", "node --test renewal.test.cjs"]) {
          await term.keyboard.type(cmd);
          await term.keyboard.press("Enter");
          await delay(100);
        }
      }
      await until(async () => {
        await button(term, "Copy selection or screen").tap();
        const output = await field(term, "Terminal text").inputValue();
        await button(term.locator(".shell-entry"), "Close").tap();
        return /pass 1/.test(output);
      }, "Shell did not run the regression test");
      await noOverflow(term);
      await shot(term, "terminal-phone-" + theme);
      await term.close();

      const bench = await page(laptop, 1440, 912, theme, { deviceScaleFactor: 1.5 });
      await activate(bench.locator(".task-link").filter({ hasText: title }).first());
      await activate(button(bench, "Expand " + title).first());
      await activate(button(bench, "Overview").first());
      await activate(button(bench.locator(".bench-tools"), "Terminal"));
      await bench.locator('[data-status="connected"]').waitFor();
      await until(async () => {
        await activate(button(bench, "Copy selection or screen"));
        const output = await field(bench, "Terminal text").inputValue();
        await activate(button(bench.locator(".shell-entry"), "Close"));
        return /pass 1/.test(output);
      }, "Desktop did not recover the phone shell");
      await bench.mouse.move(0, 0);
      await noOverflow(bench);
      await shot(bench, "terminal-" + theme);
      await bench.close();
    }
  }

  // This agent permits a single response, discoverable by the recipient
  // through its real MCP bridge, even though the two sessions have no parent.
  await builder.work({
    op: "inbox_policy",
    session_id: support.session_id,
    generation: support.generation,
    expected: false,
    replies_only: true,
  });
  // A developer can also address that same agent from the phone composer.
  for (const theme of ["dark", "light"]) {
    const p = await page(builder, 390, 844, theme, { deviceScaleFactor: 2 });
    await showTasks(p);
    await p.locator(".task-row .task-link").filter({ hasText: "Support question" }).first().tap();
    await p
      .getByText(/Confirmed the change was display only/)
      .first()
      .waitFor();
    await p.getByText(answer.body, { exact: true }).first().waitFor();
    await p.evaluate(() => document.fonts.ready);
    await shot(p, "follow-up-" + theme);
    const composer = p.getByLabel("Message agent", { exact: true });
    await composer.fill("@Renewal");
    const option = p.getByRole("option", { name: /@laptop \/ Renewal fix/ });
    await option.waitFor();
    await shot(p, "mention-" + theme);
    await option.tap();
    await button(p, "Send as me").waitFor();
    await button(p, "Send as Support question").tap();
    assert.equal(await p.getByLabel("Include changes").isChecked(), false);
    await noOverflow(p);
    if (theme === "dark") {
      await button(p, "Clear route").tap();
      assert.equal((await messages(laptop, root)).length, 6);
    } else {
      await composer.fill(question.body);
      await button(p, "Send message").tap();
      await until(async () => (await messages(builder, support)).length === 4, "No reply to phone");
      const [, , manual, response] = await messages(builder, support);
      assert.equal(manual.from.session_id, support.session_id);
      assert.equal(manual.body, question.body);
      assert(!manual.workspace_ref);
      assert.equal(response.correlation_id, manual.msg_id);
      assert.equal(response.from.session_id, root.session_id);
      assert.equal(response.body, answer.body);
      await until(() => trace().some((row) => row.reply_used === manual.msg_id), "Reply grant did not clear");
    }
    await p.close();
  }
  if (direct) {
    // The same standalone phone receives the new unrelated task, looks up
    // a past answer and asks the hibernated session through its paired host.
    await laptop.call("sessions/" + root.session_id + "/hibernate", {});
    const saved = await builder.work({ op: "draft", scope: "agent", id: support.session_id });
    assert(!saved.text && !saved.address, "Previous question left the next device addressed to the earlier agent");
    await phone.locator(".task-link").filter({ hasText: support.title }).first().tap();
    await field(phone, "Message agent").fill("Save this separate thought.");
    await until(
      async () =>
        (await builder.work({ op: "draft", scope: "agent", id: support.session_id })).text ===
        "Save this separate thought."
    );
    await button(phone, "More options").tap();
    await button(phone, "Search all messages").tap();
    await field(phone, "Message text").fill("calendar dates");
    const found = phone.locator(".message-hit").filter({ hasText: "ready for review" }).first();
    await button(found, "Ask this agent").tap();
    await field(phone, "Send from").selectOption(support.session_id);
    await field(phone, "Question").fill(question.body);
    await phone
      .getByRole("dialog", { name: "Ask this agent" })
      .getByText(/One text reply is allowed/)
      .waitFor();
    await shot(phone, "direct-ask");
    await button(phone, "Send question").tap();
    await button(phone, "View conversation").tap();
    await until(async () => (await messages(builder, support)).length === 6, "Missing direct answer", 18000);
    const sent = await messages(builder, support);
    assert.equal(sent[5].correlation_id, sent[4].msg_id);
    assert.equal(sent[5].from.session_id, root.session_id);
    assert.equal(sent[5].body, answer.body);
    assert(sent[4].body.includes("calendar dates"));
    await until(async () => (await field(phone, "Message agent").inputValue()) === "Save this separate thought.");
    await button(phone, "View exchange").last().tap();
    await box.getByText("Answered", { exact: true }).waitFor();
    await box.getByText(/The stored date stayed/).waitFor();
    assert.equal(await box.locator("blockquote strong").innerText(), "March 1");
    await noOverflow(phone);
    await shot(phone, "direct-answer");
    await phone.close();
    console.log(
      "A separately paired phone searched both hosts, woke the earlier agent and verified one answer and the untouched draft."
    );
  }
  console.log(
    "An independent Codex session contacted the hibernated Claude session and received a reply. Both tasks kept their IDs. The phone also routed a message without a patch."
  );
}
