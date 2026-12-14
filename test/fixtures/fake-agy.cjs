#!/usr/bin/env node
// A stand-in for Antigravity's `agy -p … --output-format stream-json`, replaying the event shapes recorded from a real
// agy 1.4.12 run on 2026-11-10: {event, <event>: {...}} with init, step_update (state ACTIVE|DONE, step_type
// user_input|agent_response|tool, text_delta, tool_info) and a terminal result (status SUCCESS|ERROR).
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "models") {
  if (process.env.FAKE_AGY_SIGNED_OUT) { console.log("Fetching available models..."); console.error("Error: Please sign in to view available models. Launch the CLI without arguments to sign in."); process.exit(1); }
  console.log("Fetching available models...\ngemini-3.8-flash-high\tGemini 3.8 Flash (High)\nclaude-sonnet-4-6\tClaude Sonnet 4.6 (Thinking)"); process.exit(0);
}
if (args[0] === "--version") { console.log(process.env.FAKE_AGY_VERSION || "1.4.12"); process.exit(0); }
// `agy acp` (1.5.9): an ACP server over stdio, with the shapes recorded live on 2026-11-16 (session/new → modes, tool_call
// with kind/title/locations/rawInput, agent_message_chunk, prompt result with stopReason and usage).
if (args[0] === "acp") {
  const { spawn } = require("node:child_process");
  const path = require("node:path");
  const recFile = process.env.FAKE_AGY_CALL_FILE || "fake-agy-acp.json";
  let prior = {}; try { prior = JSON.parse(fs.readFileSync(recFile, "utf8")); } catch { /* first run */ }
  const rec = { args, mode: "default" };
  const save = () => { try { fs.writeFileSync(recFile, JSON.stringify(rec)); } catch { /* read-only run */ } };
  const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
  const update = (sessionId, u) => send({ method: "session/update", params: { sessionId, update: u } });
  let nextId = 1000; const waiting = new Map();
  const ask = (method, params) => new Promise((r) => { const id = ++nextId; waiting.set(id, r); send({ id, method, params }); });
  const say = (sid, t) => update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: t } });
  async function turn(sid, text) {
    rec.prompt = text; save();
    update(sid, { sessionUpdate: "user_message_chunk", content: { type: "text", text } });
    for (const piece of ["Thinking", " ", "about it."]) update(sid, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: piece } }); // in pieces, as OpenCode streams it
    if (/WRITEPERM/.test(text) && rec.mode === "plan" && process.env.FAKE_ACP_ENFORCE_PLAN) {
      say(sid, "Plan mode is active: I cannot edit files."); // the engine's own plan mode refuses writes, as OpenCode does
    } else if (/WRITEPERM/.test(text)) {
      const file = path.resolve("acp-wrote.txt");
      const tc = { toolCallId: "call_w1", title: "File acp-wrote.txt", kind: "edit", locations: [{ path: file }], rawInput: { Path: file, Content: "acp\n" } };
      const answer = await ask("session/request_permission", { sessionId: sid, toolCall: tc, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "reject", name: "Reject", kind: "reject_once" }] });
      const allowed = answer.result?.outcome?.optionId === "allow";
      update(sid, { sessionUpdate: "tool_call", ...tc, name: "write_file", status: "in_progress" });
      if (allowed) fs.writeFileSync(file, "acp\n");
      update(sid, { sessionUpdate: "tool_call_update", toolCallId: "call_w1", status: allowed ? "completed" : "failed", content: [{ type: "content", content: { type: "text", text: allowed ? "written" : "rejected" } }] });
      say(sid, allowed ? "Wrote acp-wrote.txt." : "I was not allowed to write.");
    } else if (/STEPS/.test(text)) { // agy 1.5 keeps its task list with an update_steps call (seen 345 times in real runs, 2026-12-14)
      update(sid, { sessionUpdate: "tool_call", toolCallId: "call_s1", name: "update_steps", title: "update_steps", kind: "other", status: "in_progress", rawInput: { steps: [{ status: "done", title: "Load the skill" }, { status: "in_progress", title: "Research" }, { status: "pending", title: "Write the report" }] } });
      update(sid, { sessionUpdate: "tool_call_update", toolCallId: "call_s1", status: "completed", content: [{ type: "content", content: { type: "text", text: "done" } }] });
      say(sid, "Working through the steps.");
    } else if (/WMTOOLS/.test(text)) {
      const srv = rec.new.mcpServers.find((x) => x.name === "workmate");
      const env = Object.fromEntries((srv.env || []).map((e) => [e.name, e.value]));
      const child = spawn(srv.command, srv.args, { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "inherit"] });
      let b = ""; const got = new Map(); let n = 0;
      child.stdout.on("data", (d) => { b += d; let i; while ((i = b.indexOf("\n")) >= 0) { const m = JSON.parse(b.slice(0, i)); b = b.slice(i + 1); got.get(m.id)?.(m); } });
      const rpc = (method, params) => new Promise((r) => { const id = ++n; got.set(id, r); child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); });
      await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-agy", version: "1" } });
      const list = await rpc("tools/list", {});
      fs.writeFileSync("note-acp.md", "deliverable\n");
      update(sid, { sessionUpdate: "tool_call", toolCallId: "call_m1", name: "mcp_workmate_present_files", title: "present_files", kind: "other", status: "in_progress", rawInput: { paths: ["note-acp.md"] } });
      const res = await rpc("tools/call", { name: "present_files", arguments: { paths: ["note-acp.md"] } });
      update(sid, { sessionUpdate: "tool_call_update", toolCallId: "call_m1", status: "completed", content: [{ type: "content", content: { type: "text", text: res.result?.content?.[0]?.text || "" } }] });
      child.stdin.end();
      rec.tools = list.result.tools.map((t) => t.name); save();
      say(sid, "Presented it.");
    } else {
      update(sid, { sessionUpdate: "tool_call", toolCallId: "call_r1", name: "view_file", title: "note.txt", kind: "read", status: "in_progress", rawInput: { path: "note.txt" } });
      update(sid, { sessionUpdate: "tool_call_update", toolCallId: "call_r1", status: "completed", content: [{ type: "content", content: { type: "text", text: "hello" } }] });
      update(sid, { sessionUpdate: "plan", entries: [{ content: "read the note", status: "completed" }] });
      say(sid, rec.loaded ? `continued ${sid}` : "The note ");
      if (!rec.loaded) say(sid, "says hello.");
    }
    return { stopReason: "end_turn", usage: { inputTokens: 120, outputTokens: 30, thoughtTokens: 5, totalTokens: 155 } };
  }
  let replayRest = null;
  const play = async (part, id, sessionId) => {
    for (const l of part) {
      await new Promise((r) => setTimeout(r, 5));
      if (l.method === "session/update") send({ method: l.method, params: { ...l.params, sessionId } });
      else if (l.method) send({ method: l.method, params: { ...l.params, rootSessionId: sessionId, parentSessionId: l.params.parentSessionId === l.params.rootSessionId ? sessionId : l.params.parentSessionId } });
      else if (l.result?.stopReason) { send({ id, result: l.result }); if (process.env.FAKE_AFTER_REPLY_MS) await new Promise((r) => setTimeout(r, Number(process.env.FAKE_AFTER_REPLY_MS))); }
    }
  };
  let buf = "";
  process.stdin.on("data", async (d) => {
    buf += d; let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1); if (!line.trim()) continue;
      const m = JSON.parse(line);
      if (m.id !== undefined && !m.method) { waiting.get(m.id)?.(m); continue; }
      if (m.method === "initialize") { rec.caps = m.params?.clientCapabilities || {}; rec.pid = process.pid; save(); }
      if (m.method === "initialize") send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: "Antigravity ACP Server", version: "1.5.9" } } });
      else if (m.method === "session/new") { rec.new = m.params; save(); send({ id: m.id, result: { sessionId: "acp-sess-1", modes: { currentModeId: "default", availableModes: [{ id: "default" }, { id: "plan" }] }, ...(process.env.FAKE_ACP_MODELS ? { configOptions: [{ id: "model", currentValue: "openrouter/qwen/qwen4-max", options: [{ value: "openrouter/qwen/qwen4-max", name: "openrouter/Qwen4 Max" }, { value: "opencode/big-pickle", name: "opencode/Big Pickle" }, { value: "opencode/deepseek-v4.1-flash-free", name: "opencode/DeepSeek V4.1 Flash Free" }, { value: "nvidia/deepseek-ai/deepseek-v4.1-flash", name: "nvidia/DeepSeek V4.1 Flash" }] }] } : {}) } }); }
      else if (m.method === "session/load") {
        if (m.params.sessionId === "gone") { send({ id: m.id, error: { code: -32002, message: "session not found" } }); continue; }
        // A loaded session keeps the mode it was left in (OpenCode and agy both do, live 2026-11-17).
        rec.loaded = m.params.sessionId; rec.new = m.params; if (prior.mode) rec.mode = prior.mode; save();
        update(m.params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OLD REPLAYED TEXT" } });
        send({ id: m.id, result: {} });
      }
      else if (m.method === "session/set_mode") { rec.mode = m.params.modeId; save(); send({ id: m.id, result: {} }); }
      else if (m.method === "session/set_config_option") { if (m.params.configId === "mode") rec.mode = m.params.value; else rec.model = m.params.value; save(); send({ id: m.id, result: {} }); }
      else if (m.method === "session/prompt" && /AUTHFAIL/.test(JSON.stringify(m.params.prompt))) { rec.prompt = m.params.prompt.map((p) => p.text).join(""); save(); send({ id: m.id, error: { code: -32000, message: "Authentication required: provider authentication required" } }); }
      // REPLAY:<file> plays a recorded OpenCode turn (test/fixtures/recorded): its updates and sub-agent notifications,
      // then its answer to the prompt; with "second prompt" in the file, the next prompt gets the part after it.
      else if (m.method === "session/prompt" && /REPLAY:[\w.-]+/.test(JSON.stringify(m.params.prompt))) {
        const file = JSON.stringify(m.params.prompt).match(/REPLAY:([\w.-]+)/)[1];
        rec.prompt = m.params.prompt.map((p) => p.text).join(""); save();
        const lines = require("fs").readFileSync(require("path").join(__dirname, "recorded", file), "utf8").trim().split("\n").map((l) => JSON.parse(l));
        const cut = lines.findIndex((l) => l.rec === "second prompt");
        const part = cut < 0 ? lines : lines.slice(0, cut);
        replayRest = cut < 0 ? null : lines.slice(cut + 1);
        play(part, m.id, m.params.sessionId);
      }
      else if (m.method === "session/prompt" && replayRest) { const part = replayRest; replayRest = null; play(part, m.id, m.params.sessionId); }
      // STALL: the turn never ends; ended by a signal, it answers the open prompt as OpenCode does (2026-11-22).
      else if (m.method === "session/prompt" && /STALL/.test(JSON.stringify(m.params.prompt))) {
        process.on("SIGTERM", () => { send({ id: m.id, error: { code: -32603, message: "Internal error: Internal service failure", data: { service: "session" } } }); setTimeout(() => process.exit(0), 50); });
        setInterval(() => {}, 1000);
      }
      else if (m.method === "session/prompt") { const text = m.params.prompt.map((p) => p.text).join(""); turn(m.params.sessionId, text).then((r) => send({ id: m.id, result: r })); }
      else if (m.method === "session/cancel") { rec.cancelled = true; save(); }
      else if (m.id !== undefined) send({ id: m.id, error: { code: -32601, message: "unknown " + m.method } });
    }
  });
  process.stdin.on("end", () => process.exit(0));
  return;
}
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
