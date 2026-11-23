// Copies the shared engine facts module from its single source (~/SKILLS) into src/vendor, byte for byte.
// An app bundle cannot import from ~/SKILLS, so WorkMate carries this copy; test/vendor.test.js fails when it differs.
// Usage: node scripts/sync-vendor.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const SOURCE = path.join(os.homedir(), "SKILLS", "coding-agent-engines", "scripts", "engine_facts.mjs");
export const VENDORED = path.join(ROOT, "src", "vendor", "engine_facts.mjs");

// Only when run as a script: the test imports the paths above and must not copy anything.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!fs.existsSync(SOURCE)) {
    console.error(`source not found: ${SOURCE} (the shared module lives in ~/SKILLS on the machine that owns it)`);
    process.exit(1);
  }
  fs.mkdirSync(path.dirname(VENDORED), { recursive: true });
  fs.copyFileSync(SOURCE, VENDORED);
  console.log(`vendored ${path.relative(ROOT, VENDORED)} from ${SOURCE}`);
}
