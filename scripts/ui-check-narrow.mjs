// Real-browser check for UI upgrade slice 5 (design 2026-12-14): in a narrow window (390 and 700 px) the task
// sidebar is a drawer behind a menu button: hidden at first, opened by the button, closed by the scrim, Escape or
// choosing a task. Nothing scrolls sideways, the composer's controls stay inside the window, and the Activity panel
// still opens (the old rule that hid the sidebar hid it too). In a wide window there is no menu button.
// Run: node scripts/ui-check-narrow.mjs (needs Chrome/Chromium).
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
const W = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "wm-ui-"));
process.env.WORKMATE_HOME = path.join(root, "home"); process.env.WORKMATE_BROWSER_USE = "0";
const ws = path.join(root, "my-project"); fs.mkdirSync(ws);
const { stubModel, testConfig } = await import(`${W}/test/helpers.js`);
const { startServer } = await import(`${W}/src/server.js`);
const { createSession } = await import(`${W}/src/sessions.js`);
const { BrowserSession } = await import(`${W}/src/browser.js`);
createSession(ws, "First task"); createSession(ws, "Second task");
const stub = await stubModel([{ content: "x" }]);
const srv = await startServer({ workspace: ws, config: testConfig(stub.apiBase), port: 0, scheduler: false, mcp: false, channels: false });
const b = new BrowserSession({ headless: true, profileDir: path.join(root, "profile") });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (js, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await b.evaluate(js)) return true; await sleep(100); } throw new Error("timeout " + js); };
let ok = true;
const check = (name, got, want) => { const pass = JSON.stringify(got) === JSON.stringify(want); ok &&= pass; console.log(pass ? "ok  " : "FAIL", name, pass ? "" : JSON.stringify(got)); };
const size = async (width, height) => { await b.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false }); await sleep(300); };
const sideShown = () => b.evaluate(`(() => { const r = document.querySelector('#side').getBoundingClientRect(); return getComputedStyle(document.querySelector('#side')).visibility !== 'hidden' && r.right > 10; })()`);
try {
  await b.navigate(srv.url);
  await until(`document.querySelectorAll('#sessions .sess').length === 2`);
  await size(1280, 900);
  check("wide: no menu button, sidebar shown", [await b.evaluate(`getComputedStyle(document.querySelector('#menuBtn')).display`), await sideShown()], ["none", true]);
  for (const width of [390, 700]) {
    await size(width, 800);
    check(`${width}px: sidebar hidden, menu button shown`, [await sideShown(), await b.evaluate(`getComputedStyle(document.querySelector('#menuBtn')).display !== 'none'`)], [false, true]);
    check(`${width}px: nothing scrolls sideways`, await b.evaluate(`document.documentElement.scrollWidth <= window.innerWidth && document.body.scrollWidth <= window.innerWidth`), true);
    check(`${width}px: composer controls stay inside the window`, await b.evaluate(`['#modes', '.permchip', '#runOn', '#modelBtn', '#send'].every((s) => { const r = document.querySelector(s).getBoundingClientRect(); return r.left >= 0 && r.right <= window.innerWidth; })`), true);
    await b.evaluate(`document.querySelector('#menuBtn').click()`); await sleep(350);
    check(`${width}px: the menu button opens the drawer`, [await sideShown(), await b.evaluate(`document.querySelector('#menuBtn').getAttribute('aria-expanded')`), await b.evaluate(`!document.querySelector('#sideScrim').hidden`)], [true, "true", true]);
    await b.evaluate(`document.querySelector('#sideScrim').click()`); await sleep(350);
    check(`${width}px: the scrim closes it`, await sideShown(), false);
    await b.evaluate(`document.querySelector('#menuBtn').click()`); await sleep(350);
    await b.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`); await sleep(350);
    check(`${width}px: Escape closes it`, await sideShown(), false);
  }
  await b.evaluate(`document.querySelector('#menuBtn').click()`); await sleep(350);
  await b.evaluate(`[...document.querySelectorAll('#sessions .sess .t')].find((e) => e.textContent.includes('First task')).click()`);
  await sleep(500);
  check("choosing a task closes the drawer and opens the task", [await sideShown(), await b.evaluate(`state.session?.title`)], [false, "First task"]);
  await b.evaluate(`document.querySelector('#openActivity').click()`); await sleep(400);
  check("the Activity panel still opens in a narrow window", await b.evaluate(`(() => { const a = document.querySelector('#activity'); const r = a.getBoundingClientRect(); return a.classList.contains('open') && getComputedStyle(a).display !== 'none' && r.width > 100; })()`), true);
} finally { await b.close(); await srv.close(); await stub.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
process.exit(ok ? 0 : 1);
