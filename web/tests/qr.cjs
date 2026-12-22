// Decode the modules printed by a real CLI on a pseudo-terminal and the QR
// rendered by the browser. Never log or save the disposable invitation.
const { execFileSync } = require("node:child_process");
const { resolve, join } = require("node:path");
const assert = require("node:assert/strict");
const jsqr = require("jsqr");

function checkPairingCLI({ env }, host, url) {
  const binary = resolve(process.env.WISP_BIN || join(__dirname, "../../target/debug/wisp"));
  const args = ["--daemon", host.url, "pair", "--web", "--web-app-url", url, "--role", "viewer"];
  const opts = { env: { ...env, TERM: "xterm-256color", HOME: host.home }, encoding: "utf8", timeout: 15000 };
  const run = (lines, cols) =>
    execFileSync("python3", [join(__dirname, "pair.py"), String(lines), String(cols), binary, ...args], opts);
  const output = run(50, 110);
  const rows = [...output.matchAll(/\x1b\[0;30;107m([ █▀▄]+)\x1b\[0m/g)].map((m) => m[1]);
  assert(output.includes("Scan to pair · View only") && rows.length > 0);
  const width = rows[0].length;
  assert(rows.length === Math.ceil(width / 2) && rows.every((row) => row.length === width));
  const side = width * 4;
  const pixels = new Uint8ClampedArray(side * side * 4).fill(255);
  for (let y = 0; y < side; y++)
    for (let x = 0; x < side; x++) {
      const cell = rows[Math.floor(y / 8)][Math.floor(x / 4)];
      if (cell === "█" || cell === (y % 8 < 4 ? "▀" : "▄")) {
        const start = (y * side + x) * 4;
        pixels.fill(0, start, start + 3);
      }
    }
  const value = jsqr(pixels, side, side)?.data;
  assert(
    value && value.startsWith(url + "/#join=wisp2_") && output.includes(value),
    "Pairing QR did not match the issued link"
  );
  for (const text of [run(24, 80), run(55, 48), execFileSync(binary, args, opts)]) {
    assert(
      text.includes(url + "/#join=wisp2_") && !text.includes("Scan to pair") && !text.includes("\x1b[0;30;107m")
    );
  }
  console.log("CLI viewer QR decoded. Small terminals and redirected output kept the full text link.");
}

async function checkBrowserCode(img, link, role) {
  const { data, width, height } = require("pngjs").PNG.sync.read(await img.screenshot());
  const read = jsqr(data, width, height);
  assert(read && read.data === link, "QR did not decode to the copied link");
  console.log("Decoded " + role + " QR from " + width + " × " + height + " browser pixels.");
  return read.data;
}

module.exports = { checkPairingCLI, checkBrowserCode };
