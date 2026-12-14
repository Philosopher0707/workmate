// Real-browser check for UI upgrade slice 3 (design 2026-12-14): the sidebar holds tasks grouped by what they need
// (Needs you, Running, Pinned, Today, Earlier) and three lines at the bottom: automations, the workspace button and
// a health line. Skills, connectors, channels, memory, automations and problems live in the Workspace sheet, which
// each line opens on its own tab, and a skill can still be switched off there.
// Run: node scripts/ui-check-sidebar.mjs (needs Chrome/Chromium).
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
const W = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "wm-ui-"));
process.env.WORKMATE_HOME = path.join(root, "home"); process.env.WORKMATE_BROWSER_USE = "0";
const ws = path.join(root, "my-project"); fs.mkdirSync(ws);
const { stubModel, testConfig } = await import(`${W}/test/helpers.js`);
const { startServer } = await import(`${W}/src/server.js`);
const { createSession, updateSessionMeta } = await import(`${W}/src/sessions.js`);
const { BrowserSession } = await import(`${W}/src/browser.js`);
const old = createSession(ws, "Old task"); const pinned = createSession(ws, "Pinned task"); createSession(ws, "Fresh task");
updateSessionMeta(pinned.id, { pinned: true });
const week = new Date(Date.now() - 7 * 86400e3);
for (const f of fs.readdirSync(path.join(root, "home", "sessions"))) if (f.startsWith(old.id)) fs.utimesSync(path.join(root, "home", "sessions", f), week, week);
const stub = await stubModel([{ content: "x" }]);
const srv = await startServer({ workspace: ws, config: testConfig(stub.apiBase), port: 0, scheduler: false, mcp: false, channels: false });
const b = new BrowserSession({ headless: true, profileDir: path.join(root, "profile") });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (js, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await b.evaluate(js)) return true; await sleep(100); } throw new Error("timeout " + js); };
let ok = true;
const check = (name, got, want) => { const pass = JSON.stringify(got) === JSON.stringify(want); ok &&= pass; console.log(pass ? "ok  " : "FAIL", name, pass ? "" : JSON.stringify(got)); };
try {
  await b.navigate(srv.url);
  await until(`document.querySelectorAll('#sessions .sess').length === 3`);
  check("tasks are grouped by state", await b.evaluate(`[...document.querySelectorAll('#sessions .grp, #sessions .sess')].map((e) => e.classList.contains('grp') ? '#' + e.textContent : e.querySelector('.t').textContent.trim())`),
    ["#Pinned", "Pinned task", "#Today", "Fresh task", "#Earlier", "Old task"]);
  check("the sidebar no longer lists skills or connectors", await b.evaluate(`!!document.querySelector('aside #skills, aside #mcp, aside #memory, aside #autos')`), false);
  check("workspace button names the folder", await b.evaluate(`document.querySelector('#wsName').textContent`), "my-project");
  await until(`/skills? ·/.test(document.querySelector('#wsSummary').textContent)`);
  check("workspace summary counts skills and connectors", /^\d+ skills? · 0 connectors$/.test(await b.evaluate(`document.querySelector('#wsSummary').textContent`)), true);
  check("workspace summary is not cut off", await b.evaluate(`(() => { const e = document.querySelector('#wsSummary'); return e.scrollWidth <= e.clientWidth; })()`), true);
  check("automations line", await b.evaluate(`document.querySelector('#autoLine .t').textContent`), "No automations");
  await until(`!!document.querySelector('#healthLine .tmark')`);
  check("health line", await b.evaluate(`document.querySelector('#healthLine .t').textContent`), "All clear");
  for (const [btn, tab] of [["#openWorkspace", "skills"], ["#autoLine", "automations"], ["#healthLine", "problems"]]) {
    await b.evaluate(`document.querySelector('#wsDialog').open && document.querySelector('#wsDialog').close(); document.querySelector('${btn}').click()`);
    check(`${btn} opens the sheet on ${tab}`, await b.evaluate(`[document.querySelector('#wsDialog').open, document.querySelector('#wsDialog .wsnav [aria-selected="true"]').dataset.tab, [...document.querySelectorAll('#wsDialog [data-pane]')].filter((p) => getComputedStyle(p).display !== 'none').map((p) => p.dataset.pane)]`), [true, tab, [tab]]);
  }
  await b.evaluate(`document.querySelector('#wsDialog .wsnav [data-tab="memory"]').click()`);
  check("the sheet's tabs switch panes", await b.evaluate(`[...document.querySelectorAll('#wsDialog [data-pane]')].filter((p) => getComputedStyle(p).display !== 'none').map((p) => p.dataset.pane)`), ["memory"]);
  await b.evaluate(`document.querySelector('#wsDialog .wsnav [data-tab="skills"]').click()`);
  const first = await b.evaluate(`document.querySelector('#skills [data-skill]').dataset.skill`);
  await b.evaluate(`document.querySelector('#skills [data-skill]').click()`);
  await until(`document.querySelector('#skills [data-skill="${first}"]').dataset.on === '1'`);
  check("a skill switched off in the sheet is off on the server", (await (await fetch(new URL("/api/state", srv.url), { headers: { "x-workmate-token": srv.token } })).json()).skills.find((s) => s.name === first).enabled, false);
  await b.evaluate(`document.querySelector('#wsClose').click()`);
  check("close button closes the sheet", await b.evaluate(`document.querySelector('#wsDialog').open`), false);
} finally { await b.close(); await srv.close(); await stub.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
process.exit(ok ? 0 : 1);
