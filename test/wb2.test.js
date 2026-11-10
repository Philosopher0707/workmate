// Slash commands, output styles and context compaction (features studied from WorkBuddy 5.9.4), driven through the
// real agent loop against a local stub model.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tempDirs, stubModel, testConfig } from "./helpers.js";
import { runTurn } from "../src/agent.js";
import { createSession, getSession } from "../src/sessions.js";
import { cutIndex, contextSize } from "../src/compact.js";

const dirs = tempDirs();
after(() => dirs.cleanup());

async function go(script, { text, session, config = {}, mode = "agent" }) {
  const stub = await stubModel(script);
  const s = session || createSession(dirs.workspace);
  const events = [];
  try {
    const outcome = await runTurn({ session: s, text, mode, config: { ...testConfig(stub.apiBase), ...config }, emit: (e) => events.push(e), approve: async () => true });
    return { outcome, events, requests: stub.requests, session: s };
  } finally { await stub.close(); }
}
const said = (events) => events.filter((e) => e.type === "text").map((e) => e.delta).join("");
/** A conversation of n user turns, each with a long assistant answer. */
function history(n, size = 3000) {
  const s = createSession(dirs.workspace);
  for (let i = 1; i <= n; i++) { s.messages.push({ role: "user", content: `question ${i}` }, { role: "assistant", content: `answer ${i} ` + "x".repeat(size) }); }
  return s;
}
const SUMMARY = "GOAL: test.\nDONE: five questions answered.\nDECISIONS: none.\nSTATE: idle.\nFACTS: question 1 asked about x.";

test("/help lists the commands without calling the model", async () => {
  const r = await go([], { text: "/help" });
  assert.equal(r.outcome, "completed");
  assert.equal(r.requests.length, 0);
  assert.match(said(r.events), /\/compact[\s\S]*\/style[\s\S]*\/init[\s\S]*\/security-review/);
});

test("a path or unknown slash word is not a command: it reaches the model unchanged", async () => {
  const r = await go([{ content: "ok" }], { text: "/etc/hosts what is this" });
  assert.equal(r.requests.length, 1);
  assert.equal(r.requests[0].body.messages.at(-1).content, "/etc/hosts what is this");
});

test("/style sets a per-task answer style that reaches the system prompt; a bad name is refused", async () => {
  const s = createSession(dirs.workspace);
  assert.match(said((await go([], { text: "/style nonsense", session: s })).events), /Unknown style/);
  assert.equal(s.style, undefined);
  assert.match(said((await go([], { text: "/style concise", session: s })).events), /Style set to concise/);
  const r = await go([{ content: "short" }], { text: "explain", session: s });
  assert.match(r.requests[0].body.messages[0].content, /<style>\nLead with the result/);
  const d = await go([{ content: "x" }], { text: "again", session: s, config: { outputStyle: "learning" } });
  assert.match(d.requests[0].body.messages[0].content, /Lead with the result/, "the task's style wins over the default");
  await go([], { text: "/style default", session: s });
  const e = await go([{ content: "x" }], { text: "again", session: s, config: { outputStyle: "learning" } });
  assert.match(e.requests[0].body.messages[0].content, /Teach while you work/, "default falls back to the setting");
});

test("/compact replaces older turns with the model's summary, keeps the newest turns, archives the originals", async () => {
  const s = history(5);
  const before = contextSize(s.messages);
  assert.ok(cutIndex(s.messages) > 0);
  const r = await go([{ content: SUMMARY }], { text: "/compact keep the file names", session: s });
  assert.match(said(r.events), /Compacted: \d+ earlier messages/);
  assert.equal(r.requests.length, 1);
  assert.match(r.requests[0].body.messages[1].content, /Extra focus from the user: keep the file names[\s\S]*question 1/);
  assert.equal(s.messages[0].compacted, true);
  assert.match(s.messages[0].content, /GOAL: test/);
  assert.ok(contextSize(s.messages) < before / 2, "history shrank");
  assert.ok(s.messages.some((m) => m.content === "question 5") && s.messages.some((m) => m.content === "question 4"), "newest two user turns verbatim");
  assert.ok(!s.messages.some((m) => m.content === "question 1"));
  assert.equal(s.compactions.length, 1);
  const archived = JSON.parse(fs.readFileSync(path.join(dirs.home, "sessions", "archive", s.compactions[0].archive), "utf8"));
  assert.ok(archived.some((m) => m.content === "question 1"), "originals kept");
  assert.equal(getSession(s.id).messages[0].compacted, true, "saved");
});

test("/compact on a short conversation says so and changes nothing", async () => {
  const s = history(1, 100);
  const r = await go([], { text: "/compact", session: s });
  assert.match(said(r.events), /Nothing to compact/);
  assert.equal(r.requests.length, 0);
});

