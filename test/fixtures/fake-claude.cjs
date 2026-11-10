#!/usr/bin/env node
// A stand-in for the `claude` CLI in headless stream-json mode, replaying the event shapes the real
// Claude Code 2.1.292 printed (system init, assistant tool_use/text, user tool_result, result).
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("2.1.292 (Claude Code)"); process.exit(0); }
// `claude auth status --json`: signed in on This Mac's login; a fresh separate folder is signed out until a
// file named "signed-in" appears in it (what a real sign-in would leave there).
if (args[0] === "auth" && args[1] === "status") {
  const dir = process.env.CLAUDE_CONFIG_DIR;
  const ok = !dir || fs.existsSync(require("node:path").join(dir, "signed-in"));
  console.log(JSON.stringify(ok ? { loggedIn: true, authMethod: "claude.ai", email: dir ? "work@example.com" : "me@example.com", subscriptionType: "max" } : { loggedIn: false }));
  process.exit(0);
}
let prompt = "";
process.stdin.on("data", (d) => (prompt += d));
process.stdin.on("end", () => {
  const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
  const resume = args.includes("--resume") ? args[args.indexOf("--resume") + 1] : null;
  const perm = args[args.indexOf("--permission-mode") + 1];
  fs.writeFileSync("fake-claude-call.json", JSON.stringify({ args, prompt, cwd: process.cwd(), env: { OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY ?? null, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR ?? null } }));
  if (/LOGIN/.test(prompt)) { out({ type: "result", subtype: "error_during_execution", is_error: true, result: "Invalid API key · Please run /login" }); process.exit(1); }
  if (/HANG/.test(prompt)) { setInterval(() => {}, 1000); return; }
  const sid = resume || "sess-123";
  out({ type: "system", subtype: "init", session_id: sid, model: "claude-sonnet-5-5", permissionMode: perm });
  out({ type: "assistant", message: { content: [{ type: "tool_use", id: "tu1", name: "Read", input: { file_path: "note.txt" } }] }, session_id: sid });
  out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu1", content: "1\thello" }] }, session_id: sid });
  out({ type: "assistant", message: { content: [{ type: "tool_use", id: "tu2", name: "TodoWrite", input: { todos: [{ content: "Read note", status: "completed" }, { content: "Answer", status: "in_progress" }] } }] }, session_id: sid });
  out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu2", content: "ok" }] }, session_id: sid });
  out({ type: "assistant", message: { content: [{ type: "text", text: resume ? `continued ${resume}: ${prompt.trim()}` : `hello (${perm})` }] }, session_id: sid });
  out({ type: "result", subtype: "success", is_error: false, result: "hello", session_id: sid, total_cost_usd: 0.01, permission_denials: perm === "acceptEdits" && /BASH/.test(prompt) ? [{ tool_name: "Bash" }] : [] });
});
