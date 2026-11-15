#!/usr/bin/env node
// Live smoke suite: short real tasks against the configured model (your key and model from
// ~/.workmate/.env), each with a deterministic check of what it actually did. Catches what a scripted
// fake never does (empty tool arguments, buffered output, joined lines). Runs in a throwaway workspace
// and a throwaway WORKMATE_HOME, so your sessions and memory are untouched; the report goes to
// ~/.workmate/logs/live-smoke-<date>.json.
//   node scripts/live-smoke.mjs [--only name,name] [--turns 15] [--minutes 4] [--model provider/model]
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { loadConfig, userDir } from "../src/config.js";

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : d; };
const only = opt("only", "") ? new Set(opt("only").split(",")) : null;
const TURNS = Number(opt("turns", 15));
const MINUTES = Number(opt("minutes", 4));

// Read the real configuration and report folder first, then move everything else to a sandbox.
const realConfig = { ...loadConfig(), ...(opt("model") ? { model: opt("model") } : {}) };
const reportDir = path.join(userDir(), "logs");
if (!realConfig.apiKey) { console.error("no API key configured (Settings or OPENROUTER_API_KEY)"); process.exit(2); }
const root = fs.mkdtempSync(path.join(os.tmpdir(), "workmate-smoke-"));
process.env.WORKMATE_HOME = path.join(root, "home");
process.env.WORKMATE_BROWSER_USE = "0";

const { createApp } = await import("../src/app.js");
const { createSession } = await import("../src/sessions.js");
const { startServer } = await import("../src/server.js");
const { automationUpdate, loadAutomations } = await import("../src/automations.js");

const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });
const portOpen = (port) => new Promise((r) => { const c = net.connect(port, "127.0.0.1"); c.once("connect", () => { c.destroy(); r(true); }); c.once("error", () => r(false)); });
const read = (ws, f) => { try { return fs.readFileSync(path.join(ws, f), "utf8"); } catch { return null; } };

