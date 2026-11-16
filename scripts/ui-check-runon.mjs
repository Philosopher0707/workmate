// Real-browser check of "Run on": choosing OpenCode in a task that ran on Antigravity switches the task and the button,
// and a switch the server refuses leaves both (and says nothing about a switch). Run: node scripts/ui-check-runon.mjs
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
const W = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "wm-ui-"));
process.env.WORKMATE_HOME = path.join(root, "home"); process.env.WORKMATE_BROWSER_USE = "0";
const ws = path.join(root, "ws"); fs.mkdirSync(ws, { recursive: true });
const { stubModel, testConfig } = await import(`${W}/test/helpers.js`);
const { startServer } = await import(`${W}/src/server.js`);
const { BrowserSession } = await import(`${W}/src/browser.js`);
const { createSession, saveSession, getSession } = await import(`${W}/src/sessions.js`);
const stub = await stubModel([]);
const s = Object.assign(createSession(ws), { engine: "antigravity" });
s.messages.push({ role: "user", content: "hello" }, { role: "assistant", content: "hi" }); saveSession(s);
const srv = await startServer({ workspace: ws, config: testConfig(stub.apiBase), port: 0, scheduler: false, mcp: false, channels: false });
const b = new BrowserSession({ headless: true, profileDir: path.join(root, "profile") });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ok = true;
const check = (name, got, want) => { const pass = JSON.stringify(got) === JSON.stringify(want); ok &&= pass; console.log(pass ? "ok  " : "FAIL", name, pass ? "" : JSON.stringify(got)); };
try {
  await b.navigate(srv.url); await sleep(1800);
  await b.evaluate(`window.alert = (m) => { window.__alerts = [...(window.__alerts || []), m]; }`);
  await b.evaluate(`openSession(${JSON.stringify(s.id)})`); await sleep(1000);
  check("starts on Antigravity", await b.evaluate(`document.querySelector('#runOn .t').textContent.startsWith('Antigravity')`), true);
  await b.evaluate(`chooseRunOn("opencode", "opencode:system")`); await sleep(800);
  check("the button shows OpenCode", await b.evaluate(`document.querySelector('#runOn .t').textContent.startsWith('OpenCode')`), true);
  check("the task runs on OpenCode", [getSession(s.id).engine, getSession(s.id).account], ["opencode", "opencode:system"]);
  check("the switch is said once", await b.evaluate(`[...document.querySelectorAll('#log .sub')].filter((e) => /runs on OpenCode/.test(e.textContent)).length`), 1);
  await b.evaluate(`chooseRunOn("nope", "claude:system")`); await sleep(800);
  check("a refused switch keeps the button", await b.evaluate(`document.querySelector('#runOn .t').textContent.startsWith('OpenCode')`), true);
  check("…and the task, and says no switch", [getSession(s.id).engine, await b.evaluate(`[...document.querySelectorAll('#log .sub')].some((e) => /runs on nope/.test(e.textContent))`), await b.evaluate(`(window.__alerts || []).length`)], ["opencode", false, 1]);
} finally { await b.close(); await srv.close(); await stub.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
process.exit(ok ? 0 : 1);
