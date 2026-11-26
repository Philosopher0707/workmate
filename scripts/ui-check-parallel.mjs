// Real-browser check of working on two tasks at once: while task Alpha runs (and then waits for an approval), the page
// opens task Bravo, sends there and gets its answer; Alpha's run goes on, the list marks it as waiting, a toast says
// so; opening Alpha again shows its approval, and allowing it finishes Alpha. Run: node scripts/ui-check-parallel.mjs
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
const W = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "wm-ui-"));
process.env.WORKMATE_HOME = path.join(root, "home"); process.env.WORKMATE_BROWSER_USE = "0";
const ws = path.join(root, "ws"); fs.mkdirSync(ws, { recursive: true });
const { stubModel, testConfig } = await import(`${W}/test/helpers.js`);
const { startServer } = await import(`${W}/src/server.js`);
const { BrowserSession } = await import(`${W}/src/browser.js`);
const { createSession, saveSession, getSession } = await import(`${W}/src/sessions.js`);
// One model for both tasks: each request is answered by the task it comes from.
const stub = await stubModel((body) => {
  const text = JSON.stringify(body.messages || []);
  if (text.includes("bravo question")) return { content: "bravo answer" };
  if (!text.includes('"role":"tool"')) return { delayMs: 1500, toolCalls: [{ name: "write_file", args: { path: "alpha.txt", content: "a" } }] };
  return { content: "alpha done" };
});
const mk = (title) => { const s = createSession(ws, title); s.messages.push({ role: "user", content: `${title} earlier` }, { role: "assistant", content: `${title} reply` }); saveSession(s); return s; };
const alpha = mk("Alpha"), bravo = mk("Bravo");
const srv = await startServer({ workspace: ws, config: testConfig(stub.apiBase), port: 0, scheduler: false, mcp: false, channels: false });
const b = new BrowserSession({ headless: true, profileDir: path.join(root, "profile") });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ev = (js) => b.evaluate(js);
const until = async (js, ms = 15000) => { for (let t = 0; t < ms; t += 200) { if (await ev(js)) return true; await sleep(200); } return false; };
const click = (id) => ev(`document.querySelector('#sessions .item[data-id="${id}"]').click()`);
let ok = true;
const check = (name, got, want) => { const pass = JSON.stringify(got) === JSON.stringify(want); ok &&= pass; console.log(pass ? "ok  " : "FAIL", name, pass ? "" : JSON.stringify(got)); };
try {
  await b.navigate(srv.url); await sleep(1800);
  await until(`!!document.querySelector('#sessions .item[data-id="${alpha.id}"]')`);
  await click(alpha.id); await sleep(800);
  await ev(`document.querySelector('#input').value = 'alpha task: write the file'; document.querySelector('#send').click()`); await sleep(400);
  check("Alpha is running", await ev(`state.busy`), true);
  await click(bravo.id);
  check("Bravo opens while Alpha runs", await until(`state.session?.id === ${JSON.stringify(bravo.id)} && document.querySelector('#log').textContent.includes('Bravo reply')`), true);
  check("…with its input free and nothing of Alpha on it", await ev(`[state.busy, document.querySelector('#send').disabled, document.querySelector('#log').textContent.includes('alpha task')]`), [false, false, false]);
  // Alpha asks for its approval while Bravo is open (the model answers after 1.5 s).
  check("a toast says Alpha waits", await until(`document.querySelector('#toast').style.display === 'flex' && /Alpha.*waiting for you/.test(document.querySelector('#toastText').textContent)`), true);
  check("the list marks Alpha as waiting", await until(`!!document.querySelector('#sessions .item[data-id="${alpha.id}"] .waitmark')`), true);
  await ev(`document.querySelector('#input').value = 'bravo question'; document.querySelector('#send').click()`);
  check("Bravo answers meanwhile", await until(`document.querySelector('#log').textContent.includes('bravo answer') && !state.busy`), true);
  check("Bravo's page never showed Alpha's approval", await ev(`document.querySelectorAll('#log .card.approval').length`), 0);
  await ev(`document.querySelector('#toastUndo').click()`); // "Open" on the toast
  check("Open goes to Alpha and shows its approval", await until(`state.session?.id === ${JSON.stringify(alpha.id)} && !!document.querySelector('#log .card.approval button[data-v="1"]')`), true);
  await ev(`document.querySelector('#log .card.approval button[data-v="1"]').click()`);
  check("Alpha finishes after the approval", await until(`document.querySelector('#log').textContent.includes('alpha done') && !state.busy`), true);
  check("…and wrote its file", fs.existsSync(path.join(ws, "alpha.txt")), true);
  check("both tasks kept their own conversation", [getSession(alpha.id).messages.some((m) => m.content === "alpha done"), getSession(bravo.id).messages.some((m) => m.content === "bravo answer"), getSession(bravo.id).messages.some((m) => m.content === "alpha done")], [true, true, false]);
  check("no task is marked waiting any more", await until(`!document.querySelector('#sessions .waitmark')`), true);
} finally { await b.close(); await srv.close(); await stub.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
process.exit(ok ? 0 : 1);
