// These are two real Wisp daemons. Only the driver and the lost browser
// response are simulated. All edits, commits, worktrees and Iroh pulls are real.
const { showTasks, runLab, assert, until, button, field, noOverflow, fs, join } = require("./lab.cjs");

runLab("transfer", async ({ daemon, pair, git, repo, write, page, shot }) => {
  const studio = await daemon("studio"),
    staging = await daemon("staging");
  await pair(studio, staging);
  const [api, web] = ["payments-api", "web-app"].map((name) => {
    const dir = repo(join(studio.home, name), {
      "index.ts": "original\n",
      "main.ts": name + "\n",
      ".gitignore": "ignore\n",
    });
    const dest = join(staging.home, name);
    git(staging.home, "clone", "-q", dir, dest);
    write(join(dir, "index.ts"), "staged " + name + "\n");
    git(dir, "add", "index.ts");
    write(join(dir, "index.ts"), "latest " + name + "\n");
    write(join(dir, "main.ts"), "unrelated\n");
    write(join(dir, "notes.txt"), "private\n");
    write(join(dir, "run.sh"), "true\n");
    write(join(dir, "ignore"), "do not send");
    return { dir, dest, name };
  });
  const root = await studio.create({ title: "Add subscription billing", workspace: { path: api.dir } });
  await studio.create({
    title: "Frontend",
    workspace: { path: web.dir },
    thread_id: root.thread_id,
    parent_session_id: root.session_id,
  });
  const phone = await page(studio, 320, 714, "dark", { serviceWorkers: "block" });
  await showTasks(phone);
  const dialog = phone.getByRole("dialog");
  const tap = (name) => button(dialog, name).tap();
  const task = async () => {
    await phone.locator(".task-link").filter({ hasText: root.title }).first().tap();
    await button(phone, "Switch agent").tap();
    await dialog.locator(".w-work-row").first().tap();
  };
  const enter = async (mode) => {
    await button(phone, "Hand off work").first().tap();
    await tap(mode);
  };
  const sessions = async () =>
    (await staging.call("sessions")).filter((s) => s.owner_node === staging.info.node_id);
  const one = async (label) => dialog.getByText(label, { exact: true }).first().waitFor();
  const fit = async (name) => {
    await noOverflow(phone);
    assert(await dialog.evaluate((d) => d.scrollWidth <= d.clientWidth + 1), "Dialog overflow at " + name);
    await shot(phone, name);
  };
  await task();
  await enter("Send current changes");
  await field(dialog, "Include web-app on studio").check();
  await dialog.locator(".transfer-pick").first().tap();
  await field(dialog, "Send main.ts").uncheck();
  await field(dialog, "Send run.sh").check();
  assert.equal(await field(dialog, "Send notes.txt").isChecked(), false);
  await fit("select");
  await tap("Use selection");
  await button(dialog, "Browse").first().tap();
  await tap(api.name);
  await tap("Use this checkout");
  await field(dialog, "Destination for web-app").fill(api.dest); // deliberately wrong checkout
  await field(dialog, "Context and instructions").fill("Run the subscription checks");
  await tap("Review handoff");
  await dialog.getByRole("alert").first().waitFor();
  assert.match(await dialog.innerText(), /missing the base commit/);
  await fit("blocked");
  await tap("Edit selection");
  await field(dialog, "Destination for web-app").fill(web.dest);
  await tap("Review handoff");
  await button(dialog, "Start 2 agents").waitFor();
  assert.match(await dialog.innerText(), /Partially staged/);
  await fit("confirm");
  // The second destination goes away after preflight.
  fs.renameSync(web.dest, web.dest + ".away");
  await tap("Start 2 agents");
  await button(dialog, "Retry remaining").waitFor();
  await fit("partial");
  assert.match(await dialog.innerText(), /1 of 2 sent/);
  const first = await sessions();
  assert.equal(first.length, 1);
  const path = first[0].workspace_path;
  assert.equal(git(path, "show", ":index.ts"), "staged payments-api");
  assert.equal(fs.readFileSync(join(path, "index.ts"), "utf8"), "latest payments-api\n");
  assert.equal(fs.readFileSync(join(path, "main.ts"), "utf8"), "payments-api\n");
  assert.equal(fs.existsSync(join(path, "notes.txt")), false);
  assert.equal(fs.existsSync(join(path, "run.sh")), true);
  assert.equal(fs.existsSync(join(path, "ignore")), false);
  assert.equal(git(api.dest, "status", "--porcelain"), "");
  fs.renameSync(web.dest + ".away", web.dest);
  await tap("Retry remaining");
  await button(dialog, "Review handoff").waitFor();
  assert.equal(await field(dialog, "Destination folder").inputValue(), web.dest);
  await tap("Review handoff");
  await tap("Start agent");
  await one("Open agent");
  await tap("Done");
  assert.equal((await sessions()).length, 2);
  assert(
    (await sessions()).every((s) => s.thread_id === root.thread_id && s.parent_session_id === root.session_id)
  );
  let drop = "receive",
    calls = 0;
  let pause,
    receives = 0,
    noRequest = false;
  await phone.route("**/api/work", async (route) => {
    const op = route.request().postDataJSON()?.action;
    if (op?.command?.action === "receive") {
      receives++;
      if (noRequest) {
        noRequest = false;
        await route.abort();
        return;
      }
      if (pause) {
        const received = await route.fetch();
        await pause;
        await route.fulfill({ response: received });
        return;
      }
    }
    if (drop && (op?.command?.action === drop || op?.op === drop)) {
      drop = "";
      calls++;
      await route.fetch();
      await route.abort();
    } else await route.continue();
  });
  await enter("Start clean");
  assert.equal(await field(dialog, "Destination folder").inputValue(), api.dest);
  await field(dialog, "Context and instructions").fill("");
  await tap("Review handoff");
  await tap("Start agent");
  await button(dialog, "Check outcome").waitFor();
  await fit("unknown");
  await phone.reload();
  await button(phone, "Hand off work").first().waitFor();
  await enter("Start clean");
  await tap("Check outcome");
  await one("Open agent");
  const clean = await sessions();
  assert.equal(clean.length, 3);
  assert.equal(clean.filter((s) => git(s.workspace_path, "status", "--porcelain") === "").length, 1);
  await tap("Done");
  // Drop a request before delivery. Missing receipts are not safe to retry.
  noRequest = true;
  await enter("Start clean");
  await tap("Review handoff");
  await tap("Start agent");
  await tap("Check outcome");
  await dialog.getByText(/No receipt found/).waitFor();
  await dialog.getByLabel(/I checked the agents/).check();
  await tap("Dismiss without sending");
  assert.equal(receives, 2);
  assert.equal((await sessions()).length, 3);

  // The current transfer remains live. The user can prevent subsequent
  // sends, and the next attempt must contain only the untouched item.
  let resume;
  pause = new Promise((ok) => {
    resume = ok;
  });
  await enter("Start clean");
  await field(dialog, "Include web-app on studio").check();
  await field(dialog, "Context and instructions").fill("");
  await tap("Review handoff");
  await tap("Start 2 agents");
  await tap("Cancel remaining");
  await fit("cancel");
  resume();
  pause = undefined;
  await button(dialog, "Retry remaining").waitFor();
  assert.equal(receives, 3);
  assert.equal((await sessions()).length, 4);
  await tap("Retry remaining");
  assert.equal(await field(dialog, "Destination folder").inputValue(), web.dest);
  await tap("Review handoff");
  await tap("Start agent");
  await one("Open agent");
  await tap("Done");
  assert.equal(receives, 4);
  assert.equal((await sessions()).length, 5);
  await enter("Move this session");
  await tap("Check destination");
  await button(dialog, "Move session").waitFor();
  await fit("move");
  write(join(api.dir, "late.txt"), "late edit\n");
  await tap("Move session");
  await button(dialog, "Check outcome").waitFor();
  await tap("Check outcome");
  await dialog.getByText(/original host still owns/).waitFor();
  assert.equal((await sessions()).length, 5);
  await tap("Check destination");
  await button(dialog, "Move session").waitFor();
  drop = "move_confirmed";
  await tap("Move session");
  await tap("Check outcome");
  await dialog.waitFor({ state: "detached" });
  const moved = await until(async () =>
    (await sessions()).find((s) => s.session_id === root.session_id && s.generation === 2)
  );
  assert.equal(moved.thread_id, root.thread_id);
  assert.equal((await sessions()).length, 6);
  assert.equal(calls, 2);
  assert.equal(fs.readFileSync(join(moved.workspace_path, "late.txt"), "utf8"), "late edit\n");
  assert.equal(fs.existsSync(join(api.dir, "late.txt")), true);
  await shot(phone, "returned");
  console.log(
    "320px phone · selection, partial failure, cancel remaining, retry remaining, missing receipt, lost response, clean checkout, stale move confirmation and ownership reconciliation."
  );
});
