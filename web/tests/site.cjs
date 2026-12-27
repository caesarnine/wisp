const { runLab, assert, fs, noOverflow, button, until } = require("./lab.cjs");
const { createServer } = require("node:http");
const { resolve, extname } = require("node:path");
const site = resolve(__dirname, "../../site/public");
const zip = process.env.WISP_MAC_ZIP;
const fixture = Buffer.from("Wisp download fixture");
const version = require("../package.json").version;
const archive = "Wisp-" + version + "-macOS.zip";
const releaseTag = "v" + version + "+managers.1";
const macURL = "https://github.com/caesarnine/wisp/releases/download/" + encodeURIComponent(releaseTag) + "/" + archive;
const mime = {
  ".woff2": "font/woff2",
  ".html": "text/html",
  ".css": "text/css",
  ".js": "text/javascript",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".txt": "text/plain",
};

runLab("site", async ({ browser, shot }) => {
  assert.equal(
    fs.readFileSync(resolve(__dirname, "../../Cargo.toml"), "utf8").match(/^version = "(.+)"$/m)[1],
    version
  );
  const installer = fs.readFileSync(resolve(__dirname, "../../install.sh"), "utf8");
  assert.equal(fs.readFileSync(resolve(site, "install.sh"), "utf8"), installer);
  assert(installer.includes(releaseTag), "The installer example should point to the Managers build");
  for (const path of ["../../README.md", "../../desktop/macos/README.md", "../../site/public/llms.txt"]) {
    const doc = fs.readFileSync(resolve(__dirname, path), "utf8");
    for (const target of [macURL, macURL + ".sha256"]) {
      assert(doc.includes("(" + target + ")"), path + " missing " + target);
    }
    assert.match(doc, /signed with Developer ID/i);
    assert.match(doc, /Apple notarized|notarized by Apple/i);
    assert.doesNotMatch(doc.split("## Release builds")[0], /unnotarized|Mac preview|Wisp-macOS\.dmg/i);
  }
  const server = createServer((request, response) => {
    const path = new URL(request.url, "http://127.0.0.1").pathname;
    if (path === "/" + archive) {
      response.writeHead(200, {
        "Content-Type": "application/zip",
        "Content-Disposition": "attachment; filename=" + archive,
        "Content-Length": zip ? fs.statSync(zip).size : fixture.length,
      });
      if (zip) fs.createReadStream(zip).pipe(response);
      else response.end(fixture);
      return;
    }
    const file = resolve(site, "." + (path.endsWith("/") ? path + "index.html" : path));
    if (!file.startsWith(site + "/") || !fs.existsSync(file) || !fs.statSync(file).isFile())
      return response.writeHead(404).end();
    response.writeHead(200, { "Content-Type": mime[extname(file)] || "application/octet-stream" });
    fs.createReadStream(file).pipe(response);
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  const url = "http://127.0.0.1:" + server.address().port;
  const errors = [];
  try {
    for (const [width, height, theme] of [
      [390, 844, "light"],
      [1440, 960, "dark"],
      [320, 640, "dark"],
      [375, 812, "dark"],
      [768, 980, "light"],
      [1280, 800, "light"],
      [844, 390, "dark"],
      [1024, 768, "light"],
      [932, 430, "dark"],
      [360, 740, "light"],
    ]) {
      const phone = width <= 928;
      const p = await browser.newPage({
        viewport: { width, height },
        isMobile: phone,
        hasTouch: phone,
        colorScheme: theme,
      });
      p.on("pageerror", (e) => errors.push(e.message));
      p.on("response", (r) => {
        if (!r.ok()) errors.push(r.url());
      });
      await p.route("**/*", (r) =>
        r
          .request()
          .url()
          .startsWith(url + "/")
          ? r.continue()
          : r.abort()
      );
      p.setDefaultTimeout(5000);
      await p.addInitScript(() => {
        Object.defineProperty(navigator, "clipboard", {
          value: {
            writeText: async (text) => {
              if (window.denyCopy) throw new Error("Clipboard access denied");
              window.copied = text;
            },
          },
        });
      });
      await p.goto(url);
      await p.evaluate(() => document.fonts.ready);
      const touch = async (locator) =>
        phone ? locator.tap() : process.env.WISP_KEYBOARD ? locator.press("Enter") : locator.click();
      const mac = p.locator("#mac");
      const download = (section) => section.getByRole("link", { name: "Download for Mac", exact: true });
      assert.equal(await download(mac).getAttribute("href"), macURL);
      assert.equal(await mac.getByRole("link", { name: "SHA-256" }).getAttribute("href"), macURL + ".sha256");
      assert.match(await mac.innerText(), /macOS 13\+.*Apple silicon.*Intel/);
      assert.match(await mac.innerText(), /Open the ZIP.*Applications/);
      assert.match(await mac.innerText(), /signed with Developer ID and notarized by Apple/);
      assert.doesNotMatch(await p.locator("body").textContent(), /unnotarized|development preview|builds from source/i);
      assert.deepEqual(await p.locator(".workflow h2").allTextContents(), [
        "Project Managers",
        "Saved environments",
        "One Inbox",
      ]);
      assert((await download(mac).boundingBox()).height >= 44);
      assert.equal(await download(p.locator(".get")).isVisible(), !phone);
      if (!phone) {
        const hero = download(p.locator(".get"));
        assert.equal(await hero.getAttribute("href"), macURL);
        assert((await p.locator("#mac-support").innerText()).includes("Signed and notarized · ZIP"));
        assert((await hero.boundingBox()).height >= 44);
      }
      const desktop = p.locator(".shot.wide");
      const mobile = p.locator(".shot.phone");
      const single = width <= 736;
      const main = single ? mobile : desktop;
      const displayed = async (target, name) => {
        const src = url + "/img/" + name + ".png" + (name.startsWith("home-") ? "" : "?v=managers.1");
        const pic = target.locator("img");
        if (await target.evaluate((el) => el.tagName === "A")) {
          assert.equal(await target.evaluate((el) => el.href), src);
        }
        await until(
          () =>
            pic.evaluate(
              (img, path) =>
                img.complete && img.naturalWidth > 0 && img.currentSrc === path && img.alt.length > 15,
              src
            ),
          "Image missing at " + width + " · " + src,
          3800
        );
        await pic.evaluate((img) => img.decode());
      };
      const isDark = theme === "dark";
      const agents = "Home";
      const jobs = single ? "Jobs" : "Delegation";
      const terminal = single ? "Shell" : "Terminal";
      await displayed(mobile, "home-phone-" + theme);
      if (!single) await displayed(desktop, "home-" + theme);
      assert.equal(await desktop.isVisible(), !single);
      const fold = (await main.boundingBox()).y;
      const words = await p.evaluate(() => document.body.innerText.trim().split(/\s+/).length);
      console.log(width, "first screenshot begins at", Math.round(fold), "·", words, "words");
      if (height >= 640) assert(fold < height - 44, "Screenshot below the fold at " + width);
      const actions = phone ? p.locator(".get-phone") : p.locator(".get");
      const first = phone
        ? actions.getByRole("link", { name: "Pair a machine" })
        : button(actions, "Copy install command");
      assert((await first.boundingBox()).y + 44 < height, "Main action below fold at " + width);
      assert.equal(
        await p.getByRole("link", { name: "Open Wisp" }).getAttribute("href"),
        "https://app.wisp.binal.pub"
      );
      assert.equal(await p.getByRole("heading", { level: 1 }).count(), 1);
      assert.equal(await p.locator(".choices [aria-pressed=true]").count(), 1);
      const tabs = await p.locator("[data-view]").evaluateAll((items) => items.map((b) => b.offsetTop));
      assert.equal(new Set(tabs).size, 1, "View controls wrapped at " + width);
      assert(
        await p
          .locator("[data-view]")
          .evaluateAll((buttons) =>
            buttons.every((b) => b.getBoundingClientRect().height >= 44 && b.scrollWidth <= b.clientWidth + 1)
          ),
        "Screenshot controls must fit at " + width
      );
      assert.equal(
        await p.locator('meta[property="og:image"]').getAttribute("content"),
        "https://wisp.binal.pub/img/home-light.png"
      );
      assert.equal(
        await p.locator('figcaption a[href*="/releases/tag/"]').getAttribute("href"),
        "https://github.com/caesarnine/wisp/releases/tag/" + releaseTag
      );
      const allScreens = p.getByRole("link", { name: "Browse all 63 screenshots" });
      assert.equal(await allScreens.getAttribute("href"), "./screenshots/");
      await noOverflow(p);
      await shot(p, "home-" + width);
      if (width === 1440 || width === 390) {
        await p.locator("#screens").evaluate((el) => el.scrollIntoView());
        await shot(p, "gallery-" + width);
        await p.locator(".workflow").evaluate((el) => el.scrollIntoView());
        await shot(p, "workflow-" + width);
        if (!phone) {
          await touch(mac.locator("summary"));
          await touch(p.locator('.get a[href="#mac"]'));
          // Chromium can complete fragment navigation after the click promise.
          // Check the final focus from the hashchange handler.
          await p.waitForURL(url + "/#mac");
          await p.locator("#mac[open] > summary:focus").waitFor();
        }
        await p.locator("#install").evaluate((el) => el.scrollIntoView());
        await shot(p, "setup-" + width);
        // Both public URLs were checked above. Serve the download over loopback.
        // WebKit doesn't handle attachment headers on a Playwright-fulfilled route.
        const link = download(phone ? mac : p.locator(".get"));
        await link.evaluate((a, name) => (a.href = "/" + name), archive);
        const [file] = await Promise.all([p.waitForEvent("download"), touch(link)]);
        assert.equal(file.suggestedFilename(), archive);
        assert.equal(await file.failure(), null);
        const received = fs.readFileSync(await file.path());
        if (zip) {
          const digest = require("node:crypto").createHash("sha256").update(received).digest("hex");
          assert.equal(fs.readFileSync(zip + ".sha256", "utf8").trim(), digest + "  " + archive);
        } else assert(received.equals(fixture));
        await file.delete();
        await link.evaluate((a, href) => (a.href = href), macURL);
      }
      await touch(first);
      if (phone) {
        await p.waitForURL(url + "/#pair");
        assert(await p.locator("#pair[open]").isVisible());
        await touch(button(p, "Copy pairing command"));
        assert.equal(await p.evaluate(() => window.copied), "wisp pair --web");
      } else assert.match(await p.evaluate(() => window.copied), /^curl -fsSL https:\/\/wisp.binal.pub/);
      for (const [name, cmd] of [
        ["Cargo", "cargo install --locked --git"],
        ["Ask an agent", "Help me install"],
        ["Installer", "curl -fsSL"],
      ]) {
        await touch(button(p, name));
        await touch(button(p, "Copy setup instructions"));
        assert((await p.evaluate(() => window.copied)).startsWith(cmd));
      }
      assert(await p.locator("#install-note a").isVisible());
      await touch(p.locator("#server summary"));
      await p.evaluate(() => (window.denyCopy = true));
      await touch(button(p, "Copy add server example"));
      assert.equal(await p.evaluate(() => getSelection().toString()), "wisp add-node user@staging");
      assert.match(await p.locator("#notice").textContent(), /selected/);
      await p.evaluate(() => (window.denyCopy = false));
      await p.locator("#screens").evaluate((el) => el.scrollIntoView());
      const gallery = p.locator(".choices");
      for (const [name, desk, small] of [
        [single ? "Notes" : "Shared notes", "memory-" + theme, "memory-phone-" + theme],
        [jobs, "reviewers-" + theme, "reviewers-phone-" + theme],
        ["Follow-ups", "followups-" + theme, "followups-phone-" + theme],
        [terminal, "terminal-" + theme, "terminal-phone-" + theme],
        [agents, "home-" + theme, "home-phone-" + theme],
      ]) {
        await touch(button(gallery, name));
        assert.equal(await gallery.locator('[aria-pressed="true"]').count(), 1);
        assert.equal(await button(gallery, name).getAttribute("aria-pressed"), "true");
        if (!single) await displayed(desktop, desk);
        await displayed(mobile, small);
        assert((await p.locator("#caption").textContent()).length > 15);
        if ((width === 390 || width === 1440) && name !== agents) await shot(p, name + "-" + width);
      }
      await button(gallery, agents).press("End");
      await displayed(mobile, "terminal-phone-" + theme);
      await button(gallery, terminal).press("ArrowRight");
      await displayed(mobile, "home-phone-" + theme);
      const view = p.locator("#viewer[open]");
      await touch(mobile);
      await displayed(view, "home-phone-" + theme);
      const zoom = button(p, "Zoom screenshot");
      await zoom.press("Enter");
      assert.equal(await zoom.getAttribute("aria-pressed"), "true");
      await p.keyboard.press("Escape");
      await p.locator("dialog").waitFor({ state: "hidden" });
      if (!single) {
        await touch(button(p, "Expand screenshot"));
        await displayed(view, "home-" + theme);
        assert.equal(await zoom.getAttribute("aria-pressed"), "false");
        await touch(button(p, "Close screenshot"));
      }
      await noOverflow(p);
      const toggle = button(p, "Toggle dark mode");
      await touch(toggle);
      const opposite = isDark ? "light" : "dark";
      await displayed(main, (single ? "home-phone-" : "home-") + opposite);
      assert.equal(await p.evaluate(() => getComputedStyle(document.documentElement).colorScheme), opposite);
      await touch(toggle);
      await displayed(main, (single ? "home-phone-" : "home-") + theme);
      assert.deepEqual(
        await p.evaluate(() =>
          Array.from(document.querySelectorAll('a[href^="#"]'))
            .filter((a) => !document.querySelector(a.hash))
            .map((a) => a.hash)
        ),
        []
      );
      if (process.env.WISP_AXE_PATH && [320, 390, 1280, 1440].includes(width)) {
        await p.addScriptTag({ path: process.env.WISP_AXE_PATH });
        const issues = await p.evaluate(async () =>
          (await axe.run()).violations.map((x) => [x.id, x.nodes[0].target, x.nodes[0].failureSummary])
        );
        if (issues.length) errors.push({ width, issues });
      }
      for (const scale of ["130%", "200%"]) {
        await p.evaluate((size) => (document.documentElement.style.fontSize = size), scale);
        await noOverflow(p);
        await button(gallery, jobs).press("Enter");
        await noOverflow(p);
      }
      if (width === 1280) {
        await p.evaluate(() => document.documentElement.style.removeProperty("font-size"));
        await p.setViewportSize({ width: 390, height: 844 });
        await noOverflow(p);
        assert.equal(await desktop.isVisible(), false);
        await displayed(mobile, "reviewers-phone-" + theme);
        assert.equal(await button(gallery, "Jobs").getAttribute("aria-pressed"), "true");
      }
      if ([320, 390, 844, 1440].includes(width)) {
        await p.evaluate(() => document.documentElement.style.removeProperty("font-size"));
        await touch(allScreens);
        await p.waitForURL(url + "/screenshots/");
        await p.evaluate(() => document.fonts.ready);
        const cards = p.locator(".grid a");
        const originals = await cards.evaluateAll((links) =>
          links.map((a) => {
            const img = a.querySelector("img");
            if (a.href !== img.src || !img.width || !img.height || !img.alt) throw Error(a.href);
            return a.href;
          })
        );
        assert.equal(originals.length, 63);
        assert.equal(new Set(originals).size, 63);
        if (width === 1440) {
          for (const href of originals) {
            const file = new URL(href).pathname.split("/").pop();
            const product = resolve(__dirname, "../../docs/img", file);
            const evidence = resolve(__dirname, "../../docs/evidence/management", file);
            const source = fs.existsSync(product) ? product : evidence;
            assert.deepEqual(fs.readFileSync(resolve(site, "img", file)), fs.readFileSync(source), file);
          }
        }
        await noOverflow(p);
        await shot(p, "screenshots-" + width, { audit: true });
        const viewer = p.getByRole("dialog");
        await touch(cards.first());
        await viewer.locator("img").evaluate((img) => img.decode());
        assert.equal(await viewer.locator("#original").getAttribute("href"), originals[0]);
        await noOverflow(p);
        await shot(p, "viewer-" + width, { audit: true });
        await p.keyboard.press("ArrowLeft");
        assert.equal(await viewer.locator("#original").getAttribute("href"), originals.at(-1));
        await touch(button(viewer, "Next screenshot"));
        assert.equal(await viewer.locator("#position").innerText(), "1 / 63");
        await p.keyboard.press("Escape");
        await viewer.waitFor({ state: "hidden" });
        if (!phone) assert(await cards.first().evaluate((a) => document.activeElement === a));
        await touch(p.locator('.jump a[href="#phone"]'));
        await p.waitForURL(url + "/screenshots/#phone");
        await touch(p.locator(".narrow-grid a").first());
        await viewer.locator("img").evaluate((img) => img.decode());
        assert.equal(await viewer.locator("#current").innerText(), "Home · Light");
        await touch(button(viewer, "Close screenshot"));
        await viewer.waitFor({ state: "hidden" });
        await p.evaluate(() => (document.documentElement.style.fontSize = "200%"));
        await noOverflow(p);
      }
      await p.close();
    }
    {
      const page = await browser.newPage({
        viewport: { width: 320, height: 680 },
        hasTouch: true,
        isMobile: true,
        javaScriptEnabled: false,
      });
      await page.route("**/*", (r) =>
        r
          .request()
          .url()
          .startsWith(url + "/")
          ? r.continue()
          : r.abort()
      );
      await page.goto(url);
      assert.equal(await page.locator("button:enabled:visible").count(), 0);
      assert(await page.locator("#install-cmd").isVisible());
      assert(await page.locator('#mac a[href="' + macURL + '"]').isVisible());
      assert(await page.locator(".shot.phone img").isVisible());
      await page.locator("#pair summary").tap();
      await page.locator("#pair-cmd").waitFor({ state: "visible", timeout: 3000 });
      await noOverflow(page);
      await page.locator('a[href="./screenshots/"]').tap();
      await page.waitForURL(url + "/screenshots/");
      assert.equal(await page.locator(".grid a[href] img").count(), 63);
      const original = await page.locator(".grid a").first().evaluate((a) => a.href);
      await page.locator(".grid a").first().tap();
      await page.waitForURL(original);
      await page.close();
      const filePage = await browser.newPage({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
      });
      const file = require("node:url").pathToFileURL(resolve(site, "index.html")).href;
      await filePage.goto(file + "#pair");
      assert(await filePage.locator("#pair[open] #pair-cmd").isVisible());
      await filePage.locator("[data-view=delegation]").tap();
      await filePage.locator(".shot.phone img").evaluate((img) => img.decode());
      assert.match(await filePage.locator(".shot.phone img").getAttribute("src"), /reviewers-phone/);
      await filePage.close();
    }
    assert.deepEqual(errors, []);
  } finally {
    server.close();
  }
});
