// Engines: a task runs on an installed coding agent's own program (fake claude/codex replaying real output).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tempDirs, stubModel, testConfig } from "./helpers.js";
import { runTurn } from "../src/agent.js";
import { createSession, getSession } from "../src/sessions.js";
import { startServer } from "../src/server.js";
import { detectEngines, explainEngineError } from "../src/engines.js";
import { sandboxedCommand } from "../src/sandbox.js";
import { listChanges, undoChanges } from "../src/checkpoints.js";

const dirs = tempDirs();
after(() => dirs.cleanup());
const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const config = { ...testConfig("http://127.0.0.1:9/v1"), claudeBin: path.join(FIX, "fake-claude.cjs"), codexBin: path.join(FIX, "fake-codex.cjs"), antigravityBin: path.join(FIX, "fake-agy.cjs"), copilotBin: path.join(FIX, "fake-copilot.cjs"), workbuddyCli: path.join(FIX, "fake-codebuddy.cjs"), opencodeBin: path.join(FIX, "fake-agy.cjs") }; // the ACP fake stands in for opencode
const run = async (engine, text, { mode = "agent", session, cfg = {}, approve } = {}) => {
  const s = session || Object.assign(createSession(dirs.workspace), { engine });
  const events = [];
  const outcome = await runTurn({ session: s, text, mode, config: { ...config, ...cfg }, emit: (e) => events.push(e), approve });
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
  assert.deepEqual(getSession(s.id).todos.map((t) => t.status), ["completed", "in_progress"], "an engine's task list is kept with the task (a reload showed none)");
  assert.match(events.filter((e) => e.type === "text").map((e) => e.delta).join(""), /hello \(default\)/, "Agent mode: Claude asks before acting");
  assert.deepEqual(getSession(s.id).engineSession, { engine: "claude", account: "claude:system", id: "sess-123", upto: 2 });
  const c1 = call("fake-claude-call.json");
  assert.equal(c1.prompt, "read the note", "a fresh task has no earlier conversation to hand over");
  assert.ok(c1.args.includes("stream-json") && c1.args.includes("--permission-prompt-tool"));
  assert.match(c1.appendSystemPrompt, /^You are WorkMate[\s\S]*running on Claude Code[\s\S]*<working_rules>/, "one identity: Claude Code runs as WorkMate, with its rules");
  assert.equal(c1.env.OPENROUTER_API_KEY, null, "WorkMate's own key is not passed to the engine");
  const second = await run("claude", "and now?", { session: getSession(s.id) });
  assert.match(second.events.filter((e) => e.type === "text").map((e) => e.delta).join(""), /continued sess-123: and now\?/);
  assert.equal(getSession(s.id).messages.at(-1).content, "continued sess-123: and now?");
});

