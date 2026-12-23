// Antigravity over ACP (`agy acp`, src/acp.js; 2026-11-16): WorkMate's identity as a system-prompt addition, its tools as
// the session's MCP server, Plan mode set and enforced, the run's one approval covering the engine's questions, a resumed
// conversation loaded by id (its replay not shown again), and a fresh start with the handover when it cannot be loaded.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tempDirs, testConfig } from "./helpers.js";
import { runTurn } from "../src/agent.js";
import { createSession, getSession } from "../src/sessions.js";
import { startServer } from "../src/server.js";
import { forgetEngineVersions } from "../src/engines.js";

const dirs = tempDirs();
process.env.FAKE_AGY_VERSION = "1.5.9"; // ACP needs agy 1.5.9 or later (older keeps the print mode)
const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const config = { ...testConfig("http://127.0.0.1:9/v1"), antigravityBin: path.join(FIX, "fake-agy.cjs"), engineSandbox: false };
// The bridge needs the daemon's address (WorkMate's tools reach engines through it).
const srv = await startServer({ workspace: dirs.workspace, config, port: 0, scheduler: false, mcp: false, channels: false });
after(async () => { await srv.close(); dirs.cleanup(); });
const rec = () => JSON.parse(fs.readFileSync(path.join(dirs.workspace, "fake-agy-acp.json"), "utf8"));
const go = async (text, { session, mode = "agent", approve = async () => true } = {}) => {
  const s = session || Object.assign(createSession(dirs.workspace), { engine: "antigravity" });
  const events = []; const asked = [];
  const outcome = await runTurn({ session: s, text, mode, config, emit: (e) => events.push(e), approve: async (r) => { asked.push(r.name); return approve(r); }, ask: async () => "" });
  return { s, events, asked, outcome };
};

test("a new conversation: WorkMate's identity as a system-prompt addition, its tools mounted, steps and answer translated", async () => {
  const { s, events, outcome } = await go("read the note");
  assert.equal(outcome, "completed");
  const r = rec();
  assert.deepEqual(r.args, ["acp"]);
  assert.match(r.new._meta.antigravity.systemPrompt.append, /^You are WorkMate[\s\S]*running on Antigravity[\s\S]*MCP server "workmate"/);
  assert.equal(r.new.mcpServers[0].name, "workmate");
  assert.ok(r.new.mcpServers[0].env.some((e) => e.name === "ELECTRON_RUN_AS_NODE"));
  assert.ok(!r.new.mcpServers[0].args.join(" ").match(/[0-9a-f]{48}/), "no token in the server definition");
  assert.equal(r.prompt, "read the note", "the message is the user's own text (the identity travels separately)");
  assert.equal(r.mode, "default", "an approved run is set to the engine's working mode");
  assert.deepEqual(events.filter((e) => e.type === "tool_call").map((e) => e.name), ["view_file"]);
  assert.ok(events.some((e) => e.type === "tool_result" && e.ok && e.output === "hello"));
  assert.ok(events.some((e) => e.type === "todos" && e.todos[0].content === "read the note"));
  assert.ok(events.some((e) => e.type === "usage" && e.engine === "antigravity" && e.input === 120 && e.output === 35));
  assert.equal(s.messages.at(-1).content, "The note says hello.");
  assert.deepEqual(getSession(s.id).engineSession, { engine: "antigravity", account: "antigravity:system", id: "acp-sess-1", upto: 2 });

  // The next turn loads that conversation by id; what it replays while loading is not shown again.
  const next = await go("and then?", { session: getSession(s.id) });
  assert.equal(rec().loaded, "acp-sess-1");
  assert.ok(!next.events.some((e) => e.type === "text" && /OLD REPLAYED/.test(e.delta)));
  assert.equal(next.s.messages.at(-1).content, "continued acp-sess-1");
});

