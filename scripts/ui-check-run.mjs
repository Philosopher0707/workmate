// Real-browser check of the run view (knowledge/glass-box-design.md, acceptance 2-4): "Thinking" with turn and time
// during a slow model call; waiting for an approval; "Always allow" shown as a chip and taken back with ✕; tool rows
// say who allowed them; WorkMate's own messages (claim check) are WorkMate notes after a reload, never user bubbles.
// Run: node scripts/ui-check-run.mjs (needs Chrome/Chromium).
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
const W = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "wm-ui-"));
process.env.WORKMATE_HOME = path.join(root, "home"); process.env.WORKMATE_BROWSER_USE = "0";
const ws = path.join(root, "ws"); fs.mkdirSync(ws);
const { stubModel, testConfig } = await import(`${W}/test/helpers.js`);
const { startServer } = await import(`${W}/src/server.js`);
const { BrowserSession } = await import(`${W}/src/browser.js`);
let calls = 0;
const stub = await stubModel((body) => {
  calls++;
  const last = body.messages.at(-1);
  if (last.role === "user" && /write the note/.test(last.content)) return { content: "Writing it.", toolCalls: [{ name: "write_file", args: { path: "note.md", content: "hi" } }], delayMs: 2500 };
  if (last.role === "tool") return { content: "I also wrote `summary-missing.md`." };
  if (last.role === "user" && last.content.startsWith("[Automatic check")) return { content: "Correction: only note.md was written." };
  return { content: "ok" };
});
const srv = await startServer({ workspace: ws, config: testConfig(stub.apiBase), port: 0, scheduler: false, mcp: false, channels: false });
const call = (p, init = {}) => fetch(new URL(p, srv.url), { ...init, headers: { "content-type": "application/json", "x-workmate-token": srv.token, ...(init.headers || {}) } });
const b = new BrowserSession({ headless: true, profileDir: path.join(root, "profile") });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (js, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await b.evaluate(js)) return true; await sleep(100); } throw new Error("timeout " + js); };
let ok = true;
const check = (name, got, want) => { const pass = JSON.stringify(got) === JSON.stringify(want); ok &&= pass; console.log(pass ? "ok  " : "FAIL", name, pass ? "" : JSON.stringify(got)); };
try {
  await b.navigate(srv.url); for (let i = 0; i < 150 && !(await b.evaluate("typeof state !== 'undefined' && Boolean(state.st)")); i++) await new Promise((r) => setTimeout(r, 100)); // the page has its task list (a fixed wait failed on a busy Mac) await sleep(1200);
  await b.evaluate(`document.querySelector('#input').value = 'write the note'; document.querySelector('#send').click()`);
  await sleep(1300);
  check("during a slow model call the bar says Thinking, with the turn", await b.evaluate(`[document.querySelector('#runbar').classList.contains('on'), document.querySelector('#runbar .ph').textContent, /turn 1 of \\d+/.test(document.querySelector('#runbar .stats').textContent)]`), [true, "Thinking…", true]);
  await until(`!!document.querySelector('.card.approval')`);
  check("waiting for an approval is said plainly", await b.evaluate(`[document.querySelector('#runbar').classList.contains('wait'), document.querySelector('#runbar .ph').textContent]`), [true, "Waiting for you: allow write_file?"]);
  check("the pending step shows as running", await b.evaluate(`document.querySelector('#log > .tool .st').textContent + ' ' + document.querySelector('#log > .tool .what').textContent`), "◐ Wrote note.md");
  await b.evaluate(`document.querySelector('.card.approval [data-v=always]').click()`);
  await until(`!!document.querySelector('.runsum')`);
  check("the step says you approved it", await b.evaluate(`document.querySelector('#log > .tool .tags').textContent.includes('approved by you')`), true);
  check("always-allow is shown as a chip", await b.evaluate(`document.querySelector('#perms').textContent.includes('write_file')`), true);
  const sid = await b.evaluate(`state.session.id`);
  check("WorkMate's claim check shown live as its notice", await b.evaluate(`[...document.querySelectorAll('#log .sub')].some((x) => /summary-missing\\.md/.test(x.textContent))`), true);

  // Reload: history renders the same, and WorkMate's own message is a WorkMate note.
  await b.navigate(srv.url); for (let i = 0; i < 150 && !(await b.evaluate("typeof state !== 'undefined' && Boolean(state.st)")); i++) await new Promise((r) => setTimeout(r, 100)); // the page has its task list (a fixed wait failed on a busy Mac) await sleep(1200);
  await b.evaluate(`document.querySelector('#sessions .item[data-id]').click()`);
  await until(`!!document.querySelector('.runsum')`);
  check("history: no user bubble holds WorkMate's automatic check", await b.evaluate(`[...document.querySelectorAll('.msg.user')].map((x) => x.textContent)`), ["write the note"]);
  check("history: it is a WorkMate note naming the file", await b.evaluate(`[...document.querySelectorAll('.wmnote')].map((x) => /WorkMate checked the answer/.test(x.textContent) && /summary-missing\\.md/.test(x.textContent))`), [true]);
  check("history: the step keeps who allowed it and its result", await b.evaluate(`[document.querySelector('#log > .tool .st').textContent, document.querySelector('#log > .tool .tags').textContent.includes('approved by you')]`), ["✓", true]);
  check("history: the run's end line", await b.evaluate(`/^✓ Finished in [\\d.]+ s· 3 model calls· 1 step· 2 notes/.test(document.querySelector('.runsum').textContent)`), true);
  check("history: the chip is still there", await b.evaluate(`document.querySelector('#perms').textContent.includes('write_file')`), true);
  await b.evaluate(`document.querySelector('#perms [data-revoke="write_file"]').click()`);
  await until(`getComputedStyle(document.querySelector('#perms')).display === 'none'`);
  check("✕ takes it back for the task itself", (await (await call(`/api/sessions/${sid}`)).json()).allowedTools, []);
  void calls;
} finally { await b.close(); await srv.close(); await stub.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
process.exit(ok ? 0 : 1);
