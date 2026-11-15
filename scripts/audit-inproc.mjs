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
const wtBad = await devTry("git_worktree", { action: "enter", name: "../escape" });
note(wtBad.startsWith("ERR"), "git_worktree rejects path traversal", wtBad);
note(dev("git").readOnly({ action: "commit" }) === false && dev("test_run").access === "write" && dev("http_probe").readOnly({ method: "POST" }) === false && dev("git_worktree").access === "write" && dev("git_worktree").readOnly({ action: "enter" }) === false, "commit, test_run, git_worktree enter and non-GET http_probe go through the approval gate");
console.log(findings ? `\n${findings} FINDING(S)` : "\nall probes held");
fs.rmSync(root, { recursive: true, force: true });
process.exit(findings ? 1 : 0);
