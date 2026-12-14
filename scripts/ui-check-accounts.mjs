// Real-browser check of the Accounts sheet and Run on, with real mouse and keyboard and hit-testing, against a
// test daemon with fake agent CLIs (sign-in in dry-run). LIGHT=1 for the light theme; SHOTS=<dir> for screenshots.
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
const W = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const SP = process.env.SHOTS || os.tmpdir(); // screenshots go here
const root = fs.mkdtempSync(path.join(os.tmpdir(), "wm-ui-"));
process.env.WORKMATE_HOME = path.join(root, "home"); process.env.WORKMATE_BROWSER_USE = "0"; process.env.WORKMATE_SIGNIN_DRYRUN = "1";
const ws = path.join(root, "ws"); fs.mkdirSync(ws);
// A recorded engine-update check (src/engine-updates.js), so the sheet shows "update available" and "up to date" lines.
fs.mkdirSync(process.env.WORKMATE_HOME, { recursive: true });
fs.writeFileSync(path.join(process.env.WORKMATE_HOME, "engine-updates.json"), JSON.stringify({ checkedAt: Date.now() - 3600000, engines: {
  claude: { label: "Claude Code", installed: "2.1.292", latest: "2.1.330", via: "brew", brewCask: "claude-code", canUpdate: true, behind: true },
  codex: { label: "Codex", installed: "0.166.0", latest: "0.166.0", via: "brew", brewCask: "codex", canUpdate: true, behind: false } } }));
