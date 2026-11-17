// One identity and one set of tools for every engine (2026-11-16): an engine runs as WorkMate, and WorkMate's own tools
// reach it through the "workmate" MCP server (bin/workmate-mcp.js → src/bridge.js), gated like WorkMate's own calls.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tempDirs, testConfig } from "./helpers.js";
import { runTurn, executeCall, toolsForMode } from "../src/agent.js";
import { createSession } from "../src/sessions.js";
import { startServer } from "../src/server.js";
import { engineArgs } from "../src/engines.js";
import { openBridge, bridgeRequest } from "../src/bridge.js";
import { McpClient } from "../src/mcp.js";
import { runShell } from "../src/tools.js";
import { sandboxAvailable, sandboxedCommand } from "../src/sandbox.js";

const dirs = tempDirs();
const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const config = { ...testConfig("http://127.0.0.1:9/v1"), claudeBin: path.join(FIX, "fake-claude.cjs"), codexBin: path.join(FIX, "fake-codex.cjs"), copilotBin: path.join(FIX, "fake-copilot.cjs"), antigravityBin: path.join(FIX, "fake-agy.cjs") };
const srv = await startServer({ workspace: dirs.workspace, config, port: 0, scheduler: false, mcp: false, channels: false });
after(async () => { await srv.close(); dirs.cleanup(); });

test("a Claude Code task uses WorkMate's tools through its MCP server: shown once by WorkMate, gated, recorded", async () => {
  const s = Object.assign(createSession(dirs.workspace), { engine: "claude" });
  const events = [];
  const asked = [];
  const outcome = await runTurn({ session: s, text: "WMTOOLS", mode: "agent", config, emit: (e) => events.push(e), approve: async (r) => { asked.push([r.name, r.who]); return true; }, ask: async () => "" });
  assert.equal(outcome, "completed");
  const report = JSON.parse(fs.readFileSync(path.join(dirs.workspace, "fake-claude-wmtools.json"), "utf8"));
  assert.match(report.instructions, /You are WorkMate/);
  assert.deepEqual(report.tools.sort(), ["ask_form", "ask_user", "automation_update", "memory_write", "present_files", "recall", "skill"]);
  assert.deepEqual(report.calls.map((c) => [c.tool, c.isError]), [["present_files", false], ["memory_write", false]]);
  assert.deepEqual(events.find((e) => e.type === "present_files")?.paths, ["note-out.md"], "the deliverable reaches WorkMate's page");
  assert.deepEqual(asked, [["memory_write", "Claude Code (through WorkMate's tools)"]], "a change is asked, naming the engine; showing a file is not");
  const saved = /saved to (.+)$/.exec(report.calls[1].text)?.[1];
  assert.match(fs.readFileSync(path.resolve(dirs.workspace, saved), "utf8"), /Prefers short reports/);
  // One row per call, WorkMate's (with its gate), never the engine's mcp__workmate__ copy.
  const rows = events.filter((e) => e.type === "tool_call").map((e) => e.name);
  assert.deepEqual(rows.filter((n) => /present_files|memory_write/.test(n)), ["present_files", "memory_write"]);
  assert.deepEqual(events.filter((e) => e.type === "tool_result" && e.name === "memory_write").map((e) => e.gate), ["you"]);
  // The command line names files, never the token; the run's door is closed afterwards.
  const c = JSON.parse(fs.readFileSync(path.join(dirs.workspace, "fake-claude-call.json"), "utf8"));
  assert.ok(c.args.includes("--mcp-config") && c.args.includes("--allowedTools"));
  assert.match(c.appendSystemPrompt, /^You are WorkMate[\s\S]*MCP server "workmate"/);
  assert.equal(fs.readdirSync(path.join(process.env.WORKMATE_HOME, "bridge")).length, 0, "the run's files are removed when it ends");
});

test("the bridge: unknown or ended runs are refused, Plan mode gets only reading tools, and calls go through the gate", async () => {
  assert.equal(await bridgeRequest("nope", { op: "tools" }), null);
  const res = await fetch(new URL("/api/bridge", srv.url), { method: "POST", headers: { "content-type": "application/json", "x-workmate-bridge": "nope" }, body: "{}" });
  assert.equal(res.status, 401);
  const session = createSession(dirs.workspace);
  const asked = [];
  const b = openBridge({ session, mode: "plan", workspace: dirs.workspace, config, emit: () => {}, approve: async (r) => { asked.push(r.name); return true; }, ask: async () => "", label: "Codex", execute: executeCall, toolsForMode });
  try {
    const st = fs.statSync(b.runFile);
    assert.equal(st.mode & 0o777, 0o600);
    assert.ok(!JSON.stringify(b.server).includes(b.token) && !fs.readFileSync(b.file, "utf8").includes(b.token), "the token is only in the run file");
    // The real server process, driven by WorkMate's own MCP client.
    const client = new McpClient("workmate", { ...b.server, cwd: dirs.workspace });
    await client.start();
    try {
      const names = client.tools.map((t) => t.name).sort();
      assert.ok(!names.includes("memory_write") && !names.includes("automation_update") && names.includes("recall"), `plan mode: ${names}`);
      assert.match(await client.call("memory_write", { content: "x", kind: "long_term" }), /Unknown tool/);
      assert.deepEqual(asked, []);
    } finally { client.close?.(); client.proc?.kill(); }
  } finally { b.close(); }
  assert.equal(await bridgeRequest(b.token, { op: "tools" }), null, "closed: the token no longer works");
});

