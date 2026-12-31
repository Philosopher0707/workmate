// WorkMate operates as a unified, Claude-free harness: home-relative paths, shared skills (~/SKILLS & ~/.agents/skills),
// owner guidelines (~/.workmate/AGENTS.md, ~/SKILLS/WORKFLOW.md, ~/AGENTS.md), parent/workspace AGENTS.md,
// WorkMate-only MCP servers & tool-rules.json, and non-silent MEMORY.md truncation warnings.
// Everything runs against a fake home folder so no test depends on this machine.
import { test, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tempDirs, stubModel, testConfig } from "./helpers.js";
import { resolveInWorkspace, BUILTIN_TOOLS } from "../src/tools.js";
import { listSkills } from "../src/skills.js";
import { loadInstructions } from "../src/instructions.js";
import { loadMemory } from "../src/memory.js";
import { buildSystemPromptParts, engineGuidelinesParts } from "../src/prompt.js";
import { workmateToolRules, loadMcpConfig, mcpConfigUpdate } from "../src/mcp.js";
import { mcpToTools, runTurn } from "../src/agent.js";
import { createSession } from "../src/sessions.js";

const dirs = tempDirs();
after(() => dirs.cleanup());
const realHome = process.env.HOME;
const realWorkmateHome = process.env.WORKMATE_HOME;
let home, n = 0;
const write = (rel, text) => { const f = path.join(home, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); return f; };
beforeEach(() => {
  home = path.join(path.dirname(dirs.workspace), `home${n++}`);
  fs.mkdirSync(home, { recursive: true });
  process.env.HOME = home;
  process.env.WORKMATE_HOME = path.join(home, ".workmate");
  for (const k of ["WORKMATE_SHARED_SKILLS", "WORKMATE_OWNER_GUIDELINES"]) delete process.env[k];
});
afterEach(() => {
  process.env.HOME = realHome;
  if (realWorkmateHome === undefined) delete process.env.WORKMATE_HOME;
  else process.env.WORKMATE_HOME = realWorkmateHome;
  Object.assign(process.env, { WORKMATE_SHARED_SKILLS: "0", WORKMATE_OWNER_GUIDELINES: "0" });
});

test("~/ paths mean the home folder, as in a shell; the workspace boundary still holds", () => {
  const ws = path.join(home, "work"); fs.mkdirSync(ws);
  assert.equal(resolveInWorkspace(ws, "~/work/notes.md"), path.join(fs.realpathSync(ws), "notes.md"));
  assert.throws(() => resolveInWorkspace(ws, "~/.ssh/id_rsa"), /outside the workspace/);
  assert.throws(() => resolveInWorkspace(ws, "~"), /outside the workspace/);
});

test("shared skills load from ~/.agents/skills and ~/SKILLS (never ~/.claude/skills); skill files read safely", async () => {
  const skill = (dir, name, desc) => write(`${dir}/${name}/SKILL.md`, `---\nname: ${name}\ndescription: ${desc}\n---\nBody of ${name} from ${dir}`);
  skill("SKILLS", "shared-one", "from SKILLS");
  skill(".agents/skills", "shared-one", "agents copy");
  skill(".agents/skills", "agents-only", "only in .agents");
  skill(".claude/skills", "claude-only", "must be ignored");
  skill(".agents/skills", "skill-creator", "agents copy of skill-creator");
  write("SKILLS/shared-one/references/check.md", "the checklist");
  fs.writeFileSync(path.join(home, "secret.txt"), "TOPSECRET");
  fs.symlinkSync(path.join(home, "secret.txt"), path.join(home, "SKILLS/shared-one/references/link.md"));
  const by = Object.fromEntries(listSkills(dirs.workspace).map((s) => [s.name, `${s.level}:${s.description}`]));
  assert.equal(by["shared-one"], "shared:from SKILLS");
  assert.equal(by["agents-only"], "agents:only in .agents");
  assert.equal(by["claude-only"], undefined, "Claude skills folder is no longer read");
  assert.match(by["skill-creator"], /^builtin:/, "WorkMate's own built-in wins over ~/.agents copy");
  const tool = BUILTIN_TOOLS.find((t) => t.name === "skill");
  assert.match(await tool.run({ name: "shared-one", file: "references/check.md" }, { workspace: dirs.workspace }), /the checklist/);
  for (const bad of ["references/link.md", "../agents-only/SKILL.md", path.join(home, "secret.txt")]) {
    await assert.rejects(async () => tool.run({ name: "shared-one", file: bad }, { workspace: dirs.workspace }), /cannot read/, bad);
  }
  process.env.WORKMATE_SHARED_SKILLS = "0";
  assert.equal(listSkills(dirs.workspace).some((s) => s.name === "shared-one"), false, "switch off");
});