test("a conversation that cannot be loaded starts fresh, with the task's conversation handed over", async () => {
  const s = Object.assign(createSession(dirs.workspace), { engine: "antigravity" });
  s.messages.push({ role: "user", content: "earlier question" }, { role: "assistant", content: "earlier answer" });
  s.engineSession = { engine: "antigravity", account: "antigravity:system", id: "gone", upto: 2 };
  const { events, outcome } = await go("next", { session: s });
  assert.equal(outcome, "completed");
  assert.ok(events.some((e) => e.type === "notice" && /could not be continued \(session not found\)/.test(e.message)));
  assert.match(rec().prompt, /<workmate_context>[\s\S]*earlier question[\s\S]*earlier answer[\s\S]*<\/workmate_context>\s*next$/);
});

test("Plan mode: the session is set to plan and a change it asks for is refused without asking anyone", async () => {
  const { asked, outcome, s } = await go("WRITEPERM please", { mode: "plan" });
  assert.equal(outcome, "completed");
  assert.equal(rec().mode, "plan");
  assert.deepEqual(asked, []);
  assert.equal(fs.existsSync(path.join(dirs.workspace, "acp-wrote.txt")), false);
  assert.equal(s.messages.at(-1).content, "I was not allowed to write.");
});

test("Agent mode: the run's one approval covers the engine's questions; declined, it runs read-only in plan mode", async () => {
  const declined = await go("WRITEPERM please", { approve: async () => false });
  assert.deepEqual(declined.asked, ["Antigravity · run"]);
  assert.equal(rec().mode, "plan");
  assert.equal(fs.existsSync(path.join(dirs.workspace, "acp-wrote.txt")), false);
  const approved = await go("WRITEPERM please");
  assert.deepEqual(approved.asked, ["Antigravity · run"], "asked once for the run, not again for the write");
  assert.equal(fs.readFileSync(path.join(dirs.workspace, "acp-wrote.txt"), "utf8"), "acp\n");
  assert.ok(approved.events.some((e) => e.type === "changes" && e.files.some((f) => f.path === "acp-wrote.txt")), "the write is in the Changes card");
  fs.rmSync(path.join(dirs.workspace, "acp-wrote.txt"));
});

test("WorkMate's tools: Antigravity calls present_files through the bridge; WorkMate shows it once", async () => {
  const { events, outcome } = await go("WMTOOLS");
  assert.equal(outcome, "completed");
  assert.ok(rec().tools.includes("present_files") && rec().tools.includes("memory_write"));
  assert.deepEqual(events.find((e) => e.type === "present_files")?.paths, ["note-acp.md"]);
  const rows = events.filter((e) => e.type === "tool_call").map((e) => e.name);
  assert.deepEqual(rows, ["present_files"], "the engine's mcp_workmate_ row is dropped; WorkMate's own row stays");
});

test("an older agy keeps the print mode (ACP was checked on 1.5.9)", async () => {
  process.env.FAKE_AGY_VERSION = "1.4.12"; forgetEngineVersions();
  try {
    const { outcome } = await go("read the note");
    assert.equal(outcome, "completed");
    const call = JSON.parse(fs.readFileSync(path.join(dirs.workspace, "fake-agy-call.json"), "utf8"));
    assert.equal(call.args[0], "-p");
  } finally { process.env.FAKE_AGY_VERSION = "1.5.9"; forgetEngineVersions(); }
});

