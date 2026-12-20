// Opt in with WISP_TEST_POSTGRES=1 when initdb, postgres and psql are on
// PATH. Nothing is added to a system cluster or to the user's config.
const { execFile, execFileSync, spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const { randomBytes } = require("node:crypto");
const { join } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const run = require("node:util").promisify(execFile);

module.exports = async function postgres(tmp, port, children) {
  const data = join(tmp, "postgres");
  const password = randomBytes(24).toString("hex");
  const pw = join(tmp, "pgpass");
  writeFileSync(pw, password + "\n", { mode: 0o600 });
  const env = { PATH: process.env.PATH, HOME: tmp, LC_ALL: "C", PGCONNECT_TIMEOUT: "3" };
  execFileSync(
    "initdb",
    ["-D", data, "-U", "wisp_fixture", "--no-sync", "--auth=scram-sha-256", "--pwfile", pw],
    { env },
  );
  const server = spawn(
    "postgres",
    [
      "-D",
      data,
      "-h",
      "127.0.0.1",
      "-p",
      String(port),
      "-c",
      "unix_socket_directories=",
      "-c",
      "shared_buffers=8MB",
    ],
    { env, stdio: ["ignore", "ignore", "pipe"] },
  );
  children.push(server);
  let log = "";
  server.stderr.on("data", (chunk) => {
    log = (log + chunk).slice(-2000);
  });
  const query = async (endpoint, sql) => {
    const { stdout } = await run(
      "psql",
      [
        "-X",
        "-w",
        "-qAt",
        "-v",
        "ON_ERROR_STOP=1",
        "-d",
        "postgres",
        "-U",
        "wisp_fixture",
        "-h",
        "127.0.0.1",
        "-p",
        String(endpoint),
        "-c",
        sql,
      ],
      { env: { ...env, PGPASSWORD: password }, timeout: 6000 },
    );
    return stdout.trim();
  };
  for (let i = 0; i < 100; i++) {
    if (server.exitCode !== null) throw new Error(log);
    if (log.includes("ready to accept connections")) break;
    await delay(70);
  }
  if (!log.includes("ready to accept connections")) throw new Error(log);
  await query(
    port,
    "CREATE TABLE tickets (name text PRIMARY KEY, price int); INSERT INTO tickets VALUES ('Blue Hour', 42)",
  );
  return async (localPort) => {
    if (localPort === port) throw new Error("Expected a separate Wisp listener");
    return Number(await query(localPort, "SELECT price FROM tickets WHERE name = 'Blue Hour'"));
  };
};
