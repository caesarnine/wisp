// Real /bin/sh over a loopback daemon and an authorized second Iroh host.
const { showTasks, runLab, assert, until, button, field, noOverflow, delay, fs, join } = require("./lab.cjs");
runLab("terminal", async ({ tmp, repo, daemon, pair, page, shot }) => {
  const dir = repo(join(tmp, "builder/service"));
  const host = await daemon("studio"),
    worker = await daemon("builder");
  await pair(host, worker);
  const session = await worker.create({ title: "Run subscription tests", workspace: { path: dir } });
  await until(async () => (await host.call("sessions")).find((s) => s.session_id === session.session_id));
  const terms = async () => (await worker.work({ op: "overview" })).terminals;
  const task = (p) => p.locator(".task-link").filter({ hasText: session.title }).first();
  async function open(p) {
    await task(p).click();
    await button(p, "Overview").first().click();
    await button(p.locator("[aria-label=Workbench]"), "Terminal").click();
  }
  const send = async (p, text) => {
    await p.locator(".xterm-helper-textarea").focus();
    await p.keyboard.type(text);
    await p.keyboard.press("Enter");
  };
  const phone = await page(host, 375, 812, "dark");
  await showTasks(phone);
  // Retain test references to real browser sockets so we can drop just the
  // view. The host never receives a stop or an extra command.
  await phone.addInitScript(() => {
    window.sockets = [];
    window.WebSocket = class extends WebSocket {
      constructor(...args) {
        super(...args);
        if (this.url.includes("/ws/terminal/")) window.sockets.push(this);
      }
    };
  });
  await phone.reload();
  await open(phone);
  await button(phone, "Open shell").tap();
  const control = (p) => p.locator('[data-status="connected"]');
  const watch = (p) => p.locator('[data-status="watching"]');
  await control(phone).waitFor();
  const [shell] = await terms();
  assert(shell.running);
  await send(
    phone,
    'old=$(stty -g); stty -echo -icanon min 1; echo ok > armed; dd bs=1 count=1 of=key 2>/dev/null; stty "$old"'
  );
  await until(() => fs.existsSync(join(dir, "armed")));
  await phone.keyboard.press("Control+k");
  await until(
    () => fs.existsSync(join(dir, "key")) && fs.readFileSync(join(dir, "key"))[0] === 11,
    "Terminal Ctrl K did not reach the host"
  );
  assert.equal(await phone.getByRole("dialog").count(), 0);
  await send(phone, "printf 'checking...\\n'; sleep 1; echo verified >> once; printf 'ready-\\342\\234\\223\\n'");
  await button(phone, "Back to conversation").tap();
  await phone.context().setOffline(true);
  await until(() => fs.existsSync(join(dir, "once")), "Process did not finish in background");
  await phone.context().setOffline(false);
  await button(phone, "Overview").first().tap();
  await button(phone.locator("[aria-label=Workbench]"), "Terminal").tap();
  await control(phone).waitFor();
  await button(phone, "Copy selection or screen").tap();
  assert.match(await field(phone, "Terminal text").inputValue(), /ready-✓/);
  await button(phone.locator(".shell-entry"), "Close").tap();
  await noOverflow(phone);
  await shot(phone, "terminal-phone");
  const laptop = await page(host, 1440, 900);
  await open(laptop);
  await watch(laptop).waitFor();
  await button(laptop, "Take control").click();
  await button(laptop, "Take over").click();
  await control(laptop).waitFor();
  await watch(phone).waitFor();
  await send(laptop, "echo second-device; stty size");
  await shot(laptop, "terminal-desktop");
  await laptop.close();
  await phone.reload();
  await control(phone).waitFor();
  await button(phone, "Paste").tap();
  await field(phone, "Paste text").fill("echo pasted >> once");
  await button(phone, "Insert text").tap();
  await phone.keyboard.press("Enter");
  await until(
    () => fs.readFileSync(join(dir, "once"), "utf8") === "verified\npasted\n",
    "Paste did not reach host"
  );
  // A graceful WebSocket close queues behind buffered input and resize
  // frames. Drain them before emulating an offline link so this exercises
  // the disconnect handler rather than the browser's close timeout.
  await phone.waitForFunction(() => {
    const view = window.sockets.at(-1);
    return view?.readyState === WebSocket.OPEN && view.bufferedAmount === 0;
  });
  await phone.context().setOffline(true);
  await phone.waitForFunction(() => !navigator.onLine);
  await phone.evaluate(() => window.sockets.at(-1).close(4001, "test interruption"));
  await phone.locator("[data-status=error], [data-status=reconnecting]").waitFor();
  await shot(phone, "terminal-disconnected");
  assert((await terms())[0].running);
  await phone.context().setOffline(false);
  await control(phone).waitFor();
  assert.deepEqual(
    (await terms()).map((t) => t.id),
    [shell.id]
  );
  assert.equal(fs.readFileSync(join(dir, "once"), "utf8"), "verified\npasted\n");
  await phone.setViewportSize({ width: 740, height: 355 });
  await delay(200);
  await noOverflow(phone);
  await shot(phone, "terminal-landscape");
  const foot = await phone.locator(".shell-footer").boundingBox();
  assert(foot.y + foot.height <= 356, "Footer outside landscape screen");
  await phone.setViewportSize({ width: 320, height: 680 });
  await noOverflow(phone);
  await button(phone, "Stop terminal").tap();
  await button(phone.locator(".shell-footer"), "Stop").tap();
  await phone.locator("[data-status=exited]").waitFor();
  await until(async () => !(await terms())[0].running);
  await phone.reload();
  await phone.locator("[data-status=exited]").waitFor();
  assert.equal((await terms()).length, 1);
  await shot(phone, "terminal-exited");
  console.log(
    "Persistent shell, terminal ownership, scrollback, background execution, offline recovery, paste, resize, explicit stop and no command replay verified"
  );
});