const cases = [
  {
    name: "files",
    prompt: "Create notes.md containing exactly three lines: alpha, beta, gamma. Write the first line with write_file, then add the other two with write_file append=true. Then read the file back.",
    check: ({ ws, calls }) => {
      const text = read(ws, "notes.md");
      const lines = (text || "").split("\n").map((l) => l.trim()).filter(Boolean);
      if (!calls.some((c) => c.name === "write_file" && c.args.append)) return [false, "never used append=true"];
      return [JSON.stringify(lines) === JSON.stringify(["alpha", "beta", "gamma"]), `notes.md lines: ${JSON.stringify(lines)}`];
    },
  },
  {
    name: "edit",
    setup: (ws) => fs.writeFileSync(path.join(ws, "config.json"), JSON.stringify({ name: "demo", port: 3000, debug: false }, null, 2) + "\n"),
    prompt: "In config.json change the port from 3000 to 4000 using edit_file. Do not change anything else.",
    check: ({ ws, calls }) => {
      let cfg; try { cfg = JSON.parse(read(ws, "config.json")); } catch { return [false, "config.json is not valid JSON any more"]; }
      const ok = cfg.port === 4000 && cfg.name === "demo" && cfg.debug === false;
      return [ok && calls.some((c) => c.name === "edit_file"), `config.json: ${JSON.stringify(cfg)}`];
    },
  },
  {
    name: "dev-tools",
    setup: (ws) => {
      fs.mkdirSync(path.join(ws, "src")); fs.mkdirSync(path.join(ws, "test"));
      fs.writeFileSync(path.join(ws, "package.json"), JSON.stringify({ type: "module", scripts: { test: "node --test test/" } }, null, 2) + "\n");
      fs.writeFileSync(path.join(ws, "src", "math.js"), "export function clamp(n, lo, hi) {\n  return Math.min(lo, Math.max(hi, n));\n}\n\nexport function mean(xs) {\n  return xs.reduce((a, b) => a + b, 0) / xs.length;\n}\n");
      fs.writeFileSync(path.join(ws, "test", "math.test.js"), "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { clamp, mean } from '../src/math.js';\ntest('clamp keeps values in range', () => { assert.equal(clamp(5, 0, 10), 5); assert.equal(clamp(-1, 0, 10), 0); assert.equal(clamp(11, 0, 10), 10); });\ntest('mean', () => assert.equal(mean([1, 2, 3]), 2));\n");
      for (const a of [["init", "-q", "-b", "main"], ["add", "."], ["-c", "user.name=smoke", "-c", "user.email=s@s", "commit", "-qm", "start"]]) execFileSync("git", a, { cwd: ws });
    },
    prompt: "This project's tests fail. Run the tests with test_run, find the broken function with find_symbol or code_outline, fix it with edit_file, run test_run again until it passes, then show what changed with git action=diff. Reply with the name of the function you fixed.",
    check: ({ ws, results, answer }) => {
      const passed = results.some((r) => r.name === "test_run" && /^PASSED/.test(r.output));
      const nav = results.some((r) => (r.name === "find_symbol" || r.name === "code_outline") && r.ok);
      const diff = results.some((r) => r.name === "git" && /clamp/.test(r.output));
      let real = false;
      try { execFileSync("node", ["--test", "test/"], { cwd: ws, stdio: "ignore", env: { ...process.env, NODE_TEST_CONTEXT: "" } }); real = true; } catch { /* still failing */ }
      return [passed && nav && diff && real && /clamp/i.test(answer), `test_run PASSED:${passed} navigated:${nav} git diff:${diff} tests really pass:${real}`];
    },
  },
  {
    name: "background-job",
    prep: async () => ({ port: await freePort() }),
    prompt: ({ port }) => `1) Start 'python3 -m http.server ${port}' as a background job (bash with background=true). 2) Use job_output with wait=15 and until='Serving HTTP' to wait for it. 3) With a normal bash call run: curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:${port}/ 4) Stop the job with job_stop. 5) Reply with the HTTP code you got.`,
    check: async ({ calls, results, answer, prep }) => {
      const waited = results.find((r) => r.name === "job_output" && /until pattern matched/.test(r.output));
      const curl = results.find((r) => r.name === "bash" && /\b200\b/.test(r.output));
      const stopped = calls.some((c) => c.name === "job_stop");
      const stillOpen = await portOpen(prep.port);
      return [Boolean(waited && curl && stopped && !stillOpen && /200/.test(answer)), `waited:${Boolean(waited)} curl200:${Boolean(curl)} stopped:${stopped} portClosed:${!stillOpen}`];
    },
  },
  {
    name: "search",
    prompt: "Use web_search to find the official Node.js release schedule page, then web_fetch the best result. Reply with the URL you fetched.",
    check: ({ results }) => {
      const s = results.find((r) => r.name === "web_search");
      if (!s) return [false, "web_search was not called"];
      if (!s.ok && /CAPTCHA|unavailable|could not be reached|Tavily|Brave/i.test(s.output)) return ["skip", `search unavailable here: ${s.output.slice(0, 120)}`];
      const f = results.find((r) => r.name === "web_fetch" && r.ok);
      return [Boolean(s.ok && f), f ? `fetched ok` : `search ok:${s.ok}; no successful web_fetch`];
    },
  },
  {
    name: "subagents",
    setup: (ws) => { fs.writeFileSync(path.join(ws, "a.txt"), "The first number is 1729.\n"); fs.writeFileSync(path.join(ws, "b.txt"), "The second number is 271.\n"); },
    prompt: "Use the task tool with two sub-agents: one reads a.txt, the other reads b.txt, each reports the number in its file. Then reply with the sum of the two numbers.",
    check: ({ calls, answer }) => [calls.some((c) => c.name === "task") && /\b2000\b/.test(answer.replace(/,/g, "")), `task used:${calls.some((c) => c.name === "task")} answer: ${answer.slice(0, 80)}`],
  },
  {
    // Glass box on the real model: both sub-agents announced, their own steps under their ids (none shown as the
    // main agent's), each finished with numbers and a report, and the run's journal kept with real token counts.
    name: "glassbox",
    setup: (ws) => { fs.writeFileSync(path.join(ws, "a.txt"), "The first word is lantern.\n"); fs.writeFileSync(path.join(ws, "b.txt"), "The second word is orchard.\n"); },
    prompt: "Use the task tool with two sub-agents: one reads a.txt, the other reads b.txt, each reports the word in its file. Then reply with both words.",
    check: ({ events, session, answer }) => {
      const queued = events.filter((e) => e.type === "subagent" && e.status === "queued");
      const done = events.filter((e) => e.type === "subagent" && !["queued", "running"].includes(e.status));
      const childReads = new Set(events.filter((e) => e.type === "sub" && e.e.type === "tool_call" && e.e.name === "read_file").map((e) => e.sub));
      const mainReads = events.filter((e) => e.type === "tool_call" && e.name === "read_file").length;
      const end = (session.activity || []).filter((x) => x.k === "end").at(-1);
      const usage = events.some((e) => e.type === "usage" && e.input > 0);
      const kept = (session.subagents || []).filter((r) => r.transcript?.length > 1).length;
      const ok = queued.length === 2 && done.length === 2 && done.every((d) => d.status === "completed" && d.report) && childReads.size === 2 && mainReads === 0 && end?.input > 0 && usage && kept === 2 && session.lastPrompt?.system && /lantern/i.test(answer) && /orchard/i.test(answer);
      return [ok, `queued ${queued.length}, finished ${done.map((d) => d.status).join("/")}, child reads in ${childReads.size} subs, main reads ${mainReads}, journal tokens ${end?.input ?? "-"}+${end?.output ?? "-"}, cost ${end?.cost ?? "not reported"}, transcripts kept ${kept}, answer: ${answer.slice(0, 60)}`];
    },
  },
  {
    name: "broken-history",
    history: [
      { role: "user", content: "write a file" },
      { role: "assistant", content: "", tool_calls: [{ id: "smoke_c1", type: "function", function: { name: "write_file", arguments: "" } }] },
      { role: "tool", tool_call_id: "smoke_c1", content: "Invalid arguments: arguments.path is required" },
    ],
    prompt: "Reply with the single word READY.",
    check: ({ outcome, answer }) => [outcome === "completed" && /READY/i.test(answer), `outcome ${outcome}, answer: ${answer.slice(0, 60)}`],
  },
  {
    name: "automation",
    run: async (ws) => {
      const srv = await startServer({ workspace: ws, config: { ...realConfig, maxTurns: TURNS }, port: 0, scheduler: false, mcp: false, channels: false });
      try {
        const a = automationUpdate({ mode: "create", title: "smoke", prompt: "Run the command `echo smoke-ok > auto.txt` with bash, then report done or failed.", scheduleType: "once", scheduledAt: "2099-01-01T00:00:00Z", allowedTools: ["bash"] }, ws);
        const call = (p, init = {}) => fetch(new URL(p, srv.url), { ...init, headers: { "content-type": "application/json", "x-workmate-token": srv.token } });
        await call(`/api/automations/${a.id}/run`, { method: "POST" });
        const end = Date.now() + MINUTES * 60000;
        while (Date.now() < end && !loadAutomations().find((x) => x.id === a.id).lastRunAt) await new Promise((r) => setTimeout(r, 500));
        const ran = loadAutomations().find((x) => x.id === a.id);
        const ok = ran.lastOutcome === "completed" && !ran.lastProblems && (read(ws, "auto.txt") || "").trim() === "smoke-ok";
        return [ok, `outcome ${ran.lastOutcome}, problems ${ran.lastProblems ?? "-"}, auto.txt ${JSON.stringify(read(ws, "auto.txt"))}`];
      } finally { await srv.close(); }
    },
  },
];