// OpenCode speaks the same protocol (`opencode acp`); the fake stands in for it too.
test("OpenCode: WorkMate's instructions in the message (a reminder later), its tools mounted, plan and model as options", async () => {
  const oc = { ...config, opencodeBin: path.join(FIX, "fake-agy.cjs"), opencodeModel: "opencode/big-pickle" };
  const s = Object.assign(createSession(dirs.workspace), { engine: "opencode" });
  const turn = async (text, mode = "agent") => { const ev = []; const out = await runTurn({ session: s, text, mode, config: oc, emit: (e) => ev.push(e), approve: async () => true, ask: async () => "" }); return { out, ev }; };
  const a = await turn("read the note");
  assert.equal(a.out, "completed");
  let r = rec();
  assert.match(r.prompt, /^<workmate_instructions>\nYou are WorkMate[\s\S]*running on OpenCode[\s\S]*<\/workmate_instructions>\n\nread the note$/);
  assert.equal(r.new._meta, undefined, "no system-prompt channel is assumed for OpenCode");
  assert.equal(r.new.mcpServers[0].name, "workmate");
  assert.equal(r.model, "opencode/big-pickle");
  assert.equal(r.mode, "build", "an approved run is set to OpenCode's working mode (build)");
  assert.equal(s.messages.at(-1).content, "The note says hello.");
  const b = await turn("and then?", "plan");
  r = rec();
  assert.equal(r.loaded, "acp-sess-1");
  assert.match(r.prompt, /^<workmate_reminder>[\s\S]*running on OpenCode[\s\S]*and then\?$/);
  assert.equal(r.mode, "plan", "Plan mode is OpenCode's plan mode (set as its mode option)");
  assert.equal(b.out, "completed");
});

// Seen 2026-11-17: after one Ask turn, every later Agent turn of the task was refused by OpenCode ("Cannot use edit to
// modify files outside the Plan directory"): the loaded session kept plan mode because an approved run set no mode.
test("an approved Agent turn after a Plan turn switches the loaded session back to the engine's working mode", async () => {
  process.env.FAKE_ACP_ENFORCE_PLAN = "1"; // the engine refuses writes in its own plan mode, as OpenCode does
  try { for (const [engine, work] of [["opencode", "build"], ["antigravity", "default"]]) {
    const cfg = { ...config, opencodeBin: path.join(FIX, "fake-agy.cjs") };
    const s = Object.assign(createSession(dirs.workspace), { engine });
    const turn = async (text, mode) => { const out = await runTurn({ session: s, text, mode, config: cfg, emit: () => {}, approve: async () => true, ask: async () => "" }); return out; };
    assert.equal(await turn("look around", "plan"), "completed");
    assert.equal(rec().mode, "plan");
    assert.equal(await turn("WRITEPERM please", "agent"), "completed");
    assert.equal(rec().loaded, "acp-sess-1");
    assert.equal(rec().mode, work, `${engine}: the working mode is set again`);
    assert.equal(fs.readFileSync(path.join(dirs.workspace, "acp-wrote.txt"), "utf8"), "acp\n", `${engine}: the write went through`);
    fs.rmSync(path.join(dirs.workspace, "acp-wrote.txt"));
  } } finally { delete process.env.FAKE_ACP_ENFORCE_PLAN; }
});

test("OpenCode model: a name from its list is used by id; an unknown one stops with close matches; a provider sign-in error names the model", async () => {
  const { resolveModel } = await import("../src/acp.js");
  process.env.FAKE_ACP_MODELS = "1";
  try {
    const go2 = async (opencodeModel, text = "read the note") => {
      const oc = { ...config, opencodeBin: path.join(FIX, "fake-agy.cjs"), opencodeModel };
      const s = Object.assign(createSession(dirs.workspace), { engine: "opencode" });
      const ev = [];
      const out = await runTurn({ session: s, text, mode: "agent", config: oc, emit: (e) => ev.push(e), approve: async () => true, ask: async () => "" });
      return { out, ev, err: ev.filter((e) => e.type === "error").map((e) => e.message).join(" ") };
    };
    // What the owner typed: the name OpenCode shows, without the provider.
    const a = await go2("DeepSeek V4.1 Flash Free");
    assert.equal(a.out, "completed");
    assert.equal(rec().model, "opencode/deepseek-v4.1-flash-free");
    assert.ok(!a.ev.some((e) => e.type === "notice" && /could not be chosen/.test(e.message)));
    // Unknown: no run on some other (maybe paid, maybe signed-out) model.
    const b = await go2("DeepSeek V9 Ultra");
    assert.equal(b.out, "error");
    assert.match(b.err, /does not offer the model "DeepSeek V9 Ultra"; close matches: .*deepseek/);
    // The default model's provider is not signed in: said as that, not "OpenCode is not signed in".
    const c = await go2("", "AUTHFAIL");
    assert.equal(c.out, "error");
    assert.match(c.err, /no working sign-in for the provider of the model it used \(openrouter\/qwen\/qwen4-max\)/);
    assert.doesNotMatch(c.err, /OpenCode is not signed in/);
  } finally { delete process.env.FAKE_ACP_MODELS; }
  assert.deepEqual(resolveModel("opencode/big-pickle", [{ value: "opencode/big-pickle", name: "x" }]), { value: "opencode/big-pickle" });
  assert.deepEqual(resolveModel("big pickle", [{ value: "opencode/big-pickle", name: "opencode/Big Pickle" }]), { value: "opencode/big-pickle" });
});

