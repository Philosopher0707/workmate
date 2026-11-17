// Real-browser check: an engine that streams its thinking in pieces (ACP: OpenCode, Antigravity) shows one
// "Thinking" block with the whole text, not one block per piece. Run: node scripts/ui-check-thinking.mjs
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
const W = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "wm-ui-"));
process.env.WORKMATE_HOME = path.join(root, "home"); process.env.WORKMATE_BROWSER_USE = "0"; process.env.FAKE_AGY_VERSION = "1.5.9";
const ws = path.join(root, "ws"); fs.mkdirSync(ws, { recursive: true });
process.env.FAKE_AGY_CALL_FILE = path.join(root, "agy-call.json");
const { stubModel, testConfig } = await import(`${W}/test/helpers.js`);
const { startServer } = await import(`${W}/src/server.js`);
const { BrowserSession } = await import(`${W}/src/browser.js`);
const { createSession, saveSession } = await import(`${W}/src/sessions.js`);
const stub = await stubModel([]);
const config = { ...testConfig(stub.apiBase), antigravityBin: path.join(W, "test/fixtures/fake-agy.cjs"), engineSandbox: false };
const s = Object.assign(createSession(ws), { engine: "antigravity" }); saveSession(s);
const srv = await startServer({ workspace: ws, config, port: 0, scheduler: false, mcp: false, channels: false });
const b = new BrowserSession({ headless: true, profileDir: path.join(root, "profile") });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ok = true;
const check = (name, got, want) => { const pass = JSON.stringify(got) === JSON.stringify(want); ok &&= pass; console.log(pass ? "ok  " : "FAIL", name, pass ? "" : JSON.stringify(got)); };
try {
  await b.navigate(srv.url); await sleep(1800);
  await b.evaluate(`openSession(${JSON.stringify(s.id)})`); await sleep(800);
  await b.evaluate(`send("read the note", "ask")`);
  for (let i = 0; i < 40 && !(await b.evaluate(`document.querySelector('#log .runsum') !== null`)); i++) await sleep(250);
  const blocks = await b.evaluate(`[...document.querySelectorAll('#log details.thinking pre')].map((p) => p.textContent)`);
  check("one thinking block with the whole text", blocks, ["Thinking about it."]);
} finally { await b.close(); await srv.close(); await stub.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
process.exit(ok ? 0 : 1);
