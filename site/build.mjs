import { copyFileSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const rootInstall = resolve(here, "../install.sh");
const publicInstall = resolve(here, "public/install.sh");

if (existsSync(rootInstall)) {
  copyFileSync(rootInstall, publicInstall);
  console.log("Synced ../install.sh -> public/install.sh");
}
