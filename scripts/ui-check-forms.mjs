// Real-browser check of ask_form: the agent asks for a form, the page shows typed fields, a required field blocks Send,
// and the filled answers reach the model as typed JSON. Run: node scripts/ui-check-forms.mjs (needs Chrome/Chromium).
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
const W = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "wm-ui-"));
process.env.WORKMATE_HOME = path.join(root, "home"); process.env.WORKMATE_BROWSER_USE = "0";
const ws = path.join(root, "ws"); fs.mkdirSync(ws);
const { stubModel, testConfig } = await import(`${W}/test/helpers.js`);
const { startServer } = await import(`${W}/src/server.js`);
const { BrowserSession } = await import(`${W}/src/browser.js`);
const fields = [{ name: "city", label: "City", type: "text", required: true }, { name: "guests", label: "Guests", type: "number" }, { name: "slot", label: "Time", type: "choice", options: ["noon", "evening"], required: true }, { name: "extras", label: "Extras", type: "multi", options: ["wine", "cake"] }];
const stub = await stubModel([{ toolCalls: [{ name: "ask_form", args: { title: "Party details", fields } }] }, { content: "booked" }]);
const srv = await startServer({ workspace: ws, config: testConfig(stub.apiBase), port: 0, scheduler: false, mcp: false, channels: false });
const b = new BrowserSession({ headless: true, profileDir: path.join(root, "profile") });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (js, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await b.evaluate(js)) return true; await sleep(100); } throw new Error("timeout " + js); };
let ok = true;
const check = (name, got, want) => { const pass = JSON.stringify(got) === JSON.stringify(want); ok &&= pass; console.log(pass ? "ok  " : "FAIL", name, pass ? "" : JSON.stringify(got)); };
try {
  await b.navigate(srv.url); await sleep(1500);
  await b.evaluate(`document.querySelector('#input').value = 'plan the party'; document.querySelector('#send').click()`);
  await until(`!!document.querySelector('.card.question [data-send]')`);
  check("labels", await b.evaluate(`[...document.querySelectorAll('.card.question label.small')].map(l => l.textContent)`), ["City *", "Guests", "Time *", "Extras"]);
  await b.evaluate(`document.querySelector('.card.question [data-send]').click()`);
  check("required blocks send", await b.evaluate(`document.querySelector('.card.question .err').textContent`), "Needed: City");
  check("model not answered yet", stub.requests.length, 1);
  await b.evaluate(`(() => { const q = (s) => document.querySelector('.card.question ' + s); q('input[type=text]').value = 'Lyon'; q('input[type=number]').value = '12'; q('select').value = 'evening'; q('[data-multi][value=cake]').checked = true; q('[data-send]').click(); })()`);
  await until(`document.querySelector('#log').innerText.includes('booked')`);
  const seen = stub.requests[1].body.messages.at(-1).content;
  check("typed answers reached the model", /"city": "Lyon"[\s\S]*"guests": 12[\s\S]*"slot": "evening"[\s\S]*"extras": \[\s*"cake"\s*\]/.test(seen), true);
} finally { await b.close(); await srv.close(); await stub.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
process.exit(ok ? 0 : 1);
