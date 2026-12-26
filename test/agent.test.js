// Drives the real agent loop and the real streaming client against a local stub model.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tempDirs, stubModel, testConfig } from "./helpers.js";
import { runTurn, summarizeToolBreadcrumb, fitContext } from "../src/agent.js";
import { createSession, getSession } from "../src/sessions.js";

const dirs = tempDirs();
after(() => dirs.cleanup());

async function run(script, opts = {}) {
  const stub = await stubModel(script);
  const session = createSession(dirs.workspace);
  const events = [];
  try {
    const outcome = await runTurn({ session, text: opts.text || "do it", mode: opts.mode || "agent", config: { ...testConfig(stub.apiBase), ...(opts.config || {}) }, emit: (e) => events.push(e), approve: opts.approve, ask: opts.ask, extraTools: opts.extraTools || [] });
    return { outcome, events, requests: stub.requests, session: getSession(session.id) };
  } finally { await stub.close(); }
}

test("agent mode: approved write runs, result is fed back, final answer completes the turn", async () => {
  const seen = [];
  const r = await run([
    { content: "Writing it.", toolCalls: [{ name: "write_file", args: { path: "report.md", content: "# Report\n" } }] },
    { toolCalls: [{ name: "present_files", args: { paths: ["report.md"] } }] },
    { content: "Done: report.md is ready." },
  ], { approve: async (a) => { seen.push(a.name); return true; } });
  assert.equal(r.outcome, "completed");
  assert.deepEqual(seen, ["write_file"], "only the write needs approval");
  assert.equal(fs.readFileSync(path.join(dirs.workspace, "report.md"), "utf8"), "# Report\n");
  assert.ok(r.events.some((e) => e.type === "present_files" && e.paths[0] === "report.md"));
  assert.equal(r.events.filter((e) => e.type === "text").map((e) => e.delta).join(""), "Writing it.Done: report.md is ready.");
  // The second request carries the tool result for the first call.
  const msgs = r.requests[1].body.messages;
  assert.equal(msgs[0].role, "system");
  assert.equal(msgs.at(-1).role, "tool");
  assert.match(msgs.at(-1).content, /wrote 9 characters/);
  assert.equal(r.requests[0].headers.authorization, "Bearer test-key");
  assert.equal(r.session.messages.at(-1).content, "Done: report.md is ready.");
});

test("a declined action is not executed and the model is told", async () => {
  const r = await run([
    { toolCalls: [{ name: "bash", args: { command: "touch declined.txt" } }] },
    { content: "OK, I will not." },
  ], { approve: async () => false });
  assert.equal(r.outcome, "completed");
  assert.equal(fs.existsSync(path.join(dirs.workspace, "declined.txt")), false);
  assert.match(r.requests[1].body.messages.at(-1).content, /declined/);
});

test("no approver means nothing gated runs (unattended automations)", async () => {
  const r = await run([
    { toolCalls: [{ name: "write_file", args: { path: "unattended.txt", content: "x" } }] },
    { content: "Could not write." },
  ]);
  assert.equal(fs.existsSync(path.join(dirs.workspace, "unattended.txt")), false);
  assert.match(r.requests[1].body.messages.at(-1).content, /no one to approve/);
});

test("ask mode offers only read tools and refuses a write even if the model calls it", async () => {
  const r = await run([
    { toolCalls: [{ name: "write_file", args: { path: "ask.txt", content: "x" } }] },
    { content: "I can only talk here." },
  ], { mode: "ask", approve: async () => true });
  const offered = r.requests[0].body.tools.map((t) => t.function.name);
  assert.ok(!offered.includes("write_file") && !offered.includes("bash") && !offered.includes("todo_write"));
  assert.ok(offered.includes("read_file"));
  assert.equal(fs.existsSync(path.join(dirs.workspace, "ask.txt")), false);
  assert.match(r.requests[1].body.messages.at(-1).content, /not available in ask mode/);
});