test("modes map to the engines' own permission settings", async () => {
  await run("claude", "plan it", { mode: "plan" });
  assert.equal(call("fake-claude-call.json").args[call("fake-claude-call.json").args.indexOf("--permission-mode") + 1], "plan");
  // The old "full" setting no longer switches Claude Code's checks off: its questions go to the task's permission mode.
  await run("claude", "go", { cfg: { engineApproval: "full" } });
  assert.ok(!call("fake-claude-call.json").args.includes("bypassPermissions"));
  assert.equal(call("fake-claude-call.json").args[call("fake-claude-call.json").args.indexOf("--permission-mode") + 1], "default");
  await run("codex", "look", { mode: "ask" });
  assert.ok(call("fake-codex-call.json").args.includes('sandbox_mode="read-only"'));
  const unattended = await run("codex", "do", {});
  assert.ok(call("fake-codex-call.json").args.includes('sandbox_mode="read-only"'), "nobody to approve: read-only");
  assert.ok(unattended.events.some((e) => e.type === "notice" && /runs read-only/.test(e.message)));
  await run("codex", "do", { approve: async () => true });
  assert.ok(call("fake-codex-call.json").args.includes('sandbox_mode="workspace-write"'), "approved: it may work in the folder");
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
  assert.ok(c.args.includes("-C") && c.args.at(-1).endsWith("do it"));
  // Codex gets WorkMate's identity and rules as developer instructions (not in the message), on every turn.
  const dev = (args) => args.find((a) => a.startsWith("developer_instructions="));
  assert.match(JSON.parse(dev(c.args).slice("developer_instructions=".length)), /^You are WorkMate[\s\S]*running on Codex[\s\S]*<working_rules>/);
  assert.equal(c.args.at(-1), "do it", "the message is the user's own");
  const again = await run("codex", "more", { session: getSession(s.id) });
  assert.deepEqual(call("fake-codex-call.json").args.slice(0, 3), ["exec", "resume", "thread-abc"]);
  assert.ok(dev(call("fake-codex-call.json").args), "a resumed Codex turn still gets them");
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
  // Seen in the owner's task (2026-11-13): a Cloudflare challenge is not a missing sign-in.
  const cf = explainEngineError("claude", "Failed to authenticate. API Error: 403 Attention Required! | Cloudflare");
  assert.match(cf, /blocked by its provider's network protection/);
  assert.doesNotMatch(cf, /not signed in|claude login/);
  assert.match(explainEngineError("claude", "Failed to authenticate. API Error: 401 invalid x-api-key"), /not signed in/);
  const credit = explainEngineError("opencode", "Internal error: This request requires more credits, or fewer max_tokens. You requested up to 210812 tokens, but can only afford 692.");
  assert.match(credit, /out of credit/); assert.doesNotMatch(credit, /not signed in/);
});

test("the daemon lists installed engines and a task's engine is set through the API", async () => {
  const list = await detectEngines(config, { fresh: true });
  assert.deepEqual(list.map((e) => [e.id, e.available, e.version, e.experimental]), [["claude", true, "2.1.292 (Claude Code)", false], ["codex", true, "codex-cli 0.166.0", false], ["antigravity", true, "1.4.12", false], ["copilot", true, "GitHub Copilot CLI 1.0.107.", false], ["opencode", true, "1.4.12", false], ["workbuddy", true, "2.165.0", false]]);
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

test("Antigravity engine: tool steps, streamed text and resume through --conversation", async () => {
  const cfg = { antigravityBin: path.join(FIX, "fake-agy.cjs"), antigravityProtocol: "print" } // the print mode (ACP: test/acp.test.js);
  const { s, events, outcome } = await run("antigravity", "read the note", { cfg, approve: async () => true });
  assert.equal(outcome, "completed");
  assert.deepEqual(events.filter((e) => e.type === "tool_call").map((e) => [e.name, e.args.path]), [["view_file", "note.txt"]]);
  assert.equal(events.find((e) => e.type === "tool_result").output, "hello");
  assert.equal(events.filter((e) => e.type === "text").map((e) => e.delta).join(""), "The note says hello.");
  assert.equal(getSession(s.id).messages.at(-1).content, "The note says hello.");
  assert.deepEqual(getSession(s.id).engineSession, { engine: "antigravity", account: "antigravity:system", id: "conv-777", upto: 2 });
  const args1 = call("fake-agy-call.json").args;
  assert.equal(args1[0], "-p");
  assert.ok(args1[1].startsWith("<workmate_instructions>") && args1[1].endsWith("read the note"));
  assert.ok(args1.includes("stream-json") && !args1.includes("--sandbox") && args1.includes("--dangerously-skip-permissions"), "approved run");
  await run("antigravity", "and then?", { session: getSession(s.id), cfg, approve: async () => true });
  assert.deepEqual(call("fake-agy-call.json").args.slice(-2), ["--conversation", "conv-777"]);
  await run("antigravity", "just look", { mode: "ask", cfg: { ...cfg, engineSandbox: false } });
  const ro = call("fake-agy-call.json").args;
  assert.ok(ro.includes("--sandbox") && ro.join(" ").includes("--mode plan") && !ro.includes("--dangerously-skip-permissions"), "unapproved run: plan mode (agy's --sandbox alone let a write through)");
});

test("Antigravity engine: records file changes, provides fallback output for write/edit, and checkpoint is recorded", async () => {
  const cfg = { antigravityBin: path.join(FIX, "fake-agy.cjs"), antigravityProtocol: "print" } // the print mode (ACP: test/acp.test.js);
  try {
    const { s, events, outcome } = await run("antigravity", "WRITE_AND_EDIT please", { cfg, approve: async () => true });
    assert.equal(outcome, "completed");
    const call = events.find((e) => e.type === "tool_call" && e.name === "write_file");
    assert.ok(call);
    assert.equal(call.args.Path, "agy-wrote.txt");
    const result = events.find((e) => e.type === "tool_result" && e.name === "write_file");
    assert.ok(result);
    assert.equal(result.output, "wrote agy-wrote.txt");
    const changesEvent = events.find((e) => e.type === "changes");
    assert.ok(changesEvent, "changes event emitted");
    assert.deepEqual(changesEvent.files.filter(ownFiles).map((f) => [f.path, f.status, f.added]), [["agy-wrote.txt", "created", 2]]);
    const recorded = listChanges(s.id);
    assert.equal(recorded.length, 1);
    assert.deepEqual(recorded[0].files.filter(ownFiles).map((f) => f.path), ["agy-wrote.txt"]);
  } finally {
    fs.rmSync(path.join(dirs.workspace, "agy-wrote.txt"), { force: true });
  }
});

// Each fake writes a record of how it was called (fake-*-call.json): a real write, found by the workspace comparison
// like any other, and left out here so each test states only the files its scenario is about.
const ownFiles = (f) => !/^fake-[a-z]+-call\.json$/.test(f.path);
const changed = (events) => (events.find((e) => e.type === "changes")?.files || []).filter(ownFiles).map((f) => [f.path, f.status, f.added, f.removed]).sort();

// A git workspace: what git held when the turn started is the exact old content of the files an engine changes.
const gitWorkspace = (name, files) => {
  const ws = path.join(dirs.workspace, name);
  fs.mkdirSync(ws, { recursive: true });
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
  const git = (...a) => assert.equal(spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: ws, env }).status, 0, a.join(" "));
  for (const [f, body] of Object.entries(files)) fs.writeFileSync(path.join(ws, f), body);
  git("init", "-q"); git("add", "-A"); git("commit", "-qm", "base");
  return ws;
};

test("Codex changes reach the Changes card with exact old content from the workspace comparison: new, committed, untracked, announced", async () => {
  const ws = gitWorkspace("codex-git", { "tracked.txt": "one\ntwo\n" });
  fs.writeFileSync(path.join(ws, "loose.txt"), "x\n"); // untracked: its content is copied when the turn starts
  const s = Object.assign(createSession(ws), { engine: "codex" });
  const first = await run("codex", "CODEX_EDIT", { session: s, approve: async () => true });
  assert.equal(first.outcome, "completed");
  assert.deepEqual(changed(first.events), [["loose.txt", "modified", 1, 0], ["new.txt", "created", 2, 0], ["tracked.txt", "modified", 1, 1]]);
  const second = await run("codex", "CODEX_ANNOUNCE", { session: getSession(s.id), approve: async () => true });
  assert.deepEqual(changed(second.events), [["loose.txt", "modified", 1, 1]]);
  assert.equal(listChanges(s.id).length, 2);
});

test("an engine's shell command that edits a file is on the Changes card too, with its diff and undo", async () => {
  const ws = gitWorkspace("codex-shell", { "tracked.txt": "one\ntwo\n" });
  const s = Object.assign(createSession(ws), { engine: "codex" });
  const { events } = await run("codex", "CODEX_SHELL", { session: s, approve: async () => true });
  assert.deepEqual(changed(events), [["tracked.txt", "modified", 1, 1]]);
  const ch = events.find((e) => e.type === "changes");
  assert.equal(ch.files.find((f) => f.path === "tracked.txt").tool, "Codex");
  assert.deepEqual(undoChanges(s.id, ch.id, "tracked.txt").restored, ["tracked.txt"]);
  assert.equal(fs.readFileSync(path.join(ws, "tracked.txt"), "utf8"), "one\ntwo\n");
});

test("Copilot changes reach the Changes card under its own tool names, apply_patch files read from the patch", async () => {
  // The fake writes right after announcing each tool, before WorkMate can read the file: git supplies the old content.
  const cfg = { copilotBin: path.join(FIX, "fake-copilot.cjs") };
  const ws = gitWorkspace("copilot-git", { "cop-edit.txt": "old\n" });
  const { events, outcome } = await run("copilot", "COPILOT_EDIT", { session: Object.assign(createSession(ws), { engine: "copilot" }), cfg, approve: async () => true });
  assert.equal(outcome, "completed");
  assert.deepEqual(events.filter((e) => e.type === "tool_call").map((e) => e.name), ["write_file", "edit_file"]);
  assert.deepEqual(changed(events), [["cop-edit.txt", "modified", 1, 1], ["cop-new.txt", "created", 2, 0]]);
});

test("Claude Code changes reach the Changes card (old content kept when the Write is announced)", async () => {
  try {
    const { events, outcome } = await run("claude", "CLAUDE_WRITE");
    assert.equal(outcome, "completed");
    assert.deepEqual(changed(events), [["cc-wrote.txt", "created", 1, 0]]);
  } finally { fs.rmSync(path.join(dirs.workspace, "cc-wrote.txt"), { force: true }); }
});

test("Antigravity: an ERROR result (real shape: bad model) is a failed run with agy's own message", async () => {
  const cfg = { antigravityBin: path.join(FIX, "fake-agy.cjs"), antigravityProtocol: "print" } // the print mode (ACP: test/acp.test.js);
  const { events, outcome } = await run("antigravity", "BADMODEL", { cfg });
  assert.equal(outcome, "error");
  assert.match(events.find((e) => e.type === "error").message, /invalid model selection/);
});

test("an engine that macOS kills at start is explained, not shown as a bare failure", async () => {
  const cfg = { antigravityBin: path.join(FIX, "fake-agy.cjs"), antigravityProtocol: "print" } // the print mode (ACP: test/acp.test.js);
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
  assert.deepEqual(c.args.slice(0, 5), ["-p", "--output-format", "stream-json", "--permission-mode", "plan"], "nobody to approve: read-only");
  assert.equal(c.args.at(-1), "read the note", "the prompt is the last argument");
  await run("workbuddy", "next", { session: getSession(s.id), cfg });
  assert.ok(call("fake-codebuddy-call.json").args.join(" ").includes("--resume 01a1c3ea-5ca9"));
  const login = await run("workbuddy", "LOGIN", { cfg });
  assert.equal(login.outcome, "error");
  assert.match(login.events.find((e) => e.type === "error").message, /WorkBuddy \(CodeBuddy\) is not signed in[\s\S]*press Sign in for WorkBuddy in Settings/);
  const { resolveCommand } = await import("../src/engines.js");
  const rc = resolveCommand("workbuddy", cfg);
  assert.match(rc.cmd, /node$/);
  assert.deepEqual(rc.prefix, [cfg.workbuddyCli]);
  // Its own home: the WorkBuddy app's sign-in cannot be read from outside the app, so every start said "not signed in".
  assert.equal(rc.env.HOME, process.env.WORKBUDDY_CLI_HOME);
  assert.equal(rc.env.CODEBUDDY_CONFIG_DIR, path.join(rc.env.HOME, ".codebuddy"));
  assert.equal(resolveCommand("workbuddy", { workbuddyCli: "/nonexistent.mjs" }), null);
});

test("Claude Code asks WorkMate before Bash: allow runs it, deny refuses it, 'always' covers the rest of the task", async () => {
  const asked = [];
  const allow = await run("claude", "run BASH please", { approve: async (c) => { asked.push(c); return true; } });
  assert.equal(asked.length, 1);
  assert.equal(asked[0].name, "Claude Code · Bash");
  assert.equal(asked[0].args.command, "echo ran > bash-ran.txt", "the card shows the command");
  assert.ok(fs.existsSync(path.join(dirs.workspace, "bash-ran.txt")));
  fs.rmSync(path.join(dirs.workspace, "bash-ran.txt"));
  const no = await run("claude", "run BASH please", { approve: async () => false });
  assert.ok(!fs.existsSync(path.join(dirs.workspace, "bash-ran.txt")), "declined: not run");
  assert.ok(no.events.some((e) => e.type === "tool_result" && !e.ok && /declined this action in WorkMate/.test(e.output)));
  let count = 0;
  const first = await run("claude", "run BASH please", { approve: async () => { count++; return "always"; } });
  await run("claude", "run BASH again", { session: getSession(first.s.id), approve: async () => { count++; return false; } });
  assert.equal(count, 1, "'Always allow' is remembered for this task");
  assert.ok(getSession(first.s.id).allowedTools.includes("claude:Bash"));
});

test("switching engines hands over the task's conversation, and later only what the engine has not seen", async () => {
  const s = createSession(dirs.workspace);
  s.messages.push(
    { role: "user", content: "Plan a trip to Kuari Pass in October" },
    { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "write_file", arguments: '{"path":"trip.md","content":"x"}' } }] },
    { role: "tool", tool_call_id: "c1", content: "wrote" },
    { role: "assistant", content: "I wrote trip.md with a 5-day plan." },
  );
  s.engine = "claude";
  await run("claude", "now pack list please", { session: s });
  const p1 = call("fake-claude-call.json").prompt;
  assert.match(p1, /^<workmate_context>[\s\S]*User: Plan a trip to Kuari Pass in October[\s\S]*\(tools used: write_file trip\.md\)[\s\S]*Assistant: I wrote trip\.md[\s\S]*<\/workmate_context>\n\nnow pack list please$/);
  // Back in WorkMate for a turn, then Claude again: it resumes and gets only what it missed.
  const s2 = getSession(s.id);
  s2.messages.push({ role: "user", content: "add rain gear (asked in WorkMate)" }, { role: "assistant", content: "Added rain gear." });
  await run("claude", "and boots?", { session: s2 });
  const c2 = call("fake-claude-call.json");
  assert.ok(c2.args.includes("--resume"));
  assert.match(c2.prompt, /Since your last turn[\s\S]*add rain gear \(asked in WorkMate\)[\s\S]*Added rain gear\./);
  assert.doesNotMatch(c2.prompt, /Kuari Pass/, "what it already saw is not sent again");
});

