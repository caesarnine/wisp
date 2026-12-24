// Keep optional test dependencies out of the production web application.
// npm --prefix web run test:ui -- core daily delivery refinement
const { spawnSync } = require("node:child_process");
const { join, resolve } = require("node:path");
const { existsSync, mkdirSync } = require("node:fs");

const root = resolve(__dirname, "../..");
const groups = {
  core: ["navigation", "cli", "decisions", "ownership", "checkout", "objective", "launch", "projects", "workflows"],
  daily: [
    "files",
    "locations",
    "folders",
    "storage",
    "continuity",
    "terminal",
    "preview",
    "reading",
    "follow",
    "suggestions",
    "collaboration",
    "team",
    "messages",
    "discussions",
    "delegation",
  ],
  delivery: ["transfer", "moved-draft", "git", "merge", "branches", "checks", "reruns", "receipts", "billing"],
  refinement: ["back", "setup", "install", "large", "scale", "archive", "accessibility", "site", "benchmark", "capture"],
  direct: ["direct", "pairing", "reconnect", "capture", "merge", "billing", "collaboration", "team"],
  webkit: ["direct", "billing", "messages", "discussions", "collaboration", "delegation", "team", "site"],
};
const requested = process.argv.slice(2);
if (!requested.length) requested.push("core", "daily", "delivery", "refinement");
const suites = requested.includes("all") ? Object.keys(groups) : requested;
for (const group of suites)
  if (!Object.hasOwn(groups, group)) {
    console.error("Choose one or more groups from " + Object.keys(groups).join(", ") + " or all.");
    process.exit(2);
  }
const env = { ...process.env };
for (const k of [
  "WISP_WEB_DIST",
  "WISP_DIRECT",
  "WISP_TEMPORARY",
  "WISP_KEYBOARD",
  "WISP_ENGINE",
  "WISP_AUDIT_ONLY",
])
  delete env[k];
if (!env.WISP_PREVIOUS_BIN && suites.includes("core"))
  console.warn("No previous binary supplied. Navigation tests will restart with the current build.");
if (suites.includes("refinement") && !env.WISP_AXE_PATH) {
  try {
    env.WISP_AXE_PATH = require.resolve("axe-core/axe.min.js");
  } catch {
    throw new Error("Install axe-core or set WISP_AXE_PATH to run the accessibility suite.");
  }
}
if (suites.some((g) => g === "direct" || g === "webkit")) {
  const relay = env.IROH_RELAY_BIN || join(root, "target/debug/iroh-relay");
  if (!existsSync(relay)) throw new Error("Set IROH_RELAY_BIN to the iroh-relay executable.");
  if (!existsSync(join(root, "web/src/wasm/wisp_wasm_bg.wasm")))
    throw new Error("Run npm --prefix web run build:wasm first.");
}
if (env.WISP_PREVIOUS_BIN) groups.core.push("legacy");
const failures = [];
let total = 0;
for (const group of suites)
  for (const spec of groups[group]) {
    const name = group + "/" + spec;
    total++;
    const child = { ...env };
    if (group === "direct" || group === "webkit") child.WISP_DIRECT = "1";
    if (group === "webkit")
      Object.assign(child, { WISP_ENGINE: "webkit", WISP_TEMPORARY: "1", WISP_KEYBOARD: "1" });
    if (env.WISP_SHOTS) {
      child.WISP_SHOTS = resolve(env.WISP_SHOTS, name);
      mkdirSync(child.WISP_SHOTS, { recursive: true });
    }
    console.log("\nRunning " + name);
    const outcome = spawnSync(process.execPath, [join(__dirname, spec + ".cjs")], {
      env: child,
      cwd: root,
      stdio: "inherit",
    });
    if (outcome.signal) {
      console.error("Interrupted by " + outcome.signal);
      process.exit(1);
    }
    if (outcome.error || outcome.status !== 0) failures.push(name);
  }
console.log("\n" + (total - failures.length) + " of " + total + " passed");
if (failures.length) {
  console.error("Failed " + failures.join(", "));
  process.exitCode = 1;
}
