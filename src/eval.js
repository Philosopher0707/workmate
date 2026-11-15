// JavaScript evaluator for quick calculations, regex tests and data formatting.
//
// Security (2026-11-15): node:vm is NOT a security boundary. The first version ran code in this process with host
// objects in the context, and `console.log.constructor("return process")()` returned WorkMate's own `process`
// (verified: it read the daemon's pid), i.e. any command, any file, the keys, with no approval because the tool was
// marked read-only. Code now runs in a separate Node process inside the same OS sandbox as bash, with no network,
// and the tool is gated like bash (it can write in the workspace, as bash can).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ToolError, cap, runShell } from "./tools.js";

const DEFAULT_TIMEOUT_MS = 3000;
const MAX_TIMEOUT_MS = 10000;
const OUTPUT_LIMIT = 20000;

// Runs inside the sandboxed child: evaluates the file's code in a fresh vm context (for its result value and a
// console that is captured), prints the same report the tool always gave.
const RUNNER = String.raw`
const fs = require("node:fs"); const vm = require("node:vm");
const code = fs.readFileSync(process.argv[2], "utf8"); const timeout = Number(process.argv[3]);
const logs = [];
const fmt = (a) => { if (typeof a === "object" && a !== null) { try { return JSON.stringify(a, null, 2); } catch { return String(a); } } return String(a); };
const capture = (...args) => { if (logs.length < 200) logs.push(args.map(fmt).join(" ")); };
const context = vm.createContext({ console: { log: capture, error: capture, warn: capture, info: capture, dir: capture } });
const t0 = Date.now();
const logPart = () => (logs.length ? "Console output:\n" + logs.join("\n") + "\n\n" : "");
try {
  const result = new vm.Script(code, { filename: "eval.js" }).runInContext(context, { timeout, displayErrors: true });
  const text = result === undefined ? "undefined" : typeof result === "function" ? result.toString() : fmt(result);
  process.stdout.write(logPart() + "Result (" + (Date.now() - t0) + "ms):\n" + text);
} catch (err) {
  const timedOut = err && err.code === "ERR_SCRIPT_EXECUTION_TIMEOUT";
  process.stdout.write(logPart() + "Execution error (" + (Date.now() - t0) + "ms): " + (timedOut ? "Script execution timed out after " + timeout + "ms" : (err && err.name || "Error") + ": " + (err && err.message)));
}
`;

const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/** Evaluate JavaScript in a sandboxed child Node process (no network); returns the report text. */
export async function evalCode(code, timeoutMs = DEFAULT_TIMEOUT_MS, { workspace = os.tmpdir(), config = {}, signal } = {}) {
  if (typeof code !== "string" || !code.trim()) throw new ToolError("code is required");
  const timeout = Math.min(MAX_TIMEOUT_MS, Math.max(50, Number(timeoutMs) || DEFAULT_TIMEOUT_MS));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wm-eval-"));
  try {
    fs.writeFileSync(path.join(dir, "code.js"), code);
    fs.writeFileSync(path.join(dir, "run.cjs"), RUNNER);
    // process.execPath is node, or Electron in the app (ELECTRON_RUN_AS_NODE makes it plain node).
    const cmd = `ELECTRON_RUN_AS_NODE=1 ${q(process.execPath)} ${q(path.join(dir, "run.cjs"))} ${q(path.join(dir, "code.js"))} ${timeout}`;
    const out = await runShell(cmd, workspace, signal, timeout + 5000, { config, network: false });
    const body = out.replace(/^exit: 0\n/, "");
    return cap(body, OUTPUT_LIMIT);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
