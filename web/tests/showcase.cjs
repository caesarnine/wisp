// Optional screenshots after the entire phone test. The same sessions,
// commits and mock pull requests stay in place. Add neighboring objectives
// to illustrate a populated sidebar. No DOM mock-ups or edited UI captures.
const { showTasks, button, field, until, delay, noOverflow, assert } = require("./lab.cjs");

async function captureShowcase({ page, shot }, { studio, repos }) {
  const title = "Add subscription billing";
  const root = (await studio.call("sessions")).find((s) => s.title === title);
  const view = await studio.work({ op: "overview" });
  const save = (session, task) => studio.work({ op: "save_task", session_id: session.session_id, task });
  await save(root, { ...view.tasks[root.thread_id], pinned: true });
  for (const [name, project, prompt] of [
    ["Renewal reminders", "Payments"],
    ["Support annual plans", "Payments"],
    ["Document the webhook API", "Developer tools"],
    ["Revisit the free trial"],
    ["Improve mobile sign-in"],
    ["Verify invoice totals", null, "Approve the invoice fixture"],
  ]) {
    const s = await studio.create({ title: name, workspace: { path: "" }, initial_prompt: prompt });
    if (project) await save(s, { title: name, project });
  }
  await until(async () => (await studio.call("sessions")).some((s) => s.pending_approvals));
  const capture = async (p, name) => {
    await p.evaluate(() => document.fonts.ready);
    await delay(180);
    await noOverflow(p);
    await shot(p, name);
  };
  const selectTask = async (p) => {
    await p.locator(".task-row .task-link").filter({ hasText: title }).first().click();
    await p.getByText("The screenshot shows", { exact: false }).first().waitFor();
  };
  const overview = async (p) => {
    await button(p, "Overview").first().click();
    const panel = p.locator(".w-task-panel");
    await panel
      .getByText(/3 passed/)
      .first()
      .waitFor({ timeout: 12000 });
    await panel.getByText("Pull requests · 2", { exact: true }).waitFor();
    await until(async () => (await panel.getByText("Passed", { exact: true }).count()) === 3);
    return panel;
  };
  const changes = async (p) => {
    await button(p.locator(".bench-tools"), "Changes").click();
    const w = field(p, "Working checkout");
    const target = (await w.locator("option").allTextContents()).find(
      (s) => s.includes("staging") && s.includes("web-app")
    );
    assert(target);
    await w.selectOption({ label: target });
    const review = p.getByRole("region", { name: "Changes", exact: true });
    await button(review, "Branch").click();
    await button(review, "Review pricing.cjs").click();
    await review
      .getByText(/const centsPerDollar/)
      .first()
      .waitFor();
  };
  for (const theme of ["dark", "light"]) {
    const desktop = await page(studio, 1440, 912, theme, { deviceScaleFactor: 1.5 });
    await selectTask(desktop);
    await button(desktop, "Expand " + title)
      .first()
      .click();
    await overview(desktop);
    await capture(desktop, "desktop-" + theme);
    await desktop.locator(".w-agents button").filter({ hasText: repos[1].reviewer }).first().click();
    await desktop
      .getByText(/Named the conversion factor/)
      .first()
      .waitFor();
    await changes(desktop);
    await capture(desktop, "agents-" + theme);
    await desktop.close();

    const mobile = await page(studio, 390, 844, theme, { deviceScaleFactor: 2 });
    await showTasks(mobile);
    await button(mobile, "Edit project Payments").waitFor();
    await capture(mobile, "tasks-" + theme);
    await selectTask(mobile);
    await capture(mobile, "chat-" + theme);
    const panel = await overview(mobile);
    await capture(mobile, "mobile-" + theme);
    await panel
      .getByText("Pull requests · 2", { exact: true })
      .evaluate((el) => el.scrollIntoView({ block: "start" }));
    await capture(mobile, "delivery-" + theme);
    await changes(mobile);
    await capture(mobile, "review-" + theme);
    await mobile.close();
  }
  console.log("Captured the completed two-host task with live workbench data in both themes.");
}
module.exports = { captureShowcase };
