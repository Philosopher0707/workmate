// Real-browser check of memory review: files are listed (old ones marked), the editor saves, an over-long note is flagged,
// delete moves the file to .trash. Run: node scripts/ui-check-memory.mjs (needs Chrome/Chromium).
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
const W = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "wm-ui-"));
process.env.WORKMATE_HOME = path.join(root, "home"); process.env.WORKMATE_BROWSER_USE = "0";
const ws = path.join(root, "ws"); fs.mkdirSync(path.join(ws, ".workmate", "memory"), { recursive: true });
fs.writeFileSync(path.join(ws, ".workmate", "memory", "MEMORY.md"), "long ".repeat(2000));
fs.writeFileSync(path.join(ws, ".workmate", "memory", "2020-01-01.md"), "# old day\n");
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
  await b.navigate(srv.url); await sleep(1800);
  check("list", await b.evaluate(`[...document.querySelectorAll('#memory .item')].map(e => e.textContent.trim())`), ["project · MEMORY.md", "project · 2020-01-01.md (older)"]);
  check("the over-long file carries the warning icon", await b.evaluate(`[...document.querySelectorAll('#memory .item')].map(e => !!e.querySelector('use[href="#i-alert"]'))`), [true, false]);
  await b.evaluate(`document.querySelector('#memory [data-mem-name="MEMORY.md"]').click()`); await sleep(600);
  check("over-limit note", /Only the first 8000 reach every prompt: the rest is cut off/.test(await b.evaluate(`document.querySelector('#memNote').textContent`)), true);
  await b.evaluate(`document.querySelector('#memEditBtn').click(); document.querySelector('#memEdit').value = 'Short and sharp.'; document.querySelector('#memSave').click()`); await sleep(800);
  check("saved on disk", fs.readFileSync(path.join(ws, ".workmate", "memory", "MEMORY.md"), "utf8"), "Short and sharp.\n");
  check("note no longer flagged", await b.evaluate(`document.querySelector('#memNote').className`), "small");
  await b.evaluate(`window.confirm = () => true; document.querySelector('#memDialog').close(); document.querySelector('#memory [data-mem-name="2020-01-01.md"]').click()`); await sleep(500);
  await b.evaluate(`document.querySelector('#memTrash').click()`); await sleep(800);
  check("moved to trash", [fs.existsSync(path.join(ws, ".workmate", "memory", "2020-01-01.md")), fs.readdirSync(path.join(ws, ".workmate", "memory", ".trash")).length], [false, 1]);
} finally { await b.close(); await srv.close(); await stub.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
process.exit(ok ? 0 : 1);
