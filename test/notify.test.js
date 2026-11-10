// Notifications: automation alerts quote the run's FAIL lines, reach open pages and Telegram; morning brief.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tempDirs, stubModel, testConfig, httpStub, waitUntil } from "./helpers.js";
import { startServer } from "../src/server.js";
import { automationUpdate, loadAutomations, recordRun } from "../src/automations.js";
import { automationMessage, failLines, morningBrief, briefDue, markBriefSent } from "../src/notify.js";
import { logEvent } from "../src/log.js";
import { saveChannelConfig } from "../src/channels.js";

const dirs = tempDirs();
after(() => dirs.cleanup());
const WATCHDOG = "PASS harness — 4/4 (latest-report.json, 21:31Z)\nFAIL health — no server listening on 3001 or 3000 (api/health, 22:14Z)\nPASS report — ok\ngaps: health";

test("an automation message quotes the run's FAIL lines; quiet runs stay quiet unless asked", () => {
  assert.deepEqual(failLines(WATCHDOG), ["FAIL health — no server listening on 3001 or 3000 (api/health, 22:14Z)"]);
  assert.deepEqual(failLines("- **FAIL** ingest — rss2json 429"), ["- FAIL ingest — rss2json 429"]);
  const a = { title: "Watchdog" };
  const m = automationMessage(a, { outcome: "completed", answer: WATCHDOG });
  assert.equal(m.title, "⚠ Watchdog");
  assert.match(m.body, /^FAIL health — no server listening/);
  assert.equal(automationMessage(a, { outcome: "completed", answer: "PASS all\nall green" }), null);
  assert.match(automationMessage({ ...a, notify: "always" }, { outcome: "completed", answer: "PASS all\nall green" }).title, /^✓ Watchdog/);
  assert.equal(automationMessage({ ...a, notify: "never" }, { outcome: "error", didNothing: true }), null);
  assert.match(automationMessage(a, { outcome: "error", didNothing: true, error: "HTTP 404 model gone\nmore" }).body, /^Did nothing: HTTP 404 model gone$/);
  assert.match(automationMessage(a, { outcome: "timeout", answer: "" }).body, /time limit/);
});

test("a failing automation run notifies open pages and the Telegram chats that have alerts on", async () => {
  const tgSent = [];
  const tg = await httpStub(async (req, res) => {
    const method = req.url.split("/").pop();
    let b = ""; for await (const c of req) b += c;
    const ok = (result) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true, result })); };
    if (method === "getMe") return ok({ id: 1, username: "wm_bot" });
    if (method === "getUpdates") return setTimeout(() => ok([]), 200);
    if (method === "sendMessage") { tgSent.push(JSON.parse(b)); return ok({ message_id: 1 }); }
    ok(true);
  });
  process.env.WORKMATE_TELEGRAM_API = tg.url;
  saveChannelConfig({ telegram: { enabled: true, token: "1:x", allowedChatIds: ["77"], notify: true } });
  const stub = await stubModel([{ content: WATCHDOG }]);
  const srv = await startServer({ workspace: dirs.workspace, config: testConfig(stub.apiBase), port: 0, scheduler: false, mcp: false, channels: true });
  const call = (p, init = {}) => fetch(new URL(p, srv.url), { ...init, headers: { "content-type": "application/json", "x-workmate-token": srv.token } });
  try {
    const live = await call("/api/live");
    const reader = live.body.getReader();
    const got = [];
    (async () => { const dec = new TextDecoder(); let buf = ""; for (;;) { const { value, done } = await reader.read(); if (done) return; buf += dec.decode(value); let i; while ((i = buf.indexOf("\n\n")) >= 0) { const blk = buf.slice(0, i); buf = buf.slice(i + 2); if (blk.startsWith("data: ")) got.push(JSON.parse(blk.slice(6))); } } })();
    const a = automationUpdate({ mode: "create", title: "Watchdog", prompt: "check", scheduleType: "once", scheduledAt: "2099-01-01T00:00:00Z" }, dirs.workspace);
    await call(`/api/automations/${a.id}/run`, { method: "POST" });
    await waitUntil(() => got.find((e) => e.type === "notify"));
    const n = got.find((e) => e.type === "notify");
    assert.equal(n.title, "⚠ Watchdog");
    assert.match(n.body, /FAIL health — no server listening/);
    assert.ok(n.sessionId);
    await waitUntil(() => tgSent.some((m) => m.chat_id === "77" || m.chat_id === 77));
    assert.match(tgSent.find((m) => String(m.chat_id) === "77").text, /⚠ Watchdog\nFAIL health/);
    assert.match(loadAutomations().find((x) => x.id === a.id).lastSummary, /FAIL health/);
    await reader.cancel();
  } finally { await srv.close(); await stub.close(); await tg.close(); delete process.env.WORKMATE_TELEGRAM_API; saveChannelConfig({ telegram: { enabled: false } }); }
});

test("the morning brief sums up the last 24 hours without a model, once a day at its time", () => {
  const a = automationUpdate({ mode: "create", title: "Nightly digest", prompt: "p", scheduleType: "recurring", rrule: "FREQ=DAILY;BYHOUR=9" }, dirs.workspace);
  recordRun(a.id, new Date(), "completed", [], "PASS a\nFAIL ingest — rss2json 429");
  logEvent("warn", "automation_end", { automation: a.id, outcome: "completed", problems: 0, fails: 1 });
  logEvent("info", "automation_end", { automation: a.id, outcome: "completed", problems: 0 });
  logEvent("warn", "model_switch", { from: "gone/m", to: "good/m", reason: "retired" });
  const b = morningBrief();
  assert.match(b.title, /morning brief/);
  assert.match(b.body, /Nightly digest: 1 of 2 runs had problems — last: FAIL ingest — rss2json 429/);
  assert.match(b.body, /Model switched 1 time\(s\), e\.g\. gone\/m → good\/m \(retired\)/);
  const nine = new Date(); nine.setHours(9, 30, 0, 0);
  assert.equal(briefDue("09:30", new Date(nine.getTime() - 60000)), false, "not before its time");
  assert.equal(briefDue("09:30", nine), true);
  markBriefSent(nine);
  assert.equal(briefDue("09:30", new Date(nine.getTime() + 3600000)), false, "once a day");
  assert.equal(briefDue("", nine), false);
});

test("a standing failure is announced on runs 1, 3 and 10, quiet between, and its recovery once", async () => {
  const { automationMessage } = await import("../src/notify.js");
  const a = { title: "watchdog", notify: "failures" };
  const bad = (streak) => automationMessage(a, { outcome: "completed", answer: "FAIL harness — stale report", streak, prev: streak - 1 });
  assert.match(bad(1).body, /stale report/);
  assert.equal(bad(2), null);
  assert.match(bad(3).body, /^Still failing: 3 runs in a row/);
  assert.equal(bad(4), null);
  assert.ok(bad(10));
  assert.equal(bad(11), null);
  const ok = automationMessage(a, { outcome: "completed", answer: "all PASS", streak: 0, prev: 5 });
  assert.match(ok.body, /Recovered after 5 failing runs/);
  assert.equal(automationMessage(a, { outcome: "completed", answer: "all PASS", streak: 0, prev: 0 }), null, "healthy and was healthy: silent");
  assert.ok(automationMessage({ ...a, notify: "always" }, { outcome: "completed", answer: "FAIL x", streak: 2, prev: 1 }), "'always' still reports every run");
});
