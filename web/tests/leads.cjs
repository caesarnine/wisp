// Set up an existing coordinator, a fresh lead and a new default conversation.
// The mock provider runs only when the operator explicitly starts work.
const { showTasks, activate, runLab, assert, until, button, field, noOverflow } = require("./lab.cjs");
runLab("leads", async ({ daemon, pair, page, shot }) => {
  const studio = await daemon("studio");
  const build = await daemon("builder");
  await pair(studio, build);
  const chief = await studio.create({
    title: "Weekly plans",
    workspace: { path: "" },
    permission_mode: undefined,
  });
  assert.equal(chief.permission_mode, "auto");
  const p = await page(studio, 1370, 870, "light", { serviceWorkers: "block" });
  const panel = p.locator("dialog[open]");
  await activate(button(p, "Coordinator settings"));
  await field(panel, "Default conversation").selectOption(chief.session_id);
  await field(panel, "Agent name").fill("Chief");
  await activate(button(panel, "Set as coordinator"));
  await p.waitForURL(new RegExp(chief.session_id));
  await activate(button(p, "New project"));
  await field(panel, "Project machine").selectOption(build.info.node_id);
  await field(panel, "Project name").fill("Payments");
  await activate(button(panel, "Create project"));
  const project = p.locator(".project-line .lead-link").filter({ hasText: "Payments" });
  await activate(button(p, "Edit project Payments"));
  await activate(panel.getByRole("button", {name: /Project lead/}));
  await activate(button(panel, "Create lead"));
  await field(panel, "Agent name").fill("Mira");
  await field(panel, "Conversation title").fill("Invoices");
  await field(panel, "Model").selectOption("mock-deep");
  assert.equal(await field(panel, "Approvals").inputValue(), "auto");
  await shot(p, "create-lead");
  await activate(button(panel, "Create and set as lead"));
  const lead = await until(async () => (await build.call("sessions")).find((s) => s.title === "Invoices"));
  await p.waitForURL(new RegExp(lead.session_id));
  assert.equal(lead.permission_mode, "auto");
  assert.equal(lead.model, "mock-deep");
  const view = () => build.work({ op: "overview" });
  const saved = await view();
  const projectId = saved.projects.items.find((p) => p.name === "Payments").id;
  const id = saved.addresses.leads["project:" + projectId];
  assert.equal(saved.addresses.inboxes[id], lead.session_id);
  assert.equal(saved.tasks[lead.thread_id].project_node, build.info.node_id);
  assert.equal(lead.state, "cold");
  await activate(p.locator(".coordinator-line .lead-link"));
  await p.waitForURL(new RegExp(chief.session_id));
  await activate(project);
  await p.waitForURL(new RegExp(lead.session_id));
  assert.equal((await build.call("sessions")).filter((s) => s.owner_name === "builder").length, 1);
  await activate(button(p, "Edit project Payments"));
  await activate(panel.getByRole("button", { name: /Project lead/ }));
  await activate(button(panel, "Fresh conversation"));
  await field(panel, "Conversation title").fill("Release checks");
  await activate(button(panel, "Create and set as lead"));
  const next = await until(async () =>
    (await build.call("sessions")).find((s) => s.title === "Release checks")
  );
  await p.waitForURL(new RegExp(next.session_id));
  const updated = await view();
  assert.equal(updated.addresses.inboxes[id], next.session_id);
  assert.equal(updated.addresses.bindings[lead.session_id], id);
  assert.equal(updated.addresses.bindings[next.session_id], id);
  assert.equal(updated.agent_names[next.session_id], "Mira");
  const phone = await page(studio, 390, 844, "dark", { serviceWorkers: "block" });
  await showTasks(phone);
  await activate(phone.locator(".project-line .lead-link").filter({ hasText: "Mira" }));
  await phone.waitForURL(new RegExp(next.session_id));
  await noOverflow(phone);
  await shot(phone, "lead-phone");
  assert.match(await phone.locator(".phone-title").innerText(), /Mira/);
  assert(await button(p, "Expand Payments conversations").isVisible());
  await activate(button(p, "New task in Payments"));
  await button(p, "Continue with Mira · builder").waitFor();
  await field(p, "Objective").fill("@Mira What needs review?");
  await activate(p.locator(".existing-agents button").filter({ hasText: "Payments · Mira" }));
  await p.waitForURL(new RegExp(next.session_id));
  await until(async () => (await field(p, "Message agent").inputValue()) === "What needs review?");
  assert.equal((await build.call("sessions")).find((s) => s.session_id === next.session_id).state, "cold");
  await activate(button(p, "New task").first());
  await field(p, "Objective").fill("@Mira Second draft");
  await field(p, "Objective").press("Enter");
  await p.getByText(/already a draft/).waitFor();
  assert.equal(await field(p, "Objective").inputValue(), "@Mira Second draft");
  await field(p, "Objective").fill("");
  await activate(project);
  await p.waitForURL(new RegExp(next.session_id));
  assert.equal(await field(p, "Message agent").inputValue(), "What needs review?");
  await field(p, "Message agent").fill("");
  const coordinator = () => activate(p.locator(".coordinator-line .lead-link"));
  async function direct(action, recipient) {
    await coordinator();
    await p.waitForURL(new RegExp(chief.session_id));
    await activate(button(p, "Direct work"));
    await activate(button(panel, action));
    if (recipient === "worker") await field(panel, "Recipient").selectOption("worker");
    else await field(panel, "Recipient").selectOption({ label: "Payments · Mira · builder" });
  }
  await direct("Inspect");
  await activate(button(panel, "Open conversation"));
  await p.waitForURL(new RegExp(next.session_id));
  assert.equal((await build.call("sessions")).find((s) => s.session_id === next.session_id).state, "cold");
  await direct("Ask");
  await activate(button(panel, "Compose question"));
  await button(p, "Clear route").waitFor();
  assert.equal(await p.locator(".address-from button[aria-pressed=true]").count(), 1);
  await activate(button(p, "Clear route"));
  const objective = "Prepare the release checklist";
  await direct("Assign");
  await field(panel, "Assignment objective").fill(objective);
  await field(panel, "Additional workers").selectOption("1");
  await noOverflow(p);
  await shot(p, "direct-work");
  await activate(button(panel, "Assign work"));
  await button(panel, "View assignment").waitFor();
  const assignments = async () => (await studio.work({ op: "assignments" })).assignments;
  const assigned = (await assignments()).find((a) => a.objective === objective);
  assert.equal(assigned.worker.session_id, next.session_id);
  assert.equal(assigned.slots, 1);
  await activate(button(panel, "Close"));
  await direct("Assign", "worker");
  await field(panel, "Machine").selectOption(build.info.node_id);
  await field(panel, "Agent").selectOption("mock");
  await field(panel, "Model").selectOption("mock-fast");
  assert.equal(await field(panel, "Approvals").inputValue(), "auto");
  await field(panel, "Assignment objective").fill("Review notes");
  await activate(button(panel, "Assign work"));
  await button(panel, "View assignment").waitFor();
  const job = (await assignments()).find((a) => a.objective === "Review notes");
  assert.equal(job.worker.node, build.info.node_id);
  const worker = (await build.call("sessions")).find((s) => s.session_id === job.worker.session_id);
  assert.equal(worker.model, "mock-fast");
  assert.equal(worker.permission_mode, "auto");
  await activate(button(panel, "Close"));
  await direct("Assign");
  await activate(button(panel, "Agent permissions"));
  await activate(button(panel, "Inspect only across projects"));
  await activate(button(panel, "Save agent permissions"));
  await panel.waitFor({ state: "hidden" });
  const command = (command) =>
    studio.work({ op: "team", session_id: chief.session_id, generation: chief.generation, command });
  const policy = (await command({ action: "snapshot" })).coordination;
  assert.deepEqual(policy, {
    message: false,
    assign: false,
    spawn: false,
    control: false,
    read_projects: true,
  });
  await direct("Assign");
  await field(panel, "Assignment objective").fill("Should stay a draft");
  await panel.getByRole("alert").filter({ hasText: "does not allow" }).waitFor();
  assert(await button(panel, "Assign work").isDisabled());
  assert.equal((await assignments()).length, 2);
  await activate(button(panel, "Close"));
  const unfiled = await studio.create({ title: "Daily status", workspace: { path: "" } });
  await activate(button(p, "New project"));
  await field(panel, "Project machine").selectOption(studio.info.node_id);
  await field(panel, "Project name").fill("Platform");
  await activate(button(panel, "Create project"));
  await activate(button(p, "Edit project Platform"));
  await activate(panel.getByRole("button", {name:/Project lead/}));
  await field(panel, "Default conversation").selectOption(unfiled.session_id);
  const checkbox = panel.getByRole("checkbox", { name: /File this task in Platform/ });
  assert(await checkbox.isChecked());
  await field(panel, "Agent name").fill("Nova");
  await activate(button(panel, "Set as lead"));
  await p.waitForURL(new RegExp(unfiled.session_id));
  const filed = await studio.work({ op: "overview" });
  assert.equal(filed.tasks[unfiled.thread_id].project, "Platform");
  assert.equal(filed.agent_names[unfiled.session_id], "Nova");
  assert.equal(
    (await studio.call("sessions")).find((s) => s.session_id === unfiled.session_id).state,
    "cold"
  );
  console.log(
    "Coordinator, remote project, lead rotation, phone, inspect, ask, delegation, policy and filing passed."
  );
});
