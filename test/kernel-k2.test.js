// Design review k2 (2026-11-16): one run kernel (src/run.js) for WorkMate's own loop and every engine, the run's
// settings fixed at its start, spend limits and the usage ledger.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tempDirs, stubModel, testConfig } from "./helpers.js";
import { runTurn } from "../src/agent.js";
import { createSession } from "../src/sessions.js";
import { recordUsage, usageSummary, spentToday, localDay } from "../src/usage.js";
import { autoAllows } from "../src/permissions.js";

const dirs = tempDirs();
after(() => dirs.cleanup());
const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const ledger = () => path.join(process.env.WORKMATE_HOME, "usage", `${localDay()}.ndjson`);
const clearLedger = () => fs.rmSync(path.join(process.env.WORKMATE_HOME, "usage"), { recursive: true, force: true });
const collect = () => { const events = []; return { events, emit: (e) => events.push(e), count: (t) => events.filter((e) => e.type === t).length }; };

test("WorkMate's loop and an engine both end with exactly one done, one changes card and a usage line", async () => {
  clearLedger();
  const model = await stubModel([
    { toolCalls: [{ name: "write_file", args: { path: "k2.txt", content: "x" } }] },
    { content: "Wrote it.", usage: { prompt_tokens: 100, completion_tokens: 10, cost: 0.002 } },
  ]);
  try {
    const own = collect();
    const s = createSession(dirs.workspace);
    assert.equal(await runTurn({ session: s, text: "write", mode: "agent", config: testConfig(model.apiBase), emit: own.emit, approve: async () => true, ask: async () => "" }), "completed");
    assert.equal(own.count("done"), 1);
    assert.equal(own.count("changes"), 1);
    assert.deepEqual(own.events.at(-1), { type: "done", reason: "completed" }, "done is the last event");
  } finally { await model.close(); }

  const eng = collect();
  const e = Object.assign(createSession(dirs.workspace), { engine: "claude" });
  const config = { ...testConfig("http://127.0.0.1:9/v1"), claudeBin: path.join(FIX, "fake-claude.cjs") };
  assert.equal(await runTurn({ session: e, text: "hi", mode: "agent", config, emit: eng.emit, approve: async () => true, ask: async () => "" }), "completed");
  assert.equal(eng.count("done"), 1);
  assert.equal(eng.events.at(-1).type, "done");
  assert.equal(e.messages[0].content, "hi", "the kernel added the user's message");

  const lines = fs.readFileSync(ledger(), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].engine, "workmate");
  assert.equal(lines[0].cost, 0.002);
  assert.deepEqual(Object.keys(lines[0].models), ["stub/model"]);
  assert.equal(lines[1].engine, "claude");
  assert.equal(lines[1].cost, 0.01, "what the engine reported counts");
});

test("a run keeps the settings it started with: a change in Settings applies from the next run", async () => {
  const model = await stubModel([
    { toolCalls: [{ name: "write_file", args: { path: "snap.txt", content: "x" } }] },
    { content: "done" },
  ]);
  try {
    const config = testConfig(model.apiBase);
    const s = createSession(dirs.workspace);
    await runTurn({ session: s, text: "go", mode: "agent", config, emit: () => {}, ask: async () => "", approve: async () => { config.model = "changed/meanwhile"; return true; } });
    assert.deepEqual(model.requests.map((r) => r.body.model), ["stub/model", "stub/model"]);
  } finally { await model.close(); }
});