test("WorkBuddy's task list, changed one item at a time, is shown and kept with the task", async () => {
  const cfg = { workbuddyCli: path.join(FIX, "fake-codebuddy.cjs") };
  const { s, events } = await run("workbuddy", "TASKS", { cfg });
  const want = [{ id: "1", content: "Buy milk", status: "completed" }, { id: "2", content: "Read book", status: "in_progress" }];
  assert.deepEqual(events.filter((e) => e.type === "todos").at(-1).todos, want, "the removed one is gone, the refused change did not count");
  assert.deepEqual(getSession(s.id).todos, want, "a reload shows it");
  const next = await run("workbuddy", "TASKS go on", { session: getSession(s.id), cfg });
  assert.deepEqual(next.events.filter((e) => e.type === "todos").at(-1).todos.map((t) => t.status), ["completed", "completed"], "the next turn changes the same list");
});

test("engines without per-action questions get one WorkMate approval per run (WorkBuddy shown)", async () => {
  const cfg = { workbuddyCli: path.join(FIX, "fake-codebuddy.cjs") };
  const asked = [];
  await run("workbuddy", "fix it", { cfg, approve: async (c) => { asked.push(c); return "always"; } });
  assert.equal(asked[0].name, "WorkBuddy (CodeBuddy) · run");
  assert.match(asked[0].args.may, /run commands and edit files/);
  const a1 = call("fake-codebuddy-call.json").args;
  assert.equal(a1[a1.indexOf("--permission-mode") + 1], "bypassPermissions");
  assert.ok(a1.includes("--append-system-prompt"));
  const read = await run("workbuddy", "fix it", { cfg, approve: async () => false });
  const a2 = call("fake-codebuddy-call.json").args;
  assert.equal(a2[a2.indexOf("--permission-mode") + 1], "plan", "declined: read-only, as the notice says");
  assert.ok(read.events.some((e) => e.type === "notice" && /runs read-only/.test(e.message)));
});

