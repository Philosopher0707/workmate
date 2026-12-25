// The main agent stays available while its own sub-agents work (knowledge/subagent-window-design.md D2): WorkMate's task
// tool with background: true returns at once, the turn ends, the person can talk to the agent meanwhile, the cards
// follow the sub-agents on the daemon's live stream, and their reports reach the agent in a follow-up turn (not after
// the person stopped them). Drives the real server and loop against a stub model.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { tempDirs, stubModel, testConfig } from "./helpers.js";
import { runTurn } from "../src/agent.js";
import { createSession } from "../src/sessions.js";
import { startServer } from "../src/server.js";

const dirs = tempDirs();
after(() => dirs.cleanup());

const isChild = (body) => body.messages[0].content.includes("<subagent>");
const childPrompt = (body) => body.messages[1].content;
const lastText = (body) => String(body.messages.at(-1).content || "");

function script({ slowMs = 2500, slowAfter } = {}) {
  return (body) => {
    if (isChild(body)) return childPrompt(body).includes("slow") ? { content: "slow report: the sky is green", ...(slowAfter ? { after: slowAfter } : { delayMs: slowMs }) } : { content: "fast report: 42" };
    const last = body.messages.at(-1);
    if (last.role === "tool") return { content: "I started two sub-agents in the background; I will tell you what they find." };
    if (lastText(body).startsWith("[From WorkMate, not from the user]")) return { content: "They found that the sky is green and the answer is 42." };
    if (lastText(body).includes("17")) return { content: "391" };
    return { toolCalls: [{ name: "task", args: { background: true, tasks: [{ description: "slow", prompt: "slow one" }, { description: "fast", prompt: "fast one" }] } }] };
  };
}

async function server(stub, config = {}) {
  const srv = await startServer({ workspace: dirs.workspace, config: { ...testConfig(stub.apiBase), ...config }, port: 0, scheduler: false, mcp: false, channels: false });
  const call = (p, init = {}) => fetch(new URL(p, srv.url), { ...init, headers: { "content-type": "application/json", "x-workmate-token": srv.token, ...(init.headers || {}) } });
  // Read an SSE response until it ends (or `until` says so); returns its events.
  const read = async (res, until = () => false) => {
    const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = ""; const seen = [];
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return seen;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, i); buf = buf.slice(i + 2);
        if (!block.startsWith("data: ")) continue;
        const e = JSON.parse(block.slice(6)); seen.push(e);
        if (until(e, seen)) { await reader.cancel(); return seen; }
      }
    }
  };
  const live = () => { const events = []; const ac = new AbortController(); const ready = call("/api/live", { signal: ac.signal }).then((res) => read(res, (e) => { events.push(e); return false; })).catch(() => {}); return { events, close: () => ac.abort(), ready }; };
  return { srv, call, read, live };
}

test("background sub-agents: the turn ends at once, the person talks meanwhile, the reports come back in a follow-up turn", async () => {
  // The slow sub-agent ends only after the second message is answered (a fixed 2.5 s lost that race at load 10, 2026-12-25).
  let secondAnswered; const answered = new Promise((r) => { secondAnswered = r; });
  const stub = await stubModel(script({ slowAfter: answered }));
  const { srv, call, read, live } = await server(stub);
  const feed = live();
  try {
    const s = await (await call("/api/sessions", { method: "POST" })).json();
    const first = await read(await call(`/api/sessions/${s.id}/messages`, { method: "POST", body: JSON.stringify({ text: "research", mode: "agent" }) }));
    assert.equal(first.at(-1).reason, "completed");
    // Order, not wall time (a "< 2000 ms" check failed under load, 2026-12-02): had the turn waited, the slow one's end would be in it.
    assert.ok(!first.some((e) => e.type === "subagent" && e.description === "slow" && e.status === "completed"), "the turn did not wait for the slow sub-agent");
    assert.deepEqual(first.filter((e) => e.type === "subagent").map((e) => [e.description, e.status, e.background]), [["slow", "queued", true], ["fast", "queued", true]]);
    assert.ok((await (await call("/api/state")).json()).background.includes(s.id), "the task is listed as working in the background");

    // The input is free: a second message is answered while the slow sub-agent still works.
    const second = await read(await call(`/api/sessions/${s.id}/messages`, { method: "POST", body: JSON.stringify({ text: "what is 17 x 23?", mode: "agent" }) }));
    assert.equal(second.at(-1).reason, "completed");
    assert.ok(second.some((e) => e.type === "text" && e.delta.includes("391")));
    secondAnswered();

    // When the last one ends, WorkMate starts the follow-up turn itself and says so on the live stream.
    for (let i = 0; i < 100 && !feed.events.some((e) => e.type === "run_started" && e.session === s.id); i++) await new Promise((r) => setTimeout(r, 100));
    const bg = feed.events.filter((e) => e.type === "bg" && e.session === s.id).map((e) => e.e);
    assert.deepEqual(bg.filter((e) => e.type === "subagent" && e.status === "completed").map((e) => e.description).sort(), ["fast", "slow"], "the cards followed both on the live stream");
    assert.ok(bg.some((e) => e.type === "sub" && e.e.type === "text"), "their own text reached the page as theirs");
    assert.ok(feed.events.some((e) => e.type === "run_started" && e.session === s.id), "a follow-up turn was started");
    // The follow-up turn is quick against the stub: read its result from the task.
    let task = null;
    for (let i = 0; i < 50; i++) { task = await (await call(`/api/sessions/${s.id}`)).json(); if (!(await (await call("/api/state")).json()).running.includes(s.id) && task.messages.at(-1).role === "assistant" && task.messages.length > 4) break; await new Promise((r) => setTimeout(r, 100)); }
    const note = task.messages.find((m) => m.meta?.kind === "background_reports");
    assert.ok(note, "the follow-up message is marked as WorkMate's, not the person's");
    assert.match(note.content, /slow report: the sky is green/); assert.match(note.content, /fast report: 42/);
    assert.deepEqual(task.subagents.map((k) => [k.description, k.status]).sort(), [["fast", "completed"], ["slow", "completed"]], "their records are kept with the task");
    assert.equal(task.messages.filter((m) => m.meta?.kind === "background_reports").length, 1);
    assert.equal(task.messages.at(-1).content, "They found that the sky is green and the answer is 42.");
    assert.deepEqual((await (await call("/api/state")).json()).background, []);
  } finally { feed.close(); await srv.close(); await stub.close(); }
});

