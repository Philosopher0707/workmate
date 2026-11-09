// The daemon log, the Problems API, wake-aware scheduling and the one retry after a failed start.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tempDirs, stubModel, testConfig, waitUntil } from "./helpers.js";
import { logEvent, readProblems, pruneLogs, logDir } from "../src/log.js";
import { startServer } from "../src/server.js";
import { automationUpdate, loadAutomations } from "../src/automations.js";
import { getSession, listSessions } from "../src/sessions.js";

const dirs = tempDirs();
after(() => dirs.cleanup());

async function withServer(script, fn) {
  const stub = await stubModel(script);
  const srv = await startServer({ workspace: dirs.workspace, config: testConfig(stub.apiBase), port: 0, scheduler: false, mcp: false, channels: false });
  const call = (p, init = {}) => fetch(new URL(p, srv.url), { ...init, headers: { "content-type": "application/json", "x-workmate-token": srv.token, ...(init.headers || {}) } });
  try { return await fn({ srv, call, stub }); } finally { await srv.close(); await stub.close(); }
}

const due = (title) => {
  const a = automationUpdate({ mode: "create", title, prompt: `do ${title}`, scheduleType: "once", scheduledAt: "2099-01-01T00:00:00Z" }, dirs.workspace);
  const list = loadAutomations();
  list.find((x) => x.id === a.id).nextRunAt = new Date(Date.now() - 1000).toISOString();
  fs.writeFileSync(path.join(process.env.WORKMATE_HOME, "automations.json"), JSON.stringify(list));
  return a;
};

test("log: events are appended as JSON lines; Problems are the newest warnings and errors; old days are pruned", () => {
  logEvent("info", "x", { a: 1 });
  logEvent("error", "run_error", { message: "boom" });
  logEvent("warn", "model_retry", { message: "busy", long: "y".repeat(5000) });
  const p = readProblems();
  assert.deepEqual(p.slice(0, 2).map((e) => e.kind), ["model_retry", "run_error"]);
  assert.ok(p[0].long.length < 2100, "fields are clipped");
  const old = path.join(logDir(), "daemon-2000-01-01.jsonl");
  fs.writeFileSync(old, "{}\n");
  pruneLogs();
  assert.equal(fs.existsSync(old), false);
});

test("a model error is logged, offered by /api/problems, and kept on the session", async () => {
  await withServer([{ status: 401, body: '{"error":"bad key"}' }], async ({ call }) => {
    const s = await (await call("/api/sessions", { method: "POST" })).json();
    const res = await call(`/api/sessions/${s.id}/messages`, { method: "POST", body: JSON.stringify({ text: "hi", mode: "ask" }) });
    await res.text();
    const { problems } = await (await call("/api/problems")).json();
    assert.equal(problems[0].kind, "run_error");
    assert.match(problems[0].message, /Authentication failed/);
    assert.equal(problems[0].session, s.id);
    assert.match(getSession(s.id).lastError.message, /Authentication failed/);
  });
});

test("after the computer sleeps, due automations wait until it has been awake a minute", async () => {
  await withServer([{ content: "ran" }], async ({ srv }) => {
    const a = due("after-sleep");
    const t0 = Date.now();
    await srv.tick({ now: t0 });              // awake: nothing due yet at this instant? it is due: runs
    await waitUntil(() => loadAutomations().find((x) => x.id === a.id).lastRunAt);
    const b = due("woke-briefly");
    await srv.tick({ now: t0 + 10 * 60000 }); // ten minutes without a tick: the Mac was asleep
    assert.equal(loadAutomations().find((x) => x.id === b.id).lastRunAt ?? null, null, "not run during a brief wake");
    await srv.tick({ now: t0 + 10 * 60000 + 30000 });
    assert.equal(loadAutomations().find((x) => x.id === b.id).lastRunAt ?? null, null, "still settling after 30 s");
    await srv.tick({ now: t0 + 10 * 60000 + 61000 });
    await waitUntil(() => loadAutomations().find((x) => x.id === b.id).lastRunAt);
    assert.ok(readProblems({ limit: 200 }).length >= 0);
    const log = fs.readFileSync(path.join(logDir(), fs.readdirSync(logDir()).filter((f) => f.startsWith("daemon-")).sort().at(-1)), "utf8");
    assert.match(log, /"kind":"wake_detected"/);
    assert.match(log, /"kind":"automations_wait_for_wake"/);
  });
});

