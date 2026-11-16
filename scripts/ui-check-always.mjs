// Real-browser check of "Always allow … in this task" (2026-11-16): the chip shows the key the daemon stored (an engine's
// claude:Bash reads "Claude Code · Bash"), its ✕ takes it back on the daemon too, and a step asked every time (bash
// outside the sandbox) offers no "Always". Run: node scripts/ui-check-always.mjs (needs Chrome/Chromium).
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
  if (last.role === "user") return { toolCalls: [{ name: "bash", args: { command: "echo hi", unsandboxed: true } }] };
  return { content: "ok" };
});
const srv = await startServer({ workspace: ws, config: { ...testConfig(stub.apiBase), claudeBin: path.join(W, "test", "fixtures", "fake-claude.cjs") }, port: 0, scheduler: false, mcp: false, channels: false });
const call = (p, init = {}) => fetch(new URL(p, srv.url), { ...init, headers: { "content-type": "application/json", "x-workmate-token": srv.token, ...(init.headers || {}) } });
const b = new BrowserSession({ headless: true, profileDir: path.join(root, "profile") });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (js, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await b.evaluate(js)) return true; await sleep(100); } throw new Error("timeout " + js); };
let ok = true;
const check = (name, got, want) => { const pass = JSON.stringify(got) === JSON.stringify(want); ok &&= pass; console.log(pass ? "ok  " : "FAIL", name, pass ? "" : JSON.stringify(got)); };
try {
  await b.navigate(srv.url); await sleep(1500);
  // WorkMate's own step outside the sandbox: asked every time, so no "Always".
  await b.evaluate(`document.querySelector('#input').value = 'run it'; document.querySelector('#send').click()`);
  await until(`!!document.querySelector('.card.approval')`);
  check("no Always for a step asked every time", await b.evaluate(`!!document.querySelector('.card.approval [data-v=always]')`), false);
  await b.evaluate(`document.querySelector('.card.approval [data-v="1"]').click()`);
  await until(`!state.busy`);
  // A Claude Code task: its Bash question, answered Always.
  const sid = await b.evaluate(`state.session.id`);
  await call(`/api/sessions/${sid}`, { method: "PATCH", body: JSON.stringify({ engine: "claude" }) });
  await b.evaluate(`state.session.engine = 'claude'; document.querySelector('#input').value = 'BASH please'; document.querySelector('#send').click()`);
  await until(`[...document.querySelectorAll('.card.approval')].some((c) => c.querySelector('[data-v=always]'))`);
  await b.evaluate(`[...document.querySelectorAll('.card.approval')].at(-1).querySelector('[data-v=always]').click()`);
  await until(`!!document.querySelector('#perms .pchip')`);
  // Read at once, before the task reloads from the daemon: the page's own copy must already hold the daemon's key.
  check("the chip holds the daemon's key at once", await b.evaluate(`document.querySelector('#perms [data-revoke]').dataset.revoke`), "claude:Bash");
  check("the chip reads as people read it", await b.evaluate(`document.querySelector('#perms .pchip').firstChild.textContent`), "Claude Code · Bash");
  await until(`!state.busy`);
  check("the daemon stored the same key", (await (await call(`/api/sessions/${sid}`)).json()).allowedTools, ["claude:Bash"]);
  await b.evaluate(`document.querySelector('#perms [data-revoke]').click()`); await sleep(700);
  check("✕ takes it back on the daemon", (await (await call(`/api/sessions/${sid}`)).json()).allowedTools, []);
} finally { await b.close(); await srv.close(); await stub.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
process.exit(ok ? 0 : 1);
