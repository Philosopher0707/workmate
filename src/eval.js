// In-process code evaluator / REPL using node:vm with execution timeouts and hardened sandbox.
import vm from "node:vm";
import { ToolError, cap } from "./tools.js";

const DEFAULT_TIMEOUT_MS = 3000;
const MAX_TIMEOUT_MS = 10000;
const OUTPUT_LIMIT = 20000;

/** Evaluate JavaScript code in an isolated in-memory VM context without subprocess overhead. */
export function evalCode(code, timeoutMs = DEFAULT_TIMEOUT_MS) {
  if (typeof code !== "string" || !code.trim()) throw new ToolError("code is required");
  const timeout = Math.min(MAX_TIMEOUT_MS, Math.max(50, Number(timeoutMs) || DEFAULT_TIMEOUT_MS));

  const logs = [];
  const capture = (...args) => {
    const formatted = args.map((a) => {
      if (typeof a === "object" && a !== null) {
        try { return JSON.stringify(a, null, 2); } catch { return String(a); }
      }
      return String(a);
    }).join(" ");
    if (logs.length < 200) logs.push(formatted);
  };

  const sandbox = Object.create(null);
  const safeGlobals = {
    console: { log: capture, error: capture, warn: capture, info: capture, dir: capture },
    Math, Date, JSON, RegExp, Array, Object, String, Number, Boolean, Map, Set, WeakMap, WeakSet,
    Buffer, BigInt, Symbol, Error, TypeError, RangeError, SyntaxError, URIError,
    parseInt, parseFloat, isNaN, isFinite, encodeURI, decodeURI, encodeURIComponent, decodeURIComponent,
  };
  Object.assign(sandbox, safeGlobals);
  sandbox.global = sandbox;
  sandbox.globalThis = sandbox;

  const context = vm.createContext(sandbox);
  const t0 = Date.now();
  let result;
  try {
    const script = new vm.Script(code, { filename: "eval.js" });
    result = script.runInContext(context, { timeout, displayErrors: true });
  } catch (err) {
    const ms = Date.now() - t0;
    const logPart = logs.length ? `Console output:\n${logs.join("\n")}\n\n` : "";
    const isTimeout = err.code === "ERR_SCRIPT_EXECUTION_TIMEOUT";
    return `${logPart}Execution error (${ms}ms): ${isTimeout ? `Script execution timed out after ${timeout}ms` : `${err.name || "Error"}: ${err.message}`}`;
  }

  const ms = Date.now() - t0;
  const logPart = logs.length ? `Console output:\n${logs.join("\n")}\n\n` : "";

  let resultStr;
  if (result === undefined) resultStr = "undefined";
  else if (typeof result === "function") resultStr = result.toString();
  else if (typeof result === "object" && result !== null) {
    try { resultStr = JSON.stringify(result, null, 2); } catch { resultStr = String(result); }
  } else {
    resultStr = String(result);
  }

  return cap(`${logPart}Result (${ms}ms):\n${resultStr}`, OUTPUT_LIMIT);
}
