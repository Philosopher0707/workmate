#!/usr/bin/env node
// Live check: every engine runs on the model a task picks (owner, 2026-12-01: "alag alag session me koi bhi model use
// kar sake across the model provider aur acche se kaam kare"). For each case it starts a throwaway task (not saved),
// sets engine + model (+ effort), runs one Plan-mode turn ("Reply with exactly PONG"), and records: outcome, whether
// the answer came, seconds, the model the engine reports, and notices/errors. Plan mode: nothing on disk changes.
// Real models, real sign-ins: Copilot is left out unless --copilot (premium requests).
// Usage: node scripts/model-matrix.mjs [--only claude,codex] [--cases engine:model@effort,...] [--copilot] [--json out.json]
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.js";
import { runTurn } from "../src/agent.js";
import { createSession } from "../src/sessions.js";

const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
const val = (n) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : null);
const only = val("--only")?.split(",");
const pick = val("--cases")?.split(",").map((c) => c.split(":"));
const CASES = [
  ["workmate", "baidu/ernie-5.5-flash-preview:free"], ["workmate", "google/gemma-4-31b-it:free"], ["workmate", "nvidia/nemotron-3.5-lightning:free"],
  ["claude", "sonnet"], ["claude", "opus", "low"],
  ["codex", "gpt-6-luna"], ["codex", "gpt-6.2-sol", "low"],
  ["antigravity", "gemini-4-hydrogen", "medium"],
  ["opencode", "opencode/deepseek-v4.1-flash-free"], ["opencode", "opencode/big-pickle"], ["opencode", "ollama/kimi-k2.5:cloud"],
  ...(flag("--copilot") ? [["copilot", ""]] : []),
].filter(([e]) => !only || only.includes(e));
if (pick) CASES.splice(0, CASES.length, ...pick.map(([e, ...m]) => { const parts = m.join(":").split("@"); return [e, parts[0], parts[1] || ""]; }));

const config = loadConfig();
const ws = fs.mkdtempSync(path.join(os.tmpdir(), "wm-matrix-"));
const rows = [];
for (const [engine, model, effort = ""] of CASES) {
  const s = Object.assign(createSession(ws, `matrix ${engine} ${model}`), { ephemeral: true, engine: engine === "workmate" ? undefined : engine, modelChoice: { [engine]: { model, effort } } });
  const ev = [];
  const t0 = Date.now();
  const ac = new AbortController(); const limit = setTimeout(() => ac.abort(), 180000);
  let outcome;
  try { outcome = await runTurn({ session: s, text: "Reply with exactly PONG and nothing else.", mode: "plan", config, emit: (e) => ev.push(e), signal: ac.signal, approve: async () => false }); }
  catch (e) { outcome = `threw: ${e.message}`; }
  clearTimeout(limit);
  const answer = ev.filter((e) => e.type === "text").map((e) => e.delta).join("");
  const reported = ev.filter((e) => e.type === "diagnostic" && (e.kind === "engine_model" || e.kind === "model_switch")).map((e) => e.model || `switched ${e.from} → ${e.to} (${e.reason})`);
  const row = { engine, model, effort, outcome, pong: /PONG/.test(answer), secs: Math.round((Date.now() - t0) / 100) / 10, reported: [...new Set(reported)].join("; "),
    notices: ev.filter((e) => e.type === "notice" || e.type === "error").map((e) => e.message.slice(0, 200)) };
  rows.push(row);
  console.log(`${row.pong && outcome === "completed" ? "OK  " : "FAIL"} ${engine.padEnd(11)} ${(model || "(default)").padEnd(38)} ${String(row.secs).padStart(6)}s  model: ${row.reported || "-"}${row.notices.length ? `\n       ${row.notices.join("\n       ")}` : ""}`);
}
fs.rmSync(ws, { recursive: true, force: true });
if (val("--json")) fs.writeFileSync(val("--json"), JSON.stringify(rows, null, 1));
process.exitCode = rows.every((r) => r.pong && r.outcome === "completed") ? 0 : 1;