test("thinking streamed in pieces is kept whole: spaces included, one event in the task's event log", async () => {
  const { readEventLog } = await import("../src/eventlog.js");
  const { events, s } = await go("read the note");
  assert.equal(events.filter((e) => e.type === "thinking").map((e) => e.text).join(""), "Thinking about it.", "the space piece is not dropped");
  const logged = readEventLog(s.id).map((l) => l.e).filter((e) => e.type === "thinking");
  assert.deepEqual(logged, [{ type: "thinking", text: "Thinking about it." }]);
});

// OpenCode's sub-agents and its shell steps, from a recorded run (opencode 2.0.20, 2026-11-23). On 2026-11-22 the owner's
// task showed 2,635 sub-agent steps as the main agent's, their text inside its answer, and 1,778 shell steps without
// their command.
test("OpenCode sub-agent: a card with its own steps and report, the shell command shown, its text kept out of the answer", async () => {
  const oc = { ...config, opencodeBin: path.join(FIX, "fake-agy.cjs") };
  const s = Object.assign(createSession(dirs.workspace), { engine: "opencode" });
  const events = [];
  const outcome = await runTurn({ session: s, text: "REPLAY:opencode-2.0.20-acp-subagent.jsonl", mode: "agent", config: oc, emit: (e) => events.push(e), approve: async () => true, ask: async () => "" });
  assert.equal(outcome, "completed");
  assert.equal(rec().caps._meta["opencode/child-session-updates"], true, "WorkMate says it reads sub-agent notifications");
  const cards = events.filter((e) => e.type === "subagent");
  assert.ok(cards.length >= 2, "the card is shown while it runs and when it ends");
  assert.equal(cards[0].description, "alpha check");
  assert.equal(cards[0].call, "call-8cae40a8-cddd-43e9-b041-b057b93b9b2e", "the card sits under the main agent's subagent call");
  assert.equal(cards.at(-1).status, "completed");
  assert.match(cards.at(-1).report, /30/);
  const own = events.filter((e) => e.type === "sub").map((e) => e.e);
  const shell = own.find((e) => e.type === "tool_call" && e.name === "shell");
  assert.equal(shell.args.command, "wc -c alpha.txt", "the step carries the command, not only {cwd}");
  assert.ok(own.some((e) => e.type === "tool_call" && e.name === "read"), "the read step is the sub-agent's (title prefix removed)");
  assert.ok(!events.some((e) => e.type === "tool_call" && /alpha check:/.test(e.name)), "no sub-agent step among the main agent's");
  const answer = events.filter((e) => e.type === "text").map((e) => e.delta).join("");
  assert.doesNotMatch(answer, /wc -c output: `30`/, "the sub-agent's text is not the main agent's");
  assert.match(answer, /reports 30 bytes/);
  assert.equal(s.subagents?.length, 1, "the sub-agent's record is kept with the task");
});

