// A stand-in for WorkBuddy's CodeBuddy Code CLI (codebuddy-lite-wb.mjs, @genie/agent-cli 2.165.0), run as
// `node <script> -p --output-format stream-json --permission-mode <m> [--resume id] <prompt>`. Event shapes as the
// real CLI printed them, including its reply when not signed in.
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("2.165.0"); process.exit(0); }
// `--serve` as 2.165.0 does it (2026-11-17): a coloured banner with the address and a one-time password; the web UI
// logs in with the password (cookie); account routes need the x-codebuddy-request header; account/login answers the
// vendor's login page. FAKE_WB_LOGIN_URL replaces that page (tests of the address check).
if (args.includes("--serve")) {
  const http = require("node:http");
  const password = "pw" + process.pid;
  const srv = http.createServer((req, res) => {
    const send = (code, o, h = {}) => { res.writeHead(code, { "content-type": "application/json", ...h }); res.end(JSON.stringify(o)); };
    if (req.method === "POST" && req.url === "/api/v1/auth/login") {
      let body = ""; req.on("data", (d) => (body += d)); req.on("end", () => (JSON.parse(body || "{}").password === password ? send(200, { ok: true }, { "set-cookie": "cb_auth=ok; Path=/; HttpOnly" }) : send(401, { error: "bad password" })));
      return;
    }
    if (!/cb_auth=ok/.test(req.headers.cookie || "")) return send(401, { error: "unauthorized" });
    if (!req.headers["x-codebuddy-request"]) return send(403, { error: "Missing required header: x-codebuddy-request" });
    if (req.method === "POST" && req.url === "/api/v1/auth/account/login") {
      fs.writeFileSync(require("node:path").join(require("node:os").tmpdir(), `fake-codebuddy-serve-${process.env.CODEBUDDY_CONFIG_DIR ? "home" : "system"}.json`), JSON.stringify({ home: process.env.CODEBUDDY_CONFIG_DIR || null }));
      return send(200, { data: { success: true, authUrl: process.env.FAKE_WB_LOGIN_URL || "https://www.workbuddy.ai/login?platform=workbuddy-ai&state=s1&version=2.165.0" } });
    }
    send(404, { error: "not found" });
  });
  srv.listen(0, "127.0.0.1", () => {
    const g = (t) => `\x1b[38;2;102;102;102m${t}\x1b[39m`;
    process.stdout.write(`  \x1b[38;2;40;184;148mCodeBuddy Code\x1b[39m ${g("HTTP Server")}\n  ${g("Endpoint")}    http://127.0.0.1:${srv.address().port}\n  ${g("Password")}    ${password}\n`);
  });
  return;
}
const prompt = args[args.length - 1];
// A sign-in check runs in no workspace (the daemon's folder): it leaves no record there.
if (!process.env.FAKE_CODEBUDDY_SIGNED_OUT) fs.writeFileSync("fake-codebuddy-call.json", JSON.stringify({ args, electronNode: process.env.ELECTRON_RUN_AS_NODE ?? null }));
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const resume = args.includes("--resume") ? args[args.indexOf("--resume") + 1] : null;
const sid = resume || "01a1c3ea-5ca9";
out({ type: "system", subtype: "init", session_id: sid, model: "default-model", permissionMode: args[args.indexOf("--permission-mode") + 1] });
if (/LOGIN/.test(prompt) || process.env.FAKE_CODEBUDDY_SIGNED_OUT) {
  out({ type: "assistant", message: { content: [{ type: "text", text: "Authentication required. Please use /login command to sign in." }] }, session_id: sid });
  out({ type: "result", subtype: "error_during_execution", is_error: true, session_id: sid });
  process.exit(0);
}
// Its task list, one call per change, as 2.176.0 printed it (2026-12-24).
if (/TASKS/.test(prompt)) {
  const step = (id, name, input, text, bad) => {
    out({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] }, session_id: sid });
    out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text }], is_error: Boolean(bad) }] }, session_id: sid });
  };
  if (!resume) {
    ["Buy milk", "Read book", "Walk dog"].forEach((s, i) => step(`c${i}`, "TaskCreate", { subject: s, description: `long text about ${s}` }, `Task #${i + 1} created successfully: ${s}`));
    step("u1", "TaskUpdate", { taskId: "1", status: "completed" }, "Updated task #1 status\nProgress: 1 completed, 0 in progress, 2 pending.");
    step("u2", "TaskUpdate", { taskId: "2", status: "in_progress" }, "Updated task #2 status");
    step("u3", "TaskUpdate", { taskId: "3", status: "deleted" }, "Task 3 deleted successfully");
    step("u4", "TaskUpdate", { taskId: "2", status: "completed" }, "Error: not allowed", true);
  } else step("u5", "TaskUpdate", { taskId: "2", status: "completed" }, "Updated task #2 status");
}
out({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "note.txt" } }] }, session_id: sid });
out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "hello" }] }, session_id: sid });
out({ type: "assistant", message: { content: [{ type: "text", text: resume ? `codebuddy continued ${resume}` : "codebuddy says hello" }] }, session_id: sid });
out({ type: "result", subtype: "success", is_error: false, result: "ok", session_id: sid });
