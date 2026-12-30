#!/usr/bin/env node
// Automated verification & invariant gate for WorkMate's API agent hardening
// (commit 855ef15: source isolation, Seatbelt traversal safety, secret-file & env parity,
// memory redaction, live context calibration, single-turn compaction, overflow recovery,
// and claim_check deadlock prevention).
//
// Usage:
//   node scripts/verify-hardening.mjs              # Fast suite (~2-4s): invariants + audit-inproc + targeted tests
//   node scripts/verify-hardening.mjs --full       # Also runs Copilot sandbox engine/channel tests
//   node scripts/verify-hardening.mjs --mutation   # Also runs non-destructive temp-copy mutation probes
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ARGS = new Set(process.argv.slice(2));
const FULL = ARGS.has("--full");
const MUTATION = ARGS.has("--mutation");

let failed = 0;
const report = (ok, label, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
};

function cleanNodeEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  // Never pass NODE_TEST_CONTEXT into nested `node --test` processes (AGENTS_LEARNING.md).
  delete env.NODE_TEST_CONTEXT;
  delete env.WORKMATE_ALLOW_SELF_READ;
  return env;
}

function runStep(label, cmd, args, { cwd = ROOT, env = cleanNodeEnv(), timeout = 90000 } = {}) {
  const t0 = performance.now();
  const res = spawnSync(cmd, args, { cwd, env, timeout, encoding: "utf8" });
  const ms = Math.round(performance.now() - t0);
  const ok = res.status === 0 && !res.error;
  const tail = ok ? `${ms} ms` : (res.error?.message || (res.stderr || res.stdout || "").trim().split("\n").slice(-6).join(" | "));
  report(ok, label, tail);
  return { ok, res };
}

// 1. Direct module invariant checks
async function runInvariants() {
  const { calibrateCharsPerToken, contextBudget, CHARS_PER_TOKEN } = await import(`${ROOT}/src/context.js`);
  const { cutIndex } = await import(`${ROOT}/src/compact.js`);
  const { isContextOverflowError } = await import(`${ROOT}/src/agent.js`);
  const { isSecretFile, isWorkmateSource, WORKMATE_ROOT } = await import(`${ROOT}/src/sandbox.js`);

  // Context calibration clamping & downward adaptation
  const dense = calibrateCharsPerToken(CHARS_PER_TOKEN, 10000, 5000);
  const lowClamp = calibrateCharsPerToken(1.2, 1000, 10000);
  const highClamp = calibrateCharsPerToken(4.2, 100000, 100);
  const bDef = contextBudget({ model: "anthropic/claude-sonnet-4" }, "anthropic/claude-sonnet-4");
  const bDense = contextBudget({ model: "anthropic/claude-sonnet-4" }, "anthropic/claude-sonnet-4", { charsPerToken: 2.0 });
  report(dense < CHARS_PER_TOKEN && lowClamp >= 1.2 && highClamp <= 4.2 && bDense < bDef, "invariant: live context calibration & clamping", `dense=${dense}, bDense=${bDense} < bDef=${bDef}`);

  // Single-user-turn compaction boundary never splits tool_call/tool pairs
  const msgs = [{ role: "user", content: "Long refactor" }];
  for (let i = 0; i < 6; i++) {
    msgs.push({ role: "assistant", content: "", tool_calls: [{ id: `c${i}`, type: "function", function: { name: "read_file", arguments: `{"path":"f${i}.js"}` } }] });
    msgs.push({ role: "tool", tool_call_id: `c${i}`, content: "x".repeat(1800) });
  }
  const cut = cutIndex(msgs);
  report(cut > 0 && msgs[cut]?.role === "assistant" && msgs[cut - 1]?.role !== "assistant", "invariant: single-turn cutIndex preserves tool_call/result pairs", `cut=${cut}`);

  // Context overflow detection accuracy
  const over400 = isContextOverflowError(Object.assign(new Error("maximum context length is 8192 tokens"), { status: 400 }));
  const over413 = isContextOverflowError(Object.assign(new Error("prompt is too long"), { status: 413 }));
  const nonOver = isContextOverflowError(Object.assign(new Error("Invalid tool schema"), { status: 400 }));
  const wrongStatus = isContextOverflowError(Object.assign(new Error("maximum context length"), { status: 500 }));
  report(over400 && over413 && !nonOver && !wrongStatus, "invariant: isContextOverflowError status + message matching");

  // Secret file & WorkMate source isolation predicates
  const secretsBlocked = [".env", ".env.local", ".env.production", "id_rsa", "id_ed25519", "server.key", "cert.pem", "credentials.json", "service-account-prod.json", ".npmrc"].every(isSecretFile);
  const templatesAllowed = [".env.example", ".env.sample", ".env.template", ".env.dist", ".env.schema", "src/index.js"].every((f) => !isSecretFile(f));
  const selfBlocked = isWorkmateSource(path.join(WORKMATE_ROOT, "src/sandbox.js"));
  report(secretsBlocked && templatesAllowed && selfBlocked, "invariant: isSecretFile & isWorkmateSource predicates");
}

