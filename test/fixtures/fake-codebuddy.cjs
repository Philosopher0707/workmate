// A stand-in for WorkBuddy's CodeBuddy Code CLI (codebuddy-lite-wb.mjs, @genie/agent-cli 2.165.0), run as
// `node <script> -p --output-format stream-json --permission-mode <m> [--resume id] <prompt>`. Event shapes as the
// real CLI printed them, including its reply when not signed in.
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("2.165.0"); process.exit(0); }
const prompt = args[args.length - 1];
fs.writeFileSync("fake-codebuddy-call.json", JSON.stringify({ args, electronNode: process.env.ELECTRON_RUN_AS_NODE ?? null }));
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const resume = args.includes("--resume") ? args[args.indexOf("--resume") + 1] : null;
const sid = resume || "01a1c3ea-5ca9";
out({ type: "system", subtype: "init", session_id: sid, model: "default-model", permissionMode: args[args.indexOf("--permission-mode") + 1] });
if (/LOGIN/.test(prompt)) {
  out({ type: "assistant", message: { content: [{ type: "text", text: "Authentication required. Please use /login command to sign in." }] }, session_id: sid });
  out({ type: "result", subtype: "error_during_execution", is_error: true, session_id: sid });
  process.exit(0);
}
out({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "note.txt" } }] }, session_id: sid });
out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "hello" }] }, session_id: sid });
out({ type: "assistant", message: { content: [{ type: "text", text: resume ? `codebuddy continued ${resume}` : "codebuddy says hello" }] }, session_id: sid });
out({ type: "result", subtype: "success", is_error: false, result: "ok", session_id: sid });
