// An automation runs on the agent it names (owner, 2026-12-01: the research automation was meant for Antigravity but
// always ran on WorkMate's own model and hit OpenRouter's rate limit). Its engine, account and effort reach every
// run; "<engine>:run" in its permissions lets that engine change things with nobody present, and only then.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tempDirs, testConfig, waitUntil } from "./helpers.js";
import { startServer } from "../src/server.js";
import { automationUpdate } from "../src/automations.js";
import { getSession } from "../src/sessions.js";

const dirs = tempDirs();
process.env.FAKE_AGY_VERSION = "1.5.9";
const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const config = { ...testConfig("http://127.0.0.1:9/v1"), antigravityBin: path.join(FIX, "fake-agy.cjs"), engineSandbox: false };
const srv = await startServer({ workspace: dirs.workspace, config, port: 0, scheduler: false, mcp: false, channels: false });
after(async () => { await srv.close(); dirs.cleanup(); });
const call = (p, init = {}) => fetch(new URL(p, srv.url), { ...init, headers: { "content-type": "application/json", "x-workmate-token": srv.token } });
const rec = () => JSON.parse(fs.readFileSync(path.join(dirs.workspace, "fake-agy-acp.json"), "utf8"));

async function runIt(a) {
  const { sessionId } = await (await call(`/api/automations/${a.id}/run`, { method: "POST" })).json();
  await waitUntil(() => { const s = getSession(sessionId); return s && !s.running && (s.activity || []).some((x) => x.k === "end"); }, 20000);
  return getSession(sessionId);
}

test("an automation set to Antigravity runs on Antigravity, with its effort, and may change things only with antigravity:run", async () => {
  const a = automationUpdate({ mode: "create", title: "research", prompt: "hello agy", scheduleType: "once", scheduledAt: "2099-01-01T00:00:00Z", engine: "antigravity", effort: "medium" }, dirs.workspace);
  assert.equal(a.engine, "antigravity");
  const s1 = await runIt(a);
  assert.equal(s1.engine, "antigravity");
  assert.ok(s1.activity.some((x) => x.k === "run" && x.engine === "antigravity"), "the run is on Antigravity, not WorkMate's model");
  assert.deepEqual(s1.modelChoice, { antigravity: { model: "", effort: "medium" } });
  assert.equal(rec().mode, "plan", "without antigravity:run it is read-only (nobody approved changes)");

  automationUpdate({ mode: "update", id: a.id, allowedTools: ["antigravity:run"] }, dirs.workspace);
  await runIt(a);
  assert.notEqual(rec().mode, "plan", "with antigravity:run the run may change things");
});

test("automation engine fields are validated; workmate or empty means WorkMate itself", () => {
  const base = { mode: "create", title: "t", prompt: "p", scheduleType: "once", scheduledAt: "2099-01-01T00:00:00Z" };
  assert.throws(() => automationUpdate({ ...base, engine: "gpt-9" }, dirs.workspace), /engine must be one of/);
  assert.throws(() => automationUpdate({ ...base, effort: "turbo" }, dirs.workspace), /effort must be one of/);
  assert.throws(() => automationUpdate({ ...base, allowedTools: ["evil:run"] }, dirs.workspace), /allowedTools must be/);
  const a = automationUpdate({ ...base, engine: "codex", allowedTools: ["bash", "codex:run"] }, dirs.workspace);
  assert.equal(automationUpdate({ mode: "update", id: a.id, engine: "workmate" }, dirs.workspace).engine, undefined);
});
