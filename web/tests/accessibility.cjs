// Optional axe checks use a locally installed development-only script.
// No CDN or provider request is required to audit the running interface.
const { showTasks, runLab, assert, button, field, join, until, fs, delay } = require("./lab.cjs");
const { setupAgent } = require("./agent.cjs");
runLab("accessibility", async (lab) => {
  const { daemon, repo, write, shot, page } = lab;
  const host = await daemon("studio", { env: setupAgent(lab) });
  host.cli("access", "local", "--allow", "commands");
  const rootDir = repo(join(host.home, "payments-api"), { "index.ts": "export const monthly = 0;\n" });
  const ui = repo(join(host.home, "web-app"));
  write(join(rootDir, "index.ts"), "export const monthly = 1900;\n");
  const prices = "Add subscription billing";
  const root = await host.create({
    title: prices,
    workspace: { path: rootDir },
    driver: "claude",
    initial_prompt: "Plan changes to recurring pricing in the API and the pricing page.",
  });
  const child = await host.create({
    title: "Pricing page",
    workspace: { path: ui },
    driver: "claude",
    thread_id: root.thread_id,
    parent_session_id: root.session_id,
  });
  await host.work({
    op: "save_task",
    session_id: root.session_id,
    task: {
      title: prices,
      objective: "Let a team subscribe for $19 a month.",
      pinned: true,
      project: "Customer experience",
    },
  });
  for (let i = 0; i < 22; i++) {
    const title =
      i < 5
        ? [
            "Update invoice template",
            "Retry declined cards",
            "Publish the developer guide",
            "Trace slow previews",
            "Audit checkout events",
          ][i]
        : "Reference task " + i;
    const s = await host.create({
      title,
      workspace: { path: i % 2 ? ui : rootDir },
      initial_prompt: i < 2 ? "Approve " + title : null,
    });
    if (i < 5)
      await host.work({
        op: "save_task",
        session_id: s.session_id,
        task: { title, objective: title, project: i % 2 ? "Core" : "Customer experience", pinned: i === 0 },
      });
  }
  await until(async () => (await host.call("sessions")).filter((s) => s.pending_approvals).length === 2);
  const issues = [],
    sizes = [],
    presses = [];
  const axe = process.env.WISP_AXE_PATH;
  const scan = async (p, name, runAxe = false) => {
    await delay(80);
    await shot(p, name);
    const data = await p.evaluate(() => {
      const view = window.visualViewport;
      const visible = (el) =>
        el.offsetWidth && el.offsetHeight && !el.closest("[inert]") && getComputedStyle(el).visibility !== "hidden";
      const nodes = [...document.querySelectorAll("button,summary,textarea,select,input,[role=button]")].filter(
        visible
      );
      const describe = (el) => [
        el.getAttribute("aria-label") || el.title || el.innerText.trim().slice(0, 36) || el.tagName,
        Math.round(el.getBoundingClientRect().width),
        Math.round(el.getBoundingClientRect().height),
      ];
      const inView = (el) => {
        const r = el.getBoundingClientRect();
        return r.left < view.width && r.right > 0 && r.top < view.height && r.bottom > 0;
      };
      const small = nodes
        .filter(inView)
        .map(describe)
        .filter(([, w, h]) => w < 43 || h < 43);
      const clipped = nodes
        .filter((n) => n.scrollWidth > n.offsetWidth + 2 && !n.querySelector(".truncate"))
        .map(describe);
      const width = (el) => el && el.getBoundingClientRect().width;
      const controls = nodes.filter((n) =>
        n.matches(
          "[aria-label^='Send objective'],[aria-label='Send message'],.bench-close,.phone-title,.header-title"
        )
      );
      return {
        small,
        clipped,
        overflow: document.documentElement.scrollWidth - innerWidth,
        chat: width(document.querySelector("main")),
        panel: width(document.querySelector(".bench")),
        offscreen: controls.filter((n) => !inView(n)).map(describe),
      };
    });
    sizes.push({ name, ...data });
    if (axe && runAxe) {
      if (!(await p.evaluate(() => !!window.axe))) await p.evaluate(fs.readFileSync(axe, "utf8"));
      const v = await p.evaluate(async () => {
        const report = await window.axe.run(document, {
          runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"] },
          resultTypes: ["violations"],
        });
        return report.violations.map((rule) => ({
          rule: rule.id,
          impact: rule.impact,
          nodes: rule.nodes
            .map((n) => ({ html: n.html.slice(0, 170), reason: n.failureSummary.slice(0, 275) }))
            .slice(0, 15),
        }));
      });
      if (v.length) issues.push({ name, v });
    }
  };
  for (const [width, height, dark, mobile] of [
    [320, 668, 0, 1],
    [390, 844, 1, 1],
    [844, 390, 0, 1],
    [768, 1024, 0, 1],
    [1024, 740, 1, 1],
    [1280, 720, 0, 0],
    [1600, 960, 1, 0],
  ]) {
    const p = await page(host, width, height, dark ? "dark" : "light", {
      isMobile: !!mobile,
      hasTouch: !!mobile,
      reducedMotion: "reduce",
    });
    await showTasks(p);
    const ax = width === 320 || width === 390 || width === 1280 || width === 1600;
    const label = width + "-" + (dark ? "dark" : "light");
    const task = p.locator(".task-link").filter({ hasText: prices }).first();
    await task.waitFor();
    await scan(p, label + "-tasks", ax);
    if (ax) {
      await button(p, "Coordinator settings").click();
      const setup = p.getByRole("dialog", { name: "Coordinator" });
      await field(setup, "Agent name").waitFor();
      await scan(p, label + "-coordinator", true);
      await button(setup, "Close").click();
    }
    await task.click();
    await field(p, "Message agent").waitFor();
    await scan(p, label + "-chat", ax);
    const isPhone = !!(await p.locator(".phone-title").count());
    if (ax) {
      if (isPhone) await button(p, "More options").click();
      await button(p, "Direct work").click();
      const direct = p.getByRole("dialog", { name: "Direct work" });
      await field(direct, "Recipient").selectOption("worker");
      await field(direct, "Approvals").waitFor();
      await scan(p, label + "-assign", true);
      await button(direct, "Agent permissions").click();
      const policy = p.getByRole("dialog", { name: "Agent permissions" });
      await button(policy, "Inspect only across projects").waitFor();
      await scan(p, label + "-agent-permissions", true);
      await button(policy, "Close").click();
      await p.keyboard.press("Control+Shift+f");
      await field(p, "Message text").fill("recurring pricing");
      const hit = p.locator(".message-hit").filter({ hasText: "Plan changes" }).first();
      await hit.waitFor();
      await scan(p, label + "-search-messages", true);
      await button(hit, "Ask this agent").click();
      await field(p, "Question").fill("Which price should we use here?");
      await scan(p, label + "-ask", true);
      if (width < 400) {
        await p.setViewportSize({ width, height: Math.round(height * 0.54) });
        await scan(p, label + "-ask-keyboard");
        const action = await button(p, "Send question").boundingBox();
        assert(action.y >= 0 && action.y + action.height <= p.viewportSize().height + 1);
        const question = await field(p, "Question").boundingBox();
        assert(question.y >= 0 && question.y + question.height <= action.y, "Question hidden by keyboard");
        assert(await p.locator(".ask-target").isVisible());
        await p.setViewportSize({ width, height });
        await p.evaluate(() => (document.documentElement.style.fontSize = "145%"));
        await button(p, "Search results").click();
        await scan(p, label + "-search-larger");
        assert(
          await hit.evaluate((element) => {
            const bounds = element.querySelector(".ask-from-hit").getBoundingClientRect();
            const range = document.createRange();
            range.selectNodeContents(element.querySelector(".message-open"));
            return Array.from(range.getClientRects()).every(
              (r) => r.right <= bounds.left || r.bottom <= bounds.top
            );
          }),
          "Ask overlaps the enlarged result action"
        );
        await p.evaluate(() => document.documentElement.style.removeProperty("font-size"));
      }
      await button(p.getByRole("dialog"), "Close").click();
      await button(p, "Switch agent").first().click();
      await p.getByRole("dialog", { name: "Switch agent" }).waitFor();
      await scan(p, label + "-agents", true);
      await p.keyboard.press("Escape");
      await p.locator("dialog").waitFor({ state: "hidden" });
      await field(p, "Message agent").fill("Review @index");
      await p.getByRole("listbox", { name: "Suggestions" }).waitFor();
      await scan(p, label + "-mentions", true);
      await field(p, "Message agent").fill("");
      if (isPhone) {
        await button(p, "Agent settings").click();
        await button(p, "Close settings").waitFor();
        await scan(p, label + "-settings", true);
        await button(p, "Close settings").click();
      }
    }
    if (width === 320 || width === 390) {
      // A reduced content viewport models the area left by the keyboard.
      await field(p, "Message agent").fill(
        "Please review the Team plan.\nCheck the API response first.\nUse integer cents and test the displayed amount."
      );
      await p.setViewportSize({ width, height: Math.floor(height * 0.52) });
      await scan(p, label + "-keyboard");
      await p.setViewportSize({ width, height });
      await p.evaluate(() => {
        document.documentElement.style.fontSize = "20px";
      });
      await scan(p, label + "-larger");
      await p.evaluate(() => document.documentElement.style.removeProperty("font-size"));
    }
    await button(p, "Overview").first().click();
    await p.locator(".w-task-panel").waitFor();
    await scan(p, label + "-overview", ax);
    if (ax) {
      await p.locator(".inbox-settings summary").click();
      await field(p, "Replies only").scrollIntoViewIfNeeded();
      await scan(p, label + "-inbox", true);
      await p.locator(".inbox-settings summary").click();
    }
    if (isPhone && width >= 768) {
      assert(await p.locator("[data-split=true]").count());
      await button(p, "Expand panel").click();
      await scan(p, label + "-full", true);
      assert((await p.locator(".bench").boundingBox()).width > width - 4);
      await button(p, "Show conversation").click();
      assert((await p.locator(".bench").boundingBox()).width < width * 0.72);
    }
    const tabs = p.locator("nav[aria-label=Workbench]");
    await button(tabs, "Changes").click();
    await button(p, "Stage index.ts").waitFor();
    await scan(p, label + "-changes", ax);
    if (ax) {
      const tool = p.getByRole("region", { name: "Changes", exact: true });
      await button(tool, "Review index.ts").click();
      await button(tool, "Comment on new line 1").waitFor();
      await scan(p, label + "-review", true);
      await button(tool, "Comment on new line 1").click();
      await field(tool, "Line comment").fill("Can we keep this price in cents?");
      await scan(p, label + "-comment", true);
      await button(tool, "Cancel comment").click();
      await button(tool, "Back to changes").click();
      await button(tool, "Run check").click();
      await field(tool, "Check command").fill("npm test");
      await scan(p, label + "-check", true);
      await button(tool, "Back to changes").click();
      await button(tabs, "Files").click();
      await p.locator(".file-results").getByText("index.ts", { exact: true }).first().click();
      await button(p, "Edit").waitFor();
      await scan(p, label + "-file", true);
      await button(p, "Edit").click();
      await field(p, "Edit file").fill("export const monthly = 2050;\n");
      await scan(p, label + "-edit", true);
      await button(tabs, "Preview").click();
      await field(p, "Port number").waitFor();
      await scan(p, label + "-preview", true);
      await button(tabs, "Terminal").click();
      await p
        .getByRole("button", { name: /^(Open|New) shell$/ })
        .first()
        .click();
      await p.locator("[data-status=connected]").waitFor();
      await scan(p, label + "-terminal", true);
      await button(p, "Stop terminal").click();
      await button(p, "Stop").last().click();
      await p.locator("[data-status=exited]").waitFor();
    }
    await button(p, isPhone ? "Back to conversation" : "Close panel").click();
    if (isPhone) await button(p, "Back to tasks").click();
    if (ax) {
      await button(p, "Inbox").click();
      await field(p, "Search inbox").waitFor();
      await scan(p, label + "-inbox", true);
      if (isPhone) await button(p, "Managers").click();
      if (!isPhone) {
        await p.keyboard.press("Control+k");
        await button(p, "Close palette").waitFor();
        await scan(p, label + "-palette", true);
        await p.keyboard.press("Escape");
      }
    }
    await button(p, "New task").first().click();
    await field(p, "Objective").fill("Can we test this with the pricing API?");
    await scan(p, label + "-new", ax);
    if (isPhone) {
      await p.setViewportSize({ width, height: Math.floor(height * 0.52) });
      await scan(p, label + "-new-keyboard");
    }
    if (!isPhone) {
      for (let i = 0; i < 8; i++) {
        await p.keyboard.press("Tab");
        presses.push(
          await p.evaluate(
            () =>
              document.activeElement?.getAttribute("aria-label") || document.activeElement?.innerText?.slice(0, 30)
          )
        );
      }
    }
    await p.close();
  }
  const report = { sizes, issues, presses };
  if (process.env.WISP_SHOTS)
    fs.writeFileSync(join(process.env.WISP_SHOTS, "audit.json"), JSON.stringify(report, null, 2));
  console.log(
    "Surfaces",
    sizes.length,
    "page overflow",
    sizes.filter((s) => s.overflow > 1).length,
    "offscreen primary controls",
    sizes.filter((s) => s.offscreen.length).length
  );
  console.log("Axe violations", Array.from(new Set(issues.flatMap((i) => i.v.map((v) => v.rule)))));
  assert.equal((await host.call("sessions")).length, 24);
  assert.equal(child.thread_id, root.thread_id);
  assert(sizes.every((s) => s.overflow <= 1));
  if (axe && !process.env.WISP_AUDIT_ONLY)
    assert(!issues.some((i) => i.v.some((v) => ["serious", "critical"].includes(v.impact))));
});
