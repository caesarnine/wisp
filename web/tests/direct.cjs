// Real WebAssembly, WebSocket relay and daemon, all bound to loopback.
// Build wasm first. Set IROH_RELAY_BIN to an iroh-relay 1.6 executable.
const { showTasks, runLab, assert, until, button, field, noOverflow, join, fs } = require("./lab.cjs");
const { startDirect } = require("./direct-server.cjs");

runLab("direct", async (lab) => {
  const { tmp, repo, daemon, page, shot } = lab;
  const { url, relay, close } = await startDirect(lab);
  try {
    const host = await daemon("studio", { relay });
    const dir = repo(join(tmp, "studio/payments-api"), { "plans.ts": "export const plans = 2;\n" });
    const review = await host.create({
      title: "Review subscriptions",
      workspace: { path: dir },
      initial_prompt: "Use a thirty-day renewal window.",
    });
    const temporary = !!process.env.WISP_TEMPORARY;
    const scan = process.env.WISP_SCAN_QR && require("./qr.cjs");
    if (scan) scan.checkPairingCLI(lab, host, url);
    const desktopLink = async (role) => {
      const d = await page(host, 1200, 770, role === "client" ? "light" : "dark", { serviceWorkers: "block" });
      try {
        // Keep the real link issuer and QR. Route the phone to the test
        // build of the standalone app. Don't touch the system clipboard.
        await d.route("**/api/pair/web", (route) =>
          route.continue({
            postData: JSON.stringify({ ...route.request().postDataJSON(), web_app_url: url }),
          })
        );
        await d.evaluate(() => {
          Object.defineProperty(navigator, "clipboard", {
            value: {
              writeText: async (s) => {
                window.copied = s;
              },
            },
          });
        });
        const activate = (name) => {
          const target = button(d, name);
          return process.env.WISP_KEYBOARD ? target.press("Enter") : target.click();
        };
        await activate("Pair phone");
        if (role === "viewer") await activate("View only");
        await activate("Create pairing code");
        const qr = d.getByRole("img", { name: "Single-use pairing code" });
        await qr.waitFor();
        await qr.evaluate((img) => img.decode());
        await activate("Copy link");
        const copied = await until(() => d.evaluate(() => window.copied));
        assert(copied.startsWith(url + "/#join=wisp2_"));
        return { pair_url: scan ? await scan.checkBrowserCode(qr, copied, role) : copied };
      } finally {
        await d.close();
      }
    };
    const authorize = async (role, width, fragment = false) => {
      const ticket = await desktopLink(role);
      const p = await page({ url: fragment ? ticket.pair_url : url }, width, 844, "light");
      p.setDefaultTimeout(15000);
      p.on("console", (m) => {
        if (m.type() === "error")
          console.log(
            m
              .text()
              .slice(0, 220)
              .replace(/wisp[12]_\S+/g, "[ticket]")
          );
      });
      if (!fragment) {
        await field(p, "Pairing link or ticket").waitFor();
        await shot(p, "pair-" + width);
        await field(p, "Pairing link or ticket").fill(ticket.pair_url);
        await button(p, "Review & Connect").tap();
      }
      const connect = button(p, "Connect to @studio");
      await connect.waitFor();
      assert.equal(new URL(p.url()).hash, "");
      if (temporary) {
        if (!(await p.locator(".pair-temporary input").isChecked())) await p.locator(".pair-temporary").tap();
        assert(await p.getByRole("checkbox", { name: /Forget the key/ }).isChecked());
      }
      await shot(p, "confirm-" + role);
      await noOverflow(p);
      await connect.tap();
      await connect.waitFor({ state: "hidden" });
      // The pairing dialog closes before the phone has its first inventory.
      // Wait for the task to arrive on Home before trying to navigate.
      await p
        .locator(".home-page")
        .getByText(role === "viewer" ? "Renewals" : review.title, { exact: true })
        .first()
        .waitFor();
      await showTasks(p);
      await p.locator(".task-link").first().waitFor();
      return p;
    };
    const p = await authorize("client", 390);
    await p.locator(".task-link").first().tap();
    await button(p, "Files").tap();
    await p.getByText("plans.ts", { exact: true }).first().tap();
    await button(p, "Edit").tap();
    await field(p, "Edit file").fill("export const plans = 3;\n");
    await button(p, "Review edit").tap();
    await button(p, "Save file").tap();
    await until(() => fs.readFileSync(join(dir, "plans.ts"), "utf8").includes("= 3;"));
    const tab = (name) => button(p.locator("[aria-label=Workbench]"), name);
    await tab("Terminal").tap();
    await button(p, "Open shell").tap();
    await p.locator("[data-status=connected]").waitFor();
    await p.locator(".xterm-helper-textarea").focus();
    await p.keyboard.type("echo 'http://localhost:3000' && echo done >> receipt");
    await p.keyboard.press("Enter");
    await until(() => fs.existsSync(join(dir, "receipt")));
    await tab("Preview").tap();
    await p.getByText("Live preview requires a Wisp daemon").waitFor();
    await shot(p, "browser-preview");
    await button(p, "View Shell Running").tap();
    await p.locator("[data-status=connected]").waitFor();
    const route = p.url();
    await p.reload();
    if (temporary) {
      // A temporary identity always requires a new pairing link on reload.
      await field(p, "Pairing link or ticket").waitFor();
      const ticket = await host.call("pair/web", { role: "client", web_app_url: url });
      await field(p, "Pairing link or ticket").fill(ticket.pair_url);
      await button(p, "Review & Connect").tap();
      assert(await p.getByRole("checkbox", { name: /Forget the key/ }).isChecked());
      await button(p, "Connect to @studio").tap();
      await button(p, "Connect to @studio").waitFor({ state: "hidden" });
      if (p.url() !== route) await p.goto(route);
      // A new device identity can observe the live terminal. Control is explicit.
      await button(p, "Take control").tap();
      await button(p, "Take over").tap();
    }
    await p.locator("[data-status=connected]").waitFor();
    await shot(p, "direct-shell");
    assert.equal(fs.readFileSync(join(dir, "receipt"), "utf8"), "done\n");
    await button(p, "Back to conversation").tap();
    await button(p, "Back to tasks").tap();
    await button(p, "New task").tap();
    await field(p, "Objective").fill("Plan a checkout migration");
    await button(p, "Send objective").tap();
    await p.locator(".phone-title").filter({ hasText: "Plan a checkout migration" }).waitFor();
    await until(async () => (await host.call("sessions")).some((s) => s.workspace_path.includes("/scratch/")));
    // Cross-task search, a quoted message and a line discussion through
    // browser-direct Work RPC. Both sessions live on the same reachable host.
    const plan = (await host.call("sessions")).find((s) => s.workspace_path.includes("/scratch/"));
    await button(p, "More options").tap();
    await button(p, "Search all messages").tap();
    await field(p, "Message text").fill("renewal window");
    const prompt = p.locator(".message-hit").filter({ hasText: "You" }).first();
    await button(prompt, "Ask this agent").tap();
    await field(p, "Send from").selectOption(plan.session_id);
    await field(p, "Question").fill("What about leap years?");
    await button(p, "Send question").tap();
    await button(p, "View conversation").tap();
    await button(p, "View exchange").first().tap();
    const exchange = p.getByRole("dialog", { name: "Agent exchange" });
    await exchange.getByText(/What about leap years/).waitFor();
    await shot(p, "direct-question");
    await button(exchange, "Close").tap();
    await button(p, "Back to tasks").tap();
    await p.locator(".task-link").filter({ hasText: review.title }).first().tap();
    const checkout = Object.values((await host.work({ op: "overview" })).checkouts).find((w) => w.path === dir);
    const summary = await host.work({ op: "git", checkout_id: checkout.id, command: { action: "summary" } });
    const version = summary.files.find((f) => f.path === "plans.ts").version;
    await host.work({
      op: "discussion",
      checkout_id: checkout.id,
      command: {
        action: "start",
        scope: "working",
        agent: review.session_id,
        node: host.info.node_id,
        request_id: "prior",
        notes: [
          { id: "range", line: 1, side: "new", file: "plans.ts", version, note: "Is the third plan public?" },
        ],
      },
    });
    await button(p, "Changes").first().tap();
    await button(p, "Review plans.ts").tap();
    await p.locator(".inline-discussion").filter({ hasText: "third plan" }).tap();
    await field(p, "Reply in thread").fill("It is in preview.");
    await button(p, "Post reply").tap();
    await button(p, "Resolve").tap();
    await button(p, "Reopen").waitFor();
    await shot(p, "direct-thread");
    const team = (command) =>
      host.work({ op: "team", session_id: review.session_id, generation: review.generation, command });
    await team({
      action: "bind",
      expected: 0,
      profile: { name: "Renewals", purpose: "Subscription dates", instructions: "Private setup detail" },
    });
    await team({
      action: "records",
      scope: "task",
      operation: { action: "write", request_id: "terms", body: "Confirm renewal terms with the team." },
    });
    const timer = await team({
      action: "watch",
      request: { request_id:"reminder", purpose:"Review the last renewal result.",
        timeout_seconds: 3600, condition: {event:"deadline"} },
    });
    const viewer = await authorize("viewer", 320, true);
    await field(viewer, "Search tasks").fill("thirty-day");
    await button(viewer, "Search messages").tap();
    await viewer.locator(".message-hit").first().waitFor();
    assert.equal(await button(viewer, "Ask this agent").count(), 0);
    await noOverflow(viewer);
    await shot(viewer, "viewer-search");
    await button(viewer.getByRole("dialog"), "Close").tap();
    await field(viewer, "Search tasks").fill("");
    assert(await button(viewer, "New task").isDisabled());
    await button(viewer, "More").tap();
    await button(viewer, "Agent setup").tap();
    await viewer.getByText("Setup needs a connected machine with terminal access.").waitFor();
    for (const label of ["Install", "Sign in", "Upgrade", "Upgrade all"])
      assert.equal(await button(viewer, label).count(), 0);
    await button(viewer.getByRole("dialog"), "Close").tap();
    await showTasks(viewer);
    await viewer.locator(".task-link").filter({ hasText: "Review subscriptions" }).first().tap();
    await viewer.getByText("Read only · studio").waitFor();
    assert.equal(await viewer.locator(".phone-conversation textarea").count(), 0);
    await viewer.keyboard.press("n");
    await viewer.getByText("Read only · studio").waitFor();
    assert.equal(await viewer.locator("[data-objective]").count(), 0);
    await button(viewer, "Files").tap();
    await viewer.getByText("plans.ts", { exact: true }).first().tap();
    await viewer.locator(".code-lines").waitFor();
    assert.equal(await button(viewer, "Edit").count(), 0);
    const nav = viewer.locator("[aria-label=Workbench]");
    await button(nav, "Changes").tap();
    const changes = viewer.getByRole("region", { name: "Changes", exact: true });
    await button(changes, "Review plans.ts").waitFor();
    for (const label of [
      "Hand off work from this checkout",
      "Stage plans.ts",
      "Open PR",
      "Push",
      "Pull",
      "Run check",
      "Commit…",
    ]) {
      assert.equal(await button(changes, label).count(), 0, label);
    }
    await button(changes, "Review plans.ts").tap();
    await viewer
      .getByRole("region", { name: "File diff" })
      .getByText(/plans = 3/)
      .first()
      .waitFor();
    assert.equal(await button(changes, "Viewed").count(), 0);
    assert.equal(await changes.locator("button[aria-label^='Comment on']:enabled").count(), 0);
    assert.equal(await button(changes, "Send this file").count(), 0);
    await shot(viewer, "viewer-review");
    await viewer.locator(".inline-discussion").first().tap();
    await changes.getByText("It is in preview.").waitFor();
    assert.equal(await field(viewer, "Reply in thread").count(), 0);
    assert.equal(await button(viewer, "Reopen").count(), 0);
    await noOverflow(viewer);
    await shot(viewer, "viewer-thread");
    await button(nav, "Overview").tap();
    const teamPanel = viewer.locator(".team-tools");
    const followUps = teamPanel.locator(".team-follow-ups summary");
    await followUps.tap();
    await teamPanel.getByText(timer.request.purpose).waitFor();
    for (const name of ["Add follow-up","Cancel follow-up","Set follow-up"]) {
      assert.equal(await button(teamPanel, name).count(), 0, name);
    }
    await followUps.tap();
    await teamPanel.locator("summary").filter({ hasText: "Agent identity" }).tap();
    await teamPanel.getByText("Subscription dates").waitFor();
    assert.equal(await teamPanel.getByText("Private setup detail").count(), 0);
    assert.equal(await teamPanel.locator("input:enabled, textarea, select:enabled").count(), 0);
    await teamPanel.locator("summary").filter({ hasText: "Shared notes" }).tap();
    await teamPanel.getByText("Confirm renewal terms with the team.").waitFor();
    for (const name of ["Create identity", "Edit identity", "Add note", "Reply", "Correct", "Stop assignment"]) {
      assert.equal(await button(teamPanel, name).count(), 0, name);
    }
    await noOverflow(viewer);
    await shot(viewer, "viewer-team");
    assert(await button(viewer.locator(".w-task-panel"), "Add workspace").isDisabled());
    assert(await button(viewer.locator(".w-task-panel"), "Edit task").isDisabled());
    assert.equal(await viewer.locator(".w-task-panel button[aria-label^='Add agent to']").count(), 0);
    for (const label of ["Publish", "Capture revision", "Record result", "Hand off work"]) {
      assert.equal(
        await viewer
          .locator(".w-task-panel")
          .getByRole("button", { name: label, exact: true, disabled: false })
          .count(),
        0,
        label
      );
    }
    await button(nav, "Terminal").tap();
    await viewer.getByText("Terminal access is disabled on studio.").waitFor();
    await shot(viewer, "viewer-320");
    console.log(
      "Paired client and viewer via real local Iroh relay. File read/write, terminal replay, no live iframe, prompt first and viewer policy passed."
    );
  } finally {
    close();
  }
});
