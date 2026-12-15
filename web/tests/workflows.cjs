// Run with a current debug build of wisp and Playwright available to Node.
const { chromium } = require("playwright");
const { mkdtempSync, writeFileSync, mkdirSync, rmSync } = require("node:fs");
const { spawn, execFileSync } = require("node:child_process");
const { join, resolve } = require("node:path");
const { tmpdir } = require("node:os");
const { createServer } = require("node:net");
const { setTimeout: delay } = require("node:timers/promises");
const assert = require("node:assert/strict");
const tmp = mkdtempSync(join(tmpdir(), "wisp-work-"));
const repo = join(tmp, "repo");
mkdirSync(repo);
writeFileSync(join(repo, "report.txt"), "example");
const children = [];
const binary = resolve(__dirname, "../../target/debug/wisp");
async function api(url, body) {
  const response = await fetch(url, body ? {
    method:"POST", headers:{"content-type":"application/json"}, body:JSON.stringify(body),
  } : {});
  if (!response.ok) throw new Error(url + " " + await response.text());
  return response.json();
}
async function daemon(name) {
  const server = createServer();
  await new Promise(ok => server.listen(0, "127.0.0.1", ok));
  const addr = "127.0.0.1:" + server.address().port;
  await new Promise(ok => server.close(ok));
  const home = join(tmp,name);
  mkdirSync(home);
  const proc = spawn(binary, ["daemon","--local-only","--bind",addr,"--node-name",name,"--db",join(home,"db")],
    {cwd:repo, env:{HOME:home, PATH:"/usr/bin:/bin"},stdio:["ignore","ignore","inherit"]});
  children.push(proc);
  const url = "http://" + addr;
  for (let i=0; i<150 && proc.exitCode === null; ++i) {
    await delay(100);
    const info = await api(url + "/api/info").catch(() => null);
    if (info) return {url, ...info};
  }
  throw new Error("Could not start isolated daemon " + name);
}
let browser;
let page;
const shot = name => process.env.WISP_SHOTS && page.screenshot({path:join(process.env.WISP_SHOTS,name+".png")});
async function exercise() {
  const laptop = await daemon("laptop");
  const cluster = await daemon("staging");
  const { ticket } = await api(laptop.url+"/api/pair", {role:"server"});
  await api(cluster.url+"/api/join", {ticket});
  const cli = (...args) => JSON.parse(execFileSync(binary, ["--daemon", cluster.url, ...args],
    {env:{HOME:tmp,PATH:"/usr/bin:/bin"},encoding:"utf8"}));
  assert.equal(cli("profile","--description","Staging worker").profile.description,"Staging worker");
  assert.equal(cli("access",laptop.node_id.slice(0,14)).commands,false);
  assert.equal(cli("access",laptop.node_id,"--allow","commands").commands,true);
  const create = props => api(laptop.url+"/api/sessions", {
    driver:"mock", workspace:{path:repo}, permission_mode:"ask", ...props,
  });
  const root = await create({title:"Trace slow requests"});
  const child = await create({title:"Inspect logs", thread_id:root.thread_id, parent_session_id:root.session_id});
  const remote = await create({title:"Check database", thread_id:root.thread_id, parent_session_id:child.session_id,
    node_id:cluster.node_id, initial_prompt:"Run a deploy check"});
  browser = await chromium.launch({executablePath:process.env.CHROME_BIN, headless:true});
  // Render a long edit against the pending test decision without authorizing
  // the fixture. The unmodified request is handled in the desktop test below.
  const phone = await browser.newPage({viewport:{width:393,height:852}, isMobile:true, hasTouch:true});
  phone.setDefaultTimeout(8000);
  const oldText = Array.from({length: 31}, (_, i) => "old line " + i).join("\n");
  const newText = "a".repeat(240) + "\n" + Array.from({length:60}, (_, i) => "new line " + i).join("\n");
  await phone.route("**/api/sessions/" + remote.session_id + "/approvals", async route => {
    const response = await route.fetch();
    const approvals = await response.json();
    await route.fulfill({response, json: approvals.map(a => ({
      ...a, tool:"Edit", summary:"report.txt", prompt_kind:{kind:"tool_permission"},
      args:{ file_path:join(repo,"report.txt"), old_string:oldText, new_string:newText, replace_all:true },
    }))});
  });
  await phone.goto(laptop.url);
  await phone.locator(".w-decisions button").first().click();
  const preview = phone.getByRole("region", {name:"Proposed changes"});
  await preview.waitFor();
  assert.match(await preview.textContent(), /Replace all matches/);
  assert.match(await preview.textContent(), /old line 30/);
  assert.match(await preview.textContent(), /new line 59/);
  assert(await preview.evaluate(el => [el, ...el.querySelectorAll("div")].every(d => d.scrollWidth <= d.clientWidth + 1)));
  await phone.getByRole("button",{name:"Raw JSON"}).click();
  await phone.getByRole("button",{name:"Hide JSON"}).waitFor();
  await phone.close();
  page = await browser.newPage({viewport:{width:1440,height:900}});
  const errors = [];
  page.on("pageerror", err => { errors.push(err); console.error(err); });
  page.setDefaultTimeout(8000);
  const button = name => page.getByRole("button", {name,exact:true});
  const text = name => page.getByText(name, {exact:true}).first();
  await page.goto(laptop.url);
  await text("Trace slow requests").click();
  await page.locator(".w-decisions button").waitFor();
  await shot("inbox");
  await page.locator(".w-decisions button").click();
  await page.locator("dialog").getByText("Allow once",{exact:true}).click();
  await page.locator("dialog").waitFor({state:"detached"});
  assert.match(await page.locator(".w-agents button[aria-current=true]").first().innerText(), /laptop/);
  const tabs = page.locator(".w-task-bar .w-agents button");
  const composer = page.locator("main textarea").last();
  await composer.fill("local draft only");
  const image = await page.locator("main").screenshot();
  await page.locator('main input[type=file]').first().setInputFiles({name:"local.png",mimeType:"image/png",buffer:image});
  await tabs.nth(1).click();
  assert.equal(await composer.inputValue(),"");
  assert.equal(await button("Remove image").count(),0);
  await tabs.first().click();
  await button("Remove image").waitFor();
  assert.equal(await composer.inputValue(),"local draft only");
  await button("Remove image").click();
  assert.equal(await button("Agents").count(),0);
  await button("Automations").click();
  await button("New rule").click();
  assert.equal(await page.getByLabel("Deliver to").inputValue(),root.session_id);
  await button("Recurring").click();
  await page.getByLabel("Message",{exact:true}).fill("Summarize overnight traces");
  await button("Save schedule").click();
  await text("Schedule saved").waitFor();
  await button("Pause rule").click();
  await button("Resume rule").waitFor();
  await button("Resume rule").click();
  await button("Pause rule").waitFor();
  await button("New rule").click();
  await button("Topic").click();
  await page.getByLabel("Topic",{exact:true}).fill("traces/*");
  await page.getByLabel("Stop after the first match").check();
  await button("Subscribe").click();
  await text("Subscribed").waitFor();
  await shot("automations");
  await page.setViewportSize({width:393,height:852});
  await page.waitForTimeout(200);
  await shot("phone-automations");
  assert(await page.locator("dialog").evaluate(d=>d.scrollWidth<=d.clientWidth+1));
  await page.setViewportSize({width:1440,height:900});
  await page.locator("dialog").getByRole("button",{name:"Cancel rule"}).first().click();
  await button("Confirm removal").click();
  await page.locator("dialog").getByRole("button",{name:"Cancel rule"}).click();
  await button("Confirm removal").click();
  await text("Wake an agent when it matters").waitFor();
  await page.keyboard.press("Escape");
  assert.equal(await composer.inputValue(),"local draft only");
  await button("Machines").first().click();
  await page.locator(".w-profile").last().click();
  await page.getByLabel("Capabilities").fill("staging-db-read, arm64");
  await button("Save profile").click();
  await text("Saved").waitFor();
  await page.keyboard.press("Escape");
  await button("Task").first().click();
  await button("Edit task").click();
  await page.getByLabel("Project",{exact:true}).fill("Checkout");
  await page.getByLabel("Next steps").fill("Compare traces");
  await page.getByLabel("Pin in project").check();
  await button("Save task").click();
  await button("Capture revision").click();
  await page.getByLabel("Review notes").fill("Reproduced on laptop");
  await button("Record result").click();
  await text("Reproduced on laptop").waitFor();
  await page.getByLabel("Artifact file").fill("report.txt");
  await button("Publish").click();
  await text("report.txt").waitFor();
  await button("Projects").click();
  await page.waitForTimeout(200);
  await shot("task");
  await button("Continue with another agent").click();
  await page.getByLabel("Required capability").selectOption("staging-db-read");
  assert.equal(await page.getByRole("combobox",{name:"Machine",exact:true}).inputValue(), cluster.node_id);
  const models = page.getByRole("combobox",{name:"Model",exact:true});
  assert.match(await models.locator("option").first().innerText(), /Automatic.*Mock Balanced/);
  await models.selectOption("mock-deep");
  await page.getByLabel("Required capability").selectOption("");
  await page.getByRole("combobox",{name:"Machine",exact:true}).selectOption(laptop.node_id);
  assert.equal(await models.inputValue(), "");
  await page.getByLabel("Required capability").selectOption("staging-db-read");
  await models.selectOption("mock-fast");
  assert.equal(await page.getByLabel("Context and instructions").inputValue(),"");
  await button("Insert task notes and reviews").click();
  const handoff = await page.getByLabel("Context and instructions").inputValue();
  assert.match(handoff,/Compare traces/);
  assert.doesNotMatch(handoff,/Inspect logs|Check database|@staging/);
  await page.getByRole("combobox",{name:"Workspace",exact:true}).selectOption("copy");
  await page.getByRole("textbox",{name:"Destination folder"}).fill(repo);
  await page.getByLabel("Session title").fill("Remote validation");
  await page.getByLabel("Context and instructions").fill("Compare traces");
  await page.locator("dialog").evaluate(el => el.scrollTop = 0);
  assert.ok(await button("Start agent").evaluate(el =>
    el.getBoundingClientRect().bottom <= el.closest("dialog").getBoundingClientRect().bottom
  ), "Start agent should be fully visible on desktop");
  await shot("continue");
  await button("Start agent").click();
  await page.locator("dialog").waitFor({state:"detached"});
  const spawned = (await api(cluster.url+"/api/sessions")).find(s => s.title === "Remote validation");
  assert.equal(spawned.model, "mock-fast");
  assert.equal(spawned.thread_id,root.thread_id);
  assert.equal(spawned.owner_node,remote.owner_node);
  assert.notEqual(spawned.workspace_path, repo);
  await tabs.first().click();
  assert.equal(await composer.inputValue(), "local draft only");
  assert.equal(await page.locator("main").getByText("Linked Sessions", {exact:true}).count(), 1);
  assert.doesNotMatch(await page.locator("main").innerText(), /Compare traces/);
  await button("More session actions").click();
  await text("Move to machine…").click();
  await button("Check destination").click();
  await button("Move session").click();
  await text('Move "Trace slow requests"').waitFor({state:"hidden"});
  const moved = (await api(cluster.url+"/api/sessions")).find(s => s.session_id === root.session_id);
  assert.equal(moved.generation,2);
  const migration = page.locator(".w-transfer").filter({hasText:"Moved from laptop to staging"}).last();
  await migration.locator("summary").waitFor();
  assert.equal(await migration.locator("div").isVisible(),false);
  await migration.locator("summary").click();
  assert.match(await migration.innerText(),/Session migrated from/);
  await page.setViewportSize({width:390,height:844});
  await page.reload();
  await text("Checkout").waitFor();
  await text("Trace slow requests").click();
  await page.locator(".w-mobile-switch").click();
  await page.getByRole("dialog",{name:"Conversations"}).getByText("Trace slow requests",{exact:true}).click();
  await shot("mobile");
  await page.locator(".w-task-bar button").first().click();
  await text("Compare traces").waitFor();
  await shot("mobile-task");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  await page.close();
  await exerciseInbox(laptop, cluster, create, errors);
  assert.deepEqual(errors,[]);
  console.log("CLI profiles and permissions, nested decisions, draft isolation, task notes, reviews, artifacts, remote continuation, move and phone layout passed");
}
async function exerciseInbox(laptop, cluster, create, errors) {
  const root = await create({title:"Improve classification"});
  const linked = {thread_id:root.thread_id, node_id:cluster.node_id};
  const child = await create({...linked, title:"Evaluate checkpoints", parent_session_id:root.session_id});
  const remote = await create({...linked, title:"Plan validation split", parent_session_id:child.session_id});
  page = await browser.newPage({viewport:{width:1440,height:900}});
  const phone = await browser.newPage({viewport:{width:393,height:852}, isMobile:true, hasTouch:true});
  for (const client of [page,phone]) {
    client.on("pageerror", err => { errors.push(err); console.error(err); });
    client.setDefaultTimeout(15000);
    await client.goto(laptop.url);
    await client.getByText(root.title,{exact:true}).first().waitFor();
  }
  const button = (name, client=page) => client.getByRole("button",{name,exact:true});
  const ready = client => client.getByRole("region",{name:"Ready",exact:true});
  const sidebar = page.locator("aside").first();
  const result = (session, client=page) => ready(client).getByText(session.title,{exact:true});
  const selected = session => page.locator(".w-agents button[aria-current=true]").filter({hasText:session.title}).first().waitFor();
  const search = page.getByLabel("Filter sessions");
  await search.fill(child.title);
  await sidebar.getByText(child.title,{exact:true}).waitFor();
  assert.equal(await sidebar.getByText(remote.title,{exact:true}).count(),0);
  await shot("search");
  await search.fill("staging-db-read");
  await sidebar.getByText(remote.title,{exact:true}).waitFor();
  await button("Machines").first().click();
  await sidebar.getByText(remote.title,{exact:true}).waitFor();
  assert.equal(await sidebar.getByText(root.title,{exact:true}).count(),0);
  await shot("capabilities");
  await button("Inbox").first().click();
  await search.fill("");

  // Two completions in a single tree must remain independently actionable.
  for (const session of [child,remote]) {
    await api(laptop.url+"/api/sessions/"+session.session_id+"/prompt",{text:"Compare validation metrics"});
    for (const client of [page,phone]) await result(session,client).waitFor();
  }
  await shot("ready");
  if (process.env.WISP_SHOTS) await phone.screenshot({path:join(process.env.WISP_SHOTS,"phone-ready.png")});
  await result(remote).click();
  await selected(remote);
  await result(remote).waitFor({state:"hidden"});
  await result(child).waitFor();
  await page.getByText("Automatic model",{exact:true}).waitFor();
  await page.getByText("Auto effort",{exact:true}).waitFor();
  await shot("result");
  await result(remote,phone).click();
  await phone.locator("header").getByText(remote.title,{exact:true}).first().waitFor();
  await button("More options",phone).click();
  await button("Remind me…",phone).click();
  assert.equal(await phone.getByLabel("Deliver to").inputValue(),remote.session_id);
  await phone.keyboard.press("Escape");
  await button("Back to Inbox",phone).click();
  await result(remote,phone).waitFor({state:"hidden"});
  await result(child,phone).waitFor();
  await phone.close();
  await button("More session actions").click();
  await button("Remind me…").click();
  assert.equal(await page.getByLabel("Owner machine").inputValue(),cluster.node_id);
  assert.equal(await page.getByLabel("Deliver to").inputValue(),remote.session_id);
  await page.getByLabel("Message",{exact:true}).fill("Compare the second split");
  await button("Save schedule").click();
  await page.getByText("Schedule saved",{exact:true}).waitFor();
  await page.keyboard.press("Escape");
  await button("Automations").click();
  assert.equal(await page.getByLabel("Show rules on").inputValue(),"");
  const rules = page.getByRole("region",{name:"staging automations"});
  await rules.getByText("Compare the second split",{exact:true}).waitFor();
  await shot("reminder");
  await button("Pause rule",rules).click();
  await button("Resume rule",rules).waitFor();
  await button("Cancel rule",rules).click();
  await button("Confirm removal",rules).click();
  await page.getByText("Wake an agent when it matters").waitFor();
  await page.keyboard.press("Escape");
  await result(child).click();
  await selected(child);
  await result(child).waitFor({state:"hidden"});
  // Use a real cross-node envelope and pending decision. Only the browser
  // sees a synthetic Claude tool request. Deny the original mock request.
  const approvals = "/api/sessions/"+remote.session_id+"/approvals";
  const reply = "Validation accuracy was 93%.";
  let ask;
  await page.route("**"+approvals, async route => {
    const response = await route.fetch();
    const original = await response.json();
    const receipt = await ask;
    await route.fulfill({response,json:original.map(a => ({
      ...a, tool:"mcp__wisp__wisp_reply", summary:"Reply via Wisp",
      args:{target_session:root.session_id,correlation_id:receipt.msg_id,message:reply},
    }))});
  });
  ask = api(laptop.url+"/api/envelopes", {
    from_session_id:root.session_id, to_session_id:remote.session_id, body:"Check the deploy plan",
  });
  const receipt = await ask;
  await page.locator(".w-decisions").getByText("Reply to "+root.title+" · @laptop").waitFor();
  assert.equal(await button("Review reply").count(),0);
  await page.locator(".w-agents button").filter({hasText:root.title}).click();
  await button("Review reply").waitFor();
  assert.equal(await page.getByRole("region",{name:"Needs you"}).count(),0);
  assert.equal(await page.locator(".w-task-bar").getByRole("button",{name:"Review 1"}).count(),0);
  await shot("reply-pending");
  await page.setViewportSize({width:393,height:852});
  await button("Review reply").waitFor();
  await shot("phone-reply");
  await button("Review reply").click();
  await page.getByRole("region",{name:"Proposed message"}).getByText(reply,{exact:true}).waitFor();
  await page.keyboard.press("Escape");
  await page.setViewportSize({width:1440,height:900});
  const [pending] = await api(cluster.url+approvals);
  await api(cluster.url+approvals+"/"+pending.approval_id, {decision:{type:"deny",reason:"Test only"}});
  await button("Review reply").waitFor({state:"hidden"});
  await api(cluster.url+"/api/envelopes", {
    from_session_id:remote.session_id, to_session_id:root.session_id, body:reply, correlation_id:receipt.msg_id,
  });
  await page.getByRole("button",{name:/^View reply/}).click();
  await page.getByRole("button",{name:/^View original message/}).click();
  await shot("replied");
  console.log("Approval routing, sender and recipient preview, two-way reply links passed");
  console.log("Direct nested Ready results, independent read state, capability and child search, remote reminders passed");
}
exercise().catch(async err => {
  console.error(err);
  if (page) {
    console.error((await page.locator("body").innerText()).slice(-1200));
    await shot("failure");
  }
  process.exitCode=1;
}).finally(async () => {
  await browser?.close();
  for (const child of children) {
    if (child.exitCode === null && child.kill()) await new Promise(ok => child.once("exit",ok));
  }
  rmSync(tmp,{recursive:true,force:true});
});
