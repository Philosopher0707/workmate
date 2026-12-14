// Real-browser check for UI upgrade slice 2 (design 2026-12-14): the composer's controls sit on one row at a normal
// window width; the line under it says what each mode and permission will do, in words; Plan tints the composer;
// every control can be reached with the keyboard in reading order; Send turns into Stop in the same place while a
// task runs. Run: node scripts/ui-check-composer.mjs (needs Chrome/Chromium).
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
const W = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "wm-ui-"));
process.env.WORKMATE_HOME = path.join(root, "home"); process.env.WORKMATE_BROWSER_USE = "0";
const ws = path.join(root, "my-project"); fs.mkdirSync(ws);
const { stubModel, testConfig } = await import(`${W}/test/helpers.js`);
const { startServer } = await import(`${W}/src/server.js`);
const { BrowserSession } = await import(`${W}/src/browser.js`);
const stub = await stubModel(() => ({ content: "done", delayMs: 2500 }));
const srv = await startServer({ workspace: ws, config: testConfig(stub.apiBase), port: 0, scheduler: false, mcp: false, channels: false });
const b = new BrowserSession({ headless: true, profileDir: path.join(root, "profile") });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (js, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await b.evaluate(js)) return true; await sleep(100); } throw new Error("timeout " + js); };
let ok = true;
const check = (name, got, want) => { const pass = JSON.stringify(got) === JSON.stringify(want); ok &&= pass; console.log(pass ? "ok  " : "FAIL", name, pass ? "" : JSON.stringify(got)); };
const hint = () => b.evaluate(`document.querySelector('#modehint').textContent`);
try {
  await b.navigate(srv.url);
  await until(`document.querySelector('#scope').textContent.trim() === 'my-project'`);
  const width = await b.evaluate(`window.innerWidth`);
  // Real-length labels (the owner's app shows these), not the short ones of the test config.
  await b.evaluate(`document.querySelector('#runOn .t').textContent = 'WorkMate · Settings key'; document.querySelector('#modelBtn .t').textContent = 'openai/gpt-4o-mini'`);
  // One row: every control's vertical middle within a few pixels of the mode switch's.
  const rows = await b.evaluate(`(() => { const mid = (s) => { const r = document.querySelector(s).getBoundingClientRect(); return Math.round(r.top + r.height / 2); };
    const m = mid('#modes'); return ['.permchip', '#runOn', '#modelBtn', '#send'].map((s) => Math.abs(mid(s) - m) <= 4); })()`);
  check(`controls on one row at ${width}px`, rows, [true, true, true, true]);
  const h1 = await hint();
  check("Agent hint names the folder and says it asks", /^\s*my-project\s*Agent can read and change files in this folder, and asks before each change/.test(await b.evaluate(`document.querySelector('.modehint').textContent`)), true);
  check("the input says how to send", await b.evaluate(`document.querySelector('#input').placeholder`), "Describe a task… (Enter to send, Shift+Enter for a new line)");
  check("hint fits on one line", await b.evaluate(`(() => { const e = document.querySelector('.modehint'); return e.getBoundingClientRect().height < 24; })()`), true);
  await b.evaluate(`document.querySelector('#modes [data-mode="plan"]').click()`);
  check("Plan hint says nothing changes", /Plan reads and proposes a plan; nothing changes until you run it/.test(await hint()), true);
  check("Plan tints the composer", await b.evaluate(`document.querySelector('.composer').classList.contains('mode-plan')`), true);
  check("Plan button is pressed", await b.evaluate(`document.querySelector('#modes [data-mode="plan"]').getAttribute('aria-pressed')`), "true");
  await b.evaluate(`document.querySelector('#modes [data-mode="ask"]').click()`);
  check("Ask hint says it changes nothing", /Ask only talks and reads; it changes nothing/.test(await hint()), true);
  check("leaving Plan removes the tint", await b.evaluate(`document.querySelector('.composer').classList.contains('mode-plan')`), false);
  await b.evaluate(`document.querySelector('#modes [data-mode="agent"]').click()`);
  await b.evaluate(`(() => { const s = document.querySelector('#approval'); s.value = 'auto_edit'; s.dispatchEvent(new Event('change')); })()`);
  await until(`/edits files and runs sandboxed commands/.test(document.querySelector('#modehint').textContent)`);
  check("permission chip shows the mode", await b.evaluate(`document.querySelector('.permchip').className`), "permchip m-auto_edit");
  await b.evaluate(`(() => { const s = document.querySelector('#approval'); s.value = 'ask'; s.dispatchEvent(new Event('change')); })()`);
  await until(`/asks before each change/.test(document.querySelector('#modehint').textContent)`);
  // Keyboard: each control is focusable, and the order follows the row from left to right.
  const order = await b.evaluate(`(() => { const sel = ['#input', '#modes [data-mode="agent"]', '#modes [data-mode="plan"]', '#modes [data-mode="ask"]', '#approval', '#runOn', '#modelBtn', '#send'];
    const els = sel.map((s) => document.querySelector(s)); const all = [...document.querySelectorAll('button, select, textarea, input, a[href], [tabindex]')].filter((e) => e.tabIndex >= 0);
    const idx = els.map((e) => all.indexOf(e)); return { focusable: idx.every((i) => i >= 0), ordered: idx.every((v, i) => i === 0 || v > idx[i - 1]) }; })()`);
  check("every composer control is reachable by keyboard, left to right", order, { focusable: true, ordered: true });
  check("Send has an accessible name", await b.evaluate(`document.querySelector('#send').getAttribute('aria-label')`), "Send");
  const sendBox = await b.evaluate(`(() => { const r = document.querySelector('#send').getBoundingClientRect(); return [Math.round(r.left), Math.round(r.top)]; })()`);
  await b.evaluate(`document.querySelector('#input').value = 'hold on'; document.querySelector('#send').click()`);
  await until(`getComputedStyle(document.querySelector('#stop')).display !== 'none'`);
  const stopBox = await b.evaluate(`(() => { const r = document.querySelector('#stop').getBoundingClientRect(); return [Math.round(r.left), Math.round(r.top)]; })()`);
  check("while running, Stop shows where Send was and Send is hidden", [stopBox, await b.evaluate(`getComputedStyle(document.querySelector('#send')).display`)], [sendBox, "none"]);
  await until(`getComputedStyle(document.querySelector('#send')).display !== 'none'`, 20000);
  check("after the run, Send is back and Stop is gone", await b.evaluate(`getComputedStyle(document.querySelector('#stop')).display`), "none");
} finally { await b.close(); await srv.close(); await stub.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
process.exit(ok ? 0 : 1);
