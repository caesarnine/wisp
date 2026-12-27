// Real host, isolated Git and command processes. The provider speaks
// Claude's JSON stream and uses the daemon-issued MCP identity.
const { activate, runLab, assert, button, until, fs, join, noOverflow } = require("./lab.cjs");
const { provider } = require("./project-journey.cjs");
function github() {
  const fs = require("node:fs"),
    { execFileSync } = require("node:child_process");
  const args = process.argv.slice(2);
  const file = process.env.HOME + "/pr-status";
  const request = JSON.parse(fs.readFileSync(file, "utf8"));
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
  const branch = git("branch", "--show-current");
  const head = git("rev-parse", "origin/" + branch);
  if (!branch.startsWith("wisp/") || (args[1] === "create" && git("rev-parse", "HEAD") !== head))
    process.exit(4);
  const url = "https://example.test/local/repo/pull/42";
  fs.appendFileSync(file + ".log", JSON.stringify(args) + "\n");
  if (args[1] === "create") {
    if (!args.includes("--draft") || args[args.indexOf("--head") + 1] !== branch) process.exit(5);
    return console.log(url);
  }
  if (args[1] !== "view" || args[2] !== branch) process.exit(6);
  console.log(
    JSON.stringify({
      url,
      title: "Fixture",
      state: request.state || "OPEN",
      number: 42,
      isDraft: true,
      headRefName: branch,
      headRefOid: request.head || head,
      baseRefName: "main",
      reviewDecision: request.review || "",
      statusCheckRollup:
        request.checks === undefined
          ? [{ name: "Test", conclusion: request.ci || "SUCCESS" }]
          : request.checks,
    })
  );
}

async function work(text, call, record) {
  const fs = require("node:fs");
  const { execFileSync } = require("node:child_process");
  const scenario = process.env.WISP_VAR_SCENARIO;
  const repair = text.includes("[Wisp automatic repair");
  record({ scenario, repair, sid: process.env.WISP_SESSION_ID });
  if (scenario === "repair" && repair) fs.writeFileSync("result.txt", "correct");
  if (scenario?.startsWith("pr") || scenario === "dirty") {
    fs.writeFileSync("result.txt", repair ? "corrected\n" : "implemented\n");
    if (scenario.startsWith("pr")) {
      if (scenario === "pr_closed" && repair) {
        fs.writeFileSync(process.env.HOME + "/pr-status", JSON.stringify({ state: "CLOSED" }));
      }
      execFileSync("git", ["add", "result.txt"]);
      execFileSync("git", ["commit", "-qm", repair ? "Fix CI" : "Implement the requested work"]);
    }
  }
  if (["claim", "failed_claim", "pr_assigned", "pr_noci"].includes(scenario)) {
    const receipt = await call("wisp_report", { status: "completed", summary: "I checked both cases." });
    record({ pending: receipt.checks_pending, phase: receipt.report.phase });
  }
  return "Implementation returned for review.";
}