test("Antigravity unapproved run: the OS blocks writes to the workspace (macOS), an approved run can write", { skip: process.platform !== "darwin" }, async () => {
  const cfg = { antigravityBin: path.join(FIX, "fake-agy.cjs"), antigravityProtocol: "print" } // the print mode (ACP: test/acp.test.js);
  const out = path.join(dirs.root, "probe-result.txt");
  const callFile = path.join(dirs.root, "agy-call.json");
  process.env.FAKE_AGY_PROBE_FILE = out; process.env.FAKE_AGY_CALL_FILE = callFile;
  try {
    const declined = await run("antigravity", "WRITEPROBE please", { cfg, approve: async () => false });
    assert.equal(declined.outcome, "completed", "the run itself still completes");
    assert.equal(fs.readFileSync(out, "utf8"), "blocked", "write refused by the sandbox");
    assert.ok(!fs.existsSync(path.join(dirs.workspace, "probe.txt")));
    assert.match(declined.events.find((e) => e.type === "notice").message, /operating system blocks its file writes/);
    const approved = await run("antigravity", "WRITEPROBE please", { cfg, approve: async () => true });
    assert.equal(approved.outcome, "completed");
    assert.equal(fs.readFileSync(out, "utf8"), "wrote");
    assert.equal(fs.readFileSync(path.join(dirs.workspace, "probe.txt"), "utf8"), "changed");
  } finally { delete process.env.FAKE_AGY_PROBE_FILE; delete process.env.FAKE_AGY_CALL_FILE; }
});

