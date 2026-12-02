// The task's model button in a real browser (owner, 2026-12-02): a model picked in a new task showed up on a task
// already running, while its engine/account button was right. Opening a task must show that task's own model.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tempDirs, stubModel, testConfig } from "./helpers.js";
import { startServer } from "../src/server.js";
import { BrowserSession, findBrowser } from "../src/browser.js";
import { connectDaemon } from "../scripts/lib/daemon-client.mjs";

const dirs = tempDirs();
after(() => dirs.cleanup());
const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const found = findBrowser();

test("opening a task shows its own model, not the one last picked elsewhere", { skip: found ? false : "no Chromium-based browser found" }, async () => {
  process.env.WORKMATE_BROWSER_USE = "0";
  const stub = await stubModel(() => ({ content: "ok" }));
  const srv = await startServer({ workspace: dirs.workspace, config: { ...testConfig(stub.apiBase), model: "first/model-a", claudeBin: path.join(FIX, "fake-claude.cjs"), engineSandbox: false, engineEffortCheck: "off" }, port: 0, scheduler: false, mcp: false, channels: false });
  const b = new BrowserSession({ headless: true, profileDir: path.join(dirs.workspace, "..", "ui-profile") });
  const ev = (js) => b.evaluate(js);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (js, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await ev(js)) return; await sleep(100); } throw new Error("timeout: " + js + " → " + await ev("document.querySelector('#modelBtn .t').textContent")); };
  try {
    const d = await connectDaemon({ url: srv.url, token: srv.token });
    const a = await d.createTask({ title: "A on WorkMate" });
    assert.equal((await d.send(a.id, "hi", { mode: "ask" })).outcome, "completed"); // pins first/model-a
    const c = await d.createTask({ title: "C on Claude", engine: "claude", model: "haiku" });
    await b.navigate(srv.url); await sleep(1500);
    // A new task: the person picks another model for it (the page's own picker path).
    await ev(`document.querySelector('#newTask').click()`); await sleep(300);
    await ev(`chooseModel({ model: "other/model-new" })`);
    await until(`document.querySelector('#modelBtn .t').textContent.includes('other/model-new')`);
    // Back to the task that was there before: its own model, not the new task's.
    await ev(`openSession(${JSON.stringify(a.id)})`);
    await until(`document.querySelector('#modelBtn .t').textContent.includes('first/model-a')`);
    assert.match(await ev(`document.querySelector('#runOn .t').textContent`), /^WorkMate/);
    await ev(`openSession(${JSON.stringify(c.id)})`);
    await until(`document.querySelector('#modelBtn .t').textContent.toLowerCase().includes('haiku')`);
    assert.match(await ev(`document.querySelector('#runOn .t').textContent`), /^Claude Code/);
    assert.equal(await ev(`document.querySelector('#modelBtn').classList.contains('drift')`), false);
  } finally { await b.close().catch(() => {}); srv.close?.(); stub.close?.(); }
});
