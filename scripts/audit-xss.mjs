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
  await ev(`document.querySelector('#sessions .sess').click()`); await sleep(1200);
  await report("open the hostile task (messages, tool call, tool result, todos)");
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
} finally { await b.close(); await srv.close(); await stub.close(); fs.rmSync(root, { recursive: true, force: true }); }
process.exit(bad ? 1 : 0);