const { stubModel, testConfig } = await import(`${W}/test/helpers.js`);
const { startServer } = await import(`${W}/src/server.js`);
const { envFor, getAccount, listAccounts } = await import(`${W}/src/accounts.js`);
const { BrowserSession } = await import(`${W}/src/browser.js`);
const stub = await stubModel([{ content: "from workmate" }]);
const FIX = `${W}/test/fixtures`;
const srv = await startServer({ workspace: ws, config: { ...testConfig(stub.apiBase), claudeBin: `${FIX}/fake-claude.cjs`, codexBin: `${FIX}/fake-codex.cjs`, workbuddyCli: `${FIX}/fake-codebuddy.cjs`, antigravityBin: `${FIX}/fake-agy.cjs` }, port: 0, scheduler: false, mcp: false, channels: false });
const b = new BrowserSession({ headless: true, profileDir: path.join(root, "profile") });
const ev = (js) => b.evaluate(js); const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const click = async (sel) => {
  await ev(`document.querySelector(${JSON.stringify(sel)})?.scrollIntoView({ block: "center", behavior: "instant" })`); await sleep(50); await sleep(80);
  // Scrolled into view first, as a person would (the sheet scrolls once it holds more engines).
  await ev(`document.querySelector(${JSON.stringify(sel)})?.scrollIntoView({ block: "center", behavior: "instant" })`); await sleep(50);
  // Measured until the layout holds still (bounded: 20 tries, 2 s); a button that stays covered still fails.
  // 2026-12-14: one run in five measured while the sheet's form was still laying out and saw the dialog itself.
  let r, x, y, clickable = false;
  // Each try scrolls again: under load the sheet can re-render after the first scroll and move the button out of view.
  for (let i = 0; i < 20 && !clickable; i++) {
    if (i) { await sleep(100); await ev(`document.querySelector(${JSON.stringify(sel)})?.scrollIntoView({ block: "center", behavior: "instant" })`); }
    r = JSON.parse(await ev(`JSON.stringify(document.querySelector(${JSON.stringify(sel)})?.getBoundingClientRect() || null)`));
    if (!r) throw new Error("missing " + sel);
    x = r.x + r.width / 2; y = r.y + r.height / 2;
    clickable = await ev(`document.querySelector(${JSON.stringify(sel)}).contains(document.elementFromPoint(${x}, ${y}))`);
  }
  if (!clickable) throw new Error("button " + JSON.stringify(r) + " dialog " + await ev(`JSON.stringify(document.querySelector('#accountsDialog').getBoundingClientRect())`) + " vh " + await ev(`innerHeight`) + " not clickable " + sel + " covered by " + await ev(`(() => { const e = document.elementFromPoint(${x}, ${y}); return e ? e.outerHTML.slice(0, 160) : "nothing"; })()`) + " at " + Math.round(x) + "," + Math.round(y));
  for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await b.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: type === "mouseMoved" ? 0 : 1 });
};
const type = async (text) => b.send("Input.insertText", { text });
const shot = async (name) => fs.writeFileSync(path.join(SP, name), Buffer.from((await b.screenshot()).split(",")[1], "base64"));
const until = async (js, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await ev(js)) return true; await sleep(100); } throw new Error("timeout " + js); };
try {
  await b.navigate(srv.url); await sleep(300);
  if (process.env.LIGHT) await b.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
  await sleep(1200);
  await click("#openAccounts");
  await until("document.querySelector('#accountsDialog').open && document.querySelectorAll('.ecard').length === 7");
  await until(`document.querySelector('.acct[data-id="claude:system"] .sub').textContent.includes('me@example.com')`);
  console.log("1 cards:", await ev("[...document.querySelectorAll('.ecard .name')].map(e=>e.textContent).join(' | ')"));
  console.log("2 claude built-in row:", await ev(`document.querySelector('.acct[data-id="claude:system"]').innerText.replace(/\\n+/g,' | ')`));
  const upd = await ev(`JSON.stringify({ head: document.querySelector('.upd-head')?.innerText, claude: document.querySelector('.ecard[data-engine="claude"] .upd')?.innerText, codex: document.querySelector('.ecard[data-engine="codex"] .upd')?.innerText })`);
  console.log("2b engine updates:", upd);
  const u = JSON.parse(upd);
  if (!/2\.1\.292 → 2\.1\.330/.test(u.claude || "") || !/Update now/.test(u.claude || "") || !/Up to date/.test(u.codex || "") || !/1 h ago/.test(u.head || "")) throw new Error("engine update lines wrong: " + upd);
  await shot("acc-1-sheet.png");
  await click(".ecard[data-engine=claude] [data-add]"); await sleep(150);
  await type("Work");
  await click(".ecard[data-engine=claude] [data-form] button[type=submit]");
  await until("[...document.querySelectorAll('.ecard[data-engine=claude] .acct')].length === 2");
  const work = listAccounts().find((a) => a.label === "Work");
  console.log("3 after create, toast:", await ev("document.querySelector('#toastText').textContent"));
  await click(`.acct[data-id="${work.id}"] [data-act=check]`);
  await until(`document.querySelector('.acct[data-id="${work.id}"] .dot').classList.contains('signed_out')`);
  console.log("4 new account checked:", await ev(`document.querySelector('.acct[data-id="${work.id}"]').innerText.replace(/\\n+/g,' | ')`));
  fs.writeFileSync(path.join(envFor(work).CLAUDE_CONFIG_DIR, "signed-in"), "1"); // what signing in leaves behind
  await click(`.acct[data-id="${work.id}"] [data-act=check]`);
  await until(`document.querySelector('.acct[data-id="${work.id}"] .dot').classList.contains('ok')`);
  await click(`.acct[data-id="${work.id}"] [data-act=default]`);
  await until(`!!document.querySelector('.acct[data-id="${work.id}"] .pill.def')`);
  console.log("5 signed in + default:", await ev(`document.querySelector('.acct[data-id="${work.id}"]').innerText.replace(/\\n+/g,' | ')`));
  await ev("document.querySelector('.sheet-body').scrollTop = 0"); await sleep(100);
  await shot(process.env.LIGHT ? "acc-2-light.png" : "acc-2-claude-work.png");
  await click("#accClose"); await sleep(200);
  await click("#runOn"); await until("!!document.querySelector('.pop')");
  await shot("acc-3-runon.png");
  console.log("6 run-on groups:", await ev("[...document.querySelectorAll('.pop .grp')].map(g=>g.innerText.replace(/\\n/g,' ')).join(' | ')"));
  await click(`.pop button.opt[data-a="${work.id}"]`); await sleep(300);
  console.log("7 composer shows:", await ev("document.querySelector('#runOn').innerText.replace(/\\n/g,' ')"));
  await ev("document.querySelector('#input').value = 'read the note'"); await click("#send");
  await until("document.querySelector('#log').innerText.includes('hello (default)')");
  const call = JSON.parse(fs.readFileSync(path.join(ws, "fake-claude-call.json"), "utf8"));
  console.log("8 task ran with the Work folder:", call.env.CLAUDE_CONFIG_DIR === envFor(work).CLAUDE_CONFIG_DIR);
  // An OpenCode Zen key: the provider list fills the base URL, and the model is kept with the key.
  await click("#acctBtn").catch(() => ev("openAccounts()")); await until("document.querySelector('#accountsDialog').open");
  await click(".ecard[data-engine=workmate] [data-add]"); await sleep(150);
  await ev(`(() => { const f = document.querySelector(".ecard[data-engine=workmate] [data-form]"); f.label.value = "Zen"; f.provider.value = "https://opencode.ai/zen/v1"; f.provider.dispatchEvent(new Event("change", { bubbles: true })); f.apiKey.value = "zen-ui-key-1234567"; f.model.value = "big-pickle"; })()`);
  console.log("9 Zen form hides the base URL field:", await ev(`document.querySelector(".ecard[data-engine=workmate] [data-form] [name=apiBase]").style.display === "none"`));
  await click(".ecard[data-engine=workmate] [data-form] button[type=submit]");
  await until(`[...document.querySelectorAll('.ecard[data-engine=workmate] .acct')].some((r) => r.innerText.includes('model big-pickle'))`, 15000);
  const zen = listAccounts().find((a) => a.label === "Zen");
  console.log("10 Zen account stored:", JSON.stringify([zen?.apiBase, zen?.model]));
} finally { await b.close(); await srv.close(); await stub.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
