// Engines: a task runs on an installed coding agent's own program (fake claude/codex replaying real output).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tempDirs, stubModel, testConfig } from "./helpers.js";
import { runTurn } from "../src/agent.js";
import { createSession, getSession } from "../src/sessions.js";
import { startServer } from "../src/server.js";
import { detectEngines, explainEngineError } from "../src/engines.js";

const dirs = tempDirs();
after(() => dirs.cleanup());
const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const config = { ...testConfig("http://127.0.0.1:9/v1"), claudeBin: path.join(FIX, "fake-claude.cjs"), codexBin: path.join(FIX, "fake-codex.cjs"), antigravityBin: path.join(FIX, "fake-agy.cjs"), workbuddyCli: path.join(FIX, "fake-codebuddy.cjs") };
const run = async (engine, text, { mode = "agent", session, cfg = {} } = {}) => {
  const s = session || Object.assign(createSession(dirs.workspace), { engine });
  const events = [];
  const outcome = await runTurn({ session: s, text, mode, config: { ...config, ...cfg }, emit: (e) => events.push(e) });
  return { s, events, outcome };
};
const call = (name) => JSON.parse(fs.readFileSync(path.join(dirs.workspace, name), "utf8"));

test("Claude Code engine: its tools, text and task list reach the UI; the next message resumes its session", async () => {
  process.env.OPENROUTER_API_KEY = "must-not-leak";
  const { s, events, outcome } = await run("claude", "read the note");
  delete process.env.OPENROUTER_API_KEY;
  assert.equal(outcome, "completed");
  assert.deepEqual(events.filter((e) => e.type === "tool_call").map((e) => e.name), ["Read", "TodoWrite"]);
  assert.equal(events.find((e) => e.type === "tool_result").output, "1\thello");
  assert.deepEqual(events.find((e) => e.type === "todos").todos.map((t) => t.status), ["completed", "in_progress"]);
  assert.match(events.filter((e) => e.type === "text").map((e) => e.delta).join(""), /hello \(acceptEdits\)/);
  assert.deepEqual(getSession(s.id).engineSession, { engine: "claude", account: "claude:system", id: "sess-123" });
  const c1 = call("fake-claude-call.json");
  assert.equal(c1.prompt, "read the note", "the prompt goes on stdin");
  assert.ok(c1.args.includes("stream-json") && c1.args.includes("acceptEdits"));
  assert.equal(c1.env.OPENROUTER_API_KEY, null, "WorkMate's own key is not passed to the engine");
  const second = await run("claude", "and now?", { session: getSession(s.id) });
  assert.match(second.events.filter((e) => e.type === "text").map((e) => e.delta).join(""), /continued sess-123: and now\?/);
  assert.equal(getSession(s.id).messages.at(-1).content, "continued sess-123: and now?");
});

test("modes map to the engines' own permission settings", async () => {
  await run("claude", "plan it", { mode: "plan" });
  assert.equal(call("fake-claude-call.json").args[call("fake-claude-call.json").args.indexOf("--permission-mode") + 1], "plan");
  await run("claude", "go", { cfg: { engineApproval: "full" } });
  assert.ok(call("fake-claude-call.json").args.includes("bypassPermissions"));
  await run("codex", "look", { mode: "ask" });
  assert.ok(call("fake-codex-call.json").args.includes('sandbox_mode="read-only"'));
  await run("codex", "do", {});
  assert.ok(call("fake-codex-call.json").args.includes('sandbox_mode="workspace-write"'));
  const denied = await run("claude", "run BASH please");
  assert.ok(denied.events.some((e) => e.type === "notice" && /not allowed to use: Bash/.test(e.message)));
});

test("Codex engine: commands, file changes, task list and messages; resume uses its thread id", async () => {
  const { s, events, outcome } = await run("codex", "do it");
  assert.equal(outcome, "completed");
  assert.deepEqual(events.filter((e) => e.type === "tool_call").map((e) => e.name), ["shell", "edit"]);
  assert.match(events.find((e) => e.type === "tool_result" && e.name === "shell").output, /hello/);
  assert.equal(events.find((e) => e.type === "todos").todos.length, 2);
  assert.equal(getSession(s.id).engineSession.id, "thread-abc");
  const c = call("fake-codex-call.json");
  assert.deepEqual(c.args.slice(0, 1), ["exec"]);
  assert.ok(c.args.includes("-C") && c.args.at(-1) === "do it");
  const again = await run("codex", "more", { session: getSession(s.id) });
  assert.deepEqual(call("fake-codex-call.json").args.slice(0, 3), ["exec", "resume", "thread-abc"]);
  assert.match(again.events.find((e) => e.type === "text").delta, /resumed thread-abc/);
});

test("engine failures are explained: not signed in, usage limit, not installed; Stop ends the process", async () => {
  const login = await run("claude", "LOGIN");
  assert.equal(login.outcome, "error");
  assert.match(login.events.find((e) => e.type === "error").message, /Claude Code is not signed in[\s\S]*claude login/);
  const limit = await run("codex", "LIMIT");
  assert.match(limit.events.find((e) => e.type === "error").message, /Codex reports a usage limit/);
  const missing = await run("claude", "x", { cfg: { claudeBin: "/nonexistent/claude" } });
  assert.match(missing.events.find((e) => e.type === "error").message, /not installed/);
  const ac = new AbortController();
  const s = Object.assign(createSession(dirs.workspace), { engine: "claude" });
  const t0 = Date.now();
  setTimeout(() => ac.abort(), 300);
  const out = await runTurn({ session: s, text: "HANG", mode: "agent", config, signal: ac.signal, emit: () => {} });
  assert.equal(out, "aborted");
  assert.ok(Date.now() - t0 < 4000);
  assert.match(explainEngineError("codex", "The 'gpt-5.5' model is not supported when using Codex with a ChatGPT account."), /cannot use that model on your account/);
});

