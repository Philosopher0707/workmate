#!/usr/bin/env node
// The "workmate" MCP server an engine (Claude Code, Codex, Copilot) starts while it runs a WorkMate task: stdio
// JSON-RPC in, calls to the WorkMate daemon out (src/bridge.js). Usage: workmate-mcp.js <run file>; the file holds the
// daemon's address and the run's token. No dependencies; ends when the engine closes stdin.
import fs from "node:fs";
import readline from "node:readline";

const PROTOCOL = "2025-06-18";
let run;
try { run = JSON.parse(fs.readFileSync(process.argv[2], "utf8")); } catch (err) {
  process.stderr.write(`workmate-mcp: cannot read the run file: ${err.message}\n`);
  process.exit(1);
}
const INSTRUCTIONS = "WorkMate's own tools for this task. You are WorkMate: show finished deliverables with present_files, ask the user with ask_user or ask_form, keep durable preferences with memory_write, find earlier WorkMate work with recall, load WorkMate skills with skill, schedule with automation_update.";

const ac = new AbortController();
async function daemon(body) {
  const res = await fetch(`${run.url}/api/bridge`, { method: "POST", headers: { "content-type": "application/json", "x-workmate-bridge": run.token }, body: JSON.stringify(body), signal: ac.signal });
  if (res.status === 401) throw new Error("this WorkMate run has ended; its tools are no longer available");
  if (!res.ok) throw new Error(`WorkMate answered HTTP ${res.status}`);
  return res.json();
}

const send = (msg) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);

async function handle(msg) {
  const { id, method, params = {} } = msg;
  if (id === undefined || id === null) return; // a notification (initialized, cancelled): nothing to answer
  try {
    if (method === "initialize") {
      return send({ id, result: { protocolVersion: typeof params.protocolVersion === "string" ? params.protocolVersion : PROTOCOL, capabilities: { tools: {} }, serverInfo: { name: "workmate", version: "1" }, instructions: INSTRUCTIONS } });
    }
    if (method === "ping") return send({ id, result: {} });
    if (method === "tools/list") return send({ id, result: { tools: (await daemon({ op: "tools" })).tools } });
    if (method === "tools/call") {
      const r = await daemon({ op: "call", name: params.name, arguments: params.arguments ?? {} });
      return send({ id, result: { content: [{ type: "text", text: String(r.text ?? "") }], isError: !r.ok } });
    }
    send({ id, error: { code: -32601, message: `method not found: ${method}` } });
  } catch (err) {
    if (method === "tools/call") return send({ id, result: { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true } });
    send({ id, error: { code: -32000, message: err.message } });
  }
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg; try { msg = JSON.parse(line); } catch { return send({ id: null, error: { code: -32700, message: "parse error" } }); }
  handle(msg);
});
rl.on("close", () => { ac.abort(); process.exit(0); });
