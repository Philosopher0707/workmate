// `workmate serve --no-scheduler` (2026-12-14): a preview server on a throwaway profile ran the daily engine-update job
// against the real installed engine CLIs. With the flag, the scheduler (automations, brief, engine updates) stays off.
// Before the flag existed, "--no-scheduler" was read as an option taking the next argument and silently ignored.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { fileURLToPath } from "node:url";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "workmate.js");

function serve(extra) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wm-flags-"));
  const child = spawn(process.execPath, [BIN, "serve", "--port", "0", "--no-mcp", "--no-channels", ...extra, "--workspace", root],
    { env: { ...process.env, WORKMATE_HOME: path.join(root, "home"), WORKMATE_API_KEY: "test" }, stdio: ["ignore", "pipe", "pipe"] });
  return new Promise((resolve, reject) => {
    let out = "";
    const done = () => {
      child.once("exit", () => { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); resolve(out); });
      child.kill("SIGTERM");
    };
    child.stdout.on("data", (d) => { out += d; if (/model: /.test(out)) setTimeout(done, 300); });
    child.on("error", reject);
    setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`no start: ${out}`)); }, 20000).unref();
  });
}

test("serve --no-scheduler says the scheduler is off and keeps the workspace argument", async () => {
  const out = await serve(["--no-scheduler"]);
  assert.match(out, /scheduler: off/);
  assert.match(out, /workspace: .*wm-flags-/);
});

test("serve without the flag keeps the scheduler on", async () => {
  const out = await serve([]);
  assert.doesNotMatch(out, /scheduler: off/);
});
