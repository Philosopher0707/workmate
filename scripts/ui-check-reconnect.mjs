// Real-browser check: the page's stream to a run breaks while the run goes on (2026-11-23: "network error" during a
// long model silence, then "this session is already running" on the next message). The page must reconnect and show
// the run to its end, and a message sent while a run it lost track of is going must show that run, not an error.
// A stub model plays the agent. Run: node scripts/ui-check-reconnect.mjs
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
const W = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "wm-ui-"));
process.env.WORKMATE_HOME = path.join(root, "home"); process.env.WORKMATE_BROWSER_USE = "0";
const ws = path.join(root, "ws"); fs.mkdirSync(ws, { recursive: true });
const { testConfig, stubModel } = await import(`${W}/test/helpers.js`);
const { startServer } = await import(`${W}/src/server.js`);
const { createSession, saveSession } = await import(`${W}/src/sessions.js`);
const { BrowserSession } = await import(`${W}/src/browser.js`);
const stub = await stubModel((body) => {
  const text = String(body.messages.at(-1).content || "");
  return text.includes("slow") ? { content: "slow answer arrived", delayMs: 4000 } : { content: "quick answer" };
});
const s = Object.assign(createSession(ws), { title: "reconnect check" });
saveSession(s);
const srv = await startServer({ workspace: ws, config: testConfig(stub.apiBase), port: 0, scheduler: false, mcp: false, channels: false });
const b = new BrowserSession({ headless: true, profileDir: path.join(root, "profile") });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (js, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await b.evaluate(js)) return true; await sleep(100); } throw new Error("timeout " + js); };
let ok = true;
const check = (name, got, want) => { const pass = JSON.stringify(got) === JSON.stringify(want); ok &&= pass; console.log(pass ? "ok  " : "FAIL", name, pass ? "" : JSON.stringify(got)); };
// Break the next run stream the page opens after `ms`, as a dropped connection does (the run itself goes on).
const breakNextStream = (ms) => b.evaluate(`(() => {
  const real = window.fetch; let armed = true;
  window.fetch = async (u, o) => {
    const r = await real(u, o);
    if (!armed || !/\\/(messages|events)$/.test(String(u)) || !r.ok) return r;
    armed = false;
    const reader = r.body.getReader();
    const t0 = Date.now();
    const body = new ReadableStream({ async pull(c) {
      if (Date.now() - t0 > ${ms}) { reader.cancel(); c.error(new TypeError("network error")); return; }
      const x = await Promise.race([reader.read(), new Promise((res) => setTimeout(() => res(null), ${ms}))]);
      if (x === null) { reader.cancel(); c.error(new TypeError("network error")); return; }
      if (x.done) c.close(); else c.enqueue(x.value);
    } });
    return new Response(body, { status: r.status, headers: r.headers });
  };
  return true;
})()`);
const send = (t) => b.evaluate(`document.querySelector('#input').value = ${JSON.stringify(t)}; document.querySelector('#send').click()`);
try {
  await b.navigate(srv.url); await sleep(1000);
  await b.evaluate(`openSession(${JSON.stringify(s.id)})`); await sleep(500);
  await breakNextStream(1000);
  await send("slow one please");
  await until(`[...document.querySelectorAll('.msg.assistant')].some((x) => x.textContent.includes('slow answer arrived'))`);
  await until(`!state.busy`);
  check("the broken stream reconnected and the run's answer appeared", await b.evaluate(`[...document.querySelectorAll('.msg.assistant')].at(-1).textContent.includes('slow answer arrived')`), true);
  check("no 'network error' was shown", await b.evaluate(`[...document.querySelectorAll('.msg.error')].map((x) => x.textContent)`), []);
  check("the user's message is shown once", await b.evaluate(`[...document.querySelectorAll('.msg.user')].filter((x) => x.textContent.includes('slow one please')).length`), 1);
  check("the reconnect was said", await b.evaluate(`/reconnecting/.test(document.querySelector('#log').textContent)`), true);

  // A run the page lost track of: started from outside the page (another window), then the person writes.
  const started = await fetch(new URL(`/api/sessions/${s.id}/messages`, srv.url), { method: "POST", headers: { "content-type": "application/json", "x-workmate-token": srv.token }, body: JSON.stringify({ text: "slow again", mode: "agent" }) });
  await sleep(300);
  await send("continue");
  await until(`[...document.querySelectorAll('.msg.assistant')].filter((x) => x.textContent.includes('slow answer arrived')).length === 2`);
  await until(`!state.busy`);
  check("a message during a running run shows that run, not 'already running'", await b.evaluate(`[...document.querySelectorAll('.msg.error')].map((x) => x.textContent)`), []);
  check("the unsent message is kept in the input", await b.evaluate(`document.querySelector('#input').value`), "continue");
  await started.body?.cancel();
} catch (err) { ok = false; console.log("FAIL", err.message); }
finally { await b.close(); await srv.close(); await stub.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
process.exit(ok ? 0 : 1);
