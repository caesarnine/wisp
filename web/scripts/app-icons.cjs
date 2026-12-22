// Export the app's vector mark at platform icon sizes. Development only.
// Use the same Playwright installation as web/tests.
const { chromium } = require("playwright");
const { readFileSync, mkdirSync } = require("node:fs");
const { join } = require("node:path");
(async () => {
  const root = join(__dirname, "../public");
  const mark = readFileSync(join(root, "icon.svg"), "utf8");
  mkdirSync(join(root, "assets"), { recursive: true });
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_BIN || undefined });
  try {
    for (const [name, size] of [
      [180, 180],
      [192, 192],
      [512, 512],
      ["maskable", 512],
    ]) {
      const p = await browser.newPage({ viewport: { width: size, height: size } });
      const mask = name === "maskable";
      await p.setContent(
        "<style>body{margin:0}svg{display:block;width:100%}</style>" + (mask ? mark.replace(' rx="17"', "") : mark)
      );
      await p.screenshot({ omitBackground: true, path: join(root, "assets", "wisp-" + name + ".png") });
      await p.close();
    }
  } finally {
    await browser.close();
  }
})();
