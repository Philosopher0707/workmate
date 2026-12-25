// Real-browser check of the task menu with real mouse and keyboard input (needs Chrome/Chromium).
// Run: node scripts/ui-check-task-menu.mjs  — every line should say visible / true and show the expected list.
// Real mouse: hover a task, click its ⋯, check the menu is actually visible and clickable, use each item.
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
const W = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "wm-ui-"));
process.env.WORKMATE_HOME = path.join(root, "home"); process.env.WORKMATE_BROWSER_USE = "0";
const ws = path.join(root, "ws"); fs.mkdirSync(ws);
const { stubModel, testConfig } = await import(`${W}/test/helpers.js`);
const { startServer } = await import(`${W}/src/server.js`);
const { createSession, getSession } = await import(`${W}/src/sessions.js`);
const { BrowserSession } = await import(`${W}/src/browser.js`);
const ids = [];
for (const t of ["Alpha task", "Beta task", "Gamma task"]) { ids.push(createSession(ws, t).id); await new Promise((r) => setTimeout(r, 15)); }
const stub = await stubModel([{ content: "x" }]);
const srv = await startServer({ workspace: ws, config: testConfig(stub.apiBase), port: 0, scheduler: false, mcp: false, channels: false });
const b = new BrowserSession({ headless: true, profileDir: path.join(root, "profile") });
const ev = (js) => b.evaluate(js);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const move = (x, y) => b.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
const click = async (x, y) => { await move(x, y); for (const type of ["mousePressed", "mouseReleased"]) await b.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 }); };
const rect = async (sel) => JSON.parse(await ev(`JSON.stringify(document.querySelector(${JSON.stringify(sel)})?.getBoundingClientRect() || null)`));
const list = () => ev("[...document.querySelectorAll('#sessions .sess')].map(e => (e.querySelector('input') ? '[EDIT]' : e.querySelector('.t').textContent)).join(' | ')");
// What is actually under the pointer at the centre of a menu item (null if it is hidden or covered).
const hit = async (act) => ev(`(() => { const b = document.querySelector('.menu [data-act=${act}]'); if (!b) return 'no menu'; const r = b.getBoundingClientRect(); const el = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return el === b ? 'visible' : 'hidden (under the pointer: ' + (el ? el.className || el.tagName : 'nothing') + ')'; })()`);
const openMenu = async (id) => {
  const row = await rect(`[data-id="${id}"]`);
  await move(row.x + 30, row.y + row.height / 2); await sleep(100);
  const dots = await rect(`[data-menu="${id}"]`);
  await click(dots.x + dots.width / 2, dots.y + dots.height / 2); await sleep(200);
};
try {
  await b.navigate(srv.url); for (let i = 0; i < 150 && !(await b.evaluate("typeof state !== 'undefined' && Boolean(state.st)")); i++) await new Promise((r) => setTimeout(r, 100)); // the page has its task list (a fixed wait failed on a busy Mac) await sleep(1500);
  await openMenu(ids[1]);
  console.log("menu 'Pin to top':", await hit("pin"));
  const pin = await rect(".menu [data-act=pin]");
  if (pin) { await click(pin.x + pin.width / 2, pin.y + pin.height / 2); await sleep(700); }
  console.log("after clicking Pin:", await list(), "| Beta pinned on disk:", Boolean(getSession(ids[1]).pinned));
  await openMenu(ids[0]);
  console.log("menu 'Rename':", await hit("rename"));
  const ren = await rect(".menu [data-act=rename]");
  if (ren) { await click(ren.x + ren.width / 2, ren.y + ren.height / 2); await sleep(300); }
  await b.send("Input.insertText", { text: "Alpha renamed" });
  await b.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
  await b.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await sleep(700);
  console.log("after Rename + typing + Enter:", await list());
  // Delete through the menu, then Undo on the bar, all with the mouse.
  await openMenu(ids[2]);
  console.log("menu 'Delete':", await hit("delete"));
  const del = await rect(".menu [data-act=delete]");
  await click(del.x + del.width / 2, del.y + del.height / 2); await sleep(700);
  console.log("after Delete:", await list());
  const undo = await rect("#toastUndo");
  await click(undo.x + undo.width / 2, undo.y + undo.height / 2); await sleep(700);
  console.log("after Undo:", await list());
  // Escape and an outside click close the menu.
  await openMenu(ids[1]);
  await b.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await sleep(150);
  console.log("Escape closes:", !(await ev("!!document.querySelector('.menu')")));
  await openMenu(ids[1]); await click(700, 400); await sleep(150);
  console.log("outside click closes:", !(await ev("!!document.querySelector('.menu')")));
} finally { await b.close(); await srv.close(); await stub.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