test("the daemon lists installed engines and a task's engine is set through the API", async () => {
  const list = await detectEngines(config, { fresh: true });
  assert.deepEqual(list.map((e) => [e.id, e.available, e.version, e.experimental]), [["claude", true, "2.1.292 (Claude Code)", false], ["codex", true, "codex-cli 0.166.0", false], ["antigravity", true, "1.0.2-R2040.1", true], ["workbuddy", true, "2.165.0", false]]);
  const stub = await stubModel([{ content: "x" }]);
  const srv = await startServer({ workspace: dirs.workspace, config: { ...testConfig(stub.apiBase), claudeBin: config.claudeBin, codexBin: config.codexBin }, port: 0, scheduler: false, mcp: false, channels: false });
  const api = (p, init = {}) => fetch(new URL(p, srv.url), { ...init, headers: { "content-type": "application/json", "x-workmate-token": srv.token } });
  try {
    const st = await (await api("/api/state")).json();
    assert.ok(st.engines.some((e) => e.id === "claude" && e.available));
    const s = await (await api("/api/sessions", { method: "POST" })).json();
    await api(`/api/sessions/${s.id}`, { method: "PATCH", body: JSON.stringify({ engine: "claude" }) });
    const body = await (await api(`/api/sessions/${s.id}/messages`, { method: "POST", body: JSON.stringify({ text: "via daemon", mode: "agent" }) })).text();
    assert.match(body, /"name":"Read"/);
    assert.match(body, /"type":"done","reason":"completed"/);
    assert.equal((await api(`/api/sessions/${s.id}`, { method: "PATCH", body: JSON.stringify({ engine: "nope" }) })).status, 400);
  } finally { await srv.close(); await stub.close(); }
});

test("Antigravity engine (experimental): tool steps, streamed text and resume through --conversation", async () => {
  const cfg = { antigravityBin: path.join(FIX, "fake-agy.cjs") };
  const { s, events, outcome } = await run("antigravity", "read the note", { cfg });
  assert.equal(outcome, "completed");
  assert.deepEqual(events.filter((e) => e.type === "tool_call").map((e) => [e.name, e.args.path]), [["view_file", "note.txt"]]);
  assert.equal(events.find((e) => e.type === "tool_result").output, "hello");
  assert.equal(events.filter((e) => e.type === "text").map((e) => e.delta).join(""), "The note says hello.");
  assert.equal(getSession(s.id).messages.at(-1).content, "The note says hello.");
  assert.deepEqual(getSession(s.id).engineSession, { engine: "antigravity", account: "antigravity:system", id: "conv-777" });
  const args1 = call("fake-agy-call.json").args;
  assert.deepEqual(args1.slice(0, 2), ["-p", "read the note"]);
  assert.ok(args1.includes("stream-json") && !args1.includes("--sandbox"));
  await run("antigravity", "and then?", { session: getSession(s.id), cfg });
  assert.deepEqual(call("fake-agy-call.json").args.slice(-2), ["--conversation", "conv-777"]);
  await run("antigravity", "just look", { mode: "ask", cfg });
  assert.ok(call("fake-agy-call.json").args.includes("--sandbox"));
});

test("an engine that macOS kills at start is explained, not shown as a bare failure", async () => {
  const cfg = { antigravityBin: path.join(FIX, "fake-agy.cjs") };
  const { events, outcome } = await run("antigravity", "KILLME", { cfg });
  assert.equal(outcome, "error");
  assert.match(events.find((e) => e.type === "error").message, /could not start: macOS refused to run its program/);
});

test("WorkBuddy (CodeBuddy) engine: the CLI inside WorkBuddy, run with Node, Claude-shaped events, resume, sign-in hint", async () => {
  const cfg = { workbuddyCli: path.join(FIX, "fake-codebuddy.cjs") };
  const { s, events, outcome } = await run("workbuddy", "read the note", { cfg });
  assert.equal(outcome, "completed");
  assert.deepEqual(events.filter((e) => e.type === "tool_call").map((e) => e.name), ["Read"]);
  assert.match(events.filter((e) => e.type === "text").map((e) => e.delta).join(""), /codebuddy says hello/);
  const c = call("fake-codebuddy-call.json");
  assert.deepEqual(c.args.slice(0, 5), ["-p", "--output-format", "stream-json", "--permission-mode", "acceptEdits"]);
  assert.equal(c.args.at(-1), "read the note", "the prompt is the last argument");
  await run("workbuddy", "next", { session: getSession(s.id), cfg });
  assert.ok(call("fake-codebuddy-call.json").args.join(" ").includes("--resume 01a1c3ea-5ca9"));
  const login = await run("workbuddy", "LOGIN", { cfg });
  assert.equal(login.outcome, "error");
  assert.match(login.events.find((e) => e.type === "error").message, /WorkBuddy \(CodeBuddy\) is not signed in[\s\S]*type \/login/);
  const { resolveCommand } = await import("../src/engines.js");
  const rc = resolveCommand("workbuddy", cfg);
  assert.match(rc.cmd, /node$/);
  assert.deepEqual(rc.prefix, [cfg.workbuddyCli]);
  assert.equal(resolveCommand("workbuddy", { workbuddyCli: "/nonexistent.mjs" }), null);
});