test("an automation that fails before doing anything gets one retry scheduled, and the failure is a Problem", async () => {
  await withServer([{ status: 401, body: "{}" }], async ({ srv, call }) => {
    const a = due("flaky-start");
    await srv.tick();
    const ran = loadAutomations().find((x) => x.id === a.id);
    assert.equal(ran.lastOutcome, "error");
    const { problems } = await (await call("/api/problems?limit=20")).json();
    assert.ok(problems.some((p) => p.kind === "automation_retry_scheduled" && p.automation === a.id));
    assert.ok(problems.some((p) => p.kind === "automation_end" && p.level === "error" && p.automation === a.id && /Authentication failed/.test(p.error)));
    assert.ok(listSessions().some((s) => s.title === "⏰ flaky-start"));
  });
});

test("the session audit finds what real sessions showed, and the daemon puts problems in Problems", async () => {
  const { auditSession } = await import("../src/audit.js");
  const kinds = (s) => auditSession({ id: "s", title: s.title || "t", messages: s.messages, lastError: s.lastError }).map((f) => f.kind);
  assert.deepEqual(kinds({ title: "⏰ watchdog", messages: [{ role: "user", content: "go" }] }), ["automation_did_nothing"]);
  const loop = [{ role: "user", content: "x" }];
  for (let i = 0; i < 3; i++) loop.push({ role: "assistant", content: "", tool_calls: [{ id: `c${i}`, type: "function", function: { name: "read_file", arguments: '{"path":"gone.txt"}' } }] }, { role: "tool", tool_call_id: `c${i}`, content: "Error: ENOENT" });
  loop.push({ role: "assistant", content: "", tool_calls: [{ id: "e", type: "function", function: { name: "write_file", arguments: "" } }] }, { role: "tool", tool_call_id: "e", content: "Invalid arguments: arguments.path is required" }, { role: "assistant", content: "done" });
  assert.deepEqual(kinds({ messages: loop }).sort(), ["invalid_tool_args", "repeated_failure"]);
  assert.deepEqual(kinds({ messages: [{ role: "user", content: "x" }], lastError: { message: "HTTP 400" } }), ["no_final_answer"]);

  await withServer([{ content: "x" }], async ({ srv, call }) => {
    const { createSession, saveSession } = await import("../src/sessions.js");
    const s = createSession(dirs.workspace, "⏰ nightly digest");
    saveSession(s);
    const r = srv.audit();
    assert.ok(r.findings.some((f) => f.kind === "automation_did_nothing" && f.session === s.id));
    const { problems } = await (await call("/api/problems?limit=50")).json();
    assert.ok(problems.some((p) => p.kind === "audit" && /automation_did_nothing/.test(p.finding)));
    assert.ok(fs.readdirSync(logDir()).some((f) => /^audit-\d{4}-\d{2}-\d{2}\.md$/.test(f)));
  });
});

test("a retired model is detected, explained, logged and shown as a banner until it is changed", async () => {
  const { checkModel } = await import("../src/llm.js");
  const { httpStub } = await import("./helpers.js");
  const models = { data: [{ id: "good/model", pricing: { prompt: "0", completion: "0" }, supported_parameters: ["tools"] }, { id: "paid/model", pricing: { prompt: "0.1", completion: "0.1" }, supported_parameters: ["tools"] }] };
  const site = await httpStub((req, res) => {
    if (req.url.endsWith("/models")) { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify(models)); }
    res.writeHead(404, { "content-type": "application/json" }); res.end('{"error":{"message":"gone/model is no longer available on OpenRouter: no provider serves this model anymore."}}');
  });
  try {
    const base = `${site.url}/v1`;
    assert.deepEqual(await checkModel({ apiBase: base, model: "good/model" }), { ok: true, checked: true });
    const bad = await checkModel({ apiBase: base, model: "gone/model" });
    assert.equal(bad.ok, false);
    assert.deepEqual(bad.suggestions, ["good/model"]);
    assert.equal((await checkModel({ apiBase: "http://127.0.0.1:9/v1", model: "x" })).checked, false, "an unreadable list claims nothing");

    const srv = await startServer({ workspace: dirs.workspace, config: { ...testConfig(base), model: "gone/model" }, port: 0, scheduler: false, mcp: false, channels: false });
    const call = (p, init = {}) => fetch(new URL(p, srv.url), { ...init, headers: { "content-type": "application/json", "x-workmate-token": srv.token } });
    try {
      await srv.checkModel();
      const st = await (await call("/api/state")).json();
      assert.equal(st.modelProblem.model, "gone/model");
      const { problems } = await (await call("/api/problems")).json();
      assert.ok(problems.some((p) => p.kind === "model_unavailable" && /good\/model/.test(p.message)));
      // A task gets the plain explanation, not a bare 404.
      const s = await (await call("/api/sessions", { method: "POST" })).json();
      const body = await (await call(`/api/sessions/${s.id}/messages`, { method: "POST", body: JSON.stringify({ text: "hi", mode: "ask" }) })).text();
      assert.match(body, /not available any more[\s\S]*Pick another model in Settings/);
    } finally { await srv.close(); }
  } finally { await site.close(); }
});
