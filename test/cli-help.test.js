// Asking for help prints it and starts nothing (a "serve --help" once started a second server on the real data).
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const BIN = fileURLToPath(new URL("../bin/workmate.js", import.meta.url));
for (const args of [["serve", "--help"], ["--help"], ["run", "-h"]]) test(`workmate ${args.join(" ")}`, () => {
  const r = spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8", timeout: 10000, env: { ...process.env, WORKMATE_HOME: "/nonexistent-workmate-home" } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^usage:/);
});
