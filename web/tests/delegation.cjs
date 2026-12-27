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
runLab("delegation", async ({ daemon, pair, tmp, repo, git, write, page, shot }) => {
  const src = repo(join(tmp, "studio", "api"), { "tax.ts": "const rate = 10;\n" });
  const base = join(tmp, "builder", "api");
  git(tmp, "clone", "-q", src, base);
  write(join(src, "tax.ts"), "const rate = 12;\n");
  git(src, "add", "tax.ts");
  write(join(src, "tax.ts"), "const rate = 14;\n");
  write(join(src, "rates.md"), "Pending approval\n");
  const studio = await daemon("studio"),
    builder = await daemon("builder");
  await pair(studio, builder);
  const s = await studio.create({ title: "Tax calculation", workspace: { path: src } });
  const t = await builder.create({
    title: "Pricing tests",
    workspace: { path: base },
    thread_id: s.thread_id,
    parent_session_id: s.session_id,
  });
  const draft = () => studio.work({ op: "draft", scope: "agent", id: s.session_id });
  const events = (host, session) => host.call("sessions/" + session.session_id + "/events?after_seq=0");
  const outgoing = async () => (await events(studio, s)).filter((e) => e.kind.type === "envelope_sent");
  const task = (p) => p.locator(".task-link").filter({ hasText: s.title }).first();
  const phone = await page(studio, 375, 812, "light", { serviceWorkers: "block" });
  await showTasks(phone);
  // Open the inbox before the lazy team controls above it arrive.
  let releaseTeam;
  const ready = new Promise((resolve) => (releaseTeam = resolve));
  await phone.route("**/assets/Team-*.js", async (route) => {
    await ready;
    await route.fallback();
  });
  await task(phone).tap();
  await button(phone, "Overview").first().tap();
  await phone.locator(".inbox-settings summary").tap();
  const visible = async () => {
    const bounds = await phone.locator(".inbox-settings[open]").boundingBox();
    const panel = await phone.locator(".w-task-panel").boundingBox();
    return (
      bounds && panel && bounds.y >= panel.y - 1 && bounds.y + bounds.height <= panel.y + panel.height + 1
    );
  };
  try {
    await until(visible, "Inbox permissions stayed below the viewport");
  } finally {
    releaseTeam();
  }
  await phone.locator(".team-tools summary").first().waitFor();
  await until(visible, "Loading the team hid the inbox permissions");
  await field(phone, "Replies only").tap();
  await until(async () => (await studio.work({ op: "overview" })).restricted_inboxes.includes(s.session_id));
  await phone.locator(".inbox-settings summary").getByText("Replies only").waitFor();
  await shot(phone, "inbox-phone");
  const reply = (body, opts) =>
    builder.call("envelopes", { from_session_id: t.session_id, to_session_id: s.session_id, body, ...opts });
  await assert.rejects(reply("Unsolicited request"), /only accepts replies/);
  await button(phone, "Back to conversation").first().tap();
  const composer = field(phone, "Message agent");
  await composer.fill("@Pricing");
  await phone.getByRole("option", { name: /@builder \/ Pricing tests/ }).tap();
  await button(phone, "Send as Tax calculation").tap();
  await field(phone, "Include changes").tap();
  await phone.getByText(/One text reply is allowed within 24 hours/).waitFor();
  await composer.fill("Check these rates on the builder.");
  await until(
    async () => (await draft()).address?.patch && (await draft()).text === "Check these rates on the builder."
  );
  const desk = await page(studio, 1340, 816, "dark");
  await activate(task(desk));
  await until(async () => await field(desk, "Include changes").isChecked());
  assert.equal(await field(desk, "Message agent").inputValue(), "Check these rates on the builder.");
  await activate(button(desk, "Review message and changes"));
  await desk.getByText("Partly staged", { exact: true }).waitFor();
  await noOverflow(desk);
  await shot(desk, "share-desktop");
  await activate(button(desk, "Cancel sharing"));
  assert.equal((await outgoing()).length, 0);
  await button(phone, "Review message and changes").tap();
  await phone.getByText("rates.md", { exact: true }).waitFor();
  await noOverflow(phone);
  await shot(phone, "share-phone");
  write(join(src, "unreviewed.md"), "This must not be sent.\n");
  await button(phone, "Send message & changes").tap();
  await phone.getByText(/patch changed/i).waitFor();
  assert.equal((await outgoing()).length, 0);
  fs.unlinkSync(join(src, "unreviewed.md"));
  await button(phone, "Review message and changes").tap();
  let posts = 0;
  let submitted;
  await phone.route("**/api/work", async (route) => {
    const op = route.request().postDataJSON()?.action;
    if (op?.op === "contact" && op.message) {
      posts++;
      submitted = op;
      await route.fetch();
      return route.abort("failed");
    }
    return route.continue();
  });
  await button(phone, "Send message & changes").tap();
  await button(phone, "Check status").waitFor();
  const accepted = await draft();
  assert(
    !accepted.text && !accepted.address,
    "Shared draft must clear even when the sending phone lost the receipt"
  );
  // Two independent operators may open the same draft. Retrying that exact
  // version through the other Wisp host must return the original receipt.
  const duplicate = await builder.work(submitted, studio.info.node_id);
  assert.equal(duplicate.status, "acked");
  assert.equal(duplicate.msg_id, (await outgoing())[0].kind.envelope.msg_id);
  await button(phone, "Check status").tap();
  await until(async () => !(await draft()).text, "draft never cleared");
  assert.equal(posts, 1);
  const sent = await outgoing();
  assert.equal(sent.length, 1);
  const id = sent[0].kind.envelope.msg_id;
  const inspect = () => builder.work({ op: "exchange", session_id: t.session_id, msg_id: id });
  const received = await until(async () => (await inspect()).delivery?.workspace?.path);
  assert.notEqual(received, base);
  assert.equal(git(received, "show", ":tax.ts").trim(), "const rate = 12;");
  assert.equal(fs.readFileSync(join(received, "tax.ts"), "utf8").trim(), "const rate = 14;");
  assert.equal(git(base, "status", "--porcelain"), "");
  const opts = { correlation_id: id };
  await assert.rejects(reply("Interrupt", { ...opts, priority: "interrupt" }), /only accepts a single text reply/);
  await reply("Looked at the rounding.", opts);
  await assert.rejects(reply("A second answer", opts), /already received/);
  await studio.work({
    op: "inbox_policy",
    session_id: s.session_id,
    generation: s.generation,
    expected: true,
    replies_only: false,
  });
  await delay(2600);
  const inbox = (await events(studio, s)).filter((e) => e.kind.type === "envelope_received");
  assert.deepEqual(
    inbox.map((e) => e.kind.envelope.body),
    ["Looked at the rounding."]
  );
  // In an open inbox a reviewer may send a patch back. Its evidence is
  // scoped to that reply, not to the initial patch in the other direction.
  write(join(base, "calculation.md"), "Round at invoice time.\n");
  await reply("Here is a note for the commit.", { ...opts, attach_workspace: true });
  const patchReply = await until(async () =>
    (await events(studio, s)).find((e) => e.kind.type === "envelope_received" && e.kind.envelope.workspace_ref)
  );
  const replyId = patchReply.kind.envelope.msg_id;
  const readReply = () => studio.work({ op: "exchange", session_id: s.session_id, msg_id: replyId });
  const copied = await until(async () => (await readReply()).delivery?.workspace?.path);
  assert.notEqual(copied, received);
  assert.equal(fs.readFileSync(join(copied, "calculation.md"), "utf8"), "Round at invoice time.\n");
  const result = await readReply();
  assert.equal(result.question.envelope.msg_id, replyId);
  assert.equal(result.parent.envelope.msg_id, id);
  assert.equal((await inspect()).delivery.workspace.path, received);
  await activate(button(desk, "Patch & checks").first());
  const exchange = desk.getByRole("dialog", { name: "Agent exchange" });
  await exchange.getByText("Received on builder").waitFor();
  await activate(button(exchange, "Patch & checks"));
  await exchange.getByText("Received on studio").waitFor();
  await activate(exchange.locator(".exchange-parent"));
  await exchange.getByText("Received on builder").waitFor();
  await noOverflow(desk);
  console.log(
    "Replies-only host policy, explicit per-message file review, content guard, stage preservation, cross-device drafts and lost receipt verified"
  );
});
