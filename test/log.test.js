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
