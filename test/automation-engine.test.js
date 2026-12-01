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

test("WorkMate's own automation_update tool sets an automation's engine, model and effort (any engine reaches it through the bridge)", async () => {
  const { BUILTIN_TOOLS } = await import("../src/tools.js");
  const { BRIDGE_TOOLS } = await import("../src/bridge.js");
  const tool = BUILTIN_TOOLS.find((t) => t.name === "automation_update");
  assert.ok(BRIDGE_TOOLS.includes("automation_update"), "engines get the same tool");
  for (const k of ["engine", "model", "effort", "account"]) assert.ok(tool.parameters.properties[k], `parameter ${k}`);
  const made = JSON.parse(await tool.run({ mode: "create", title: "t2", prompt: "p", scheduleType: "once", scheduledAt: "2099-01-01T00:00:00Z", engine: "claude", model: "sonnet", effort: "high" }, { workspace: dirs.workspace }));
  assert.deepEqual([made.engine, made.model, made.effort], ["claude", "sonnet", "high"]);
  const changed = JSON.parse(await tool.run({ mode: "update", id: made.id, effort: "low" }, { workspace: dirs.workspace }));
  assert.deepEqual([changed.engine, changed.model, changed.effort], ["claude", "sonnet", "low"], "an update changes only what it names");
  assert.equal(tool.alwaysAsk({ mode: "update", effort: "low" }), false, "model/effort follow the normal approval");
  assert.equal(tool.alwaysAsk({ mode: "update", allowedTools: ["claude:run"] }), true, "letting an engine change things unattended is always asked");
});

test("a command-line engine runs at the nearest effort it takes, and the run is told (conformChoice)", async () => {
  const { conformChoice } = await import("../src/catalog.js");
  const cat = { models: [{ id: "gpt-x", efforts: ["low", "medium", "high"] }], efforts: ["low", "medium", "high"] };
  let c = conformChoice("codex", { codexModel: "gpt-x", codexEffort: "max" }, cat, "Codex");
  assert.equal(c.config.codexEffort, "high"); assert.match(c.notice, /does not take reasoning effort "max" for gpt-x .*uses "high"/);
  c = conformChoice("codex", { codexEffort: "minimal" }, { efforts: ["low", "high"], models: [] });
  assert.equal(c.config.codexEffort, "low");
  c = conformChoice("claude", { claudeEffort: "xhigh" }, { efforts: ["low", "medium", "high", "xhigh", "max"], models: [] });
  assert.equal(c.notice, ""); assert.equal(c.config.claudeEffort, "xhigh");
  c = conformChoice("copilot", { copilotEffort: "max" }, { error: "not installed" });
  assert.equal(c.config.copilotEffort, "max", "no catalog: passed as set, the engine judges");
});

test("end to end: a level Claude Code does not list reaches it as the nearest one it does, with a notice", async () => {
  const { runTurn } = await import("../src/agent.js");
  const { createSession } = await import("../src/sessions.js");
  const { clearCatalogCache } = await import("../src/catalog.js");
  clearCatalogCache();
  const s = Object.assign(createSession(dirs.workspace), { engine: "claude", modelChoice: { claude: { model: "", effort: "ultra" } } });
  const events = [];
  await runTurn({ session: s, text: "hi", mode: "plan", config: { ...config, claudeBin: path.join(FIX, "fake-claude.cjs") }, emit: (e) => events.push(e), approve: async () => true, ask: async () => "" });
  const args = JSON.parse(fs.readFileSync(path.join(dirs.workspace, "fake-claude-call.json"), "utf8")).args;
  assert.equal(args[args.indexOf("--effort") + 1], "max");
  assert.ok(events.some((e) => e.type === "notice" && /does not take reasoning effort "ultra".*uses "max"/.test(e.message)));
});

test("no tool offers an empty choice: Gemini refuses a request whose tool enum holds \"\" (INVALID_ARGUMENT, 2026-12-02)", async () => {
  const { BUILTIN_TOOLS } = await import("../src/tools.js"); const { DEV_TOOLS } = await import("../src/devtools.js");
  const bad = [];
  const walk = (schema, where) => {
    if (!schema || typeof schema !== "object") return;
    if (Array.isArray(schema.enum) && schema.enum.some((v) => v === "" || v == null)) bad.push(where);
    for (const [k, v] of Object.entries(schema.properties || {})) walk(v, `${where}.${k}`);
    if (schema.items) walk(schema.items, `${where}[]`);
  };
  assert.ok(DEV_TOOLS.length > 0); for (const t of [...BUILTIN_TOOLS, ...DEV_TOOLS]) walk(t.parameters, t.name);
  assert.deepEqual(bad, []);
  const a = automationUpdate({ mode: "create", title: "d", prompt: "p", scheduleType: "once", scheduledAt: "2099-01-01T00:00:00Z", engine: "claude", effort: "high" }, dirs.workspace);
  assert.equal(automationUpdate({ mode: "update", id: a.id, effort: "default" }, dirs.workspace).effort, undefined, "default clears it");
});