test("a sandboxed command cannot read a run's token; a sandboxed engine is let into only its own run folder", { skip: !sandboxAvailable({}) && "no OS sandbox" }, async () => {
  const b = openBridge({ session: createSession(dirs.workspace), mode: "agent", workspace: dirs.workspace, config, emit: () => {}, approve: null, ask: null, label: "Copilot", execute: executeCall, toolsForMode });
  try {
    const out = await runShell(`cat '${b.runFile}'`, dirs.workspace, undefined, 10000, { config });
    assert.ok(!out.includes(b.token), "the agent's own sandboxed command was kept out");
    const box = sandboxedCommand("/bin/cat", [b.runFile], { workspace: dirs.workspace, config, allowRead: [b.dir] });
    assert.match(execFileSync(box.cmd, box.args, { encoding: "utf8" }), new RegExp(b.token), "the engine given this run can read it");
  } finally { b.close(); }
});

// Seen 2026-11-17: engines with the skill tool were never told which skills exist, so they used none.
test("an engine with WorkMate's tools is told which skills exist; one without them is not", async () => {
  const { engineGuidelinesParts } = await import("../src/prompt.js");
  const { listSkills } = await import("../src/skills.js");
  const names = listSkills(dirs.workspace).map((k) => k.name);
  assert.ok(names.length > 0, "built-in skills exist");
  const withTools = engineGuidelinesParts({ workspace: dirs.workspace, mode: "agent", engineLabel: "OpenCode", tools: true }).text;
  assert.match(withTools, /<available_skills>/);
  for (const n of names) assert.ok(withTools.includes(`- ${n}`), `${n} is listed`);
  assert.doesNotMatch(withTools, /name one that does not exist/);
  const without = engineGuidelinesParts({ workspace: dirs.workspace, mode: "agent", engineLabel: "WorkBuddy", tools: false }).text;
  assert.doesNotMatch(without, /<available_skills>/, "an engine that cannot load skills is not offered them");
});

test("every engine is told it is WorkMate, through its strongest channel, on later turns too; tools are mounted where possible", () => {
  const g = "You are WorkMate, running on X.";
  const mcp = { server: { command: "/n", args: ["/s.js", "/r.json"], env: { ELECTRON_RUN_AS_NODE: "1" } }, file: "/c.json", copilotFile: "/p.json" };
  const base = { mode: "agent", config: {}, prompt: "hi", workspace: "/w", guidelines: g, reminder: "<workmate_reminder>R</workmate_reminder>\n\n", mcp };
  const claude = engineArgs("claude", { ...base, resumeId: "r1" }).args;
  assert.equal(claude[claude.indexOf("--append-system-prompt") + 1], g, "Claude Code: system prompt, also when resumed");
  assert.equal(claude[claude.indexOf("--mcp-config") + 1], "/c.json");
  const codex = engineArgs("codex", { ...base, resumeId: "t1" }).args;
  assert.ok(codex.includes(`developer_instructions=${JSON.stringify(g)}`), "Codex: developer instructions, also when resumed");
  assert.ok(codex.includes('mcp_servers.workmate.args=["/s.js","/r.json"]') && codex.includes("mcp_servers.workmate.tool_timeout_sec=3600"));
  assert.equal(codex.at(-1), "hi");
  for (const id of ["copilot", "antigravity"]) {
    const b = id === "antigravity" ? { ...base, config: { antigravityProtocol: "print" } } : base; // Antigravity's print mode
    const fresh = engineArgs(id, b).args;
    assert.ok(fresh[1].startsWith("<workmate_instructions>") && fresh[1].includes(g), `${id}: full instructions on a new conversation`);
    const later = engineArgs(id, { ...b, resumeId: "x" }).args;
    assert.ok(later[1].startsWith("<workmate_reminder>") && later[1].endsWith("hi"), `${id}: a reminder on every later turn`);
  }
  const cop = engineArgs("copilot", base).args;
  assert.ok(cop.includes("--additional-mcp-config") && cop.includes("@/p.json"));
  assert.ok(!engineArgs("antigravity", { ...base, config: { antigravityProtocol: "print" } }).args.some((a) => /mcp/.test(a)), "Antigravity's print mode has no per-run way to mount tools");
  assert.deepEqual(engineArgs("antigravity", base), { args: ["acp"], stdin: "", keepStdinOpen: true, acp: true }, "over ACP the session carries identity and tools (test/acp.test.js)");
});