test("a long conversation is compacted automatically before the next answer, once", async () => {
  const s = history(6);
  const r = await go([{ content: SUMMARY }, { content: "Here is the answer." }], { text: "next question", session: s, config: { contextChars: 12000 } });
  assert.equal(r.outcome, "completed");
  assert.equal(r.requests.length, 2, "one summary call, one answer");
  assert.match(r.events.find((e) => e.type === "notice").message, /earlier messages were summarized/);
  const answerMsgs = r.requests[1].body.messages;
  assert.ok(answerMsgs.some((m) => typeof m.content === "string" && m.content.includes("GOAL: test")), "the answer is written from the summary");
  assert.equal(answerMsgs.at(-1).content, "next question");
});

test("when summarizing fails the turn still answers, and it does not retry in a loop", async () => {
  const s = history(6);
  const r = await go([{ content: "" }, { content: "answer anyway" }], { text: "next", session: s, config: { contextChars: 12000 } });
  assert.equal(r.outcome, "completed");
  assert.equal(r.requests.length, 2);
  assert.ok(r.events.some((e) => e.type === "diagnostic" && e.kind === "compact_failed"));
  assert.equal(said(r.events), "answer anyway");
});

test("/init and /security-review hand the agent a task; extra words are passed along", async () => {
  const a = await go([{ content: "saved" }], { text: "/init" });
  assert.match(a.requests[0].body.messages.at(-1).content, /memory_write \(kind long_term, scope project/);
  const b = await go([{ content: "clean" }], { text: "/security-review focus on auth" });
  const p = b.requests[0].body.messages.at(-1).content;
  assert.match(p, /git diff/); assert.match(p, /Do not modify anything/); assert.match(p, /Extra instructions: focus on auth/);
});

// ---- tool search ----
const fakeTool = (name, desc) => ({ name, access: "read", description: desc, parameters: { type: "object", properties: { q: { type: "string", description: "x".repeat(60) } }, additionalProperties: false }, run: ({ q }) => `${name} ran with ${q}` });
const connectorTools = (n) => Array.from({ length: n }, (_, i) => fakeTool(`mcp__crm__tool_${i}`, i === 7 ? "Send a Slack message to a channel" : `Does thing number ${i} in the CRM`));
async function goWith(script, extraTools, config = {}) {
  const stub = await stubModel(script);
  const s = createSession(dirs.workspace);
  const events = [];
  try {
    const outcome = await runTurn({ session: s, text: "use the crm", mode: "agent", config: { ...testConfig(stub.apiBase), ...config }, emit: (e) => events.push(e), approve: async () => true, extraTools });
    return { outcome, events, requests: stub.requests, session: s };
  } finally { await stub.close(); }
}
const toolNames = (req) => (req.body.tools || []).map((t) => t.function.name);

test("tool search: a large connector is listed by name, loaded on demand, then callable; request size drops", async () => {
  const tools = connectorTools(40);
  const r = await goWith([
    { toolCalls: [{ name: "mcp__crm__tool_7", args: { q: "early" } }] },          // not loaded yet: refused with guidance
    { toolCalls: [{ name: "tool_search", args: { query: "slack message" } }] },
    { toolCalls: [{ name: "mcp__crm__tool_7", args: { q: "hello" } }] },
    { content: "done" },
  ], tools);
  assert.equal(r.outcome, "completed");
  assert.ok(toolNames(r.requests[0]).includes("tool_search") && !toolNames(r.requests[0]).includes("mcp__crm__tool_7"), "schema not sent up front");
  assert.match(r.requests[0].body.messages[0].content, /names only; call tool_search/);
  assert.match(r.requests[1].body.messages.at(-1).content, /not loaded yet\. Call tool_search/);
  assert.match(r.requests[2].body.messages.at(-1).content, /Loaded 1 tool\(s\)[\s\S]*mcp__crm__tool_7: Send a Slack message/);
  assert.ok(toolNames(r.requests[2]).includes("mcp__crm__tool_7"), "loaded tool offered from the next step");
  assert.ok(!toolNames(r.requests[2]).includes("mcp__crm__tool_8"), "others stay deferred");
  assert.match(r.requests[3].body.messages.at(-1).content, /mcp__crm__tool_7 ran with hello/);
  assert.deepEqual(r.session.loadedTools, ["mcp__crm__tool_7"], "kept for the task");
  const full = await goWith([{ content: "x" }], tools, { toolSearch: "off" });
  const saved = JSON.stringify(full.requests[0].body.tools).length - JSON.stringify(r.requests[0].body.tools).length;
  const connectorChars = JSON.stringify(full.requests[0].body.tools.filter((t) => t.function.name.startsWith("mcp__"))).length;
  assert.ok(saved > connectorChars * 0.85, `the first request drops the connector's schemas (saved ${saved} of ${connectorChars})`);
});

test("tool search stays out of the way for a small connector and finds nothing quietly", async () => {
  const small = await goWith([{ content: "x" }], connectorTools(3));
  assert.ok(!toolNames(small.requests[0]).includes("tool_search"));
  assert.ok(toolNames(small.requests[0]).includes("mcp__crm__tool_1"));
  const none = await goWith([{ toolCalls: [{ name: "tool_search", args: { query: "zebra" } }] }, { content: "ok" }], connectorTools(40));
  assert.match(none.requests[1].body.messages.at(-1).content, /No connector tool matches "zebra"/);
});
