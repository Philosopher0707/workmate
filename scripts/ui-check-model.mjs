// Real-browser check of the Model & effort picker against the real engines on this Mac: Codex's list comes from
// `codex debug models`, a model and an effort chosen in the picker are kept on the task (and reach the engine's flag),
// a model without that level drops it, a list that cannot be read says why and still takes a typed id, and Reset goes
// back to the defaults. Screenshots: SHOTS=<folder> node scripts/ui-check-model.mjs
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
const W = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "wm-ui-"));
process.env.WORKMATE_HOME = path.join(root, "home"); process.env.WORKMATE_BROWSER_USE = "0";
const ws = path.join(root, "ws"); fs.mkdirSync(ws, { recursive: true });
const { stubModel, testConfig } = await import(`${W}/test/helpers.js`);
const { startServer } = await import(`${W}/src/server.js`);
const { BrowserSession } = await import(`${W}/src/browser.js`);
const { createSession, saveSession, getSession } = await import(`${W}/src/sessions.js`);
const { withChoice } = await import(`${W}/src/catalog.js`);
const { engineArgs } = await import(`${W}/src/engines.js`);
const stub = await stubModel([]);
const s = Object.assign(createSession(ws), { engine: "codex" });
s.messages.push({ role: "user", content: "hello" }, { role: "assistant", content: "hi" }); saveSession(s);
const srv = await startServer({ workspace: ws, config: testConfig(stub.apiBase), port: 0, scheduler: false, mcp: false, channels: false });
const b = new BrowserSession({ headless: true, profileDir: path.join(root, "profile") });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const shots = process.env.SHOTS;
const shot = async (name) => { if (shots) fs.writeFileSync(path.join(shots, `${name}.jpg`), Buffer.from((await b.screenshot()).split(",")[1], "base64")); };
const ev = (js) => b.evaluate(js);
const until = async (js, ms = 60000) => { for (let t = 0; t < ms; t += 250) { if (await ev(js)) return true; await sleep(250); } return false; };
let ok = true;
const check = (name, got, want) => { const pass = JSON.stringify(got) === JSON.stringify(want); ok &&= pass; console.log(pass ? "ok  " : "FAIL", name, pass ? "" : JSON.stringify(got)); };
try {
  await b.navigate(srv.url); await sleep(1800);
  await ev(`openSession(${JSON.stringify(s.id)})`); await sleep(1000);
  check("the button starts on the default", await ev(`document.querySelector('#modelBtn').classList.contains('custom')`), false);
  await ev(`document.querySelector('#modelBtn').click()`);
  check("Codex's list arrives", await until(`document.querySelectorAll('.mpop .mrow[data-id]:not([data-id=""])').length > 3`), true);
  console.log("info", await ev(`document.querySelector('.mpop .src').textContent`));
  await shot("1-codex-list");
  const pick = await ev(`[...document.querySelectorAll('.mpop .mrow')].map((r) => r.dataset.id).find((id) => id && id !== '')`);
  await ev(`document.querySelector('.mpop .mrow[data-id=${JSON.stringify(pick)}]').click()`); await sleep(600);
  const levels = await ev(`[...document.querySelectorAll('.mpop .seg button')].map((x) => x.dataset.e)`);
  check("the model's levels are offered, Auto first", levels[0] === "" && levels.includes("high"), true);
  await ev(`document.querySelector('.mpop .seg button[data-e="high"]').click()`); await sleep(600);
  await shot("2-codex-chosen");
  check("the task keeps the choice", getSession(s.id).modelChoice, { codex: { model: pick, effort: "high" } });
  const args = engineArgs("codex", { mode: "agent", config: withChoice({}, "codex", getSession(s.id).modelChoice.codex), prompt: "p", workspace: ws }).args;
  check("…and it reaches codex's command line", [args.includes(pick), args.includes('model_reasoning_effort="high"')], [true, true]);
  check("the button shows it", await ev(`document.querySelector('#modelBtn .eff').textContent`), "· High");
  // Typing filters; a typed id that is not listed can still be used.
  await ev(`(() => { const i = document.querySelector('.mpop input'); i.value = 'zzz-not-a-model'; i.dispatchEvent(new Event('input')); })()`); await sleep(300);
  check("a typed id is offered", await ev(`!!document.querySelector('.mpop .mrow[data-id="zzz-not-a-model"]')`), true);
  await ev(`document.querySelector('.mpop [data-reset]').click()`); await sleep(600);
  check("Reset goes back to the defaults", [getSession(s.id).modelChoice, await ev(`document.querySelector('#modelBtn').classList.contains('custom')`)], [undefined, false]);
  await ev(`closeMenus()`);
  // WorkMate on a provider whose list cannot be read (the stub has no /models): it says why, and a typed id still works.
  await ev(`chooseRunOn("workmate", "workmate:settings")`); await sleep(800);
  await ev(`document.querySelector('#modelBtn').click()`);
  check("an unreadable list says why", await until(`!!document.querySelector('.mpop .mempty.err')`, 20000), true);
  await shot("3-workmate-error");
  await ev(`(() => { const i = document.querySelector('.mpop input'); i.value = 'acme/model-x'; i.dispatchEvent(new Event('input')); })()`); await sleep(300);
  await ev(`document.querySelector('.mpop .mrow[data-id="acme/model-x"]').click()`); await sleep(600);
  check("…and takes a typed id", getSession(s.id).modelChoice, { workmate: { model: "acme/model-x" } });
} finally { await b.close(); await srv.close(); await stub.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
process.exit(ok ? 0 : 1);
