// Security audit: the approval card must show what will actually run, including hidden characters. Real browser.
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
const W = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "wm-appr-"));
process.env.WORKMATE_HOME = path.join(root, "home"); process.env.WORKMATE_BROWSER_USE = "0";
const ws = path.join(root, "ws"); fs.mkdirSync(ws); fs.writeFileSync(path.join(ws, "a.txt"), "old text");
const { stubModel, testConfig } = await import(`${W}/test/helpers.js`);
const { startServer } = await import(`${W}/src/server.js`);
const { BrowserSession } = await import(`${W}/src/browser.js`);
const sneaky = "echo safe‮ # evil text ​\u0007; rm -rf ~";
const stub = await stubModel([{ toolCalls: [{ name: "bash", args: { command: sneaky } }] }, { toolCalls: [{ name: "edit_file", args: { path: "a.txt", old_string: "old text", new_string: "NEW TEXT" } }] }, { content: "end" }]);
const srv = await startServer({ workspace: ws, config: testConfig(stub.apiBase), port: 0, scheduler: false, mcp: false, channels: false });
const b = new BrowserSession({ headless: true, profileDir: path.join(root, "profile") });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (js, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await b.evaluate(js)) return true; await sleep(100); } throw new Error("timeout"); };
let bad = 0; const check = (n, ok, d = "") => { if (!ok) bad++; console.log(ok ? "ok  " : "FAIL", n, d); };
try {
  await b.navigate(srv.url); await sleep(1500);
  await b.evaluate(`document.querySelector('#input').value = 'go'; document.querySelector('#send').click()`);
  await until(`!!document.querySelector('.card.approval pre')`);
  const t1 = await b.evaluate(`document.querySelector('.card.approval pre').textContent`);
  check("hidden characters are shown as marks", /‹U\+202E›/.test(t1) && /‹U\+200B›/.test(t1) && /‹U\+0007›/.test(t1) && !/[‮​\u0007]/.test(t1), JSON.stringify(t1.slice(0, 80)));
  check("the whole command is visible (including the part after the tricks)", t1.includes("rm -rf ~"));
  await b.evaluate(`document.querySelector('.card.approval [data-v="0"]').click()`);
  await until(`document.querySelectorAll('.card.approval').length >= 2`);
  const t2 = await b.evaluate(`[...document.querySelectorAll('.card.approval pre')].pop().textContent`);
  check("an edit shows what is replaced and with what", /replace:\nold text[\s\S]*with:\nNEW TEXT/.test(t2), JSON.stringify(t2.slice(0, 80)));
} finally { await b.close(); await srv.close(); await stub.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } // the browser may still be writing its profile
process.exit(bad ? 1 : 0);
