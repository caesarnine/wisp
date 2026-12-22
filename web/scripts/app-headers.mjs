import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function appHeaders(configuredRelay) {
  const base = readFileSync(new URL("../public-app/_headers", import.meta.url), "utf8");
  if (!configuredRelay?.trim()) return base;
  const relay = new URL(configuredRelay);
  if (!["http:", "https:"].includes(relay.protocol) || relay.username || relay.password) {
    throw new Error("Choose a relay HTTP(S) URL without credentials.");
  }
  const ws = new URL(relay);
  ws.protocol = relay.protocol === "https:" ? "wss:" : "ws:";
  return base.replace(/connect-src [^;]+;/, "connect-src 'self' " + relay.origin + " " + ws.origin + ";");
}
if (process.argv[1] && import.meta.url === new URL("file://" + process.argv[1]).href) {
  writeFileSync(
    join(process.argv[2] || "../site/app/dist", "_headers"),
    appHeaders(process.env.VITE_WISP_RELAY_URL)
  );
}
