const { fs, join, assert } = require("./lab.cjs");
const { setupAgent } = require("./agent.cjs");
const { setupProvider } = require("./provider.cjs");

async function pricingScreenshot(browser) {
  const mock = await browser.newPage({ viewport: { width: 360, height: 430 } });
  await mock.setContent(
    "<style>body{margin:32px;background:#f0f5ff;font:16px system-ui;color:#142041}h1{font-size:26px}article{background:white;padding:22px;border-radius:12px}b{font-size:32px}p{color:#435277}button{border:0;background:#2656d9;color:white;font:inherit;width:100%;padding:10px;border-radius:9px}</style>" +
      "<h1>Choose a plan</h1><article><strong>Team</strong><p><b>$19</b> per month</p><p>✓ Unlimited projects</p><p>✓ Shared workspaces</p><button>Subscribe</button></article>"
  );
  const buffer = await mock.screenshot();
  await mock.close();
  return { name: "team-plan.png", mimeType: "image/png", buffer };
}

async function provision(lab, relay) {
  const { git, daemon, pair, repo, browser } = lab;
  const screenshot = await pricingScreenshot(browser);
  const env = setupAgent(lab);
  const { connect, pull } = setupProvider(lab);
  const studio = await daemon("studio", { env, relay }),
    staging = await daemon("staging", { env, relay });
  await pair(studio, staging);
  staging.cli("access", studio.info.node_id, "--allow", "commands");
  const repos = [
    {
      name: "payments-api",
      job: "Backend implementation",
      reviewer: "API checks",
      title: "Return monthly subscription amounts",
      files: {
        "plan.json": '{"id":"team","monthly_cents":0}\n',
        "billing.py": "def subscription():\n    return {}\n",
        "test.py":
          'from billing import subscription\nimport json\nassert subscription() == {"id": "team", "monthly_cents": 1900}\nprint(json.dumps(subscription()))\n',
      },
      stage: ["billing.py", "plan.json"],
    },
    {
      name: "web-app",
      job: "Frontend implementation",
      reviewer: "Frontend review",
      title: "Show monthly prices on the Team plan",
      files: {
        "pricing.cjs": "module.exports = {};\n",
        "test.cjs":
          'const card=require("./pricing.cjs");\nconst plan=process.argv[2]?JSON.parse(process.argv[2]):{monthly_cents:1900};\nif(card.action!=="Subscribe" || card.price(plan)!=="$19 / month"){console.error("Expected $19 / month, got "+card.price(plan));process.exit(3);}\nconsole.log("Team price matches the subscription plan");\n',
      },
      stage: ["pricing.cjs"],
    },
  ];
  for (const w of repos) {
    const folder = repo(join(studio.home, w.name), { ...w.files, ".gitignore": "__pycache__\nreport.log\nruns\n" });
    w.remote = connect(folder, w.name);
    w.destination = join(staging.home, w.name);
    git(staging.home, "clone", "-q", w.remote, w.destination);
    assert.equal(fs.realpathSync(git(w.destination, "remote", "get-url", "origin")), w.remote);
  }
  return { studio, staging, screenshot, repos, pull };
}

module.exports = { provision };
