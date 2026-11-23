// Design review k6 (2026-11-16): engine CLI contracts. A version outside what WorkMate was checked with is said (once per
// task); output WorkMate cannot read at all is an error, not a silent empty answer; real recorded runs still translate.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tempDirs, testConfig } from "./helpers.js";
import { runTurn } from "../src/agent.js";
import { createSession } from "../src/sessions.js";
import { versionStatus, translate, TESTED_VERSIONS, forgetEngineVersions } from "../src/engines.js";
import { eventProblem } from "../src/events.js";

const dirs = tempDirs();
after(() => dirs.cleanup());
const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");

test("version status against the tested range", () => {
  assert.equal(versionStatus("codex", "codex-cli 0.166.0").status, "tested");
  assert.equal(versionStatus("claude", "2.1.300 (Claude Code)").status, "tested");
  assert.equal(versionStatus("claude", "2.2.0 (Claude Code)").status, "newer");
  assert.equal(versionStatus("antigravity", "1.0.0").status, "older");
  assert.equal(versionStatus("copilot", "nonsense").status, "unknown");
  assert.equal(versionStatus("workbuddy", "1.0.0").status, "unchecked");
  for (const [id, [lo, hi]] of Object.entries(TESTED_VERSIONS)) assert.equal(versionStatus(id, lo).status, "tested", `${id} ${lo}..${hi}`);
});

test("a newer engine is noted once per task; output nothing can read is an error, not an empty success", async () => {
  // A Codex that reports a newer version and prints a format WorkMate does not know, then exits normally. (The stand-in
  // is an existing fixture: on this Mac a freshly created executable can hang at its first start, AGENTS_LEARNING.md.)
  process.env.FAKE_CODEX_VERSION = "codex-cli 9.0.0";
  forgetEngineVersions();
  const s = Object.assign(createSession(dirs.workspace), { engine: "codex" });
  const config = { ...testConfig("http://127.0.0.1:9/v1"), codexBin: path.join(FIX, "fake-codex.cjs") };
  const turn = async () => { const ev = []; const out = await runTurn({ session: s, text: "hello UNREADABLE", mode: "ask", config, emit: (e) => ev.push(e), ask: async () => "" }); return { out, ev }; };
  const a = await turn();
  assert.equal(a.out, "error");
  assert.ok(a.ev.some((e) => e.type === "notice" && e.message.includes(`Codex 9.0.0 is newer than WorkMate was checked with (${TESTED_VERSIONS.codex[0]} to ${TESTED_VERSIONS.codex[1]})`)));
  assert.ok(a.ev.some((e) => e.type === "error" && /could not read Codex's output \(codex-cli 9\.0\.0\)/.test(e.message)));
  const b = await turn();
  assert.ok(!b.ev.some((e) => e.type === "notice" && /is newer than/.test(e.message)), "said once per task");
  // A tested version says nothing.
  delete process.env.FAKE_CODEX_VERSION;
  forgetEngineVersions();
  const t = Object.assign(createSession(dirs.workspace), { engine: "codex" });
  const ev = [];
  assert.equal(await runTurn({ session: t, text: "hi", mode: "ask", config, emit: (e) => ev.push(e), ask: async () => "" }), "completed");
  assert.ok(!ev.some((e) => e.type === "notice" && /checked with/.test(e.message)));
});

test("real recorded runs (Claude Code 2.1.311, Copilot 1.0.107) still translate to a completed answer in the protocol", () => {
  for (const [engine, file] of [["claude", "claude-2.1.311-subagent.jsonl"], ["copilot", "copilot-1.0.107-subagent.jsonl"]]) {
    const st = { tools: new Map(), sessionId: null, final: "", outcome: null, error: null, recorder: null, workspace: dirs.workspace, onSubDone: () => {} };
    const events = [];
    for (const line of fs.readFileSync(path.join(FIX, "recorded", file), "utf8").split("\n")) {
      if (!line.trim()) continue;
      translate(engine, JSON.parse(line), st, (e) => events.push(e));
    }
    assert.equal(st.outcome, "completed", `${engine}: outcome`);
    assert.ok(st.final.trim().length > 0, `${engine}: an answer`);
    assert.ok(events.some((e) => e.type === "tool_call"), `${engine}: steps`);
    for (const e of events) assert.equal(eventProblem(e), null, `${engine}: ${JSON.stringify(e).slice(0, 200)}`);
  }
});

test("Plan and Ask mode: an engine cannot leave plan mode or write, even when an approver would say yes", async () => {
  for (const mode of ["plan", "ask"]) {
    const s = Object.assign(createSession(dirs.workspace), { engine: "claude" });
    const asked = [];
    const ev = [];
    await runTurn({ session: s, text: "PLANWRITE", mode, config: { ...testConfig("http://127.0.0.1:9/v1"), claudeBin: path.join(FIX, "fake-claude.cjs") }, emit: (e) => ev.push(e), approve: async (r) => { asked.push(r.name); return true; }, ask: async () => "" });
    assert.equal(fs.existsSync(path.join(dirs.workspace, "planned.txt")), false, `${mode}: nothing written`);
    assert.deepEqual(asked, [], `${mode}: never put to the approver`);
    assert.match(s.messages.at(-1).content, /stopped: This task is in (Plan|Ask) mode in WorkMate/);
  }
});
