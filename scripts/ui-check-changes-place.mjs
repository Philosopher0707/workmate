// Real-browser check: when a task is opened again, each run's "Changed files" card sits in that run (above its run
// line), not all of them piled up at the end of the chat. Run: node scripts/ui-check-changes-place.mjs
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
const W = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "wm-ui-"));
process.env.WORKMATE_HOME = path.join(root, "home"); process.env.WORKMATE_BROWSER_USE = "0";
const ws = path.join(root, "ws"); fs.mkdirSync(ws, { recursive: true });
const { stubModel, testConfig } = await import(`${W}/test/helpers.js`);
const { startServer } = await import(`${W}/src/server.js`);
const { BrowserSession } = await import(`${W}/src/browser.js`);
const { createSession, saveSession, getSession } = await import(`${W}/src/sessions.js`);
const stub = await stubModel([
  { toolCalls: [{ name: "write_file", args: { path: "a.txt", content: "one\n" } }] }, { content: "wrote a" },
  { toolCalls: [{ name: "write_file", args: { path: "b.txt", content: "two\n" } }] }, { content: "wrote b" },
  { content: "just talking" },
]);
const config = testConfig(stub.apiBase);
const s = Object.assign(createSession(ws), { approvalMode: "auto_edit" }); saveSession(s);
const srv = await startServer({ workspace: ws, config, port: 0, scheduler: false, mcp: false, channels: false });
const b = new BrowserSession({ headless: true, profileDir: path.join(root, "profile") });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ok = true;
const check = (name, got, want) => { const pass = JSON.stringify(got) === JSON.stringify(want); ok &&= pass; console.log(pass ? "ok  " : "FAIL", name, pass ? "" : JSON.stringify(got)); };
try {
  for (const text of ["make a", "make b", "and now?"]) {
    const r = await fetch(new URL(`/api/sessions/${s.id}/messages`, srv.url), { method: "POST", headers: { "x-workmate-token": srv.token, "content-type": "application/json" }, body: JSON.stringify({ text, mode: "agent" }) });
    await r.text(); // the run's event stream, read to its end
  }
  await b.navigate(srv.url); await sleep(1800);
  await b.evaluate(`openSession(${JSON.stringify(s.id)})`); await sleep(1500);
  // The chat in order, one letter per row: U(ser), C(hanges card) with its files, S(ummary line).
  const order = await b.evaluate(`[...document.querySelectorAll('#log > *')].map((e) => e.matches('.msg.user') ? 'U:' + e.textContent.trim() : e.matches('.card.changes') ? 'C:' + [...e.querySelectorAll('.frow .p')].map((p) => p.textContent).join(',') : e.matches('.runsum') ? 'S' : null).filter(Boolean)`);
  check("each changes card sits in its own run, above its run line", order, ["U:make a", "C:a.txt", "S", "U:make b", "C:b.txt", "S", "U:and now?", "S"]);
  // A long task's journal keeps only its newest 3000 entries: the first two runs' entries are gone. The change records
  // still name their prompts, so the cards stay in their turns (they piled up at the end before, 2026-11-17).
  const saved = getSession(s.id); saved.activity = saved.activity.filter((x, i, all) => i >= all.findLastIndex((y) => y.k === "run")); saved.activityDropped = 40; saveSession(saved);
  await b.evaluate(`openSession(${JSON.stringify(s.id)})`); await sleep(1500);
  const order2 = await b.evaluate(`[...document.querySelectorAll('#log > *')].map((e) => e.matches('.msg.user') ? 'U:' + e.textContent.trim() : e.matches('.card.changes') ? 'C:' + [...e.querySelectorAll('.frow .p')].map((p) => p.textContent).join(',') : e.matches('.runsum') ? 'S' : null).filter(Boolean)`);
  check("…also when the journal no longer has those runs", order2, ["U:make a", "C:a.txt", "U:make b", "C:b.txt", "U:and now?", "S"]);
} finally { await b.close(); await srv.close(); await stub.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
process.exit(ok ? 0 : 1);
