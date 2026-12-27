// Real daemons and stdio bridges, with deterministic provider CLIs.
// No API credentials or external repositories are required.
const {
  showTasks,
  runLab,
  activate,
  assert,
  until,
  field,
  button,
  noOverflow,
  fs,
  join,
  delay,
} = require("./lab.cjs");
const { startDirect, pairPhone } = require("./direct-server.cjs");

async function audit(page, name) {
  await delay(100);
  await noOverflow(page);
  const panel = page.locator(".team-tools");
  const issues = await panel.evaluate((root) => {
    const touch = innerWidth < 768 || matchMedia("(pointer: coarse)").matches;
    const result = [];
    for (const el of root.querySelectorAll(
      ".team-stack,.team-line,.team-note,.team-route,button,summary,.w-work-check,.w-input"
    )) {
      const box = el.getBoundingClientRect();
      if (!box.height) continue;
      if (el.scrollWidth > el.clientWidth + 1) result.push("overflow " + el.outerHTML.slice(0, 100));
      if (touch && el.matches("button,summary,.w-work-check,.w-input") && box.height < 43.9)
        result.push("short " + box.height + " " + el.outerHTML.slice(0, 100));
    }
    return result;
  });
  assert.deepEqual(issues, [], name);
  const axe = process.env.WISP_AXE_PATH;
  if (!axe) return;
  if (!(await page.evaluate(() => !!window.axe))) await page.evaluate(fs.readFileSync(axe, "utf8"));
  const violations = await panel.evaluate(async (root) => {
    const report = await window.axe.run(root, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"] },
      resultTypes: ["violations"],
    });
    return report.violations.map((v) => [
      v.id,
      v.nodes.slice(0, 3).map((n) => [n.html.slice(0, 120), n.failureSummary]),
    ]);
  });
  assert.deepEqual(violations, [], name);
  console.log(name, "axe pass");
}

