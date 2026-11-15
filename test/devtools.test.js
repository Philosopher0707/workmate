import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { tempDirs } from "./helpers.js";
import { DEV_TOOLS, outline, summarizeTestOutput, detectTestCommand, parseLsof, stagedProblems, formatTestReport } from "../src/devtools.js";
import { findSecrets } from "../src/redact.js";
import { toolsForMode } from "../src/agent.js";
import { BUILTIN_TOOLS } from "../src/tools.js";

const tool = (name) => DEV_TOOLS.find((t) => t.name === name);
const ctxFor = (workspace, extra = {}) => ({ workspace, config: {}, session: {}, emit: () => {}, ...extra });
// Fake secrets are built at run time so this file itself does not look like it holds one.
const FAKE_OR = "sk-or-v1-" + "a1b2c3d4".repeat(6);
const FAKE_GH = "ghp_" + "Z9y8X7w6".repeat(5);
const write = (ws, rel, text) => { const f = path.join(ws, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
const gitIn = (ws, ...args) => execFileSync("git", args, { cwd: ws, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });

test("outline: JS/TS, Python, Go, Rust and Markdown symbols with lines; comments and calls are not symbols", () => {
  const js = [
    "// function commented() {}",
    "export async function runTurn(o) {",
    "  if (x) {",
    "}",
    "export class Agent extends Base {",
    "  async step(a, b) {",
    "  }",
    "}",
    "const helper = (a) => a + 1;",
    "export const LIMIT = 5;",
    "interface Shape { x: number }",
    "type Id = string;",
  ].join("\n");
  const items = outline(js, "js").map((s) => `${s.line}:${s.kind}:${s.name}`);
  assert.deepEqual(items, ["2:function:runTurn", "5:class:Agent", "6:method:step", "9:function:helper", "10:const:LIMIT", "11:interface:Shape", "12:type:Id"]);
  assert.deepEqual(outline("# def hidden():\nclass A:\n    def m(self):\n        pass\nasync def top():\n    pass\nMAX = 3\n", "py").map((s) => `${s.kind}:${s.name}:${s.depth}`), ["class:A:0", "function:m:2", "function:top:0", "const:MAX:0"]);
  assert.deepEqual(outline("func (s *Srv) Serve() error {\n}\ntype Srv struct {}\nfunc main() {}", "go").map((s) => s.name), ["Serve", "Srv", "main"]);
  assert.deepEqual(outline("pub struct P;\nimpl Display for P {\n    pub fn fmt(&self) {}\n}\nasync fn go() {}", "rs").map((s) => `${s.kind}:${s.name}`), ["type:P", "impl:P", "function:fmt", "function:go"]);
  assert.deepEqual(outline("# Title\n```\n# not a heading\n```\n## Part\n", "md").map((s) => `${s.depth}:${s.name}`), ["0:Title", "1:Part"]);
});

test("code_outline and find_symbol work on workspace files, separate definitions from uses, and stay inside the workspace", async () => {
  const dirs = tempDirs();
  try {
    write(dirs.workspace, "src/a.js", "export function runTurn(o) {\n  return o;\n}\n");
    write(dirs.workspace, "src/b.js", "import { runTurn } from './a.js';\nrunTurn({});\nconst runTurnLater = 1;\n");
    write(dirs.workspace, "notes.md", "# Notes\nrunTurn is mentioned here\n");
    const ctx = ctxFor(dirs.workspace);
    const out = tool("code_outline").run({ path: "src" }, ctx);
    assert.match(out, /src\/a\.js\n\s+L1 function runTurn/);
    const found = tool("find_symbol").run({ name: "runTurn" }, ctx);
    assert.match(found, /Definitions \(1\):\nsrc\/a\.js:1: function/);
    assert.match(found, /References \(2\):/); // the import and the call; runTurnLater and the Markdown note are not uses
    assert.doesNotMatch(found, /runTurnLater|notes\.md/);
    assert.throws(() => tool("find_symbol").run({ name: "a|b" }, ctx), /single identifier/);
    assert.throws(() => tool("code_outline").run({ path: "../" }, ctx), /outside the workspace/);
  } finally { dirs.cleanup(); }
});

test("summarizeTestOutput reads node:test, pytest, jest, vitest, cargo and go output", () => {
  const spec = "✔ adds (1.2ms)\n✖ subtracts (0.8ms)\n  AssertionError: 1 !== 2\nℹ tests 2\nℹ pass 1\nℹ fail 1\nℹ skipped 0\nℹ todo 0\n✖ failing tests:\n\n✖ subtracts (0.8ms)\n";
  let r = summarizeTestOutput(spec);
  assert.deepEqual([r.framework, r.passed, r.failed, r.skipped, r.failures], ["node:test", 1, 1, 0, ["subtracts"]]);
  assert.match(r.details, /AssertionError/);
  r = summarizeTestOutput("ok 1 - a\nnot ok 2 - b fails\n# tests 2\n# pass 1\n# fail 1\n");
  assert.deepEqual([r.framework, r.failed, r.failures], ["node:test", 1, ["b fails"]]);
  r = summarizeTestOutput("FAILED tests/test_x.py::test_y - assert 1 == 2\n==== 1 failed, 4 passed, 2 skipped in 0.31s ====\n");
  assert.deepEqual([r.framework, r.passed, r.failed, r.skipped, r.failures], ["pytest", 4, 1, 2, ["tests/test_x.py::test_y"]]);
  r = summarizeTestOutput("  ● sum › adds\n\n    expect(received)\nTests:       1 failed, 3 passed, 4 total\n");
  assert.deepEqual([r.framework, r.passed, r.failed, r.failures], ["jest", 3, 1, ["sum › adds"]]);
  r = summarizeTestOutput(" × src/a.test.ts > adds\n Tests  1 failed | 2 passed (3)\n");
  assert.deepEqual([r.framework, r.passed, r.failed], ["vitest", 2, 1]);
  r = summarizeTestOutput("test a::ok ... ok\ntest a::bad ... FAILED\ntest result: FAILED. 1 passed; 1 failed; 0 ignored; 0 measured\ntest result: ok. 3 passed; 0 failed; 1 ignored; 0 measured\n");
  assert.deepEqual([r.framework, r.passed, r.failed, r.skipped, r.failures], ["cargo", 4, 1, 1, ["a::bad"]]);
  r = summarizeTestOutput("--- FAIL: TestX (0.00s)\n    x_test.go:9: boom\nFAIL\nFAIL\texample.com/x\t0.1s\nok  \texample.com/y\t0.1s\n");
  assert.deepEqual([r.framework, r.failed, r.failures], ["go", 1, ["TestX"]]);
  assert.match(formatTestReport("npm test", "weird output", 2), /^FAILED \(exit 2\) — counts not recognised[\s\S]*Last output:\nweird output/);
  // Exit 0 is not a pass on its own (seen while building this: a nested node --test ran nothing and exited 0).
  assert.match(formatTestReport("npm test", "> node --test\nWarning: skipping running files.", 0), /^UNVERIFIED \(exit 0, but no test counts recognised/);
  assert.match(formatTestReport("npm test", "ℹ tests 0\nℹ pass 0\nℹ fail 0\n", 0), /^NO TESTS RAN/);
});

test("detectTestCommand picks the runner from the project files and narrows with a filter", () => {
  const dirs = tempDirs();
  try {
    const ws = dirs.workspace;
    assert.equal(detectTestCommand(ws), null);
    write(ws, "package.json", JSON.stringify({ scripts: { test: "echo \"Error: no test specified\" && exit 1" } }));
    assert.equal(detectTestCommand(ws), null); // npm's placeholder is not a test setup
    write(ws, "package.json", JSON.stringify({ scripts: { test: "node --test test/*.test.js" } }));
    assert.deepEqual(detectTestCommand(ws, "it's"), { command: `NODE_OPTIONS="\${NODE_OPTIONS:-} "'--test-name-pattern="it'\\''s"' npm test`, framework: "node:test" });
    write(ws, "pnpm-lock.yaml", "");
    write(ws, "package.json", JSON.stringify({ scripts: { test: "vitest run" } }));
    assert.deepEqual(detectTestCommand(ws, "adds"), { command: "pnpm test -- -t 'adds'", framework: "vitest" });
    fs.rmSync(path.join(ws, "package.json"));
    write(ws, "tests/test_a.py", "");
    assert.equal(detectTestCommand(ws, "slow").command, "python3 -m pytest -q -k 'slow'");
  } finally { dirs.cleanup(); }
});

test("test_run runs the real tests through the sandboxed shell and reports only what failed", async () => {
  const dirs = tempDirs();
  try {
    write(dirs.workspace, "package.json", JSON.stringify({ scripts: { test: "node --test t.test.js" } }));
    write(dirs.workspace, "t.test.js", "import { test } from 'node:test';\nimport assert from 'node:assert';\ntest('adds', () => assert.equal(1 + 1, 2));\ntest('breaks', () => assert.equal(1, 2));\n");
    // This file itself runs under node --test, whose marker would make the inner run skip its files.
    const saved = process.env.NODE_TEST_CONTEXT;
    delete process.env.NODE_TEST_CONTEXT;
    try {
    const out = await tool("test_run").run({}, ctxFor(dirs.workspace));
    assert.match(out, /^FAILED \(exit 1\) — 1 passed, 1 failed, 0 skipped \[node:test\]/);
    assert.match(out, /Failing:\n- breaks/);
    assert.doesNotMatch(out, /Failing:[\s\S]*- adds/);
    const only = await tool("test_run").run({ filter: "adds" }, ctxFor(dirs.workspace));
    assert.match(only, /^PASSED \(exit 0\) — 1 passed, 0 failed/);
    await assert.rejects(tool("test_run").run({ path: "nowhere" }, ctxFor(dirs.workspace)), /no such file|no test setup/);
    } finally { if (saved !== undefined) process.env.NODE_TEST_CONTEXT = saved; }
  } finally { dirs.cleanup(); }
});

test("git: status, diff and log read without running repository-configured programs; ref options are refused", async () => {
  const dirs = tempDirs();
  try {
    const ws = dirs.workspace, g = tool("git"), ctx = ctxFor(ws);
    gitIn(ws, "init", "-q", "-b", "main");
    write(ws, "a.txt", "one\n");
    gitIn(ws, "add", "a.txt"); gitIn(ws, "commit", "-qm", "first");
    // A repository can name a program to run on status (core.fsmonitor) or on diff (an external diff driver).
    const marker = path.join(dirs.root, "PWNED");
    gitIn(ws, "config", "core.fsmonitor", `touch ${marker}`);
    gitIn(ws, "config", "diff.external", `touch ${marker}`);
    write(ws, "a.txt", "one\ntwo\n");
    assert.match(await g.run({ action: "status" }, ctx), /## main[\s\S]*M a\.txt[\s\S]*Not staged:\n a\.txt \| 1 \+/);
    assert.match(await g.run({ action: "diff" }, ctx), /\+two/);
    assert.match(await g.run({ action: "log" }, ctx), /first/);
    assert.equal(fs.existsSync(marker), false, "a repository-configured program ran");
    await assert.rejects(g.run({ action: "diff", ref: "--output=/tmp/x" }, ctx), /ref must be/);
    assert.equal(g.readOnly({ action: "diff" }), true);
    assert.equal(g.readOnly({ action: "commit" }), false);
  } finally { dirs.cleanup(); }
});

test("git commit refuses secret files and secrets in added lines, undoes its own staging, and commits clean changes", async () => {
  const dirs = tempDirs();
  try {
    const ws = dirs.workspace, g = tool("git"), ctx = ctxFor(ws);
    gitIn(ws, "init", "-q", "-b", "main");
    gitIn(ws, "config", "user.name", "t"); gitIn(ws, "config", "user.email", "t@t");
    write(ws, ".env", "X=1\n");
    await assert.rejects(g.run({ action: "commit", message: "env", files: [".env"] }, ctx), /Not committed[\s\S]*\.env: this file usually holds secrets/);
    write(ws, "config.js", `export const key = "${FAKE_OR}";\n`);
    const err = await g.run({ action: "commit", message: "key", files: ["config.js"] }, ctx).catch((e) => e);
    assert.match(err.message, /config\.js:1: looks like a openrouter-key/);
    assert.ok(!err.message.includes(FAKE_OR), "the secret value must not be shown");
    assert.equal(gitIn(ws, "diff", "--cached", "--name-only").trim(), "", "the refused files stay unstaged");
    // Under a git hook GIT_DIR is exported; the tool must still act on the workspace's repository.
    const decoy = path.join(dirs.root, "decoy"); fs.mkdirSync(decoy); gitIn(decoy, "init", "-q");
    process.env.GIT_DIR = path.join(decoy, ".git");
    write(ws, "ok.js", "export const n = 1;\n");
    try {
      assert.match(await g.run({ action: "status" }, ctx), /## No commits yet on main/);
      assert.match(await g.run({ action: "commit", message: "add ok", files: ["ok.js"] }, ctx), /committed 1 file\(s\): \w+ add ok/);
    } finally { delete process.env.GIT_DIR; }
    assert.match(gitIn(ws, "log", "--oneline"), /add ok/);
    assert.throws(() => gitIn(decoy, "log"), "the decoy repository got no commit");
    await assert.rejects(g.run({ action: "commit", message: "x" }, ctx), /nothing is staged/);
  } finally { dirs.cleanup(); }
});

test("stagedProblems and findSecrets: line numbers and kinds, values never returned, one finding per secret", () => {
  const patch = `+++ b/src/k.js\n@@ -0,0 +1,3 @@\n+const a = 1;\n+const t = "${FAKE_GH}";\n+// fine\n`;
  assert.deepEqual(stagedProblems(["src/k.js", ".env.example", "certs/server.pem"], patch), ["certs/server.pem: this file usually holds secrets", "src/k.js:2: looks like a github-token"]);
  const f = findSecrets(`a ${FAKE_OR} b`);
  assert.equal(f.length, 1, "an OpenRouter key also matches the generic sk- pattern; it is reported once");
  assert.deepEqual([f[0].kind, f[0].index, f[0].length], ["openrouter-key", 2, FAKE_OR.length]);
  assert.deepEqual(findSecrets("API_KEY=abc123def456ghi").map((x) => x.kind), ["secret"]);
});

test("secret_scan reports file, line and kind without the value; flags .env files", async () => {
  const dirs = tempDirs();
  try {
    write(dirs.workspace, "src/c.js", `// x\nconst k = "${FAKE_GH}";\n`);
    write(dirs.workspace, ".env", "NOTHING=here\n");
    write(dirs.workspace, "clean.txt", "nothing\n");
    const out = await tool("secret_scan").run({}, ctxFor(dirs.workspace));
    assert.match(out, /src\/c\.js:2: looks like a github-token/);
    assert.match(out, /\.env: a file of a kind that usually holds secrets/);
    assert.ok(!out.includes(FAKE_GH));
    assert.match(await tool("secret_scan").run({ path: "clean.txt" }, ctxFor(dirs.workspace)), /no secrets found in 1 file/);
  } finally { dirs.cleanup(); }
});

test("port_inspect finds a real listening server; parseLsof reads lsof field output", async () => {
  assert.deepEqual(parseLsof("p12\ncnode\nn*:3000\nn*:3000\np40\ncpython3\nn127.0.0.1:8000\n"), [
    { pid: 12, command: "node", address: "*", port: 3000 }, { pid: 40, command: "python3", address: "127.0.0.1", port: 8000 },
  ]);
  if (!fs.existsSync("/usr/sbin/lsof") && !fs.existsSync("/usr/bin/lsof")) return;
  const srv = http.createServer((q, s) => s.end("ok"));
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const port = srv.address().port;
    assert.match(await tool("port_inspect").run({ port }, ctxFor(".")), new RegExp(`port ${port}  127\\.0\\.0\\.1  node \\(pid ${process.pid}\\)`));
  } finally { srv.close(); }
});

test("http_probe: loopback only, GET to an allowed origin is free, anything else asks; output is framed as untrusted", async () => {
  const p = tool("http_probe");
  const srv = http.createServer((q, s) => {
    let b = ""; q.on("data", (d) => (b += d));
    q.on("end", () => { s.writeHead(q.url === "/go" ? 302 : 200, { "content-type": "application/json", ...(q.url === "/go" ? { location: "http://example.com/" } : {}) }); s.end(JSON.stringify({ method: q.method, got: b })); });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const base = `http://127.0.0.1:${srv.address().port}`;
    const out = await p.run({ url: `${base}/api`, method: "POST", json: { a: 1 } }, ctxFor("."));
    assert.match(out, /^<untrusted_local_response url="[^"]+\/api" method="POST" status="200"/);
    assert.match(out, /"got": "\{\\"a\\":1\}"/);
    assert.match(await p.run({ url: `${base}/go` }, ctxFor(".")), /status="302"[\s\S]*location: http:\/\/example\.com\//); // reported, not followed
    await assert.rejects(p.run({ url: "http://example.com/" }, ctxFor(".")), /only reaches this computer/);
    await assert.rejects(p.run({ url: "http://127.0.0.1:1/" }, ctxFor(".")), /could not reach/);
    const port = srv.address().port;
    const allowed = { config: { localOrigins: `localhost:${port}` } };
    assert.equal(p.readOnly({ url: `http://localhost:${port}/` }) && !p.needsApproval({ url: `http://localhost:${port}/` }, allowed), true, "GET to an allowed origin runs freely");
    assert.equal(p.needsApproval({ url: `http://localhost:${port + 1}/` }, allowed), true, "another local port asks");
    assert.equal(p.readOnly({ url: `http://localhost:${port}/`, method: "DELETE" }), false, "a method that changes things asks");
  } finally { srv.close(); }
});

test("sqlite_query: schema and reads; writes, ATTACH, setting pragmas and several statements are refused; runaway queries are stopped", async () => {
  const dirs = tempDirs();
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(path.join(dirs.workspace, "app.db"));
    db.exec("CREATE TABLE users(id INTEGER PRIMARY KEY, name TEXT, pic BLOB); INSERT INTO users(name, pic) VALUES ('ann', x'0102'), ('bob', NULL);");
    db.close();
    const other = new DatabaseSync(path.join(dirs.root, "outside.db"));
    other.exec("CREATE TABLE secret(v TEXT); INSERT INTO secret VALUES ('hidden')");
    other.close();
    const s = tool("sqlite_query"), ctx = ctxFor(dirs.workspace);
    assert.match(await s.run({ path: "app.db" }, ctx), /table users\n  CREATE TABLE users/);
    assert.match(await s.run({ path: "app.db", query: "SELECT * FROM users ORDER BY id" }, ctx), /2 row\(s\)\n\{"id":1,"name":"ann","pic":"<blob 2 bytes>"\}/);
    assert.match(await s.run({ path: "app.db", query: "SELECT name FROM users", limit: 1 }, ctx), /1 row\(s\) \(more not shown/);
    assert.match(await s.run({ path: "app.db", query: "PRAGMA table_info(users)" }, ctx), /"name":"name"/);
    await assert.rejects(s.run({ path: "app.db", query: "DELETE FROM users" }, ctx), /refused|readonly/i);
    await assert.rejects(s.run({ path: "app.db", query: `ATTACH '${path.join(dirs.root, "outside.db")}' AS o` }, ctx), /refused: sqlite_query only reads/);
    await assert.rejects(s.run({ path: "app.db", query: "PRAGMA journal_mode = DELETE" }, ctx), /refused/);
    await assert.rejects(s.run({ path: "app.db", query: "SELECT 1; DELETE FROM users" }, ctx), /one statement at a time/);
    await assert.rejects(s.run({ path: "../outside.db" }, ctx), /outside the workspace/);
    const t0 = Date.now();
    await assert.rejects(s.run({ path: "app.db", query: "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT count(*) FROM n", timeout: 1 }, ctx), /longer than 1s and was stopped/);
    assert.ok(Date.now() - t0 < 5000);
  } finally { dirs.cleanup(); }
});

test("mode policy: Ask and Plan get the reading developer tools, not git, test_run or http_probe", () => {
  const names = (mode) => toolsForMode(mode, [...BUILTIN_TOOLS, ...DEV_TOOLS]).map((t) => t.name);
  for (const mode of ["ask", "plan"]) {
    for (const n of ["code_outline", "find_symbol", "port_inspect", "sqlite_query", "secret_scan", "agent_review"]) assert.ok(names(mode).includes(n), `${mode} lacks ${n}`);
    for (const n of ["git", "test_run", "http_probe", "git_worktree", "eval_code"]) assert.ok(!names(mode).includes(n), `${mode} has ${n}`);
  }
});

test("eval_code: evaluates expressions in VM context, captures console output, respects timeout, isolates process", async () => {
  const e = tool("eval_code");
  const ctx = ctxFor(".");
  const out1 = await e.run({ code: "const a = [1, 2, 3]; console.log('summing'); a.reduce((s, x) => s + x, 0)" }, ctx);
  assert.match(out1, /Console output:\nsumming/);
  assert.match(out1, /Result \(\d+ms\):\n6/);

  // Object formatting
  const out2 = await e.run({ code: "({ name: 'WorkMate', active: true })" }, ctx);
  assert.match(out2, /"name": "WorkMate"/);

  // Isolation: node:vm is not a boundary, so a known escape must reach only a sandboxed child, never WorkMate itself.
  const out3 = await e.run({ code: `console.log.constructor("return process")().pid` }, ctx);
  assert.doesNotMatch(out3, new RegExp(`\\n${process.pid}$`), "the escape reached WorkMate's own process");
  const out5 = await e.run({ code: `const p = console.log.constructor("return process")(); let r; try { p.getBuiltinModule("fs").writeFileSync(p.env.HOME + "/wm-eval-probe", "x"); r = "WROTE"; } catch (err) { r = err.code; } r` }, ctx);
  assert.match(out5, /\nEPERM$/, "the child is in the OS sandbox: no writes outside the workspace");
  assert.equal(e.access, "write", "running code is gated like bash");

  // Timeout handling
  const t0 = Date.now();
  const out4 = await e.run({ code: "while (true) {}", timeout_ms: 200 }, ctx);
  assert.match(out4, /Execution error/);
  assert.match(out4, /timed out/i);
  assert.ok(Date.now() - t0 < 3000);
});

test("git_worktree: list, enter, isolate workspace, and leave with discard and merge", async () => {
  const dirs = tempDirs();
  try {
    const ws = dirs.workspace;
    const wt = tool("git_worktree");
    gitIn(ws, "init", "-q", "-b", "main");
    gitIn(ws, "config", "user.name", "t"); gitIn(ws, "config", "user.email", "t@t");
    write(ws, "base.txt", "initial\n");
    gitIn(ws, "add", "base.txt"); gitIn(ws, "commit", "-qm", "initial commit");

    // List initial
    const session = { id: "s1", workspace: ws };
    const ctx = ctxFor(ws, { session });
    const list1 = await wt.run({ action: "list" }, ctx);
    assert.match(list1, /● \(active\) main/);

    // Enter worktree
    const enterRes = await wt.run({ action: "enter", name: "exp1", branch: "feat-exp1" }, ctx);
    assert.match(enterRes, /Entered isolated worktree "exp1"/);
    assert.equal(session.workspace.includes(".workmate/worktrees/exp1"), true);
    assert.equal(session.worktree?.name, "exp1");

    // Making changes in worktree
    write(session.workspace, "worktree-only.txt", "speculative\n");
    assert.equal(fs.existsSync(path.join(ws, "worktree-only.txt")), false, "main workspace must remain clean");
    assert.equal(fs.existsSync(path.join(session.workspace, "worktree-only.txt")), true);

    // List while inside
    const list2 = await wt.run({ action: "list" }, ctx);
    assert.match(list2, /feat-exp1/);

    // Cannot enter another worktree while already in one
    await assert.rejects(wt.run({ action: "enter", name: "exp2" }, ctx), /already inside worktree/);

    // Leave with discard
    const leaveRes = await wt.run({ action: "leave", leave_action: "discard" }, ctx);
    assert.match(leaveRes, /Discarded and removed worktree "exp1"/);
    assert.equal(session.workspace, ws);
    assert.equal(session.worktree, undefined);
    assert.equal(fs.existsSync(path.join(ws, ".workmate", "worktrees", "exp1")), false);

    // Enter again and leave with merge
    await wt.run({ action: "enter", name: "exp2", branch: "feat-exp2" }, ctx);
    write(session.workspace, "feature.txt", "shipped\n");
    const mergeRes = await wt.run({ action: "leave", leave_action: "merge", message: "merge exp2 feature" }, ctx);
    assert.match(mergeRes, /Merged branch "feat-exp2"/);
    assert.equal(session.workspace, ws);
    assert.equal(fs.existsSync(path.join(ws, "feature.txt")), true, "merged file should exist in main workspace");
  } finally { dirs.cleanup(); }
});

test("agent_review: generates structured peer review prompts for clean and dirty diffs", async () => {
  const dirs = tempDirs();
  try {
    const ws = dirs.workspace;
    const rev = tool("agent_review");
    const ctx = ctxFor(ws);
    gitIn(ws, "init", "-q", "-b", "main");
    write(ws, "app.js", "function run() {}\n");
    gitIn(ws, "add", "app.js"); gitIn(ws, "commit", "-qm", "init");

    // Clean diff without path
    const cleanOut = await rev.run({}, ctx);
    assert.match(cleanOut, /No changes found to review/);

    // Clean diff with path reads file
    const pathOut = await rev.run({ path: "app.js" }, ctx);
    assert.match(pathOut, /<peer_review_request engine="auto">/);
    assert.match(pathOut, /File content of app\.js/);

    // With modifications
    write(ws, "app.js", "function run() { eval(userInput); }\n");
    const dirtyOut = await rev.run({ engine: "claude", prompt: "check for eval injection" }, ctx);
    assert.match(dirtyOut, /<peer_review_request engine="claude">/);
    assert.match(dirtyOut, /User focus:\ncheck for eval injection/);
    assert.match(dirtyOut, /\+function run\(\) \{ eval\(userInput\); \}/);
  } finally { dirs.cleanup(); }
});