// ---- GitHub Copilot CLI (event shapes recorded from a live run, 1.0.107) ----
test("Copilot engine: tool steps, streamed answer, resume with --resume, and the CLI is ended after its result", async () => {
  const cfg = { copilotBin: path.join(FIX, "fake-copilot.cjs") };
  const t0 = Date.now();
  const { s, events, outcome } = await run("copilot", "read the note", { cfg, approve: async () => true });
  assert.equal(outcome, "completed");
  assert.ok(Date.now() - t0 < 15000, "the fake lingers 60 s after its result; WorkMate ends it");
  assert.deepEqual(events.filter((e) => e.type === "tool_call").map((e) => [e.name, e.args.path ?? e.args.command]), [["read_file", "note.txt"], ["shell", "touch x"]]);
  const results = events.filter((e) => e.type === "tool_result");
  assert.deepEqual(results.map((e) => [e.ok, e.output.slice(0, 30)]), [[true, "hello\n"], [false, "Permission to run this tool wa"]]);
  assert.equal(events.filter((e) => e.type === "text").map((e) => e.delta).join(""), "The note says hello.");
  assert.equal(getSession(s.id).messages.at(-1).content, "The note says hello.");
  assert.deepEqual(getSession(s.id).engineSession, { engine: "copilot", account: "copilot:system", id: "cop-777", upto: 2 });
  const a1 = call("fake-copilot-call.json").args;
  assert.equal(a1[0], "-p");
  assert.ok(a1[1].startsWith("<workmate_instructions>") && a1[1].endsWith("read the note"));
  assert.ok(a1.includes("json") && a1.includes("--allow-all-tools") && !a1.includes("--deny-tool"), "approved run: tools allowed (the OS sandbox and its own path limits still apply)");
  assert.ok(a1.includes("--disable-client-telemetry") && a1.join(" ").includes("--secret-env-vars OPENROUTER_API_KEY"), "no telemetry, WorkMate's keys hidden from its tools");
  await run("copilot", "and then?", { session: getSession(s.id), cfg, approve: async () => true });
  assert.deepEqual(call("fake-copilot-call.json").args.slice(-2), ["--resume", "cop-777"]);
  await run("copilot", "just look", { mode: "ask", cfg, approve: async () => false });
});

