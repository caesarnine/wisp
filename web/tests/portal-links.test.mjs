// Run with node --test web/tests/portal-links.test.mjs on Node 22.18+.
import test from "node:test";
import assert from "node:assert/strict";
import { compactInvitations } from "../src/portals/links.ts";

const user = (text) => ({ kind: "user", text });
const reply = (text) => ({ kind: "assistant", text });
const link = "[Open checkout](wisp://portal/checkout/logs)";
const first = reply(link + "\n\nChecking the live quote.");
const last = reply("[View app and logs](wisp://portal/checkout/logs)\n\nThe quote is ready.");

test("progress, a suggested answer and the result share one invitation", () => {
  const question = { ...reply("Ask staging?\n- Yes\n- No"), suggestions: ["Yes", "No"] };
  const items = [user("Check prices"), question, first, { kind: "tool" }, user("Yes"), last];
  const visible = compactInvitations(items);
  assert.equal(visible[2].text, "Checking the live quote.");
  assert.equal(visible.at(-1), last);
  assert.equal(items[2].text, link + "\n\nChecking the live quote.");
  assert.equal(visible[1], question);
});

test("preserve history on a new request, including a typed response", () => {
  const items = [first, user("Show that again"), last];
  assert.deepEqual(compactInvitations(items), items);
});

test("keep the text after a repeating invitation at the start of a sentence", () => {
  const progress = reply(link + ". The Mac logged $120 for four guests.");
  assert.deepEqual(compactInvitations([progress, last]), [
    reply("The Mac logged $120 for four guests."),
    last,
  ]);
  const inline = reply(link + " for a detailed price breakdown.");
  assert.deepEqual(compactInvitations([inline, last]), [inline, last]);
});

test("never fold different targets, code examples, inline prose or link-only messages", () => {
  for (const text of [
    "Try " + link + " on another device.",
    "    " + link + "\n\nCode sample",
    "```md\n" + link + "\n\nSample\n```",
    link,
    "[Open app](wisp://portal/checkout)\n\nNo logs",
    "[Open app](wisp://portal/other/logs)\n\nAnother app",
    "[Open logs](wisp://terminal/checkout)\n\nTerminal",
    "[Open app](https://example.org)\n\nExternal link",
  ]) {
    const items = [reply(text), last];
    assert.deepEqual(compactInvitations(items), items);
  }
});
