const { runLab, assert, button, delay, fs, until } = require("./lab.cjs");

runLab("setup", async ({ daemon, page, shot, pair }) => {
  const host = await daemon("studio");
  const staging = await daemon("staging");
  await pair(host, staging);
  const axe = process.env.WISP_AXE_PATH;
  const issues = [];
  for (const [width, height, mobile] of [
    [320, 687, true],
    [390, 844, true],
    [844, 390, true],
    [1280, 765, false],
  ]) {
    const p = await page(host, width, height, width === 320 || !mobile ? "light" : "dark", {
      // This fixture replaces pairing responses. A controlling service worker
      // can bypass Playwright routes during activation. install.cjs exercises it.
      serviceWorkers: "block",
      isMobile: mobile,
      hasTouch: mobile,
    });
    if (axe) await p.evaluate(fs.readFileSync(axe, "utf8"));
    const calls = [];
    let resume;
    const hold = new Promise((r) => {
      resume = r;
    });
    // Never contact an installer. Substitute both the ticket and setup socket.
    const fixture = await p.evaluate(() => {
      const Normal = window.WebSocket;
      window.setupCalls = [];
      window.WebSocket = class TestSocket extends EventTarget {
        constructor(url, ...args) {
          super();
          if (!String(url).includes("/ws/setup-shell")) return new Normal(url, ...args);
          window.setupCalls.push(url);
          setTimeout(() => this.onclose?.(), 150);
        }
        close() {}
        send() {}
      };
      return window.WebSocket.name;
    });
    assert.equal(fixture, "TestSocket");
    const shells = () => p.evaluate(() => window.setupCalls);
    await p.route("**/api/pair/web", async (route) => {
      const { role } = route.request().postDataJSON();
      calls.push(role);
      if (role === "client") await hold;
      const data = { role, expires_at_ms: Date.now() + 600000, node_name: "studio" };
      await route.fulfill({
        json: {
          ...data,
          pair_url: "https://example.test/#join=fixture_" + role + (calls.length > 2 ? "x".repeat(500) : ""),
          ticket: "fixture_" + role,
          qr_svg:
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" fill="#222"/></svg>',
        },
      });
    });
    const dialog = p.getByRole("dialog", { name: "Connections and setup" });
    const check = async (name) => {
      await delay(150);
      await shot(p, width + "-" + name);
      const problems = await dialog.evaluate((el) => {
        const report = [];
        for (const node of [el, ...el.querySelectorAll("div,section,form,button,h3")]) {
          if (node.clientWidth && node.scrollWidth > node.clientWidth + 3 && !node.classList.contains("truncate"))
            report.push(node.className + " " + node.scrollWidth + ">" + node.clientWidth);
        }
        return report;
      });
      if (problems.length) issues.push({ width, name, problems: problems.slice(0, 9) });
      if (axe && (width === 320 || !mobile)) {
        const rules = await p.evaluate(async () => {
          const { violations } = await window.axe.run(document, {
            runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"] },
            resultTypes: ["violations"],
          });
          return violations.map((v) => [v.id, v.nodes.slice(0, 3).map((n) => n.html.slice(0, 115))]);
        });
        if (rules.length) issues.push({ width, name, rules });
      }
    };
    if (mobile) {
      await button(p, "Machines").click();
      await button(p, "Pair phone & alerts").click();
    } else await button(p, "Pair phone").click();
    await button(dialog, "View only").waitFor();
    assert.deepEqual(calls, []);
    await button(dialog, "Create pairing code").click();
    await until(() => calls.length === 1);
    await button(dialog, "View only").click();
    await button(dialog, "Create pairing code").click();
    await dialog.getByText(/View only · studio/).waitFor();
    resume();
    await dialog.locator("img").evaluate((img) => img.decode());
    await check("phone");
    assert.equal(await dialog.getByText(/Control · studio/).count(), 0);
    await dialog.getByText(/View only · studio/).waitFor();
    assert.deepEqual(calls, ["client", "viewer"]);
    await button(dialog, "Control").click();
    assert.equal(await dialog.locator("img").count(), 0);
    await button(dialog, "Create pairing code").click();
    await dialog.getByText(/too long for the QR code/).waitFor();
    assert.equal(await dialog.locator("img").count(), 0);
    assert(await button(dialog, "Copy link").isEnabled());
    await button(dialog, "Agents").click();
    await check("agents");
    if (width === 320) {
      await button(dialog, "@staging").click();
      await button(dialog, "Upgrade all").click();
      const setup = p.getByRole("dialog", { name: "Agent setup" });
      await setup.getByText(/Upgrade all coding agents · staging/).waitFor();
      await checkSetup();
      async function checkSetup() {
        await shot(p, "review-setup");
        await button(setup, "Cancel").click();
        assert.equal((await shells()).length, 0);
        await button(dialog, "Upgrade all").click();
        await button(setup, "Start setup").click();
        await until(async () => (await shells()).length === 1);
        assert.equal(new URL((await shells())[0]).searchParams.get("node"), staging.info.node_id);
        await setup.getByText(/Setup disconnected/).waitFor();
        assert.equal(await button(setup, "Reconnect").count(), 0);
        await p.evaluate(() => window.dispatchEvent(new Event("online")));
        await button(setup, "Close setup").click();
        await button(dialog, "Phone & Alerts").click();
        await button(dialog, "Agents").click();
        assert.equal((await shells()).length, 1);
        assert.deepEqual(calls, ["client", "viewer", "client"]);
      }
    }
    await button(dialog, "Machines").click();
    await check("machines");
    await button(dialog, "Close").click();
    await p.close();
  }
  if (issues.length) console.error(JSON.stringify(issues, null, 1));
  assert.equal(issues.length, 0);
});
