// Real-browser check of background sub-agents (knowledge/subagent-window-design.md D2): an OpenCode turn that started a
// sub-agent with background: true ends with the input free, the card keeps working and then shows the report, the
// task is marked in the sidebar meanwhile, and the sub-agent's window follows it. A recorded OpenCode run replayed by
// the fake engine (test/fixtures/recorded/opencode-2.0.20-acp-subagent-background.jsonl). Run: node scripts/ui-check-background.mjs
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
const W = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "wm-ui-"));
process.env.WORKMATE_HOME = path.join(root, "home"); process.env.WORKMATE_BROWSER_USE = "0";
process.env.FAKE_AGY_VERSION = "1.5.9"; process.env.FAKE_AFTER_REPLY_MS = "2500";
const ws = path.join(root, "ws"); fs.mkdirSync(ws, { recursive: true });
const { testConfig } = await import(`${W}/test/helpers.js`);
const { startServer } = await import(`${W}/src/server.js`);
const { createSession, saveSession } = await import(`${W}/src/sessions.js`);
const { BrowserSession } = await import(`${W}/src/browser.js`);
const s = Object.assign(createSession(ws), { engine: "opencode", title: "background check", allowedTools: ["opencode:run"] });
saveSession(s);
const config = { ...testConfig("http://127.0.0.1:9/v1"), opencodeBin: path.join(W, "test/fixtures/fake-agy.cjs"), engineSandbox: false };
const srv = await startServer({ workspace: ws, config, port: 0, scheduler: false, mcp: false, channels: false });
const base = srv.url.replace(/\/$/, "");
const b = new BrowserSession({ headless: true, profileDir: path.join(root, "profile") });
let w = null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const untilIn = (br) => async (js, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await br.evaluate(js)) return true; await sleep(100); } throw new Error("timeout " + js); };
const until = untilIn(b);
let ok = true;
const check = (name, got, want) => { const pass = JSON.stringify(got) === JSON.stringify(want); ok &&= pass; console.log(pass ? "ok  " : "FAIL", name, pass ? "" : JSON.stringify(got)); };
try {
  await b.navigate(srv.url); await sleep(1000);
  await b.evaluate(`openSession(${JSON.stringify(s.id)})`); await sleep(500);
  await b.evaluate(`document.querySelector('#input').value = 'REPLAY:opencode-2.0.20-acp-subagent-background.jsonl'; document.querySelector('#send').click()`);
  await until(`!!document.querySelector('.runsum')`);
  check("the turn ended while the sub-agent works: input free, card working", await b.evaluate(`[state.busy, document.querySelector('.srow .sstat').textContent]`), [false, "working"]);
  check("the task says it goes on in the background", await b.evaluate(`/in the background\\. You can keep talking/.test(document.querySelector('#log').textContent)`), true);
  await b.evaluate(`refresh()`); await sleep(400);
  check("sidebar marks the task as working in the background", await b.evaluate(`/◑/.test(document.querySelector('#sessions').textContent)`), true);
  const sub = await b.evaluate(`document.querySelector('.srow').dataset.sub`);
  w = new BrowserSession({ headless: true, profileDir: path.join(root, "profile-w") });
  await w.navigate(`${base}/?task=${encodeURIComponent(s.id)}&sub=${encodeURIComponent(sub)}`);
  await untilIn(w)(`document.querySelectorAll('.srow').length === 1`);
  check("its window opens while it works in the background", await w.evaluate(`document.querySelector('.sdesc').textContent`), "alpha check");
  await until(`document.querySelector('.srow .sstat').textContent === 'done'`, 20000);
  check("the card gets its steps and report after the turn", await b.evaluate(`[[...document.querySelectorAll('.srow .slog .tool .what')].map((x) => x.textContent).join(' | ').includes('wc -c alpha.txt'), document.querySelector('.srow .sreport .msg').textContent.includes('30 bytes')]`), [true, true]);
  await untilIn(w)(`document.querySelector('.sstat').textContent === 'done'`, 20000);
  check("the window got the steps and the report too", await w.evaluate(`[[...document.querySelectorAll('.slog .tool .what')].some((x) => x.textContent.includes('wc -c alpha.txt')), document.querySelector('.sreport .msg').textContent.includes('30 bytes')]`), [true, true]);
  await b.evaluate(`document.querySelector('#input').value = 'What did the subagent report?'; document.querySelector('#send').click()`);
  await until(`document.querySelectorAll('.runsum').length === 2`);
  check("the next message is answered with the report", await b.evaluate(`[...document.querySelectorAll('.msg.assistant')].at(-1).textContent.includes('30 bytes')`), true);
  await sleep(6500); await b.evaluate(`refresh()`); await sleep(400);
  check("nothing left in the background: the mark is gone", await b.evaluate(`/◑/.test(document.querySelector('#sessions').textContent)`), false);
  await b.navigate(srv.url); await sleep(800); await b.evaluate(`openSession(${JSON.stringify(s.id)})`);
  await until(`document.querySelectorAll('.srow').length === 1`);
  check("after a reload the card is there from the kept record", await b.evaluate(`document.querySelector('.srow .sstat').textContent`), "done");
} catch (err) { ok = false; console.log("FAIL", err.message); }
finally { await w?.close(); await b.close(); await srv.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
process.exit(ok ? 0 : 1);
