// Design review pictures: the main screens of WorkMate in light and dark, wide and narrow, filled with made-up content
// (no real task is read). Use it to compare a design change before and after.
// Run: SHOTS=<folder> node scripts/ui-shots.mjs [scene ...]   (needs Chrome/Chromium; default folder: a temp folder)
// Scenes: empty, chat, chat-top, approval, accounts, settings, workspace, model, narrow, drawer, collapsed.
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
const W = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "wm-shots-"));
process.env.WORKMATE_HOME = path.join(root, "home"); process.env.WORKMATE_BROWSER_USE = "0";
// Engine CLIs the Accounts sheet starts get a home of their own (set once Chrome runs; Chrome needs the real one for
// its keychain): they report no sign-in, so no real account, email or key can reach a picture.
const fakeHome = path.join(root, "fakehome"); fs.mkdirSync(fakeHome);
const ws = path.join(root, "quarterly-report"); fs.mkdirSync(ws);
const out = process.env.SHOTS || fs.mkdtempSync(path.join(os.tmpdir(), "wm-shots-out-")); fs.mkdirSync(out, { recursive: true });
const { stubModel, testConfig } = await import(`${W}/test/helpers.js`);
const { startServer } = await import(`${W}/src/server.js`);
const { createSession, updateSessionMeta } = await import(`${W}/src/sessions.js`);
const { BrowserSession } = await import(`${W}/src/browser.js`);

// The sidebar: a few tasks in each group.
const titles = ["Summarise last week's sales calls", "Fix the failing invoice export", "Draft the Q4 board deck", "Clean up the customer CSV", "Research vector databases for search"];
const made = titles.map((t) => createSession(ws, t));
updateSessionMeta(made[2].id, { pinned: true });
const week = new Date(Date.now() - 6 * 86400e3);
for (const s of made.slice(3)) for (const f of fs.readdirSync(path.join(root, "home", "sessions"))) if (f.startsWith(s.id)) fs.utimesSync(path.join(root, "home", "sessions", f), week, week);

const stub = await stubModel([{ content: "done" }]);
const srv = await startServer({ workspace: ws, config: testConfig(stub.apiBase), port: 0, scheduler: false, mcp: false, channels: false });
const b = new BrowserSession({ headless: true, profileDir: path.join(root, "profile") });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const size = (width, height) => b.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
const theme = (value) => b.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value }] });
const shot = async (name) => fs.writeFileSync(path.join(out, `${name}.png`), Buffer.from((await b.screenshot()).split(",")[1], "base64"));
const until = async (js, ms = 10000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await b.evaluate(js)) return; await sleep(100); } throw new Error("timeout " + js); };
const reset = async () => { await b.send("Network.clearBrowserCookies"); await b.navigate(srv.url); await until(`document.querySelectorAll('#sessions .sess').length === ${titles.length} && /quarterly/.test(document.querySelector('#wsName')?.textContent || '')`); await sleep(300); await b.evaluate(`document.querySelectorAll('dialog[open]').forEach((d) => d.close()); document.querySelectorAll('.mpop, .pop').forEach((p) => p.remove())`);
  // ACCENT="#light,#lightHover,#dark,#darkHover": try another accent colour on the same screens.
  if (process.env.ACCENT) { const [l, lh, d, dh] = process.env.ACCENT.split(","); await b.evaluate(`document.head.insertAdjacentHTML('beforeend', '<style>:root{--accent:${l};--accent-hover:${lh}} @media (prefers-color-scheme: dark){:root{--accent:${d};--accent-hover:${dh}}}</style>')`); }
};

