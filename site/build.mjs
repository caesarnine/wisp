import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const rootInstall = resolve(here, "../install.sh");
const publicInstall = resolve(here, "public/install.sh");

if (existsSync(rootInstall)) {
  copyFileSync(rootInstall, publicInstall);
  console.log("Synced ../install.sh -> public/install.sh");
}

const docsImgDir = resolve(here, "../docs/img");
const publicImgDir = resolve(here, "public/img");

if (existsSync(docsImgDir)) {
  mkdirSync(publicImgDir, { recursive: true });
  const pngs = readdirSync(docsImgDir).filter((f) => f.endsWith(".png"));
  for (const file of pngs) {
    copyFileSync(resolve(docsImgDir, file), resolve(publicImgDir, file));
  }
  console.log(`Synced ${pngs.length} screenshot(s) from ../docs/img -> public/img`);
}
