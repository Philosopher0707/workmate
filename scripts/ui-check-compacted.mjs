// Real-browser check of a summarized task: after compaction the page still shows every prompt the user typed (from the
// archived originals), and the summary where it was written (run lines: test/wb2.test.js). Run: node scripts/ui-check-compacted.mjs
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
const W = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "wm-ui-"));
process.env.WORKMATE_HOME = path.join(root, "home"); process.env.WORKMATE_BROWSER_USE = "0";
const ws = path.join(root, "ws"); fs.mkdirSync(ws, { recursive: true });
const { stubModel, testConfig } = await import(`${W}/test/helpers.js`);
const { startServer } = await import(`${W}/src/server.js`);
const { BrowserSession } = await import(`${W}/src/browser.js`);
const { runTurn } = await import(`${W}/src/agent.js`);
const { createSession, getSession } = await import(`${W}/src/sessions.js`);
const SUMMARY = "GOAL: test.\nDONE: questions answered.\nDECISIONS: none.\nSTATE: idle.\nFACTS: none.";
const stub = await stubModel([...Array.from({ length: 5 }, (_, i) => ({ content: `answer ${i + 1} ` + "x".repeat(3000) })), { content: SUMMARY }, { content: "answer 6" }]);
const config = testConfig(stub.apiBase);
const s = createSession(ws);
for (const text of ["question 1", "question 2", "question 3", "question 4", "question 5", "/compact", "question 6"]) await runTurn({ session: s, text, mode: "agent", config, emit: () => {}, approve: async () => true });
const srv = await startServer({ workspace: ws, config, port: 0, scheduler: false, mcp: false, channels: false });
const b = new BrowserSession({ headless: true, profileDir: path.join(root, "profile") });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ok = true;
const check = (name, got, want) => { const pass = JSON.stringify(got) === JSON.stringify(want); ok &&= pass; console.log(pass ? "ok  " : "FAIL", name, pass ? "" : JSON.stringify(got)); };
try {
  check("the model's copy lost the old prompts", getSession(s.id).messages.some((m) => m.content === "question 1"), false);
  await b.navigate(srv.url); await sleep(1800);
  await b.evaluate(`openSession(${JSON.stringify(s.id)})`); await sleep(1200);
  const prompts = await b.evaluate(`[...document.querySelectorAll('#log .msg.user')].map((e) => e.textContent.trim())`);
  check("every prompt is shown, in order", prompts, ["question 1", "question 2", "question 3", "question 4", "question 5", "/compact", "question 6"]);
  check("the summary is shown once", await b.evaluate(`document.querySelectorAll('#log .wmnote').length`), 1);
  check("no 'Understood' reply", await b.evaluate(`document.querySelector('#log').textContent.includes('Understood. I will continue')`), false);
} finally { await b.close(); await srv.close(); await stub.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
process.exit(ok ? 0 : 1);