test("owner contract and project AGENTS.md reach the prompt; linked project files are refused", () => {
  write("SKILLS/WORKFLOW.md", "# Owner contract\nEvidence beats confidence.");
  const ws = path.join(home, "proj"); fs.mkdirSync(ws);
  fs.writeFileSync(path.join(ws, "AGENTS.md"), "Run npm test before claiming done.");
  write("proj/sub/app/AGENTS.md", "sub rules");
  const p = buildSystemPromptParts({ workspace: ws, mode: "agent", config: testConfig("http://127.0.0.1:9/v1") });
  assert.match(p.text, /<owner_guidelines>[\s\S]*~\/SKILLS\/WORKFLOW\.md[\s\S]*Evidence beats confidence/);
  assert.match(p.text, /<project_instructions>[\s\S]*AGENTS\.md[\s\S]*cannot widen permissions[\s\S]*Run npm test/);
  assert.match(p.text, /Sub-projects with their own instructions[^\n]*sub\/app\/AGENTS\.md/);
  assert.deepEqual(p.instructions, { owner: "~/SKILLS/WORKFLOW.md", project: "AGENTS.md", nested: 1 });
  const ws2 = path.join(home, "proj2"); fs.mkdirSync(ws2);
  fs.symlinkSync(path.join(home, "SKILLS/WORKFLOW.md"), path.join(ws2, "AGENTS.md"));
  assert.equal(loadInstructions(ws2).project, null);
  assert.equal(loadInstructions(ws2, { ownerGuidelines: "off" }).owner, null);
  assert.equal(buildSystemPromptParts({ workspace: ws, mode: "agent", subagent: true, config: testConfig("http://127.0.0.1:9/v1") }).text.includes("<owner_guidelines>"), false, "sub-agents do not carry it");
});

test("WorkMate reads ~/.workmate/AGENTS.md, ~/SKILLS/WORKFLOW.md, ~/AGENTS.md, and parent AGENTS.md (ignoring ~/.claude/CLAUDE.md)", () => {
  write("SKILLS/WORKFLOW.md", "# Contract\nEvidence beats confidence.\n" + "x".repeat(13000) + "\nTAIL-OF-CONTRACT");
  write(".claude/CLAUDE.md", "STALE-CLAUDE-RULE");
  write(".workmate/AGENTS.md", "# WorkMate Owner\nWM-GLOBAL-RULE\n@~/SKILLS/WORKFLOW.md\n@~/missing.md");
  write("AGENTS.md", "HOME-AGENTS-RULE never Devanagari\n@~/SKILLS/WORKFLOW.md");
  write("CLAUDE.md", "HOME-CLAUDE-IGNORED");
  write("active/AGENTS.md", "ACTIVE-FOLDER-AGENTS-RULE");
  const ws = path.join(home, "active", "proj"); fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(ws, "AGENTS.md"), "AGENTS-RULE");
  fs.writeFileSync(path.join(ws, "CLAUDE.md"), "CLAUDE-FALLBACK-RULE");
  const i = loadInstructions(ws);
  assert.deepEqual(i.owner.files, ["~/.workmate/AGENTS.md", "~/AGENTS.md"]);
  assert.doesNotMatch(i.owner.text, /STALE-CLAUDE-RULE|HOME-CLAUDE-IGNORED/);
  assert.match(i.owner.text, /WM-GLOBAL-RULE[\s\S]*Evidence beats confidence[\s\S]*TAIL-OF-CONTRACT[\s\S]*@~\/missing\.md[\s\S]*HOME-AGENTS-RULE/);
  assert.equal(i.owner.text.match(/TAIL-OF-CONTRACT/g).length, 1, "the contract imported twice is read once");
  assert.match(i.project.text, /ACTIVE-FOLDER-AGENTS-RULE[\s\S]*AGENTS-RULE/);
  const e = engineGuidelinesParts({ workspace: ws, mode: "agent", engineLabel: "Antigravity", projectFile: true });
  assert.match(e.text, /WM-GLOBAL-RULE[\s\S]*TAIL-OF-CONTRACT[\s\S]*HOME-AGENTS-RULE/);
  assert.doesNotMatch(e.text, /STALE-CLAUDE-RULE/);
});

