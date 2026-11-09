// Regression tests for the gaps found in the 2026-11-09 recon (knowledge/recon-2026-11-09.md).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tempDirs } from "./helpers.js";
import { resolveInWorkspace, BUILTIN_TOOLS } from "../src/tools.js";

const dirs = tempDirs();
after(() => dirs.cleanup());
const tool = (n) => BUILTIN_TOOLS.find((t) => t.name === n);
const ctx = (extra = {}) => ({ workspace: dirs.workspace, session: { todos: [] }, emit: () => {}, ...extra });
const outside = path.join(dirs.root, "outside");
fs.mkdirSync(outside, { recursive: true });

test("a dangling symlink cannot carry a write out of the workspace", () => {
  const target = path.join(outside, "planted.txt");
  fs.symlinkSync(target, path.join(dirs.workspace, "dangling.txt"));
  assert.throws(() => resolveInWorkspace(dirs.workspace, "dangling.txt"), /outside the workspace|broken symbolic link/);
  assert.throws(() => tool("write_file").run({ path: "dangling.txt", content: "x" }, ctx()));
  assert.equal(fs.existsSync(target), false);
  // A dangling link to a place inside the workspace is still refused (it cannot be checked safely).
  fs.symlinkSync(path.join(dirs.workspace, "not-yet.txt"), path.join(dirs.workspace, "inner-dangling.txt"));
  assert.throws(() => tool("write_file").run({ path: "inner-dangling.txt", content: "x" }, ctx()));
  // A dangling link as a parent folder is refused too.
  fs.symlinkSync(path.join(outside, "newdir"), path.join(dirs.workspace, "dangling-dir"));
  assert.throws(() => tool("write_file").run({ path: "dangling-dir/f.txt", content: "x" }, ctx()));
  assert.equal(fs.existsSync(path.join(outside, "newdir")), false);
});

test("grep does not read through a symlink that points outside the workspace", () => {
  fs.writeFileSync(path.join(outside, "secret.txt"), "API_KEY=sk-test-123\n");
  fs.symlinkSync(path.join(outside, "secret.txt"), path.join(dirs.workspace, "notes-link.txt"));
  fs.writeFileSync(path.join(dirs.workspace, "inside.txt"), "API_KEY=visible\n");
  const out = tool("grep").run({ pattern: "API_KEY" }, ctx());
  assert.doesNotMatch(out, /sk-test-123/);
  assert.match(out, /inside\.txt:1: API_KEY=visible/);
  assert.throws(() => tool("grep").run({ pattern: "API_KEY", path: "notes-link.txt" }, ctx()), /outside the workspace/);
});

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test("bash returns when the shell exits even if a background job holds the output", async () => {
  const t0 = Date.now();
  const out = await tool("bash").run({ command: "sleep 7 & echo $! > bg.pid; echo started" }, ctx());
  assert.ok(Date.now() - t0 < 2500, `took ${Date.now() - t0} ms`);
  assert.match(out, /^exit: 0\nstarted/);
  assert.match(out, /background processes are still running/);
  process.kill(Number(fs.readFileSync(path.join(dirs.workspace, "bg.pid"), "utf8")), "SIGKILL");
});

test("a redirected background job returns at once and keeps running", async () => {
  const t0 = Date.now();
  const out = await tool("bash").run({ command: "sleep 7 > /dev/null 2>&1 & echo $! > bg2.pid" }, ctx());
  assert.ok(Date.now() - t0 < 800, `took ${Date.now() - t0} ms`);
  assert.doesNotMatch(out, /background processes/);
  const pid = Number(fs.readFileSync(path.join(dirs.workspace, "bg2.pid"), "utf8"));
  assert.ok(alive(pid));
  process.kill(pid, "SIGKILL");
});

test("Stop ends the whole command, including a pipeline's other processes", async () => {
  const ac = new AbortController();
  const t0 = Date.now();
  setTimeout(() => ac.abort(), 300);
  const out = await tool("bash").run({ command: "echo $$ > grp.pid; sleep 9 | cat" }, ctx({ signal: ac.signal }));
  assert.ok(Date.now() - t0 < 2500, `took ${Date.now() - t0} ms`);
  assert.match(out, /\[stopped\]/);
  const pgid = Number(fs.readFileSync(path.join(dirs.workspace, "grp.pid"), "utf8"));
  await new Promise((r) => setTimeout(r, 200));
  let groupAlive = true;
  try { process.kill(-pgid, 0); } catch { groupAlive = false; }
  assert.equal(groupAlive, false, "the command's process group should be gone");
});
