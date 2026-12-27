// Two hosts and two driver fixtures, all tool calls through Wisp's stdio bridge.
const {
  showTasks,
  runLab,
  activate,
  assert,
  until,
  button,
  field,
  noOverflow,
  delay,
  fs,
  join,
} = require("./lab.cjs");
runLab("discussions", async ({ daemon, pair, tmp, bin, repo, git, write, page, shot }) => {
  fs.symlinkSync(process.execPath, join(bin, "node"));
  for (const driver of ["codex", "claude"]) {
    fs.copyFileSync(join(__dirname, "peer-agent.cjs"), join(bin, driver));
    fs.chmodSync(join(bin, driver), 0o755);
  }
  const folder = repo(join(tmp, "studio", "pricing"), { "renewal.ts": "const renewal = Math.ceil(total);\n" });
  const src = join(folder, "renewal.ts");
  write(src, "const amount = total * rate;\nconst renewal = Math.ceil(amount);\n");
  const env = {
    WISP_CODEX_BIN: join(bin, "codex"),
    WISP_CLAUDE_BIN: join(bin, "claude"),
    OPENAI_API_KEY: "local-fixture",
  };
  const studio = await daemon("studio", { env });
  const builder = await daemon("builder", { env });
  studio.cli("access", "local", "--allow", "commands");
  await pair(studio, builder);
  const lead = await studio.create({
    title: "Review rounding",
    driver: "claude",
    workspace: { path: folder },
    initial_prompt: "Review rounding on discounted renewals.",
  });
  const peer = await builder.create({
    title: "Invoice review",
    driver: "codex",
    thread_id: lead.thread_id,
    parent_session_id: lead.session_id,
  });
  const id = Object.values((await studio.work({ op: "overview" })).checkouts).find((w) => w.path === folder).id;
  const board = (command = { action: "list" }) => studio.work({ op: "discussion", checkout_id: id, command });
  const trace = () => (fs.existsSync(join(tmp, "trace")) ? fs.readFileSync(join(tmp, "trace"), "utf8") : "");
  try {
    await until(async () => (await board()).items.length === 1, "Missing agent-created review");
    let book = await board();
    assert.equal(book.items[0].anchor.snippet, "const renewal = Math.ceil(total);");
    const agentThread = book.items[0];
    const phone = await page(studio, 360, 780, "light", { serviceWorkers: "block" });
    await showTasks(phone);
    const region = (p) => p.getByRole("region", { name: "Changes", exact: true });
    const openReview = async (p) => {
      const choose = (target) => (p.viewportSize().width < 768 ? target.tap() : activate(target));
      await choose(p.locator(".task-link").filter({ hasText: lead.title }).first());
      await choose(button(p, "Changes").first());
      await choose(button(region(p), "Review renewal.ts").first());
    };
    await openReview(phone);
    const tap = (name) => button(region(phone), name).first().tap();
    await region(phone)
      .getByText(/legacy invoices/)
      .waitFor();
    await tap("Comment on new line 2");
    await field(phone, "Range start").fill("1");
    await field(phone, "Line comment").fill("Should we round the discounted amount up?");
    await tap("Add note");
    await tap("Notes · 1");
    await field(phone, "Receiving agent").selectOption(peer.session_id);
    let lost = 0;
    await phone.route("**/api/work", async (route) => {
      const op = route.request().postDataJSON()?.action;
      if (op?.op === "discussion" && op.command.action === "start") {
        lost++;
        await route.fetch();
        return route.abort("failed");
      }
      return route.continue();
    });
    await tap("Discuss with Invoice review");
    await region(phone)
      .getByText(/Round once after/)
      .waitFor();
    assert.equal(lost, 1);
    await noOverflow(phone);
    await shot(phone, "line-review-phone");
    if (process.env.WISP_GALLERY) {
      for (const theme of ["light", "dark"]) {
        for (const m of [true, false]) {
          const view = await page(studio, m ? 390 : 1440, m ? 844 : 912, theme, {
            deviceScaleFactor: m ? 2 : 1.5,
          });
          await showTasks(view);
          await openReview(view);
          await activate(
            view
              .locator(".inline-discussion")
              .filter({ hasText: /Invoice review/ })
              .first()
          );
          await region(view)
            .getByText(/Round once after/)
            .waitFor();
          await view.evaluate(() => document.fonts.ready);
          await noOverflow(view);
          await shot(view, (m ? "review-phone-" : "review-") + theme);
          await view.close();
        }
      }
    }
    book = await board();
    assert.equal(book.items.length, 2);
    const t = book.items[1];
    assert.equal(t.anchor.snippet, fs.readFileSync(src, "utf8").trimEnd());
    assert.equal(t.entries[1].session_id, peer.session_id);
    assert.equal(t.origin.head, git(folder, "rev-parse", "HEAD").trim());
    assert(t.origin.working_revision);
    await assert.rejects(
      board({ action: "update", request_id: "old_edit", thread_id: t.id, expected: 1, body: "race" }),
      /new replies/i
    );
    await field(phone, "Reply in thread").fill("Close when ready.");
    await phone.setViewportSize({ width: 320, height: 355 });
    await delay(240);
    const reply = await field(phone, "Reply in thread").boundingBox();
    assert(reply.y > 0 && reply.y + reply.height <= 355, "Reply covered by keyboard");
    const body = await phone.locator(".discussion-board .w-work-body").boundingBox();
    const send = await button(region(phone), "Reply & ask").boundingBox();
    assert(
      reply.y >= body.y && send.y + send.height <= body.y + body.height,
      "Reply field and submit button should fit above the keyboard"
    );
    await noOverflow(phone);
    await shot(phone, "discussion-keyboard");
    await tap("Reply & ask");
    await button(phone, "Reopen").waitFor();
    await phone.setViewportSize({ width: 360, height: 780 });
    await tap("Reopen");
    await button(phone, "Resolve").waitFor();
    await tap("Back to review");
    await phone.locator(".inline-discussion").filter({ hasText: "Reopened" }).waitFor();
    await shot(phone, "inline-phone");
    const desk = await page(studio, 1440, 920, "dark");
    await openReview(desk);
    await activate(desk.locator(".inline-discussion").filter({ hasText: "Reopened" }));
    await region(desk)
      .getByText(/Round once after/)
      .waitFor();
    await noOverflow(desk);
    await shot(desk, "line-review-desktop");
    await field(desk, "Reply in thread").fill("Do we have coverage?");
    await phone.locator(".inline-discussion").filter({ hasText: "Reopened" }).tap();
    await field(phone, "Reply in thread").fill("Look at the test too.");
    await phone.locator(".thread-reply input[type=checkbox]").tap();
    await tap("Post reply");
    await activate(button(desk, "Refresh discussions"));
    await button(desk, "I’ve read them").waitFor();
    assert.equal(await field(desk, "Reply in thread").inputValue(), "Do we have coverage?");
    await activate(button(desk, "I’ve read them"));
    await activate(button(desk, "Resolve"));
    await button(desk, "Reopen").waitFor();
    await phone.reload();
    write(src, "// Apply the customer discount\n" + t.anchor.snippet + "\n");
    await desk.reload();
    const moved = desk
      .locator(".inline-discussion")
      .filter({ hasText: "Earlier revision" })
      .filter({ hasText: "Look at the test too" })
      .first();
    await moved.waitFor();
    assert.match(await moved.locator("..").locator("..").innerText(), /Math.ceil\(amount\)/);
    await shot(desk, "moved-range");
    await activate(moved);
    await activate(desk.locator(".thread-revision summary"));
    await desk.getByText("Exact match in the current file · 2–3").waitFor();
    write(src, "const renewal = Math.round(total * rate);\n");
    await assert.rejects(
      board({
        action: "start",
        agent: peer.session_id,
        node: peer.owner_node || builder.info.node_id,
        request_id: "stale",
        scope: "working",
        notes: [{ ...t.anchor, note: "Stale", snippet: "tampered" }],
      }),
      /changed/i
    );
    await desk.reload();
    await activate(button(desk, "Discussions · 2").first());
    await activate(desk.locator(".thread-row").filter({ hasText: "discounted amount" }).first());
    await desk.getByText("Earlier revision · Showing the original lines").waitFor();
    git(folder, "add", "renewal.ts");
    git(folder, "commit", "-qm", "Round after discount");
    const head = git(folder, "rev-parse", "HEAD").trim();
    await desk.reload();
    await activate(button(desk, "Discussions · 2").first());
    await activate(desk.locator(".thread-row").filter({ hasText: "discounted amount" }).first());
    const revision = desk.locator(".thread-revision");
    await activate(revision.locator("summary"));
    await revision.getByText(/Math.round\(total \* rate\)/).waitFor();
    assert((await revision.innerText()).includes(head.slice(0, 10)));
    assert((await revision.innerText()).includes(t.origin.head.slice(0, 10)));
    await activate(button(revision, "Run check"));
    await field(desk, "Check command").fill("grep -F 'Math.round(total * rate)' renewal.ts");
    await activate(button(desk, "Run on studio"));
    await desk.locator(".check-details").getByText("Passed", { exact: true }).waitFor({ timeout: 12000 });
    await activate(button(desk, "Back to checks"));
    await activate(button(desk, "Back to discussion"));
    await button(desk, "Reopen").waitFor();
    await activate(revision.locator("summary"));
    await revision.getByText("Passed", { exact: true }).waitFor();
    await noOverflow(desk);
    await shot(desk, "resolved-after-commit");
    await phone.reload();
    await tap("Discussions · 2");
    await phone.locator(".thread-row").filter({ hasText: "discounted amount" }).first().tap();
    const reread = phone.locator(".thread-revision");
    await reread.locator("summary").tap();
    await reread.getByText("Passed", { exact: true }).waitFor();
    await reread.getByText(/Math.round\(total \* rate\)/).waitFor();
    await noOverflow(phone);
    await shot(phone, "resolved-after-commit-phone");
    await reread.locator(".run-row").first().tap();
    await phone.locator(".check-details").getByText("Passed", { exact: true }).waitFor();
    await tap("Back to checks");
    await tap("Back to discussion");
    await phone.getByText("Resolved this discussion").last().waitFor();
    assert.equal((await board()).items.length, 2);
    assert.equal((await board()).items[0].id, agentThread.id);
    assert(!trace().includes("error"));
    console.log(
      "Two-way local and cross-host line discussion, isolation, lost response, stale revisions, concurrent comments and recovery verified"
    );
  } catch (err) {
    console.error(trace().slice(-1300));
    throw err;
  }
});
