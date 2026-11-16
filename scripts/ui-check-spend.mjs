// Real-browser check of spend limits in Settings: the usage view shows today's runs and costs (names shown as text, not
// HTML), and the two limits save. Run: node scripts/ui-check-spend.mjs (needs Chrome/Chromium).
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
const W = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "wm-ui-"));
process.env.WORKMATE_HOME = path.join(root, "home"); process.env.WORKMATE_BROWSER_USE = "0";
const ws = path.join(root, "ws"); fs.mkdirSync(ws, { recursive: true });
const { stubModel, testConfig } = await import(`${W}/test/helpers.js`);
const { startServer } = await import(`${W}/src/server.js`);
const { BrowserSession } = await import(`${W}/src/browser.js`);
const { recordUsage } = await import(`${W}/src/usage.js`);
recordUsage({ engine: "workmate", input: 1200, output: 300, cost: 0.25, models: { "<img src=x onerror=alert(1)>": { input: 1200, output: 300, cost: 0.25 } }, automation: "a1" });
const stub = await stubModel([{ content: "x" }]);
const srv = await startServer({ workspace: ws, config: testConfig(stub.apiBase), port: 0, scheduler: false, mcp: false, channels: false });
const b = new BrowserSession({ headless: true, profileDir: path.join(root, "profile") });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ok = true;
const check = (name, got, want) => { const pass = JSON.stringify(got) === JSON.stringify(want); ok &&= pass; console.log(pass ? "ok  " : "FAIL", name, pass ? "" : JSON.stringify(got)); };
try {
  await b.navigate(srv.url); await sleep(1800);
  await b.evaluate(`openSettings()`); await sleep(900);
  const text = await b.evaluate(`document.querySelector('#usageView').textContent`);
  check("today's line", /^Today: 1 runs, 2k tokens, \$0\.25/.test(text), true);
  check("automation listed", /Automations: a1 1 runs \$0\.25/.test(text), true);
  check("a model name is text, not HTML", [text.includes("<img src=x"), await b.evaluate(`document.querySelectorAll('#usageView img').length`)], [true, 0]);
  await b.evaluate(`const f = document.querySelector('#settingsForm'); f.spendTaskUsd.value = '1.5'; f.spendDayUsd.value = '0'; document.querySelector('#settingsForm button[value=ok]').click()`); await sleep(900);
  const s = await (await fetch(new URL("/api/settings", srv.url), { headers: { "x-workmate-token": srv.token } })).json();
  check("limits saved", [s.spendTaskUsd, s.spendDayUsd], ["1.5", "0"]);
} finally { await b.close(); await srv.close(); await stub.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
process.exit(ok ? 0 : 1);