test("background sub-agents: one can be stopped from its card; stopping the task gives no follow-up turn, the reports wait", async () => {
  const stub = await stubModel(script({ slowMs: 6000 }));
  const { srv, call, read, live } = await server(stub);
  const feed = live();
  try {
    const s = await (await call("/api/sessions", { method: "POST" })).json();
    const first = await read(await call(`/api/sessions/${s.id}/messages`, { method: "POST", body: JSON.stringify({ text: "research", mode: "agent" }) }));
    const slow = first.find((e) => e.type === "subagent" && e.description === "slow").sub;
    for (let i = 0; i < 50 && !feed.events.some((e) => e.type === "bg" && e.e.type === "subagent" && e.e.sub === slow && e.e.status === "running"); i++) await new Promise((r) => setTimeout(r, 100));
    const one = await call(`/api/sessions/${s.id}/subagents/${encodeURIComponent(slow)}/stop`, { method: "POST" });
    assert.deepEqual(await one.json(), { ok: true, stopped: true }, "a background sub-agent stops from its card");
    // Stopping one sub-agent is about that one only: the batch ends and its reports still go back.
    for (let i = 0; i < 50 && !feed.events.some((e) => e.type === "run_started"); i++) await new Promise((r) => setTimeout(r, 100));
    assert.ok(feed.events.some((e) => e.type === "run_started"), "stopping one sub-agent still lets the reports go back");
    await read(await call(`/api/sessions/${s.id}/events`));

    // A second batch, then Stop on the task: everything ends, and no turn starts by itself.
    await read(await call(`/api/sessions/${s.id}/messages`, { method: "POST", body: JSON.stringify({ text: "research again", mode: "agent" }) }));
    assert.ok((await (await call("/api/state")).json()).background.includes(s.id));
    const before = feed.events.filter((e) => e.type === "run_started").length;
    await call(`/api/sessions/${s.id}/stop`, { method: "POST" });
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(feed.events.filter((e) => e.type === "run_started").length, before, "no follow-up turn after the person stopped the task");
    assert.deepEqual((await (await call("/api/state")).json()).background, []);
    const task = await (await call(`/api/sessions/${s.id}`)).json();
    const waiting = task.messages.filter((m) => m.meta?.kind === "background_reports");
    assert.equal(waiting.length, 2, "the stopped batch's reports wait in the task for the next message");
    assert.match(waiting.at(-1).content, /\(stopped\)/);
  } finally { feed.close(); await srv.close(); await stub.close(); }
});

test("background is refused with nobody present (an automation): the sub-agents run inside the turn, and it says why", async () => {
  const stub = await stubModel((body) => {
    if (isChild(body)) return { content: "child report" };
    if (body.messages.at(-1).role === "tool") return { content: "done" };
    return { toolCalls: [{ name: "task", args: { background: true, tasks: [{ description: "one", prompt: "one" }] } }] };
  });
  try {
    const session = createSession(dirs.workspace);
    const events = [];
    const outcome = await runTurn({ session, text: "go", mode: "agent", config: testConfig(stub.apiBase), emit: (e) => events.push(e) });
    assert.equal(outcome, "completed");
    const result = events.find((e) => e.type === "tool_result" && e.name === "task");
    assert.match(result.output || result.summary || JSON.stringify(result), /not in the background: nobody is present/);
    assert.ok(events.some((e) => e.type === "subagent" && e.status === "completed"), "it ran inside the turn");
  } finally { await stub.close(); }
});
