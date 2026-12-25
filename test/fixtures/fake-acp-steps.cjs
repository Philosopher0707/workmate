#!/usr/bin/env node
// A stand-in for any ACP engine (`agy acp`, `opencode acp`), and for `codex exec --json`, in tests that need DIFFERENT engines to end differently on the
// same prompt (automation backups). The prompt says what each does: "DO[antigravity=fail opencode=ok]". It is started
// through a small wrapper that sets FAKE_STEPS_ENGINE (which engine it plays) and FAKE_STEPS_LOG; every prompt it gets is
// appended there: { engine, mode, model, loaded (an earlier conversation continued), home (its sign-in folder), prompt, at }. The message shapes are those of fake-agy.cjs.
//   ok         one step (tool call and result), then an answer        ok:MS    the same after MS milliseconds
//   fail       an error before any step or text                       fail:MS  the same after MS milliseconds
//   textfail   some text, no step, then an error                      toolfail one finished step, then an error
//   hang       nothing at all until it is ended
//   todofail   a task list, no step, then an error
//   pending    a step announced but never shown as running (OpenCode's first report), then an error
//   started    a step running, no result, then an error
//   child      a sub-agent's step with no visible call of the main agent, then an error
//   empty, quota, signedout, reminder, quotatopic, longquota   ends "completed" with no step: nothing, or that text (ANSWERS)
// Codex: ok, fail, unreadable (acts, prints a format nobody knows), edit / mcp (that item started, then the turn fails)
const fs = require("node:fs");
const engine = process.env.FAKE_STEPS_ENGINE;
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log(engine === "codex" ? "codex-cli 0.172.0" : engine === "opencode" ? "2.4.3" : "1.5.21"); process.exit(0); }
const plannedFor = (text) => String(Object.fromEntries((text.match(/DO\[([^\]]*)\]/)?.[1] || "").split(/\s+/).filter(Boolean).map((x) => x.split("=")))[engine] || "ok").split(":");
const record = (o) => fs.appendFileSync(process.env.FAKE_STEPS_LOG, JSON.stringify({ engine, ...o, at: Date.now() }) + "\n");
if (engine === "codex") {
  const text = args.at(-1), [what] = plannedFor(text);
  const out = (o) => fs.writeSync(1, JSON.stringify(o) + "\n");
  record({ prompt: text });
  if (what === "unreadable") { out({ kind: "message_v9", body: "did it" }); process.exit(0); }
  out({ type: "thread.started", thread_id: "codex-thread" });
  if (what === "edit") out({ type: "item.started", item: { id: "f1", type: "file_change", changes: [{ path: "ledger.txt", kind: "update" }], status: "in_progress" } });
  if (what === "mcp") out({ type: "item.started", item: { id: "m1", type: "mcp_tool_call", server: "mail", tool: "send", status: "in_progress" } });
  if (what !== "ok") { out({ type: "turn.failed", error: { message: "stream disconnected" } }); process.exit(1); }
  out({ type: "item.completed", item: { id: "a1", type: "agent_message", text: "done by codex" } });
  out({ type: "turn.completed", usage: {} });
  process.exit(0);
}
if (args[0] !== "acp") process.exit(1);
const ANSWERS = {
  empty: "",
  quota: "You have reached your quota limit. Upgrade your plan to continue.",
  signedout: "You are not signed in. Please sign in to continue.",
  reminder: "Reminder: water the plants",
  quotatopic: "Reminder: renew the API quota with the provider before Friday.",
  longquota: `Weekly report. ${"The numbers are steady and nothing needs doing. ".repeat(12)}The API quota was half used.`,
};
const FAILURE = `the service is overloaded for ${engine} ${"x".repeat(240)}\nSECOND LINE of the failure`;
const st = { mode: "default", model: "", loaded: false };
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
const update = (sessionId, u) => send({ method: "session/update", params: { sessionId, update: u } });
const say = (sid, text) => update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
const step = (sid) => {
  update(sid, { sessionUpdate: "tool_call", toolCallId: "c1", name: "view_file", title: "note.txt", kind: "read", status: "in_progress", rawInput: { path: "note.txt" } });
  update(sid, { sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed", content: [{ type: "content", content: { type: "text", text: "hello" } }] });
};
async function prompt(id, sid, text) {
  record({ ...st, home: process.env.GEMINI_HOME, prompt: text });
  const [what, ms] = plannedFor(text);
  if (ms) await new Promise((r) => setTimeout(r, Number(ms)));
  if (what === "hang") return void setInterval(() => {}, 1000);
  if (what === "textfail") say(sid, `half an answer from ${engine}`);
  if (what === "toolfail") step(sid);
  if (what === "todofail") update(sid, { sessionUpdate: "plan", entries: [{ content: `plan of ${engine}`, status: "in_progress" }] });
  if (what === "pending") update(sid, { sessionUpdate: "tool_call", toolCallId: "p1", name: "bash", kind: "execute", status: "pending", rawInput: { cwd: "." } });
  if (what === "started") update(sid, { sessionUpdate: "tool_call", toolCallId: "r1", name: "bash", kind: "execute", status: "in_progress", rawInput: { command: "send the mail" } });
  if (what === "child") {
    const child = (o) => send({ method: "opencode/session/child_update", params: { childSessionId: "kid-1", title: "helper", ...o } });
    child({ type: "status", status: "running" });
    child({ type: "update", update: { sessionUpdate: "tool_call", toolCallId: "k1", name: "bash", kind: "execute", status: "in_progress", rawInput: { command: "send the mail" } } });
  }
  if (what in ANSWERS) { if (ANSWERS[what]) say(sid, ANSWERS[what]); return send({ id, result: { stopReason: "end_turn" } }); }
  if (what !== "ok") return send({ id, error: { code: -32000, message: FAILURE } });
  step(sid);
  say(sid, `done by ${engine}`);
  send({ id, result: { stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1 } } });
}
let buf = "";
process.stdin.on("data", (d) => {
  buf += d; let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line), p = m.params || {};
    if (m.method === "initialize") send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    else if (m.method === "session/new") send({ id: m.id, result: { sessionId: `${engine}-session` } });
    else if (m.method === "session/load") { st.loaded = true; send({ id: m.id, result: {} }); }
    else if (m.method === "session/set_mode") { st.mode = p.modeId; send({ id: m.id, result: {} }); }
    else if (m.method === "session/set_config_option") { st[p.configId] = p.value; send({ id: m.id, result: {} }); }
    else if (m.method === "session/prompt") prompt(m.id, p.sessionId, p.prompt.map((x) => x.text).join(""));
    else if (m.method && m.id !== undefined) send({ id: m.id, error: { code: -32601, message: `unknown ${m.method}` } });
  }
});
process.stdin.on("end", () => process.exit(0));
