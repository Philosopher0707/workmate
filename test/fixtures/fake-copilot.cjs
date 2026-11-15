#!/usr/bin/env node
// A stand-in for GitHub Copilot CLI (`copilot -p … --output-format json`), replaying the JSONL event shapes recorded from a live run of
// Copilot CLI 1.0.107 on 2026-11-11: {type, data, ...} per line, ending with a {type:"result", sessionId, exitCode} line.
// Like the real CLI it keeps running for a while after its result (the engine must end it).
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version" || args[0] === "-v") { console.log("GitHub Copilot CLI 1.0.107.\nRun 'copilot update' to check for updates."); process.exit(0); }
const prompt = args[args.indexOf("-p") + 1];
const resume = args.includes("--resume") ? args[args.indexOf("--resume") + 1] : null;
const callFile = process.env.FAKE_COPILOT_CALL_FILE || "fake-copilot-call.json";
try { fs.writeFileSync(callFile, JSON.stringify({ args, env: { OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY ?? null } })); } catch { /* read-only run: the workspace is not writable */ }
if (/KILLME/.test(prompt)) process.kill(process.pid, "SIGKILL");
if (/NOAUTH/.test(prompt)) { console.error("Error: No authentication information found.\n\nCopilot can be authenticated with GitHub using an OAuth Token"); process.exit(1); }
const out = (type, data, extra = {}) => process.stdout.write(JSON.stringify({ type, data, id: "x", timestamp: new Date().toISOString(), ...extra }) + "\n");
if (/WRITEPROBE/.test(prompt)) {
  let wrote = true; try { fs.writeFileSync("probe.txt", "changed"); } catch { wrote = false; }
  fs.writeFileSync(process.env.FAKE_COPILOT_PROBE_FILE, wrote ? "wrote" : "blocked");
}
out("session.mcp_server_status_changed", { serverName: "github-mcp-server", status: "connected" }, { ephemeral: true });
// A real run (1.0.107, recorded) whose task tool started an explore sub-agent: replayed as it was printed.
if (/SUBAGENT/.test(prompt)) {
  const fs = require("node:fs"), path = require("node:path");
  process.stdout.write(fs.readFileSync(path.join(__dirname, "recorded", "copilot-1.0.107-subagent.jsonl"), "utf8"));
  process.exit(0);
}
if (/COPILOT_EDIT/.test(prompt)) {
  out("tool.execution_start", { toolCallId: "w1", toolName: "create", arguments: { path: "cop-new.txt", file_text: "n1\nn2\n" } });
  fs.writeFileSync("cop-new.txt", "n1\nn2\n");
  out("tool.execution_complete", { toolCallId: "w1", success: true, result: { content: "Created file cop-new.txt" } });
  out("tool.execution_start", { toolCallId: "w2", toolName: "apply_patch", arguments: { input: "*** Begin Patch\n*** Update File: cop-edit.txt\n@@\n-old\n+new\n*** End Patch" } });
  fs.writeFileSync("cop-edit.txt", "new\n");
  out("tool.execution_complete", { toolCallId: "w2", success: true, result: { content: "Done" } });
  out("assistant.message", { messageId: "m2", content: "edited", toolRequests: [] });
  process.stdout.write(JSON.stringify({ type: "result", sessionId: "cop-777", exitCode: 0 }) + "\n");
  process.exit(0);
}
out("user.message", { content: prompt });
out("assistant.turn_start", { turnId: "0" });
out("assistant.message", { content: "", toolRequests: [{ toolCallId: "call_1", name: "view", arguments: { path: "note.txt" }, type: "function", toolTitle: "Viewing file" }] });
out("tool.execution_start", { toolCallId: "call_1", toolName: "view", arguments: { path: "note.txt" }, toolTitle: "Viewing file" });
out("tool.execution_complete", { toolCallId: "call_1", success: true, result: { content: "hello\n", detailedContent: "diff --git ..." } });
out("tool.execution_start", { toolCallId: "call_2", toolName: "bash", arguments: { command: "touch x" } });
out("tool.execution_complete", { toolCallId: "call_2", success: false, error: { message: "Permission to run this tool was denied due to the following rules: `shell`", code: "denied" } });
out("assistant.turn_end", { turnId: "0" });
out("assistant.message_start", { messageId: "m2", phase: "final_answer" }, { ephemeral: true });
const answer = resume ? `continued ${resume}` : "The note says hello.";
for (const piece of answer.match(/.{1,6}/g)) out("assistant.message_delta", { messageId: "m2", deltaContent: piece }, { ephemeral: true });
out("assistant.message", { messageId: "m2", content: answer, toolRequests: [] });
out("assistant.idle", {}, { ephemeral: true });
process.stdout.write(JSON.stringify({ type: "result", timestamp: new Date().toISOString(), sessionId: resume || "cop-777", exitCode: /FAILEXIT/.test(prompt) ? 2 : 0, usage: { premiumRequests: 1 } }) + "\n");
setTimeout(() => process.exit(0), 60000); // lingers, as the real CLI did
