// WorkMate's own tools for engines (Claude Code, Codex, Copilot): while an engine runs a WorkMate task, the "workmate"
// MCP server it starts (bin/workmate-mcp.js) calls back into this daemon, and each call goes through the same gate as
// WorkMate's own agent (executeCall: schema check, approval under the task's permission mode, the step's row and the
// journal). A run is reached only with its own random token, written to a private file whose path the engine gets;
// the token is never in a command line, and it stops working when the run ends.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BUILTIN_TOOLS } from "./tools.js";
import { userDir } from "./config.js";

// What WorkMate does itself and an engine cannot: show deliverables, ask the user, WorkMate's memory and earlier
// work, its skills, scheduling. File and shell work stays with the engine's own tools.
export const BRIDGE_TOOLS = ["present_files", "ask_user", "ask_form", "memory_write", "recall", "skill", "automation_update"];
export const BRIDGE_SERVER = "workmate";
export const MCP_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "workmate-mcp.js");
// The engine's own row for a call to these tools is dropped: WorkMate's row (with who allowed it) is the one shown.
export const isBridgeToolName = (name) => /^(mcp__workmate__|mcp_workmate_|workmate[.\-/_])/.test(String(name || "")); // Claude Code, Antigravity, Copilot/Codex spellings

let baseUrl = null;
const runs = new Map(); // token -> run context

/** The daemon's own address (set when it starts listening); without it no engine gets the tools. */
export function setBridgeUrl(url) { baseUrl = url ? String(url).replace(/\/$/, "") : null; }
/** Forget the address only if it is still this daemon's (several servers start and stop in tests). */
export function clearBridgeUrl(url) { if (baseUrl === String(url).replace(/\/$/, "")) baseUrl = null; }
export const bridgeAvailable = () => Boolean(baseUrl) && fs.existsSync(MCP_SCRIPT);

/**
 * Open the bridge for one engine run. ctx: { session, mode, workspace, config, emit, approve, ask, signal, label,
 * execute } where execute(call, opts) is agent.js's executeCall. Returns null when the bridge is not available.
 */
export function openBridge(ctx) {
  if (!bridgeAvailable()) return null;
  const token = crypto.randomBytes(24).toString("hex");
  // Under WorkMate's own folder, which no sandboxed command can read (temp folders are readable by all of them, so the
  // agent's commands in another task could take the token). A sandboxed engine is given read access to this one folder.
  const root = path.join(userDir(), "bridge");
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const dir = fs.mkdtempSync(path.join(root, "run-"));
  fs.chmodSync(dir, 0o700);
  const runFile = path.join(dir, "run.json");
  fs.writeFileSync(runFile, JSON.stringify({ url: baseUrl, token }), { mode: 0o600 });
  runs.set(token, { ...ctx, calls: 0 });
  const server = { command: process.execPath, args: [MCP_SCRIPT, runFile], env: { ELECTRON_RUN_AS_NODE: "1" } };
  // The server definition as each engine reads it (no secret in it: the token stays in the run file).
  const file = path.join(dir, "claude-mcp.json");
  fs.writeFileSync(file, JSON.stringify({ mcpServers: { [BRIDGE_SERVER]: { type: "stdio", ...server } } }), { mode: 0o600 });
  const copilotFile = path.join(dir, "copilot-mcp.json");
  fs.writeFileSync(copilotFile, JSON.stringify({ mcpServers: { [BRIDGE_SERVER]: { type: "local", ...server, tools: ["*"] } } }), { mode: 0o600 });
  return {
    token, dir, runFile, file, copilotFile, server,
    close: () => { runs.delete(token); fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

/** Point an open bridge at the next turn of the same engine process (its run, approver and mode); OpenCode keeps one
 * process across turns while sub-agents work in the background. Between turns nobody can be asked. */
export function rebindBridge(token, ctx) { const run = runs.get(token); if (run) runs.set(token, { ...run, ...ctx, calls: run.calls }); }
const offeredFor = (mode, toolsForMode) => {
  const tools = BUILTIN_TOOLS.filter((t) => BRIDGE_TOOLS.includes(t.name));
  return toolsForMode ? toolsForMode(mode, tools) : tools;
};

/** The MCP server's request: { op: "tools" } or { op: "call", name, arguments }. Unknown token → null (401). */
export async function bridgeRequest(token, body = {}) {
  const run = typeof token === "string" ? runs.get(token) : null;
  if (!run) return null;
  const offered = offeredFor(run.mode, run.toolsForMode);
  if (body.op === "tools") return { tools: offered.map((t) => ({ name: t.name, description: t.description, inputSchema: t.parameters })) };
  if (body.op !== "call") return { error: "unknown op" };
  if (++run.calls > 500) return { ok: false, text: "Too many WorkMate tool calls in this run." };
  const name = String(body.name || "");
  const byName = new Map(offered.map((t) => [t.name, t]));
  const call = { id: `wm-${crypto.randomBytes(4).toString("hex")}`, function: { name, arguments: JSON.stringify(body.arguments ?? {}) } };
  const who = `${run.label} (through WorkMate's tools)`;
  const approve = run.approve ? (req) => run.approve({ ...req, who }) : null;
  const out = await run.execute(call, {
    byName, offered: new Set(byName.keys()), mode: run.mode, workspace: run.workspace, session: run.session,
    emit: run.emit, approve, ask: run.ask, signal: run.signal, config: run.config,
  });
  return { ok: out.ok, text: out.text };
}
