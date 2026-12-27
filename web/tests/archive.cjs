// Search a long pre-existing history without a live model. Only the synthetic
// source events are seeded. Let the real host build and page its own index.
const { DatabaseSync } = require("node:sqlite");
const { showTasks, runLab, activate, assert, button, field, join, noOverflow } = require("./lab.cjs");

runLab("archive", async ({ daemon, page, shot }) => {
  const host = await daemon("archive");
  for (let i = 0; i < 24; i++) await host.create({ title: "Invoice batch " + (i + 1), workspace: { path: "" } });
  await host.stop();
  const db = new DatabaseSync(join(host.home, "db"));
  const phrase = "defer retries until midnight";
  let count = 0;
  let expected;
  try {
    db.exec("BEGIN");
    const sessions = db.prepare("SELECT * FROM sessions ORDER BY title").all();
    assert.equal(sessions.length, 24);
    const insert = db.prepare(
      "INSERT INTO events(session_id,seq,generation,thread_id,timestamp_ms,event_type,payload_json) VALUES(?,?,?,?,?,?,?)"
    );
    const update = db.prepare("UPDATE sessions SET last_seq=?, updated_at_ms=? WHERE session_id=?");
    let stamp = Date.now() - 86400000;
    for (const [index, s] of sessions.entries()) {
      let seq = s.last_seq;
      function append(kind) {
        insert.run(s.session_id, ++seq, s.generation, s.thread_id, ++stamp, kind.type, JSON.stringify(kind));
        count++;
      }
      for (let n = 1; n <= 256; n++) {
        const turn_id = "turn-" + n;
        append({
          type: "prompt_accepted",
          source: { node: host.info.node_id, label: "operator" },
          text: "Check the renewal policy on invoice " + n + ".",
          mode: "follow_up",
        });
        const marker = index === 4 && n === 107;
        if (marker) expected = { session_id: s.session_id, seq: seq + 1 };
        const response = marker
          ? [
              "I checked the renewal schedule on invoice " + n + ".",
              "## Existing retries",
              ...Array.from(
                { length: 12 },
                (_, i) => "- Account " + (i + 1) + " kept its renewal date after retry " + ((i % 3) + 1) + "."
              ),
              "## Decision",
              "The job runner was using the server’s local time. An invoice could appear twice when a customer changed time zones.",
              "For past-due accounts, **" + phrase + "** in the customer’s time zone.",
              "The payment date must stay a calendar date. The receipt should include the original price.",
            ].join("\n\n")
          : "I checked the schedule on invoice " +
            n +
            ". For past-due accounts, keep the existing retry window. The payment date must stay a calendar date and the receipt should include the original price.";
        for (const text of response.match(/[\s\S]{1,12}/g))
          append({ type: "message_delta", channel: "assistant", turn_id, text });
        append({ type: "turn_completed", turn_id, stop_reason: "end_turn" });
      }
      update.run(seq, stamp, s.session_id);
    }
    db.exec("COMMIT");
  } finally {
    db.close();
  }
  const boot = await daemon("archive");
  const lookup = (query, before) => boot.work({ op: "search_messages", query, before });
  const match = (row) => {
    assert.equal(row.session_id, expected.session_id);
    assert.equal(row.seq, expected.seq);
    assert(row.excerpt.includes(phrase));
  };
  const start = performance.now();
  const cold = await lookup(phrase);
  const coldMs = Math.round(performance.now() - start);
  assert.equal(cold.items.length, 1);
  match(cold.items[0]);
  const warm = [];
  for (let i = 0; i < 7; i++) {
    const t = performance.now();
    const result = await lookup(phrase);
    warm.push(Math.round((performance.now() - t) * 10) / 10);
    match(result.items[0]);
  }
  const commonStart = performance.now();
  const first = await lookup("calendar date");
  const second = await lookup("calendar date", first.before);
  const twoPagesMs = Math.round(performance.now() - commonStart);
  assert.equal(first.items.length, 30);
  assert.equal(second.items.length, 30);
  assert.equal(new Set([...first.items, ...second.items].map((m) => m.session_id + ":" + m.seq)).size, 60);
  await boot.stop();
  const restarted = await daemon("archive");
  for (const width of [320, 1366]) {
    const p = await page(restarted, width, width === 320 ? 668 : 860, width === 320 ? "light" : "dark");
    await showTasks(p);
    const choose = (loc) => (width < 400 ? loc.tap() : activate(loc));
    await field(p, "Search tasks").fill(phrase);
    await choose(button(p, "Search messages"));
    await choose(p.locator("[data-search-hit]"));
    await p.locator(".current-match").filter({ hasText: phrase }).waitFor();
    await p.waitForURL(new RegExp(expected.session_id));
    await p.waitForFunction((phrase) => {
      const marks = CSS.highlights?.get("wisp-phrase");
      const range = marks && Array.from(marks)[0];
      const hit = range?.getBoundingClientRect();
      const region = document.querySelector('[aria-label="Conversation"][role="region"]').getBoundingClientRect();
      return range?.toString() === phrase && hit.top >= region.top && hit.bottom <= region.bottom;
    }, phrase);
    await noOverflow(p);
    await shot(p, "history-" + width);
    await choose(button(p, "Results"));
    assert.equal(await field(p, "Message text").inputValue(), phrase);
    assert(!(await p.evaluate(() => CSS.highlights.has("wisp-phrase"))));
    await p.close();
  }
  console.log(
    JSON.stringify({ sessions: 24, turns: 24 * 256, seededEvents: count, coldMs, warmMs: warm, twoPagesMs })
  );
});
