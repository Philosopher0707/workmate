// Real-browser check: the automations list names an automation's backup agents, says when the last run was done by one
// (with the reason), shows hostile text as text, and the "backups" link saves what is typed.
// Run: node scripts/ui-check-backups.mjs (needs Chrome/Chromium).
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
const W = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "wm-ui-"));
process.env.WORKMATE_HOME = path.join(root, "home"); process.env.WORKMATE_BROWSER_USE = "0";
const ws = path.join(root, "my-project"); fs.mkdirSync(ws);
const { stubModel, testConfig } = await import(`${W}/test/helpers.js`);
const { startServer } = await import(`${W}/src/server.js`);
const { automationUpdate, recordRun, loadAutomations } = await import(`${W}/src/automations.js`);
const { BrowserSession } = await import(`${W}/src/browser.js`);
const a = automationUpdate({ mode: "create", title: "Digest", prompt: "p", scheduleType: "recurring", rrule: "FREQ=DAILY;BYHOUR=9", engine: "antigravity", model: "gemini-helium", fallbacks: "opencode:opencode/deepseek-v4.1-flash-free, workmate" }, ws);
recordRun(a.id, new Date(), "completed", [], "done", false, { from: "antigravity:gemini-helium", to: "opencode:x", reason: 'quota "<img src=x onerror=window.__bad=1>', at: new Date().toISOString() });
const stub = await stubModel([{ content: "x" }]);
const srv = await startServer({ workspace: ws, config: testConfig(stub.apiBase), port: 0, scheduler: false, mcp: false, channels: false });
const b = new BrowserSession({ headless: true, profileDir: path.join(root, "profile") });
const until = async (js, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await b.evaluate(js)) return true; await new Promise((r) => setTimeout(r, 100)); } throw new Error("timeout " + js); };
let ok = true;
const check = (name, got, want) => { const pass = JSON.stringify(got) === JSON.stringify(want); ok &&= pass; console.log(pass ? "ok  " : "FAIL", name, pass ? "" : JSON.stringify(got)); };
try {
  await b.navigate(srv.url); await until(`!!document.querySelector('#autos [data-backups]')`);
  await b.evaluate(`document.querySelector('#autoLine').click()`);
  const text = await b.evaluate(`document.querySelector('#autos').textContent`); console.log("     " + text);
  check("the backups are named in order", /then OpenCode.*WorkMate/.test(text), true);
  check("a run done by a backup says so", /ran on a backup: OpenCode/.test(text), true);
  check("the reason is a tooltip, as text", await b.evaluate(`[[...document.querySelectorAll('#autos [title]')].some((e) => e.title.includes('quota "<img')), !!document.querySelector('#autos img'), window.__bad === undefined]`), [true, false, true]);
  if (process.env.SHOT) fs.writeFileSync(process.env.SHOT, Buffer.from((await b.screenshot()).split(",")[1], "base64"));
  const asked = await b.evaluate(`new Promise((done) => { window.prompt = (q, now) => { setTimeout(() => done(now), 1500); return 'workmate'; }; document.querySelector('#autos [data-backups]').click(); })`);
  check("the link offers what is set", asked, "opencode:opencode/deepseek-v4.1-flash-free, workmate");
  check("and saves what is typed", loadAutomations().find((x) => x.id === a.id).fallbacks, [{ engine: "workmate" }]);
} finally { await b.close(); await srv.close(); await stub.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
process.exit(ok ? 0 : 1);