runLab("team", async (lab) => {
  const direct = process.env.WISP_DIRECT && (await startDirect(lab));
  try {
    const { daemon, page, pair, tmp, bin, shot } = lab;
    fs.symlinkSync(process.execPath, join(bin, "node"));
    for (const name of ["claude", "codex"]) {
      fs.copyFileSync(join(__dirname, "peer-agent.cjs"), join(bin, name));
      fs.chmodSync(join(bin, name), 0o755);
    }
    const env = {
      WISP_CLAUDE_BIN: join(bin, "claude"),
      WISP_CODEX_BIN: join(bin, "codex"),
      OPENAI_API_KEY: "local-fixture",
    };
    const home = await daemon("studio", { env, relay: direct?.relay });
    const labHost = await daemon("builder", { env, relay: direct?.relay });
    await pair(home, labHost);
    const gallery = process.env.WISP_GALLERY && !direct;
    const menu = gallery
      ? lab.repo(join(tmp, "studio/web"), { "menu.ts": "export const closeKey = 'Escape';\n" })
      : "";
    if (gallery) {
      for (const title of ["Check invoice totals", "Document events", "Improve mobile sign-in"]) {
        await home.create({ title, workspace: { path: "" } });
      }
    }
    const root = await home.create({
      title: "Menu behavior",
      driver: "claude",
      workspace: { path: menu },
      initial_prompt: "Check the keyboard flow on builder.",
    });
    const title = "Restore keyboard focus";
    await home.work({ op: "save_projects", projects: { revision: 0, items: [{ id: "web", name: "Web" }] } });
    await home.work({
      op: "save_task",
      session_id: root.session_id,
      task: { title, project: "Web", project_id: "web", pinned: true },
    });
    const team = (command) =>
      home.work({ op: "team", session_id: root.session_id, generation: root.generation, command });
    const snapshot = () => team({ action: "snapshot" });
    const trace = () =>
      fs.existsSync(join(tmp, "trace"))
        ? fs.readFileSync(join(tmp, "trace"), "utf8").trim().split("\n").map(JSON.parse)
        : [];
    await until(
      async () =>
        trace().some((row) => row.error) ||
        JSON.stringify(await home.call("sessions/" + root.session_id + "/events?after_seq=0")).includes(
          "reviewer recommends"
        ),
      "Waiting for the cross-host report",
      20000
    );
    assert(!trace().some((row) => row.error), JSON.stringify(trace()));
    const snap = await snapshot();
    assert.equal(snap.assignments.length, 1);
    assert.equal(snap.assignments[0].report.phase, "completed");
    assert.equal((await labHost.call("sessions")).filter((s) => s.driver === "codex").length, 1);
    const phone = direct
      ? await pairPhone(lab, home, labHost, direct.url)
      : await page(home, 360, 740, "light", { serviceWorkers: "block" });
    await showTasks(phone);
    const task = (p) => p.locator(".task-link").filter({ hasText: title }).first();
    const fold = (p, text) => p.locator(".team-fold > summary").filter({ hasText: text }).first();
    // Each gallery view starts from a fresh client of the same test host.
    // Take both themes without rewriting the page or the underlying records.
    async function capture(name, taskTitle, mobile, interact) {
      if (!gallery) return;
      for (const theme of ["light", "dark"]) {
        const p = await page(home, mobile ? 390 : 1440, mobile ? 844 : 912, theme, {
          deviceScaleFactor: mobile ? 2 : 1.5,
          serviceWorkers: "block",
        });
        await showTasks(p);
        const use = (target) => (mobile ? target.tap() : target.click());
        const lead = p.locator(".project-line .lead-link").filter({ hasText: "Kei" });
        await lead.waitFor();
        if (taskTitle === title) await use(lead);
        else {
          const expand = button(p, "Expand Web conversations");
          if (await expand.count()) await use(expand);
          await use(p.locator(".task-link").filter({ hasText: taskTitle }).first());
        }
        const reset = await interact(p, use);
        await p.evaluate(() => document.fonts.ready);
        await p.mouse.move(0, 0);
        await noOverflow(p);
        await shot(p, name + (mobile ? "-phone-" : "-") + theme);
        if (reset) await reset();
        await p.close();
      }
    }
    await task(phone).tap();
    // Drop into a remote worker and return to the requester directly
    // from the messages, without a task search or a modal.
    await button(phone, "Open worker").last().tap();
    await button(phone, "Open requester").first().tap();
    await button(phone, "Open worker").first().waitFor();
    await button(phone, "Overview").first().tap();
    await fold(phone, "Keyboard review").tap();
    await phone.locator(".assignment").getByText("Restore focus to the trigger after Escape.").waitFor();
    await phone.locator(".assignment[open]").scrollIntoViewIfNeeded();
    await audit(phone, "assignment phone");
    await shot(phone, "assignment-phone");
    await fold(phone, "Keyboard review").tap();
    await fold(phone, "Agent identity").tap();
    await button(phone, "Create identity").tap();
    await field(phone, "Agent name").fill("Kei");
    await field(phone, "What to ask this agent").fill("Accessibility and keyboard behavior");
    await audit(phone, "identity form phone");
    await button(phone, "Save identity").tap();
    await until(async () => !!(await snapshot()).directory.bindings[root.session_id], "Identity not linked");
    await field(phone, "Project · Web").tap();
    await until(
      async () => !!(await snapshot()).directory.leads["project:web"],
      "Lead selection did not persist"
    );
    await phone.locator(".team-fold[open]").scrollIntoViewIfNeeded();
    await audit(phone, "identity phone");
    await shot(phone, "identity-phone");
    await fold(phone, "Agent identity").tap();
    await fold(phone, "Shared notes").tap();
    await phone.locator(".team-note").getByText("Escape should restore focus to the menu trigger.").waitFor();
    await button(phone, "Correct").tap();
    await field(phone, "Note text").fill("Escape restores focus to the menu trigger unless it was removed.");
    await field(phone, "Reason for this change").fill("Account for a removed trigger");
    await audit(phone, "correction form phone");
    await button(phone, "Save revision").tap();
    await button(phone, "2 revisions").tap();
    await phone.locator(".team-note").getByText("Escape should restore focus to the menu trigger.").waitFor();
    assert.equal(await phone.locator(".team-note").count(), 2);
    await audit(phone, "history phone");
    await shot(phone, "history-phone");
    await button(phone, "Back to current notes").tap();
    await field(phone, "Notes for").selectOption("project");
    await button(phone, "Add note").tap();
    await field(phone, "Note type").selectOption("decision");
    await field(phone, "Note text").fill("Keep focus visible in all menus.");
    await field(phone, "Notes for").selectOption("task");
    await phone.locator(".team-note").first().waitFor();
    await field(phone, "Notes for").selectOption("project");
    assert.equal(await field(phone, "Note text").inputValue(), "Keep focus visible in all menus.");
    await button(phone, "Post note").tap();
    await phone.locator(".team-note").getByText("Keep focus visible in all menus.").waitFor();
    await phone.setViewportSize({ width: 320, height: 568 });
    await audit(phone, "notes narrow");
    await shot(phone, "notes-narrow");
    const desktop = await page(home, 1320, 860, "dark");
    await activate(desktop.locator(".project-line .lead-link").filter({ hasText: "Kei" }));
    await activate(button(desktop, "Open worker").last());
    await activate(button(desktop, "Open requester").first());
    await button(desktop, "Open worker").first().waitFor();
    await activate(button(desktop, "Overview").first());
    await fold(desktop, "Kei").waitFor();
    await activate(fold(desktop, "Keyboard review"));
    await desktop.locator(".assignment").getByText("Agent report only.", { exact: false }).waitFor();
    await audit(desktop, "assignment desktop");
    await shot(desktop, "assignment-desktop");
    for (const mobile of [false, true]) {
      await capture("memory", title, mobile, async (p, use) => {
        if (mobile) await use(button(p, "Manager overview"));
        await use(button(p, "Knowledge"));
        await field(p.getByRole("dialog", { name: "Knowledge" }), "Notes for").selectOption("task");
        await use(button(p, "2 revisions"));
        await p.locator(".team-note").getByText("Escape should restore focus to the menu trigger.").waitFor();
        await p
          .locator(".team-fold[open]")
          .last()
          .evaluate((el) => el.scrollIntoView({ block: "center" }));
      });
    }
    await activate(fold(desktop, "Keyboard review"));
    await activate(fold(desktop, "Shared notes"));
    await field(desktop, "Notes for").selectOption("project");
    await desktop.locator(".team-note").getByText("Keep focus visible in all menus.").waitFor();
    await activate(button(desktop, "Correct"));
    await field(desktop, "Note text").fill("Preserve a visible focus indicator.");
    // Someone else updates the same entry while this edit is open.
    await button(phone, "Correct").tap();
    await field(phone, "Note text").fill("Show a focus ring throughout the menu.");
    await field(phone, "Reason for this change").fill("Use the design system");
    await button(phone, "Save revision").tap();
    await phone.locator(".team-note").getByText("Show a focus ring throughout the menu.").waitFor();
    await field(desktop, "Reason for this change").fill("Clearer language");
    await activate(button(desktop, "Save revision"));
    await desktop
      .locator(".team-tools [role=alert]")
      .filter({ hasText: "Your draft is still here" })
      .waitFor();
    assert.equal(await field(desktop, "Note text").inputValue(), "Preserve a visible focus indicator.");
    await audit(desktop, "edit conflict desktop");
    await activate(button(desktop, "Keep my draft and revise v2"));
    await desktop.locator("textarea[aria-label='Note text']:focus").waitFor();
    await activate(button(desktop, "Save revision"));
    await button(desktop, "3 revisions").waitFor();
    await button(phone, "Refresh notes").tap();
    await phone.locator(".team-note").getByText("Preserve a visible focus indicator.").waitFor();
    await noOverflow(desktop);
    await fold(phone, "Shared notes").tap();
    // A directory update must not silently replace standing instructions
    // being edited in another browser, or leave the losing form unsavable.
    await activate(fold(desktop, "Shared notes"));
    await activate(fold(desktop, "Agent identity"));
    await activate(button(desktop, "Edit identity"));
    const instructions = (p) => p.getByRole("textbox", { name: "Standing instructions", exact: true });
    await instructions(desktop).fill("Verify focus order.");
    await fold(phone, "Agent identity").tap();
    await button(phone, "Edit identity").tap();
    await instructions(phone).fill("Verify Escape behavior.");
    await button(phone, "Save identity").tap();
    await button(phone, "Edit identity").waitFor();
    await activate(button(desktop, "Save identity"));
    const conflict = desktop
      .locator(".team-tools [role=alert]")
      .filter({ hasText: "Verify Escape behavior." });
    await conflict.waitFor();
    assert.equal(await instructions(desktop).inputValue(), "Verify focus order.");
    await audit(desktop, "identity conflict desktop");
    assert(await button(desktop, "Save identity").isDisabled());
    await activate(button(desktop, "Keep my draft and review"));
    await instructions(desktop).fill("Verify focus order and Escape behavior.");
    await activate(button(desktop, "Save identity"));
    await button(desktop, "Edit identity").waitFor();
    const directory = (await snapshot()).directory;
    assert.equal(
      directory.people[directory.leads["project:web"]].instructions,
      "Verify focus order and Escape behavior."
    );
    await activate(fold(desktop, "Agent identity"));
    await fold(phone, "Agent identity").tap();
    // Arm on a narrow phone, review on another connection and cancel
    // there. The receiving agent and its permissions stay unchanged.
    const purpose = "Check whether the keyboard fix needs another review.";
    await fold(phone, "Follow-ups").tap();
    await button(phone, "Add follow-up").tap();
    await field(phone, "Follow up when").selectOption("deadline");
    await field(phone, "Follow-up instructions").fill(purpose);
    await audit(phone, "follow-up form narrow");
    assert(
      await phone.locator(".team-follow-ups").evaluate((e) => e.scrollHeight <= e.clientHeight + 1),
      "The Overview follow-up form should scroll with the page"
    );
    await button(phone, "Set follow-up").scrollIntoViewIfNeeded();
    await phone.setViewportSize({ width: 390, height: 844 });
    await phone.locator(".team-follow-ups").scrollIntoViewIfNeeded();
    await shot(phone, "follow-up-form-phone");
    await button(phone, "Set follow-up").tap();
    await button(phone, "Cancel follow-up").waitFor();
    const follow = (await snapshot()).watches[0];
    assert.equal(follow.owner.session_id, root.session_id);
    assert.equal(follow.request.purpose, purpose);
    assert.equal(follow.request.max_wakes, 1);
    assert.equal(follow.agent_created, false);
    await activate(fold(desktop, "Follow-ups"));
    await desktop.locator(".team-follow-ups").getByText(purpose).waitFor();
    await audit(desktop, "active follow-up desktop");
    await desktop.locator(".team-follow-ups").scrollIntoViewIfNeeded();
    await shot(desktop, "follow-up-desktop");
    await activate(button(desktop, "Cancel follow-up"));
    await desktop.locator(".team-follow-ups").getByText("Cancelled").waitFor();
    await button(phone, "Refresh follow-ups").tap();
    await phone.locator(".team-follow-ups").getByText("Cancelled").waitFor();
    assert.equal((await snapshot()).watches[0].state, "cancelled");
    await fold(phone, "Follow-ups").tap();
    await phone.setViewportSize({ width: 320, height: 568 });
    await activate(fold(desktop, "Follow-ups"));
    const composer = field(desktop, "Message agent");
    await composer.fill("Watch for more focus changes.");
    await composer.press("Enter");
    const monitor = async () => (await snapshot()).assignments.find((a) => a.role === "Focus monitor");
    await until(
      async () =>
        trace().some((r) => r.error) ||
        (await monitor())?.report.summary === "Watching for menu focus events.",
      "Worker progress was not shared",
      15000
    );
    assert(!trace().some((r) => r.error), JSON.stringify(trace()));
    await desktop.getByText("The focus monitor is running.").first().waitFor();
    // Inspect the withdrawn message itself while the worker is still busy.
    await activate(desktop.locator(".exchange-link").filter({ hasText: "View exchange" }).last());
    const exchange = desktop.getByRole("dialog");
    await exchange.getByText("Also check the filter control.").waitFor();
    await exchange.getByText("Kei · Menu behavior", { exact: true }).waitFor();
    await exchange.getByText("Withdrawn before delivery to the agent").waitFor();
    await shot(desktop, "withdrawal-desktop");
    await activate(button(exchange, "Close"));
    await button(phone, "Refresh assignments").tap();
    await fold(phone, "Focus monitor").tap();
    await phone.locator(".assignment").getByText("Watching for menu focus events.").waitFor();
    await button(phone, "Stop assignment").tap();
    await button(phone, "Cancel").tap();
    assert.equal((await monitor()).report.phase, "running");
    await button(phone, "Stop assignment").tap();
    await button(phone, "Confirm stop").scrollIntoViewIfNeeded();
    await audit(phone, "confirm stop phone");
    await shot(phone, "stop-phone");
    await button(phone, "Confirm stop").tap();
    await until(async () => (await monitor()).report.phase === "stopped", "Interrupt was not confirmed");
    await desktop.getByText("The monitor stopped. The previous review is still available.").first().waitFor();
    // An actual turn/steer and one interrupt, both on the original Codex
    // turn. Starting a new turn with that text would fail this check.
    const turns = (key) =>
      trace()
        .map((r) => r[key])
        .filter(Boolean);
    assert.equal(turns("monitor").length, 1);
    assert.deepEqual(turns("steer"), turns("monitor"));
    assert.deepEqual(turns("interrupt"), turns("monitor"));
    assert.equal(
      (await snapshot()).assignments.find((a) => a.id === snap.assignments[0].id).report.phase,
      "completed"
    );
    if (process.env.WISP_PRE_TEAM_BIN) {
      const older = await daemon("older", { binary: process.env.WISP_PRE_TEAM_BIN });
      await pair(home, older);
      assert.equal((await home.work({ op: "describe" }, older.info.node_id)).agent_protocol, undefined);
      const count = (await snapshot()).assignments.length;
      await composer.fill("Check older host support.");
      await composer.press("Enter");
      await desktop.getByText("The older host needs an update to accept assignments.").first().waitFor();
      // The directory includes the paired studio's sessions too.
      const sessions = await older.call("sessions");
      assert(sessions.some((s) => s.session_id === root.session_id && s.owner_node === home.info.node_id));
      assert(!sessions.some((s) => s.owner_node === older.info.node_id));
      assert.equal((await snapshot()).assignments.length, count);
      console.log("Verified mixed-version refusal before dispatch");
    }
    // From a second task in the same explicit project, go directly to its
    // lead. No request, new agent, or task reparenting should result.
    const other = await home.create({
      title: "Menu colors",
      workspace: { path: menu },
      ...(gallery && { driver: "codex", initial_prompt: "Where should the focus ring go?" }),
    });
    await home.work({
      op: "save_task",
      session_id: other.session_id,
      task: { title: other.title, project: "Web", project_id: "web" },
    });
    const second = await page(home, 375, 812);
    await showTasks(second);
    await button(second, "Expand Web conversations").tap();
    await second.locator(".task-link").filter({ hasText: other.title }).first().tap();
    const ask = field(second, "Message agent");
    await ask.fill("@Kei");
    await second.getByRole("option", { name: /@Kei.*studio/ }).tap();
    await button(second, "Clear route").tap();
    await ask.fill("@Web");
    await second.getByRole("option", { name: /@Web.*Kei.*studio/ }).tap();
    assert.equal(await button(second, "Send as Menu colors").getAttribute("aria-pressed"), "true");
    await ask.fill("Which element gets focus after Escape?");
    await noOverflow(second);
    await shot(second, "address-phone");
    await button(second, "Send message").tap();
    await second.getByText("The menu trigger, if it still exists.", { exact: false }).first().waitFor();
    await capture("lead", other.title, true, async (p) => {
      await p
        .getByText(/the ring goes on the button/)
        .first()
        .waitFor();
      const input = field(p, "Message agent");
      await input.tap();
      await input.pressSequentially("@Web");
      await p.getByRole("option", { name: /@Web.*Kei.*studio/ }).waitFor();
      const draft = () => home.work({ op: "draft", scope: "agent", id: other.session_id });
      await until(async () => (await draft()).text === "@Web", "Lead draft did not sync");
      return async () => {
        await input.fill("");
        await until(async () => !(await draft()).text, "Lead draft did not clear");
      };
    });
    await button(second, "Overview").first().tap();
    await button(second, "Project lead · Kei · studio").tap();
    await button(second, "Open worker").first().waitFor();
    assert.equal((await snapshot()).assignments.length, 2);
    assert.notEqual(root.thread_id, other.thread_id);
    // One hop to a coordinator on builder, another back to studio. The
    // intermediate turn can finish before the answer comes back.
    await composer.fill("Coordinate a second accessibility review.");
    await composer.press("Enter");
    const summary = "High contrast is still unverified. The keyboard review is complete.";
    await until(
      async () => trace().some((r) => r.error) || (await desktop.getByText(summary).first().isVisible()),
      "The nested result did not reach the project lead",
      20000
    );
    assert(!trace().some((r) => r.error), JSON.stringify(trace()));
    const jobs = (await snapshot()).assignments;
    const parent = jobs.find((a) => a.role === "Accessibility review");
    const child = jobs.find((a) => a.role === "Contrast check");
    assert.equal(child.parent_id, parent.id);
    assert.equal(parent.report.phase, "blocked");
    assert.equal(child.report.phase, "blocked");
    await phone.setViewportSize({ width: 390, height: 844 });
    await button(phone, "Refresh assignments").tap();
    const nested = phone.locator('.assignment[data-nested="true"]').filter({ hasText: "Contrast check" });
    await nested.locator("summary").tap();
    await nested.getByText("Missing a high contrast test on Windows.").waitFor();
    await phone.locator(".assignment-list").scrollIntoViewIfNeeded();
    await audit(phone, "nested blocked assignment phone");
    await shot(phone, "nested-phone");
    await button(phone, "Show 1 earlier assignment").tap();
    await fold(phone, "Keyboard review").waitFor();
    assert.equal(await phone.locator(".assignment").count(), 4);
    await button(nested, "Contrast check · studio").tap();
    await phone.getByText("I found no recorded result for high contrast.").first().waitFor();
    await button(phone, "Open requester").first().tap();
    await phone.getByText("I passed the missing check back to the project lead.").first().waitFor();
    await phone.getByText("Wisp follow-up", { exact: true }).first().waitFor();
    assert.equal(await phone.getByText("Follow-up details", { exact: true }).count(), 1);
    await shot(phone, "follow-up-delivered-phone");
    await button(phone, "Open requester").first().tap();
    await phone.getByText(summary).first().waitFor();
    await noOverflow(phone);
    await shot(phone, "returned-phone");
    for (const mobile of [false, true]) {
      await capture("reviewers", title, mobile, async (p, use) => {
        await p.getByText(summary).first().waitFor();
        if (mobile) return;
        await use(button(p, "Overview").first());
        await use(fold(p, "Contrast check"));
        await p.locator(".assignment-list").evaluate((el) => el.scrollIntoView({ block: "center" }));
      });
    }

    // Keep two real checks open while choosing both on the phone. Finishing
    // one should not wake the agent. The second must yield exactly one turn.
    home.cli("access", "local", "--allow", "commands");
    const path = lab.repo(join(tmp, "studio/menu"), {
      "menu.txt": "Ready\n",
      "scripts/test": "until test -e .git/finish-Test; do sleep 0.1; done\ngrep -q Ready menu.txt\n",
      "scripts/build": "until test -e .git/finish-Build; do sleep 0.1; done\ncp menu.txt .git/menu.out\n",
    });
    const review = await home.create({
      title: "Verify the menu",
      workspace: { path },
      ...(gallery && { driver: "codex" }),
    });
    const ws = Object.values((await home.work({ op: "overview" })).checkouts).find((w) => w.path === path);
    const launch = (name) =>
      home.work({
        op: "check",
        checkout_id: ws.id,
        command: {
          action: "start",
          request_id: "hold-" + name,
          name,
          command: "sh scripts/" + name.toLowerCase(),
          inputs: [],
        },
      });
    const a = await launch("Test");
    const b = await launch("Build");
    const watch = async () =>
      (
        await home.work({
          op: "team",
          session_id: review.session_id,
          generation: review.generation,
          command: { action: "snapshot" },
        })
      ).watches[0];
    await button(phone, "Back to tasks").tap();
    await phone.locator(".task-link").filter({ hasText: review.title }).first().tap();
    await button(phone, "Overview").first().tap();
    await fold(phone, "Follow-ups").tap();
    await button(phone, "Add follow-up").tap();
    await field(phone, "Follow up when").selectOption("checks");
    const checks = phone.locator(".team-checks");
    await checks.getByRole("checkbox", { name: /Test ·/ }).tap();
    await checks.getByRole("checkbox", { name: /Build ·/ }).tap();
    await field(phone, "Follow-up instructions").fill("Report both results together.");
    await phone.setViewportSize({ width: 320, height: 650 });
    await audit(phone, "grouped checks phone");
    await phone.setViewportSize({ width: 390, height: 844 });
    await phone.locator(".team-follow-ups").evaluate((el) => el.scrollIntoView({ block: "start" }));
    await shot(phone, "grouped-checks-phone");
    await capture("followups", review.title, true, async (p, use) => {
      await use(button(p, "Overview").first());
      await use(fold(p, "Follow-ups"));
      await use(button(p, "Add follow-up"));
      await field(p, "Follow up when").selectOption("checks");
      for (const name of [/Test ·/, /Build ·/]) {
        await use(p.locator(".team-checks").getByRole("checkbox", { name }));
      }
      await field(p, "Follow-up instructions").fill("Report both results together.");
      await p.locator(".team-follow-ups").evaluate((el) => el.scrollIntoView({ block: "start" }));
    });
    await button(phone, "Set follow-up").tap();
    await button(phone, "Cancel follow-up").waitFor();
    assert.deepEqual((await watch()).request.condition.run_ids.sort(), [a.id, b.id].sort());
    fs.writeFileSync(join(path, ".git/finish-Test"), "");
    await until(async () => (await watch()).received === 1, "Did not record the first result");
    assert.equal((await watch()).wakes, 0);
    await button(phone, "Refresh follow-ups").tap();
    await phone
      .locator(".team-follow-ups")
      .getByText(/1 of 2 finished/)
      .first()
      .waitFor();
    fs.writeFileSync(join(path, ".git/finish-Build"), "");
    await until(
      async () => (await watch()).state === "completed",
      "The checks did not trigger the follow-up"
    );
    const completed = await watch();
    assert.equal(completed.wakes, 1);
    assert.equal(completed.last_reason.match(/passed/g)?.length, 2);
    assert.equal(fs.readFileSync(join(path, ".git/menu.out"), "utf8").trim(), "Ready");
    await button(phone, "Back to conversation").first().tap();
    await phone
      .getByText(/Checks finished · 2 of 2/)
      .first()
      .waitFor();
    await noOverflow(phone);
    await shot(phone, "checks-delivered-phone");
    await capture("followups", review.title, false, async (p, use) => {
      await p
        .getByText(/Both commands passed/)
        .first()
        .waitFor();
      await use(button(p, "Overview").first());
      await use(fold(p, "Follow-ups"));
      // The saved follow-up arrives before the checkout resolves its run IDs.
      await p
        .locator(".team-follow-ups article .w-muted")
        .filter({ hasText: /Build ·|Test ·/ })
        .waitFor();
      await p.locator(".checkout-row").getByText("Passed", { exact: true }).nth(1).waitFor();
      await p.locator(".team-follow-ups").evaluate((el) => el.scrollIntoView({ block: "center" }));
    });
    assert(!trace().some((r) => r.error), JSON.stringify(trace()));
  } finally {
    direct?.close();
  }
});
