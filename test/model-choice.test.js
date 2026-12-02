// Any model on any engine, per task (owner, 2026-12-01): a model an account refused is remembered per engine + account
// + model, marked in the picker's list and said before the next run on it; a run that works forgets it. The model an
// engine really ran on is kept with the task.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tempDirs, testConfig } from "./helpers.js";
import { runTurn } from "../src/agent.js";
import { createSession } from "../src/sessions.js";
import { classifyModelError, modelProblem, withProblems, recordModelProblem } from "../src/model-problems.js";

const dirs = tempDirs();
after(() => dirs.cleanup());
const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const config = { ...testConfig("http://127.0.0.1:9/v1"), codexBin: path.join(FIX, "fake-codex.cjs"), claudeBin: path.join(FIX, "fake-claude.cjs"), engineSandbox: false };
const go = async (engine, model) => {
  const s = Object.assign(createSession(dirs.workspace), { engine, modelChoice: { [engine]: { model, effort: "" } } });
  const ev = [];
  const outcome = await runTurn({ session: s, text: "hi", mode: "plan", config, emit: (e) => ev.push(e), approve: async () => true, ask: async () => "" });
  return { s, ev, outcome, notices: ev.filter((e) => e.type === "notice" || e.type === "error").map((e) => e.message) };
};

test("engine refusals are told apart: a model the account cannot use, a used-up limit, anything else", () => {
  assert.equal(classifyModelError("The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account."), "unsupported");
  assert.equal(classifyModelError("Internal error: streaming is not supported by the v1 proxy"), "unsupported");
  assert.equal(classifyModelError("Free usage limit reached. Connect a provider"), "limit");
  assert.equal(classifyModelError("network timeout"), null);
});

test("a model Codex refused on this account is remembered, marked in the list, said before the next run, and forgotten once it works", async () => {
  const r1 = await go("codex", "gpt-refused");
  assert.equal(r1.outcome, "error");
  const p = modelProblem("codex", "codex:system", "gpt-refused");
  assert.equal(p?.kind, "unsupported");
  const cat = withProblems({ models: [{ id: "gpt-refused" }, { id: "gpt-ok" }] }, "codex", "codex:system");
  assert.equal(cat.models[0].problem.kind, "unsupported"); assert.equal(cat.models[1].problem, undefined);
  process.env.FAKE_CODEX_ACCEPT = "1"; // the plan changed: the model works now
  try {
    const r2 = await go("codex", "gpt-refused");
    assert.ok(r2.notices.some((n) => /refused gpt-refused on this account/.test(n)), "warned first");
    assert.equal(r2.outcome, "completed", "never blocked");
    assert.equal(modelProblem("codex", "codex:system", "gpt-refused"), null, "a run that works forgets it");
  } finally { delete process.env.FAKE_CODEX_ACCEPT; }
});

test("a used-up limit is believed for hours, not weeks", () => {
  const t = Date.parse("2026-12-01T00:00:00Z");
  recordModelProblem("opencode", null, "opencode/free-x", "limit", "Free usage limit reached", t);
  assert.ok(modelProblem("opencode", null, "opencode/free-x", t + 3600000));
  assert.equal(modelProblem("opencode", null, "opencode/free-x", t + 7 * 3600000), null);
});

test("the model the engine really ran on is kept with the task (Claude Code reports it)", async () => {
  const r = await go("claude", "sonnet");
  const d = r.ev.find((e) => e.type === "diagnostic" && e.kind === "engine_model");
  assert.ok(d?.model, "engine_model reported");
});

test("Copilot's models come from `copilot help config` (its ACP session lists only auto)", async () => {
  const { copilotConfigModels } = await import("../src/catalog.js");
  const text = 'Settings:\n  `model`: AI model to use\n    - "claude-sonnet-5.5"\n    - "gpt-5.6-sol"\n\n  `stayInAutopilot`: x\n    - "no"';
  assert.deepEqual(copilotConfigModels(text), ["claude-sonnet-5.5", "gpt-5.6-sol"]);
  assert.deepEqual(copilotConfigModels("nothing here"), []);
});

test("Codex's real model is read from its own session record and reported like the other engines'", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const { codexThreadModel } = await import("../src/engines.js");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "wm-codexhome-"));
  const old = { h: process.env.CODEX_HOME, r: process.env.FAKE_CODEX_ROLLOUT };
  process.env.CODEX_HOME = home; process.env.FAKE_CODEX_ROLLOUT = "1";
  try {
    const s = Object.assign(createSession(dirs.workspace), { engine: "codex", modelChoice: { codex: { model: "gpt-6-luna", effort: "" } } });
    const ev = [];
    assert.equal(await runTurn({ session: s, text: "hi", mode: "plan", config, emit: (e) => ev.push(e) }), "completed");
    const rep = ev.find((e) => e.type === "diagnostic" && e.kind === "engine_model");
    assert.deepEqual([rep?.engine, rep?.model, rep?.effort], ["codex", "gpt-6-luna", "medium"]);
    assert.equal(codexThreadModel(home, "../../etc"), null, "a thread id that is not one is not looked up");
    assert.equal(codexThreadModel(home, "0000aaaa-0000"), null, "no record, no claim");
  } finally {
    if (old.h === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = old.h;
    if (old.r === undefined) delete process.env.FAKE_CODEX_ROLLOUT; else process.env.FAKE_CODEX_ROLLOUT = old.r;
    fs.rmSync(home, { recursive: true, force: true });
  }
});
