// Real-browser check of WorkMate's own background sub-agents (knowledge/subagent-window-design.md D2): the task tool
// with background: true ends the turn with the input free, the cards keep working, a message meanwhile is answered, a
// sub-agent's window follows it, and when they finish WorkMate's follow-up turn appears by itself, marked as WorkMate's,
// with the main agent's answer. A stub model plays the agent. Run: node scripts/ui-check-background-own.mjs
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
const W = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "wm-ui-"));
process.env.WORKMATE_HOME = path.join(root, "home"); process.env.WORKMATE_BROWSER_USE = "0";
const ws = path.join(root, "ws"); fs.mkdirSync(ws, { recursive: true });
const { testConfig, stubModel } = await import(`${W}/test/helpers.js`);
const { startServer } = await import(`${W}/src/server.js`);
const { createSession, saveSession } = await import(`${W}/src/sessions.js`);
const { BrowserSession } = await import(`${W}/src/browser.js`);
const isChild = (body) => body.messages[0].content.includes("<subagent>");
const stub = await stubModel((body) => {
  if (isChild(body)) return body.messages[1].content.includes("slow") ? { content: "slow report: the sky is green", delayMs: 6000 } : { content: "fast report: 42" };
  const last = body.messages.at(-1), text = String(last.content || "");
  if (last.role === "tool") return { content: "I started two sub-agents in the background; I will tell you what they find." };
  if (text.startsWith("[From WorkMate, not from the user]")) return { content: "They found that the sky is green and the answer is 42." };
  if (text.includes("17")) return { content: "391" };
  return { toolCalls: [{ name: "task", args: { background: true, tasks: [{ description: "slow", prompt: "slow one" }, { description: "fast", prompt: "fast one" }] } }] };
});
const s = Object.assign(createSession(ws), { title: "own background check" });
saveSession(s);
const srv = await startServer({ workspace: ws, config: testConfig(stub.apiBase), port: 0, scheduler: false, mcp: false, channels: false });
const base = srv.url.replace(/\/$/, "");
const b = new BrowserSession({ headless: true, profileDir: path.join(root, "profile") });
let w = null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const untilIn = (br) => async (js, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await br.evaluate(js)) return true; await sleep(100); } throw new Error("timeout " + js); };
const until = untilIn(b);
let ok = true;
const check = (name, got, want) => { const pass = JSON.stringify(got) === JSON.stringify(want); ok &&= pass; console.log(pass ? "ok  " : "FAIL", name, pass ? "" : JSON.stringify(got)); };
const send = (t) => b.evaluate(`document.querySelector('#input').value = ${JSON.stringify(t)}; document.querySelector('#send').click()`);
try {
  await b.navigate(srv.url); await sleep(1000);
  await b.evaluate(`openSession(${JSON.stringify(s.id)})`); await sleep(500);
  await send("research the sky");
  await until(`!!document.querySelector('.runsum')`);
  await until(`[...document.querySelectorAll('.srow .sstat')].some((x) => x.textContent === 'working')`);
  check("the turn ended with the input free while the slow sub-agent works", await b.evaluate(`[state.busy, [...document.querySelectorAll('.srow .sdesc')].map((x) => x.textContent)]`), [false, ["slow", "fast"]]);
  await b.evaluate(`refresh()`); await sleep(400);
  check("sidebar marks the task as working in the background", await b.evaluate(`/◑/.test(document.querySelector('#sessions').textContent)`), true);
  const slow = await b.evaluate(`[...document.querySelectorAll('.srow')].find((r) => r.querySelector('.sdesc').textContent === 'slow').dataset.sub`);
  w = new BrowserSession({ headless: true, profileDir: path.join(root, "profile-w") });
  await w.navigate(`${base}/?task=${encodeURIComponent(s.id)}&sub=${encodeURIComponent(slow)}`);
  await untilIn(w)(`document.querySelectorAll('.srow').length === 1`);
  check("the slow sub-agent's window opens while it works", await w.evaluate(`document.querySelector('.sdesc').textContent`), "slow");
  check("a working background sub-agent offers Stop on its card", await b.evaluate(`[...document.querySelectorAll('.srow')].find((r) => r.dataset.sub === ${JSON.stringify(slow)}).querySelector('[data-stop]').hidden`), false);
  await send("what is 17 x 23?");
  await until(`document.querySelectorAll('.runsum').length === 2`);
  check("a message meanwhile is answered", await b.evaluate(`[...document.querySelectorAll('.msg.assistant')].at(-1).textContent.includes('391')`), true);
  await until(`document.querySelectorAll('.runsum').length === 3`, 20000);
  check("the follow-up turn appears by itself, marked as WorkMate's", await b.evaluate(`[...document.querySelectorAll('.wmnote')].some((x) => x.textContent.includes('📬'))`), true);
  check("the main agent answers with their reports", await b.evaluate(`[...document.querySelectorAll('.msg.assistant')].at(-1).textContent.includes('sky is green and the answer is 42')`), true);
  await untilIn(w)(`document.querySelector('.sstat').textContent === 'done'`, 10000);
  check("the window got the report", await w.evaluate(`document.querySelector('.sreport .msg').textContent.includes('slow report: the sky is green')`), true);
  await b.evaluate(`refresh()`); await sleep(400);
  check("nothing left in the background: the mark is gone", await b.evaluate(`/◑/.test(document.querySelector('#sessions').textContent)`), false);
  await b.navigate(srv.url); await sleep(800); await b.evaluate(`openSession(${JSON.stringify(s.id)})`); await sleep(800);
  check("after a reload: the note, both cards done, the answer", await b.evaluate(`[[...document.querySelectorAll('.wmnote')].some((x) => x.textContent.includes('📬')), [...document.querySelectorAll('.srow .sstat')].map((x) => x.textContent), [...document.querySelectorAll('.msg.assistant')].at(-1).textContent.includes('42')]`), [true, ["done", "done"], true]);
} catch (err) { ok = false; console.log("FAIL", err.message); }
finally { await w?.close(); await b.close(); await srv.close(); await stub.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
process.exit(ok ? 0 : 1);
