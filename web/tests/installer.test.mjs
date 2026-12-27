import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const installer = fileURLToPath(new URL("../../install.sh", import.meta.url));
const tag = "v0.5.0+managers.1";

// Exercise the shipped shell script with local files only. Never use a real
// Cargo installation or the caller's home, even when a download fails.
function install(t, version, failure = "") {
  const dir = mkdtempSync(join(tmpdir(), "wisp-installer-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = (name, body) =>
    writeFileSync(join(dir, name), "#!/bin/sh\nset -eu\n" + body + "\n", { mode: 0o755 });
  script("uname", 'if [ "$1" = -s ]; then echo Darwin; else echo arm64; fi');
  script("wisp", 'test "$1" = --version && echo "wisp 0.5.0"');
  script("cargo", 'touch "$HOME/used-cargo"; exit 1');
  script("curl", `
printf '%s\\n' "$2" >> "$HOME/downloads"
case "$2" in
  *.tar.gz) test "$FAILURE" != archive && cp "$HOME/archive" "$4" ;;
  *.sha256) test "$FAILURE" != missing && cp "$HOME/digest" "$4" ;;
  *) exit 1 ;;
esac`);
  execFileSync("tar", ["-czf", "archive", "wisp"], { cwd: dir });
  const digest = createHash("sha256").update(readFileSync(join(dir, "archive"))).digest("hex");
  writeFileSync(join(dir, "digest"), failure === "empty" ? "" : failure === "tampered" ? "invalid" : digest);
  const result = spawnSync("sh", [installer, ...(version ? ["--version", version] : [])], {
    encoding: "utf8",
    cwd: dir,
    env: { HOME: dir, TMPDIR: dir, PATH: dir + ":/usr/bin:/bin", FAILURE: failure },
  });
  assert(!result.error);
  assert(!existsSync(join(dir, "used-cargo")));
  assert.equal(existsSync(join(dir, ".local/bin/wisp")), !failure);
  assert.equal(result.status === 0, !failure, result.stderr);
  return readFileSync(join(dir, "downloads"), "utf8").trim().split("\n");
}

test("the installer downloads the exact tag and its matching checksum", (t) => {
  for (const [version, path] of [
    [null, "latest/download"],
    ["v0.5.0", "download/v0.5.0"],
    [tag, "download/v0.5.0%2Bmanagers.1"],
  ]) {
    const url = "https://github.com/caesarnine/wisp/releases/" + path + "/wisp-aarch64-apple-darwin.tar.gz";
    assert.deepEqual(install(t, version), [url, url + ".sha256"]);
  }
});

test("a missing pinned release cannot fall back to a different source build", (t) => {
  assert.equal(install(t, tag, "archive").length, 1);
});

test("missing, empty and incorrect checksums stop installation", (t) => {
  for (const failure of ["missing", "empty", "tampered"]) {
    assert.equal(install(t, tag, failure).length, 2);
  }
});
