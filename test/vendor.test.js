// src/vendor/engine_facts.mjs is a byte-identical copy of the shared module in ~/SKILLS (its single source).
// Re-copy with `node scripts/sync-vendor.mjs` after the source changes. Skipped where the source is absent.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SOURCE, VENDORED } from "../scripts/sync-vendor.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("src/vendor/engine_facts.mjs is byte-identical to its ~/SKILLS source", {
  skip: fs.existsSync(SOURCE) ? false : `no ${SOURCE} on this machine; nothing to compare against`,
}, () => {
  assert.ok(fs.existsSync(VENDORED), `${path.relative(ROOT, VENDORED)} is missing: run node scripts/sync-vendor.mjs`);
  assert.ok(fs.readFileSync(VENDORED).equals(fs.readFileSync(SOURCE)),
    `${path.relative(ROOT, VENDORED)} differs from ${SOURCE}: run node scripts/sync-vendor.mjs (never edit the copy)`);
});