test("Copilot unapproved or Ask mode: only reads are allowed, enforced by deny rules; plan mode is passed through; the model is configurable", async () => {
  process.env.FAKE_COPILOT_CALL_FILE = path.join(dirs.root, "copilot-call.json");
  const cfg = { copilotBin: path.join(FIX, "fake-copilot.cjs"), copilotModel: "gpt-6-luna" };
  try {
    await run("copilot", "look", { cfg, approve: async () => false });
    const ro = JSON.parse(fs.readFileSync(process.env.FAKE_COPILOT_CALL_FILE, "utf8")).args;
    assert.deepEqual(ro.slice(ro.indexOf("--allow-tool"), ro.indexOf("--allow-tool") + 6), ["--allow-tool", "read", "--deny-tool", "write", "--deny-tool", "shell"]);
    assert.ok(!ro.includes("--allow-all-tools") && ro.join(" ").includes("--model gpt-6-luna"));
    await run("copilot", "plan it", { mode: "plan", cfg });
    const plan = JSON.parse(fs.readFileSync(process.env.FAKE_COPILOT_CALL_FILE, "utf8")).args;
    assert.ok(plan.join(" ").includes("--mode plan") && plan.includes("--deny-tool"));
  } finally { delete process.env.FAKE_COPILOT_CALL_FILE; }
});

test("Copilot errors are explained: not signed in, non-zero exit, killed at start; WorkMate's own key never reaches it", async () => {
  const cfg = { copilotBin: path.join(FIX, "fake-copilot.cjs") };
  process.env.OPENROUTER_API_KEY = "must-not-leak";
  try { await run("copilot", "hello", { cfg, approve: async () => true }); } finally { delete process.env.OPENROUTER_API_KEY; }
  assert.equal(call("fake-copilot-call.json").env.OPENROUTER_API_KEY, null);
  const noauth = await run("copilot", "NOAUTH", { cfg, approve: async () => true });
  assert.equal(noauth.outcome, "error");
  assert.match(noauth.events.find((e) => e.type === "error").message, /GitHub Copilot is not signed in\. Open a terminal and run `copilot login`/);
  const failed = await run("copilot", "FAILEXIT", { cfg, approve: async () => true });
  assert.equal(failed.outcome, "error");
  assert.match(failed.events.find((e) => e.type === "error").message, /GitHub Copilot: GitHub Copilot ended with exit code 2/);
  const killed = await run("copilot", "KILLME", { cfg, approve: async () => true });
  assert.match(killed.events.find((e) => e.type === "error").message, /could not start: macOS refused to run its program/);
});

