// Glass box (knowledge/glass-box-design.md): nothing the agent does is hidden. Sub-agents are announced, stream their
// own steps, can be stopped one by one and leave a record with the task; every model call says what it carried and
// what it cost; every tool row says who let it run. Drives the real loop and the real server against a stub model.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tempDirs, stubModel, testConfig } from "./helpers.js";
import { runTurn, capTranscript, keepSubagent, forModel } from "../src/agent.js";
import { createSession, getSession, saveSession } from "../src/sessions.js";
import { memoryDir } from "../src/memory.js";
import { startServer } from "../src/server.js";

const dirs = tempDirs();
after(() => dirs.cleanup());

const isChild = (body) => body.messages[0].content.includes("<subagent>");
const childPrompt = (body) => body.messages[1].content;

async function turn(script, opts = {}) {
  const stub = await stubModel(script);
  const session = opts.session || createSession(dirs.workspace);
  const events = [];
  try {
    const outcome = await runTurn({ session, text: opts.text || "go", mode: opts.mode || "agent", config: { ...testConfig(stub.apiBase), ...(opts.config || {}) }, emit: (e) => { events.push(e); opts.onEvent?.(e); }, approve: opts.approve, ask: opts.ask, controls: opts.controls });
    return { outcome, events, requests: stub.requests, session: getSession(session.id), live: session };
  } finally { await stub.close(); }
}

