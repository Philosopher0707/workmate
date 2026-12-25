#!/usr/bin/env node
// A stand-in for the `claude` CLI (2.1.292) in the mode WorkMate uses: stream-json in and out, permission questions
// to the host (--permission-prompt-tool stdio: control_request can_use_tool, answered by control_response), as the
// real CLI did in a live probe. Also `--version` and `auth status --json`.
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("2.1.292 (Claude Code)"); process.exit(0); }
if (args[0] === "--help") { console.log("  --model <model>  Model alias, e.g. 'sonnet' or 'opus'\n  --effort <level>  Effort level for the session (low, medium, high, xhigh, max)"); process.exit(0); }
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
    // The model list, as 2.1.352 answers it before any prompt (2026-12-24).
    if (m.type === "control_request" && m.request?.subtype === "initialize") {
      const levels = ["low", "medium", "high", "xhigh", "max"];
      out({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: { models: [
        { value: "default", resolvedModel: "claude-opus-fake", displayName: "Default (recommended)", supportedEffortLevels: levels },
        { value: "opus", resolvedModel: "claude-opus-fake", displayName: "Opus", supportedEffortLevels: levels },
        { value: "sonnet", resolvedModel: "claude-sonnet-fake", displayName: "Sonnet", supportedEffortLevels: levels }] } } });
      continue;
    }
    if (m.type === "user" && replay) replay.message(m);
    else if (m.type === "user" && prompt === null) { prompt = typeof m.message.content === "string" ? m.message.content : JSON.stringify(m.message.content); if (prompt.startsWith("REPLAY:")) startReplay(prompt.slice(7).trim().split(/\s/)[0], m); else run(); }
    else if (m.type === "control_response" && pending) { const p = pending; pending = null; p(m.response.response); }
  }
});
// REPLAY:<file>: a recording from test/fixtures/recorded/ played as the real CLI sent it (2.1.311 with
// --replay-user-messages, 2026-11-23): the first turn up to its result; then the background sub-agent's lines, its
// notification after FAKE_BG_MS and the CLI's own follow-up turn; a message sent meanwhile is answered at once with
// the recorded answer (system init, its echo, the answer, a result). Ends when the input closes and all is played.
let replay = null;
function startReplay(file, first) {
  const lines = fs.readFileSync(path.join(__dirname, "recorded", file), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((e) => !e._sent);
  const firstResult = lines.findIndex((e) => e.type === "result");
  const echoes = lines.map((e, i) => (e.type === "user" && e.isReplay ? i : -1)).filter((i) => i >= 0);
  const q0 = echoes[1] - (lines[echoes[1] - 1]?.subtype === "init" ? 1 : 0), q1 = lines.findIndex((e, i) => i > echoes[1] && e.type === "result");
  const head = lines.slice(0, firstResult + 1), answer = lines.slice(q0, q1 + 1);
  const rest = lines.slice(firstResult + 1).filter((_, i) => i + firstResult + 1 < q0 || i + firstResult + 1 > q1);
  const inbox = [];
  const echo = (m, e) => (e.type === "user" && e.isReplay ? { ...e, message: m.message } : e);
  // Like the real CLI, a message after everything was played is still answered.
  replay = { message: (m) => { if (replay.done) for (const a of answer) out(echo(m, a)); else inbox.push(m); }, done: false };
  fs.writeFileSync("fake-claude-call.json", JSON.stringify({ args, prompt: `REPLAY:${file}`, pid: process.pid, cwd: process.cwd(), appendSystemPrompt: opt("--append-system-prompt") }));
  (async () => {
    for (const e of head) out(echo(first, e));
    for (const e of rest) {
      while (inbox.length) { const m = inbox.shift(); for (const a of answer) out(echo(m, a)); }
      if (e.type === "system" && e.subtype === "task_notification") await new Promise((r) => setTimeout(r, Number(process.env.FAKE_BG_MS || 1500)));
      while (inbox.length) { const m = inbox.shift(); for (const a of answer) out(echo(m, a)); }
      out(e);
      await new Promise((r) => setTimeout(r, 15));
    }
    while (inbox.length) { const m = inbox.shift(); for (const a of answer) out(echo(m, a)); } // came during the last wait: it was never answered and the test hung (CI, 2026-12-25)
    replay.done = true;
    if (inputEnded) process.exit(0);
  })();
}
let inputEnded = false;
// The real CLI keeps working after its input closes when background work is pending (recorded 2026-11-12); the
// background scenarios do too, so a host that closes the input early is caught.
process.stdin.on("end", () => { inputEnded = true; if (replay) { if (replay.done) process.exit(0); return; } if (!/BACKGROUND|BGSTUCK/.test(prompt || "")) process.exit(0); });
const ask = (tool, input) => new Promise((resolve) => {
  pending = resolve;
  out({ type: "control_request", request_id: `req-${tool}`, request: { subtype: "can_use_tool", tool_name: tool, display_name: tool, input } });
});
async function run() {
  fs.writeFileSync("fake-claude-call.json", JSON.stringify({ args, prompt, cwd: process.cwd(), appendSystemPrompt: opt("--append-system-prompt"), env: { OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY ?? null, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR ?? null } }));
  if (/LOGIN/.test(prompt)) { out({ type: "result", subtype: "error_during_execution", is_error: true, result: "Invalid API key · Please run /login", session_id: sid }); return; }
  if (/HANG/.test(prompt)) { setInterval(() => {}, 1000); return; }
  if (/PLANWRITE/.test(prompt)) { // like 2.1.x in plan mode: asks to leave plan mode, then to write
    const exit = await ask("ExitPlanMode", { plan: "write planned.txt" });
    const w = exit.behavior === "allow" ? await ask("Write", { file_path: path.resolve("planned.txt"), content: "x" }) : exit;
    if (w.behavior === "allow") fs.writeFileSync("planned.txt", "x");
    out({ type: "assistant", message: { content: [{ type: "text", text: w.behavior === "allow" ? "wrote it" : `stopped: ${w.message}` }] }, session_id: sid });
    out({ type: "result", subtype: "success", result: w.behavior === "allow" ? "wrote it" : "plan only", session_id: sid });
    return;
  }
  if (/CLAUDE_WRITE/.test(prompt)) {
    out({ type: "system", subtype: "init", session_id: sid, model: "fake" });
    out({ type: "assistant", message: { content: [{ type: "tool_use", id: "tw1", name: "Write", input: { file_path: path.resolve("cc-wrote.txt"), content: "w\n" } }] } });
    fs.writeFileSync("cc-wrote.txt", "w\n");
    // As 2.1.x reports a write: tool_use_result carries originalFile (null for a new file).
    out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tw1", content: "File created successfully" }] }, tool_use_result: { type: "create", filePath: path.resolve("cc-wrote.txt"), content: "w\n", structuredPatch: [], originalFile: null } });
    out({ type: "result", subtype: "success", result: "wrote it", session_id: sid });
    return;
  }
  // WorkMate's own tools: like the real CLI with --mcp-config, start each stdio server named there, list its tools and
  // call them (as tool_use mcp__<server>__<tool>), reporting what came back.
  if (/WMTOOLS/.test(prompt)) {
    out({ type: "system", subtype: "init", session_id: sid, model: "fake" });
    const cfg = JSON.parse(fs.readFileSync(opt("--mcp-config"), "utf8")).mcpServers.workmate;
    const srv = require("node:child_process").spawn(cfg.command, cfg.args, { env: { ...process.env, ...cfg.env }, stdio: ["pipe", "pipe", "inherit"] });
    let sbuf = ""; const waiting = new Map(); let nextId = 1;
    srv.stdout.on("data", (d) => { sbuf += d; let i; while ((i = sbuf.indexOf("\n")) >= 0) { const m = JSON.parse(sbuf.slice(0, i)); sbuf = sbuf.slice(i + 1); waiting.get(m.id)?.(m); } });
    const rpc = (method, params) => new Promise((resolve) => { const id = nextId++; waiting.set(id, resolve); srv.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); });
    const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-claude" } });
    const list = await rpc("tools/list", {});
    const report = { instructions: init.result.instructions, tools: list.result.tools.map((t) => t.name), calls: [] };
    fs.writeFileSync("note-out.md", "# result\n");
    const calls = [["present_files", { paths: ["note-out.md"] }], ["memory_write", { content: "Prefers short reports.", kind: "long_term" }]];
    for (const [i, [tool, input]] of calls.entries()) {
      out({ type: "assistant", message: { content: [{ type: "tool_use", id: `wm${i}`, name: `mcp__workmate__${tool}`, input }] }, session_id: sid });
      const r = await rpc("tools/call", { name: tool, arguments: input });
      report.calls.push({ tool, isError: r.result.isError, text: r.result.content[0].text });
      out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: `wm${i}`, content: r.result.content[0].text, is_error: r.result.isError }] }, session_id: sid });
    }
    fs.writeFileSync("fake-claude-wmtools.json", JSON.stringify(report));
    srv.stdin.end();
    out({ type: "result", subtype: "success", result: "used WorkMate's tools", session_id: sid });
    return;
  }
  // Background work, in the shapes recorded from 2.1.311 in WorkMate's mode: a command run in the background
  // (task_type local_bash) reports back during the turn; the CLI sends a result, then a follow-up turn whose Read needs
  // permission, then a second result (origin task-notification). With its input already closed, that permission
  // question fails the way the real one did ("Stream closed").
  if (/BACKGROUND/.test(prompt)) {
    out({ type: "system", subtype: "init", session_id: sid, model: "claude-haiku-5-5", permissionMode: perm });
    const cmd = { command: "sleep 4; echo bg-done-55 > out.txt", description: "Write bg-done-55 to out.txt after 4s delay", run_in_background: true };
    out({ type: "assistant", message: { content: [{ type: "tool_use", id: "tb1", name: "Bash", input: cmd }] }, session_id: sid });
    await ask("Bash", cmd);
    out({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "bt1", task_type: "local_bash", description: cmd.description }] });
    out({ type: "system", subtype: "task_started", task_id: "bt1", tool_use_id: "tb1", description: cmd.description, is_backgrounded: true, task_type: "local_bash" });
    out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tb1", content: "Command running in background with ID: bt1." }] }, tool_use_result: { backgroundTaskId: "bt1" }, session_id: sid });
    out({ type: "assistant", message: { content: [{ type: "text", text: "The command is running in the background; it has not finished yet." }] }, session_id: sid });
    fs.writeFileSync("out.txt", "bg-done-55\n");
    out({ type: "system", subtype: "task_notification", task_id: "bt1", tool_use_id: "tb1", status: "completed" });
    out({ type: "system", subtype: "background_tasks_changed", tasks: [] });
    out({ type: "result", subtype: "success", is_error: false, result: "The command is running in the background; it has not finished yet.", session_id: sid, origin: null });
    await new Promise((r) => setTimeout(r, 250));
    out({ type: "assistant", message: { content: [{ type: "tool_use", id: "tr1", name: "Read", input: { file_path: "out.txt" } }] }, session_id: sid });
    let final;
    if (inputEnded) {
      out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tr1", content: "Tool permission request failed: AbortError: Stream closed", is_error: true }] }, session_id: sid });
      final = "I could not read out.txt: the permission request failed.";
    } else {
      const answer = await ask("Read", { file_path: "out.txt" });
      out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tr1", content: answer.behavior === "allow" ? "1\tbg-done-55" : answer.message, is_error: answer.behavior !== "allow" }] }, session_id: sid });
      final = "The background command finished: out.txt contains bg-done-55.";
    }
    out({ type: "assistant", message: { content: [{ type: "text", text: final }] }, session_id: sid });
    out({ type: "result", subtype: "success", is_error: false, result: final, session_id: sid, origin: { kind: "task-notification", producer: "session-task" } });
    process.exit(0);
  }
  // Background work that never reports back (a server left running): the host must stop waiting, within its bound.
  if (/BGSTUCK/.test(prompt)) {
    out({ type: "system", subtype: "init", session_id: sid, model: "claude-haiku-5-5", permissionMode: perm });
    out({ type: "system", subtype: "task_started", task_id: "bt2", tool_use_id: "tb2", description: "Run the dev server", is_backgrounded: true, task_type: "local_bash" });
    out({ type: "assistant", message: { content: [{ type: "text", text: "Started the server in the background." }] }, session_id: sid });
    out({ type: "result", subtype: "success", is_error: false, result: "Started the server in the background.", session_id: sid, origin: null });
    const wait = setInterval(() => { if (inputEnded) { clearInterval(wait); process.exit(0); } }, 20);
    return;
  }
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
  // A live-check turn ("Reply with exactly <word>"): reports the model it was started with, answers the word, slowly
  // enough that tasks started together overlap.
  const word = /Reply with exactly (\S+?)(?: and nothing else)?\.?$/m.exec(prompt || "")?.[1];
  if (word) {
    out({ type: "system", subtype: "init", session_id: sid, model: opt("--model") ? `claude-${opt("--model")}-fake` : "claude-sonnet-5-5", permissionMode: perm });
    await new Promise((r) => setTimeout(r, 300));
    out({ type: "assistant", message: { content: [{ type: "text", text: word }] }, session_id: sid });
    out({ type: "result", subtype: "success", is_error: false, result: word, session_id: sid });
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