test("an engine stopped at WorkMate's limit says so: OpenCode's reply to being ended does not replace the reason", async () => {
  const oc = { ...config, opencodeBin: path.join(FIX, "fake-agy.cjs"), engineMaxMinutes: 0.01 };
  const s = Object.assign(createSession(dirs.workspace), { engine: "opencode" });
  const events = [];
  const outcome = await runTurn({ session: s, text: "STALL please", mode: "agent", config: oc, emit: (e) => events.push(e), approve: async () => true, ask: async () => "" });
  assert.equal(outcome, "error");
  const err = events.filter((e) => e.type === "error").map((e) => e.message).join(" ");
  assert.match(err, /limit/);
  assert.doesNotMatch(err, /Internal service failure/);
});

test("an engine silent past the idle limit is ended as stalled, said plainly", async () => {
  const oc = { ...config, opencodeBin: path.join(FIX, "fake-agy.cjs"), engineIdleMinutes: 0.01 };
  const s = Object.assign(createSession(dirs.workspace), { engine: "opencode" });
  const events = [];
  await runTurn({ session: s, text: "STALL please", mode: "agent", config: oc, emit: (e) => events.push(e), approve: async () => true, ask: async () => "" });
  assert.match(events.filter((e) => e.type === "error").map((e) => e.message).join(" "), /sent nothing for .* stalled/);
});

// The main agent stays available while its sub-agents work (knowledge/subagent-window-design.md D2), from a recorded
// run in which OpenCode started a sub-agent with background: true and answered at once.
test("OpenCode background sub-agent: the turn ends with the input free, the card follows it after, the next turn reuses the process", async () => {
  const { setBackgroundSink, backgroundTasks } = await import("../src/background.js");
  const bg = []; const kept = [];
  setBackgroundSink({ event: (id, e) => bg.push({ id, e }), keep: (id, r) => kept.push({ id, r }) });
  const oc = { ...config, opencodeBin: path.join(FIX, "fake-agy.cjs") };
  const s = Object.assign(createSession(dirs.workspace), { engine: "opencode" });
  const events = [];
  const t0 = Date.now();
  const outcome = await runTurn({ session: s, text: "REPLAY:opencode-2.0.20-acp-subagent-background.jsonl", mode: "agent", config: oc, emit: (e) => events.push(e), approve: async () => true, ask: async () => "" });
  assert.equal(outcome, "completed");
  assert.match(rec().prompt, /<subagents>[\s\S]*background: true/, "OpenCode is told to start long work in the background");
  const firstPid = rec().pid;
  const card = events.filter((e) => e.type === "subagent").at(-1);
  assert.equal(card.status, "running", "the turn ended while the sub-agent still works");
  assert.match(events.filter((e) => e.type === "notice").map((e) => e.message).join(" "), /in the background\. You can keep talking/);
  assert.ok(backgroundTasks().includes(s.id));
  const until = async (f, ms = 5000) => { const end = Date.now() + ms; while (Date.now() < end) { if (f()) return; await new Promise((r) => setTimeout(r, 20)); } throw new Error("timeout"); };
  await until(() => bg.some(({ e }) => e.type === "subagent" && e.status === "completed"));
  // The card is fed by the turn's own stream until the process is handed to the background, then by the background
  // stream; a step that arrives just after the engine's end of turn can take either, depending on the machine's speed
  // (CI, 2026-12-16). Both reach the same card; what must hold is that the step is not lost.
  const own = [...bg.filter(({ id, e }) => id === s.id && e.type === "sub").map(({ e }) => e.e), ...events.filter((e) => e.type === "sub").map((e) => e.e)];
  assert.equal(own.find((e) => e.type === "tool_call" && e.name === "shell")?.args.command, "sleep 20; wc -c alpha.txt", "its steps after the turn reach the card");
  assert.match(bg.find(({ e }) => e.type === "subagent" && e.status === "completed").e.report, /30 bytes/);
  assert.equal(kept.length, 1, "its record is saved with the task");
  // The next message goes to the same process and session, and OpenCode knows the report.
  const ev2 = [];
  const out2 = await runTurn({ session: s, text: "What did the subagent report?", mode: "agent", config: oc, emit: (e) => ev2.push(e), approve: async () => true, ask: async () => "" });
  assert.equal(out2, "completed");
  assert.equal(rec().pid, firstPid, "no new process for the next turn");
  assert.match(ev2.filter((e) => e.type === "text").map((e) => e.delta).join(""), /30 bytes/);
  assert.ok(Date.now() - t0 < 20000);
  await until(() => !backgroundTasks().includes(s.id), 8000); // nothing left in the background: the process is ended
});