test("plan mode may keep a task list but not change files", async () => {
  const r = await run([{ content: "1. Read\n2. Write" }], { mode: "plan" });
  const offered = r.requests[0].body.tools.map((t) => t.function.name);
  assert.ok(offered.includes("todo_write"));
  assert.ok(!offered.includes("write_file"));
  assert.match(r.requests[0].body.messages[0].content, /Plan\*\* mode/);
});

test("malformed tool arguments return an error observation instead of crashing", async () => {
  const stubScript = [{ toolCalls: [{ name: "read_file", args: "not-an-object" }] }, { content: "fine" }];
  const r = await run(stubScript);
  assert.equal(r.outcome, "completed");
  assert.match(r.requests[1].body.messages.at(-1).content, /Invalid arguments/);
});

test("the loop is bounded by maxTurns", async () => {
  const r = await run([{ toolCalls: [{ name: "list_files", args: {} }] }], { config: { maxTurns: 3 } });
  assert.equal(r.outcome, "turn_limit");
  assert.equal(r.requests.length, 3);
});

test("HTTP 402 surfaces as an explained error and is not retried", async () => {
  const r = await run([{ status: 402, body: '{"error":{"message":"Insufficient credits"}}' }]);
  assert.equal(r.outcome, "error");
  assert.equal(r.requests.length, 1);
  assert.match(r.events.find((e) => e.type === "error").message, /lack of credit \(402\)/);
});

test("HTTP 429 is retried a bounded number of times", async () => {
  const r = await run([{ status: 429 }, { status: 429 }, { content: "recovered" }]);
  assert.equal(r.outcome, "completed");
  assert.equal(r.requests.length, 3);
});

test("a missing API key fails before any request", async () => {
  const r = await run([{ content: "unreachable" }], { config: { apiKey: "" } });
  assert.equal(r.outcome, "error");
  assert.equal(r.requests.length, 0);
  assert.match(r.events.find((e) => e.type === "error").message, /OPENROUTER_API_KEY/);
});

test("ask_user reaches the user and the answer is fed back; without a user it says so", async () => {
  const asked = [];
  const r = await run([{ toolCalls: [{ name: "ask_user", args: { question: "Which format?", options: ["PDF", "HTML"] } }] }, { content: "HTML it is." }],
    { ask: async (q) => { asked.push(q); return "HTML"; } });
  assert.deepEqual(asked, [{ question: "Which format?", options: ["PDF", "HTML"] }]);
  assert.match(r.requests[1].body.messages.at(-1).content, /The user answered: HTML/);
  const r2 = await run([{ toolCalls: [{ name: "ask_user", args: { question: "?" } }] }, { content: "assumed" }]);
  assert.match(r2.requests[1].body.messages.at(-1).content, /No user is available/);
});

test("'always' approves the tool for the rest of the task only", async () => {
  let prompts = 0;
  const r = await run([
    { toolCalls: [{ name: "bash", args: { command: "true" } }] },
    { toolCalls: [{ name: "bash", args: { command: "true" } }, { name: "write_file", args: { path: "w.txt", content: "x" } }] },
    { content: "ok" },
  ], { approve: async ({ name }) => { prompts++; return name === "bash" ? "always" : true; } });
  assert.equal(r.outcome, "completed");
  assert.equal(prompts, 2, "bash asked once, write_file asked once");
  assert.deepEqual(r.session.allowedTools, ["bash"]);
});

