// The loop's robustness round (2026-11-14), from the owner's real tasks: a repeated failing step burned turns
// (stuck detection), models' bash `timeout` was refused 23 times (now read and bounded), and automation runs cut by
// a quit or crash ended with no reason (now marked on the task).
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { tempDirs, stubModel, testConfig } from "./helpers.js";
import { runTurn } from "../src/agent.js";
import { createSession, getSession, saveSession, markInterruptedRuns } from "../src/sessions.js";
import { bashTimeoutMs } from "../src/tools.js";
import { stuckWatch } from "../src/stuck.js";
import { createApp } from "../src/app.js";
import { startServer } from "../src/server.js";

const dirs = tempDirs();
after(() => dirs.cleanup());

const lastTurn = (body) => body.tool_choice === "none";

test("the same failing call: noted on the second failure, not run a third time, and the run wraps up as stuck", async () => {
  const stub = await stubModel((body) => (lastTurn(body) ? { content: "I could not read missing.txt: it does not exist." } : { toolCalls: [{ name: "read_file", args: { path: "missing.txt" } }] }));
  try {
    const s = createSession(dirs.workspace);
    const events = [];
    const outcome = await runTurn({ session: s, text: "read missing.txt", mode: "ask", config: { ...testConfig(stub.apiBase), maxTurns: 10 }, emit: (e) => events.push(e) });
    assert.equal(outcome, "stuck");
    const results = events.filter((e) => e.type === "tool_result");
    assert.equal(results.length, 3);
    assert.deepEqual(results.map((r) => r.ok), [false, false, false]);
    assert.match(results[2].output, /^Not run: this exact read_file call already failed 2 times/);
    assert.equal(results[2].gate, "refused");
    const tools = s.messages.filter((m) => m.role === "tool").map((m) => m.content);
    assert.doesNotMatch(tools[0], /\[WorkMate:/, "one failure is not a pattern");
    assert.match(tools[1], /failed 2 times the same way/);
    assert.equal(stub.requests.length, 4, "three tool turns, then one answer turn; not ten turns");
    assert.match(stub.requests[3].body.messages.at(-1).content, /same step failed repeatedly/);
    assert.equal(s.messages.at(-1).content, "I could not read missing.txt: it does not exist.");
    assert.ok(events.some((e) => e.type === "notice" && /did not run it a third time/.test(e.message)));
    assert.ok(events.some((e) => e.type === "diagnostic" && e.kind === "stuck"));
    assert.deepEqual(events.at(-1), { type: "done", reason: "stuck" });
  } finally { await stub.close(); }
});

test("the same error from different calls: one note on the third, and the run goes on", async () => {
  const files = ["a.txt", "b.txt", "c.txt", "d.txt"];
  const stub = await stubModel((body, n) => (n < files.length ? { toolCalls: [{ name: "read_file", args: { path: files[n] } }] } : { content: "None of those files exist." }));
  try {
    const s = createSession(dirs.workspace);
    const outcome = await runTurn({ session: s, text: "read them", mode: "ask", config: { ...testConfig(stub.apiBase), maxTurns: 10 }, emit: () => {} });
    assert.equal(outcome, "completed");
    const notes = s.messages.filter((m) => m.role === "tool").map((m) => /has failed 3 times in this run/.test(m.content));
    assert.deepEqual(notes, [false, false, true, false], "once per error, on the third");
  } finally { await stub.close(); }
});

test("stuck watch: a success clears the count, a different error starts again, argument order does not matter", () => {
  const w = stuckWatch();
  assert.equal(w.after("edit_file", { path: "x", old: "a" }, false, "Error: old_string must occur exactly once; found 2"), null);
  assert.equal(w.after("edit_file", { old: "a", path: "x" }, true, "ok"), null, "it worked: the slate is clean");
  assert.equal(w.after("edit_file", { path: "x", old: "a" }, false, "Error: old_string must occur exactly once; found 2"), null);
  assert.equal(w.before("edit_file", { path: "x", old: "a" }), null);
  assert.equal(w.after("edit_file", { path: "x", old: "a" }, false, "Error: ENOENT"), null, "a different failure is new information");
  assert.match(w.after("edit_file", { old: "a", path: "x" }, false, "Error: ENOENT\nmore"), /failed 2 times/);
  assert.match(w.before("edit_file", { path: "x", old: "a" }), /^Not run/);
  assert.equal(w.stuck.name, "edit_file");
});

test("bash timeout: seconds or milliseconds, text or number, bounded to 1 s .. 10 min", () => {
  assert.equal(bashTimeoutMs(undefined), 120000);
  assert.equal(bashTimeoutMs("180000"), 180000);
  assert.equal(bashTimeoutMs(300000), 300000);
  assert.equal(bashTimeoutMs("15"), 15000);
  assert.equal(bashTimeoutMs(300), 300000);
  assert.equal(bashTimeoutMs(3_600_000), 600000);
  assert.equal(bashTimeoutMs(0.1), 1000);
  assert.equal(bashTimeoutMs("soon"), 120000);
  assert.equal(bashTimeoutMs(-5), 120000);
});

test("bash accepts the timeout a model sends, and it is applied", async () => {
  const stub = await stubModel((body, n) => (n === 0 ? { toolCalls: [{ name: "bash", args: { command: "sleep 5", timeout: "1" } }] } : { content: "It timed out." }));
  try {
    const s = createSession(dirs.workspace);
    const events = [];
    const t0 = Date.now();
    await runTurn({ session: s, text: "sleep", mode: "agent", config: { ...testConfig(stub.apiBase), bashSandbox: "off" }, emit: (e) => events.push(e), approve: async () => true });
    const r = events.find((e) => e.type === "tool_result");
    assert.doesNotMatch(r.output, /not a known argument/);
    assert.match(r.output, /timed out after 1s/);
    assert.ok(Date.now() - t0 < 4500);
  } finally { await stub.close(); }
});

test("a run cut by a crash is marked at the next start; a run alive in this process is left alone", () => {
  const dead = createSession(dirs.workspace, "⏰ watchdog");
  dead.messages.push({ role: "user", content: "check" });
  dead.running = { since: "2026-11-09T16:30:00.000Z", pid: 2 ** 22 + 12345, m: 0, mode: "agent" };
  saveSession(dead);
  const live = createSession(dirs.workspace, "mine");
  live.running = { since: new Date().toISOString(), pid: process.pid, m: 0, mode: "agent" };
  saveSession(live);
  const marked = markInterruptedRuns();
  assert.deepEqual(marked.map((r) => r.id), [dead.id]);
  const d = getSession(dead.id);
  assert.equal(d.running, undefined);
  assert.match(d.lastError.message, /^Interrupted: WorkMate stopped while this was running \(started 2026-11-09T16:30:00\.000Z\)/);
  assert.equal(d.activity.at(-1).k, "end");
  assert.equal(d.activity.at(-1).reason, "interrupted");
  assert.ok(getSession(live.id).running, "a live run keeps its mark");
  assert.deepEqual(markInterruptedRuns(), [], "marked once");
});

test("a run stopped because WorkMate is quitting says so; the running mark is set while it runs and cleared after", async () => {
  const stub = await stubModel([{ content: "slow", delayMs: 3000 }]);
  try {
    const app = createApp({ workspace: dirs.workspace, config: testConfig(stub.apiBase) });
    const s = createSession(dirs.workspace);
    const ac = new AbortController();
    const p = app.runTurn({ session: s, text: "hi", mode: "agent", signal: ac.signal, emit: () => {} });
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(getSession(s.id).running?.since, "saved with the task while it runs");
    app.closing = true;
    ac.abort();
    assert.equal(await p, "aborted");
    const kept = getSession(s.id);
    assert.equal(kept.running, undefined);
    assert.match(kept.lastError.message, /WorkMate was quit while this was running/);
    assert.equal(kept.activity.at(-1).why, "WorkMate was quit while this ran");
  } finally { await stub.close(); }
});

test("the daemon marks runs cut by a crash when it starts (the path the app takes)", async () => {
  const dead = createSession(dirs.workspace, "⏰ hourly");
  dead.running = { since: "2026-11-09T18:30:00.000Z", pid: 2 ** 22 + 54321, m: 0, mode: "agent" };
  saveSession(dead);
  const srv = await startServer({ workspace: dirs.workspace, config: testConfig("http://127.0.0.1:9/v1"), port: 0, scheduler: false, mcp: false, channels: false });
  try {
    assert.match(getSession(dead.id).lastError?.message || "", /^Interrupted/);
  } finally { await srv.close(); }
});

// Tool results a model can act on (2026-11-14), from the errors in the owner's tasks.
import fs from "node:fs";
import path from "node:path";
import { BUILTIN_TOOLS, editMismatch } from "../src/tools.js";

const toolNamed = (n) => BUILTIN_TOOLS.find((t) => t.name === n);

test("a missing file says which, and what the nearest folder holds, closest names first", async () => {
  fs.mkdirSync(path.join(dirs.workspace, "src", "lib", "db"), { recursive: true });
  fs.writeFileSync(path.join(dirs.workspace, "src", "lib", "db", "index.js"), "x");
  fs.writeFileSync(path.join(dirs.workspace, "src", "lib", "dbutil.ts"), "x");
  fs.writeFileSync(path.join(dirs.workspace, "src", "lib", "auth.ts"), "x");
  const stub = await stubModel((body, n) => (n === 0 ? { toolCalls: [{ name: "read_file", args: { path: "src/lib/db/index.ts" } }, { name: "list_files", args: { path: "src/nope/deeper" } }] } : { content: "ok" }));
  try {
    const events = [];
    await runTurn({ session: createSession(dirs.workspace), text: "read", mode: "ask", config: testConfig(stub.apiBase), emit: (e) => events.push(e) });
    const [a, b] = events.filter((e) => e.type === "tool_result").map((e) => e.output);
    assert.equal(a, "Error: no such file or folder: src/lib/db/index.ts. The nearest existing folder is src/lib/db/, which holds: index.js. Use list_files or grep to find the right path.");
    assert.match(b, /^Error: no such file or folder: src\/nope\/deeper\. The nearest existing folder is src\/, which holds: lib\//);
    assert.ok(!a.includes(dirs.workspace), "workspace paths are shown relative");
  } finally { await stub.close(); }
});

test("an edit that does not match says where: every match's line, or the line that matches without indentation", () => {
  const text = "a\n  const x = 1;\nb\nfoo\nfoo\n";
  assert.match(editMismatch(text, "foo", 2), /found 2, at lines 4, 5\. Include a few surrounding lines/);
  assert.match(editMismatch(text, "const x = 1;\nb", 0), /^old_string was not found exactly\. Its first line appears \(ignoring indentation\) at line 2/);
  assert.match(editMismatch(text, "zzz", 0), /may have changed since you read it/);
  // Through the tool itself, the way the model gets it.
  fs.writeFileSync(path.join(dirs.workspace, "e.txt"), text);
  assert.throws(() => toolNamed("edit_file").run({ path: "e.txt", old_string: "foo", new_string: "bar" }, { workspace: dirs.workspace }), /at lines 4, 5/);
});

test("common near-miss argument shapes are accepted: one task, a todo list as text with extra fields, an empty path", async () => {
  const todo = toolNamed("todo_write").normalize({ todos: JSON.stringify([{ content: "a", status: "pending", receipt: { file: "x" } }]) });
  assert.deepEqual(todo, { todos: [{ content: "a", status: "pending" }] });
  assert.deepEqual(toolNamed("list_files").normalize({ path: "" }), { path: "." });
  const stub = await stubModel((body, n) => {
    if (n === 0) return { toolCalls: [{ name: "task", args: { description: "count", prompt: "Say 7." } }] };
    return { content: n === 1 ? "7" : "The sub-agent said 7." };
  });
  try {
    const events = [];
    const outcome = await runTurn({ session: createSession(dirs.workspace), text: "delegate", mode: "agent", config: testConfig(stub.apiBase), emit: (e) => events.push(e) });
    assert.equal(outcome, "completed");
    const r = events.find((e) => e.type === "tool_result" && e.name === "task");
    assert.ok(r.ok, r.output);
    assert.ok(events.some((e) => e.type === "subagent" && e.description === "count"));
  } finally { await stub.close(); }
});
