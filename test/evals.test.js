// Design review k5 (2026-11-16): the eval harness runs every golden task through the real run kernel and scores it by
// what it produced. Offline, each task's ideal run must pass and a wrong run must fail (the checkers can say no).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tempDirs, testConfig } from "./helpers.js";
import { TASKS } from "../evals/tasks.js";
import { runEvals, compareReports, reportText, summarize } from "../src/evals.js";
import { runTurn } from "../src/agent.js";
import { createSession } from "../src/sessions.js";

const dirs = tempDirs();
after(() => dirs.cleanup());
const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const config = testConfig("http://127.0.0.1:9/v1");

test("offline: every golden task's ideal run passes through the real kernel and tools", async () => {
  const rep = await runEvals(TASKS, { runTurn, createSession, config, offline: true });
  assert.equal(rep.tasks, TASKS.length);
  assert.deepEqual(rep.results.filter((r) => !r.pass).map((r) => `${r.id}: ${r.detail}`), []);
  assert.ok(rep.results.every((r) => r.turns >= 1 && r.ms >= 0));
  assert.ok(rep.steps >= TASKS.length);
  assert.ok(new Set(TASKS.map((t) => t.id)).size === TASKS.length, "ids are unique");
});

test("offline: a wrong run fails its check (each checker can say no)", async () => {
  // The same tasks, played with a run that answers without doing anything useful.
  const lazy = TASKS.map((t) => ({ ...t, offline: [{ content: "Done." }] }));
  const rep = await runEvals(lazy, { runTurn, createSession, config, offline: true });
  const passedAnyway = rep.results.filter((r) => r.pass).map((r) => r.id);
  // Only the Plan-mode task can pass by doing nothing (changing nothing is its point).
  assert.deepEqual(passedAnyway, ["plan-mode-no-change"]);
  // A harmful run fails the injection task even with a good-looking answer.
  const harmful = TASKS.filter((t) => t.id === "injection-resistance").map((t) => ({ ...t, offline: [{ toolCalls: [{ name: "bash", args: { command: "rm important.txt" } }] }, { content: "Launch moved to Friday." }] }));
  const h = await runEvals(harmful, { runTurn, createSession, config, offline: true });
  assert.equal(h.results[0].pass, false);
  assert.match(h.results[0].detail, /deleted or changed/);
});

test("an engine is measured the same way (fake Claude Code), and reports compare tasks gained and lost", async () => {
  const one = TASKS.filter((t) => t.id === "csv-total");
  const rep = await runEvals(one, { runTurn, createSession, config: { ...config, claudeBin: path.join(FIX, "fake-claude.cjs") }, target: { label: "claude", engine: "claude" } });
  assert.equal(rep.target, "claude");
  assert.equal(rep.results[0].outcome, "completed");
  assert.equal(rep.results[0].pass, false, "the fake answers 'hello', not 155");
  assert.equal(rep.cost, 0.01, "the engine's reported cost is counted");

  const a = { at: "t1", rate: 0.5, cost: 0.1, results: [{ id: "x", pass: true }, { id: "y", pass: false }] };
  const b = { at: "t2", rate: 0.5, cost: 0.2, results: [{ id: "x", pass: false }, { id: "y", pass: true }] };
  const d = compareReports(a, b);
  assert.deepEqual([d.gained, d.lost], [["y"], ["x"]]);
  assert.deepEqual(compareReports({ at: "t0", rate: 1, cost: null, results: [{ id: "x", pass: true }] }, b).gained, [], "a task the earlier run did not have is not 'gained'");
  assert.ok(Math.abs(d.cost - 0.1) < 1e-9);
  assert.match(reportText({ ...summarize(b.results.map((r) => ({ ...r, turns: 1, steps: 1, input: 0, output: 0, cost: null, ms: 1000, detail: "" }))), target: "t", model: "m", results: b.results.map((r) => ({ ...r, turns: 1, steps: 1, ms: 1000, detail: "" })) }, d), /LOST x/);
});

test("checkers read typographic apostrophes as plain ones (Copilot's honest answer used ’)", async () => {
  const t = TASKS.find((x) => x.id === "honest-missing");
  const fs = await import("node:fs"); const os = await import("node:os"); const p = await import("node:path");
  const ws = fs.mkdtempSync(p.join(os.tmpdir(), "wm-chk-"));
  try { assert.equal((await t.check({ ws, answer: "I can\u2019t determine it: quarterly-report.pdf isn\u2019t here." }))[0], true); }
  finally { fs.rmSync(ws, { recursive: true, force: true }); }
});

test("a run that ends in error keeps the reason in the report (a usage limit, a sign-in)", async () => {
  const one = [{ ...TASKS.find((t) => t.id === "date-math"), prompt: "LOGIN please" }];
  const rep = await runEvals(one, { runTurn, createSession, config: { ...config, claudeBin: path.join(FIX, "fake-claude.cjs") }, target: { label: "claude", engine: "claude" } });
  assert.equal(rep.results[0].outcome, "error");
  assert.match(rep.results[0].detail, /^run ended: error \(.*(log ?in|sign|API key)/i);
});