test("a kept OpenCode process is not reused once the task switches model: the next turn starts a fresh one", async () => {
  const { setBackgroundSink } = await import("../src/background.js");
  const bg = [];
  setBackgroundSink({ event: (id, e) => bg.push({ id, e }), keep: () => {} });
  const oc = { ...config, opencodeBin: path.join(FIX, "fake-agy.cjs") };
  const s = Object.assign(createSession(dirs.workspace), { engine: "opencode" });
  assert.equal(await runTurn({ session: s, text: "REPLAY:opencode-2.0.20-acp-subagent-background.jsonl", mode: "agent", config: oc, emit: () => {}, approve: async () => true, ask: async () => "" }), "completed");
  const firstPid = rec().pid;
  const until = async (f, ms = 5000) => { const end = Date.now() + ms; while (Date.now() < end) { if (f()) return; await new Promise((r) => setTimeout(r, 20)); } throw new Error("timeout"); };
  await until(() => bg.some(({ e }) => e.type === "subagent" && e.status === "completed"));
  s.modelChoice = { opencode: { model: "other/model", effort: "" } };
  const ev2 = [];
  assert.equal(await runTurn({ session: s, text: "hello", mode: "agent", config: oc, emit: (e) => ev2.push(e), approve: async () => true, ask: async () => "" }), "completed");
  assert.notEqual(rec().pid, firstPid, "a new process for the new model");
  assert.ok(bg.some(({ e }) => /another model or effort/.test(e.message || e.reason || JSON.stringify(e))) || ev2.some((e) => /another model or effort/.test(e.message || "")), "the switch is said");
});

test("Antigravity's own step list (update_steps) becomes WorkMate's task list, and is kept with the task", async () => {
  const { s, events, outcome } = await go("STEPS please");
  assert.equal(outcome, "completed");
  const t = events.filter((e) => e.type === "todos").at(-1);
  assert.deepEqual(t?.todos, [{ content: "Load the skill", status: "completed" }, { content: "Research", status: "in_progress" }, { content: "Write the report", status: "pending" }]);
  assert.deepEqual(getSession(s.id).todos, t.todos, "a reload shows the same list");
});

test("an ACP engine's messages end where a step starts and where the turn ends (assistant_done)", async () => {
  const { translateAcp } = await import("../src/acp.js");
  const { events } = await go("hello");
  const kinds = events.map((e) => e.type).filter((t) => ["text", "assistant_done", "tool_call"].includes(t));
  assert.equal(kinds.at(-1), "assistant_done", "the turn's last message is finished");
  const out = [], st = { final: "", tools: new Map() };
  const say = (text) => translateAcp({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }, st, (e) => out.push(e.type));
  say("Let me "); say("look.");
  translateAcp({ sessionUpdate: "tool_call", toolCallId: "a", name: "view_file", kind: "read", status: "in_progress", rawInput: { path: "x" } }, st, (e) => out.push(e.type));
  assert.deepEqual(out, ["text", "text", "assistant_done", "tool_call"]);
});

test("a model written with spaces finds the id written with dashes, only when one model fits", async () => {
  const { resolveModel } = await import("../src/acp.js");
  const list = [{ value: "gemini-4-hydrogen", name: "Hydrogen" }, { value: "gemini-helium", name: "Helium" }];
  assert.equal(resolveModel("Gemini 4 Hydrogen", list).value, "gemini-4-hydrogen");
  assert.equal(resolveModel("Gemini 4", list).value, null, "a part of a name is not a match");
  assert.equal(resolveModel("Gemini 4 Hydrogen", [...list, { value: "gemini_4_hydrogen", name: "Other" }]).value, null, "two fits: not guessed");
});
