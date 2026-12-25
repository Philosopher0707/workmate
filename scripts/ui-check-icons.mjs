// Real-browser check for UI upgrade slice 1 (design 2026-12-14): SVG icons render at text size in the page chrome,
// the top bar names the workspace folder (full path in its tooltip), a pinned task shows the pin icon, and the tab
// icon is set so the page never asks for /favicon.ico. Run: node scripts/ui-check-icons.mjs (needs Chrome/Chromium).
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
const W = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "wm-ui-"));
process.env.WORKMATE_HOME = path.join(root, "home"); process.env.WORKMATE_BROWSER_USE = "0";
const ws = path.join(root, "deep", "nested", "my-project"); fs.mkdirSync(ws, { recursive: true });
const { stubModel, testConfig } = await import(`${W}/test/helpers.js`);
const { startServer } = await import(`${W}/src/server.js`);
const { createSession, updateSessionMeta } = await import(`${W}/src/sessions.js`);
const { BrowserSession } = await import(`${W}/src/browser.js`);
const pinned = createSession(ws, "Pinned task"); createSession(ws, "Plain task");
updateSessionMeta(pinned.id, { pinned: true });
const stub = await stubModel([{ content: "x" }]);
const srv = await startServer({ workspace: ws, config: testConfig(stub.apiBase), port: 0, scheduler: false, mcp: false, channels: false });
const b = new BrowserSession({ headless: true, profileDir: path.join(root, "profile") });
let ok = true;
const check = (name, got, want) => { const pass = JSON.stringify(got) === JSON.stringify(want); ok &&= pass; console.log(pass ? "ok  " : "FAIL", name, pass ? "" : JSON.stringify(got)); };
try {
  await b.navigate(srv.url); for (let i = 0; i < 150 && !(await b.evaluate("typeof state !== 'undefined' && Boolean(state.st)")); i++) await new Promise((r) => setTimeout(r, 100)); // the page has its task list (a fixed wait failed on a busy Mac) await new Promise((r) => setTimeout(r, 1500));
  check("tab icon is an inline SVG", await b.evaluate(`(document.querySelector('link[rel="icon"]')?.href || '').startsWith('data:image/svg+xml')`), true);
  const size = (sel) => b.evaluate(`(() => { const r = document.querySelector(${JSON.stringify(sel)})?.getBoundingClientRect(); return r ? [Math.round(r.width), Math.round(r.height)] : null; })()`);
  for (const sel of ["#openAccounts svg", "#openSettings svg", "#newTask svg", "#meta svg"]) {
    const s = await size(sel);
    check(`${sel} renders at text size`, !!s && s[0] >= 10 && s[0] <= 24 && s[1] >= 10 && s[1] <= 24, true);
  }
  const symbolsResolve = await b.evaluate(`[...document.querySelectorAll('svg.ico use')].every(u => document.querySelector(u.getAttribute('href')))`);
  check("every icon points at a symbol that exists", symbolsResolve, true);
  const meta = await b.evaluate(`document.querySelector('#meta').textContent.trim()`);
  check("top bar names the folder, not the whole path", meta.startsWith("my-project ·") && !meta.includes(ws) && !meta.includes("deep/nested"), true);
  check("full path is in the top bar tooltip", (await b.evaluate(`document.querySelector('#meta').title`)).startsWith(`Workspace: ${ws}`), true);
  check("pinned task shows the pin icon", await b.evaluate(`[...document.querySelectorAll('#sessions .sess')].filter(e => e.querySelector('use[href="#i-pin"]')).map(e => e.querySelector('.t').textContent.trim())`), ["Pinned task"]);
  check("no emoji left in the sidebar header or top bar", await b.evaluate(`/\\p{Extended_Pictographic}/u.test(document.querySelector('aside h1').textContent + document.querySelector('#meta').textContent)`), false);
} finally { await b.close(); await srv.close(); await stub.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
process.exit(ok ? 0 : 1);
