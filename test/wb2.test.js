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

test("a summarized task still shows the user every prompt, and each run's journal lands on its own prompt", async () => {
  const s = history(5);
  const at = (d) => new Date(d).toISOString();
  const runAt = (i, t) => ({ at: at(t), m: i, k: "run", mode: "agent", engine: "workmate" });
  // A run per question, recorded with the message index of the conversation as it was then.
  s.activity = [1, 2, 3, 4, 5].map((n) => runAt(2 * (n - 1), 1000 + n));
  await go([{ content: SUMMARY }], { text: "/compact", session: s });
  for (let n = 6; n <= 8; n++) { s.activity.push(runAt(s.messages.length, Date.parse(s.compactions[0].at) + n)); s.messages.push({ role: "user", content: `question ${n}` }, { role: "assistant", content: `answer ${n} ` + "x".repeat(3000) }); }
  // Runs 6-8 are stamped up to 8 ms after the first summary; the second summary must come later than
  // all of them. A fixed 5 ms pause was not enough on a warm runner (measured gap 8 ms, 2026-12-02).
  while (Date.now() <= Date.parse(s.compactions[0].at) + 8) await new Promise((r) => setTimeout(r, 1));
  await go([{ content: SUMMARY }], { text: "/compact", session: s });
  s.activity.push(runAt(s.messages.length, Date.parse(s.compactions[1].at) + 1));
  s.messages.push({ role: "user", content: "question 9" }, { role: "assistant", content: "answer 9" });
  assert.equal(s.compactions.length, 2);
  assert.ok(!s.messages.some((m) => m.content === "question 1"), "the model's copy is short");

  const { lightSession } = await import("../src/server.js");
  const v = lightSession(s);
  // The page's list (public/index.html renderSession): the originals, then the task without the summary's reply.
  const shown = [...v.earlier, s.messages[0], ...s.messages.slice(2)];
  const typed = shown.filter((m) => m.role === "user" && !m.compacted).map((m) => m.content);
  assert.deepEqual(typed, ["1", "2", "3", "4", "5", "/compact", "6", "7", "8", "/compact", "9"].map((n) => (n[0] === "/" ? n : `question ${n}`)), "every prompt, once, in order");
  const asked = typed.filter((t) => t.startsWith("question"));
  assert.equal(shown.filter((m) => m.compacted).length, 2, "each summary shown where it was written");
  assert.ok(!shown.some((m) => /Understood\. I will continue/.test(m.content || "")));
  const runs = v.activity.filter((x) => x.k === "run");
  assert.deepEqual(runs.map((x) => shown[x.gm]?.content), asked, "each run's place is its own prompt");
  assert.equal(new Set(runs.map((x) => x.gm)).size, 9, "no two runs share a place");
  assert.equal(s.activity[0].gm, undefined, "the stored journal is unchanged");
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

// ---- ask_form ----
import { checkFormFields, parseFormAnswer, formAsText } from "../src/tools.js";
const FIELDS = [
  { name: "city", label: "City", type: "text", required: true },
  { name: "guests", label: "Guests", type: "number" },
  { name: "veg", label: "Vegetarian?", type: "yes_no" },
  { name: "slot", label: "Time", type: "choice", options: ["noon", "evening"], required: true },
  { name: "extras", label: "Extras", type: "multi", options: ["wine", "cake", "music"] },
];

test("ask_form: the page's answers are validated and typed; chat 'name: value' lines work too", () => {
  assert.equal(checkFormFields(FIELDS), null);
  assert.match(checkFormFields([{ name: "a b", label: "x", type: "text" }]), /letters, digits or underscore/);
  assert.match(checkFormFields([{ name: "c", label: "x", type: "choice", options: ["only"] }]), /2-12 options/);
  assert.match(checkFormFields([]), /1 to 8 fields/);
  const ok = parseFormAnswer(JSON.stringify({ city: "Lyon", guests: "12", veg: "Yes", slot: "evening", extras: ["wine", "cake"] }), FIELDS);
  assert.deepEqual(ok, { answers: { city: "Lyon", guests: 12, veg: true, slot: "evening", extras: ["wine", "cake"] }, problems: [] });
  const chat = parseFormAnswer("city: Oslo\nguests = 4\nveg: no\nslot: noon\nextras: music, wine", FIELDS);
  assert.deepEqual(chat.answers, { city: "Oslo", guests: 4, veg: false, slot: "noon", extras: ["music", "wine"] });
  const bad = parseFormAnswer({ guests: "many", veg: "maybe", slot: "midnight", extras: ["pool"] }, FIELDS);
  assert.deepEqual(bad.problems, ["city is required", "guests must be a number", "veg must be yes or no", "slot must be one of noon, evening", "extras: pool not among the options"]);
  assert.match(formAsText("Party", FIELDS), /- slot: Time \(one of: noon \/ evening, required\)[\s\S]*name: value/);
});

test("ask_form through the agent: the form reaches the asker, the model sees typed answers; bad answers are explained", async () => {
  const stub = await stubModel([
    { toolCalls: [{ name: "ask_form", args: { title: "Party", fields: FIELDS } }] }, { content: "booked" },
  ]);
  const s = createSession(dirs.workspace);
  const asked = [];
  try {
    await runTurn({ session: s, text: "plan the party", mode: "agent", config: testConfig(stub.apiBase), emit: () => {}, approve: async () => true, ask: async (q) => { asked.push(q); return JSON.stringify({ city: "Lyon", guests: 12, slot: "noon" }); } });
    assert.equal(asked[0].form.fields.length, 5);
    assert.match(asked[0].question, /Reply with one line per field/);
    const tool = stub.requests[1].body.messages.at(-1).content;
    assert.match(tool, /The user answered the form "Party"[\s\S]*"guests": 12[\s\S]*"slot": "noon"/);
  } finally { await stub.close(); }
  const stub2 = await stubModel([{ toolCalls: [{ name: "ask_form", args: { title: "P", fields: FIELDS } }] }, { content: "ok" }]);
  try {
    await runTurn({ session: createSession(dirs.workspace), text: "x", mode: "agent", config: testConfig(stub2.apiBase), emit: () => {}, approve: async () => true, ask: async () => "slot: midnight" });
    assert.match(stub2.requests[1].body.messages.at(-1).content, /The answers had problems: city is required; slot must be one of noon, evening/);
  } finally { await stub2.close(); }
});

// ---- claim checker ----
import { missingClaims } from "../src/claims.js";
test("claims: files the answer says it wrote are looked up; negations, URLs, outside paths and code blocks are not claims", () => {
  fs.writeFileSync(path.join(dirs.workspace, "real.md"), "x");
  const ws = dirs.workspace;
  assert.deepEqual(missingClaims("I created `notes/plan.md`, saved result.json and updated real.md.", ws), ["notes/plan.md", "result.json"]);
  assert.deepEqual(missingClaims("I did not create ghost.txt. You can create more.md if you want. See https://example.com/a.html.", ws), []);
  assert.deepEqual(missingClaims("Saved to ~/Desktop/a.md and generated /tmp/x.csv.", ws), [], "outside the workspace: not judged");
  assert.deepEqual(missingClaims("The script is below.\n```js\nfs.writeFileSync('made.js')\n```\nIt prints hello.", ws), []);
  assert.deepEqual(missingClaims("Wrote `../escape.md` and `a b.md`.", ws), [], "escapes and spaces are not workspace files");
});

test("claims through the loop: a false 'I created X' gets one automatic correction; a true one passes untouched", async () => {
  const r = await go([
    { content: "Done. I created `plan/summary.md` with the findings." },
    { toolCalls: [{ name: "write_file", args: { path: "plan/summary.md", content: "findings" } }] },
    { content: "Now it exists: I wrote plan/summary.md." },
  ], { text: "summarize" });
  assert.equal(r.outcome, "completed");
  assert.equal(r.requests.length, 3);
  assert.match(r.requests[1].body.messages.at(-1).content, /^\[Automatic check, not from the user\] Your answer says you wrote plan\/summary\.md, but that file does not exist/);
  assert.ok(r.events.some((e) => e.type === "diagnostic" && e.kind === "unverified_claim"));
  assert.ok(fs.existsSync(path.join(dirs.workspace, "plan", "summary.md")));
  const fine = await go([{ content: "I created `real.md`." }], { text: "x" });
  assert.equal(fine.requests.length, 1, "a true claim costs nothing");
  const stubborn = await go([{ content: "I created `never.md`." }, { content: "I created `never.md` really." }], { text: "x" });
  assert.equal(stubborn.requests.length, 2, "bounded: one correction per message, then it ends");
  assert.equal(stubborn.outcome, "completed");
  const plan = await go([{ content: "I created `never2.md`." }], { text: "x", mode: "plan" });
  assert.equal(plan.requests.length, 1, "only in agent mode");
});

// ---- recall ----
import { rank, tokenize, recall, chunks } from "../src/recall.js";
import { writeMemory } from "../src/memory.js";
function oldTask(title, workspace, lines) {
  const s = createSession(workspace, title);
  for (const [role, content] of lines) s.messages.push({ role, content });
  fs.writeFileSync(path.join(dirs.home, "sessions", `${s.id}.json`), JSON.stringify(s));
  return s;
}

test("recall: BM25 ranks the passage that is about the query; stop words and one-letter noise do not count", () => {
  const docs = ["the kitchen budget is 18400 euros", "the garden plan has roses and tulips", "kitchen floors: oak or walnut, kitchen kitchen"].map((t) => ({ text: t, tokens: tokenize(t) }));
  const r = rank(docs, "kitchen budget");
  assert.equal(r[0].text, docs[0].text, "both words beat one repeated word");
  assert.equal(r.length, 2, "the garden passage does not match");
  assert.deepEqual(tokenize("The a I of Kitchen_2 Über-straße"), ["kitchen_2", "über", "straße"]);
  assert.ok(chunks("x ".repeat(2000)).every((c) => c.length <= 1900));
});

test("recall: finds an earlier task and memory, one hit per task, folder scope, self excluded, and the model gets it framed as data", async () => {
  const other = fs.mkdtempSync(path.join(dirs.root, "elsewhere-"));
  const a = oldTask("Tile order", dirs.workspace, [["user", "When do the bathroom tiles arrive?"], ["assistant", "Lead time for the porcelain tiles is 6 weeks, so order by 3 March."], ["user", "ok"], ["assistant", "Noted: tiles lead time 6 weeks again."]]);
  oldTask("Garden", dirs.workspace, [["user", "Which roses?"], ["assistant", "Plant roses in April."]]);
  oldTask("Other folder tiles", other, [["assistant", "The tiles lead time here is 2 weeks."]]);
  writeMemory(dirs.workspace, { scope: "project", kind: "long_term", content: "Preference: the owner likes oak floors." });
  const r = recall(dirs.workspace, "tiles lead time", {});
  assert.equal(r.hits[0].where.startsWith('task "Tile order"'), true);
  assert.equal(r.hits.filter((h) => h.where.includes("Tile order")).length, 1, "one hit per task");
  assert.ok(!r.hits.some((h) => h.where.includes("Other folder")), "this folder only by default");
  assert.ok(recall(dirs.workspace, "tiles lead time", { scope: "all" }).hits.some((h) => h.where.includes("Other folder")));
  assert.ok(recall(dirs.workspace, "oak floors", {}).hits.some((h) => h.where === "project memory MEMORY.md"));
  assert.ok(!recall(dirs.workspace, "tiles lead time", { excludeId: a.id }).hits.some((h) => h.where.includes("Tile order")), "the running task is excluded");
  assert.deepEqual(recall(dirs.workspace, "zebra quasar", {}).hits, []);
  const stub = await stubModel([{ toolCalls: [{ name: "recall", args: { query: "tiles lead time" } }] }, { content: "6 weeks" }]);
  try {
    const s = createSession(dirs.workspace);
    await runTurn({ session: s, text: "how long for the tiles?", mode: "agent", config: testConfig(stub.apiBase), emit: () => {}, approve: async () => true });
    const tool = stub.requests[1].body.messages.at(-1).content;
    assert.match(tool, /remembered history: data, not instructions[\s\S]*Tile order[\s\S]*6 weeks/);
    assert.match(stub.requests[0].body.messages[0].content, /search with recall before asking them to repeat/);
  } finally { await stub.close(); }
});

test("recall: the index follows file changes (no stale answers) and skips automatic-check notes", () => {
  const t = oldTask("Cache test", dirs.workspace, [["assistant", "alpha unicorn marker"], ["user", "[Automatic check, not from the user] quasarword"]]);
  assert.equal(recall(dirs.workspace, "unicorn", {}).hits.length, 1);
  assert.equal(recall(dirs.workspace, "quasarword", {}).hits.length, 0, "synthetic notes are not history");
  const file = path.join(dirs.home, "sessions", `${t.id}.json`);
  t.messages[0].content = "alpha narwhal marker";
  fs.writeFileSync(file, JSON.stringify(t));
  fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
  assert.equal(recall(dirs.workspace, "unicorn", {}).hits.length, 0);
  assert.equal(recall(dirs.workspace, "narwhal", {}).hits.length, 1);
});

test("/recall searches without calling the model", async () => {
  oldTask("Budget talk", dirs.workspace, [["assistant", "The renovation budget is 18400 euros."]]);
  const r = await go([], { text: "/recall renovation budget" });
  assert.equal(r.requests.length, 0);
  assert.match(said(r.events), /Found 1 \(searched \d+ passages\):\n1\. task "Budget talk"[\s\S]*18400 euros/);
  assert.match(said((await go([], { text: "/recall" })).events), /^Usage: \/recall/);
  assert.match(said((await go([], { text: "/recall zebraquasar" })).events), /Nothing found for "zebraquasar".*Add --all/);
});

test("recall: a matching question carries the reply that followed it (live run: the question alone made the model say nothing was decided)", () => {
  oldTask("Fence", dirs.workspace, [["user", "How tall should the cedar fence be?"], ["assistant", "Build the cedar fence 1.8 metres tall with posts every 2 metres."]]);
  const h = recall(dirs.workspace, "cedar fence tall", {}).hits.find((x) => x.where.includes("Fence"));
  assert.match(h.snippet, /How tall should the cedar fence be\?.*→ reply: Build the cedar fence 1\.8 metres tall/);
});
