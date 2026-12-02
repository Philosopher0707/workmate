#!/usr/bin/env node
// A stand-in for `codex exec --json`, replaying the event shapes codex-cli 0.166.0 printed.
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log(process.env.FAKE_CODEX_VERSION || "codex-cli 0.166.0"); process.exit(0); }
if (args[0] === "login" && args[1] === "status") { console.log(process.env.CODEX_HOME ? "Not logged in" : "Logged in using ChatGPT"); process.exit(process.env.CODEX_HOME ? 1 : 0); }
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const resume = args[1] === "resume" ? args[2] : null;
const prompt = args[args.length - 1];
fs.writeFileSync("fake-codex-call.json", JSON.stringify({ args, stdinIsClosed: true, CODEX_HOME: process.env.CODEX_HOME ?? null }));
if (/UNREADABLE/.test(prompt)) { out({ kind: "message_v9", body: "hi" }); process.exit(0); } // a future output format
const threadId = resume || (process.env.FAKE_CODEX_ROLLOUT ? "019a2b3c-4d5e-7f60-8a9b-0c1d2e3f4a5b" : "thread-abc");
if (process.env.FAKE_CODEX_ROLLOUT && process.env.CODEX_HOME) { // codex's own session record, as 0.172.0 writes it
  const t = new Date(), p2 = (n) => String(n).padStart(2, "0");
  const dir = path.join(process.env.CODEX_HOME, "sessions", String(t.getFullYear()), p2(t.getMonth() + 1), p2(t.getDate()));
  fs.mkdirSync(dir, { recursive: true });
  const mm = args.includes("-m") ? args[args.indexOf("-m") + 1] : "gpt-default-fake";
  fs.writeFileSync(path.join(dir, `rollout-2026-12-02T10-00-00-${threadId}.jsonl`), [{ type: "session_meta", payload: { id: threadId } }, { type: "turn_context", payload: { model: mm, effort: "medium" } }].map((x) => JSON.stringify(x)).join("\n") + "\n");
}
out({ type: "thread.started", thread_id: threadId });
out({ type: "turn.started" });
const m = args.includes("-m") ? args[args.indexOf("-m") + 1] : "";
if (m === "gpt-refused" && !process.env.FAKE_CODEX_ACCEPT) { out({ type: "error", message: `{"detail":"The '${m}' model is not supported when using Codex with a ChatGPT account."}` }); out({ type: "turn.failed", error: { message: `The '${m}' model is not supported when using Codex with a ChatGPT account.` } }); process.exit(1); }
if (/LIMIT/.test(prompt)) { out({ type: "error", message: "You've hit your usage limit. Upgrade to Plus to continue using Codex" }); out({ type: "turn.failed", error: { message: "usage limit" } }); process.exit(1); }
if (/CODEX_EDIT/.test(prompt)) { // reported after the writes, as codex-cli prints file_change (item.completed only)
  fs.writeFileSync("new.txt", "a\nb\n"); fs.writeFileSync("tracked.txt", "one\nthree\n"); fs.writeFileSync("loose.txt", "x\ny\n");
  out({ type: "item.completed", item: { id: "f1", type: "file_change", changes: [{ path: "new.txt", kind: "add" }, { path: path.resolve("tracked.txt"), kind: "update" }, { path: "loose.txt", kind: "update" }], status: "completed" } });
  out({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "edited" } }); out({ type: "turn.completed", usage: {} }); process.exit(0);
}
if (/CODEX_SHELL/.test(prompt)) { // a change made by a shell command: no file_change event at all
  out({ type: "item.started", item: { id: "c9", type: "command_execution", command: "sed -i '' s/two/2/ tracked.txt", status: "in_progress" } });
  fs.writeFileSync("tracked.txt", "one\n2\n");
  out({ type: "item.completed", item: { id: "c9", type: "command_execution", command: "sed -i '' s/two/2/ tracked.txt", aggregated_output: "", exit_code: 0, status: "completed" } });
  out({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "edited" } }); out({ type: "turn.completed", usage: {} }); process.exit(0);
}
if (/CODEX_ANNOUNCE/.test(prompt)) { // a version that announces the change before making it (a file git cannot vouch for: the
  // copy WorkMate reads at the announcement is the old content only if it reads before the write, hence the gap)
  out({ type: "item.started", item: { id: "f2", type: "file_change", changes: [{ path: "loose.txt", kind: "update" }], status: "in_progress" } });
  setTimeout(() => {
    fs.writeFileSync("loose.txt", "x\nz\n");
    out({ type: "item.completed", item: { id: "f2", type: "file_change", changes: [{ path: "loose.txt", kind: "update" }], status: "completed" } });
    out({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "edited" } }); out({ type: "turn.completed", usage: {} }); process.exit(0);
  }, 50);
  return;
}
out({ type: "item.started", item: { id: "c1", type: "command_execution", command: "cat note.txt", status: "in_progress" } });
out({ type: "item.completed", item: { id: "c1", type: "command_execution", command: "cat note.txt", aggregated_output: "hello\n", exit_code: 0, status: "completed" } });
out({ type: "item.completed", item: { id: "f1", type: "file_change", changes: [{ path: "out.txt", kind: "add" }], status: "completed" } });
out({ type: "item.completed", item: { id: "t1", type: "todo_list", items: [{ text: "Read", completed: true }, { text: "Write", completed: false }] } });
out({ type: "item.completed", item: { id: "m1", type: "agent_message", text: resume ? `resumed ${resume}` : "done by codex" } });
out({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } });
