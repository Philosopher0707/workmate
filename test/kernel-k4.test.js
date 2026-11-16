// Design review k4 (2026-11-16): one versioned event protocol (src/events.js), an append-only event log per task
// (src/eventlog.js) and a version on the stored task.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tempDirs, stubModel, testConfig } from "./helpers.js";
import { runTurn } from "../src/agent.js";
import { createSession, saveSession, getSession, deleteSession, restoreSession, eventLogFile, SESSION_VERSION } from "../src/sessions.js";
import { openEventLog, readEventLog, MAX_BYTES } from "../src/eventlog.js";
import { eventProblem, EVENT_VERSION } from "../src/events.js";

const dirs = tempDirs();
after(() => dirs.cleanup());

test("a run's events are logged with the task, in order, streamed text joined, done last; deleted and restored with it", async () => {
  const model = await stubModel([
    { toolCalls: [{ name: "todo_write", args: { todos: [{ content: "a", status: "in_progress" }] } }] },
    { content: "All done here." },
  ]);
  try {
    const s = createSession(dirs.workspace);
    await runTurn({ session: s, text: "plan it", mode: "agent", config: testConfig(model.apiBase), emit: () => {}, ask: async () => "" });
    await runTurn({ session: s, text: "/help", mode: "agent", config: testConfig(model.apiBase), emit: () => {}, ask: async () => "" });
    const log = readEventLog(s.id);
    assert.ok(log.every((l) => l.v === EVENT_VERSION && l.at && l.run));
    const runs = [...new Set(log.map((l) => l.run))];
    assert.equal(runs.length, 2, "each run has its own id");
    const first = log.filter((l) => l.run === runs[0]).map((l) => l.e);
    assert.deepEqual(first[0], { type: "user", text: "plan it", mode: "agent" });
    assert.ok(first.some((e) => e.type === "tool_call" && e.name === "todo_write"));
    assert.deepEqual(first.filter((e) => e.type === "text"), [{ type: "text", delta: "All done here." }], "one text event, not one per token");
    assert.deepEqual(first.at(-1), { type: "done", reason: "completed" });
    for (const l of log) assert.equal(eventProblem(l.e), null, JSON.stringify(l.e));
    assert.equal((fs.statSync(eventLogFile(s.id)).mode & 0o777), 0o600);

    assert.ok(deleteSession(s.id));
    assert.equal(fs.existsSync(eventLogFile(s.id)), false, "the log went to the trash with the task");
    assert.ok(restoreSession(s.id));
    assert.equal(readEventLog(s.id).length, log.length, "and came back with it");
  } finally { await model.close(); }
});

test("the log masks secrets, stops at its size limit with a last line, and an ephemeral task has none", () => {
  const s = createSession(dirs.workspace);
  const l = openEventLog(s.id);
  l.write({ type: "notice", message: "key sk-or-v1-0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef here" });
  l.close();
  assert.doesNotMatch(fs.readFileSync(eventLogFile(s.id), "utf8"), /sk-or-v1-0123456789abcdef/);
  fs.writeFileSync(eventLogFile(s.id), "x".repeat(MAX_BYTES - 50) + "\n");
  const full = openEventLog(s.id);
  full.write({ type: "notice", message: "y".repeat(200) });
  full.write({ type: "notice", message: "after" });
  full.close();
  const tail = fs.readFileSync(eventLogFile(s.id), "utf8").split("\n").filter(Boolean).slice(-1)[0];
  assert.match(tail, /Event log full/);
  assert.ok(fs.statSync(eventLogFile(s.id)).size < MAX_BYTES + 400);
  const eph = Object.assign(createSession(dirs.workspace), { ephemeral: true });
  openEventLog(eph.id, { ephemeral: true }).write({ type: "notice", message: "x" });
  assert.equal(fs.existsSync(eventLogFile(eph.id)), false);
});

test("the protocol: required fields and types, known done reasons, nested sub-agent events", () => {
  assert.equal(eventProblem({ type: "tool_result", id: "1", name: "x", ok: true, output: "" }), null);
  assert.match(eventProblem({ type: "tool_result", id: "1", name: "x", ok: "yes", output: "" }), /tool_result\.ok should be boolean/);
  assert.match(eventProblem({ type: "made_up" }), /unknown event type/);
  assert.match(eventProblem({ type: "done", reason: "whatever" }), /done\.reason/);
  assert.match(eventProblem({ type: "sub", sub: "s1", e: { type: "text" } }), /sub\.e: text\.delta/);
  assert.equal(eventProblem({ type: "notice", message: "m", extra: 1 }), null, "extra fields are allowed");
});

test("a stored task carries its format version; a task saved by a newer WorkMate is not overwritten", () => {
  const s = createSession(dirs.workspace);
  assert.equal(getSession(s.id).v, SESSION_VERSION);
  const newer = { ...getSession(s.id), v: SESSION_VERSION + 1, futureField: "kept" };
  fs.writeFileSync(eventLogFile(s.id).replace(".events.ndjson", ".json"), JSON.stringify(newer));
  assert.throws(() => saveSession(getSession(s.id)), /saved by a newer WorkMate/);
  assert.equal(getSession(s.id).futureField, "kept");
});

test("the event log downloads through the daemon (token required), and a task without one says so", async () => {
  const { startServer } = await import("../src/server.js");
  const srv = await startServer({ workspace: dirs.workspace, config: testConfig("http://127.0.0.1:9/v1"), port: 0, scheduler: false, mcp: false, channels: false });
  try {
    const s = createSession(dirs.workspace, "Log me");
    const l = openEventLog(s.id); l.write({ type: "notice", message: "hello log" }); l.close();
    const url = new URL(`/api/sessions/${s.id}/eventlog`, srv.url);
    assert.equal((await fetch(url)).status, 401);
    const r = await fetch(url, { headers: { "x-workmate-token": srv.token } });
    assert.equal(r.status, 200);
    assert.match(r.headers.get("content-disposition"), /Log-me\.events\.ndjson/);
    assert.deepEqual(JSON.parse((await r.text()).trim()).e, { type: "notice", message: "hello log" });
    const none = createSession(dirs.workspace);
    assert.equal((await fetch(new URL(`/api/sessions/${none.id}/eventlog`, srv.url), { headers: { "x-workmate-token": srv.token } })).status, 404);
  } finally { await srv.close(); }
});
