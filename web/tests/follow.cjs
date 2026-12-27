// A growing composer can shorten the transcript by 100+ pixels. Follow
// the live edge through the inverse resize at send time, without pulling a
// reader away from older messages.
const { showTasks, runLab, assert, until, button, field, delay, noOverflow } = require("./lab.cjs");
const { setupAgent } = require("./agent.cjs");
runLab("follow", async (lab) => {
  const { page, daemon, shot } = lab;
  const host = await daemon("studio", { env: setupAgent(lab) });
  for (const [width, height] of process.env.WISP_TRACE
    ? [[1230, 760]]
    : [
        [390, 844],
        [320, 700],
        [1230, 760],
      ]) {
    const root = await host.create({
      driver: "claude",
      title: "Keep up with testing " + width,
      workspace: { path: "" },
    });
    const p = await page(host, width, height);
    await showTasks(p);
    await p.locator(".task-link").filter({ hasText: root.title }).first().click();
    const chat = p.getByRole("region", { name: "Conversation" });
    const draft = field(p, "Message agent");
    if (process.env.WISP_TRACE) {
      await chat.evaluate((el) => {
        window.trace = [];
        const mark = (what) =>
          window.trace.push(
            [
              Math.round(performance.now()),
              what,
              el.clientHeight,
              el.scrollHeight,
              el.scrollTop,
              el.style.overflowAnchor,
            ].join(" ")
          );
        const ro = new ResizeObserver(() => mark("size"));
        ro.observe(el);
        ro.observe(el.firstElementChild);
        el.addEventListener("scroll", () => mark("scroll"));
        new MutationObserver(() => mark("event")).observe(el.firstElementChild, { childList: true });
        new MutationObserver(() => mark("pin")).observe(el, { attributes: true });
      });
    }
    const bottom = () => chat.evaluate((el) => Math.round(el.scrollHeight - el.clientHeight - el.scrollTop));
    const report = "Expected a monthly price in dollars, found a price in cents.";
    let rounds = 0;
    const send = async () => {
      const text = "Review " + ++rounds + "\n" + report.repeat(5) + "\nPlease confirm the final price.";
      await draft.fill(text);
      await delay(75);
      if (width < 768) await button(p, "Send message").tap();
      else await draft.press("Enter");
      await until(async () => (await chat.getByText(/Ready to review/).count()) === rounds);
      await delay(150);
    };
    for (let i = 0; i < 5; i++) {
      await send();
      if ((await bottom()) > 1) {
        if (process.env.WISP_TRACE) console.log(await p.evaluate(() => trace.slice(-24).join("\n")));
        await shot(p, "unexpected-" + width);
        assert.fail("Lost the live edge at width " + width + ", turn " + rounds + ", distance " + (await bottom()));
      }
    }
    await chat.evaluate((el) => (el.scrollTop = 160));
    await button(p, "Jump to latest").waitFor();
    await send();
    assert.equal(await chat.evaluate((el) => el.scrollTop), 160);
    await button(p, "Jump to latest").click();
    await until(async () => (await bottom()) <= 1);
    await noOverflow(p);
    await shot(p, "latest-" + width);
    await p.close();
  }
  console.log(
    "18 responsive turns through the real host driver with a local scripted process, preserving both history and the live edge."
  );
});
