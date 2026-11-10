#!/usr/bin/env node
// A stand-in for Antigravity's `agy -p … --output-format stream-json`, emitting the event types its release notes
// document: init, step_update (with tool_info for tool calls), and a terminal result with finished_reason.
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("1.0.2-R2040.1"); process.exit(0); }
const prompt = args[args.indexOf("-p") + 1];
const conv = args.includes("--conversation") ? args[args.indexOf("--conversation") + 1] : null;
fs.writeFileSync("fake-agy-call.json", JSON.stringify({ args }));
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
if (/KILLME/.test(prompt)) process.kill(process.pid, "SIGKILL");
const id = conv || "conv-777";
out({ type: "init", conversation_id: id, model: "gemini-3.8-flash", tools: ["view_file", "write_to_file"] });
out({ type: "step_update", step_index: 1, step_type: "TOOL_CALL", status: "running", tool_info: { name: "view_file", parameters: { path: "note.txt" } } });
out({ type: "step_update", step_index: 1, step_type: "TOOL_CALL", status: "done", tool_info: { name: "view_file", parameters: { path: "note.txt" }, output: "hello" } });
out({ type: "step_update", step_index: 2, step_type: "PLANNER_RESPONSE", status: "running", text: conv ? `continued ${conv}` : "The note " });
out({ type: "step_update", step_index: 2, step_type: "PLANNER_RESPONSE", status: "done", text: conv ? "" : "says hello." });
out({ type: "result", conversation_id: id, result: conv ? `continued ${conv}` : "The note says hello.", finished_reason: "completed", usage: { input_tokens: 9 } });
