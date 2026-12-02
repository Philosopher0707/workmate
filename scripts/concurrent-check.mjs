#!/usr/bin/env node
// Live check through the owner's RUNNING app (WorkMate's tools mounted, as real tasks run): several tasks on different
// engines and models start at the same moment, each in Plan mode with "Reply with exactly PONG<n><random>". A row is OK
// when the task completed, its answer has its own word and no other task's word, and it reports the model it really ran
// on. The tasks are deleted afterwards. (Owner, 2026-12-02: two sessions at once on different models must both work.)
// Usage: node scripts/concurrent-check.mjs claude:sonnet claude:haiku antigravity:gemini-4-hydrogen@low codex:gpt-6-luna workmate:
// It uses the engines' own accounts (Claude/Codex usage); it never picks a paid model by itself.
import { execSync } from "node:child_process";
const pid = execSync("pgrep -f 'workmate.js serve' | head -1").toString().trim();
const port = execSync(`lsof -Pan -p ${pid} -iTCP -sTCP:LISTEN | awk 'NR>1{print $9}' | head -1`).toString().trim().split(":").pop();
const base = `http://127.0.0.1:${port}`;
const page = await (await fetch(base)).text();
const TOKEN = /const TOKEN = "([^"]+)"/.exec(page)[1];
const H = { "x-workmate-token": TOKEN, "content-type": "application/json" };
const cases = process.argv.slice(2).map((c) => { const [engine, rest] = c.split(":"); const [model, effort = ""] = (rest || "").split("@"); return { engine, model, effort }; });
const run = async ({ engine, model, effort }, i) => {
  const s = await (await fetch(`${base}/api/sessions`, { method: "POST", headers: H, body: JSON.stringify({ title: `concurrency check ${i}` }) })).json();
  const id = s.id || s.session?.id;
  await fetch(`${base}/api/sessions/${id}`, { method: "PATCH", headers: H, body: JSON.stringify({ engine, modelChoice: { engine, model, effort } }) });
  const word = `PONG${i}${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
  const t0 = Date.now();
  const r = await fetch(`${base}/api/sessions/${id}/messages`, { method: "POST", headers: H, body: JSON.stringify({ text: `Reply with exactly ${word} and nothing else.`, mode: "plan" }) });
  const body = await r.text();
  const ev = body.split("\n").filter((l) => l.startsWith("data: ")).map((l) => { try { return JSON.parse(l.slice(6)); } catch { return null; } }).filter(Boolean);
  const text = ev.filter((e) => e.type === "text").map((e) => e.delta || "").join("");
  const models = [...new Set(ev.filter((e) => e.type === "diagnostic" && e.kind === "engine_model").map((e) => e.model))];
  const errors = ev.filter((e) => e.type === "error").map((e) => e.message.slice(0, 160));
  const done = ev.find((e) => e.type === "done")?.reason;
  const st = await (await fetch(`${base}/api/sessions/${id}`, { headers: H })).json();
  await fetch(`${base}/api/sessions/${id}`, { method: "DELETE", headers: H });
  return { i, engine, model: model || "(default)", effort, start: t0, secs: (Date.now() - t0) / 1000, done, ownWord: text.includes(word), otherWords: (text.match(/PONG\d[A-Z0-9]{4}/g) || []).filter((w) => w !== word), reported: models.join(",") || st.engineModel?.model || "-", errors };
};
const t = Date.now();
if (!cases.length) { console.error("usage: node scripts/concurrent-check.mjs engine:model[@effort] ..."); process.exit(2); }
const rows = await Promise.all(cases.map(run));
for (const r of rows) console.log(`${r.done === "completed" && r.ownWord && !r.otherWords.length ? "OK  " : "FAIL"} #${r.i} ${r.engine}:${r.model}${r.effort ? "@" + r.effort : ""} started +${r.start - t}ms ${r.secs}s ran-on=${r.reported} ${r.otherWords.length ? "LEAK " + r.otherWords : ""} ${r.errors.join(" | ")}`);
process.exitCode = rows.every((r) => r.done === "completed" && r.ownWord && !r.otherWords.length) ? 0 : 1;
