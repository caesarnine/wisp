// Twenty-four contributors in one thread. Updating an agent must not move
// its siblings, split the objective, or carry a draft into another session.
const { showTasks, runLab, assert, button, field, noOverflow, join, until, delay } = require("./lab.cjs");
runLab("scale", async ({ daemon, repo, page, shot }) => {
  const host = await daemon("studio");
  const folders = ["app", "search-index", "docs", "gateway", "analytics"].map((name) =>
    repo(join(host.home, name), { "index.ts": "export const id = '" + name + "';\n" })
  );
  const title = "Replace the product search engine";
  const root = await host.create({ title, workspace: { path: folders[0] } });
  const names = [
    "Tokenizer",
    "Synonyms",
    "Empty results",
    "Add filters",
    "Results page",
    "Typeahead",
    "Ingestion",
    "Pagination",
    "Index migration",
    "Load test",
    "Query telemetry",
    "Permissions",
    "French localization",
    "Admin guides",
    "Deploy script",
    "Read replicas",
    "Error handling",
    "Rank tuning",
    "Facet counts",
    "Read aloud",
    "Schema audit",
    "Typo tolerance",
    "Keyboard navigation",
  ];
  const contributors = [];
  for (const [i, name] of names.entries()) {
    contributors.push(
      await host.create({
        title: name,
        thread_id: root.thread_id,
        parent_session_id: root.session_id,
        workspace: { path: folders[(i + 1) % 5] },
        initial_prompt: i === 7 ? "Approve pagination layout" : null,
      })
    );
  }
  const jobs = [root, ...contributors.sort((a, b) => a.session_id.localeCompare(b.session_id))];
  await until(async () => (await host.call("sessions")).filter((s) => s.pending_approvals).length === 1);
  const overview = await host.work({ op: "overview" });
  assert.equal(Object.values(overview.checkouts).length, 5);
  const tapTask = (p) => p.locator(".task-row .task-link").filter({ hasText: title }).first();
  const desktop = await page(host, 1440, 920, "dark");
  const query = field(desktop, "Search tasks");
  for (const term of [title, "analytics", "schema audit", "studio", "Search-index"]) {
    await query.fill(term);
    await tapTask(desktop).waitFor();
    assert.equal(await desktop.locator(".task-row .task-link").count(), 1, term);
  }
  await query.fill("");
  await button(desktop, "Expand " + title)
    .first()
    .click();
  const items = desktop.locator(".agent-list").first().locator(".task-link");
  const stable = await items.allTextContents();
  assert.equal(stable.length, 24);
  await tapTask(desktop).click();
  const tabs = desktop.locator(".w-agents button");
  await tabs.last().waitFor();
  assert.equal(await tabs.count(), 24);
  const picker = button(desktop, "Switch agent");
  await picker.click();
  const search = field(desktop, "Search task agents");
  await until(() => search.evaluate((el) => document.activeElement === el));
  await search.fill("not present");
  await desktop.getByText("No matching agents", { exact: true }).waitFor();
  await search.fill("keyboard navigation");
  await search.press("Enter");
  await desktop.waitForURL(new RegExp(jobs.find((j) => j.title === "Keyboard navigation").session_id));
  const keyboardIndex = jobs.findIndex((j) => j.title === "Keyboard navigation");
  await until(
    () =>
      tabs.nth(keyboardIndex).evaluate((el) => {
        const box = el.getBoundingClientRect(),
          strip = el.parentElement.getBoundingClientRect();
        return box.right <= strip.right + 1 && box.left >= strip.left - 1;
      }),
    "The active agent scrolled out of view"
  );
  const expanded = desktop.locator(".agent-list [aria-current=true]").first();
  assert(
    await expanded.evaluate((el) => {
      const pane = el.closest(".task-scroll").getBoundingClientRect();
      const selected = el.getBoundingClientRect();
      return selected.top >= pane.top - 1 && selected.bottom <= pane.bottom + 1;
    })
  );
  const draft = field(desktop, "Message agent");
  await draft.fill("Keep focus in the results list.");
  await draft.blur();
  const switches = [];
  for (let i = 0; i < 9; i++) {
    const start = performance.now();
    await desktop.keyboard.press("Alt+BracketLeft");
    await desktop.waitForURL(new RegExp(jobs.at(keyboardIndex - 1 - i).session_id));
    await until(async () => (await draft.inputValue()) === "");
    switches.push(Math.round(performance.now() - start));
  }
  await picker.click();
  await search.fill("keyboard");
  await search.press("ArrowDown");
  await desktop.keyboard.press("Enter");
  await until(async () => (await draft.inputValue()) === "Keep focus in the results list.");
  await noOverflow(desktop);
  await shot(desktop, "desktop");
  await button(desktop, "Overview").first().click();
  await field(desktop, "Second pane").selectOption("files");
  await button(desktop, "Close second pane").waitFor();
  const handle = field(desktop, "Resize workbench");
  const before = Number(await handle.getAttribute("aria-valuenow"));
  await handle.press("ArrowLeft");
  assert.equal(Number(await handle.getAttribute("aria-valuenow")), before + 32);
  const fullTabs = () =>
    desktop.locator(".w-agents").evaluate((nav) => {
      const strip = nav.getBoundingClientRect();
      const selected = nav.querySelector("[aria-current=true]").getBoundingClientRect();
      return (
        selected.left >= strip.left - 1 &&
        selected.right <= strip.right + 1 &&
        Array.from(nav.children).every((row) => {
          const b = row.getBoundingClientRect();
          return (
            b.right <= strip.left + 1 ||
            b.left >= strip.right - 1 ||
            (b.left >= strip.left - 1 && b.right <= strip.right + 1)
          );
        })
      );
    });
  for (const width of [1100, 1280, 1660, 1440]) {
    await desktop.setViewportSize({ width, height: 920 });
    await until(fullTabs, "A tab is clipped while resizing");
  }
  await shot(desktop, "compare");
  await desktop.reload();
  await button(desktop, "Close second pane").waitFor();
  assert.equal(Number(await handle.getAttribute("aria-valuenow")), before + 32);
  await button(desktop, "Close panel").click();
  assert.deepEqual(await items.allTextContents(), stable);
  const phone = await page(host, 320, 680, "light");
  await showTasks(phone);
  await tapTask(phone).tap();
  const switcher = button(phone, "Switch agent");
  await button(phone, "Back to tasks").tap();
  await button(phone, "Expand " + title).tap();
  const last = phone.locator(".agent-list").first().locator(".task-link").last();
  await last.scrollIntoViewIfNeeded();
  const top = () => phone.locator(".task-scroll").evaluate((el) => el.scrollTop);
  const place = await top();
  assert(place > 200);
  await last.tap();
  await button(phone, "Back to tasks").tap();
  await last.waitFor();
  assert(Math.abs((await top()) - place) <= 3);
  await last.tap();
  await switcher.tap();
  const input = field(phone, "Search task agents");
  const list = phone.locator(".pick-agent-list");
  await list.locator("button").last().scrollIntoViewIfNeeded();
  assert(await input.evaluate((el) => el.getBoundingClientRect().y > 0));
  await noOverflow(phone);
  await shot(phone, "phone-agents");
  await input.fill("Keyboard");
  await list.locator("button").tap();
  await until(async () => (await field(phone, "Message agent").inputValue()) === "Keep focus in the results list.");
  await shot(phone, "phone");
  await switcher.tap();
  await input.fill("analytics");
  assert.equal(
    await list.locator("button").count(),
    jobs.filter((job) => job.workspace_path === folders[4]).length
  );
  await input.fill("Empty results");
  await list.locator("button").tap();
  await until(async () => (await field(phone, "Message agent").inputValue()) === "");
  await field(phone, "Message agent").fill("Design an empty state.");
  await field(phone, "Message agent").press("Enter");
  await phone.getByText("Design an empty state.", { exact: true }).first().waitFor();
  await delay(480);
  const order = () => items.locator(".task-label").allInnerTexts();
  const after = await order();
  assert.deepEqual(
    after.slice(1).map((text) => text.split("\n")[0]),
    jobs.slice(1).map((j) => j.title)
  );
  await noOverflow(phone);
  await phone.setViewportSize({ width: 920, height: 640 });
  await button(phone, "Overview").first().tap();
  await button(phone, "Expand panel").tap();
  await button(phone, "Show conversation").tap();
  await noOverflow(phone);
  await shot(phone, "tablet");
  console.log(JSON.stringify({ agents: jobs.length, workspaces: folders.length, keyboardSwitchMs: switches }));
});
