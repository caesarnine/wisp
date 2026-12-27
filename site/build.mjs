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

// This directory also holds test records. Publish only the reviewed walkthrough images.
const walkthrough = resolve(here, "../docs/evidence/management");
if (existsSync(walkthrough)) {
  const approved = [
    "assignment-notes", "draft-pr", "environment-recipe", "first-manager",
    "follow-up-restored", "google-live", "grant-review", "home-320", "mac-manager",
    "manager-provider-switch", "nested-workspace", "partial-briefing", "phone-assignment-notes",
    "phone-checks", "phone-nested-report", "phone-nested-tree", "phone-nested-worker",
    "pi-away", "review-report",
  ];
  mkdirSync(publicImgDir, { recursive: true });
  for (const name of approved) {
    const file = name + ".png";
    if (existsSync(resolve(docsImgDir, file))) throw new Error("Duplicate screenshot " + file);
    copyFileSync(resolve(walkthrough, file), resolve(publicImgDir, file));
  }
  console.log(`Synced ${approved.length} walkthrough screenshots -> public/img`);
}