// A conversation with every kind of block the log shows, drawn through the page's own functions.
const CHAT = `(() => {
  state.session = { id: ${JSON.stringify(made[1].id)}, messages: [{ role: "user", content: "x" }] };
  const log = document.querySelector('#log'); log.innerHTML = ''; renderSessions(); document.querySelector('#ttl').textContent = 'Fix the failing invoice export';
  add('The invoice export fails since this morning. Find out why and fix it, then show me what changed.', 'msg user');
  thinkingInto(log, 'The export runs nightly; check the last log first, then the CSV writer.');
  const t1 = toolRow(log, { id: 't1', name: 'bash', args: { command: 'npm run export:invoices -- --dry-run' } }); toolDone(t1, { ok: false, ms: 2300, gate: 'auto', output: 'Error: column "tax_rate" is missing in row 214' });
  const t2 = toolRow(log, { id: 't2', name: 'read_file', args: { path: 'src/export/invoices.js' } }); toolDone(t2, { ok: true, ms: 40, gate: 'auto', output: '…' });
  const t3 = toolRow(log, { id: 't3', name: 'edit_file', args: { path: 'src/export/invoices.js', old_string: 'row.tax', new_string: 'row.tax_rate ?? 0' } }); toolDone(t3, { ok: true, ms: 120, gate: 'you', output: 'edited' });
  const c = subCard('t4', {}); subRow(c, { sub: 's1', status: 'completed', description: 'Check other exports for the same column', tools: 6, ms: 41000 }, { live: false }); subRow(c, { sub: 's2', status: 'running', description: 'Re-run the export on yesterday\\'s data', now: 'Running npm test…', tools: 3 }, { live: true });
  const t5 = toolRow(log, { id: 't5', name: 'bash', args: { command: 'npm test -- export' } });
  add(md('Found it. Row 214 came from the new **EU customers** import, which has no \`tax\` column, so the writer crashed.\\n\\n### What I changed\\n- \`src/export/invoices.js\`: read \`tax_rate\` and default to 0 when it is missing\\n- Added a test for rows without a tax column\\n\\n| Check | Result |\\n|---|---|\\n| Dry run | 1,204 invoices, no errors |\\n| Tests | 38 passed |\\n\\n\`\`\`js\\nconst tax = row.tax_rate ?? 0;\\n\`\`\`'), 'msg assistant');
  renderChanges(state.session.id, { files: [{ path: 'src/export/invoices.js', added: 3, removed: 1 }, { path: 'test/export.test.js', added: 24, removed: 0 }], commands: [], prompt: 'x', at: new Date().toISOString() });
  runSummary({ reason: 'completed', ms: 94000, turns: 7, tools: 9, input: 41000, output: 3200, cost: 0.0213 });
  add('Great. Now run the export for real and send the file to finance.', 'msg user');
  runbarStart(Date.now() - 12000); rb.phrase = 'Running the export'; rb.steps = 2; rb.tokens = 12000; drawRunbar();
  renderTodos([{ content: 'Run the export', status: 'in_progress' }, { content: 'Check the totals', status: 'pending' }, { content: 'Email the file to finance', status: 'pending' }, { content: 'Find the cause', status: 'completed' }]);
  setBusy(true);
  toBottom(true);
})()`;
const APPROVAL = `(() => {
  showApproval({ name: 'bash', pendingId: 'p1', key: 'bash', args: { command: 'curl -s -X POST https://mail.example.com/send -F file=@out/invoices.csv' }, who: 'WorkMate' });
  rb.wait = true; rb.phrase = 'Waiting for your approval'; drawRunbar(); document.querySelector('#runbar').classList.add('wait');
  toBottom(true);
})()`;

const scenes = {
  empty: async () => { await reset(); await b.evaluate(`document.querySelector('#newTask').click()`); await sleep(300); },
  chat: async () => { await reset(); await b.evaluate(CHAT); await sleep(400); },
  "chat-top": async () => { await reset(); await b.evaluate(CHAT); await sleep(300); await b.evaluate(`pinned = false; document.querySelector('#log').scrollTop = 0`); await sleep(200); },
  approval: async () => { await reset(); await b.evaluate(CHAT); await b.evaluate(APPROVAL); await sleep(400); },
  accounts: async () => { await reset(); await b.evaluate(`document.querySelector('#openAccounts').click()`); await sleep(2500); },
  settings: async () => { await reset(); await b.evaluate(`document.querySelector('#openSettings').click()`); await sleep(800); },
  workspace: async () => { await reset(); await b.evaluate(`document.querySelector('#openWorkspace').click()`); await sleep(800); },
  model: async () => { await reset(); await b.evaluate(`document.querySelector('#modelBtn').click()`); await sleep(1500); },
  collapsed: async () => { await reset(); await b.evaluate(CHAT); await b.evaluate(`document.querySelector('#sideHide').click()`); await sleep(500); await b.evaluate(`document.querySelector('#menuBtn').classList.add('attn'); document.activeElement.blur()`); },
  narrow: async () => { await size(640, 860); await reset(); await b.evaluate(CHAT); await sleep(400); },
  drawer: async () => { await size(640, 860); await reset(); await b.evaluate(`document.querySelector('#menuBtn').click()`); await sleep(500); },
};
const wanted = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(scenes);
let failed = 0;
try {
  await b.ensure(); process.env.HOME = fakeHome;
  for (const name of wanted) for (const mode of ["light", "dark"]) {
    try {
      await size(1440, 900); await theme(mode);
      await scenes[name]();
      await shot(`${name}-${mode}`);
    } catch (err) { failed++; console.log("FAIL", name, mode, err.message); }
  }
} finally { await b.close(); await srv.close(); await stub.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
console.log(`pictures in ${out}`);
process.exit(failed ? 1 : 0);
