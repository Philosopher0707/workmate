// Real-browser check of sub-agents (knowledge/glass-box-design.md, acceptance 1): two live sub-agents with their own
// steps, Watch one, Stop the other, the report the main agent received, and after a reload the same card from history;
// plus the Activity panel and the context sheet. Run: node scripts/ui-check-subagents.mjs (needs Chrome/Chromium).
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
const W = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "wm-ui-"));
process.env.WORKMATE_HOME = path.join(root, "home"); process.env.WORKMATE_BROWSER_USE = "0";
const ws = path.join(root, "ws"); fs.mkdirSync(path.join(ws, ".workmate", "memory"), { recursive: true });
fs.writeFileSync(path.join(ws, "alpha.txt"), "alpha facts");
fs.writeFileSync(path.join(ws, ".workmate", "memory", "MEMORY.md"), "Reports go in out/.\n");
const { stubModel, testConfig } = await import(`${W}/test/helpers.js`);
const { startServer } = await import(`${W}/src/server.js`);
const { BrowserSession } = await import(`${W}/src/browser.js`);
const isChild = (b) => b.messages[0].content.includes("<subagent>");
const stub = await stubModel((body) => {
  if (isChild(body)) {
    const p = body.messages[1].content;
    if (p.includes("beta")) return { content: "never shown", delayMs: 20000 };
    return body.messages.at(-1).role === "tool" ? { content: "report alpha: <b>bold</b> facts", delayMs: 1500, usage: { prompt_tokens: 900, completion_tokens: 40, cost: 0.0002 } } : { toolCalls: [{ name: "read_file", args: { path: "alpha.txt" } }], delayMs: 600, usage: { prompt_tokens: 800, completion_tokens: 20, cost: 0.0001 } };
  }
  return body.messages.at(-1).role === "tool" ? { content: "Combined the findings." } : { toolCalls: [{ name: "task", args: { tasks: [{ description: "alpha research", prompt: "find alpha" }, { description: "beta research", prompt: "find beta" }] } }] };
});
const srv = await startServer({ workspace: ws, config: testConfig(stub.apiBase), port: 0, scheduler: false, mcp: false, channels: false });
const b = new BrowserSession({ headless: true, profileDir: path.join(root, "profile") });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (js, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await b.evaluate(js)) return true; await sleep(100); } throw new Error("timeout " + js); };
let ok = true;
let w = null; // the sub-agent window (a second browser)
const check = (name, got, want) => { const pass = JSON.stringify(got) === JSON.stringify(want); ok &&= pass; console.log(pass ? "ok  " : "FAIL", name, pass ? "" : JSON.stringify(got)); };
const row = (d) => `[...document.querySelectorAll('.srow')].find((r) => r.querySelector('.sdesc').textContent === '${d}')`;
try {
  await b.navigate(srv.url); await sleep(1200);
  await b.evaluate(`document.querySelector('#input').value = 'research two things'; document.querySelector('#send').click()`);
  await until(`document.querySelectorAll('.subcard .srow').length === 2`);
  check("both sub-agents shown before they finish", await b.evaluate(`[...document.querySelectorAll('.srow .sdesc')].map((x) => x.textContent)`), ["alpha research", "beta research"]);
  await until(`document.querySelector('#runbar').classList.contains('on') && /sub-agent/.test(document.querySelector('#runbar .ph').textContent)`);
  check("status bar says sub-agents are working", true, true);
  await until(`${row("alpha research")}.querySelector('.slog .tool')`);
  await b.evaluate(`${row("alpha research")}.querySelector('[data-watch]').click()`);
  check("watching alpha shows its own step", await b.evaluate(`${row("alpha research")}.querySelector('.slog .tool .what').textContent`), "Read alpha.txt");
  // Open in window (knowledge/subagent-window-design.md D1): the button asks for the sub-agent's own page; that page,
  // opened in a second browser while the run goes on, shows the same sub-agent live and then its report.
  await b.evaluate(`window.__opened = []; window.open = (u, n) => { window.__opened.push([u, n]); return null; }; ${row("beta research")}.querySelector('[data-win]').click()`);
  const [winUrl, winName] = (await b.evaluate(`JSON.stringify(window.__opened[0])`)).length ? JSON.parse(await b.evaluate(`JSON.stringify(window.__opened[0])`)) : [];
  const betaSub = await b.evaluate(`${row("beta research")}.dataset.sub`);
  const taskId = await b.evaluate(`state.session.id`);
  check("Open in window asks for the sub-agent's page, one window per sub-agent", [winUrl, /^wmsub_/.test(winName)], [`/?task=${encodeURIComponent(taskId)}&sub=${encodeURIComponent(betaSub)}`, true]);
  const alphaSub = await b.evaluate(`${row("alpha research")}.dataset.sub`);
  w = new BrowserSession({ headless: true, profileDir: path.join(root, "profile-w") });
  await w.navigate(`${srv.url.replace(/\/$/, "")}/?task=${encodeURIComponent(taskId)}&sub=${encodeURIComponent(alphaSub)}`);
  const wuntil = async (js, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await w.evaluate(js)) return true; await sleep(100); } throw new Error("timeout (window) " + js); };
  await wuntil(`document.querySelectorAll('.srow').length === 1 && !!document.querySelector('.srow .slog .tool')`);
  check("the window shows only that sub-agent, opened, with its step", await w.evaluate(`[document.querySelector('.sdesc').textContent, document.querySelector('.slog .tool .what').textContent, !document.querySelector('#sessions'), !document.querySelector('[data-win]')]`), ["alpha research", "Read alpha.txt", true, true]);
  check("the window is named after the sub-agent", await w.evaluate(`document.title`), "🤖 alpha research · WorkMate");
  check("the child's step is not in the main log", await b.evaluate(`[...document.querySelectorAll('#log > .tool .what')].map((x) => x.textContent)`), ["Delegated 2 tasks to sub-agents"]);
  check("Stop is offered for a running sub-agent", await b.evaluate(`!${row("beta research")}.querySelector('[data-stop]').hidden`), true);
  await b.evaluate(`${row("beta research")}.querySelector('[data-stop]').click()`);
  await until(`${row("beta research")}.querySelector('.sstat').textContent === 'stopped by you'`);
  check("beta stopped by you", true, true);
  await until(`!!document.querySelector('.runsum')`, 20000);
  check("alpha done with its numbers", await b.evaluate(`${row("alpha research")}.querySelector('.sstat').textContent + ' | ' + /2 turns · 1 step/.test(${row("alpha research")}.querySelector('.snums').textContent)`), "done | true");
  check("its report is what the main agent received, as text", await b.evaluate(`${row("alpha research")}.querySelector('.sreport .msg').textContent.includes('report alpha: <b>bold</b> facts')`), true);
  check("run summary line", await b.evaluate(`/^✓ Finished in/.test(document.querySelector('.runsum').textContent)`), true);
  await wuntil(`!document.querySelector('.sreport').hidden`);
  check("the window gets the report when the sub-agent ends", await w.evaluate(`[document.querySelector('.sstat').textContent, document.querySelector('.sreport .msg').textContent.includes('report alpha: <b>bold</b> facts')]`), ["done", true]);
  await w.navigate(`${srv.url.replace(/\/$/, "")}/?task=${encodeURIComponent(taskId)}&sub=${encodeURIComponent(alphaSub)}`);
  await wuntil(`!!document.querySelector('.srow .slog .tool') && !document.querySelector('.sreport').hidden`);
  check("reopened after the run, the window shows the kept record", await w.evaluate(`[document.querySelector('.sstat').textContent, document.querySelector('.slog .tool .what').textContent, document.querySelector('.sprompt pre').textContent]`), ["done", "Read alpha.txt", "find alpha"]);
  await w.navigate(`${srv.url.replace(/\/$/, "")}/?task=${encodeURIComponent(taskId)}&sub=nope`);
  await wuntil(`/nothing of it was kept/.test(document.body.textContent)`);
  check("an unknown sub-agent says so", true, true);
  check("status bar gone after the run", await b.evaluate(`document.querySelector('#runbar').classList.contains('on')`), false);

  // After a reload: the same card from history, transcripts on demand.
  await b.navigate(srv.url); await sleep(1200);
  await b.evaluate(`document.querySelector('#sessions .item[data-id]').click()`);
  await until(`document.querySelectorAll('.subcard .srow').length === 2`);
  check("history: same rows and outcomes", await b.evaluate(`[...document.querySelectorAll('.srow')].map((r) => r.querySelector('.sdesc').textContent + ':' + r.querySelector('.sstat').textContent)`), ["alpha research:done", "beta research:stopped by you"]);
  check("history: no Stop on a finished task", await b.evaluate(`[...document.querySelectorAll('.srow [data-stop]')].every((x) => x.hidden)`), true);
  await b.evaluate(`${row("alpha research")}.querySelector('[data-watch]').click()`);
  await until(`${row("alpha research")}.querySelector('.slog .tool')`);
  check("history: its work loads from the kept transcript", await b.evaluate(`${row("alpha research")}.querySelector('.slog .tool .what').textContent + ' ' + ${row("alpha research")}.querySelector('.slog .tool .st').textContent`), "Read alpha.txt ✓");
  check("history: the asked prompt", await b.evaluate(`${row("alpha research")}.querySelector('.sprompt pre').textContent`), "find alpha");

  // Activity panel and the context sheet.
  await b.evaluate(`document.querySelector('#openActivity').click()`);
  await until(`document.querySelectorAll('#actBody .aent').length > 3`);
  const act = await b.evaluate(`document.querySelector('#actBody').textContent`);
  check("activity lists model calls, the sub-agents and the end", [/Model call 1/.test(act), /Sub-agent “alpha research” · done/.test(act), /Sub-agent “beta research” · stopped by you/.test(act), /Run completed/.test(act)], [true, true, true, true]);
  await b.evaluate(`document.querySelector('#actFilters [data-f=subs]').click()`); await sleep(400);
  check("filter: sub-agents only", await b.evaluate(`[...document.querySelectorAll('#actBody .aent')].every((x) => x.textContent.includes('Sub-agent'))`), true);
  await b.evaluate(`document.querySelector('#openContext').click()`);
  await until(`document.querySelector('#ctxBody').textContent.includes('Instructions')`);
  check("context sheet names the memory file and the tools", await b.evaluate(`[document.querySelector('#ctxBody').textContent.includes('MEMORY.md'), [...document.querySelectorAll('#ctxBody .tchips span')].some((x) => x.textContent === 'task')]`), [true, true]);
  await b.evaluate(`[...document.querySelectorAll('#ctxBody .ctx-sec')].find((d) => d.textContent.includes('Your memory files')).open = true`);
  check("the memory section shows the exact text sent", await b.evaluate(`[...document.querySelectorAll('#ctxBody .ctx-sec')].find((d) => d.textContent.includes('Your memory files')).querySelector('pre').textContent.includes('Reports go in out/.')`), true);
  if (process.env.SHOT) fs.writeFileSync(process.env.SHOT, Buffer.from(await b.screenshot?.() || "", "base64"));
} finally { await w?.close(); await b.close(); await srv.close(); await stub.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
process.exit(ok ? 0 : 1);