runLab("lifecycle", async ({ daemon, bin, tmp, write, repo, git, page, shot }) => {
  const executable = join(bin, "claude");
  const log = join(tmp, "turns.jsonl");
  const script = join(tmp, "flow.cjs");
  write(script, "module.exports=" + work.toString());
  write(executable, "#!" + process.execPath + "\n(" + provider.toString() + ")();\n");
  fs.chmodSync(executable, 0o755);
  write(log, "");
  const trace = () => fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map(JSON.parse);
  const env = { WISP_CLAUDE_BIN: executable, JOURNEY_FLOW: script, JOURNEY_LOG: log };
  let host = await daemon("workstation", { env });
  host.cli("access", "local", "--allow", "commands");
  const root = repo(join(host.home, "project"));
  const catalog = (command) => host.work({ op: "environments", command });
  const overview = () => host.work({ op: "overview" });
  const get = async (sid) => (await overview()).executions[sid];
  const ready = async (sid, ...states) => {
    let last;
    try {
      return await until(
        async () => {
          last = await get(sid);
          return states.includes(last?.state) && last;
        },
        "Missing " + states,
        16000
      );
    } catch (e) {
      console.log("last state", last, "trace", trace());
      throw e;
    }
  };
  const action = (run, action) =>
    host.work({
      op: "execution",
      session_id: run.id,
      generation: run.generation,
      expected: run.revision,
      action,
    });
  const command = (run, id) =>
    host.work({ op: "check", checkout_id: run.checkouts[0], command: { action: "log", run_id: id } });
  async function save(name, overrides = {}) {
    const expected = (await catalog({ action: "list" })).revision;
    const environment = {
      id: "env_" + name,
      name,
      driver: "claude",
      model: "sonnet",
      folders: [{ path: root, isolated: true }],
      variables: { SCENARIO: name },
      checks: ["test -f readme.md"],
      ...overrides,
    };
    const next = await catalog({ action: "save", expected, environment });
    return { id: environment.id, revision: next.revision };
  }
  const launch = async (name, overrides = {}) => {
    const environment = await save(name, overrides);
    const result = await host.work({
      op: "launch_configured",
      request_id: "run_" + name,
      plan: { driver: "claude", title: name, prompt: "Check both cases", environment },
    });
    if (result.prompt_status !== "accepted" && !overrides.failure) throw Error(JSON.stringify(result));
    return result.session_id;
  };
  await assert.rejects(
    save("direct", { folders: [{ path: root, isolated: false }], retries: 1 }),
    /isolated/
  );
  await assert.rejects(save("budget", { retries: 4 }), /limit/);
  await assert.rejects(save("publish", { publish: true, publish_base: "main", checks: [] }), /verification/);
  const fixed = await launch("repair", {
    checks: ["test -f readme.md", "grep correct result.txt"],
    retries: 1,
  });
  const reviewed = await ready(fixed, "review");
  assert.equal(reviewed.attempts, 1);
  assert(reviewed.verified_at_ms);
  assert.equal(reviewed.verification.length, 4);
  assert.deepEqual(
    (await Promise.all(reviewed.verification.map((id) => command(reviewed, id)))).map(
      (x) => x.output.exit_code
    ),
    [0, 2, 0, 0]
  );
  assert.deepEqual(
    trace()
      .filter((t) => t.sid === fixed)
      .map((t) => t.repair),
    [false, true]
  );
  assert(!fs.existsSync(join(root, "result.txt")));
  const phone = await page(host, 320, 710, "dark");
  const item = phone.locator('[data-id="execution:' + fixed + '"]');
  await button(item, "Open").tap();
  const detail = phone.getByRole("dialog", { name: "Execution details" });
  await detail.getByText(/Checked .*Current/).waitFor();
  await noOverflow(phone);
  await shot(phone, "phone-checks");
  await button(detail, "Mark reviewed").tap();
  const done = await ready(fixed, "completed");
  await button(detail, "Reopen review").waitFor();
  await button(detail, "Close").tap();
  await item.waitFor({ state: "detached" });
  await phone.close();
  await assert.rejects(action(reviewed, "complete"), /another device/);
  const reopened = await action(done, "reopen");
  write(join(reviewed.inputs[0].path, "readme.md"), "Drift");
  await assert.rejects(action(reopened, "complete"), /changed/);
  const exhaust = await launch("exhaust", { checks: ["exit 17"], retries: 1 });
  const failed = await ready(exhaust, "needs_input");
  assert.equal(failed.attempts, 1);
  assert.deepEqual(
    trace()
      .filter((t) => t.sid === exhaust)
      .map((t) => t.repair),
    [false, true]
  );
  assert.match(failed.reason, /exit 17/);
  const drift = await launch("drift", { checks: ["echo edited > changed.txt"] });
  assert.match((await ready(drift, "needs_input")).reason, /inputs changed/);
  console.log("Bounded repair, receipts, fresh-input review and failure escalation passed");
  const desktop = await page(host, 1280, 800);
  const failure = desktop.locator('[data-id="execution:' + exhaust + '"]');
  await activate(button(failure, "Investigate"));
  const details = desktop.getByRole("dialog", { name: "Execution details" });
  await details.getByRole("button").filter({ hasText: "exit 17" }).first().waitFor();
  await shot(desktop, "repair-failed");
  await activate(details.getByRole("button").filter({ hasText: "exit 17" }).first());
  await desktop.locator(".run-output").waitFor();
  await activate(button(desktop, "Execution details").first());
  await details.waitFor();
  await activate(button(details, "Close"));
  await desktop.close();
  const first = await page(host, 1280, 800);
  const second = await page(host, 390, 844);
  const failRow = (p) => p.locator('[data-id="execution:' + exhaust + '"]');
  const ack = (await overview()).acknowledgments["execution:" + exhaust];
  const old = { op: "acknowledge", session_id: exhaust, key: ack.key, expected: 0, acknowledged: true };
  await button(failRow(second), "Acknowledge").waitFor();
  await activate(button(failRow(first), "Acknowledge"));
  await failRow(second).waitFor({ state: "detached", timeout: 5000 });
  await assert.rejects(host.work(old), /Another device/);
  await second.locator(".tab-bar button").nth(2).tap();
  await second.locator(".finished-inbox summary").tap();
  await button(failRow(second), "Reopen").tap();
  await button(failRow(first), "Acknowledge").waitFor({ timeout: 5000 });
  await first.close();
  await second.close();
  await action(failed, "verify");
  const nextFailure = await ready(exhaust, "needs_input");
  assert(nextFailure.revision > failed.revision);
  await assert.rejects(host.work({ ...old, expected: 2 }), /execution changed/);
  assert.equal(
    trace().filter((t) => t.sid === exhaust).length,
    2,
    "A manual check cannot replenish the repair budget"
  );
  console.log("Acknowledgment sync, reopen, stale execution and duplicate operator actions passed");
  const setup = await save("setup", { setup: ['test -f "$HOME/dependency"'] });
  const setupLaunch = await host.work({
    op: "launch_configured",
    request_id: "failed_setup",
    plan: {
      driver: "claude",
      title: "Retry initial setup",
      environment: setup,
      prompt: "Original instruction",
    },
  });
  const preparation = await ready(setupLaunch.session_id, "setup_failed");
  assert(!trace().some((t) => t.scenario === "setup"));
  const repairPhone = await page(host, 390, 844, "light");
  await button(repairPhone.locator('[data-id="execution:' + preparation.id + '"]'), "Investigate").tap();
  write(join(host.home, "dependency"), "installed");
  const retryView = repairPhone.getByRole("dialog", { name: "Execution details" });
  await button(retryView, "Retry setup").tap();
  await ready(preparation.id, "ready");
  await button(retryView, "Open conversation").tap();
  await until(
    async () =>
      (await repairPhone.getByLabel("Message agent", { exact: true }).inputValue()) === "Original instruction"
  );
  assert(!trace().some((t) => t.scenario === "setup"));
  await button(repairPhone, "Send message").tap();
  await ready(preparation.id, "review");
  await repairPhone.close();
  const long = await launch("long", { checks: ["sleep 12"] });
  const live = await until(async () => {
    const r = await get(long);
    return r.active_run && (await overview()).runs[r.active_run] && r;
  });
  await action(live, "stop");
  await ready(long, "stopped");
  await until(async () => !(await overview()).runs[live.active_run]);
  assert.equal((await command(live, live.active_run)).run.status, "stopped");
  console.log("Inspect command, retry setup, preserve unsent draft, cancel running check passed");
  const manager = await host.create({ title: "Lead", workspace: { path: "" } });
  async function direct(name, command) {
    const environment = await save(name, { checks: [command] });
    const job = await host.work({
      op: "team",
      session_id: manager.session_id,
      generation: manager.generation,
      command: {
        action: "direct",
        request: {
          request_id: "receipt_" + name,
          node: host.info.node_id,
          role: "Verify " + name,
          objective: "Check both cases",
          acceptance: "Both examples match",
          environment,
        },
      },
    });
    assert(job.worker, JSON.stringify(job));
    const current = async () =>
      (await host.work({ op: "assignments" })).assignments.find((a) => a.id === job.id);
    const run = await ready(job.worker.session_id, "verifying");
    assert.equal((await current()).report.phase, "running");
    const final = await until(async () => {
      const j = await current();
      return ["completed", "failed"].includes(j.report.phase) && j;
    });
    assert.equal(final.report.evidence.length, 1);
    assert.equal(final.report.evidence[0].run_id, (await get(run.id)).verification[0]);
    return final.report;
  }
  const ok = await direct("claim", "sleep 1 && test -f readme.md");
  assert.equal(ok.phase, "completed");
  assert.equal(ok.evidence[0].exit_code, 0);
  assert.match(ok.summary, /both cases/);
  const bad = await direct("failed_claim", "sleep 1; exit 4");
  assert.equal(bad.phase, "failed");
  assert.equal(bad.evidence[0].exit_code, 4);
  assert.equal(trace().filter((t) => t.pending && t.phase === "running").length, 2);
  console.log("Worker completion claims held until host verification, both pass and fail");
  const sid = await launch("interruption", {
    checks: ['echo attempt >> "$HOME/attempts"; test -f "$HOME/ready" || sleep 12'],
  });
  const running = await until(async () => {
    const r = await get(sid);
    return r.active_run && fs.existsSync(join(host.home, "attempts")) && r;
  });
  await host.stop();
  host = await daemon("workstation", { env });
  let stopped = await ready(sid, "interrupted", "needs_input");
  assert.equal(stopped.verification[0], running.active_run);
  assert.equal(stopped.verified_at_ms, null);
  assert.equal(fs.readFileSync(join(host.home, "attempts"), "utf8"), "attempt\n");
  write(join(host.home, "ready"), "OK");
  await action(stopped, "verify");
  const again = await ready(sid, "review");
  assert.equal(again.verification.length, 2);
  assert.equal(trace().filter((t) => t.sid === sid).length, 1);
  console.log("No replay after restart. Explicit check retry succeeded.");
  const origin = join(host.home, "origin.git");
  git(root, "init", "--bare", "-b", "main", origin);
  git(root, "remote", "add", "origin", origin);
  git(root, "push", "-u", "origin", "main");
  const original = git(root, "rev-parse", "HEAD");
  const gh = join(bin, "gh");
  write(gh, "#!" + process.execPath + "\n(" + github.toString() + ")();\n");
  fs.chmodSync(gh, 0o755);
  const remote = join(host.home, "pr-status");
  const status = (value) => write(remote, JSON.stringify(value));
  const calls = () =>
    fs
      .readFileSync(remote + ".log", "utf8")
      .trim()
      .split("\n")
      .map(JSON.parse);
  const publication = {
    publish: true,
    publish_base: "main",
    archive_merged: true,
    retries: 1,
    checks: ["grep implement result.txt || grep corrected result.txt"],
  };
  status({});
  const dirty = await launch("dirty", publication);
  const refused = await ready(dirty, "needs_input");
  assert.match(refused.reason, /Commit the intended changes/);
  assert(!fs.existsSync(remote + ".log"));
  assert.equal(git(origin, "branch", "--format=%(refname:short)"), "main");
  const published = await launch("pr", publication);
  let pr = await ready(published, "monitoring");
  assert.equal(pr.pr.number, 42);
  assert.equal(pr.pr.head, pr.inputs[0].head);
  assert.equal(pr.pr.head, git(origin, "rev-parse", pr.pr.branch));
  assert.equal(git(origin, "rev-parse", "main"), original);
  assert.equal(calls().length, 1);
  const ui = await page(host, 1440, 900);
  await activate(button(ui, "Automations"));
  await activate(ui.getByRole("button").filter({ hasText: "Waiting for CI and review" }).first());
  await button(ui, "Refresh pull request").waitFor();
  const delivery = ui.getByRole("dialog", { name: "Execution details" });
  await delivery.getByText(/Checked .*Current/).waitFor();
  await delivery
    .getByText(/Check · passed · Exit 0/)
    .first()
    .waitFor();
  await shot(ui, "draft-pr");
  await ui.close();
  const waitForPull = async (id, accept) => {
    let last;
    try {
      return await until(
        async () => {
          last = await get(id);
          return accept(last) && last;
        },
        "Waiting for pull request",
        18000
      );
    } catch (error) {
      console.error(last?.state, last?.reason, "attempts", last?.attempts);
      throw error;
    }
  };
  const refresh = async (current, state) => {
    const start = await action(current, "refresh_pr");
    return waitForPull(current.id, (v) => v.revision > start.revision && v.state === state);
  };
  status({ ci: "FAILURE" });
  await action(pr, "refresh_pr");
  pr = await waitForPull(published, (v) => v.attempts === 1 && v.state === "monitoring");
  assert.equal(git(origin, "show", pr.pr.branch + ":result.txt"), "corrected");
  assert.equal(calls().filter((a) => a[1] === "create").length, 1);
  status({ review: "CHANGES_REQUESTED" });
  pr = await refresh(pr, "needs_input");
  assert.match(pr.reason, /reviewer/);
  status({ head: "incorrect-head", state: "MERGED" });
  pr = await refresh(pr, "needs_input");
  assert.match(pr.reason, /remote pull request changed/);
  const current = async () => (await host.call("sessions")).find((s) => s.session_id === published);
  assert(!(await current()).archived_at_ms);
  status({ state: "MERGED" });
  pr = await refresh(pr, "completed");
  assert((await current()).archived_at_ms);
  assert(fs.existsSync(join(pr.inputs[0].path, "result.txt")));
  assert.equal(git(origin, "rev-parse", "main"), original);
  console.log(
    "Clean verified branch, draft PR, one CI repair, review feedback, head match and safe archival passed"
  );
  await assert.rejects(action(pr, "reopen"), /no longer applies/);
  const assigned = async (name) => {
    status({});
    const environment = await save(name, publication);
    const job = await host.work({
      op: "team",
      session_id: manager.session_id,
      generation: manager.generation,
      command: {
        action: "direct",
        request: {
          request_id: "publish_" + name,
          node: host.info.node_id,
          role: "Review " + name,
          objective: "Implement a targeted change",
          acceptance: "Both examples match",
          environment,
        },
      },
    });
    assert(job.worker, JSON.stringify(job));
    const latest = async () =>
      (await host.work({ op: "assignments" })).assignments.find((a) => a.id === job.id).report;
    const run = await ready(job.worker.session_id, name === "pr_unclaimed" ? "review" : "monitoring");
    return { latest, run };
  };
  const creates = () => calls().filter((a) => a[1] === "create").length;
  const unclaimed = await assigned("pr_unclaimed");
  assert.match(unclaimed.run.reason, /acceptance/);
  assert.equal((await unclaimed.latest()).phase, "returned");
  assert.equal(creates(), 1);
  const confirmed = await action(unclaimed.run, "complete");
  assert.equal(confirmed.state, "completed");
  const tracked = await assigned("pr_assigned");
  assert.equal(creates(), 2);
  assert.equal((await tracked.latest()).phase, "running");
  await host.stop();
  host = await daemon("workstation", { env });
  assert.equal(
    (await tracked.latest()).phase,
    "running",
    "The exact monitoring reservation must survive restart"
  );
  status({ ci: "FAILURE" });
  await action(tracked.run, "refresh_pr");
  const repaired = await waitForPull(tracked.run.id, (r) => r.attempts === 1 && r.state === "monitoring");
  assert.notEqual(repaired.pr.head, tracked.run.pr.head);
  assert.equal(repaired.pr.head, git(origin, "rev-parse", repaired.pr.branch));
  assert.equal(creates(), 2);
  assert.equal((await tracked.latest()).phase, "running");
  status({ ci: "SKIPPED" });
  const skipped = await refresh(repaired, "monitoring");
  assert.equal((await tracked.latest()).phase, "running");
  status({ ci: "SUCCESS" });
  const green = await refresh(skipped, "monitoring");
  const finalReport = async (worker) =>
    until(
      async () => {
        const report = await worker.latest();
        return report.phase !== "running" && report;
      },
      "CI was refreshed but the assignment never finished",
      5000
    );
  const report = await finalReport(tracked);
  assert.equal(report.phase, "completed");
  assert.match(report.summary, /CI passed/);
  assert.equal(report.evidence[0].run_id, repaired.verification.at(-1));
  status({ state: "MERGED" });
  await refresh(green, "completed");
  assert.deepEqual(await tracked.latest(), report, "Do not duplicate the final report on merge");
  console.log(
    "No draft without an acceptance claim. Assigned monitoring survived restart and reported once after CI repair."
  );
  const noChecks = await assigned("pr_noci");
  status({ checks: [] });
  let noCI = await refresh(noChecks.run, "monitoring");
  assert.equal((await noChecks.latest()).phase, "running");
  status({ checks: [], review: "APPROVED" });
  noCI = await refresh(noCI, "monitoring");
  assert.match((await finalReport(noChecks)).summary, /approved without CI results/);
  await action(noCI, "stop");
  status({});
  const closed = await ready(await launch("pr_closed", publication), "monitoring");
  status({ ci: "FAILURE" });
  const blocked = await refresh(closed, "needs_input");
  assert.match(blocked.reason, /closed/);
  assert.equal(
    git(origin, "rev-parse", closed.pr.branch),
    closed.pr.head,
    "A closed PR must not receive the repair"
  );
  assert.equal(creates(), 4);
  assert.equal(git(origin, "rev-parse", "main"), original);
  console.log("Approval with no CI, skipped checks and remote closure before a repair push passed");
});
