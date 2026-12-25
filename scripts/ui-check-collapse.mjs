// Real-browser check: in a wide window the task sidebar can be put away and brought back (button, ⌘B/Ctrl+B), the
// conversation takes its room, the choice survives a new server on another port (the desktop app gets one at every
// start), a waiting task shows as a dot while the list is hidden, and the narrow window's drawer is not affected.
// Run: node scripts/ui-check-collapse.mjs (needs Chrome/Chromium).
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
const serve = () => startServer({ workspace: ws, config: testConfig(stub.apiBase), port: 0, scheduler: false, mcp: false, channels: false });
let srv = await serve(), srv2 = null;
const b = new BrowserSession({ headless: true, profileDir: path.join(root, "profile") });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (js, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await b.evaluate(js)) return true; await sleep(100); } throw new Error("timeout " + js); };
let ok = true;
const check = (name, got, want) => { const pass = JSON.stringify(got) === JSON.stringify(want); ok &&= pass; console.log(pass ? "ok  " : "FAIL", name, pass ? "" : JSON.stringify(got)); };
const size = async (width) => { await b.send("Emulation.setDeviceMetricsOverride", { width, height: 850, deviceScaleFactor: 1, mobile: false }); await sleep(300); };
const load = async (url) => { await b.navigate(url); await until(`document.querySelectorAll('#sessions .sess').length === 2`); };
const click = async (sel) => { await b.evaluate(`document.querySelector('${sel}').click()`); await sleep(350); };
const shown = (sel) => b.evaluate(`(() => { const e = document.querySelector('${sel}'), r = e.getBoundingClientRect(), c = getComputedStyle(e); return c.display !== 'none' && c.visibility !== 'hidden' && r.width > 0 && r.right > 10; })()`);
const view = async () => [await shown("#side"), await shown("#menuBtn"), await shown("#newTaskTop"), await b.evaluate(`Math.round(document.querySelector('main').getBoundingClientRect().left)`)];
const mac = process.platform === "darwin";
const key = async (mods) => { for (const type of ["rawKeyDown", "keyUp"]) await b.send("Input.dispatchKeyEvent", { type, key: "b", code: "KeyB", windowsVirtualKeyCode: 66, modifiers: mods }); await sleep(350); };
const OPEN = [true, false, false, 272], AWAY = [false, true, true, 0];
try {
  await load(srv.url); await size(1280);
  check("open at first", await view(), OPEN);
  const bar = await b.evaluate(`document.querySelector('#topbar').offsetHeight`);
  await b.evaluate(`document.querySelector('#sideHide').focus()`); await click("#sideHide");
  check("the top bar keeps its height", await b.evaluate(`document.querySelector('#topbar').offsetHeight`), bar);
  check("the button puts the sidebar away and the conversation takes its room", await view(), AWAY);
  check("focus moves to the button that brings it back", await b.evaluate(`document.activeElement.id`), "menuBtn");
  check("nothing scrolls sideways", await b.evaluate(`document.documentElement.scrollWidth <= innerWidth && document.body.scrollLeft === 0`), true);
  await click("#newTaskTop");
  check("New task works while it is away", [await b.evaluate(`document.activeElement.id`), (await view())[0]], ["input", false]);
  await b.evaluate(`state.st.waiting = [state.st.sessions[0].id]; renderSessions()`);
  check("a task that needs you shows on the button", await b.evaluate(`[document.querySelector('#menuBtn').classList.contains('attn'), document.querySelector('#menuBtn').getAttribute('aria-label')]`), [true, "Show sidebar, 1 task needs you"]);
  await b.evaluate(`state.st.waiting = []; renderSessions()`);
  check("and goes when nothing waits", await b.evaluate(`document.querySelector('#menuBtn').classList.contains('attn')`), false);
  await load(srv.url);
  check("still away after a reload", await view(), AWAY);
  srv2 = await serve();
  check("the second server has another port", new URL(srv2.url).port !== new URL(srv.url).port, true);
  await load(srv2.url);
  check("still away on another port (app restart)", await view(), AWAY);
  await b.evaluate(`document.querySelector('#menuBtn').focus()`); await click("#menuBtn");
  check("the button brings it back", [await view(), await b.evaluate(`document.activeElement.id`)], [OPEN, "sideHide"]);
  await b.evaluate(`document.querySelector('#input').focus()`);
  await key(mac ? 4 : 2); check("the shortcut puts it away; typing keeps its place", [(await view())[0], await b.evaluate(`document.activeElement.id`)], [false, "input"]);
  await key(mac ? 4 : 2); check("and brings it back", (await view())[0], true);
  await key(0); check("a plain b only types", [(await view())[0]], [true]);
  await click("#sideHide"); await size(600);
  check("narrow: the drawer starts closed", await shown("#side"), false);
  await click("#menuBtn"); check("narrow: the drawer opens although the sidebar is away in a wide window", await shown("#side"), true);
  await click("#sideHide"); check("narrow: the button inside closes the drawer", [await shown("#side"), await b.evaluate(`document.querySelector('#sideScrim').hidden`)], [false, true]);
  await click("#menuBtn"); await size(1280);
  check("widening closes the drawer and keeps the choice", [await view(), await b.evaluate(`document.querySelector('#sideScrim').hidden`)], [AWAY, true]);
} finally { await b.close(); await srv.close(); await srv2?.close(); await stub.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
process.exit(ok ? 0 : 1);