test("Copilot runs in the OS sandbox: an unapproved run cannot write the workspace, an approved one can (macOS)", { skip: process.platform !== "darwin" }, async () => {
  const cfg = { copilotBin: path.join(FIX, "fake-copilot.cjs") };
  const out = path.join(dirs.root, "copilot-probe.txt");
  fs.rmSync(path.join(dirs.workspace, "probe.txt"), { force: true }); // left by the Antigravity test in the shared workspace
  process.env.FAKE_COPILOT_PROBE_FILE = out; process.env.FAKE_COPILOT_CALL_FILE = path.join(dirs.root, "copilot-call2.json");
  try {
    const declined = await run("copilot", "WRITEPROBE", { cfg, approve: async () => false });
    assert.equal(declined.outcome, "completed");
    assert.equal(fs.readFileSync(out, "utf8"), "blocked", "read-only run: the OS refused the write");
    assert.ok(!fs.existsSync(path.join(dirs.workspace, "probe.txt")));
    assert.match(declined.events.find((e) => e.type === "notice" && /read-only/.test(e.message)).message, /operating system blocks its file writes/);
    const approved = await run("copilot", "WRITEPROBE", { cfg, approve: async () => true });
    assert.equal(approved.outcome, "completed");
    assert.equal(fs.readFileSync(out, "utf8"), "wrote");
    assert.equal(fs.readFileSync(path.join(dirs.workspace, "probe.txt"), "utf8"), "changed");
    const elsewhere = path.join(os.userInfo().homedir, `wm-copilot-escape-${process.pid}.txt`);
    assert.throws(() => { const w = sandboxedCommand("/bin/bash", ["-c", `echo x > ${elsewhere}`], { workspace: dirs.workspace, extraWrite: [], unhide: [".config/gh"], writeWorkspace: true }); const r = spawnSync(w.cmd, w.args); if (r.status === 0) throw new Error("wrote outside"); throw new Error("blocked"); }, /blocked/);
    assert.equal(fs.existsSync(elsewhere), false);
  } finally { delete process.env.FAKE_COPILOT_PROBE_FILE; delete process.env.FAKE_COPILOT_CALL_FILE; }
});

test("Claude Code background sub-agent: the turn ends, a message meanwhile goes to the same process, its own follow-up comes back as a turn", async () => {
  const { setBackgroundSink, backgroundTasks } = await import("../src/background.js");
  const bg = [], kept = [], reports = [];
  setBackgroundSink({ event: (id, e) => bg.push({ id, e }), keep: (id, r) => kept.push({ id, r }), report: (id, r) => reports.push({ id, r }) });
  const until = async (f, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (f()) return; await new Promise((r) => setTimeout(r, 20)); } throw new Error("timeout"); };
  process.env.FAKE_BG_MS = "1500";
  const s = Object.assign(createSession(dirs.workspace), { engine: "claude" });
  const turn = async (text, extra = {}) => { const events = []; const outcome = await runTurn({ session: s, text, mode: "agent", config, emit: (e) => events.push(e), approve: async () => true, ask: async () => "", ...extra }); return { events, outcome }; };
  try {
    const t1 = await turn("REPLAY:claude-2.1.311-background-agent.jsonl");
    assert.equal(t1.outcome, "completed");
    assert.ok(call("fake-claude-call.json").args.includes("--replay-user-messages"));
    assert.match(call("fake-claude-call.json").appendSystemPrompt, /<subagents>[\s\S]*run_in_background: true/, "Claude Code is told how to start long work in the background");
    const pid = call("fake-claude-call.json").pid;
    assert.equal(t1.events.filter((e) => e.type === "subagent").at(-1).status, "running", "the turn ended while the sub-agent works");
    assert.match(t1.events.filter((e) => e.type === "notice").map((e) => e.message).join(" "), /in the background\. You can keep talking/);
    assert.ok(backgroundTasks().includes(s.id));

    // A message meanwhile: answered by the same process at once (the recorded answer), the sub-agent still working.
    const t2 = await turn("While that runs: what is 17 x 23?");
    assert.equal(t2.outcome, "completed");
    assert.match(t2.events.filter((e) => e.type === "text").map((e) => e.delta).join(""), /391/);
    assert.equal(call("fake-claude-call.json").pid, pid, "no new process");
    assert.ok(backgroundTasks().includes(s.id), "still working in the background");

    // The sub-agent ends on its card (live stream); the CLI's own follow-up is held and handed over as a report.
    await until(() => reports.some(({ id, r }) => id === s.id && r.replay));
    assert.ok(bg.some(({ id, e }) => id === s.id && e.type === "subagent" && ["completed", "error"].includes(e.status)), "the card followed it after the turn");
    assert.ok(bg.some(({ id, e }) => id === s.id && e.type === "sub"), "its own steps reached its card");
    assert.ok(!bg.some(({ e }) => e.type === "text"), "the main agent's text is never put on the cards' stream");
    assert.equal(kept.length, 1, "its record is saved with the task");

    // The follow-up turn shows what Claude Code said by itself, then the process ends (nothing left running).
    const t3 = await turn("[From WorkMate, not from the user] …", { note: "background_reports" });
    assert.equal(t3.outcome, "completed");
    assert.match(t3.events.filter((e) => e.type === "text").map((e) => e.delta).join(""), /background agent did not finish/);
    assert.match(getSession(s.id).messages.at(-1).content, /background agent did not finish/);
    assert.deepEqual(backgroundTasks().filter((id) => id === s.id), []);
  } finally { delete process.env.FAKE_BG_MS; }
});