const report = { at: new Date().toISOString(), model: realConfig.model, results: [] };
for (const c of cases) {
  if (only && !only.has(c.name)) continue;
  const ws = path.join(root, `ws-${c.name}`);
  fs.mkdirSync(ws, { recursive: true });
  const t0 = Date.now();
  let verdict, detail, outcome = "-";
  const calls = [], results = [], errors = [], switches = [], events = [];
  try {
    if (c.run) [verdict, detail] = await c.run(ws);
    else {
      c.setup?.(ws);
      const prep = (await c.prep?.()) || {};
      const app = createApp({ workspace: ws, config: { ...realConfig, maxTurns: TURNS } });
      await app.start({ mcp: false, channels: false });
      const session = createSession(ws, `smoke ${c.name}`);
      if (c.history) session.messages.push(...c.history);
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), MINUTES * 60000);
      try {
        outcome = await app.runTurn({
          session, text: typeof c.prompt === "function" ? c.prompt(prep) : c.prompt, mode: "agent", signal: ac.signal,
          approve: async () => true, ask: async () => "Proceed with your best judgement.",
          emit: (e) => { events.push(e); if (e.type === "diagnostic" && e.kind === "model_switch") switches.push(`${e.from} → ${e.to} (${e.reason})`); if (e.type === "error") errors.push(e.message); if (e.type === "tool_call") calls.push({ name: e.name, args: e.args }); if (e.type === "tool_result") results.push({ name: e.name, ok: e.ok, output: e.output }); },
        });
      } finally { clearTimeout(timer); await app.close(); }
      const answer = session.messages.filter((m) => m.role === "assistant" && m.content).at(-1)?.content || "";
      [verdict, detail] = await c.check({ ws, calls, results, answer, outcome, prep, events, session });
    }
  } catch (err) { verdict = false; detail = `crashed: ${err.message}`; }
  if (errors.length) detail += ` | model error: ${errors.at(-1).slice(0, 200)}`;
  if (switches.length) detail += ` | switched: ${[...new Set(switches)].join(", ")}`;
  const status = verdict === "skip" ? "SKIP" : verdict ? "PASS" : "FAIL";
  const seconds = Math.round((Date.now() - t0) / 1000);
  report.results.push({ name: c.name, status, seconds, outcome, detail, tools: calls.map((x) => x.name) });
  console.log(`${status.padEnd(4)} ${c.name.padEnd(15)} ${String(seconds).padStart(4)}s  ${detail}`);
}
fs.mkdirSync(reportDir, { recursive: true });
const d = new Date(), stamp = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const file = path.join(reportDir, `live-smoke-${stamp}.json`);
fs.writeFileSync(file, JSON.stringify(report, null, 1));
fs.rmSync(root, { recursive: true, force: true });
const failed = report.results.filter((r) => r.status === "FAIL").length;
console.log(`\n${report.results.length - failed}/${report.results.length} passed or skipped (model ${report.model}); report: ${file}`);
process.exit(failed ? 1 : 0);