test("sub-agents are announced, stream their own steps under their own id, and leave a record with the task", async () => {
  fs.writeFileSync(path.join(dirs.workspace, "alpha.txt"), "alpha facts");
  const r = await turn((body) => {
    if (!isChild(body)) return body.messages.some((m) => m.role === "tool") ? { content: "Combined." } : { toolCalls: [{ name: "task", args: { tasks: [{ description: "alpha", prompt: "find alpha" }, { description: "beta", prompt: "find beta" }] } }] };
    if (childPrompt(body).includes("alpha")) return body.messages.some((m) => m.role === "tool") ? { content: "report alpha", usage: { prompt_tokens: 50, completion_tokens: 5, cost: 0.001 } } : { toolCalls: [{ name: "read_file", args: { path: "alpha.txt" } }], usage: { prompt_tokens: 40, completion_tokens: 3, cost: 0.002 } };
    return { content: "report beta" };
  });
  assert.equal(r.outcome, "completed");
  const cards = r.events.filter((e) => e.type === "subagent");
  const queued = cards.filter((e) => e.status === "queued");
  assert.deepEqual(queued.map((e) => [e.index, e.description, e.prompt]), [[0, "alpha", "find alpha"], [1, "beta", "find beta"]], "the whole fan-out is shown before anything runs");
  assert.ok(queued.every((e) => e.parallel === 2 && e.sub.endsWith(`:${e.index}`) && e.call));
  const alpha = queued[0].sub;
  const own = r.events.filter((e) => e.type === "sub" && e.sub === alpha).map((e) => e.e.type);
  for (const t of ["turn", "context", "tool_call", "tool_result", "text", "usage"]) assert.ok(own.includes(t), `alpha's own ${t} is shown`);
  assert.ok(!r.events.some((e) => e.type === "tool_result" && e.name === "read_file"), "a child's tool step is never shown as the main agent's");
  const done = cards.find((e) => e.sub === alpha && e.status === "completed");
  assert.equal(done.turns, 2); assert.equal(done.tools, 1);
  assert.deepEqual(done.usage, { input: 90, output: 8, cost: 0.003 });
  assert.match(done.report, /^## alpha \(completed\)\nreport alpha/);
  assert.equal(typeof done.ms, "number");
  const kept = r.session.subagents;
  assert.equal(kept.length, 2);
  const ka = kept.find((k) => k.sub === alpha);
  assert.equal(ka.prompt, "find alpha");
  assert.equal(ka.transcript[0].content, "find alpha");
  assert.ok(ka.transcript.some((m) => m.role === "tool" && m.content.includes("alpha facts")), "the child's tool output is kept for review");
  assert.equal(ka.type, undefined);
  assert.deepEqual(ka.steps.map((x) => [x.name, x.args, x.ok]), [["read_file", "alpha.txt", true]], "its tool steps are kept like the main agent's");
});

test("stopping one sub-agent ends only it, and the main agent is told it was stopped", async () => {
  const controls = new Map();
  let stopAt = 0;
  const started = Date.now();
  const r = await turn((body) => {
    if (!isChild(body)) return body.messages.some((m) => m.role === "tool") ? { content: "Combined." } : { toolCalls: [{ name: "task", args: { tasks: [{ description: "slow", prompt: "slow one" }, { description: "fast", prompt: "fast one" }] } }] };
    return childPrompt(body).includes("slow") ? { content: "never seen", delayMs: 8000 } : { content: "fast report" };
  }, { controls, onEvent: (e) => { if (e.type === "subagent" && e.status === "running" && e.index === 0) setTimeout(() => { stopAt = Date.now(); controls.get(e.sub)(); }, 150); } });
  assert.equal(r.outcome, "completed");
  assert.ok(Date.now() - started < 6000, "the slow child was cut short, not waited for");
  assert.ok(stopAt > 0);
  const final = r.events.filter((e) => e.type === "subagent" && e.status !== "queued" && e.status !== "running");
  assert.deepEqual(final.map((e) => [e.description, e.status]).sort(), [["fast", "completed"], ["slow", "stopped"]]);
  const told = r.requests.at(-1).body.messages.find((m) => m.role === "tool").content;
  assert.match(told, /## slow \(stopped\)/);
  assert.match(told, /stopped by the user before it finished/);
  assert.match(told, /## fast \(completed\)\nfast report/);
  assert.equal(controls.size, 0, "no stop handle outlives its sub-agent");
});

test("a queued sub-agent stopped before its turn never runs", async () => {
  const controls = new Map();
  const r = await turn((body) => {
    if (!isChild(body)) return body.messages.some((m) => m.role === "tool") ? { content: "Combined." } : { toolCalls: [{ name: "task", args: { tasks: [{ description: "first", prompt: "first one" }, { description: "second", prompt: "second one" }] } }] };
    return { content: `${childPrompt(body)} done`, delayMs: 200 };
  }, { controls, config: { subagentParallel: 1 }, onEvent: (e) => { if (e.type === "subagent" && e.status === "queued" && e.index === 1) controls.get(e.sub)(); } });
  assert.equal(r.outcome, "completed");
  assert.ok(!r.requests.some((q) => isChild(q.body) && childPrompt(q.body).includes("second")), "the stopped child never reached the model");
  const second = r.events.find((e) => e.type === "subagent" && e.index === 1 && e.status === "stopped");
  assert.match(second.report, /before it started/);
  assert.ok(!r.events.some((e) => e.type === "subagent" && e.index === 1 && e.status === "running"));
});

test("each model call is announced with its turn, what it carried, and what it cost", async () => {
  fs.mkdirSync(memoryDir("project", dirs.workspace), { recursive: true });
  fs.writeFileSync(path.join(memoryDir("project", dirs.workspace), "MEMORY.md"), "The report goes in out/.\n");
  const r = await turn([{ content: "Hello.", usage: { prompt_tokens: 120, completion_tokens: 7, cost: 0.0001, prompt_tokens_details: { cached_tokens: 100 } } }]);
  const t = r.events.find((e) => e.type === "turn");
  assert.deepEqual([t.n, t.max], [1, testConfig("x").maxTurns]);
  const c = r.events.find((e) => e.type === "context");
  assert.ok(["identity", "environment", "mode", "memory"].every((tag) => c.system.some((sec) => sec.tag === tag && sec.chars > 0)));
  assert.ok(c.memory.some((m) => m.scope === "project" && m.file.endsWith("MEMORY.md") && m.chars > 10), "the memory file that reached the prompt is named");
  assert.ok(c.tools.includes("read_file") && c.tools.includes("task"));
  assert.equal(c.messages, 2);
  assert.equal(c.omitted, 0);
  const u = r.events.find((e) => e.type === "usage");
  assert.deepEqual({ ...u, chosen: undefined }, { type: "usage", turn: 1, input: 120, output: 7, cached: 100, cost: 0.0001, provider: "StubProvider", model: "stub/served-model", chosen: undefined });
  assert.ok(r.events.indexOf(t) < r.events.findIndex((e) => e.type === "text"), "the turn is announced before its text streams");
  assert.equal(r.session.lastPrompt.system, r.requests[0].body.messages[0].content, "the kept prompt is exactly what was sent");
  assert.deepEqual(r.session.lastPrompt.tools, r.requests[0].body.tools.map((x) => x.function.name));
});

test("every tool row says who let it run", async () => {
  const gates = async (approve, ask, session) => (await turn([
    { toolCalls: [{ name: "read_file", args: { path: "alpha.txt" } }, { name: "write_file", args: { path: "g.txt", content: "x" } }] },
    { content: "ok" },
  ], { approve, ask, session })).events.filter((e) => e.type === "tool_result").map((e) => [e.name, e.gate]);
  const ask = async () => "";
  assert.deepEqual(await gates(async () => true, ask), [["read_file", "free"], ["write_file", "you"]]);
  assert.deepEqual(await gates(async () => true, undefined), [["read_file", "free"], ["write_file", "rule"]], "an automation's list approved it");
  assert.deepEqual(await gates(async () => false, ask), [["read_file", "free"], ["write_file", "declined"]]);
  assert.deepEqual(await gates(async () => "Refused: not on this automation's list", undefined), [["read_file", "free"], ["write_file", "refused"]]);
  assert.deepEqual(await gates(undefined, undefined), [["read_file", "free"], ["write_file", "refused"]]);
  const s = createSession(dirs.workspace);
  assert.deepEqual(await gates(async () => "always", ask, s), [["read_file", "free"], ["write_file", "you"]]);
  assert.deepEqual(await gates(async () => { throw new Error("must not be asked"); }, ask, s), [["read_file", "free"], ["write_file", "always"]]);
  const r = await turn([{ toolCalls: [{ name: "read_file", args: { path: "alpha.txt" } }] }, { content: "ok" }]);
  assert.equal(typeof r.events.find((e) => e.type === "tool_result").ms, "number");
});

test("a command's row says whether it ran in the sandbox and with network", async () => {
  const r = await turn([{ toolCalls: [{ name: "bash", args: { command: "echo hi" } }] }, { content: "ok" }], { approve: async () => true, ask: async () => "" });
  const info = r.events.find((e) => e.type === "tool_info");
  const call = r.events.find((e) => e.type === "tool_call" && e.name === "bash");
  assert.equal(info.id, call.id);
  assert.equal(info.network, true);
  assert.equal(info.sandbox, process.platform === "darwin" && process.env.WORKMATE_BASH_SANDBOX !== "0");
});

test("requests carry only what the provider needs: WorkMate's own fields never leave the app", async () => {
  const s = createSession(dirs.workspace);
  s.messages.push({ role: "user", compacted: true, meta: { by: "workmate", kind: "compaction" }, content: "[Summary of the earlier conversation] facts" }, { role: "assistant", content: "noted" });
  saveSession(s);
  const r = await turn([{ content: "ok" }], { session: s, text: "next" });
  const body = r.requests[0].body;
  assert.ok(!JSON.stringify(body.messages).includes('"meta"') && !JSON.stringify(body.messages).includes('"compacted"'));
  assert.deepEqual(Object.keys(body).sort(), ["max_tokens", "messages", "model", "stream", "tools"], "no new request fields for an ordinary turn");
  assert.ok(r.session.messages[0].meta, "the stored history keeps the mark");
  const plain = [{ role: "user", content: "a" }];
  assert.equal(forModel(plain)[0], plain[0], "messages without bookkeeping are passed through untouched");
});

test("kept transcripts stay inside their bounds", () => {
  const big = "x".repeat(10000);
  const t = capTranscript([{ role: "user", content: "task" }, { role: "tool", tool_call_id: "c1", content: big }, { role: "assistant", content: "done" }]);
  assert.ok(t[1].content.length < 4100 && /more characters not kept/.test(t[1].content));
  const many = [{ role: "user", content: "task" }, ...Array.from({ length: 50 }, (_, i) => ({ role: "tool", tool_call_id: `c${i}`, content: big })), { role: "assistant", content: "final" }];
  const capped = capTranscript(many, 30000);
  assert.ok(JSON.stringify(capped).length < 36000);
  assert.equal(capped[0].content, "task"); assert.equal(capped.at(-1).content, "final");
  assert.match(capped[1].content, /earlier steps not kept/);
  const s = { subagents: [] };
  keepSubagent(s, { sub: "a", report: "ra", transcript: [{ role: "user", content: "y".repeat(800) }] }, 1000);
  keepSubagent(s, { sub: "b", report: "rb", transcript: [{ role: "user", content: "z".repeat(800) }] }, 1000);
  assert.equal(s.subagents[0].transcript, undefined); assert.equal(s.subagents[0].transcriptDropped, true); assert.equal(s.subagents[0].report, "ra");
  assert.ok(s.subagents[1].transcript, "the newest record keeps its transcript");
  const eph = { ephemeral: true }; keepSubagent(eph, { sub: "c" }); assert.equal(eph.subagents, undefined);
});

test("over HTTP: stop one sub-agent of a running task; replay merges its streamed text; always-allow can be taken back, never widened", async () => {
  const stub = await stubModel((body) => {
    if (isChild(body)) return childPrompt(body).includes("slow") ? { content: "never", delayMs: 8000 } : { content: "fast report ".repeat(12) };
    const lastMsg = body.messages.at(-1);
    if (lastMsg.role === "tool" && lastMsg.content.includes("## fast")) return { content: "Combined.", delayMs: 1500 };
    if (lastMsg.role === "tool") return { content: "wrote it" };
    return /write/.test(body.messages.at(-1).content) ? { toolCalls: [{ name: "write_file", args: { path: "w.txt", content: "w" } }] } : { toolCalls: [{ name: "task", args: { tasks: [{ description: "slow", prompt: "slow one" }, { description: "fast", prompt: "fast one" }] } }] };
  });
  const srv = await startServer({ workspace: dirs.workspace, config: testConfig(stub.apiBase), port: 0, scheduler: false, mcp: false, channels: false });
  const call = (p, init = {}) => fetch(new URL(p, srv.url), { ...init, headers: { "content-type": "application/json", "x-workmate-token": srv.token, ...(init.headers || {}) } });
  try {
    const s = await (await call("/api/sessions", { method: "POST" })).json();
    const res = await call(`/api/sessions/${s.id}/messages`, { method: "POST", body: JSON.stringify({ text: "research", mode: "agent" }) });
    const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = ""; const seen = [];
    let replay = null;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const e = JSON.parse(buf.slice(6, i)); buf = buf.slice(i + 2); seen.push(e);
        if (e.type === "subagent" && e.status === "running" && e.description === "slow") {
          assert.equal((await call(`/api/sessions/${s.id}/subagents/${encodeURIComponent("nope:9")}/stop`, { method: "POST" })).status, 404);
          const r = await call(`/api/sessions/${s.id}/subagents/${encodeURIComponent(e.sub)}/stop`, { method: "POST" });
          assert.deepEqual(await r.json(), { ok: true, stopped: true });
        }
        if (e.type === "subagent" && e.description === "fast" && e.status === "completed" && !replay) {
          // A second page attaching now gets the fast sub-agent's text as one merged event, not token by token.
          const r2 = await call(`/api/sessions/${s.id}/events`);
          const rd = r2.body.getReader(); let b2 = ""; replay = [];
          while (!replay.some((x) => x.type === "subagent" && x.description === "fast" && x.status === "completed")) {
            const { value: v } = await rd.read(); b2 += dec.decode(v, { stream: true });
            let j; while ((j = b2.indexOf("\n\n")) >= 0) { replay.push(JSON.parse(b2.slice(6, j))); b2 = b2.slice(j + 2); }
          }
          await rd.cancel();
        }
      }
    }
    assert.ok(seen.filter((e) => e.type === "sub" && e.e.type === "text").length > 3, "the live page saw the text stream in pieces");
    const fastSub = seen.find((e) => e.type === "subagent" && e.description === "fast").sub;
    const merged = replay.filter((e) => e.type === "sub" && e.sub === fastSub && e.e.type === "text");
    assert.equal(merged.length, 1);
    assert.equal(merged[0].e.delta, "fast report ".repeat(12));
    assert.deepEqual(seen.filter((e) => e.type === "subagent" && !["queued", "running"].includes(e.status)).map((e) => [e.description, e.status]).sort(), [["fast", "completed"], ["slow", "stopped"]]);
    assert.equal(seen.at(-1).reason, "completed");
    const kept = (await (await call(`/api/sessions/${s.id}`)).json()).subagents;
    assert.deepEqual(kept.map((k) => k.status).sort(), ["completed", "stopped"], "both records are kept with the task");

    // Always-allow: granted on a card, shown in the session, revocable, never widened by PATCH.
    const w = await call(`/api/sessions/${s.id}/messages`, { method: "POST", body: JSON.stringify({ text: "write it", mode: "agent" }) });
    const rd = w.body.getReader(); let b3 = "";
    for (;;) {
      const { value, done } = await rd.read(); if (done) break; b3 += dec.decode(value, { stream: true });
      let j; while ((j = b3.indexOf("\n\n")) >= 0) { const e = JSON.parse(b3.slice(6, j)); b3 = b3.slice(j + 2); if (e.type === "approval") await call("/api/approvals", { method: "POST", body: JSON.stringify({ pendingId: e.pendingId, value: "always" }) }); }
    }
    assert.deepEqual((await (await call(`/api/sessions/${s.id}`)).json()).allowedTools, ["write_file"]);
    const widen = await call(`/api/sessions/${s.id}`, { method: "PATCH", body: JSON.stringify({ allowedTools: ["write_file", "bash"] }) });
    assert.equal(widen.status, 400);
    assert.match((await widen.json()).error, /only be narrowed/);
    const narrow = await call(`/api/sessions/${s.id}`, { method: "PATCH", body: JSON.stringify({ allowedTools: [] }) });
    assert.equal(narrow.status, 200);
    assert.deepEqual((await (await call(`/api/sessions/${s.id}`)).json()).allowedTools, []);
  } finally { await srv.close(); await stub.close(); }
});

test("a run's journal is kept with the task: each call, each tool step and who allowed it, sub-agents, and how it ended", async () => {
  const stub = await stubModel((body) => {
    if (isChild(body)) return { content: "child report", usage: { prompt_tokens: 10, completion_tokens: 2, cost: 0 } };
    const lastMsg = body.messages.at(-1);
    if (lastMsg.role === "tool" && lastMsg.content.includes("## look")) return { toolCalls: [{ name: "write_file", args: { path: "j.txt", content: "j" } }], usage: { prompt_tokens: 200, completion_tokens: 20, cost: 0.002 } };
    if (lastMsg.role === "tool") return { content: "All done.", usage: { prompt_tokens: 300, completion_tokens: 30, cost: 0.003 } };
    return { toolCalls: [{ name: "task", args: { tasks: [{ description: "look", prompt: "look around" }] } }], usage: { prompt_tokens: 100, completion_tokens: 10, cost: 0.001 } };
  });
  const srv = await startServer({ workspace: dirs.workspace, config: testConfig(stub.apiBase), port: 0, scheduler: false, mcp: false, channels: false });
  const call = (p, init = {}) => fetch(new URL(p, srv.url), { ...init, headers: { "content-type": "application/json", "x-workmate-token": srv.token, ...(init.headers || {}) } });
  try {
    const s = await (await call("/api/sessions", { method: "POST" })).json();
    const res = await call(`/api/sessions/${s.id}/messages`, { method: "POST", body: JSON.stringify({ text: "do the job", mode: "agent" }) });
    const rd = res.body.getReader(); const dec = new TextDecoder(); let b = "";
    for (;;) {
      const { value, done } = await rd.read(); if (done) break; b += dec.decode(value, { stream: true });
      let j; while ((j = b.indexOf("\n\n")) >= 0) { const e = JSON.parse(b.slice(6, j)); b = b.slice(j + 2); if (e.type === "approval") await call("/api/approvals", { method: "POST", body: JSON.stringify({ pendingId: e.pendingId, value: true }) }); }
    }
    const kept = await (await call(`/api/sessions/${s.id}`)).json();
    const a = kept.activity;
    assert.equal(a[0].k, "run"); assert.equal(a[0].m, 0); assert.equal(a[0].mode, "agent");
    const turns = a.filter((x) => x.k === "turn");
    assert.equal(turns.length, 3);
    assert.deepEqual(turns.map((t) => [t.n, t.input, t.output]), [[1, 100, 10], [2, 200, 20], [3, 300, 30]]);
    assert.ok(turns[0].ctx.system > 1000 && turns[0].ctx.tools > 5, "what each call carried is kept");
    const tools = a.filter((x) => x.k === "tool");
    assert.deepEqual(tools.map((t) => [t.name, t.ok, t.gate]), [["task", true, "free"], ["write_file", true, "you"]]);
    assert.equal(tools[1].args, "j.txt");
    assert.ok(tools.every((t) => typeof t.ms === "number"));
    const asked = a.find((x) => x.k === "approval");
    assert.deepEqual([asked.name, asked.args, asked.by, asked.answer], ["write_file", "j.txt", "you", "allowed"], "the question asked, who was asked and the answer are kept");
    const sub = a.find((x) => x.k === "sub");
    assert.deepEqual([sub.description, sub.status, sub.turns], ["look", "completed", 1]);
    const end = a.at(-1);
    // What the run used: the main agent's 600 in / 60 out plus its sub-agent's 10 / 2 (the live summary counts the same).
    assert.deepEqual([end.k, end.reason, end.turns, end.tools, end.input, end.output], ["end", "completed", 3, 2, 610, 62]);
    assert.ok(Math.abs(end.cost - 0.006) < 1e-9);
    assert.ok(a.some((x) => x.k === "changes" && x.files === 1));
  } finally { await srv.close(); await stub.close(); }
});

test("messages WorkMate writes itself are marked and never sent with the mark", async () => {
  // The claim check: the answer names a file that does not exist.
  const r = await turn([{ content: "I wrote `missing-report.md` for you." }, { content: "Correction: nothing was written." }]);
  const check = r.session.messages.find((m) => m.meta?.kind === "claim_check");
  assert.ok(check && check.role === "user" && check.meta.by === "workmate");
  assert.ok(!JSON.stringify(r.requests[1].body).includes('"meta"'));
  // A command's expanded prompt keeps what was typed.
  const c = await turn([{ content: "Overview saved." }], { text: "/init" });
  const first = c.session.messages[0];
  assert.deepEqual([first.meta?.kind, first.meta?.typed], ["command", "/init"]);
});

test("the journal stays inside its cap and never breaks a run", async () => {
  const { journalRecorder, JOURNAL_MAX } = await import("../src/journal.js");
  const s = { messages: [] };
  const j = journalRecorder(s, () => {});
  for (let i = 0; i < JOURNAL_MAX + 50; i++) j.emit({ type: "notice", message: `n${i}` });
  assert.ok(s.activity.length <= JOURNAL_MAX);
  assert.ok(s.activityDropped > 0);
  const seen = [];
  const k = journalRecorder({ messages: [], activity: null }, (e) => seen.push(e));
  k.emit({ type: "tool_result", id: "x", name: "t", ok: false, output: null });
  assert.equal(seen.length, 1, "events still reach the page when recording fails or finds odd input");
});

test("what the assistant sees: the exact prompt with its memory files; tasks load light, transcripts on demand", async () => {
  fs.mkdirSync(memoryDir("project", dirs.workspace), { recursive: true });
  fs.writeFileSync(path.join(memoryDir("project", dirs.workspace), "MEMORY.md"), "Reports go in out/ and are named by date.\n");
  const stub = await stubModel((body) => {
    if (isChild(body)) return { content: "child said this" };
    return body.messages.at(-1).role === "tool" ? { content: "done" } : { toolCalls: [{ name: "task", args: { tasks: [{ description: "peek", prompt: "peek around" }] } }] };
  });
  const srv = await startServer({ workspace: dirs.workspace, config: testConfig(stub.apiBase), port: 0, scheduler: false, mcp: false, channels: false });
  const call = (p, init = {}) => fetch(new URL(p, srv.url), { ...init, headers: { "content-type": "application/json", "x-workmate-token": srv.token, ...(init.headers || {}) } });
  try {
    const s = await (await call("/api/sessions", { method: "POST" })).json();
    await (await call(`/api/sessions/${s.id}/messages`, { method: "POST", body: JSON.stringify({ text: "go", mode: "agent" }) })).text();
    const ctx = await (await call(`/api/sessions/${s.id}/context`)).json();
    assert.equal(ctx.lastPrompt.system, stub.requests.at(-1).body.messages[0].content, "the shown prompt is the one sent last");
    assert.match(ctx.lastPrompt.system, /Reports go in out\/ and are named by date/);
    assert.ok(ctx.lastPrompt.memory.some((m) => m.file.endsWith("MEMORY.md")));
    assert.ok(ctx.lastPrompt.sections.some((x) => x.tag === "memory"));
    assert.ok(ctx.lastPrompt.tools.includes("task"));
    assert.ok(ctx.lastTurn.ctx.chars > 0);
    const light = await (await call(`/api/sessions/${s.id}`)).json();
    assert.equal(light.subagents[0].transcript, undefined);
    assert.equal(light.subagents[0].hasTranscript, true);
    assert.equal(light.lastPrompt.system, undefined);
    assert.ok(light.lastPrompt.chars > 1000);
    const rec = await (await call(`/api/sessions/${s.id}/subagents/${encodeURIComponent(light.subagents[0].sub)}`)).json();
    assert.equal(rec.transcript[0].content, "peek around");
    assert.equal(rec.transcript.at(-1).content, "child said this");
    assert.equal((await call(`/api/sessions/${s.id}/subagents/${encodeURIComponent("x:1")}`)).status, 404);
  } finally { await srv.close(); await stub.close(); }
});

test("an engine task shows what the engine was handed: WorkMate's guidelines and the conversation it had not seen", async () => {
  const { fileURLToPath } = await import("node:url");
  const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
  const s = Object.assign(createSession(dirs.workspace), { engine: "claude" });
  s.messages.push({ role: "user", content: "earlier question" }, { role: "assistant", content: "earlier answer" });
  const events = [];
  await runTurn({ session: s, text: "read the note", mode: "agent", config: { ...testConfig("http://127.0.0.1:9/v1"), claudeBin: path.join(FIX, "fake-claude.cjs") }, emit: (e) => events.push(e) });
  const lp = getSession(s.id).lastPrompt;
  assert.equal(lp.engine, "Claude Code");
  assert.match(lp.system, /^You are WorkMate/);
  assert.match(lp.handoff, /earlier question[\s\S]*earlier answer/);
  assert.equal(lp.prompt, "read the note");
  assert.ok(Array.isArray(lp.memory));
  const c = events.find((e) => e.type === "context");
  assert.deepEqual(c.system.map((x) => x.tag), ["workmate_guidelines", "workmate_context"]);
});

test("the Markdown export labels WorkMate's own messages and includes what each sub-agent was asked and reported", async () => {
  const { sessionMarkdown } = await import("../src/sessions.js");
  const md = sessionMarkdown({ title: "T", createdAt: "now", workspace: "/w", messages: [{ role: "user", content: "hi" }, { role: "user", meta: { by: "workmate", kind: "claim_check" }, content: "[Automatic check] x" }], subagents: [{ description: "look", status: "completed", turns: 2, tools: 1, ms: 3000, prompt: "look around", report: "## look (completed)\nfound it" }] });
  assert.match(md, /## You\n\nhi/);
  assert.match(md, /## WorkMate \(automatic: claim_check\)\n\n\[Automatic check\] x/);
  assert.match(md, /### look \(completed\)[\s\S]*Asked:\n\nlook around[\s\S]*found it/);
});

// Engines' sub-agents, from real recordings (test/fixtures/recorded): Claude Code 2.1.311 in WorkMate's stream mode and
// GitHub Copilot CLI 1.0.107. A child's steps were shown as the main agent's before; now they sit under its card.
const FIXDIR = path.join(path.dirname(new URL(import.meta.url).pathname), "fixtures");
const engineRun = async (engine, text, approve) => {
  const s = Object.assign(createSession(dirs.workspace), { engine });
  const events = [];
  const outcome = await runTurn({ session: s, text, mode: "agent", config: { ...testConfig("http://127.0.0.1:9/v1"), claudeBin: path.join(FIXDIR, "fake-claude.cjs"), copilotBin: path.join(FIXDIR, "fake-copilot.cjs"), bashSandbox: "off" }, emit: (e) => events.push(e), approve });
  return { outcome, events, session: getSession(s.id) };
};

test("Claude Code's sub-agent: its steps sit under its card, its question names it, its record is kept", async () => {
  const asked = [];
  const r = await engineRun("claude", "SUBAGENT read b.txt", async (a) => { asked.push(a); return true; });
  assert.equal(r.outcome, "completed");
  const top = r.events.filter((e) => e.type === "tool_call").map((e) => e.name);
  assert.deepEqual(top, ["Agent"], "only the delegation itself is the main agent's step");
  const cards = r.events.filter((e) => e.type === "subagent");
  const sub = cards[0].sub;
  assert.ok(cards.every((c) => c.sub === sub && c.engine === "Claude Code" && c.stoppable === false));
  assert.equal(cards[0].description, "Read b.txt and report contents");
  assert.match(cards.find((c) => c.prompt).prompt, /Read the file named b\.txt/);
  assert.ok(cards.some((c) => c.status === "running" && /^Running /.test(c.now || "")), "Claude's own progress phrase is shown");
  const own = r.events.filter((e) => e.type === "sub" && e.sub === sub).map((e) => [e.e.type, e.e.name]);
  assert.deepEqual(own.filter(([t]) => t === "tool_call").map(([, n]) => n), ["Bash", "Bash"]);
  assert.equal(own.filter(([t]) => t === "tool_result").length, 2, "its results too (this run's report came in the notification, not as child text)");
  const done = cards.at(-1);
  assert.equal(done.status, "completed");
  assert.match(done.report, /beta-fact-77/);
  assert.equal(done.tools, 2); assert.ok(done.usage.total > 0); assert.ok(done.ms > 0);
  assert.equal(cards.filter((c) => !["running", "queued"].includes(c.status)).length, 1, "finished once, though both the notification and the tool result report it");
  assert.equal(asked.length, 1);
  assert.match(asked[0].who, /Claude Code's sub-agent “Read b\.txt and report contents”/);
  const kept = r.session.subagents[0];
  assert.deepEqual(kept.steps.map((x) => [x.name, x.ok]), [["Bash", true], ["Bash", true]]);
  assert.match(kept.transcript[0].content, /Read the file named b\.txt/);
  assert.ok(kept.transcript.some((m) => m.role === "tool"));
  assert.match(r.session.messages.at(-1).content, /^The sub-agent reported that `b\.txt` contains exactly/, "the main answer is the main agent's, not the child's");
});

test("GitHub Copilot's sub-agent: the same view from its own events", async () => {
  const r = await engineRun("copilot", "SUBAGENT", async () => true);
  assert.equal(r.outcome, "completed");
  assert.deepEqual(r.events.filter((e) => e.type === "tool_call").map((e) => e.name), ["task"]);
  const cards = r.events.filter((e) => e.type === "subagent");
  const done = cards.at(-1);
  assert.deepEqual([done.status, done.engine, done.description, done.kind, done.tools], ["completed", "GitHub Copilot", "Read c.txt contents", "explore", 1]);
  assert.ok(done.usage.total > 0 && done.ms > 0);
  assert.match(done.report, /gamma-fact-19/);
  const own = r.events.filter((e) => e.type === "sub" && e.sub === done.sub).map((e) => e.e);
  assert.deepEqual(own.filter((x) => x.type === "tool_call").map((x) => [x.name, x.args.path]), [["read_file", "/WS/c.txt"]]);
  const mainText = r.events.filter((e) => e.type === "text").map((e) => e.delta).join("");
  assert.ok(!mainText.includes("/WS/c.txt\n\ngamma"), "the child's message is not shown as the main agent's text");
  assert.match(r.session.messages.at(-1).content, /^The sub-agent reported the exact content of `c\.txt`/);
  assert.equal(r.session.subagents.length, 1);
});

test("a sub-agent the engine never reports on ends with the task, said plainly", async () => {
  const { engineSubagents } = await import("../src/subagents.js");
  const out = []; const kept = [];
  const st = { onSubDone: (x) => kept.push(x) };
  const t = engineSubagents(st, (e) => out.push(e), { engine: "Claude Code" });
  t.start("tu9", { description: "orphan", prompt: "p" });
  t.endAll("unknown");
  assert.deepEqual([out.at(-1).status, out.at(-1).error], ["unknown", "Claude Code ended without reporting this sub-agent's result"]);
  t.endAll("unknown");
  assert.equal(out.filter((e) => e.status === "unknown").length, 1);
  assert.equal(kept.length, 1);
});

test("Codex: an item WorkMate has no view for is still shown, never dropped", async () => {
  const { translate } = await import("../src/engines.js");
  const out = [];
  translate("codex", { type: "item.completed", item: { id: "i9", type: "collab_tool_call", tool: "spawn_agent", status: "completed", prompt: "look" } }, { tools: new Map() }, (e) => out.push(e));
  assert.deepEqual(out.map((e) => [e.type, e.name]), [["tool_call", "codex collab_tool_call"], ["tool_result", "codex collab_tool_call"]]);
  assert.match(out[1].output, /spawn_agent/);
  const th = [];
  translate("codex", { type: "item.completed", item: { id: "r1", type: "reasoning", text: "Checking the tests first." } }, { tools: new Map() }, (e) => th.push(e));
  assert.deepEqual(th, [{ type: "thinking", text: "Checking the tests first." }]);
});

test("a network failure is said as it is and never sets the chosen model aside (owner's task, 2026-11-12)", async () => {
  const { modelHealth, resetModelHealth, switchReason } = await import("../src/models.js");
  resetModelHealth();
  // A port that was just free: nothing listens, so the connect is refused (port 9 is on fetch's blocked list).
  const net = await import("node:net");
  const port = await new Promise((r) => { const srv = net.createServer().listen(0, "127.0.0.1", () => { const p = srv.address().port; srv.close(() => r(p)); }); });
  const cfg = { ...testConfig(`http://127.0.0.1:${port}/v1`), fallbackModels: "backup/model" };
  const events = [];
  const outcome = await runTurn({ session: createSession(dirs.workspace), text: "hi", mode: "ask", config: cfg, emit: (e) => events.push(e) });
  assert.equal(outcome, "error");
  const notices = events.filter((e) => e.type === "notice").map((e) => e.message);
  assert.equal(notices.length, 4, notices.join(" | "));
  assert.ok(notices.every((n) => new RegExp(`^Can't reach 127\\.0\\.0\\.1:${port} \\(connection refused\\); retrying \\(\\d\\)…$`).test(n)), notices.join(" | "));
  assert.ok(!events.some((e) => e.type === "diagnostic" && e.kind === "model_switch"), "no switch to a backup over the same dead connection");
  assert.ok(modelHealth(cfg).every((m) => !m.resting), "the chosen model is not set aside");
  assert.match(events.find((e) => e.type === "error").message, new RegExp(`^Cannot reach 127\\.0\\.0\\.1:${port} \\(ECONNREFUSED\\)[\\s\\S]*did not switch models`));
  assert.equal(switchReason({ network: true, retryable: true }), null);
  assert.equal(switchReason({ retryable: true, message: "stream broke" }), "failing", "a broken stream from the provider still moves on");
});

test("each kind of retry says what it is waiting out", async () => {
  const { retryText } = await import("../src/agent.js");
  assert.equal(retryText({ attempt: 1, kind: "network", host: "openrouter.ai", code: "UND_ERR_CONNECT_TIMEOUT" }), "Can't reach openrouter.ai (connection timed out); retrying (1)…");
  assert.equal(retryText({ attempt: 2, kind: "http", status: 429 }), "The model is rate-limited (HTTP 429); retrying (2)…");
  assert.equal(retryText({ attempt: 1, kind: "http", status: 503 }), "The provider had an error (HTTP 503); retrying (1)…");
  assert.equal(retryText({ attempt: 1, kind: "afford", reason: "the key's credit covers 6416 tokens per reply, so the reply limit was lowered to that" }), "The key's credit covers 6416 tokens per reply, so the reply limit was lowered to that; retrying (1)…");
  assert.match(retryText({ attempt: 3, kind: "stalled", reason: "No data from the model for 180 s" }), /^The model went silent \(No data from the model for 180 s\); retrying \(3\)…$/);
  assert.match(retryText({ attempt: 1, kind: "stream", reason: "terminated" }), /^The model's reply broke off \(terminated\); retrying \(1\)…$/);
  assert.equal(retryText({ attempt: 1, kind: "provider", reason: "Provider error: Service temporarily overloaded" }), "The provider reported a problem (Service temporarily overloaded); retrying (1)…");
  assert.ok([1, 2].every((a) => /retrying/.test(retryText({ attempt: a }))), "the daemon's retry log keys on this word");
});

test("Claude Code's background work: the line stays open for its follow-up turn, and it is not called a sub-agent", async () => {
  const asked = [];
  const r = await engineRun("claude", "BACKGROUND write out.txt", async (a) => { asked.push(a.name); return true; });
  assert.equal(r.outcome, "completed");
  assert.deepEqual(asked, ["Claude Code · Bash", "Claude Code · Read"], "the follow-up turn's question reached WorkMate");
  assert.equal(r.session.messages.at(-1).content, "The background command finished: out.txt contains bg-done-55.");
  assert.ok(!r.events.some((e) => e.type === "tool_result" && /Stream closed/.test(e.output)));
  assert.ok(!r.events.some((e) => e.type === "subagent"), "a background command is a step, not a sub-agent");
  assert.equal(r.session.subagents, undefined);
  assert.deepEqual(r.events.filter((e) => e.type === "tool_info").map((e) => [e.id, e.background]), [["tb1", "running"], ["tb1", "completed"]]);
  assert.ok(r.events.some((e) => e.type === "notice" && /keeps the line open/.test(e.message)), "the wait is said");
  // The journal (app.runTurn wraps every run in it) keeps the background state on the Bash step.
  const { journalRecorder } = await import("../src/journal.js");
  const s = { messages: [] };
  const rec = journalRecorder(s, () => {});
  for (const e of r.events) rec.emit(e);
  const bashStep = s.activity.find((x) => x.k === "tool" && x.id === "tb1");
  assert.equal(bashStep.background, "completed");
});

test("background work that never reports back: WorkMate stops waiting within its bound and says so", async () => {
  const s = Object.assign(createSession(dirs.workspace), { engine: "claude" });
  const events = [];
  const t0 = Date.now();
  const outcome = await runTurn({ session: s, text: "BGSTUCK start the server", mode: "agent", config: { ...testConfig("http://127.0.0.1:9/v1"), claudeBin: path.join(FIXDIR, "fake-claude.cjs"), engineBackgroundWaitMs: 300 }, emit: (e) => events.push(e), approve: async () => true });
  assert.equal(outcome, "completed");
  assert.ok(Date.now() - t0 < 5000);
  assert.ok(events.some((e) => e.type === "notice" && /stopped waiting after/.test(e.message)));
  assert.equal(getSession(s.id).messages.at(-1).content, "Started the server in the background.");
});
