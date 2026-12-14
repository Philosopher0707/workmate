// Real-browser check for UI upgrade slice 4 (design 2026-12-14): a pending approval stays in view at the bottom of
// the conversation; Y allows and N denies the newest one, but never while you are typing in the composer;
// "Allow everything" has no key; an answered card is no longer pinned. The files on disk prove what was allowed.
// Run: node scripts/ui-check-approval-keys.mjs (needs Chrome/Chromium).
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
const W = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "wm-ui-"));
process.env.WORKMATE_HOME = path.join(root, "home"); process.env.WORKMATE_BROWSER_USE = "0";
const ws = path.join(root, "ws"); fs.mkdirSync(ws);
const { stubModel, testConfig } = await import(`${W}/test/helpers.js`);
const { startServer } = await import(`${W}/src/server.js`);
const { BrowserSession } = await import(`${W}/src/browser.js`);
const long = Array.from({ length: 60 }, (_, i) => `Line ${i + 1} of a long answer that fills the conversation.`).join("\n\n");
const stub = await stubModel((body) => {
  const last = body.messages.at(-1);
  const tools = body.messages.filter((m) => m.role === "tool").length;
  if (last.role === "user" && /long/.test(last.content)) return { content: long };
  if (last.role === "user") return { toolCalls: [{ name: "write_file", args: { path: "a.md", content: "a" } }] };
  if (tools === 1) return { toolCalls: [{ name: "write_file", args: { path: "b.md", content: "b" } }] };
  return { content: "Done." };
});
const srv = await startServer({ workspace: ws, config: { ...testConfig(stub.apiBase), approvalMode: "ask" }, port: 0, scheduler: false, mcp: false, channels: false });
const b = new BrowserSession({ headless: true, profileDir: path.join(root, "profile") });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (js, ms = 20000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await b.evaluate(js)) return true; await sleep(100); } throw new Error("timeout " + js); };
let ok = true;
const check = (name, got, want) => { const pass = JSON.stringify(got) === JSON.stringify(want); ok &&= pass; console.log(pass ? "ok  " : "FAIL", name, pass ? "" : JSON.stringify(got)); };
const key = (k, target = "document.body") => b.evaluate(`${target}.dispatchEvent(new KeyboardEvent('keydown', { key: '${k}', bubbles: true }))`);
const send = (t) => b.evaluate(`document.querySelector('#input').value = ${JSON.stringify(t)}; document.querySelector('#send').click()`);
try {
  await b.navigate(srv.url); await sleep(1200);
  await send("give me a long answer");
  await until(`getComputedStyle(document.querySelector('#send')).display !== 'none' && document.querySelectorAll('#log .msg').length >= 2`);
  await send("write two files");
  await until(`!!document.querySelector('#log .card.approval.pending')`);
  const card = `document.querySelector('#log .card.approval.pending')`;
  check("a pending approval is pinned to the bottom of the conversation", await b.evaluate(`getComputedStyle(${card}).position`), "sticky");
  await b.evaluate(`document.querySelector('#log').scrollTop = 0`); await sleep(200);
  check("…and stays in view when the conversation is scrolled up", await b.evaluate(`(() => { const r = ${card}.getBoundingClientRect(), l = document.querySelector('#log').getBoundingClientRect(); return r.top >= l.top && r.bottom <= l.bottom + 1; })()`), true);
  if (process.env.WM_SHOT) fs.writeFileSync(process.env.WM_SHOT, Buffer.from((await b.screenshot()).split(",")[1], "base64")); // optional picture for a person to look at
  check("Allow, Always and Deny show their keys; Allow everything has none", await b.evaluate(`[...${card}.querySelectorAll('button')].map((x) => [x.dataset.v, x.dataset.key || ''])`), [["1", "Y"], ["always", "A"], ["all", ""], ["0", "N"]]);
  await b.evaluate(`document.querySelector('#input').focus()`);
  await key("y", "document.querySelector('#input')");
  await sleep(500);
  check("Y typed in the composer does not answer", await b.evaluate(`!!${card}`), true);
  await b.evaluate(`document.querySelector('#input').blur()`);
  await key("y");
  await until(`!!document.querySelector('#log .card.approval:not(.pending)')`);
  check("Y allowed the first write", await (async () => { const end = Date.now() + 10000; while (Date.now() < end) { if (fs.existsSync(path.join(ws, "a.md"))) return true; await sleep(100); } return false; })(), true);
  await until(`document.querySelectorAll('#log .card.approval').length === 2 && !!document.querySelector('#log .card.approval.pending')`);
  await key("n");
  await until(`getComputedStyle(document.querySelector('#send')).display !== 'none'`);
  check("N denied the second write", fs.existsSync(path.join(ws, "b.md")), false);
  check("no card is left pinned after the run", await b.evaluate(`document.querySelectorAll('#log .card.approval.pending').length`), 0);
  await key("y"); await sleep(300);
  check("a key with no pending approval does nothing", await b.evaluate(`document.querySelectorAll('#log .card.approval').length`), 2);
  // Answered somewhere else (another window, Telegram): the card stops being pinned once the task no longer waits.
  await send("write two files again");
  await until(`!!document.querySelector('#log .card.approval.pending')`);
  const pid = await b.evaluate(`document.querySelector('#log .card.approval.pending').dataset.pending`);
  await sleep(3200); // older than the page's 3 s grace for a fresh card
  const r = await fetch(new URL("/api/approvals", srv.url), { method: "POST", headers: { "content-type": "application/json", "x-workmate-token": srv.token }, body: JSON.stringify({ pendingId: pid, value: false }) });
  check("answered from outside the page", r.ok, true);
  await until(`document.querySelectorAll('#log .card.approval.pending').length === 0`, 15000).then(() => check("a card answered elsewhere is no longer pinned", true, true), () => check("a card answered elsewhere is no longer pinned", false, true));
} finally { await b.close(); await srv.close(); await stub.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
process.exit(ok ? 0 : 1);
