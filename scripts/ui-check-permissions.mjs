// Real-browser check of permission modes (2026-11-15): the control next to Send shows the Settings default on a new
// task; a choice made before the first message carries into the task; "Allow everything in this task" on an
// approval card switches the live task to Auto-approve, so the next step is not asked and its row says "auto".
// Run: node scripts/ui-check-permissions.mjs (needs Chrome/Chromium).
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
const W = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "wm-ui-"));
process.env.WORKMATE_HOME = path.join(root, "home"); process.env.WORKMATE_BROWSER_USE = "0";
const ws = path.join(root, "ws"); fs.mkdirSync(ws);
const { stubModel, testConfig } = await import(`${W}/test/helpers.js`);
const { startServer } = await import(`${W}/src/server.js`);
const { BrowserSession } = await import(`${W}/src/browser.js`);
const stub = await stubModel((body) => {
  const last = body.messages.at(-1);
  const tools = body.messages.filter((m) => m.role === "tool").length;
  if (last.role === "user" && /two files/.test(last.content)) return { toolCalls: [{ name: "write_file", args: { path: "a.md", content: "a" } }] };
  if (last.role === "tool" && tools === 1) return { toolCalls: [{ name: "write_file", args: { path: "b.md", content: "b" } }] };
  if (last.role === "tool") return { content: "Wrote both." };
  return { content: "ok" };
});
const srv = await startServer({ workspace: ws, config: { ...testConfig(stub.apiBase), approvalMode: "auto_edit" }, port: 0, scheduler: false, mcp: false, channels: false });
const call = (p, init = {}) => fetch(new URL(p, srv.url), { ...init, headers: { "content-type": "application/json", "x-workmate-token": srv.token, ...(init.headers || {}) } });
const b = new BrowserSession({ headless: true, profileDir: path.join(root, "profile") });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (js, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await b.evaluate(js)) return true; await sleep(100); } throw new Error("timeout " + js); };
let ok = true;
const check = (name, got, want) => { const pass = JSON.stringify(got) === JSON.stringify(want); ok &&= pass; console.log(pass ? "ok  " : "FAIL", name, pass ? "" : JSON.stringify(got)); };
try {
  await b.navigate(srv.url);
  await until(`document.querySelector('#approval').value === 'auto_edit'`);
  check("a new task shows the Settings default", await b.evaluate(`document.querySelector('#approval').value`), "auto_edit");
  // Chosen before the first message: carried into the task when it is created.
  await b.evaluate(`const s = document.querySelector('#approval'); s.value = 'ask'; s.dispatchEvent(new Event('change'))`);
  await b.evaluate(`document.querySelector('#input').value = 'write two files'; document.querySelector('#send').click()`);
  await until(`!!document.querySelector('.card.approval')`);
  const sid = await b.evaluate(`state.session.id`);
  check("the choice made before the first message is the task's", (await (await call(`/api/sessions/${sid}`)).json()).approvalMode, "ask");
  check("the card offers Allow everything in this task", await b.evaluate(`!!document.querySelector('.card.approval [data-v=all]')`), true);
  await b.evaluate(`document.querySelector('.card.approval [data-v=all]').click()`);
  await until(`!!document.querySelector('.runsum')`);
  check("only the first step was asked", await b.evaluate(`document.querySelectorAll('.card.approval').length`), 1);
  check("the task is now on Auto-approve, and the control says so", [(await (await call(`/api/sessions/${sid}`)).json()).approvalMode, await b.evaluate(`document.querySelector('#approval').value`)], ["auto", "auto"]);
  check("the second step's row says the mode allowed it", await b.evaluate(`[...document.querySelectorAll('#log > .tool .tags')].map((t) => t.textContent.includes("permission mode"))`), [false, true]);
  check("both files were written", [fs.existsSync(path.join(ws, "a.md")), fs.existsSync(path.join(ws, "b.md"))], [true, true]);
} finally { await b.close(); await srv.close(); await stub.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
process.exit(ok ? 0 : 1);
