#!/usr/bin/env node
// A stand-in for Antigravity's `agy -p … --output-format stream-json`, replaying the event shapes recorded from a real
// agy 1.4.12 run on 2026-11-10: {event, <event>: {...}} with init, step_update (state ACTIVE|DONE, step_type
// user_input|agent_response|tool, text_delta, tool_info) and a terminal result (status SUCCESS|ERROR).
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("1.4.12"); process.exit(0); }
const prompt = args[args.indexOf("-p") + 1];
const conv = args.includes("--conversation") ? args[args.indexOf("--conversation") + 1] : null;
const callFile = process.env.FAKE_AGY_CALL_FILE || "fake-agy-call.json";
try { fs.writeFileSync(callFile, JSON.stringify({ args })); } catch { /* read-only run: the workspace is not writable */ }
if (/WRITEPROBE/.test(prompt)) { // a run that tries to change the workspace, as an agent asked to "create a file" would
  let wrote = true; try { fs.writeFileSync("probe.txt", "changed"); } catch { wrote = false; }
  fs.writeFileSync(process.env.FAKE_AGY_PROBE_FILE, wrote ? "wrote" : "blocked");
}
const out = (event, body) => process.stdout.write(JSON.stringify({ event, conversation_id: id, [event]: body }) + "\n");
if (/KILLME/.test(prompt)) process.kill(process.pid, "SIGKILL");
const id = conv || "conv-777";
if (/WRITE_AND_EDIT/.test(prompt)) {
  const step = (o) => out("step_update", { conversation_id: id, ...o });
  step({ step_index: 0, state: "DONE", step_type: "user_input" });
  step({ step_index: 1, state: "ACTIVE", step_type: "tool", tool_name: "write_file", tool_info: { name: "write_file", parameters: { Path: "agy-wrote.txt" } } });
  setTimeout(() => {
    fs.writeFileSync("agy-wrote.txt", "line1\nline2\n");
    step({ step_index: 1, state: "DONE", step_type: "tool", tool_name: "write_file", tool_info: { name: "write_file", parameters: { Path: "agy-wrote.txt" } } });
    step({ step_index: 2, state: "DONE", step_type: "agent_response", text_delta: "Wrote agy-wrote.txt\n" });
    out("result", { conversation_id: id, status: "SUCCESS", response: "Wrote agy-wrote.txt\n", num_turns: 1 });
  }, 30);
  return;
}
if (/BADMODEL/.test(prompt)) {
  out("result", { conversation_id: "", status: "ERROR", response: "", error: "invalid model selection: model x is not recognized", finished_reason: "error" });
  process.exit(1);
}
const step = (o) => out("step_update", { conversation_id: id, ...o });
out("init", { cwd: process.cwd(), tools: ["view_file", "write_to_file"], permission_mode: "always-proceed" });
step({ step_index: 0, state: "DONE", step_type: "user_input" });
step({ step_index: 1, state: "DONE", step_type: "agent_response", usage: { input_tokens: 9 } });
step({ step_index: 2, state: "ACTIVE", step_type: "tool", tool_name: "view_file", tool_info: { name: "view_file", parameters: { path: "note.txt" } } });
step({ step_index: 2, state: "DONE", step_type: "tool", tool_name: "view_file", tool_info: { name: "view_file", parameters: { path: "note.txt" }, output: "hello" } });
step({ step_index: 3, state: "ACTIVE", step_type: "agent_response", text_delta: conv ? `continued ${conv}` : "The note " });
if (!conv) step({ step_index: 3, state: "ACTIVE", step_type: "agent_response", text_delta: "says hello." });
step({ step_index: 3, state: "DONE", step_type: "agent_response", usage: { input_tokens: 9 } });
out("result", { conversation_id: id, status: "SUCCESS", response: conv ? `continued ${conv}` : "The note says hello.\n", num_turns: 1 });