test("sub-agents run in parallel with read-only tools and report back", async () => {
  const stub = (body) => {
    const sys = body.messages[0].content;
    if (!sys.includes("<subagent>")) {
      return body.messages.some((m) => m.role === "tool") ? { content: "Combined." } : { toolCalls: [{ name: "task", args: { tasks: [{ description: "alpha", prompt: "find alpha" }, { description: "beta", prompt: "find beta" }] } }] };
    }
    const offered = body.tools.map((t) => t.function.name);
    assert.ok(!offered.includes("write_file") && !offered.includes("bash") && !offered.includes("task"), "children get read-only tools and cannot spawn");
    const which = body.messages[1].content.includes("alpha") ? "alpha" : "beta";
    return { content: `report ${which}` };
  };
  const events = [];
  const s = await stubModel(stub);
  try {
    const session = createSession(dirs.workspace);
    const outcome = await runTurn({ session, text: "research", mode: "agent", config: testConfig(s.apiBase), emit: (e) => events.push(e) });
    assert.equal(outcome, "completed");
    const toolMsg = getSession(session.id).messages.find((m) => m.role === "tool").content;
    assert.match(toolMsg, /## alpha \(completed\)\nreport alpha/);
    assert.match(toolMsg, /## beta \(completed\)\nreport beta/);
    assert.equal(events.filter((e) => e.type === "subagent" && e.status === "running").length, 2);
  } finally { await s.close(); }
});

test("a tool that returns an image sends it to the model as a user observation", async () => {
  const shot = { name: "browser_screenshot", access: "read", description: "shot", parameters: { type: "object", properties: {} }, run: async () => ({ text: "screenshot taken", images: ["data:image/jpeg;base64,AAAA"] }) };
  const r = await run([{ toolCalls: [{ name: "browser_screenshot", args: {} }] }, { content: "I see it." }], { extraTools: [shot] });
  const msgs = r.requests[1].body.messages;
  assert.equal(msgs.at(-2).role, "tool");
  assert.equal(msgs.at(-2).content, "screenshot taken");
  assert.equal(msgs.at(-1).role, "user");
  assert.equal(msgs.at(-1).content[1].image_url.url, "data:image/jpeg;base64,AAAA");
  assert.match(msgs.at(-1).content[0].text, /not a message from the user/);
});

test("extra write tools (browser clicks, MCP) are hidden in ask mode and gated in agent mode", async () => {
  let clicked = 0;
  const click = { name: "browser_click", access: "write", description: "click", parameters: { type: "object", properties: { ref: { type: "string" } } }, run: async () => { clicked++; return "clicked"; } };
  const r = await run([{ content: "talk only" }], { mode: "ask", extraTools: [click] });
  assert.ok(!r.requests[0].body.tools.some((t) => t.function.name === "browser_click"));
  const r2 = await run([{ toolCalls: [{ name: "browser_click", args: { ref: "1" } }] }, { content: "no" }], { extraTools: [click] });
  assert.equal(clicked, 0);
  assert.match(r2.requests[1].body.messages.at(-1).content, /no one to approve/);
  assert.match(r2.requests[0].body.messages[0].content, /<browser_use>/);
});

test("an in-stream 'temporarily overloaded' error is retried while nothing has been shown", async () => {
  const r = await run([{ streamError: "Upstream error from Nvidia: Service temporarily overloaded" }, { content: "Recovered." }]);
  assert.equal(r.outcome, "completed");
  assert.equal(r.requests.length, 2);
  // Said as what it is (2026-11-12): the provider reported the problem; "the model is busy" was used for every retry.
  assert.match(r.events.find((e) => e.type === "notice").message, /^The provider reported a problem \(Upstream error from Nvidia: Service temporarily overloaded\); retrying \(1\)…$/);
});

test("a stream that fails after showing text is not retried (no duplicated output)", async () => {
  const r = await run([{ streamError: "Service temporarily overloaded", before: "Half an ans" }, { content: "should not be requested" }]);
  assert.equal(r.outcome, "error");
  assert.equal(r.requests.length, 1);
  assert.match(r.events.find((e) => e.type === "error").message, /temporarily overloaded/);
});

test("a non-transient provider error is reported at once", async () => {
  const r = await run([{ streamError: "Invalid tool schema", code: 400 }, { content: "no" }]);
  assert.equal(r.outcome, "error");
  assert.equal(r.requests.length, 1);
});

test("when the turn budget runs out the model gets one tool-free turn to answer", async () => {
  const r = await run((body) => (body.tool_choice === "none" ? { content: "Here is what I found so far." } : { toolCalls: [{ name: "list_files", args: {} }] }), { config: { maxTurns: 3 } });
  assert.equal(r.outcome, "turn_limit");
  assert.equal(r.requests.length, 3);
  const last = r.requests[2].body;
  assert.equal(last.tool_choice, "none");
  assert.match(last.messages.at(-1).content, /last model turn/);
  assert.equal(r.session.messages.at(-1).content, "Here is what I found so far.");
  assert.match(r.events.find((e) => e.type === "notice").message, /Stopped after 3 model turns[\s\S]*what was found so far/);
  assert.ok(!r.session.messages.some((m) => m.content === "[WorkMate: this is your last model turn"), "the budget note is not persisted");
});

test("a failing sub-agent reports its real error instead of '(no answer)'", async () => {
  const s = await stubModel((body) => {
    const sys = body.messages[0].content;
    if (sys.includes("<subagent>")) return body.messages[1].content.includes("bad") ? { status: 400, body: '{"error":{"message":"model not found"}}' } : { content: "good report" };
    return body.messages.some((m) => m.role === "tool") ? { content: "done" } : { toolCalls: [{ name: "task", args: { tasks: [{ description: "ok one", prompt: "fine" }, { description: "broken", prompt: "bad" }] } }] };
  });
  const events = [];
  try {
    const session = createSession(dirs.workspace);
    await runTurn({ session, text: "go", config: { ...testConfig(s.apiBase), subagentParallel: 1 }, emit: (e) => events.push(e) });
    const out = getSession(session.id).messages.find((m) => m.role === "tool").content;
    assert.match(out, /## ok one \(completed\)\ngood report/);
    assert.match(out, /## broken \(error\)\n\(no answer\)\n\(error: Model request failed with HTTP 400[\s\S]*model not found/);
    assert.match(events.find((e) => e.type === "subagent" && e.status === "error").error, /HTTP 400/);
  } finally { await s.close(); }
});

test("with a budget of one turn the loop stops after a single request", async () => {
  const r = await run([{ toolCalls: [{ name: "list_files", args: {} }] }], { config: { maxTurns: 1 } });
  assert.equal(r.outcome, "turn_limit");
  assert.equal(r.requests.length, 1);
  assert.equal(r.requests[0].body.tool_choice, undefined, "a single turn may still use tools");
});

test("fitContext and summarizeToolBreadcrumb: hierarchical compaction preserves first/last lines of older large outputs", () => {
  const big = "line 1: header\nline 2: path/to/file.js\n" + "middle line content\n".repeat(40) + "line 43: exit 0";
  const crumb = summarizeToolBreadcrumb(big);
  assert.match(crumb, /^line 1: header\nline 2: path\/to\/file\.js/);
  assert.match(crumb, /lines, \d+ chars total; older tool output omitted/);
  assert.match(crumb, /line 43: exit 0$/);

  const msgs = [
    { role: "user", content: "read" },
    { role: "assistant", tool_calls: [{ id: "1", function: { name: "read_file" } }] },
    { role: "tool", tool_call_id: "1", content: big },
    ...Array.from({ length: 9 }, (_, i) => ({ role: "user", content: `follow up ${i}` })),
  ];
  // With tight budget, older tool output is compressed into breadcrumb
  const fitted = fitContext(msgs, 500);
  assert.match(fitted[2].content, /older tool output omitted/);
});

test("cutIndex and compactSession handle single-user-turn agentic loops without splitting tool pairs", async () => {
  const { cutIndex, compactSession } = await import("../src/compact.js");
  const msgs = [{ role: "user", content: "Do a long multi-step refactor" }];
  for (let i = 0; i < 6; i++) {
    msgs.push({ role: "assistant", content: "", tool_calls: [{ id: `c${i}`, type: "function", function: { name: "read_file", arguments: `{"path":"f${i}.js"}` } }] });
    msgs.push({ role: "tool", tool_call_id: `c${i}`, content: `file ${i}: ` + "x".repeat(1800) });
  }
  const cut = cutIndex(msgs);
  assert.ok(cut > 0, "finds a fallback assistant-turn cut even with a single user turn");
  assert.equal(msgs[cut].role, "assistant", "cut lands on an assistant turn boundary, never orphaned tool result");

  const session = createSession(dirs.workspace);
  session.messages = msgs;
  const fakeChat = async () => ({ content: "## Goal\nRefactor the modules cleanly.\n## Done\nRead f0.js through f5.js and verified all imports.", usage: { input: 100, output: 30 }, model: "test-model" });
  const r = await compactSession(session, { chat: fakeChat, config: { model: "test-model" } });
  assert.ok(r && r.replaced === cut);
  assert.deepEqual(r.usage, { input: 100, output: 30 });
  assert.equal(session.compactions.length, 1);
  assert.equal(session.messages[0].compacted, true);
  assert.equal(session.messages[1].role, "assistant", "tail starts cleanly on assistant turn");
});

test("calibrateCharsPerToken adapts live budget from prompt token usage and stays clamped", async () => {
  const { calibrateCharsPerToken, contextBudget, CHARS_PER_TOKEN } = await import("../src/context.js");
  // Suppose 10,000 chars took 5,000 tokens (2.0 chars/token, denser than default 3.5)
  const next = calibrateCharsPerToken(CHARS_PER_TOKEN, 10000, 5000);
  assert.ok(next < CHARS_PER_TOKEN && next >= 1.2, `expected downward adaptation, got ${next}`);
  // Extreme inputs clamp cleanly to [1.2, 4.2]
  assert.ok(calibrateCharsPerToken(1.2, 1000, 10000) >= 1.2);
  assert.ok(calibrateCharsPerToken(4.2, 100000, 100) <= 4.2);
  const bDefault = contextBudget({ model: "anthropic/claude-sonnet-4" }, "anthropic/claude-sonnet-4");
  const bDense = contextBudget({ model: "anthropic/claude-sonnet-4" }, "anthropic/claude-sonnet-4", { charsPerToken: 2.0 });
  assert.ok(bDense < bDefault, "denser tokenization shrinks character budget");
});

test("context overflow HTTP 400 triggers emergency trim and single retry to completion", async () => {
  const { isContextOverflowError } = await import("../src/agent.js");
  assert.equal(isContextOverflowError(Object.assign(new Error("This model's maximum context length is 8192 tokens"), { status: 400 })), true);
  assert.equal(isContextOverflowError(Object.assign(new Error("Invalid tool schema"), { status: 400 })), false);

  let calls = 0;
  const r = await run(() => {
    calls++;
    if (calls === 1) return { status: 400, body: '{"error":{"message":"This model\'s maximum context length is 8192 tokens, however your messages resulted in 9500 tokens."}}' };
    return { content: "Recovered after trimming context." };
  });
  assert.equal(r.outcome, "completed");
  assert.equal(calls, 2);
  assert.ok(r.events.some((e) => e.type === "diagnostic" && e.kind === "context_overflow"));
  assert.equal(r.session.messages.at(-1).content, "Recovered after trimming context.");
});

test("claim_check does not fire on turn === maxTurns - 1 (avoiding tool-less final turn deadlock)", async () => {
  // On maxTurns=2, turn 1 is maxTurns - 1: next turn would have tool_choice="none", so claim_check is skipped.
  const r2 = await run([{ content: "I wrote missing-claim.md for you." }], { config: { maxTurns: 2 } });
  assert.equal(r2.outcome, "completed");
  assert.equal(r2.requests.length, 1);
  assert.ok(!r2.events.some((e) => e.type === "diagnostic" && e.kind === "unverified_claim"));

  // On maxTurns=4, turn 1 has room for a real tool turn, so claim_check still fires.
  const r4 = await run([
    { content: "I wrote missing-claim.md for you." },
    { content: "Correction: I did not actually write missing-claim.md." },
  ], { config: { maxTurns: 4 } });
  assert.equal(r4.outcome, "completed");
  assert.equal(r4.requests.length, 2);
  assert.ok(r4.events.some((e) => e.type === "diagnostic" && e.kind === "unverified_claim"));
});