test("MCP config comes solely from ~/.workmate/mcp.json (never ~/.claude.json)", () => {
  write(".claude.json", JSON.stringify({ mcpServers: {
    claudeOnly: { type: "stdio", command: "python3", args: ["-m", "dead"] },
  } }));
  mcpConfigUpdate({ action: "add", name: "mem", command: "node", args: ["own.js"] });
  assert.deepEqual(Object.keys(loadMcpConfig()), ["mem"]);
  assert.equal(mcpConfigUpdate({ action: "list" }).map((x) => x.name).join(","), "mem");
  assert.equal(loadMcpConfig().mem.command, "node");
  assert.throws(() => mcpConfigUpdate({ action: "remove", name: "claudeOnly" }), /no MCP server named claudeOnly/);
  mcpConfigUpdate({ action: "remove", name: "mem" });
});

test("MCP tool rules come solely from ~/.workmate/tool-rules.json; deny beats allow; corrupt JSON fails closed", async () => {
  write(".claude/settings.local.json", JSON.stringify({ permissions: { allow: ["mcp__mem__write"] } }));
  write(".workmate/tool-rules.json", JSON.stringify({ allow: ["mcp__mem__search", "mcp__web__*"], deny: ["mcp__mem__wipe", "mcp__web__delete"] }));
  const rule = workmateToolRules();
  assert.deepEqual(
    ["mcp__mem__search", "mcp__mem__write", "mcp__mem__wipe", "mcp__web__get", "mcp__web__delete", "mcp__web"].map(rule),
    ["allow", null, "deny", "allow", "deny", null],
  );
  // Corrupt JSON fails closed (returns null -> asks approval).
  write(".workmate/tool-rules.json", "{not-json");
  assert.equal(workmateToolRules()("mcp__mem__search"), null);
  write(".workmate/tool-rules.json", JSON.stringify({ allow: ["mcp__mem__search"], deny: ["mcp__mem__wipe"] }));
  const calls = [];
  const client = { name: "mem", tools: [{ name: "search" }, { name: "write" }, { name: "wipe" }, { name: "peek", annotations: { readOnlyHint: true } }], call: async (t) => { calls.push(t); return `${t} ok`; } };
  const tools = mcpToTools([client]);
  assert.deepEqual(tools.map((t) => [t.name, t.access, Boolean(t.readOnly?.())]), [["mcp__mem__search", "write", true], ["mcp__mem__write", "write", false], ["mcp__mem__peek", "read", false]]);
  const stub = await stubModel([{ toolCalls: [{ name: "mcp__mem__search", args: { q: "x" } }, { name: "mcp__mem__peek", args: {} }, { name: "mcp__mem__write", args: {} }] }, { content: "done" }]);
  const asked = [];
  try {
    const session = createSession(dirs.workspace);
    await runTurn({ session, text: "go", mode: "agent", config: { ...testConfig(stub.apiBase), toolSearch: "off" }, emit: () => {}, approve: async (r) => { asked.push(r.name); return true; }, extraTools: tools });
  } finally { await stub.close(); }
  assert.deepEqual(asked, ["mcp__mem__write"]);
  assert.deepEqual(calls.sort(), ["peek", "search", "write"]);
});

test("oversized MEMORY.md flags truncation explicitly instead of dropping content silently", () => {
  write(".workmate/memory/MEMORY.md", "# Long\n" + "a".repeat(9000));
  const mem = loadMemory(dirs.workspace);
  const userMem = mem.find((m) => m.scope === "user" && m.kind === "long_term");
  assert.ok(userMem);
  assert.equal(userMem.truncated, true);
  const p = buildSystemPromptParts({ workspace: dirs.workspace, mode: "agent", config: testConfig("http://127.0.0.1:9/v1") });
  assert.match(p.text, /\[memory_warning:[^\]]*MEMORY\.md[^\]]*truncated/i);
  assert.equal(p.memory.find((m) => m.scope === "user")?.truncated, true);
});
