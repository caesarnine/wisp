// Pair two real, isolated hosts. Account for subscriptions and read RPCs,
// without ever recording tickets, client keys, terminal data or prompt text.
const { showTasks, runLab, assert, until, button, field, noOverflow, delay } = require("./lab.cjs");
const { startDirect } = require("./direct-server.cjs");

runLab("reconnect", async (lab) => {
  const { url, relay, close } = await startDirect(lab);
  try {
    const host = await lab.daemon("studio", { relay });
    const other = await lab.daemon("builder", { relay });
    const s = await host.create({ title: "Review subscriptions", workspace: { path: "" } });
    const t = await other.create({ title: "Check API responses", workspace: { path: "" } });
    let p;
    for (const h of [host, other]) {
      const ticket = await h.call("pair/web", { role: "client", web_app_url: url });
      if (!p) p = await lab.page({ url: ticket.pair_url }, 375, 810);
      else await p.goto(ticket.pair_url);
      const consent = button(p, "Connect to @" + h.info.node_name);
      await consent.tap({ timeout: 15000 });
      await consent.waitFor({ state: "hidden" });
    }
    await p.locator(".pair-gate").waitFor({ state: "detached", timeout: 15000 });
    await p.addInitScript(() => {
      window.activity = [];
      const send = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function (arg, ...rest) {
        const type = arg.op === "callRpc" ? JSON.parse(arg.reqJson).type : arg.op;
        window.activity.push(type);
        return send.call(this, arg, ...rest);
      };
    });
    await p.reload();
    p.setDefaultTimeout(17000);
    const chat = field(p, "Message agent");
    const enter = async (session) => {
      await p.locator(".task-link").filter({ hasText: session.title }).first().tap();
      await chat.waitFor();
    };
    await showTasks(p);
    await enter(s);
    await chat.fill("Preserve the amount in cents.");
    const draft = (h, session) => h.work({ op: "draft", scope: "agent", id: session.session_id });
    await until(async () => (await draft(host, s)).text === "Preserve the amount in cents.");
    const cdp = await p.context().newCDPSession(p);
    for (let i = 0; i < 3; i++) {
      await cdp.send("Page.setWebLifecycleState", { state: "frozen" });
      await delay(250);
      await cdp.send("Page.setWebLifecycleState", { state: "active" });
      await delay(350);
    }
    // Headless Chromium may freeze an active page without sending a
    // visibilitychange. Exercise an explicit foreground signal as well.
    await p.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await until(() => p.evaluate(() => window.activity.includes("activity")));
    const operations = await p.evaluate(() => window.activity);
    assert(!operations.includes("resetConnections"), "A normal wake should not tear down all links");
    assert(!operations.includes("list_sessions"), "Node status already supplies the directory");
    await host.stop();
    const offline = p.getByText(/Reconnecting to studio/);
    await offline.waitFor({ timeout: 31000 });
    assert(p.url().includes(s.session_id));
    assert.equal(await chat.inputValue(), "Preserve the amount in cents.");
    await chat.fill("Phone edits while offline");
    assert(await button(p, "Send message").isDisabled());
    await lab.shot(p, "offline-studio");
    await button(p, "Back to tasks").tap();
    await enter(t);
    await chat.fill("Use the frontend test schema.");
    await until(async () => (await draft(other, t)).text === "Use the frontend test schema.");
    assert.equal(await offline.count(), 0);
    await button(p, "Back to tasks").tap();
    await enter(s);
    await offline.waitFor();
    assert.equal(await chat.inputValue(), "Phone edits while offline");
    await noOverflow(p);
    const replacement = await lab.daemon("studio", { relay });
    assert.equal(replacement.info.node_id, host.info.node_id);
    await offline.waitFor({ state: "hidden", timeout: 45000 });
    await until(
      async () => (await draft(replacement, s)).text === "Phone edits while offline",
      "Draft did not sync to the restarted daemon",
      23000
    );
    assert.equal(await chat.inputValue(), "Phone edits while offline");
    assert.equal(
      (await replacement.call("sessions/" + s.session_id + "/events?after_seq=0")).filter(
        (e) => e.kind.type === "prompt_accepted"
      ).length,
      0
    );
    assert.equal((await draft(other, t)).text, "Use the frontend test schema.");
    await lab.shot(p, "both-online");
    console.log(
      "Three Chromium lifecycle freezes, one host stopped, other host available, both drafts preserved, no automatic prompt sends. Status reads on load and wake · " +
        operations.filter((t) => t === "node_status").length
    );
  } finally {
    close();
  }
});
