#!/usr/bin/env node
// A stand-in for `codex exec --json`, replaying the event shapes codex-cli 0.166.0 printed.
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("codex-cli 0.166.0"); process.exit(0); }
if (args[0] === "login" && args[1] === "status") { console.log(process.env.CODEX_HOME ? "Not logged in" : "Logged in using ChatGPT"); process.exit(process.env.CODEX_HOME ? 1 : 0); }
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const resume = args[1] === "resume" ? args[2] : null;
const prompt = args[args.length - 1];
fs.writeFileSync("fake-codex-call.json", JSON.stringify({ args, stdinIsClosed: true, CODEX_HOME: process.env.CODEX_HOME ?? null }));
out({ type: "thread.started", thread_id: resume || "thread-abc" });
out({ type: "turn.started" });
if (/LIMIT/.test(prompt)) { out({ type: "error", message: "You've hit your usage limit. Upgrade to Plus to continue using Codex" }); out({ type: "turn.failed", error: { message: "usage limit" } }); process.exit(1); }
out({ type: "item.started", item: { id: "c1", type: "command_execution", command: "cat note.txt", status: "in_progress" } });
out({ type: "item.completed", item: { id: "c1", type: "command_execution", command: "cat note.txt", aggregated_output: "hello\n", exit_code: 0, status: "completed" } });
out({ type: "item.completed", item: { id: "f1", type: "file_change", changes: [{ path: "out.txt", kind: "add" }], status: "completed" } });
out({ type: "item.completed", item: { id: "t1", type: "todo_list", items: [{ text: "Read", completed: true }, { text: "Write", completed: false }] } });
out({ type: "item.completed", item: { id: "m1", type: "agent_message", text: resume ? `resumed ${resume}` : "done by codex" } });
out({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } });
