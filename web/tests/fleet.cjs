// Exercise a day of management with a real fleet of isolated Wisp hosts.
// Only the provider process is scripted. Every assignment, reply, saved
// draft, review receipt and conversation below comes from the host stores.
const {
  activate,
  runLab,
  assert,
  button,
  field,
  until,
  fs,
  join,
  noOverflow,
  showTasks,
} = require("./lab.cjs");
const { provider } = require("./project-journey.cjs");

async function respond(text, call, record) {
  const notification = text.match(/correlation_id: (asn_[\w-]+)/);
  if (notification) {
    const job = await call("wisp_status", { assignment_id: notification[1] });
    return job.role + " · " + job.report.summary;
  }
  if (text.startsWith("Read the video pipeline"))
    return "The decoder and playback tests are in the same checkout.";
  if (text.startsWith("Run the overnight")) {
    const id = text.includes("desktop") ? "desktop" : "mobile";
    const job = await call("wisp_delegate", {
      role: "Release verification " + id,
      request_id: "release_" + id,
      objective: "Verify the " + id + " release against the test plan.",
      node: "builder",
    });
    record({ assigned: id, job: job.id, session: job.worker.session_id });
    return "I asked the release verifier to check the " + id + " build.";
  }
  if (/^(Use 120 ms|Keep two weeks)/.test(text)) {
    record({ answer: text, session: process.env.WISP_SESSION_ID });
    return "I’ll use that for the next run.";
  }
  const ctx = await call("wisp_context");
  if (!ctx.delegation?.assignment_id) return "I’ll coordinate the next steps.";
  let summary = "The current release matches the test plan.";
  const history = [
    ["decoder budget", "Which latency budget should the decoder use?", ["Use 120 ms", "Aim for 100 ms"]],
    ["log retention", "How long should staging keep logs?", ["Keep two weeks", "Keep one month"]],
    ["playback samples", "All six clips played without dropped frames."],
    ["pricing examples", "Three invoice examples match the rounding policy."],
    ["mobile guide", "Setup and pairing instructions are up to date."],
    ["search index", "The new index cut lookup time by 24%."],
    ["build queue", "Worker capacity is back to normal."],
    ["translations", "No missing translations across 12 languages."],
    ["document links", "All internal links resolve."],
    ["log rotation", "Rotation succeeded on both replicas."],
    ["currency display", "The receipt now includes a currency code."],
    ["billing copy", "The payment terms match the revised design."],
    ["accessibility", "Keyboard navigation reached all controls."],
    ["card layout", "The narrowest card fits on a 320 px screen."],
    ["error messages", "Retry prompts preserve the original input."],
  ];
  const item = history.find(([subject]) => text.includes("Inspect " + subject + "."));
  if (item) summary = item[1];
  await call("wisp_report", { status: item?.[2] ? "blocked" : "completed", summary, choices: item?.[2] });
  return summary;
}

runLab("fleet", async ({ daemon, pair, bin, tmp, write, repo, page, shot }) => {
  const snapshot = async (p, label) => {
    await noOverflow(p);
    await shot(p, label, { audit: true });
  };
  const log = join(tmp, "events.jsonl");
  const executable = join(bin, "claude");
  const flow = join(tmp, "flow.cjs");
  write(executable, "#!" + process.execPath + "\n(" + provider.toString() + ")();\n");
  write(flow, "module.exports=" + respond.toString() + ";\n");
  fs.chmodSync(executable, 0o755);
  write(log, "");
  const trace = () => fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
  const env = { WISP_CLAUDE_BIN: executable, JOURNEY_LOG: log, JOURNEY_FLOW: flow };
  const studio = await daemon("studio", { env });
  const builder = await daemon("builder", { env });
  const runner = await daemon("runner", { env });
  await pair(studio, builder);
  await pair(studio, runner);
  await pair(builder, runner);
  const projects = [
    ["Sentinel", studio, ["decoder budget", "playback samples", "accessibility"]],
    ["Payments", builder, ["currency display", "billing copy", "pricing examples"]],
    ["Infrastructure", runner, ["log retention", "log rotation", "build queue"]],
    ["Documentation", studio, ["mobile guide", "translations", "document links"]],
    ["Workspace", builder, ["search index", "card layout", "error messages"]],
  ];
  for (const [name, host] of projects) repo(join(host.home, name.toLowerCase()));
  const options = { serviceWorkers: "block" };
  const setup = await page(studio, 1280, 800, "light", options);
  await setup.locator(".first-steps").waitFor();
  await activate(button(setup, "Check installed agents"));
  const agents = setup.getByRole("dialog", { name: "Connections and setup" });
  await agents.getByText("claude", { exact: true }).first().waitFor();
  await agents.getByText("Authenticated", { exact: true }).first().waitFor();
  await activate(button(agents, "Close"));
  await activate(button(setup, "Create Manager"));
  const form = setup.getByRole("dialog", { name: "New Manager" });
  await field(form, "Manager name").fill("Sentinel");
  await activate(button(form, "Choose folder"));
  await activate(button(form, "sentinel"));
  await activate(button(form, "Use worktree"));
  await field(form, "Agent").selectOption("claude");
  await field(form, "Model").selectOption("sonnet");
  await snapshot(setup, "first-manager");
  await activate(button(form, "Create Manager"));
  await field(setup, "Message agent").fill("Read the video pipeline and find the tests.");
  await activate(button(setup, "Send message"));
  await setup
    .getByText("The decoder and playback tests are in the same checkout.", { exact: true })
    .first()
    .waitFor();
  const sentinel = (await studio.call("sessions")).find((s) => s.title === "Sentinel");
  assert.equal(sentinel.model, "sonnet");
  assert.equal(sentinel.permission_mode, "auto");
  assert.notEqual(sentinel.workspace_path, join(studio.home, "sentinel"));
  assert(fs.existsSync(join(sentinel.workspace_path, "readme.md")));
  await snapshot(setup, "first-instruction");
  await setup.close();
  console.log("First launch, discovery, repository, model and first sent instruction passed");
  const create = async (name, host, avatar, supervisor) => {
    const info = await host.work({ op: "overview" });
    const id = name.toLowerCase();
    const result = await host.work({
      op: "launch_configured",
      request_id: "start_" + id,
      plan: {
        title: name,
        driver: "claude",
        model: "sonnet",
        prompt: "",
        ...(avatar
          ? {
              project: name,
              project_id: id,
              project_node: host.info.node_id,
              folders: [{ path: join(host.home, id), isolated: true }],
            }
          : {}),
        lead: {
          expected: info.addresses.revision,
          profile: { name, purpose: avatar ? "Manage " + name : "Coordinate project work", instructions: "" },
        },
        manager: {
          catalog_revision: info.projects.revision,
          preferences: { avatar, supervisor },
          create_project: !!avatar,
          coordination: { read_projects: !avatar, message: true, spawn: true, assign: true, control: true },
        },
      },
    });
    assert.equal(result.status, "complete", JSON.stringify(result));
    return (await host.call("sessions")).find((s) => s.session_id === result.session_id);
  };
  const atlas = await create("Atlas", studio, 0);
  const supervisor = {
    node: studio.info.node_id,
    id: (await studio.work({ op: "overview" })).addresses.leads.personal,
  };
  const waiting = new Map();
  for (const [i, [name, host, subjects]] of projects.entries()) {
    const manager = i === 0 ? sentinel : await create(name, host, i + 1, supervisor);
    for (const subject of subjects) {
      const role = subject.charAt(0).toUpperCase() + subject.slice(1);
      const job = await host.work({
        op: "team",
        session_id: manager.session_id,
        generation: manager.generation,
        command: {
          action: "direct",
          request: {
            role,
            request_id: subject.replaceAll(" ", "_"),
            objective: "Inspect " + subject + ".",
            node: host.info.node_id,
            driver: "claude",
            model: "sonnet",
          },
        },
      });
      assert(job.worker, JSON.stringify(job.report));
      const complete = await until(
        async () => {
          const row = (await host.work({ op: "assignments" })).assignments.find((a) => a.id === job.id);
          return row && ["blocked", "completed"].includes(row.report.phase) && row;
        },
        "No report from " + name + " for " + subject
      );
      if (complete.report.phase === "blocked") waiting.set(subject, job.worker.session_id);
      else if (!["pricing examples", "playback samples"].includes(subject))
        await host.work({
          op: "decision",
          assignment_id: job.id,
          version: complete.report.version,
          expected: 0,
          action: "resolve",
        });
    }
  }
  const sessions = await until(async () => {
    const rows = await studio.call("sessions");
    return rows.length >= 21 && rows;
  }, "Agent discovery");
  assert.equal(new Set(sessions.map((s) => s.owner_node)).size, 3);
  assert.equal(waiting.size, 2);
  console.log("Six Managers on three paired machines,", sessions.length, "persistent agents");
  const watch = async (width, height, theme) => {
    const start = Date.now();
    const p = await page(studio, width, height, theme, options);
    const needs = p.getByRole("region", { name: "Needs you" });
    await button(needs, "Use 120 ms").waitFor();
    await button(needs, "Keep two weeks").waitFor();
    await p
      .getByRole("region", { name: "Ready for review" })
      .getByText(/Three invoice examples/)
      .waitFor();
    await until(async () => (await p.locator(".personal-dock textarea").count()) === 1);
    const elapsed = Date.now() - start;
    if (width < 768) {
      const choice = await button(needs, "Use 120 ms").boundingBox();
      const dock = await p.locator(".personal-dock").boundingBox();
      assert(
        choice.y >= 0 && choice.height >= 44 && choice.y + choice.height <= dock.y,
        "The first choice must fit above the composer"
      );
    }
    await snapshot(p, "fleet-home-" + width + "-" + theme);
    console.log(width, theme, "both decisions and reviews on Home (ms)", elapsed);
    if (width >= 768) {
      assert.equal(await p.locator(".lead-line").count(), 6);
      assert.equal(await p.locator(".task-nav .task-link").count(), 0, "Workers crowded out Managers");
    }
    return p;
  };
  const desktop = await watch(1440, 900, "light");
  await (await watch(1440, 900, "dark")).close();
  const laptop = await watch(1280, 800, "dark");
  await activate(laptop.locator(".project-line .lead-link").filter({ hasText: "Sentinel" }));
  await laptop.waitForURL(new RegExp(sentinel.session_id));
  await laptop.locator(".manager-rail").getByText("Which latency budget should the decoder use?").waitFor();
  await snapshot(laptop, "fleet-manager-1280-dark");
  await laptop.close();
  const monitor = await watch(1600, 940, "dark");
  await monitor.close();
  await (await watch(320, 568, "dark")).close();
  await (await watch(390, 844, "light")).close();
  const small = await watch(320, 640, "light");
  const phone = await watch(390, 844, "dark");
  const managerDraft = "Keep the error budget discussion in the next release.";
  await activate(desktop.locator(".project-line .lead-link").filter({ hasText: "Sentinel" }));
  await field(desktop, "Message agent").fill(managerDraft);
  await until(
    async () =>
      (await studio.work({ op: "draft", scope: "agent", id: sentinel.session_id })).text === managerDraft
  );
  await activate(button(desktop, "Home"));
  for (const [p, width, choice, subject, result, build] of [
    [small, 320, "Use 120 ms", "decoder budget", "All six clips", "desktop"],
    [phone, 390, "Keep two weeks", "log retention", "Three invoice examples", "mobile"],
  ]) {
    const started = Date.now();
    await button(p, choice).tap();
    const answer = await until(() => trace().find((t) => t.answer === choice), "Reply was not delivered");
    assert.equal(answer.session, waiting.get(subject));
    await button(desktop, choice).waitFor({ state: "detached" });
    const sync = Date.now() - started;
    const ready = p.getByRole("region", { name: "Ready for review" });
    await ready.getByRole("button").filter({ hasText: result }).tap();
    const report = p.getByRole("dialog", { name: "Assignment report" });
    await button(report, "Mark reviewed").tap();
    await button(report, "Reopen review").waitFor();
    await button(report, "Close").tap();
    await desktop
      .getByRole("region", { name: "Ready for review" })
      .getByText(new RegExp(result))
      .waitFor({ state: "detached" });
    await p
      .getByRole("navigation", { name: "Open a Manager" })
      .getByRole("button", { name: "Sentinel", exact: true })
      .tap();
    await p.waitForURL(new RegExp(sentinel.session_id));
    await until(
      async () => (await field(p, "Message agent").inputValue()) === managerDraft,
      "Home shortcut opened the wrong draft"
    );
    await button(p, "Back to tasks").tap();
    await showTasks(p);
    assert.equal(await p.locator(".lead-line").count(), 6);
    assert.equal(await p.locator(".task-nav .task-link").count(), 0);
    await snapshot(p, "fleet-managers-" + width);
    await p.locator(".project-line .lead-link").filter({ hasText: "Sentinel" }).tap();
    await p.waitForURL(new RegExp(sentinel.session_id));
    await until(
      async () => (await field(p, "Message agent").inputValue()) === managerDraft,
      "Desktop draft did not follow the agent"
    );
    await snapshot(p, "fleet-manager-" + width);
    await button(p, "Back to tasks").tap();
    await button(p.locator(".tab-bar"), "Home").tap();
    await p.locator(".personal-dock textarea").fill("Run the overnight " + build + " release checks.");
    await button(p, "Send message").tap();
    await p.waitForURL(new RegExp(atlas.session_id));
    const assigned = await until(
      () => trace().find((t) => t.assigned === build),
      "Personal Manager did not delegate"
    );
    await button(p, "Manager overview").tap();
    const overview = p.getByRole("dialog", { name: "Manager overview" });
    const inspect = overview.getByRole("button", {
      name: new RegExp("Inspect Release verification " + build),
    });
    await inspect.waitFor();
    await inspect.tap();
    await report.getByText("The current release matches the test plan.", { exact: true }).first().waitFor();
    await snapshot(p, "fleet-report-" + width);
    await button(report, "Open full workspace").tap();
    await p.waitForURL(new RegExp(assigned.session));
    await snapshot(p, "fleet-worker-" + width);
    console.log(width, "phone workflow (ms)", Date.now() - started, "including answer sync (ms)", sync);
  }
  assert.equal(trace().filter((t) => t.answer).length, 2);
  assert.equal(trace().filter((t) => t.assigned).length, 2);
  assert.equal(
    (await studio.work({ op: "draft", scope: "agent", id: sentinel.session_id })).text,
    managerDraft
  );
});
