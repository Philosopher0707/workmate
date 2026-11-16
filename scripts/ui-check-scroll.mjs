// Real-browser check of chat scrolling: the log follows new output only while the reader is at the bottom,
// reading older messages is never yanked away, a "Latest" button brings the reader back, and sending
// a message or opening a task always lands on the newest line. Run: node scripts/ui-check-scroll.mjs
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
const W = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "wm-ui-"));
process.env.WORKMATE_HOME = path.join(root, "home"); process.env.WORKMATE_BROWSER_USE = "0";
const ws = path.join(root, "ws"); fs.mkdirSync(ws);
const { stubModel, testConfig } = await import(`${W}/test/helpers.js`);
const { startServer } = await import(`${W}/src/server.js`);
const { BrowserSession } = await import(`${W}/src/browser.js`);
const stub = await stubModel([{ content: "done" }]);
const srv = await startServer({ workspace: ws, config: testConfig(stub.apiBase), port: 0, scheduler: false, mcp: false, channels: false });
const b = new BrowserSession({ headless: true, profileDir: path.join(root, "profile") });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ok = true;
const check = (name, got, want) => { const pass = JSON.stringify(got) === JSON.stringify(want); ok &&= pass; console.log(pass ? "ok  " : "FAIL", name, pass ? "" : JSON.stringify(got)); };
const gap = `(() => { const l = document.querySelector('#log'); return Math.round(l.scrollHeight - l.scrollTop - l.clientHeight); })()`;
const jumpShown = `(() => { const j = document.querySelector('#jump'); return !!j && getComputedStyle(j).display !== 'none'; })()`;
try {
  await b.navigate(srv.url); await sleep(1500);
  await b.evaluate(`document.querySelector('#log').innerHTML = ''; for (let i = 0; i < 80; i++) add('message ' + i + '<br><br><br>', 'msg assistant')`);
  await sleep(200);
  check("a long log starts at the bottom", await b.evaluate(gap) <= 2, true);
  check("no Latest button at the bottom", await b.evaluate(jumpShown), false);

  await b.evaluate(`document.querySelector('#log').scrollTop = 0; document.querySelector('#log').dispatchEvent(new Event('scroll'))`);
  await sleep(100);
  await b.evaluate(`add('streamed while reading old text', 'msg assistant')`);
  await sleep(100);
  check("reading old text is not yanked to the bottom", await b.evaluate(`document.querySelector('#log').scrollTop`), 0);
  check("Latest button shows while scrolled up", await b.evaluate(jumpShown), true);

  await b.evaluate(`document.querySelector('#jump').click()`); await sleep(200);
  check("Latest button returns to the newest line", await b.evaluate(gap) <= 2, true);
  check("Latest button hides again", await b.evaluate(jumpShown), false);

  await b.evaluate(`add('follows when at the bottom', 'msg assistant')`); await sleep(100);
  check("follows new output at the bottom", await b.evaluate(gap) <= 2, true);

  await b.evaluate(`document.querySelector('#log').scrollTop = 0; document.querySelector('#log').dispatchEvent(new Event('scroll'))`); await sleep(100);
  await b.evaluate(`document.querySelector('#input').value = 'hello'; document.querySelector('#send').click()`);
  await sleep(1500);
  check("sending a message lands on the newest line", await b.evaluate(gap) <= 2, true);
} finally { await b.close(); await srv.close(); await stub.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
process.exit(ok ? 0 : 1);
