// The "Changed files" card is one line that opens on a click, and it does not list the commands the run executed (owner,
// 2026-12-25: a run with 35 files and 27 commands filled the whole window).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tempDirs, stubModel, testConfig } from "./helpers.js";
import { startServer } from "../src/server.js";
import { BrowserSession, findBrowser } from "../src/browser.js";

const dirs = tempDirs();
after(() => dirs.cleanup());

test("the changes card is one line, opens on a click, stays open after an undo, and lists no commands", { skip: findBrowser() ? false : "no Chromium-based browser found" }, async () => {
  process.env.WORKMATE_BROWSER_USE = "0";
  const stub = await stubModel([]);
  const srv = await startServer({ workspace: dirs.workspace, config: testConfig(stub.apiBase), port: 0, scheduler: false, mcp: false, channels: false });
  const b = new BrowserSession({ headless: true, profileDir: path.join(dirs.workspace, "..", "ui-card") });
  const ev = (js) => b.evaluate(js);
  const card = "document.querySelector('.card.changes')";
  const shot = async (name) => { if (process.env.SHOTS) fs.writeFileSync(path.join(process.env.SHOTS, `${name}.jpg`), Buffer.from((await b.screenshot()).split(",")[1], "base64")); };
  const put = (c) => ev(`(() => { document.querySelector('#log').innerHTML = ''; renderChanges('s1', ${JSON.stringify(c)}); })()`);
  try {
    await b.navigate(srv.url);
    for (let i = 0; i < 100 && !(await ev("Boolean(state.st)").catch(() => false)); i++) await new Promise((r) => setTimeout(r, 100));
    const files = Array.from({ length: 35 }, (_, i) => ({ path: `results/run_${i}.json`, status: "created", added: 10, removed: 1 }));
    await put({ id: "c1", files, commands: ["uptime; secret-command", "ps aux"], watched: true });
    assert.ok(await ev(`${card}.offsetHeight`) < 50, `one line, not ${await ev(`${card}.offsetHeight`)} px`);
    assert.match(await ev(`${card}.innerText`), /^\s*Changed 35 files\s+\+350\s+−35\s*$/);
    await shot("closed");
    await ev(`${card}.querySelector('summary').click()`);
    assert.equal(await ev(`[...${card}.querySelectorAll('.frow')].filter((x) => x.offsetHeight > 0).length`), 35);
    assert.doesNotMatch(await ev(`${card}.textContent`), /secret-command|shell command/);
    // Something new arrives in the chat meanwhile: the line that was clicked stays where it was.
    await ev(`(() => { const d = document.createElement('div'); d.textContent = 'more'; document.querySelector('#log').append(d); })()`);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(await ev(`${card}.querySelector('summary').getBoundingClientRect().top > document.querySelector('#log').getBoundingClientRect().top`), true, "the clicked line is still in view");
    await shot("open");
    await ev(`(() => { const real = window.fetch; window.fetch = async (u, o) => String(u).includes('/undo') ? new Response(JSON.stringify({ restored: ['results/run_0.json'], conflicts: [] })) : real(u, o); ${card}.querySelector('[data-undo]').click(); })()`);
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(await ev(`[${card}.querySelector('details').open, ${card}.querySelectorAll('.frow.undone').length, ${card}.textContent.includes('Restored 1 file')]`), [true, 1, true]);
    await ev(`${card}.querySelector('summary').click()`); await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(await ev(`[pinned, document.querySelector('#jump').style.display]`), [true, "none"], "closed again: the chat follows its end");
    // Only commands, nothing changed: there is nothing to show. When changes could not be looked for, that is said.
    await put({ id: "c2", files: [], commands: ["ls"], watched: true });
    assert.equal(await ev(`document.querySelectorAll('.card.changes').length`), 0);
    await put({ id: "c3", files: [], commands: ["ls"], watched: false, unwatched: "the folder is too large" });
    assert.match(await ev(`${card}.textContent`), /Only changes made through tools are listed: the folder is too large/);
  } finally { await b.close().catch(() => {}); await srv.close?.(); await stub.close?.(); }
});
