// Fail either side of delivery. Reloading or inspecting receipts must
// not create another agent, checkout or prompt.
const { showTasks, runLab, assert, button, field, join, fs, until, noOverflow } = require("./lab.cjs");
runLab("launch", async ({ daemon, repo, page, shot }) => {
  const host = await daemon("studio");
  const dir = repo(join(host.home, "service"));
  const p = await page(host, 320, 720, "dark", { serviceWorkers: "block" });
  await showTasks(p);
  const tap = (name) => button(p, name).first().tap();
  const sessions = () => host.call("sessions");
  const prompts = async (s) =>
    (await host.call("sessions/" + s.session_id + "/events?after_seq=0")).filter(
      (e) => e.kind.type === "prompt_accepted"
    );
  let issue = "before",
    requests = 0,
    lookups = 0;
  await p.route("**/api/work", async (route) => {
    const req = route.request().postDataJSON()?.action;
    if (req.op !== "launch") return route.continue();
    if (!req.plan) {
      lookups++;
      return issue === "offline" ? route.abort() : route.continue();
    }
    requests++;
    if (issue === "before") return route.abort();
    if (issue === "after") {
      const res = await route.fetch();
      assert.equal((await res.json()).status, "complete");
      issue = "offline";
      return route.abort();
    }
    return route.continue();
  });
  const title = "Compare billing options";
  await tap("New task");
  await field(p, "Objective").fill(title);
  await tap("Send objective");
  await field(p, "I checked for this agent in recent tasks").waitFor();
  await noOverflow(p);
  await shot(p, "unknown");
  assert.equal((await sessions()).length, 0);
  await field(p, "I checked for this agent in recent tasks").check();
  await tap("Return to draft");
  assert.equal(await field(p, "Objective").inputValue(), title);
  issue = "after";
  await tap("Send objective");
  await button(p, "Check launch").waitFor();
  const [s] = await sessions();
  assert.equal(s.title, title);
  assert.equal((await prompts(s)).length, 1);
  await shot(p, "offline");
  await p.reload();
  await button(p, "Check launch").waitFor();
  issue = "";
  await tap("Check launch");
  await tap("Open conversation");
  await p.locator(".phone-title").filter({ hasText: title }).waitFor();
  assert.equal(requests, 2);
  assert.equal((await prompts(s)).length, 1);
  const task = (await host.work({ op: "overview" })).tasks[s.thread_id];
  assert.equal(task.objective, title);
  assert.equal(task.project, "");
  assert.equal(task.anchor, s.session_id);
  await tap("Add workspace");
  await tap("service");
  await tap("Use worktree");
  await field(p, "Instructions").fill("Inspect this checkout");
  issue = "after";
  await tap("Start agent");
  await button(p, "Check launch").waitFor();
  await shot(p, "agent-unknown");
  await tap("Close");
  await tap("Add workspace");
  issue = "";
  await tap("Check launch");
  await tap("Open conversation");
  const child = await until(async () => (await sessions()).find((v) => v.parent_session_id === s.session_id));
  await p.waitForURL(new RegExp(child.session_id));
  assert.notEqual(dir, child.workspace_path);
  assert(fs.existsSync(join(child.workspace_path, "readme.md")));
  assert.equal((await prompts(child)).length, 1);
  assert.equal(child.thread_id, s.thread_id);
  assert.equal((await sessions()).length, 2);
  assert.equal(requests, 3);
  assert.equal(lookups, 5);
  await noOverflow(p);
  await shot(p, "recovered");
  await tap("Back to tasks");
  await tap("New task");
  assert.equal(await field(p, "Objective").inputValue(), "");
  console.log(
    "Lost launch, lost reply, reload, and missing agent reply. Three explicit sends, two agents, one task and one prompt each."
  );
});
