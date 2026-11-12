#!/usr/bin/env node
// A stand-in for the `claude` CLI (2.1.292) in the mode WorkMate uses: stream-json in and out, permission questions
// to the host (--permission-prompt-tool stdio: control_request can_use_tool, answered by control_response), as the
// real CLI did in a live probe. Also `--version` and `auth status --json`.
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("2.1.292 (Claude Code)"); process.exit(0); }
if (args[0] === "auth" && args[1] === "status") {
  const dir = process.env.CLAUDE_CONFIG_DIR;
  const ok = !dir || fs.existsSync(path.join(dir, "signed-in"));
  console.log(JSON.stringify(ok ? { loggedIn: true, authMethod: "claude.ai", email: dir ? "work@example.com" : "me@example.com", subscriptionType: "max" } : { loggedIn: false }));
  process.exit(0);
}
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
const resume = opt("--resume");
const perm = opt("--permission-mode");
const sid = resume || "sess-123";
let buf = "";
let prompt = null;
let pending = null; // resolve of the permission question in flight
process.stdin.on("data", (d) => {
  buf += d;
  let nl;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.type === "user" && prompt === null) { prompt = typeof m.message.content === "string" ? m.message.content : JSON.stringify(m.message.content); run(); }
    else if (m.type === "control_response" && pending) { const p = pending; pending = null; p(m.response.response); }
  }
});
process.stdin.on("end", () => process.exit(0));
const ask = (tool, input) => new Promise((resolve) => {
  pending = resolve;
  out({ type: "control_request", request_id: `req-${tool}`, request: { subtype: "can_use_tool", tool_name: tool, display_name: tool, input } });
});
async function run() {
  fs.writeFileSync("fake-claude-call.json", JSON.stringify({ args, prompt, cwd: process.cwd(), appendSystemPrompt: opt("--append-system-prompt"), env: { OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY ?? null, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR ?? null } }));
  if (/LOGIN/.test(prompt)) { out({ type: "result", subtype: "error_during_execution", is_error: true, result: "Invalid API key · Please run /login", session_id: sid }); return; }
  if (/HANG/.test(prompt)) { setInterval(() => {}, 1000); return; }
  // A real run (2.1.311, recorded in WorkMate's mode) whose Agent tool started a sub-agent: replayed line by line; the
  // sub-agent's permission question waits for WorkMate's answer like the real one did.
  if (/SUBAGENT/.test(prompt)) {
    const lines = fs.readFileSync(path.join(__dirname, "recorded", "claude-2.1.311-subagent.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    for (const e of lines) {
      if (e.type === "control_request") { pending = null; const answer = await new Promise((resolve) => { pending = resolve; out(e); }); fs.writeFileSync("fake-claude-subagent-answer.json", JSON.stringify(answer)); continue; }
      out(e);
    }
    return;
  }
  out({ type: "system", subtype: "init", session_id: sid, model: "claude-sonnet-5-5", permissionMode: perm });
  out({ type: "assistant", message: { content: [{ type: "tool_use", id: "tu1", name: "Read", input: { file_path: "note.txt" } }] }, session_id: sid });
  out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu1", content: "1\thello" }] }, session_id: sid });
  out({ type: "assistant", message: { content: [{ type: "tool_use", id: "tu2", name: "TodoWrite", input: { todos: [{ content: "Read note", status: "completed" }, { content: "Answer", status: "in_progress" }] } }] }, session_id: sid });
  out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu2", content: "ok" }] }, session_id: sid });
  const denied = [];
  if (/BASH/.test(prompt) && perm !== "bypassPermissions" && perm !== "plan") {
    out({ type: "assistant", message: { content: [{ type: "tool_use", id: "tu3", name: "Bash", input: { command: "echo ran > bash-ran.txt" } }] }, session_id: sid });
    const answer = await ask("Bash", { command: "echo ran > bash-ran.txt", description: "write a file" });
    if (answer.behavior === "allow") { fs.writeFileSync("bash-ran.txt", "ran\n"); out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu3", content: "" }] }, session_id: sid }); }
    else { denied.push({ tool_name: "Bash" }); out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu3", content: answer.message, is_error: true }] }, session_id: sid }); }
  }
  const seen = /<workmate_context>/.test(prompt) ? " (with context)" : "";
  out({ type: "assistant", message: { content: [{ type: "text", text: resume ? `continued ${resume}: ${prompt.split("\n").pop().trim()}${seen}` : `hello (${perm})${seen}` }] }, session_id: sid });
  out({ type: "result", subtype: "success", is_error: false, result: "hello", session_id: sid, total_cost_usd: 0.01, permission_denials: denied });
}
