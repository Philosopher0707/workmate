#!/usr/bin/env node
// Evals on the real model or an engine: the golden tasks (evals/tasks.js), each in a throwaway folder and a throwaway
// WORKMATE_HOME (your tasks, memory and usage are untouched), scored by what they produced. The report goes to
// ~/.workmate/evals/<target>-<time>.json and is compared with the previous one for the same target.
//   node scripts/eval.mjs [--model provider/model] [--engine claude|codex|copilot|antigravity] [--repeat 2] [--only a,b]
// Spends real tokens on paid models (each task is a few model calls); free models and engine subscriptions cost $0.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig, userDir } from "../src/config.js";

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : d; };
const engine = opt("engine", "");
const config = { ...loadConfig(), ...(opt("model") ? { model: opt("model") } : {}), maxTurns: 12 };
if (!engine && !config.apiKey) { console.error("no API key configured (Settings or OPENROUTER_API_KEY)"); process.exit(2); }
const reportDir = path.join(userDir(), "evals");
process.env.WORKMATE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "workmate-eval-home-"));
process.env.WORKMATE_BROWSER_USE = "0";

const { TASKS } = await import("../evals/tasks.js");
const { runEvals, compareReports, reportText } = await import("../src/evals.js");
const { runTurn } = await import("../src/agent.js");
const { createSession } = await import("../src/sessions.js");

const label = engine || `workmate-${config.model.replace(/[^a-z0-9.-]+/gi, "_")}`;
const only = opt("only", "") ? new Set(opt("only").split(",")) : null;
const rep = await runEvals(TASKS, { runTurn, createSession, config, target: { label, engine: engine || undefined }, repeat: Number(opt("repeat", 1)), only, onResult: (r) => console.log(`${r.pass ? "PASS" : "FAIL"} ${r.id} (${Math.round(r.ms / 1000)} s) ${r.detail}`) });
fs.mkdirSync(reportDir, { recursive: true });
const prevFile = fs.readdirSync(reportDir).filter((f) => f.startsWith(`${label}-`) && f.endsWith(".json")).sort().at(-1);
const prev = prevFile ? JSON.parse(fs.readFileSync(path.join(reportDir, prevFile), "utf8")) : null;
const diff = compareReports(prev, rep);
const file = path.join(reportDir, `${label}-${rep.at.replace(/[:.]/g, "-")}.json`);
fs.writeFileSync(file, JSON.stringify({ ...rep, diff }, null, 1));
console.log(`\n${reportText(rep, diff)}\nReport: ${file}`);
fs.rmSync(process.env.WORKMATE_HOME, { recursive: true, force: true });
process.exit(rep.passed === rep.tasks ? 0 : 1);
