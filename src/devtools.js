// Developer tools: a code outline and symbol search (by pattern, no language servers to install), a test runner that
// returns a short structured report, git status/diff/log and a checked commit, listening ports, a local HTTP probe,
// read-only SQLite and a secret scan. The pure parts (outline, summarizeTestOutput, detectTestCommand, parseLsof) are
// exported for tests. Policy stays where it lives: the workspace boundary in resolveInWorkspace, approvals in
// executeCall (access/readOnly/needsApproval below), commands in runShell's sandbox, local origins in netguard.
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ToolError, resolveInWorkspace, runShell, shellEnv, walk, cap, obj, str, bashTimeoutMs } from "./tools.js";
import { findSecrets } from "./redact.js";
import { isAllowedLocal } from "./netguard.js";
import { worktreeList, worktreeEnter, worktreeLeave } from "./worktree.js";
import { evalCode } from "./eval.js";
import { sandboxedCommand, sandboxAvailable } from "./sandbox.js";

const FILE_LIMIT = 1_000_000; // source files larger than this are skipped by outline, symbol search and the secret scan
const WALK_LIMIT = 5000;

// ---------------------------------------------------------------- outline

const LANG = {
  js: [".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".mts", ".cts"],
  py: [".py"], go: [".go"], rs: [".rs"], rb: [".rb"], md: [".md"],
  java: [".java", ".kt", ".kts", ".scala", ".cs", ".swift", ".php", ".c", ".h", ".cc", ".cpp", ".hpp"],
};
const EXT_LANG = new Map(Object.entries(LANG).flatMap(([l, exts]) => exts.map((e) => [e, l])));
export const langOf = (file) => EXT_LANG.get(path.extname(file).toLowerCase()) || null;

const NOT_NAMES = new Set(["if", "for", "while", "switch", "catch", "return", "function", "else", "do", "try", "new", "typeof", "await", "with", "constructor"]);
// Each rule: [kind, regex]; the symbol name is the last capture group.
const RULES = {
  js: [
    ["class", /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/],
    ["function", /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/],
    ["interface", /^\s*(?:export\s+)?(?:declare\s+)?interface\s+([A-Za-z_$][\w$]*)/],
    ["type", /^\s*(?:export\s+)?(?:declare\s+)?type\s+([A-Za-z_$][\w$]*)\s*(?:<[^=]*>)?\s*=/],
    ["enum", /^\s*(?:export\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/],
    ["function", /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>)/],
    ["const", /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=/],
    ["method", /^\s+(?:(?:public|private|protected|static|async|override|readonly|get|set)\s+)*\*?([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\([^)]*\)?\s*(?::[^{]*)?\{\s*$/],
  ],
  py: [
    ["class", /^\s*class\s+([A-Za-z_]\w*)/],
    ["function", /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/],
    ["const", /^([A-Z][A-Z0-9_]*)\s*(?::[^=]+)?=/],
  ],
  go: [
    ["function", /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/],
    ["type", /^type\s+([A-Za-z_]\w*)/],
  ],
  rs: [
    ["function", /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+"[^"]*"\s+)?fn\s+([A-Za-z_]\w*)/],
    ["type", /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait|union|type)\s+([A-Za-z_]\w*)/],
    ["impl", /^\s*impl(?:<[^>]*>)?\s+(?:[\w:<>, ]+\s+for\s+)?([A-Za-z_][\w:]*)/],
    ["module", /^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_]\w*)/],
  ],
  rb: [
    ["class", /^\s*(?:class|module)\s+([A-Z][\w:]*)/],
    ["function", /^\s*def\s+(?:self\.)?([A-Za-z_]\w*[?!=]?)/],
  ],
  java: [
    ["class", /^\s*(?:(?:public|private|protected|internal|static|final|abstract|sealed|open|data)\s+)*(?:class|interface|enum|struct|record|protocol|extension|object)\s+([A-Za-z_]\w*)/],
    ["function", /^\s*(?:(?:public|private|protected|internal|static|final|abstract|override|open|suspend|async)\s+)*(?:func|fun|def|function)\s+([A-Za-z_]\w*)/],
    ["method", /^\s*(?!(?:return|new|else|throw|case|await)\b)(?:(?:public|private|protected|internal|static|final|abstract|synchronized|virtual|override|inline|const)\s+)*[\w<>[\],.*&:\s]+?\s+\**([A-Za-z_]\w*)\s*\([^;]*$/],
  ],
  md: [["heading", /^(#{1,6})\s+(.+?)\s*#*\s*$/]],
};

/** Symbols in a source text, by pattern: [{ line, kind, name, depth, text }]. Comments and strings are not parsed. */
export function outline(text, lang) {
  const rules = RULES[lang];
  if (!rules) return [];
  const out = [];
  let fence = false;
  text.split("\n").forEach((line, i) => {
    if (lang === "md" && /^\s*(```|~~~)/.test(line)) { fence = !fence; return; }
    if (fence || line.length > 400 || lang !== "md" && /^\s*(\/\/|#|\/\*|\*)/.test(line)) return;
    for (const [kind, re] of rules) {
      const m = line.match(re);
      if (!m) continue;
      const name = m[m.length - 1];
      if (NOT_NAMES.has(name)) break;
      const depth = lang === "md" ? m[1].length - 1 : Math.floor(line.match(/^\s*/)[0].replace(/\t/g, "  ").length / 2);
      out.push({ line: i + 1, kind, name, depth, text: line.trim().slice(0, 160) });
      break;
    }
  });
  return out;
}

function sourceFiles(root, start) {
  if (!fs.statSync(start).isDirectory()) return [start];
  const all = [];
  walk(start, all, WALK_LIMIT);
  return all.filter((f) => !f.endsWith("/") && langOf(f)).filter((f) => { try { resolveInWorkspace(root, f); return fs.statSync(f).size <= FILE_LIMIT; } catch { return false; } });
}

const formatOutline = (rel, items) => `${rel}\n${items.map((s) => `${"  ".repeat(s.depth + 1)}L${s.line} ${s.kind} ${s.name}${s.kind === "heading" ? "" : `  — ${s.text}`}`).join("\n")}`;

// ---------------------------------------------------------------- tests

const q = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;

/** The test command for a project folder, or null: { command, framework }. A filter narrows it where the tool supports one. */
export function detectTestCommand(dir, filter) {
  const has = (f) => fs.existsSync(path.join(dir, f));
  if (has("package.json")) {
    let pkg = {};
    try { pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")); } catch { /* unreadable: no script */ }
    const script = pkg.scripts?.test;
    if (script && !/no test specified/.test(script)) {
      const runner = has("pnpm-lock.yaml") ? "pnpm" : has("yarn.lock") ? "yarn" : has("bun.lockb") || has("bun.lock") ? "bun run" : "npm";
      const framework = /vitest/.test(script) ? "vitest" : /jest/.test(script) ? "jest" : /node\s+--test/.test(script) ? "node:test" : /mocha/.test(script) ? "mocha" : "npm";
      // node --test ignores flags placed after its file list (where `npm test -- …` puts them), so its filter goes through NODE_OPTIONS.
      if (filter && framework === "node:test") return { command: `NODE_OPTIONS="\${NODE_OPTIONS:-} "${q(`--test-name-pattern="${filter.replace(/["\\]/g, "\\$&")}"`)} ${runner} test`, framework };
      const narrow = !filter ? "" : framework === "vitest" || framework === "jest" ? ` -- -t ${q(filter)}` : framework === "mocha" ? ` -- --grep ${q(filter)}` : "";
      return { command: `${runner} test${narrow}`, framework };
    }
  }
  if (has("Cargo.toml")) return { command: `cargo test${filter ? ` ${q(filter)}` : ""}`, framework: "cargo" };
  if (has("go.mod")) return { command: `go test ./...${filter ? ` -run ${q(filter)}` : ""}`, framework: "go" };
  if (has("pytest.ini") || has("conftest.py") || has("pyproject.toml") || has("setup.cfg") || has("tox.ini") || has("tests") && fs.readdirSync(path.join(dir, "tests")).some((f) => f.endsWith(".py"))) {
    return { command: `python3 -m pytest -q${filter ? ` -k ${q(filter)}` : ""}`, framework: "pytest" };
  }
  return null;
}

const num = (s, re) => { const m = s.match(re); return m ? Number(m[1]) : null; };
const sum = (s, re) => { let n = null; for (const m of s.matchAll(re)) n = (n ?? 0) + Number(m[1]); return n; };

/**
 * A short report from a test run's output: { framework, passed, failed, skipped, failures: [names], details }.
 * Counts are null when the output did not say. Recognises node:test (TAP and spec), pytest, jest, vitest, mocha, cargo and go.
 */
export function summarizeTestOutput(raw) {
  // eslint-disable-next-line no-control-regex
  const s = String(raw).replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
  const r = { framework: null, passed: null, failed: null, skipped: null, failures: [] };
  const add = (name) => { name = name.trim().replace(/\s+\(\d+(?:\.\d+)?m?s\)$/, ""); if (name && !r.failures.includes(name) && r.failures.length < 50) r.failures.push(name); };
  let m;
  if (/^(?:# |ℹ )(?:pass|tests) \d+/m.test(s)) {
    r.framework = "node:test";
    r.passed = num(s, /^(?:# |ℹ )pass (\d+)/m); r.failed = num(s, /^(?:# |ℹ )fail (\d+)/m);
    r.skipped = (num(s, /^(?:# |ℹ )skipped (\d+)/m) ?? 0) + (num(s, /^(?:# |ℹ )todo (\d+)/m) ?? 0);
    for (m of s.matchAll(/^\s*not ok \d+ - (.+?)(?:\s+#.*)?$/gm)) add(m[1]);
    for (m of s.matchAll(/^\s*✖ (.+)$/gm)) if (!/^failing tests:?$/.test(m[1].trim())) add(m[1]);
  } else if ((m = s.match(/^=+ (.*\b(?:passed|failed|error|errors|skipped|no tests ran)\b.*) in [\d.]+s(?: \([^)]*\))? =+$/m))) {
    r.framework = "pytest";
    const line = m[1];
    r.passed = num(line, /(\d+) passed/) ?? 0; r.failed = (num(line, /(\d+) failed/) ?? 0) + (num(line, /(\d+) errors?/) ?? 0); r.skipped = num(line, /(\d+) skipped/) ?? 0;
    for (m of s.matchAll(/^(?:FAILED|ERROR) (\S+)/gm)) add(m[1]);
  } else if ((m = s.match(/^Tests:\s+(.+)$/m))) {
    r.framework = "jest";
    r.passed = num(m[1], /(\d+) passed/) ?? 0; r.failed = num(m[1], /(\d+) failed/) ?? 0; r.skipped = (num(m[1], /(\d+) skipped/) ?? 0) + (num(m[1], /(\d+) todo/) ?? 0);
    for (m of s.matchAll(/^\s*● (.+)$/gm)) if (!/Test suite failed to run/.test(m[1])) add(m[1]);
  } else if ((m = s.match(/^\s*Tests\s+(.*\d+ (?:passed|failed).*)$/m))) {
    r.framework = "vitest";
    r.passed = num(m[1], /(\d+) passed/) ?? 0; r.failed = num(m[1], /(\d+) failed/) ?? 0; r.skipped = (num(m[1], /(\d+) skipped/) ?? 0) + (num(m[1], /(\d+) todo/) ?? 0);
    for (m of s.matchAll(/^\s*(?:×|✗|FAIL)\s+(.+)$/gm)) add(m[1]);
  } else if (/^\s*\d+ passing \(/m.test(s)) {
    r.framework = "mocha";
    r.passed = num(s, /^\s*(\d+) passing/m); r.failed = num(s, /^\s*(\d+) failing/m) ?? 0; r.skipped = num(s, /^\s*(\d+) pending/m) ?? 0;
    for (m of s.matchAll(/^\s+\d+\) (.+)$/gm)) add(m[1]);
  } else if (/^test result: /m.test(s)) {
    r.framework = "cargo";
    r.passed = sum(s, /^test result: \w+\. (\d+) passed/gm); r.failed = sum(s, /^test result: \w+\. \d+ passed; (\d+) failed/gm); r.skipped = sum(s, /; (\d+) ignored/gm);
    for (m of s.matchAll(/^test (\S+) \.\.\. FAILED$/gm)) add(m[1]);
  } else if (/^(?:ok|FAIL|---)\s/m.test(s) && /^(?:ok|FAIL)\s+\S+/m.test(s)) {
    r.framework = "go";
    r.passed = (s.match(/^\s*--- PASS:/gm) || []).length || (s.match(/^ok\s+\S+/gm) || []).length;
    r.failed = (s.match(/^\s*--- FAIL:/gm) || []).length || (s.match(/^FAIL\s+\S+\s/gm) || []).length;
    r.skipped = (s.match(/^\s*--- SKIP:/gm) || []).length;
    for (m of s.matchAll(/^\s*--- FAIL: (\S+)/gm)) add(m[1]);
  }
  r.details = failureDetails(s);
  return r;
}

// The lines around each failure marker, merged and capped: what a model needs to fix the failure, without the passing noise.
const MARKER = /^\s*(not ok \d|✖|FAILED |ERROR |E\s{3}|●|×|FAIL\s|--- FAIL|thread '.*' panicked|AssertionError|\s*\d+\) |Error:|Traceback)/;
function failureDetails(s, budget = 4000) {
  const lines = s.split("\n");
  const keep = new Set();
  lines.forEach((l, i) => { if (MARKER.test(l)) for (let j = i; j < Math.min(lines.length, i + 12); j++) keep.add(j); });
  let out = "", last = -2;
  for (const i of [...keep].sort((a, b) => a - b)) {
    const piece = (i !== last + 1 && out ? "…\n" : "") + lines[i].slice(0, 300) + "\n";
    if (out.length + piece.length > budget) return out + "…[more failure output cut]";
    out += piece; last = i;
  }
  return out.trimEnd();
}

export function formatTestReport(command, raw, exit) {
  const r = summarizeTestOutput(raw);
  const known = r.passed !== null || r.failed !== null;
  // Exit 0 alone is not a pass: a runner that found no tests, or output we cannot read, is reported as such (fail closed).
  const ran = known && (r.passed ?? 0) + (r.failed ?? 0) > 0;
  const verdict = exit !== 0 || r.failed ? "FAILED" : !known ? "UNVERIFIED (exit 0, but no test counts recognised: read the output below to see whether tests ran)" : !ran ? "NO TESTS RAN" : "PASSED";
  const counts = known ? `${r.passed ?? "?"} passed, ${r.failed ?? 0} failed, ${r.skipped ?? 0} skipped` : "counts not recognised";
  const lines = [`${verdict} (exit ${exit}) — ${counts}${r.framework ? ` [${r.framework}]` : ""}`, `command: ${command}`];
  if (r.failures.length) lines.push("", "Failing:", ...r.failures.map((f) => `- ${f}`));
  if (verdict === "FAILED" && r.details) lines.push("", "Failure output:", r.details);
  if (!ran || verdict === "FAILED" && !r.details) lines.push("", "Last output:", cap(String(raw).slice(-3000), 3000));
  return lines.join("\n");
}

// ---------------------------------------------------------------- git

// Read-only git: no fsmonitor hook (a repo's config can name a program to run), no pager, no optional index writes,
// no external diff or textconv programs.
export const GIT_SAFE = ["-c", "core.fsmonitor=false", "-c", "core.pager=cat", "--no-pager"];
// Every GIT_* variable is dropped: when WorkMate (or its tests) runs under a git hook, GIT_DIR and friends would point
// the command at another repository than the workspace's.
export const gitEnv = () => Object.fromEntries(Object.entries(shellEnv({ GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" })).filter(([k]) => !k.startsWith("GIT_") || k === "GIT_TERMINAL_PROMPT" || k === "GIT_OPTIONAL_LOCKS"));
const UNSET_GIT = "unset $(env | sed -n 's/^\\(GIT_[A-Za-z0-9_]*\\)=.*/\\1/p'); ";
// A repository's own config can name programs git runs while reading the working files (a clean filter on a changed
// file, seen running from `git status` and `git diff`), and an agent can write .git/config from a sandboxed command.
// Readers pass `box` (the config): git then runs in the OS sandbox (read-only, no network); where there is no sandbox,
// the filters the repository's own config defines are switched off instead (the owner's global ones, like LFS, stay).
async function repoFiltersOff(cwd, signal) {
  const out = await new Promise((resolve) => execFile("git", [...GIT_SAFE, "config", "--local", "--includes", "--get-regexp", "^filter\\."], { cwd, env: gitEnv(), timeout: 10000, signal }, (err, o) => resolve(err ? "" : o)));
  return out.split("\n").map((l) => l.split(" ")[0]).filter((k) => /^filter\..+\.(clean|smudge|process)$/i.test(k)).flatMap((k) => ["-c", `${k}=`]);
}
export async function git(args, cwd, signal, { box } = {}) {
  const full = [...GIT_SAFE, ...(box && !sandboxAvailable(box) ? await repoFiltersOff(cwd, signal) : []), ...args];
  const run = box ? sandboxedCommand("git", full, { workspace: cwd, config: box, network: false, writeWorkspace: false }) : { cmd: "git", args: full };
  return new Promise((resolve, reject) => {
    execFile(run.cmd, run.args, { cwd, env: gitEnv(), timeout: 30000, maxBuffer: 20_000_000, signal }, (err, stdout, stderr) => {
      if (err && typeof err.code !== "number") return reject(new ToolError(err.code === "ENOENT" ? "git is not installed" : `git failed: ${err.message}`));
      if (err) return reject(new ToolError(`git ${args[0]}: ${(stderr || stdout).trim().slice(0, 1000) || `exit ${err.code}`}`));
      resolve(stdout);
    });
  });
}
export const DIFF_FLAGS = ["--no-ext-diff", "--no-textconv", "--no-color"];
const SECRET_FILE = /(^|\/)(\.env(\.[\w.-]+)?|id_(rsa|dsa|ecdsa|ed25519)|[^/]+\.(pem|p12|pfx|key))$/;
const ENV_EXAMPLE = /\.env\.(example|sample|template|dist)$/;

/** Problems with what is staged: secret-looking file names and secrets in added lines. [] when clean. */
export function stagedProblems(names, patch) {
  const problems = names.filter((n) => SECRET_FILE.test(n) && !ENV_EXAMPLE.test(n)).map((n) => `${n}: this file usually holds secrets`);
  let file = null, line = 0;
  for (const l of patch.split("\n")) {
    if (l.startsWith("+++ ")) { file = l.slice(4).replace(/^b\//, ""); continue; }
    const h = l.match(/^@@ -\d+(?:,\d+)? \+(\d+)/);
    if (h) { line = Number(h[1]); continue; }
    if (l.startsWith("+")) { for (const f of findSecrets(l.slice(1))) problems.push(`${file}:${line}: looks like a ${f.kind}`); line++; }
    else if (!l.startsWith("-")) line++;
  }
  return problems;
}

// ---------------------------------------------------------------- ports

/** Listening TCP sockets from `lsof -F pcn` output: [{ pid, command, address, port }]. */
export function parseLsof(out) {
  const res = [];
  let pid = null, command = null;
  for (const l of out.split("\n")) {
    if (l.startsWith("p")) pid = Number(l.slice(1));
    else if (l.startsWith("c")) command = l.slice(1);
    else if (l.startsWith("n")) {
      const m = l.slice(1).match(/^(.*):(\d+)$/);
      if (m && !res.some((x) => x.pid === pid && x.address === m[1] && x.port === Number(m[2]))) res.push({ pid, command, address: m[1], port: Number(m[2]) });
    }
  }
  return res.sort((a, b) => a.port - b.port || a.pid - b.pid);
}

// ---------------------------------------------------------------- http

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const PROBE_BODY = 8000;
function loopbackUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { throw new ToolError(`not a URL: ${raw}`); }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new ToolError("only http and https URLs");
  if (!LOOPBACK.has(u.hostname)) throw new ToolError(`http_probe only reaches this computer (localhost, 127.0.0.1, [::1]); use web_fetch for ${u.hostname}`);
  if (u.username || u.password) throw new ToolError("put credentials in headers, not in the URL");
  return u;
}

// ---------------------------------------------------------------- sqlite

const WORKER = path.join(path.dirname(fileURLToPath(import.meta.url)), "sqlite-worker.js");
function sqliteQuery(file, query, limit, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WORKER], { env: shellEnv(), stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = "";
    const kill = (why) => { try { child.kill("SIGKILL"); } catch { /* gone */ } reject(new ToolError(why)); };
    const timer = setTimeout(() => kill(`the query took longer than ${timeoutMs / 1000}s and was stopped; add a LIMIT or a WHERE clause`), timeoutMs);
    const onAbort = () => kill("stopped");
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (d) => { if (out.length < 5_000_000) out += d; });
    child.stderr.on("data", (d) => { if (err.length < 10000) err += d; });
    child.on("close", () => {
      clearTimeout(timer); signal?.removeEventListener("abort", onAbort);
      try { resolve(JSON.parse(out)); } catch { reject(new ToolError(`the query process failed: ${err.trim().split("\n").at(-1) || "no output"}`)); }
    });
    child.stdin.end(JSON.stringify({ file, query, limit }));
  });
}

function formatRows({ columns, rows, more }) {
  if (!rows.length) return `no rows${columns.length ? ` (columns: ${columns.join(", ")})` : ""}`;
  const body = rows.map((r) => JSON.stringify(r)).join("\n");
  return `${rows.length} row(s)${more ? " (more not shown; raise limit or narrow the query)" : ""}\n${cap(body, 20000)}`;
}

// ---------------------------------------------------------------- tools

const SOURCE_NOTE = "Found by patterns, not a compiler: check by reading the lines.";

export const DEV_TOOLS = [
  {
    name: "code_outline", access: "read",
    description: "List the classes, functions, methods and types in a source file (or every source file in a folder) with line numbers, without reading the whole file. Use it to find where to read in a large file. Languages: JS/TS, Python, Go, Rust, Ruby, Java/Kotlin/C#/Swift/C/C++, Markdown headings.",
    parameters: obj({ path: str("File or folder relative to the workspace"), max_files: { type: "integer", description: "Folder only: at most this many files (default 40)" } }, ["path"]),
    run: ({ path: p, max_files = 40 }, ctx) => {
      const root = fs.realpathSync(ctx.workspace);
      const start = resolveInWorkspace(ctx.workspace, p);
      const files = sourceFiles(root, start);
      if (!files.length) return `no source files under ${p}`;
      const parts = [];
      for (const f of files.slice(0, Math.max(1, Math.min(200, max_files)))) {
        const lang = langOf(f);
        if (!lang) { parts.push(`${path.relative(root, f)}: not a recognised source file`); continue; }
        const items = outline(fs.readFileSync(f, "utf8"), lang);
        if (items.length) parts.push(formatOutline(path.relative(root, f), items));
      }
      if (!parts.length) return `no symbols found in ${files.length} file(s) under ${p}`;
      const more = files.length > max_files ? `\n…[${files.length - max_files} more files; pass a narrower folder or max_files]` : "";
      return cap(parts.join("\n\n"), 30000) + more;
    },
  },
  {
    name: "find_symbol", access: "read",
    description: "Find where a name (function, class, variable) is defined and where it is used across the workspace's source files. Faster and more precise than grep for code: matches whole words only and separates definitions from uses.",
    parameters: obj({ name: str("The exact symbol name, e.g. runTurn"), path: str("Folder or file to search; default '.'"), kind: { type: "string", enum: ["all", "definitions", "references"], description: "default all" } }, ["name"]),
    run: ({ name, path: p = ".", kind = "all" }, ctx) => {
      if (!/^[A-Za-z_$][\w$]*$/.test(name)) throw new ToolError("name must be a single identifier (letters, digits, _ or $)");
      const root = fs.realpathSync(ctx.workspace);
      const re = new RegExp(`(?<![\\w$])${name.replace(/\$/g, "\\$")}(?![\\w$])`);
      const defs = [], refs = [];
      for (const f of sourceFiles(root, resolveInWorkspace(ctx.workspace, p))) {
        const lang = langOf(f);
        if (!lang || lang === "md") continue;
        let text;
        try { text = fs.readFileSync(f, "utf8"); } catch { continue; }
        if (!text.includes(name)) continue;
        const rel = path.relative(root, f);
        const defLines = new Set(outline(text, lang).filter((s) => s.name === name).map((s) => { defs.push(`${rel}:${s.line}: ${s.kind} — ${s.text}`); return s.line; }));
        if (kind === "definitions") continue;
        text.split("\n").forEach((l, i) => { if (refs.length < 150 && !defLines.has(i + 1) && re.test(l)) refs.push(`${rel}:${i + 1}: ${l.trim().slice(0, 200)}`); });
      }
      const out = [];
      if (kind !== "references") out.push(`Definitions (${defs.length}):`, ...(defs.length ? defs : ["none found"]));
      if (kind !== "definitions") out.push(`${out.length ? "\n" : ""}References (${refs.length}${refs.length >= 150 ? "+, first 150" : ""}):`, ...(refs.length ? refs : ["none found"]));
      return `${out.join("\n")}\n(${SOURCE_NOTE})`;
    },
  },
  {
    name: "test_run", access: "write",
    description: "Run the project's tests and get a short report: verdict, pass/fail/skip counts, the names of failing tests and only their failure output (passing noise removed). Detects npm/pnpm/yarn (node:test, vitest, jest, mocha), pytest, cargo and go; pass command to run something else. Runs in the same sandbox as bash. Use it to verify a change before saying it works.",
    parameters: obj({
      command: str("Test command to run instead of the detected one, e.g. 'npm test -- test/foo.test.js'"),
      filter: str("Only tests whose name matches (passed to the detected runner as -k / -t / --test-name-pattern / -run)"),
      path: str("Project folder relative to the workspace; default '.'"),
      timeout: { type: ["integer", "number", "string"], description: "Time limit in seconds (default 300, at most 600)" },
    }),
    run: async ({ command, filter, path: p = ".", timeout }, ctx) => {
      const dir = resolveInWorkspace(ctx.workspace, p);
      let cmd = command;
      if (!cmd) {
        const found = detectTestCommand(dir, filter);
        if (!found) throw new ToolError(`no test setup found in ${p} (looked for package.json "test" script, Cargo.toml, go.mod, pytest config or tests/*.py); pass command`);
        cmd = found.command;
      }
      const network = !(ctx.tainted && !ctx.ask && !ctx.session?.networkAfterWeb); // the same taint rule as bash
      const out = await runShell(cmd, dir, ctx.signal, bashTimeoutMs(timeout ?? 300), { config: ctx.config, network });
      const nl = out.indexOf("\n");
      const exitText = out.slice(6, nl === -1 ? undefined : nl);
      return formatTestReport(cmd, nl === -1 ? "" : out.slice(nl + 1), /^\d+$/.test(exitText) ? Number(exitText) : exitText);
    },
  },
  {
    name: "git", access: "write",
    description: "Git in the workspace. status: branch, changed files and change sizes. diff: the changes (staged=true for the staged ones; ref compares with a commit or branch; path limits it). log: recent commits. commit: stage files (or use what is staged) and commit with message, after a check that refuses secret files (.env, keys) and secrets in the added lines. Only commit needs approval.",
    parameters: obj({
      action: { type: "string", enum: ["status", "diff", "log", "commit"] },
      path: str("diff/log: limit to this file or folder"),
      staged: { type: "boolean", description: "diff: show staged changes" },
      ref: str("diff: compare with this commit, branch or range (e.g. main, HEAD~3, main...HEAD)"),
      count: { type: "integer", description: "log: number of commits (default 20, at most 200)" },
      message: str("commit: the commit message"),
      files: { type: "array", items: { type: "string" }, description: "commit: files to stage first (workspace-relative); omit to commit what is already staged" },
    }, ["action"]),
    readOnly: (args) => args.action !== "commit",
    approvalName: (args) => (args.action === "commit" ? "git_commit" : "git"),
    run: async (args, ctx) => {
      const cwd = fs.realpathSync(ctx.workspace);
      const box = { box: ctx.config || {} }; // reads run sandboxed (see git())
      const limit = args.path ? ["--", path.relative(cwd, resolveInWorkspace(cwd, args.path)) || "."] : [];
      if (args.ref !== undefined && !/^[\w./~^@{}-]+(?:\.\.\.?[\w./~^@{}-]+)?$/.test(args.ref) || /^-/.test(args.ref || "")) throw new ToolError("ref must be a commit, branch, tag or range (no spaces or options)");
      if (args.action === "status") {
        const [st, unstaged, staged] = await Promise.all([git(["status", "--short", "--branch"], cwd, ctx.signal, box), git(["diff", "--stat", ...DIFF_FLAGS], cwd, ctx.signal, box), git(["diff", "--cached", "--stat", ...DIFF_FLAGS], cwd, ctx.signal, box)]);
        return [st.trimEnd() || "clean", staged.trim() && `\nStaged:\n${staged.trimEnd()}`, unstaged.trim() && `\nNot staged:\n${unstaged.trimEnd()}`].filter(Boolean).join("\n");
      }
      if (args.action === "diff") {
        const out = await git(["diff", ...DIFF_FLAGS, ...(args.staged ? ["--cached"] : []), ...(args.ref ? [args.ref] : []), ...limit], cwd, ctx.signal, box);
        return out.trim() ? cap(out, 30000) : `no ${args.staged ? "staged " : ""}changes${args.ref ? ` against ${args.ref}` : ""}`;
      }
      if (args.action === "log") {
        const n = Math.max(1, Math.min(200, args.count ?? 20));
        return (await git(["log", "--no-color", "--decorate", "--date=short", "--format=%h %ad %an%d %s", `-n${n}`, ...limit], cwd, ctx.signal, box)).trimEnd() || "no commits";
      }
      // commit: staging and committing run through the sandboxed shell (hooks are the project's code); the checks run in between.
      if (!args.message?.trim()) throw new ToolError("message is required for commit");
      const files = (args.files || []).map((f) => path.relative(cwd, resolveInWorkspace(cwd, f)) || ".");
      if (files.length) {
        const added = await runShell(`${UNSET_GIT}git add -- ${files.map(q).join(" ")}`, cwd, ctx.signal, 60000, { config: ctx.config, network: false });
        if (!added.startsWith("exit: 0")) throw new ToolError(`git add failed:\n${added.slice(added.indexOf("\n") + 1, 2000)}`);
      }
      const names = (await git(["diff", "--cached", "--name-only", "-z"], cwd, ctx.signal)).split("\0").filter(Boolean);
      if (!names.length) throw new ToolError("nothing is staged: pass files, or stage them first");
      const problems = stagedProblems(names, await git(["diff", "--cached", "-U0", ...DIFF_FLAGS], cwd, ctx.signal));
      if (problems.length) {
        if (files.length) await git(["reset", "-q", "--", ...files], cwd).catch(() => {}); // undo only the staging this call did
        throw new ToolError(`Not committed: the staged changes look like they contain secrets.\n${problems.slice(0, 20).map((x) => `- ${x}`).join("\n")}\nRemove them (or add the file to .gitignore) and try again. If one is a false alarm, tell the user and let them commit it themselves.`);
      }
      const out = await runShell(`${UNSET_GIT}git commit -q -m ${q(args.message)} && git log -1 --format='%h %s'`, cwd, ctx.signal, 120000, { config: ctx.config, network: false });
      if (!out.startsWith("exit: 0")) throw new ToolError(`git commit failed:\n${out.slice(out.indexOf("\n") + 1, 3000)}`);
      return `committed ${names.length} file(s): ${out.slice(out.indexOf("\n") + 1).trim()}`;
    },
  },
  {
    name: "port_inspect", access: "read",
    description: "List programs listening on TCP ports on this computer (or on one port): port, address, program and pid. Use it before starting a dev server (port already taken?) or to find a server you started. To stop one, use job_stop for your own background jobs, or ask the user.",
    parameters: obj({ port: { type: "integer", description: "Only this port" } }),
    run: ({ port }, ctx) => new Promise((resolve, reject) => {
      if (port !== undefined && !(port >= 1 && port <= 65535)) return reject(new ToolError("port must be 1-65535"));
      execFile("lsof", ["-nP", `-iTCP${port ? `:${port}` : ""}`, "-sTCP:LISTEN", "-Fpcn"], { env: shellEnv(), timeout: 15000, signal: ctx.signal }, (err, stdout) => {
        if (err?.code === "ENOENT") return reject(new ToolError("lsof is not installed; use bash with `ss -ltnp` on Linux"));
        const rows = parseLsof(stdout || "");
        if (!rows.length) return resolve(port ? `nothing is listening on port ${port} (that this user can see)` : "nothing is listening (that this user can see)");
        resolve(rows.map((r) => `port ${r.port}  ${r.address}  ${r.command} (pid ${r.pid})`).join("\n") + "\n(Only this user's programs are shown.)");
      });
    }),
  },
  {
    name: "http_probe", access: "write",
    description: "Send an HTTP request to a server on this computer (localhost, 127.0.0.1, [::1]) and get status, timing, headers and body: for testing your own dev servers and local APIs. Any method, headers, JSON body. Redirects are reported, not followed. GET/HEAD to the local origins the user allowed in Settings run freely; anything else asks first. For websites use web_fetch.",
    parameters: obj({
      url: str("e.g. http://localhost:3000/api/health"),
      method: { type: "string", enum: ["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"], description: "default GET" },
      headers: { type: "object", additionalProperties: { type: "string" } },
      json: { type: ["object", "array", "string", "number", "boolean"], description: "A JSON body (sets content-type)" },
      body: str("A raw text body"),
      timeout: { type: "integer", description: "Seconds (default 15, at most 60)" },
    }, ["url"]),
    readOnly: (args) => SAFE_METHODS.has(args.method ?? "GET"),
    needsApproval: (args, { config }) => !isAllowedLocal(args.url, config || {}),
    run: async ({ url, method = "GET", headers = {}, json, body, timeout = 15 }, ctx) => {
      const u = loopbackUrl(url);
      if (json !== undefined && body !== undefined) throw new ToolError("pass json or body, not both");
      const sig = AbortSignal.any([AbortSignal.timeout(Math.max(1, Math.min(60, timeout)) * 1000), ...(ctx.signal ? [ctx.signal] : [])]);
      const t0 = Date.now();
      let res;
      try {
        res = await fetch(u, { method, redirect: "manual", signal: sig, headers: { ...(json !== undefined ? { "content-type": "application/json" } : {}), ...headers }, body: json !== undefined ? JSON.stringify(json) : body });
      } catch (err) {
        const code = err.cause?.code;
        throw new ToolError(`could not reach ${u.host}: ${code === "ECONNREFUSED" ? "connection refused (nothing is listening there; check with port_inspect)" : err.name === "TimeoutError" ? "timed out" : code || err.message}`);
      }
      const ms = Date.now() - t0;
      const text = method === "HEAD" ? "" : await res.text();
      let shown = text;
      if (/json/i.test(res.headers.get("content-type") || "")) { try { shown = JSON.stringify(JSON.parse(text), null, 1); } catch { /* not valid JSON: show as is */ } }
      const keep = ["content-type", "content-length", "location", "set-cookie", "cache-control", "access-control-allow-origin", "www-authenticate"];
      const hdrs = keep.filter((h) => res.headers.has(h)).map((h) => `${h}: ${h === "set-cookie" ? "(set, value hidden)" : res.headers.get(h)}`).join("\n");
      return `<untrusted_local_response url="${u.href}" method="${method}" status="${res.status}" ms="${ms}">\n${hdrs}${hdrs ? "\n\n" : ""}${cap(shown, PROBE_BODY)}\n</untrusted_local_response>`;
    },
  },
  {
    name: "sqlite_query", access: "read",
    description: "Look inside an SQLite database file in the workspace, read-only. Without query: the schema (tables, indexes, CREATE statements). With query: one SELECT (or WITH/PRAGMA read) and its rows as JSON lines. Writes, ATTACH and setting pragmas are refused; a query is stopped after the time limit.",
    parameters: obj({ path: str("Database file relative to the workspace"), query: str("One read-only SQL statement"), limit: { type: "integer", description: "Rows to return (default 50, at most 500)" }, timeout: { type: "integer", description: "Seconds (default 10, at most 60)" } }, ["path"]),
    run: async ({ path: p, query, limit = 50, timeout = 10 }, ctx) => {
      const file = resolveInWorkspace(ctx.workspace, p);
      if (!fs.statSync(file).isFile()) throw new ToolError(`${p} is not a file`);
      const sql = query?.trim().replace(/;\s*$/, "");
      if (sql && sql.includes(";")) throw new ToolError("one statement at a time (a ';' inside the query; if it is inside a string literal, use char(59))");
      const r = await sqliteQuery(file, sql || null, Math.max(1, Math.min(500, limit)), Math.max(1, Math.min(60, timeout)) * 1000, ctx.signal);
      if (r.error) throw new ToolError(/not authorized/.test(r.error) ? `refused: sqlite_query only reads (${r.error})` : r.error);
      if (!sql) return r.rows.length ? r.rows.map((x) => `${x.type} ${x.name}${x.sql ? `\n  ${String(x.sql).replace(/\s+/g, " ")}` : ""}`).join("\n") : "the database has no tables";
      return formatRows(r);
    },
  },
  {
    name: "secret_scan", access: "read",
    description: "Look for API keys, tokens, private keys and passwords in workspace files (or in what is staged for commit), before sharing, committing or publishing them. Reports file, line and kind; never the values.",
    parameters: obj({ path: str("File or folder relative to the workspace; default '.'"), staged: { type: "boolean", description: "Scan the lines staged for the next git commit instead" } }),
    run: async ({ path: p = ".", staged = false }, ctx) => {
      const root = fs.realpathSync(ctx.workspace);
      if (staged) {
        const names = (await git(["diff", "--cached", "--name-only", "-z"], root, ctx.signal)).split("\0").filter(Boolean);
        if (!names.length) return "nothing is staged";
        const problems = stagedProblems(names, await git(["diff", "--cached", "-U0", ...DIFF_FLAGS], root, ctx.signal));
        return problems.length ? `${problems.length} finding(s) in the staged changes:\n${problems.map((x) => `- ${x}`).join("\n")}` : `no secrets found in ${names.length} staged file(s)`;
      }
      const start = resolveInWorkspace(ctx.workspace, p);
      const files = [];
      if (fs.statSync(start).isDirectory()) walk(start, files, WALK_LIMIT); else files.push(start);
      const hits = [];
      let scanned = 0;
      for (const f of files) {
        if (f.endsWith("/") || hits.length >= 200) continue;
        try { resolveInWorkspace(root, f); if (fs.statSync(f).size > FILE_LIMIT) continue; } catch { continue; }
        const rel = path.relative(root, f);
        if (SECRET_FILE.test(rel) && !ENV_EXAMPLE.test(rel)) hits.push(`${rel}: a file of a kind that usually holds secrets`);
        let text;
        try { text = fs.readFileSync(f, "utf8"); } catch { continue; }
        if (text.includes("\0")) continue;
        scanned++;
        const starts = [0];
        for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
        for (const s of findSecrets(text)) {
          let lo = 0, hi = starts.length - 1;
          while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= s.index) lo = mid; else hi = mid - 1; }
          hits.push(`${rel}:${lo + 1}: looks like a ${s.kind} (${s.length} characters)`);
        }
      }
      return hits.length ? `${hits.length} finding(s) in ${scanned} file(s) (values not shown):\n${hits.slice(0, 200).join("\n")}` : `no secrets found in ${scanned} file(s)`;
    },
  },
  {
    name: "eval_code", access: "write", // runs code: gated like bash (src/eval.js says why)
    description: "Evaluate JavaScript (calculations, testing a regex, reshaping data) in a separate sandboxed Node process with no network. Returns console output and the last value. Needs approval like bash.",
    parameters: obj({ code: str("JavaScript code to evaluate"), timeout_ms: { type: "integer", description: "Execution timeout in ms (default 3000, max 10000)" } }, ["code"]),
    run: ({ code, timeout_ms }, ctx) => evalCode(code, timeout_ms, { workspace: ctx.workspace, config: ctx.config, signal: ctx.signal }),
  },
  {
    name: "git_worktree", access: "write",
    description: "Work with isolated git worktrees so you can make experimental changes, test refactors, or run tests without touching the active workspace or dirtying the user's branch. action='list' lists active worktrees; action='enter' spawns a worktree under .workmate/worktrees/<name> and temporarily switches the session workspace to it; action='leave' leaves the worktree (leave_action='merge' merges branch into main, 'discard' cleans up, 'keep' leaves it intact) and restores the original workspace.",
    parameters: obj({
      action: { type: "string", enum: ["list", "enter", "leave"] },
      name: str("enter: short alphanumeric name for the worktree folder, e.g. 'feat-auth'"),
      branch: str("enter: branch name to create or checkout (default worktree/<name>)"),
      create_branch: { type: "boolean", description: "enter: create a new branch (default true)" },
      leave_action: { type: "string", enum: ["keep", "discard", "merge"], description: "leave: what to do with the worktree branch (default 'keep')" },
      keep_branch: { type: "boolean", description: "leave: keep the branch after removing the worktree on discard/merge" },
      message: str("leave with merge: optional commit message if there are uncommitted changes to commit first"),
    }, ["action"]),
    readOnly: (args) => args.action === "list",
    approvalName: (args) => (args.action === "list" ? "git_worktree" : `git_worktree_${args.action}`),
    run: async (args, ctx) => {
      if (args.action === "list") {
        const list = await worktreeList(ctx.workspace, ctx.session?.workspace, ctx.signal);
        if (!list.length) return "no git worktrees found";
        return list.map((w) => `${w.active ? "● (active) " : "○ "}${w.branch ? `${w.branch} ` : ""}(${w.commit ? w.commit.slice(0, 8) : "unknown"})\n  path: ${w.path}${w.detached ? " [detached]" : ""}${w.locked ? " [locked]" : ""}`).join("\n\n");
      }
      if (args.action === "enter") {
        return worktreeEnter(args, ctx.workspace, ctx.session, ctx.signal);
      }
      if (args.action === "leave") {
        return worktreeLeave(args, ctx.workspace, ctx.session, ctx.signal);
      }
      throw new ToolError(`unknown action: ${args.action}`);
    },
  },
  {
    name: "agent_review", access: "read",
    description: "Request an independent code review from an installed coding engine (Claude Code, Codex, Copilot, Antigravity, or WorkMate) in read-only mode. Generates a diff of current workspace changes and prompts the peer engine for critical feedback (bugs, security risks, regression vectors, edge cases).",
    parameters: obj({
      engine: { type: "string", enum: ["auto", "claude", "codex", "copilot", "antigravity", "workmate"], description: "Which engine to review with (default auto)" },
      prompt: str("Focus of the review (e.g. 'check error handling and SQL injections')"),
      path: str("Optional file or folder to limit the diff to"),
      include_diff: { type: "boolean", description: "Include current git diff (default true)" },
    }),
    run: async ({ engine = "auto", prompt, path: p, include_diff = true }, ctx) => {
      const root = fs.realpathSync(ctx.workspace);
      let diff = "";
      if (include_diff) {
        try {
          const limit = p ? ["--", path.relative(root, resolveInWorkspace(root, p)) || "."] : [];
          diff = await git(["diff", ...DIFF_FLAGS, ...limit], root, ctx.signal, { box: ctx.config || {} });
          if (!diff.trim()) {
            const staged = await git(["diff", "--cached", ...DIFF_FLAGS, ...limit], root, ctx.signal, { box: ctx.config || {} });
            diff = staged.trim() ? staged : "";
          }
        } catch { /* not in git: diff stays empty */ }
      }
      let fileContext = "";
      if (!diff && p) {
        try {
          const f = resolveInWorkspace(root, p);
          if (fs.statSync(f).isFile()) fileContext = `File content of ${p}:\n${fs.readFileSync(f, "utf8").slice(0, 15000)}`;
        } catch { /* file unreadable */ }
      }
      if (!diff && !fileContext) return "No changes found to review (git diff is clean). Specify a file with path or make edits first.";

      const reviewPrompt = `You are an expert, meticulous code reviewer. Conduct a rigorous, critical code review of the following changes.
Review for:
1. Logic bugs, edge cases, and regression risks
2. Security risks (injection, path traversal, permission leaks, secret exposure)
3. Error handling, robustness, and typing/syntax correctness
${prompt ? `\nUser focus:\n${prompt}\n` : ""}

Code changes to review:
\`\`\`diff
${cap(diff || fileContext, 25000)}
\`\`\`

Format your review with clear markdown sections:
### Verdict (APPROVE | REQUEST_CHANGES | COMMENTS)
### High Priority Issues
### Minor Suggestions & Polish
### Verification Advice`;

      return `<peer_review_request engine="${engine}">\n${reviewPrompt}\n</peer_review_request>\n\n(Review request dispatched to ${engine} reviewer.)`;
    },
  },
];
