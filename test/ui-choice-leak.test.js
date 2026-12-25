// The engine, account and model picked for one task must never show on, or be saved to, another task (owner, 2026-12-25:
// "different chat model selection keeps changing when i select for a new chat"). Real browser, the page's own paths.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tempDirs, stubModel, testConfig } from "./helpers.js";
import { startServer } from "../src/server.js";
import { createSession, saveSession, getSession } from "../src/sessions.js";
import { createAccount } from "../src/accounts.js";
import { BrowserSession, findBrowser } from "../src/browser.js";

const dirs = tempDirs();
after(() => dirs.cleanup());
const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const opts = { skip: findBrowser() ? false : "no Chromium-based browser found" };
let n = 0;

async function page(fn) {
  process.env.WORKMATE_BROWSER_USE = "0";
  const stub = await stubModel(() => ({ content: "ok" }));
  const start = () => startServer({ workspace: dirs.workspace, config: { ...testConfig(stub.apiBase), model: "first/model-a", claudeBin: path.join(FIX, "fake-claude.cjs"), engineSandbox: false, engineEffortCheck: "off" }, port: 0, scheduler: false, mcp: false, channels: false });
  const task = (title, more = {}) => { const s = Object.assign(createSession(dirs.workspace), { title }, more); s.messages.push({ role: "user", content: title }, { role: "assistant", content: "done" }); saveSession(s); return s.id; };
  let srv = await start();
  const b = new BrowserSession({ headless: true, profileDir: path.join(dirs.workspace, "..", `ui-leak-${n++}`) });
  const ev = (js) => b.evaluate(js);
  const until = async (js, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await ev(js).catch(() => false)) return; await new Promise((r) => setTimeout(r, 50)); } throw new Error("timeout: " + js); };
  const load = async () => { await b.navigate(srv.url); await until("Boolean(state.st && state.settingsCache)"); };
  const button = () => ev(`document.querySelector('#runOn .t').textContent + ' | ' + document.querySelector('#modelBtn .t').textContent`);
  const open = async (id) => { await ev(`openSession(${JSON.stringify(id)})`); await until(`state.session?.id === ${JSON.stringify(id)}`); };
  const fresh = () => ev(`document.querySelector('#newTask').click()`);
  // Holds the page's next request that matches until release() is called on the page.
  const hold = (method, part) => ev(`(() => { const real = window.fetch; window.held = false; window.fetch = async (u, o = {}) => { const r = await real(u, o); if (!window.held && String(u).includes(${JSON.stringify(part)}) && (o.method || "GET") === ${JSON.stringify(method)}) { window.held = true; await new Promise((ok) => { window.release = ok; }); } return r; }; })()`);
  try { await load(); await fn({ ev, until, task, button, open, fresh, hold, restart: async () => { await srv.close(); srv = await start(); await load(); } }); }
  finally { await b.close().catch(() => {}); await srv.close?.(); await stub.close?.(); }
}

test("a task without a recorded engine shows WorkMate, which it runs on, not the last pick", opts, () => page(async ({ ev, task, button, open, fresh }) => {
  const old = task("old task");
  await fresh();
  await ev(`chooseRunOn("claude", "claude:system")`); await ev(`chooseModel({ model: "haiku" })`);
  assert.match(await button(), /^Claude Code.*haiku/i);
  await open(old);
  assert.match(await button(), /^WorkMate.*first\/model-a/);
  await ev(`chooseModel({ model: "own/model" })`);
  assert.deepEqual(getSession(old).modelChoice, { workmate: { model: "own/model" } }, "saved for the engine it runs on");
}));

test("a new task runs on the account and model picked for it", opts, () => page(async ({ ev, until, fresh }) => {
  const acc = createAccount({ engine: "claude", label: "Second" });
  await ev(`refresh()`); await fresh();
  await ev(`chooseRunOn("claude", ${JSON.stringify(acc.id)})`); await ev(`chooseModel({ model: "haiku" })`);
  const before = await ev(`getJson("/api/state").then((s) => s.sessions.length)`);
  await ev(`void send("hello", "ask"), void send("hello", "ask")`); // Enter pressed twice
  await until(`state.session?.messages?.length >= 2 && !state.busy`);
  const s = getSession(await ev(`state.session.id`));
  assert.deepEqual([s.engine, s.account, s.modelChoice.claude.model], ["claude", acc.id, "haiku"]);
  assert.equal(await ev(`getJson("/api/state").then((s) => s.sessions.length)`), before + 1, "one task, not two");
}));

test("changing an existing task leaves the choice for new tasks alone", opts, () => page(async ({ ev, task, button, open, fresh }) => {
  const t = task("mine", { engine: "workmate" });
  await fresh(); await ev(`chooseModel({ model: "for/new-tasks" })`);
  await open(t);
  await ev(`chooseModel({ model: "for/this-task" })`); await ev(`chooseRunOn("claude", "claude:system")`);
  await fresh();
  assert.match(await button(), /^WorkMate.*for\/new-tasks/, "shown at once, before the list is fetched");
}));

test("the choice for new tasks survives a restart of the app (a new port)", opts, () => page(async ({ ev, button, fresh, restart }) => {
  await fresh(); await ev(`chooseRunOn("claude", "claude:system")`); await ev(`chooseModel({ model: "haiku", effort: "high" })`);
  await restart();
  await fresh();
  assert.match(await button(), /^Claude Code.*haiku/i);
  assert.equal(await ev(`currentChoice().effort`), "high");
}));

for (const [what, js] of [["model", `chooseModel({ model: "a/model" })`], ["engine", `chooseRunOn("claude", "claude:system")`], ["permission", `setApproval("auto")`], ["opening", ""], ["end of a run", `finishRun({ mode: "agent", completed: true, reason: "completed" })`]]) {
  test(`a late answer for another task does not land on the open one: ${what}`, opts, () => page(async ({ ev, until, task, open, hold }) => {
    const a = task("A", { engine: "workmate" }), b = task("B", { engine: "workmate", modelChoice: { workmate: { model: "b/model" } } });
    if (what === "opening") { await hold("GET", "/api/state"); await ev(`void openSession(${JSON.stringify(a)})`); }
    else { await open(a); await hold(what === "end of a run" ? "GET" : "PATCH", a); await ev(`void ${js}`); }
    await until(`window.held`);
    await open(b); await ev(`release()`);
    assert.deepEqual(await ev(`new Promise((r) => setTimeout(() => r([state.session.id, state.session.modelChoice?.workmate?.model, state.session.engine, document.querySelector('#modelBtn .t').textContent]), 400))`), [b, "b/model", "workmate", "b/model"]);
  }));
}
