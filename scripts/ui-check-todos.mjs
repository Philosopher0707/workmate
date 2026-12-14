// Real-browser check (owner, 2026-12-14: "when the work is done I cannot close the task list"): the task list has a
// close button; closed, it stays closed after a reload of the same task, and comes back when the list changes.
// Run: node scripts/ui-check-todos.mjs (needs Chrome/Chromium).
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
const W = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "wm-ui-"));
process.env.WORKMATE_HOME = path.join(root, "home"); process.env.WORKMATE_BROWSER_USE = "0";
const ws = path.join(root, "ws"); fs.mkdirSync(ws);
const { stubModel, testConfig } = await import(`${W}/test/helpers.js`);
const { startServer } = await import(`${W}/src/server.js`);
const { BrowserSession } = await import(`${W}/src/browser.js`);
const todos = (s) => ({ toolCalls: [{ name: "todo_write", args: { todos: [{ content: "Read the files", status: "completed" }, { content: "Write the summary", status: s }] } }] });
const stub = await stubModel((body) => {
  const last = body.messages.at(-1); const n = body.messages.filter((m) => m.role === "tool").length;
  if (last.role === "user") return /again/.test(last.content) ? todos("in_progress") : todos("completed");
  return { content: n ? "Done." : "x" };
});
const srv = await startServer({ workspace: ws, config: testConfig(stub.apiBase), port: 0, scheduler: false, mcp: false, channels: false });
const b = new BrowserSession({ headless: true, profileDir: path.join(root, "profile") });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (js, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await b.evaluate(js)) return true; await sleep(100); } throw new Error("timeout " + js); };
let ok = true;
const check = (name, got, want) => { const pass = JSON.stringify(got) === JSON.stringify(want); ok &&= pass; console.log(pass ? "ok  " : "FAIL", name, pass ? "" : JSON.stringify(got)); };
const shown = () => b.evaluate(`getComputedStyle(document.querySelector('#todos')).display !== 'none'`);
const send = (t) => b.evaluate(`document.querySelector('#input').value = ${JSON.stringify(t)}; document.querySelector('#send').click()`);
const idle = `getComputedStyle(document.querySelector('#send')).display !== 'none' && /Done/.test(document.querySelector('#log').textContent)`;
try {
  await b.navigate(srv.url); await sleep(1000);
  await send("summarise the files");
  await until(idle);
  check("the finished task list is shown", [await shown(), await b.evaluate(`document.querySelector('#todos .todo-head strong').textContent`)], [true, "Task list 2/2"]);
  check("it has a close button with a name", await b.evaluate(`document.querySelector('#todos .todo-close')?.getAttribute('aria-label')`), "Close the task list");
  await b.evaluate(`document.querySelector('#todos .todo-close').click()`);
  check("the close button closes it", await shown(), false);
  const id = await b.evaluate(`state.session.id`);
  await b.navigate(srv.url); await sleep(800);
  await b.evaluate(`openSession(${JSON.stringify(id)})`); await sleep(800);
  check("it stays closed when the task is opened again", await shown(), false);
  await b.evaluate(`document.querySelector('#log').textContent = ''`);
  await send("do it again");
  await until(`getComputedStyle(document.querySelector('#todos')).display !== 'none'`);
  check("a changed list comes back", await b.evaluate(`document.querySelector('#todos .todo-head strong').textContent`), "Task list 1/2");
  check("collapsing still works (the head is its own button)", await b.evaluate(`(() => { document.querySelector('#todos .todo-head').click(); return document.querySelector('#todos').classList.contains('collapsed'); })()`), true);
  await b.evaluate(`document.querySelector('#todos .todo-head').click()`);
} finally { await b.close(); await srv.close(); await stub.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
process.exit(ok ? 0 : 1);
