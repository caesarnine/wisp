const { showTasks, runLab, assert, until, button, field, noOverflow, delay, fs, join } = require("./lab.cjs");

// Use the real app against a loopback daemon. Only the old event response
// and stream of assistant deltas are synthetic, so the fixture is repeatable.
runLab("reading", async ({ daemon, page, shot }) => {
  const host = await daemon("studio");
  const lead = await host.create({ title: "Check subscription invoices", workspace: { path: "" } });
  await host.create({
    title: "Review migrations",
    parent_session_id: lead.session_id,
    thread_id: lead.thread_id,
    workspace: { path: "" },
  });
  const history = [];
  const event = (kind) => {
    const e = {
      kind,
      session_id: lead.session_id,
      generation: 1,
      thread_id: lead.thread_id,
      seq: history.length + 1,
      timestamp_ms: Date.now() - 45e5 + history.length * 80,
    };
    history.push(e);
    return e;
  };
  const prompt = (text) =>
    event({
      type: "prompt_accepted",
      source: { node: "studio", label: "operator" },
      text,
      mode: "follow_up",
      attachments: [],
    });
  const stream = (text) => event({ type: "message_delta", channel: "assistant", text });
  for (let i = 1; i <= 480; i++) {
    prompt("Check invoice " + i + " for API and frontend parity");
    const response =
      "**Result " +
      i +
      "**\n\nI checked the pricing rules and the renewal date. The API returns a monthly total of $30.00.\n\n| Plan | Amount |\n| --- | --- |\n| Pro | $30.00 |\n\nThe next invoice is ready to review.";
    for (const part of response.match(/[\s\S]{1,13}/g)) stream(part);
    event({ type: "turn_completed", stop_reason: "end_turn" });
  }
  const base = history.length;
  const stats = [];
  for (const [width, height] of [
    [390, 844],
    [1366, 768],
    [320, 620],
  ]) {
    history.length = base;
    const p = await page(host, width, height, width === 1366 ? "light" : "dark", { serviceWorkers: "block" });
    await showTasks(p);
    let socket;
    await p.routeWebSocket(/\/ws$/, (ws) => {
      socket = ws;
      ws.connectToServer();
    });
    await p.route("**/api/sessions/" + lead.session_id + "/events?*", (r) => {
      const after = +new URL(r.request().url()).searchParams.get("after_seq");
      return r.fulfill({ json: history.slice(after) });
    });
    // The synthetic event log has two pages of searchable messages.
    // Inspect a result in the current conversation and return to both places.
    let queries = 0;
    await p.route("**/api/work", (r) => {
      const op = r.request().postDataJSON()?.action;
      if (op?.op !== "search_messages") return r.continue();
      queries++;
      const sample = history
        .filter((e) => e.kind.type === "prompt_accepted")
        .slice(0, 60)
        .reverse();
      const offset = op.before ? 30 : 0;
      return r.fulfill({
        json: {
          items: sample.slice(offset, offset + 30).map((e) => ({
            at_ms: e.timestamp_ms,
            seq: e.seq,
            session_id: lead.session_id,
            role: "user",
            excerpt: e.kind.text,
          })),
          ...(offset ? {} : { before: [sample[29].timestamp_ms, 30] }),
        },
      });
    });
    await p.reload();
    await until(() => socket);
    const start = Date.now();
    await p.locator(".task-link").filter({ hasText: lead.title }).first().click();
    const region = p.getByRole("region", { name: "Conversation" });
    await region.getByText("Result 480", { exact: true }).waitFor();
    const openMs = Date.now() - start;
    assert((await region.locator("[data-event]").count()) <= 80);
    const resize = () => region.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
    await until(async () => (await resize()) <= 1);
    const place = () =>
      region.evaluate((el) => {
        const top = el.getBoundingClientRect().top;
        const first = Array.from(el.querySelectorAll("[data-event]")).find(
          (e) => e.getBoundingClientRect().bottom > top
        );
        return [first.dataset.event, Math.round(first.getBoundingClientRect().top - top)];
      });
    await region.evaluate((el) => (el.scrollTop = 2400));
    await button(p, "Jump to latest").waitFor();
    const before = await place();
    await p.evaluate(() => {
      window.timings = [];
      window.stopped = false;
      const measure = (t) => {
        window.timings.push(t);
        if (!window.stopped) requestAnimationFrame(measure);
      };
      requestAnimationFrame(measure);
    });
    const transfer = (e) => socket.send(JSON.stringify({ type: "event", event: e }));
    transfer(prompt("Review the final change"));
    for (let n = 0; n < 180; n++) {
      transfer(stream("chunk " + n + " "));
      if (n % 3 === 0) await delay(15);
    }
    transfer(stream("received all chunks"));
    await delay(300);
    const frames = await p.evaluate(() => {
      window.stopped = true;
      return window.timings;
    });
    const maxFrame = Math.round(Math.max(...frames.slice(1).map((t, i) => t - frames[i])));
    assert.deepEqual(await place(), before, "stream moved the reader");
    const jump = Date.now();
    await button(p, "Jump to latest").click();
    // Make the assertion before navigation. A replayed events response on
    // switch or reload would otherwise hide gaps in the live stream.
    const final = region.getByText(/received all chunks/);
    await final.waitFor();
    const jumpMs = Date.now() - jump;
    const streamed = await final.innerText();
    assert.deepEqual(
      [...streamed.matchAll(/chunk (\d+) /g)].map((m) => +m[1]),
      Array.from({ length: 180 }, (_, n) => n)
    );
    await region.evaluate((el, [id, y]) => {
      const row = [...el.querySelectorAll("[data-event]")].find((n) => n.dataset.event === id);
      el.scrollTop += row.getBoundingClientRect().top - el.getBoundingClientRect().top - y;
    }, before);
    await button(p, "Jump to latest").waitFor();
    await until(async () => (await place())[0] === before[0]);
    for (const name of ["Review migrations", "Planning"]) {
      if (width < 768) {
        await button(p, "Switch agent").click();
        await p.locator("dialog .w-work-row strong").filter({ hasText: name }).first().click();
      } else await p.locator(".w-agents button").filter({ hasText: name }).first().click();
    }
    await until(async () => (await place())[0] === before[0], "switch lost place");
    assert.deepEqual(await place(), before);
    await p.reload();
    await until(async () => (await place())[0] === before[0], "refresh lost place");
    assert.deepEqual(await place(), before);
    await p.keyboard.press("Control+Shift+f");
    await field(p, "Message text").fill("Check invoice");
    await button(p, "More messages").click();
    await p.locator("[data-search-hit]").filter({ hasText: "Check invoice 10 for" }).first().click();
    await region.locator(".current-match").filter({ hasText: "Check invoice 10 for" }).waitFor();
    await button(p, "Results").click();
    await p.locator("[data-search-hit]:focus").filter({ hasText: "Check invoice 10 for" }).waitFor();
    await p.keyboard.press("Escape");
    await until(async () => (await place())[0] === before[0], "Opening a search result lost the reader's place");
    assert.deepEqual(await place(), before);
    assert.equal(queries, 2, "Reopening loaded search results triggered another request");
    if (width < 768) {
      await button(p, "More options").tap();
      await button(p, "Find in conversation").tap();
    } else await p.keyboard.press("Control+f");
    const search = field(p, "Find in conversation");
    await search.fill("Result 47");
    await search.press("Enter");
    await region.locator(".current-match").filter({ hasText: "Result 47" }).waitFor();
    await shot(p, "find-" + width);
    await button(p, "Next match").click();
    await region.locator(".current-match").filter({ hasText: "Result 470" }).waitFor();
    await button(p, "Close search").click();
    await button(p, "Jump to latest").click();
    await region.getByText(/received all chunks/).waitFor();
    await until(async () => (await resize()) <= 1);
    await noOverflow(p);
    const heap = await p.evaluate(() => Math.round(performance.memory.usedJSHeapSize / 1048576));
    stats.push({
      width,
      openMs,
      events: base,
      jumpMs,
      frames: frames.length,
      streamMs: Math.round(frames.at(-1) - frames[0]),
      maxFrameMs: maxFrame,
      usedHeapMiB: heap,
    });
    await p.close();
  }
  console.log(JSON.stringify(stats));
  if (process.env.WISP_SHOTS)
    fs.writeFileSync(join(process.env.WISP_SHOTS, "stream.json"), JSON.stringify(stats, null, 2));
});