test("Claude Code background: a message after its own follow-up shows that follow-up first, and the turn ends at the answer to the message", async () => {
  const { setBackgroundSink, backgroundTasks } = await import("../src/background.js");
  const reports = [];
  setBackgroundSink({ event: () => {}, keep: () => {}, report: (id, r) => reports.push({ id, r }) });
  const until = async (f, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (f()) return; await new Promise((r) => setTimeout(r, 20)); } throw new Error("timeout"); };
  process.env.FAKE_BG_MS = "100";
  const s = Object.assign(createSession(dirs.workspace), { engine: "claude" });
  const turn = async (text) => { const events = []; const outcome = await runTurn({ session: s, text, mode: "agent", config, emit: (e) => events.push(e), approve: async () => true, ask: async () => "" }); return { events, outcome }; };
  try {
    assert.equal((await turn("REPLAY:claude-2.1.311-background-agent.jsonl")).outcome, "completed");
    await until(() => reports.some(({ id }) => id === s.id));
    const t2 = await turn("What is 17 x 23?");
    assert.equal(t2.outcome, "completed");
    const said = t2.events.filter((e) => e.type === "text").map((e) => e.delta).join("");
    assert.match(said, /background agent did not finish[\s\S]*391/, "its own follow-up first, then the answer");
    const msgs = getSession(s.id).messages.slice(-3).map((m) => [m.role, String(m.content).slice(0, 30)]);
    assert.deepEqual(msgs.map((m) => m[0]), ["assistant", "user", "assistant"], "the follow-up is kept before the message it preceded");
    assert.match(msgs[0][1], /background agent did not/, "its follow-up is in the history, not lost");
    assert.match(msgs[2][1], /391/);
    assert.equal(reports.find(({ id }) => id === s.id).r.ready(), false, "the held follow-up was shown, so no turn is started for it");
    assert.deepEqual(backgroundTasks().filter((id) => id === s.id), []);
  } finally { delete process.env.FAKE_BG_MS; }
});

test("engines are asked for their version at once, and an unchanged program is not started again", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wm-detect-"));
  const count = path.join(dir, "count");
  const bin = path.join(dir, "slow-engine");
  fs.writeFileSync(bin, `#!/usr/bin/env node\nconst fs = require("fs"); fs.appendFileSync(${JSON.stringify(count)}, "start " + Date.now() + "\\n");\nsetTimeout(() => { fs.appendFileSync(${JSON.stringify(count)}, "end " + Date.now() + "\\n"); console.log("9.9.9"); }, 1500);\n`, { mode: 0o755 });
  const cfg = { claudeBin: bin, codexBin: bin, copilotBin: bin, opencodeBin: bin };
  const list = await detectEngines(cfg, { fresh: true });
  const marks = fs.readFileSync(count, "utf8").split("\n").filter(Boolean).map((l) => l.split(" "));
  const starts = marks.filter((m) => m[0] === "start").map((m) => +m[1]), ends = marks.filter((m) => m[0] === "end").map((m) => +m[1]);
  assert.ok(starts.length >= 4 && Math.max(...starts) < Math.min(...ends), "every engine was asked before the first one answered (asked at once, not one after another)");
  assert.equal(list.find((e) => e.id === "codex").version, "9.9.9");
  const asked = fs.readFileSync(count, "utf8").split("\n").filter((l) => l.startsWith("start")).length;
  const { forgetEngineVersions } = await import("../src/engines.js");
  await detectEngines(cfg, { maxAge: 0 }); // the minute is over, the program did not change
  assert.equal(fs.readFileSync(count, "utf8").split("\n").filter((l) => l.startsWith("start")).length, asked, "an unchanged program is not started again");
  await detectEngines(cfg, { fresh: true });
  assert.equal(fs.readFileSync(count, "utf8").split("\n").filter((l) => l.startsWith("start")).length, asked * 2, "fresh (after an update) always asks");
  forgetEngineVersions();
  fs.rmSync(dir, { recursive: true, force: true });
});
