// Real-browser check: typing "/" shows the slash commands, picking one fills the box, /help answers in the log,
// and the style setting exists. Run: node scripts/ui-check-commands.mjs (needs Chrome/Chromium).
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
const W = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "wm-ui-"));
process.env.WORKMATE_HOME = path.join(root, "home"); process.env.WORKMATE_BROWSER_USE = "0";
const ws = path.join(root, "ws"); fs.mkdirSync(ws);
const { stubModel, testConfig } = await import(`${W}/test/helpers.js`);
const { startServer } = await import(`${W}/src/server.js`);
const { BrowserSession } = await import(`${W}/src/browser.js`);
const stub = await stubModel([{ content: "x" }]);
const srv = await startServer({ workspace: ws, config: testConfig(stub.apiBase), port: 0, scheduler: false, mcp: false, channels: false });
const b = new BrowserSession({ headless: true, profileDir: path.join(root, "profile") });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ok = true;
const check = (name, got, want) => { const pass = JSON.stringify(got) === JSON.stringify(want); ok &&= pass; console.log(pass ? "ok  " : "FAIL", name, pass ? "" : JSON.stringify(got)); };
try {
  await b.navigate(srv.url); for (let i = 0; i < 150 && !(await b.evaluate("typeof state !== 'undefined' && Boolean(state.st)")); i++) await new Promise((r) => setTimeout(r, 100)); // the page has its task list (a fixed wait failed on a busy Mac) await sleep(1500);
  await b.evaluate(`(() => { const i = document.querySelector('#input'); i.value = '/co'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  check("hint lists /compact", await b.evaluate(`[...document.querySelectorAll('#cmdhint [data-cmd]')].map(e => e.dataset.cmd)`), ["compact"]);
  await b.evaluate(`document.querySelector('#cmdhint [data-cmd]').click()`);
  check("click fills the box", await b.evaluate(`document.querySelector('#input').value`), "/compact ");
  await b.evaluate(`(() => { const i = document.querySelector('#input'); i.value = '/help'; document.querySelector('#send').click(); })()`); await sleep(1500);
  check("/help answered in the log", /\/style[\s\S]*\/security-review/.test(await b.evaluate(`document.querySelector('#log').innerText`)), true);
  check("style setting present", await b.evaluate(`[...document.querySelectorAll('select[name=outputStyle] option')].map(o => o.value)`), ["default", "concise", "proactive", "explanatory", "learning"]);
  check("model never called", stub.requests.length, 0);
} finally { await b.close(); await srv.close(); await stub.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
process.exit(ok ? 0 : 1);