test("spend limit: a person is asked to continue (+50%); declining or nobody present stops the run", async () => {
  const costly = { prompt_tokens: 10, completion_tokens: 5, cost: 0.6 };
  const script = () => [
    { toolCalls: [{ name: "read_file", args: { path: "nope.txt" } }], usage: costly },
    { toolCalls: [{ name: "read_file", args: { path: "nope2.txt" } }], usage: costly },
    { content: "final", usage: costly },
  ];
  // Declined: the run ends before its second call.
  let model = await stubModel(script());
  try {
    const c = collect(); const asked = [];
    const out = await runTurn({ session: createSession(dirs.workspace), text: "work", mode: "agent", config: { ...testConfig(model.apiBase), spendTaskUsd: 0.5 }, emit: c.emit, ask: async () => "", approve: async (r) => { asked.push(r); return false; } });
    assert.equal(out, "budget");
    assert.equal(model.requests.length, 1);
    assert.equal(asked[0].name, "spend_limit");
    assert.deepEqual(c.events.at(-1), { type: "done", reason: "budget" });
    assert.ok(c.events.some((e) => e.type === "notice" && /spend limit is \$0\.50/.test(e.message)));
  } finally { await model.close(); }
  // Continued: the limit grows by half each time, the run finishes.
  model = await stubModel(script());
  try {
    const asked = [];
    const out = await runTurn({ session: createSession(dirs.workspace), text: "work", mode: "agent", config: { ...testConfig(model.apiBase), spendTaskUsd: 0.5 }, emit: () => {}, ask: async () => "", approve: async (r) => { asked.push(r.name); return true; } });
    assert.equal(out, "completed");
    assert.equal(model.requests.length, 3);
    assert.deepEqual(asked, ["spend_limit", "spend_limit"], "0.5 → 0.75 → 1.125: asked at $0.60 and at $1.20");
  } finally { await model.close(); }
  // Nobody present (an automation): stopped without asking.
  model = await stubModel(script());
  try {
    const out = await runTurn({ session: createSession(dirs.workspace), text: "work", mode: "agent", config: { ...testConfig(model.apiBase), spendTaskUsd: 0.5 }, emit: () => {} });
    assert.equal(out, "budget");
    assert.equal(model.requests.length, 1);
  } finally { await model.close(); }
  assert.equal(autoAllows("auto", { name: "spend_limit" }), false, "Auto-approve never answers a spend question");
});

test("daily limit: an automation does not start; a person is warned and the task runs", async () => {
  clearLedger();
  recordUsage({ session: "earlier", engine: "workmate", cost: 6 });
  assert.equal(spentToday(), 6);
  const model = await stubModel([{ content: "ok" }]);
  try {
    const a = collect();
    assert.equal(await runTurn({ session: createSession(dirs.workspace), text: "scheduled", mode: "agent", config: testConfig(model.apiBase), emit: a.emit }), "budget");
    assert.equal(model.requests.length, 0, "the model is never called");
    assert.ok(a.events.some((e) => e.type === "notice" && /Not run: today's spend \(\$6\.00\)/.test(e.message)));
    const p = collect();
    assert.equal(await runTurn({ session: createSession(dirs.workspace), text: "mine", mode: "agent", config: testConfig(model.apiBase), emit: p.emit, ask: async () => "" }), "completed");
    assert.ok(p.events.some((e) => e.type === "notice" && /This task runs because you started it/.test(e.message)));
    assert.equal(await runTurn({ session: createSession(dirs.workspace), text: "off", mode: "agent", config: { ...testConfig(model.apiBase), spendDayUsd: 0 }, emit: () => {} }), "completed", "0 turns the daily limit off");
  } finally { await model.close(); clearLedger(); }
});

test("an engine task gets slash commands too; the engine is not started for an action command", async () => {
  const c = collect();
  const s = Object.assign(createSession(dirs.workspace), { engine: "claude" });
  const config = { ...testConfig("http://127.0.0.1:9/v1"), claudeBin: path.join(FIX, "missing-on-purpose") };
  assert.equal(await runTurn({ session: s, text: "/help", mode: "agent", config, emit: c.emit, ask: async () => "" }), "completed");
  assert.match(s.messages.at(-1).content, /Commands:/);
  assert.equal(c.count("done"), 1);
  assert.ok(!c.events.some((e) => e.type === "error"));
});

test("the usage view adds up runs by day, model and automation", () => {
  clearLedger();
  recordUsage({ engine: "workmate", input: 100, output: 10, cost: 0.5, models: { "m/a": { input: 100, output: 10, cost: 0.5 } }, automation: "auto1" });
  recordUsage({ engine: "claude", input: 50, output: 5, models: { claude: { input: 50, output: 5, cost: 0 } } });
  fs.appendFileSync(ledger(), "{torn\n");
  const u = usageSummary({ days: 3 });
  assert.equal(u.days.length, 3);
  assert.deepEqual({ runs: u.today.runs, input: u.today.input, cost: u.today.cost }, { runs: 2, input: 150, cost: 0.5 });
  assert.deepEqual(u.models.map((m) => m.name), ["m/a", "claude"]);
  assert.deepEqual(u.automations.map((m) => [m.name, m.runs]), [["auto1", 1]]);
  clearLedger();
});
