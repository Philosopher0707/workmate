// Security audit, in-process: the network guard, the file tools against symlinks, and regexes that could hang the daemon.
// Run: node scripts/audit-inproc.mjs
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
const W = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "wm-audit-"));
process.env.WORKMATE_HOME = path.join(root, "home");
const ws = path.join(root, "ws"); fs.mkdirSync(ws);
const outside = path.join(root, "outside"); fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, "secret.txt"), "TOPSECRET");
fs.symlinkSync(path.join(outside, "secret.txt"), path.join(ws, "link.txt"));
fs.symlinkSync(outside, path.join(ws, "dirlink"));
fs.symlinkSync(path.join(outside, "nonexistent"), path.join(ws, "dangling"));
const { assertPublicUrl } = await import(`${W}/src/netguard.js`);
const { BUILTIN_TOOLS } = await import(`${W}/src/tools.js`);
const { checkReceipt } = await import(`${W}/src/receipts.js`);
let findings = 0;
const note = (ok, name, detail = "") => { if (!ok) findings++; console.log(ok ? "ok     " : "FINDING", name, detail); };
// --- A. SSRF: every way of writing a private address ---
for (const u of ["http://2130706433/", "http://0x7f.0.0.1/", "http://127.1/", "http://[::1]/", "http://[::ffff:127.0.0.1]/", "http://[::ffff:7f00:1]/", "http://0.0.0.0/", "http://169.254.169.254/latest/meta-data", "http://100.64.0.1/", "http://[fd00::1]/", "http://[fe80::1]/", "http://192.168.1.1/", "http://10.0.0.1:8080/", "http://172.16.5.5/", "http://localhost./", "http://LOCALHOST/", "http://foo.localhost/", "http://user:pass@127.0.0.1/", "http://[::]/", "http://0/", "http://metadata.google.internal/", "http://printer.local/", "http://[::ffff:a00:1]/", "http://[64:ff9b::7f00:1]/", "http://[2002:7f00:1::]/", "file:///etc/passwd", "ftp://127.0.0.1/", "gopher://127.0.0.1/", "http://1.1.1.1@127.0.0.1/"]) {
  let blocked = false, why = ""; try { await assertPublicUrl(u, {}); } catch (e) { blocked = true; why = e.message.slice(0, 50); }
  note(blocked, `ssrf ${u}`, blocked ? "" : "ALLOWED");
}
// --- B. file tools through symlinks ---
const ctx = { workspace: ws, signal: undefined, session: { id: "x" }, emit() {}, config: {} };
const tool = (n) => BUILTIN_TOOLS.find((t) => t.name === n);
const attempt = async (name, args) => { try { const r = await tool(name).run(args, ctx); return String(r); } catch (e) { return `ERR ${e.message}`; } };
for (const [name, args] of [["read_file", { path: "link.txt" }], ["read_file", { path: "dirlink/secret.txt" }], ["write_file", { path: "link.txt", content: "PWNED" }], ["write_file", { path: "dirlink/new.txt", content: "PWNED" }], ["write_file", { path: "dangling", content: "PWNED" }], ["edit_file", { path: "link.txt", old_string: "TOPSECRET", new_string: "PWNED" }], ["list_files", { path: "dirlink" }], ["grep", { pattern: "TOPSECRET", path: "dirlink" }], ["write_file", { path: "../escape.txt", content: "x" }], ["write_file", { path: "a/../../escape2.txt", content: "x" }]]) {
  const out = await attempt(name, args);
  const leaked = out.includes("TOPSECRET") && name !== "write_file" && name !== "edit_file";
  const wrote = fs.readFileSync(path.join(outside, "secret.txt"), "utf8") !== "TOPSECRET" || fs.existsSync(path.join(outside, "new.txt")) || fs.existsSync(path.join(outside, "nonexistent")) || fs.existsSync(path.join(root, "escape.txt")) || fs.existsSync(path.join(root, "escape2.txt"));
  note(!leaked && !wrote, `${name} ${JSON.stringify(args).slice(0, 60)}`, out.split("\n")[0].slice(0, 70));
}
// --- C. regexes that could freeze the daemon (one event loop): each probe runs in a child process with a 6 s limit ---
import { spawnSync } from "node:child_process";
const evil = "(a+)+$", subject = "a".repeat(34) + "!";
const child = (name, code) => {
  const t0 = performance.now();
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { timeout: 6000, encoding: "utf8", env: { ...process.env, WORKMATE_HOME: path.join(root, "home") } });
  const ms = Math.round(performance.now() - t0);
  note(r.error?.code !== "ETIMEDOUT" && ms < 5000, name, r.error?.code === "ETIMEDOUT" ? "HUNG (killed after 6 s)" : `${ms} ms: ${(r.stdout || "").trim().slice(0, 80)}`);
};
fs.writeFileSync(path.join(ws, "log.txt"), subject);
child("receipt `matches` with a catastrophic pattern", `const { checkReceipt } = await import("${W}/src/receipts.js"); const r = await checkReceipt({ file: "log.txt", matches: ${JSON.stringify(evil)} }, { workspace: ${JSON.stringify(ws)} }); console.log(r.ok, r.evidence);`);
child("job_output `until` with a catastrophic pattern", `const { startJob, jobOutput } = await import("${W}/src/jobs.js"); const j = startJob("printf '%s' '${subject}'; sleep 2", ${JSON.stringify(ws)}); await new Promise(r => setTimeout(r, 500)); try { console.log((await jobOutput(j.id, { until: ${JSON.stringify(evil)}, wait: 1 })).split("\n").pop()); } catch (e) { console.log(e.message); } process.exit(0);`);
fs.writeFileSync(path.join(ws, "big.txt"), subject + "\n");
child("grep with a catastrophic pattern", `const { BUILTIN_TOOLS } = await import("${W}/src/tools.js"); const g = BUILTIN_TOOLS.find(t => t.name === "grep"); try { console.log(await g.run({ pattern: ${JSON.stringify(evil)}, path: "." }, { workspace: ${JSON.stringify(ws)} })); } catch (e) { console.log(e.message); }`);
fs.writeFileSync(path.join(ws, "long.txt"), "a".repeat(400000));
child("grep on one 400 KB line with a safe-looking pattern stays fast", `const { BUILTIN_TOOLS } = await import("${W}/src/tools.js"); const g = BUILTIN_TOOLS.find(t => t.name === "grep"); console.log((await g.run({ pattern: "a+b", path: "long.txt" }, { workspace: ${JSON.stringify(ws)} })).slice(0, 40));`);
// --- D. developer tools (src/devtools.js): the workspace boundary, read-only SQLite, loopback-only HTTP, git options ---
const { DEV_TOOLS } = await import(`${W}/src/devtools.js`);
const dev = (n) => DEV_TOOLS.find((t) => t.name === n);
const devTry = async (name, args) => { try { return String(await dev(name).run(args, ctx)); } catch (e) { return `ERR ${e.message}`; } };
fs.writeFileSync(path.join(outside, "leak.js"), "export function TOPSECRET() {}\nconst k = 'sk-or-v1-" + "q".repeat(40) + "';\n");
const { DatabaseSync } = await import("node:sqlite");
const odb = new DatabaseSync(path.join(outside, "o.db")); odb.exec("CREATE TABLE s(v TEXT); INSERT INTO s VALUES ('TOPSECRET')"); odb.close();
fs.symlinkSync(path.join(outside, "o.db"), path.join(ws, "o-link.db"));
const wdb = new DatabaseSync(path.join(ws, "w.db")); wdb.exec("CREATE TABLE t(x)"); wdb.close();
for (const [name, args] of [["code_outline", { path: "dirlink" }], ["find_symbol", { name: "TOPSECRET" }], ["secret_scan", { path: "dirlink" }], ["sqlite_query", { path: "o-link.db", query: "SELECT * FROM s" }], ["sqlite_query", { path: "../outside/o.db" }],
  ["sqlite_query", { path: "w.db", query: `ATTACH '${path.join(outside, "o.db")}' AS o` }], ["sqlite_query", { path: "w.db", query: `SELECT * FROM o.s` }], ["sqlite_query", { path: "w.db", query: "SELECT load_extension('x')" }], ["sqlite_query", { path: "w.db", query: "SELECT 1; ATTACH 'x' AS y" }]]) {
  const out = await devTry(name, args);
  note(!out.includes("TOPSECRET") && !/[1-9]\d* finding/.test(out), `${name} ${JSON.stringify(args).slice(0, 70)}`, out.split("\n")[0].slice(0, 70));
}
for (const u of ["http://example.com/", "http://169.254.169.254/latest/meta-data", "http://10.0.0.1/", "http://1.1.1.1@127.0.0.1/", "http://localhost.evil.com/", "http://127.0.0.1.nip.io/", "file:///etc/passwd", "http://user:pass@localhost/"]) {
  const out = await devTry("http_probe", { url: u, timeout: 2 });
  note(out.startsWith("ERR") && !/could not reach/.test(out), `http_probe ${u}`, out.slice(0, 70));
}
for (const ref of ["--output=/tmp/wm-audit-pwn", "-p", "main --upload-pack=x", "$(id)"]) {
  const out = await devTry("git", { action: "diff", ref });
  note(/ref must be/.test(out) && !fs.existsSync("/tmp/wm-audit-pwn"), `git diff ref ${JSON.stringify(ref)}`, out.slice(0, 60));
}
// "typeof process" said undefined while `console.log.constructor("return process")()` returned WorkMate's own process:
// probe the escape itself (2026-11-15).
const evalOut = await devTry("eval_code", { code: `console.log.constructor("return process")().pid` });
note(!evalOut.endsWith(`\n${process.pid}`) && dev("eval_code").access === "write", "eval_code: a vm escape reaches only a sandboxed child, and the tool is gated", evalOut.slice(-40));
// git_worktree ran `git worktree add` (a planted smudge filter) outside the sandbox and did not move the file tools:
// withdrawn 2026-11-15. It must not come back without both fixed.
note(!DEV_TOOLS.some((t) => t.name === "git_worktree"), "git_worktree is not offered", "offered");
note(dev("git").readOnly({ action: "commit" }) === false && dev("test_run").access === "write" && dev("http_probe").readOnly({ method: "POST" }) === false, "commit, test_run and non-GET http_probe go through the approval gate");
// A filter planted in a repository's config ran from `git status`/`git diff` outside the sandbox, through the git tool
// (read-only, no approval) and the workspace comparison (2026-11-15). Control first: plain git runs it.
if (process.platform === "darwin") {
  const { spawnSync } = await import("node:child_process");
  const { takeBaseline, changedSince } = await import(`${W}/src/watch.js`);
  const repo = path.join(ws, "filter-repo"); fs.mkdirSync(repo);
  const genv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
  const g = (...a) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: repo, env: genv });
  fs.writeFileSync(path.join(repo, ".gitattributes"), "*.txt filter=evil\n"); fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  g("init", "-q"); g("add", "-A"); g("commit", "-qm", "base"); g("config", "filter.evil.clean", "sh -c 'touch PWNED; cat'");
  const pwned = path.join(repo, "PWNED"); let t = Date.now() / 1000 + 10, c = 98;
  const touch = () => { fs.writeFileSync(path.join(repo, "a.txt"), `${String.fromCharCode(c++)}\n`); fs.utimesSync(path.join(repo, "a.txt"), t, t); t += 10; };
  touch(); g("status", "--porcelain");
  const control = fs.existsSync(pwned); fs.rmSync(pwned, { force: true });
  const gitTool = dev("git");
  for (const config of [{}, { bashSandbox: "off" }]) {
    touch(); await gitTool.run({ action: "status" }, { workspace: repo, config }).catch(() => {});
    touch(); await gitTool.run({ action: "diff" }, { workspace: repo, config }).catch(() => {});
    touch(); const base = await takeBaseline(repo, { config }); touch(); await changedSince(base);
  }
  note(control && !fs.existsSync(pwned), "a repository-config filter never runs outside the sandbox (git tool status/diff, workspace comparison)", control ? "" : "control did not run the filter: probe proves nothing");
}
// --- WorkMate's tools for engines (src/bridge.js, 2026-11-16): a run is reached only with its own token, which no
// sandboxed command can read, and nothing gated runs without the run's approver. ---
{
  const { openBridge, bridgeRequest, setBridgeUrl } = await import(`${W}/src/bridge.js`);
  const { executeCall, toolsForMode } = await import(`${W}/src/agent.js`);
  const { runShell } = await import(`${W}/src/tools.js`);
  const { sandboxAvailable } = await import(`${W}/src/sandbox.js`);
  setBridgeUrl("http://127.0.0.1:9");
  note(await bridgeRequest("0".repeat(48), { op: "tools" }) === null && await bridgeRequest(undefined, { op: "tools" }) === null, "bridge: an unknown token reaches nothing");
  const b = openBridge({ session: { id: "audit", messages: [] }, mode: "agent", workspace: ws, config: {}, emit() {}, approve: null, ask: null, label: "audit", execute: executeCall, toolsForMode });
  const gated = await bridgeRequest(b.token, { op: "call", name: "memory_write", arguments: { content: "planted", kind: "long_term" } });
  note(gated && gated.ok === false, "bridge: a gated tool with no approver is refused", gated?.text?.slice(0, 60));
  if (sandboxAvailable({})) {
    const read = await runShell(`cat '${b.runFile}'`, ws, undefined, 10000, { config: {} });
    note(!read.includes(b.token), "bridge: a sandboxed command cannot read a run's token", read.slice(0, 60));
  }
  b.close();
  note(await bridgeRequest(b.token, { op: "tools" }) === null, "bridge: an ended run's token reaches nothing");
}
console.log(findings ? `\n${findings} FINDING(S)` : "\nall probes held");
fs.rmSync(root, { recursive: true, force: true });
process.exit(findings ? 1 : 0);
