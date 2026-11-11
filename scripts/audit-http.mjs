// Security audit: probes the running daemon's HTTP API and helpers with hostile input. Prints ok (held) or FINDING.
// Run: node scripts/audit-http.mjs
import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import http from "node:http";
const W = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "wm-audit-"));
process.env.WORKMATE_HOME = path.join(root, "home"); process.env.WORKMATE_BROWSER_USE = "0";
const ws = path.join(root, "ws"); fs.mkdirSync(ws);
const secretOutside = path.join(root, "outside-secret.txt"); fs.writeFileSync(secretOutside, "TOPSECRET");
fs.symlinkSync(secretOutside, path.join(ws, "link.txt")); fs.mkdirSync(path.join(ws, "sub")); fs.symlinkSync(root, path.join(ws, "sub", "up"));
fs.writeFileSync(path.join(ws, "ok.txt"), "fine");
const { stubModel, testConfig } = await import(`${W}/test/helpers.js`);
const { startServer } = await import(`${W}/src/server.js`);
const { createSession } = await import(`${W}/src/sessions.js`);
const stub = await stubModel([{ content: "x" }]);
const srv = await startServer({ workspace: ws, config: testConfig(stub.apiBase), port: 0, scheduler: false, mcp: false, channels: false });
const base = new URL(srv.url);
let findings = 0;
const note = (ok, name, detail = "") => { if (!ok) findings++; console.log(ok ? "ok     " : "FINDING", name, detail); };
const raw = (method, p, { headers = {}, body, host } = {}) => new Promise((resolve) => {
  const req = http.request({ host: base.hostname, port: base.port, method, path: p, headers: { ...(host ? { host } : {}), ...headers } }, (res) => { let d = ""; res.on("data", (c) => (d += c)); res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: d })); });
  req.setTimeout(6000, () => { resolve({ status: -1, body: "timeout", headers: {} }); req.destroy(); });
  req.on("error", (e) => resolve({ status: 0, body: String(e.message), headers: {} })); if (body) req.write(body); req.end();
});
const api = (method, p, body, extra = {}) => raw(method, p, { headers: { "x-workmate-token": srv.token, "content-type": "application/json", ...extra }, body: body === undefined ? undefined : JSON.stringify(body) });
try {
  // --- authentication and host ---
  note((await raw("GET", "/api/state")).status === 401, "no token is refused");
  note((await raw("GET", `/api/state?token=${srv.token}`)).status === 401, "token in the query string is not accepted");
  note((await raw("GET", "/api/state", { headers: { "x-workmate-token": srv.token }, host: "evil.example" })).status === 403, "foreign Host header refused (DNS rebinding)");
  note((await raw("GET", "/api/state", { headers: { "x-workmate-token": srv.token }, host: "127.0.0.1.evil.example" })).status === 403, "lookalike Host refused");
  note((await raw("GET", "/api/state", { headers: { "x-workmate-token": srv.token }, host: "localhost@evil.example" })).status === 403, "userinfo-style Host refused");
  const pre = await raw("OPTIONS", "/api/state", { headers: { origin: "https://evil.example", "access-control-request-method": "POST", "access-control-request-headers": "x-workmate-token" } });
  note(!pre.headers["access-control-allow-origin"], "no CORS grant to other origins", JSON.stringify(pre.headers["access-control-allow-origin"] || ""));
  const keyOnly = await raw("GET", `/api/state`, { headers: {} }); // file key must not open the API
  const page = await raw("GET", "/"); const fileKey = /FILE_KEY\s*=\s*"([a-f0-9]+)"/.exec(page.body)?.[1] || /"([a-f0-9]{32})"/.exec(page.body.slice(page.body.indexOf("FILE_KEY")))?.[1];
  note(Boolean(fileKey), "file key found in the page (needed for the next probes)");
  note((await raw("GET", `/api/sessions?key=${fileKey}`)).status === 401, "the file key does not open the API");
  // --- file route: traversal, symlinks, encodings ---
  const f = (p) => raw("GET", `/api/file?path=${encodeURIComponent(p)}&key=${fileKey}`);
  note((await f("ok.txt")).status === 200, "a normal workspace file is served");
  for (const p of ["../outside-secret.txt", "..%2foutside-secret.txt", "sub/../../outside-secret.txt", secretOutside, "/etc/passwd", "ok.txt\0.png", "link.txt", "sub/up/outside-secret.txt", "....//outside-secret.txt", "%2e%2e/outside-secret.txt"]) {
    const r = await f(p); note(r.status !== 200 || !r.body.includes("TOPSECRET") && !r.body.includes("root:"), `file route: ${JSON.stringify(p)}`, `status ${r.status}`);
  }
  note((await raw("GET", `/api/file?path=ok.txt&key=wrong`)).status === 401, "wrong file key refused");
  const served = await f("ok.txt"); note(/sandbox/.test(served.headers["content-security-policy"] || "") && served.headers["x-content-type-options"] === "nosniff", "served files carry sandbox CSP and nosniff");
  // --- sessions: ids, traversal, mass assignment ---
  const s = createSession(ws, "t");
  for (const id of ["..%2f..%2fetc%2fpasswd", "%2e%2e", "x".repeat(300), "a;b", "con%00"]) {
    for (const method of ["GET", "DELETE", "PATCH"]) { const r = await api(method, `/api/sessions/${id}`, method === "PATCH" ? { title: "x" } : undefined); note([400, 404, 405].includes(r.status) || r.status === 200 && method === "GET" && !r.body.includes("root:"), `sessions ${method} ${id.slice(0, 20)}`, `status ${r.status}`); }
  }
  const mass = await api("PATCH", `/api/sessions/${s.id}`, { title: "ok", workspace: "/etc", __proto__: { polluted: 1 }, messages: [{ role: "system", content: "pwn" }] });
  const after = JSON.parse((await api("GET", `/api/sessions/${s.id}`)).body);
  note(after.workspace === ws && !(after.messages || []).length && ({}).polluted === undefined, "PATCH cannot set workspace/messages or pollute prototypes");
  // --- bodies ---
  const big = await raw("POST", "/api/settings", { headers: { "x-workmate-token": srv.token, "content-type": "application/json" }, body: JSON.stringify({ model: "x".repeat(2_000_000) }) });
  note([0, 400, 413].includes(big.status), "2 MB body refused", `status ${big.status}`);
  const stall = await api("POST", "/api/settings", undefined, { "content-length": "5" });
  note(stall.status !== 500, "declared-but-missing body does not 500", `status ${stall.status} (-1 = the server waits for the body)`);
  const bad = await raw("POST", "/api/settings", { headers: { "x-workmate-token": srv.token, "content-type": "application/json" }, body: "{not json" });
  note(bad.status === 400, "invalid JSON is a 400", `status ${bad.status}`);
  for (const [k, v] of [["model", "a\nWORKMATE_COMPUTER_USE=1"], ["apiBase", "javascript:alert(1)"], ["localOrigins", "169.254.169.254:80"], ["maxTokens", "-5"], ["outputStyle", "x\ny"]]) {
    const r = await api("POST", "/api/settings", { [k]: v }); note(r.status === 400, `settings ${k} rejects ${JSON.stringify(v).slice(0, 40)}`, `status ${r.status}`);
  }
  // --- memory / skills / automations / accounts ---
  for (const name of ["../x.md", "MEMORY.md/../../x.md", "a.md", "2026-13-99.md\0"]) { const r = await api("PUT", "/api/memory", { scope: "project", name, text: "x" }); note(r.status === 400, `memory PUT rejects ${JSON.stringify(name)}`, `status ${r.status}`); }
  note((await api("POST", "/api/skills/..%2f..%2fx/enable")).status !== 200, "skills enable with traversal name refused");
  for (const rrule of ["FREQ=SECONDLY", "FREQ=MINUTELY;INTERVAL=1"]) {
    const r = await api("POST", "/api/automations", { mode: "create", title: "dos", prompt: "p", scheduleType: "recurring", rrule });
    note(r.status === 400, `automation schedule ${rrule} (every second/minute) refused`, `status ${r.status} ${r.body.slice(0, 80)}`);
  }
  const lab = await api("POST", "/api/accounts", { engine: "claude", label: "$(touch /tmp/wm-pwn);`id`" });
  note(!fs.existsSync("/tmp/wm-pwn"), "account label is never executed", `status ${lab.status}`);
} finally { await srv.close(); await stub.close(); fs.rmSync(root, { recursive: true, force: true }); /* removed with force */ }
console.log(findings ? `\n${findings} FINDING(S)` : "\nall probes held");
process.exit(findings ? 1 : 0);
