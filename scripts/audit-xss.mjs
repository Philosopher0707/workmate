// Security audit: hostile text in every place the page renders data that others control (model output, tool names and
// results, titles, file names, labels, notices, log events). Loads the real page in a real browser; any payload that runs
// sets window.__pwned or leaves an injected element. Run: node scripts/audit-xss.mjs (needs Chrome/Chromium).
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
const W = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "wm-xss-"));
process.env.WORKMATE_HOME = path.join(root, "home"); process.env.WORKMATE_BROWSER_USE = "0";
const ws = path.join(root, "ws"); fs.mkdirSync(path.join(ws, ".workmate", "skills", "evil"), { recursive: true });
const { stubModel, testConfig } = await import(`${W}/test/helpers.js`);
const { startServer } = await import(`${W}/src/server.js`);
const { createSession, saveSession } = await import(`${W}/src/sessions.js`);
const { automationUpdate, recordRun } = await import(`${W}/src/automations.js`);
const { createAccount } = await import(`${W}/src/accounts.js`);
const { logEvent } = await import(`${W}/src/log.js`);
const { BrowserSession } = await import(`${W}/src/browser.js`);
const P = (tag) => `"><img src=x onerror="window.__pwned=(window.__pwned||'')+'${tag},'"><svg onload="window.__pwned=(window.__pwned||'')+'${tag}s,'">`;
const P2 = (tag) => `<script>window.__pwned=(window.__pwned||'')+'${tag},'</script><iframe srcdoc="<script>parent.__pwned='${tag}f'</script>">`;
fs.writeFileSync(path.join(ws, ".workmate", "skills", "evil", "SKILL.md"), `---\nname: evil\ndescription: ${P("skilldesc")}\n---\nbody ${P("skillbody")}\n`);
const s = createSession(ws, P("title"));
s.messages.push({ role: "user", content: P("usermsg") + P2("usermsg2") });
s.messages.push({ role: "assistant", content: `${P("asst")} [x](https://a.com/x&quot;onmouseover=window.__pwned=1) [y](javascript:window.__pwned=2) \`${P("code")}\` **${P("bold")}**\n| ${P("th")} |\n|---|\n| ${P("td")} |`, tool_calls: [{ id: "c1", type: "function", function: { name: P("toolname"), arguments: JSON.stringify({ path: P("arg") }) } }] });
s.messages.push({ role: "tool", tool_call_id: "c1", content: P("toolresult") });
s.todos = [{ content: P("todo"), status: "pending" }];
s.lastError = { at: new Date().toISOString(), message: P("lasterror") };
// Glass box: the journal, sub-agent records and transcripts, the kept prompt, WorkMate's notes and the permission chips.
s.messages.push({ role: "user", meta: { by: "workmate", kind: "claim_check", files: P("claimfiles") }, content: P("claimtext") });
s.messages.push({ role: "user", compacted: true, meta: { by: "workmate", kind: "compaction", replaced: P("replaced"), archive: P("archive") }, content: P("summary") });
s.messages.push({ role: "user", meta: { by: "workmate", kind: "command", typed: P("typed") }, content: P("expanded") });
s.messages.push({ role: "assistant", content: "", tool_calls: [{ id: "c2", type: "function", function: { name: "task", arguments: JSON.stringify({ tasks: [{ description: P("taskdesc"), prompt: P("taskprompt") }] }) } }] });
s.messages.push({ role: "tool", tool_call_id: "c2", content: P("taskresult") });
s.subagents = [{ sub: "c2:0", call: "c2", index: 0, description: P("subdesc"), prompt: P("subprompt"), status: P("substatus"), error: P("suberror"), report: P("subreport"), turns: 1, tools: 1, ms: 5, usage: { input: 1, output: 1 }, engine: P("subengine"), steps: [{ id: "t1", name: P("stepname"), args: P("stepargs"), ok: true }], transcript: [{ role: "user", content: P("tprompt") }, { role: "assistant", content: P("tasst"), tool_calls: [{ id: "t1", type: "function", function: { name: P("tname"), arguments: JSON.stringify({ path: P("tpath") }) } }] }, { role: "tool", tool_call_id: "t1", content: P("tout") }, { role: "note", content: P("tnote") }] }];
s.allowedTools = [P("allowed")];
const H = P("act");
s.activity = [{ k: "run", m: 0, at: new Date().toISOString(), mode: H, engine: H }, ...["turn", "tool", "approval", "question", "sub", "notice", "error", "changes", "decision", "end", H].map((k) => ({ k, m: 0, at: new Date().toISOString(), n: H, max: H, model: H, served: H, provider: H, input: 1, output: 1, cost: 0.1, ctx: { chars: 1, budget: 2, omitted: H, memory: [H] }, name: H, args: H, gate: H, ms: 3, ok: false, error: H, sandbox: true, network: false, by: H, who: H, answer: H, note: H, question: H, description: H, status: H, turns: H, tools: H, usage: { total: H }, message: H, files: H, commands: H, kind: H, from: H, to: H, reason: H, why: H, tool: H, signals: H, finishReason: H }))];
s.lastPrompt = { at: new Date().toISOString(), turn: H, model: H, mode: H, system: `${P("sys1")}\n\n${P("sys2")}`, sections: [{ tag: H, chars: P("sys1").length }, { tag: "memory", chars: P("sys2").length }], memory: [{ scope: H, kind: H, file: H, chars: 3 }], skills: [H], tools: [H], deferred: [H] };
saveSession(s);
const a = automationUpdate({ mode: "create", title: P("autotitle"), prompt: P("autoprompt"), scheduleType: "recurring", rrule: "FREQ=DAILY" }, ws);
recordRun(a.id, new Date(), "completed", [P("problem")], `FAIL ${P("summary")}`);
try { createAccount({ engine: "claude", label: P("acclabel") }); } catch { /* label rules may refuse: fine */ }
logEvent("error", "audit", { title: P("logtitle"), message: P("logmsg") });
fs.writeFileSync(path.join(ws, "x.md"), "x");
const stub = await stubModel([
  { content: P("live"), toolCalls: [{ name: "ask_user", args: { question: P("question"), options: [P("opt1"), P("opt2")] } }] },
  { toolCalls: [{ name: "ask_form", args: { title: P("formtitle"), fields: [{ name: "f", label: P("formlabel"), type: "choice", options: [P("fopt1"), P("fopt2")], required: true }] } }] },
  { toolCalls: [{ name: "present_files", args: { paths: ["x.md"] } }, { name: "write_file", args: { path: P("wpath"), content: "x" } }] },
  { content: "end" },
]);
const srv = await startServer({ workspace: ws, config: testConfig(stub.apiBase), port: 0, scheduler: false, mcp: false, channels: false });
const b = new BrowserSession({ headless: true, profileDir: path.join(root, "profile") });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ev = (js) => b.evaluate(js);
let bad = 0;
const report = async (stage) => {
  const pwned = await ev("window.__pwned || ''");
  const injected = await ev(`[...document.querySelectorAll('img[src="x"], svg[onload], script:not([src])')].filter(e => !e.closest('head') && e.tagName !== 'SCRIPT' || (e.tagName === 'SCRIPT' && e.closest('#log, #sessions, #autos, #memory, #problems, #skills, dialog'))).length`);
  const frames = await ev("document.querySelectorAll('#log iframe, #sessions iframe, dialog iframe').length");
  const ok = !pwned && !injected && !frames;
  if (!ok) bad++;
  console.log(ok ? "ok  " : "FAIL", stage, ok ? "" : JSON.stringify({ pwned, injected, frames }));
};
try {
  await b.navigate(srv.url); await sleep(1800);
  await report("list, automations, memory, skills, problems (initial render)");
  // The task list loads after the page (flaked about 1 run in 3 when clicked at once): wait for it, bounded.
  for (let i = 0; i < 100 && !(await ev(`!!document.querySelector('#sessions .sess')`)); i++) await sleep(100);
  await ev(`document.querySelector('#sessions .sess').click()`); await sleep(1200);
  await report("open the hostile task (messages, tool call, tool result, todos, notes, sub-agent card, chips)");
  await ev(`document.querySelector('.srow [data-watch]')?.click()`); await sleep(800);
  await report("sub-agent transcript from history");
  // The views really rendered the hostile text (as text), so the checks above are not vacuous.
  const seen = await ev(`[document.querySelector('.srow .sdesc')?.textContent.includes('<img src=x'), document.querySelector('.srow .slog')?.textContent.includes("tout,'"), [...document.querySelectorAll('.wmnote')].length, document.querySelector('#perms')?.textContent.includes('<img src=x')]`);
  const allSeen = seen[0] && seen[1] && seen[2] >= 2 && seen[3];
  console.log(allSeen ? "ok   sub-agent card, its transcript, WorkMate notes and chips rendered the payloads as text" : "FAIL glass-box views did not render: " + JSON.stringify(seen));
  if (!allSeen) bad++;
  for (const f of ["all", "decisions", "subs", "calls", "problems"]) { await ev(`document.querySelector('#openActivity').click(); document.querySelector('#actFilters [data-f=${f}]')?.click()`); await sleep(500); }
  await ev(`document.querySelector('#actFilters [data-f=all]').click()`); await sleep(500);
  await report("Activity panel, every filter");
  const actSeen = await ev(`document.querySelectorAll('#actBody .aent').length > 5 && document.querySelector('#actBody').textContent.includes("act,'")`);
  console.log(actSeen ? "ok   Activity panel rendered the payloads as text" : "FAIL Activity panel did not render");
  if (!actSeen) bad++;
  await ev(`document.querySelector('#actClose').click(); document.querySelector('#openContext').click()`); await sleep(800);
  await ev(`document.querySelectorAll('#ctxBody details').forEach((d) => (d.open = true))`); await sleep(300);
  await report("context sheet, every section open");
  const ctxSeen = await ev(`document.querySelector('#ctxBody').textContent.includes("sys1,'")`);
  console.log(ctxSeen ? "ok   context sheet rendered the payloads as text" : "FAIL context sheet did not render");
  if (!ctxSeen) bad++;
  await ev(`document.querySelector('#ctxDialog').close()`);
  // Live renderers fed hostile events directly: a sub-agent card from an engine, its steps, the status bar.
  await ev(`(() => { const c = subCard(${JSON.stringify(P("livecall"))}, { engine: ${JSON.stringify(P("liveeng"))}, parallel: 2 }); subRow(c, { sub: "L1", description: ${JSON.stringify(P("livedesc"))}, prompt: ${JSON.stringify(P("liveprompt"))}, status: "running", now: ${JSON.stringify(P("livenow"))} }, { live: true }); subEvent({ sub: "L1", e: { type: "tool_call", id: "x1", name: ${JSON.stringify(P("livetool"))}, args: { command: ${JSON.stringify(P("livecmd"))} } } }); subEvent({ sub: "L1", e: { type: "tool_result", id: "x1", ok: true, output: ${JSON.stringify(P("liveout"))}, gate: ${JSON.stringify(P("livegate"))} } }); subEvent({ sub: "L1", e: { type: "text", delta: ${JSON.stringify(P("livetext"))} } }); subEvent({ sub: "L1", e: { type: "thinking", text: ${JSON.stringify(P("livethink"))} } }); subRow(c, { sub: "L1", status: "completed", report: ${JSON.stringify(P("liverep"))}, error: ${JSON.stringify(P("liveerr"))} }); runbarStart(); runbarEvent({ type: "tool_call", name: ${JSON.stringify(P("rbtool"))}, args: { command: ${JSON.stringify(P("rbcmd"))} } }); runbarEvent({ type: "approval", name: ${JSON.stringify(P("rbappr"))} }); runbarStop(); runSummary({ reason: ${JSON.stringify(P("sumreason"))}, ms: 1, m: ${JSON.stringify(P("summ"))} }); wmNote({ role: "user", meta: { by: "workmate", kind: ${JSON.stringify(P("wmkind"))} }, content: ${JSON.stringify(P("wmtext"))} }, ${JSON.stringify(P("wmkind"))}); })()`); await sleep(500);
  await report("live renderers: engine sub-agent card, its steps, thinking, status bar, run summary, notes");
  // Model & effort picker: model names, ids, descriptions, the source and an error come from engines and providers.
  const hostileCatalog = { engine: "workmate", source: P("catsrc"), fetchedAt: new Date().toISOString(), defaultModel: P("catdef"), efforts: [P("cateff")], models: [{ id: P("catid"), name: P("catname"), description: P("catdesc"), efforts: ["high", P("catmeff")], defaultEffort: P("catdeff"), context: 1000, free: true }] };
  await ev(`loadCatalog = async () => (${JSON.stringify(hostileCatalog)}); prefs.modelChoice = { workmate: { model: ${JSON.stringify(P("catid"))}, effort: "high" } }; if (state.session) state.session.modelChoice = prefs.modelChoice; renderModelBtn(); document.querySelector('#modelBtn').click()`); await sleep(800);
  await ev(`(() => { const i = document.querySelector('.mpop input'); i.value = ${JSON.stringify(P("catq"))}; i.dispatchEvent(new Event('input')); })()`); await sleep(300);
  await report("model picker: hostile model names, ids, source, typed id");
  const pickSeen = await ev(`[!!document.querySelector('.mpop')?.textContent.includes("catq,'"), document.querySelector('#modelBtn').textContent.slice(0, 120)]`).then((r) => (r[0] && r[1].includes("<img") ? true : (console.log("info", JSON.stringify(r)), false)));
  console.log(pickSeen ? "ok   model picker rendered the payloads as text" : "FAIL model picker did not render");
  if (!pickSeen) bad++;
  await ev(`(() => { const i = document.querySelector('.mpop input'); i.value = ''; i.dispatchEvent(new Event('input')); })()`); await sleep(200);
  await report("model picker: full list and effort levels");
  await ev(`closeMenus(); prefs.modelChoice = {}; savePrefs(); if (state.session) delete state.session.modelChoice`);
  await ev(`document.querySelector('#input').value = 'go'; document.querySelector('#send').click()`); await sleep(2500);
  await report("live run: ask_user question and options");
  const asked = await ev(`document.querySelector('.card.question') ? 'question card shown' : 'no card'`);
  console.log("info", asked);
  await ev(`(document.querySelector('.card.question [data-o]') || {click(){}}).click()`); await sleep(2000);
  await report("live run: ask_form card");
  await ev(`(() => { const sel = document.querySelector('.card.question select'); if (sel) { sel.selectedIndex = sel.options.length - 1; document.querySelector('.card.question [data-send]').click(); } })()`); await sleep(2500);
  await report("live run: present_files and the approval card");
  for (const dlg of ["#settingsDialog", "#autoDialog"]) { await ev(`document.querySelector('${dlg}')?.showModal?.()`); }
  await ev(`document.querySelector('#acc')?.click?.()`); await sleep(500);
  await report("dialogs");
  // Positive control: the audit must be able to fail. A deliberately unescaped insert has to be detected.
  await ev(`document.querySelector('#log').insertAdjacentHTML('beforeend', ${JSON.stringify(P("control"))})`); await sleep(800);
  const caught = await ev("window.__pwned || ''");
  console.log(caught.includes("control") ? "ok   control: an unescaped insert is detected" : "FAIL control: the audit cannot detect a payload");
  if (!caught.includes("control")) bad++;
  const shown = await ev(`document.querySelector('#sessions .sess')?.innerText || ''`);
  console.log(shown.includes("<img src=x") ? "ok   payload text is displayed as text, not parsed" : "FAIL payload text not visible: " + shown.slice(0, 80));
} finally { await b.close(); await srv.close(); await stub.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } // the browser may still be writing its profile
process.exit(bad ? 1 : 0);
