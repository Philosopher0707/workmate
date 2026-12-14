// Real-browser check: a task from another folder shows a folder tag, one from this folder does not, and the composer
// names the folder files are written in. Run: node scripts/ui-check-folder-tag.mjs (needs Chrome/Chromium).
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
const W = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "wm-ui-"));
process.env.WORKMATE_HOME = path.join(root, "home"); process.env.WORKMATE_BROWSER_USE = "0";
const ws = path.join(root, "chosen-folder"); const other = path.join(root, "old-folder"); fs.mkdirSync(ws); fs.mkdirSync(other);
const { stubModel, testConfig } = await import(`${W}/test/helpers.js`);
const { startServer } = await import(`${W}/src/server.js`);
const { createSession } = await import(`${W}/src/sessions.js`);
const { BrowserSession } = await import(`${W}/src/browser.js`);
createSession(ws, "Here task"); createSession(other, "Elsewhere task");
const stub = await stubModel([{ content: "x" }]);
const srv = await startServer({ workspace: ws, config: testConfig(stub.apiBase), port: 0, scheduler: false, mcp: false, channels: false });
const b = new BrowserSession({ headless: true, profileDir: path.join(root, "profile") });
let ok = true;
const check = (name, got, want) => { const pass = JSON.stringify(got) === JSON.stringify(want); ok &&= pass; console.log(pass ? "ok  " : "FAIL", name, pass ? "" : JSON.stringify(got)); };
try {
  await b.navigate(srv.url); await new Promise((r) => setTimeout(r, 1500));
  check("tags", await b.evaluate(`[...document.querySelectorAll('#sessions .sess')].map(e => e.querySelector('.t').textContent.trim()).sort()`), ["Elsewhere taskold-folder", "Here task"]);
  check("scope badge", await b.evaluate(`document.querySelector('#scope').textContent.trim()`), "chosen-folder");
  check("scope badge has the folder icon", await b.evaluate(`!!document.querySelector('#scope svg.ico use[href="#i-folder"]')`), true);
  check("scope title", (await b.evaluate(`document.querySelector('#scope').title`)).endsWith("chosen-folder"), true);
} finally { await b.close(); await srv.close(); await stub.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
process.exit(ok ? 0 : 1);