// 2. Non-destructive mutation probes on a temporary isolated copy (with non-vacuous baseline verification)
function runMutationProbes() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wm-hardening-mut-"));
  try {
    fs.cpSync(path.join(ROOT, "src"), path.join(tmp, "src"), { recursive: true });
    fs.cpSync(path.join(ROOT, "test"), path.join(tmp, "test"), { recursive: true });
    fs.cpSync(path.join(ROOT, "skills"), path.join(tmp, "skills"), { recursive: true });
    fs.copyFileSync(path.join(ROOT, "package.json"), path.join(tmp, "package.json"));

    const probes = [
      {
        name: "mutation: disable isWorkmateSource",
        file: "src/sandbox.js",
        find: "export function isWorkmateSource(p) {",
        replace: "export function isWorkmateSource(p) { return false;",
        testFile: "test/security.test.js",
        pattern: "WorkMate source code",
      },
      {
        name: "mutation: disable isSecretFile",
        file: "src/sandbox.js",
        find: "export function isSecretFile(filePath) {",
        replace: "export function isSecretFile(filePath) { return false;",
        testFile: "test/security.test.js",
        pattern: "read_file refuses secret files",
      },
      {
        name: "mutation: disable isContextOverflowError",
        file: "src/agent.js",
        find: "export function isContextOverflowError(err) {",
        replace: "export function isContextOverflowError(err) { return false;",
        testFile: "test/agent.test.js",
        pattern: "context overflow HTTP 400",
      },
      {
        name: "mutation: disable calibrateCharsPerToken adaptation",
        file: "src/context.js",
        find: "export function calibrateCharsPerToken(prev, sentChars, promptTokens) {",
        replace: "export function calibrateCharsPerToken(prev, sentChars, promptTokens) { return CHARS_PER_TOKEN;",
        testFile: "test/agent.test.js",
        pattern: "calibrateCharsPerToken",
      },
    ];

    const baselineCache = new Map();
    for (const p of probes) {
      const testArgs = ["--test", "--test-timeout=30000", ...(p.pattern ? [`--test-name-pattern=${p.pattern}`] : []), p.testFile];
      const cacheKey = `${p.testFile}::${p.pattern || ""}`;
      if (!baselineCache.has(cacheKey)) {
        const base = spawnSync(process.execPath, testArgs, {
          cwd: tmp, env: cleanNodeEnv(), timeout: 45000, encoding: "utf8",
        });
        baselineCache.set(cacheKey, base.status === 0);
      }
      if (!baselineCache.get(cacheKey)) {
        report(false, p.name, `baseline ${p.testFile} did not pass (avoiding vacuous kill)`);
        continue;
      }
      const target = path.join(tmp, p.file);
      const orig = fs.readFileSync(target, "utf8");
      if (!orig.includes(p.find)) {
        report(false, p.name, `pattern not found in ${p.file}`);
        continue;
      }
      fs.writeFileSync(target, orig.replace(p.find, p.replace));
      try {
        const res = spawnSync(process.execPath, testArgs, {
          cwd: tmp, env: cleanNodeEnv(), timeout: 45000, encoding: "utf8",
        });
        const killed = res.status !== 0;
        report(killed, p.name, killed ? "killed by test suite" : "SURVIVED (test gap!)");
      } finally {
        fs.writeFileSync(target, orig);
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function canApplySeatbelt() {
  if (process.platform !== "darwin") return false;
  const r = spawnSync("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", "/usr/bin/true"], { encoding: "utf8" });
  return r.status === 0;
}

await runInvariants();
runStep("audit: scripts/audit-inproc.mjs", process.execPath, ["scripts/audit-inproc.mjs"]);

const seatbeltOk = canApplySeatbelt();
if (seatbeltOk) {
  const testFiles = ["test/agent.test.js", "test/security.test.js", "test/gaps.test.js"];
  if (FULL) testFiles.push("test/engines.test.js", "test/channels.test.js");
  runStep(`tests: ${testFiles.join(", ")}`, process.execPath, ["--test", "--test-timeout=90000", ...testFiles]);
} else {
  console.log("INFO  nested sandbox-exec unavailable in current shell; running non-nested hardening test suites");
  runStep("tests: test/agent.test.js", process.execPath, ["--test", "--test-timeout=90000", "test/agent.test.js"]);
  runStep("tests: test/security.test.js (hardening subset)", process.execPath, [
    "--test", "--test-timeout=90000",
    "--test-name-pattern=WorkMate source code|read_file refuses secret files|shellEnv strips|writeMemory redacts",
    "test/security.test.js",
  ]);
}

if (MUTATION) runMutationProbes();

console.log(failed ? `\nHardening verification FAILED (${failed} check(s))` : "\nAll hardening checks passed.");
process.exit(failed ? 1 : 0);
