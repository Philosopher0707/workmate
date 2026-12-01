// The main agent works the way the owner does as a developer: home-relative paths, the owner's shared skills and
// operating contract, the project's instruction files, and the owner's Claude Code MCP servers and permission rules.
// Everything runs against a fake home folder so no test depends on this machine.
import { test, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tempDirs, stubModel, testConfig } from "./helpers.js";
import { resolveInWorkspace, BUILTIN_TOOLS } from "../src/tools.js";
import { listSkills } from "../src/skills.js";
import { loadInstructions } from "../src/instructions.js";
import { buildSystemPromptParts, engineGuidelinesParts } from "../src/prompt.js";
import { claudeMcpServers, claudeToolRules, loadMcpConfig, mcpConfigUpdate } from "../src/mcp.js";
import { mcpToTools, runTurn } from "../src/agent.js";
import { createSession } from "../src/sessions.js";

const dirs = tempDirs();
after(() => dirs.cleanup());
const realHome = process.env.HOME;
let home, n = 0;
const write = (rel, text) => { const f = path.join(home, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); return f; };
beforeEach(() => {
  home = path.join(path.dirname(dirs.workspace), `home${n++}`);
  fs.mkdirSync(home, { recursive: true });
  process.env.HOME = home;
  for (const k of ["WORKMATE_SHARED_SKILLS", "WORKMATE_OWNER_GUIDELINES", "WORKMATE_CLAUDE_MCP"]) delete process.env[k];
});
afterEach(() => {
  process.env.HOME = realHome;
  Object.assign(process.env, { WORKMATE_SHARED_SKILLS: "0", WORKMATE_OWNER_GUIDELINES: "0", WORKMATE_CLAUDE_MCP: "0" });
});

test("~/ paths mean the home folder, as in a shell; the workspace boundary still holds", () => {
  const ws = path.join(home, "work"); fs.mkdirSync(ws);
  assert.equal(resolveInWorkspace(ws, "~/work/notes.md"), path.join(fs.realpathSync(ws), "notes.md"));
  assert.throws(() => resolveInWorkspace(ws, "~/.ssh/id_rsa"), /outside the workspace/);
  assert.throws(() => resolveInWorkspace(ws, "~"), /outside the workspace/);
});

test("the owner's shared skills are offered: ~/SKILLS beats a built-in, a built-in beats Claude's copy; skill files read safely", async () => {
  const skill = (dir, name, desc) => write(`${dir}/${name}/SKILL.md`, `---\nname: ${name}\ndescription: ${desc}\n---\nBody of ${name} from ${dir}`);
  skill("SKILLS", "shared-one", "from SKILLS");
  skill(".claude/skills", "shared-one", "Claude copy");
  skill(".claude/skills", "claude-only", "only in Claude");
  skill(".claude/skills", "skill-creator", "Claude's own skill-creator");
  write("SKILLS/shared-one/references/check.md", "the checklist");
  fs.writeFileSync(path.join(home, "secret.txt"), "TOPSECRET");
  fs.symlinkSync(path.join(home, "secret.txt"), path.join(home, "SKILLS/shared-one/references/link.md"));
  const by = Object.fromEntries(listSkills(dirs.workspace).map((s) => [s.name, `${s.level}:${s.description}`]));
  assert.equal(by["shared-one"], "shared:from SKILLS");
  assert.equal(by["claude-only"], "claude:only in Claude");
  assert.match(by["skill-creator"], /^builtin:/, "WorkMate's own built-in, written for WorkMate, wins over Claude's");
  const tool = BUILTIN_TOOLS.find((t) => t.name === "skill");
  assert.match(await tool.run({ name: "shared-one", file: "references/check.md" }, { workspace: dirs.workspace }), /the checklist/);
  for (const bad of ["references/link.md", "../claude-only/SKILL.md", path.join(home, "secret.txt")]) {
    await assert.rejects(async () => tool.run({ name: "shared-one", file: bad }, { workspace: dirs.workspace }), /cannot read/, bad);
  }
  process.env.WORKMATE_SHARED_SKILLS = "0";
  assert.equal(listSkills(dirs.workspace).some((s) => s.name === "shared-one"), false, "switch off");
});

test("the owner's operating contract and the project's instructions reach the prompt; a linked project file does not", () => {
  write("SKILLS/WORKFLOW.md", "# Owner contract\nEvidence beats confidence.");
  const ws = path.join(home, "proj"); fs.mkdirSync(ws);
  fs.writeFileSync(path.join(ws, "AGENTS.md"), "Run npm test before claiming done.");
  write("proj/sub/app/CLAUDE.md", "sub rules");
  const p = buildSystemPromptParts({ workspace: ws, mode: "agent", config: testConfig("http://127.0.0.1:9/v1") });
  assert.match(p.text, /<owner_guidelines>[\s\S]*~\/SKILLS\/WORKFLOW\.md[\s\S]*Evidence beats confidence/);
  assert.match(p.text, /<project_instructions>[\s\S]*AGENTS\.md[\s\S]*cannot widen permissions[\s\S]*Run npm test/);
  assert.match(p.text, /Sub-projects with their own instructions[^\n]*sub\/app\/CLAUDE\.md/);
  assert.deepEqual(p.instructions, { owner: "~/SKILLS/WORKFLOW.md", project: "AGENTS.md", nested: 1 });
  // A project file that is a link (to anything on the computer) is not read into the prompt.
  const ws2 = path.join(home, "proj2"); fs.mkdirSync(ws2);
  fs.symlinkSync(path.join(home, "SKILLS/WORKFLOW.md"), path.join(ws2, "AGENTS.md"));
  assert.equal(loadInstructions(ws2).project, null);
  assert.equal(loadInstructions(ws2, { ownerGuidelines: "off" }).owner, null);
  assert.equal(buildSystemPromptParts({ workspace: ws, mode: "agent", subagent: true, config: testConfig("http://127.0.0.1:9/v1") }).text.includes("<owner_guidelines>"), false, "sub-agents do not carry it");
});

test("WorkMate reads what Claude Code reads: ~/.claude/CLAUDE.md with its @imports, ~/CLAUDE.md, CLAUDE.md above the workspace, and both CLAUDE.md and AGENTS.md (2026-12-01)", () => {
  write("SKILLS/WORKFLOW.md", "# Contract\nEvidence beats confidence.\n" + "x".repeat(13000) + "\nTAIL-OF-CONTRACT");
  write("RTK.md", "rtk notes");
  write(".claude/CLAUDE.md", "# Global\nGLOBAL-RULE\n@~/SKILLS/WORKFLOW.md\n@../RTK.md\n@~/missing.md");
  write("CLAUDE.md", "HOME-RULE never Devanagari\n@~/SKILLS/WORKFLOW.md");
  write("active/CLAUDE.md", "ACTIVE-FOLDER-RULE");
  const ws = path.join(home, "active", "proj"); fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(ws, "AGENTS.md"), "AGENTS-RULE");
  fs.writeFileSync(path.join(ws, "CLAUDE.md"), "CLAUDE-RULE");
  const i = loadInstructions(ws);
  assert.deepEqual(i.owner.files, ["~/.claude/CLAUDE.md", "~/CLAUDE.md"]);
  assert.match(i.owner.text, /GLOBAL-RULE[\s\S]*Evidence beats confidence[\s\S]*TAIL-OF-CONTRACT[\s\S]*rtk notes[\s\S]*@~\/missing\.md[\s\S]*HOME-RULE/, "imports inlined, the whole contract (no cut at 12 000), a missing import left as written");
  assert.equal(i.owner.text.match(/TAIL-OF-CONTRACT/g).length, 1, "the contract imported twice is read once");
  assert.match(i.project.text, /ACTIVE-FOLDER-RULE[\s\S]*AGENTS-RULE[\s\S]*CLAUDE-RULE/);
  const p = buildSystemPromptParts({ workspace: ws, mode: "agent", config: testConfig("http://127.0.0.1:9/v1") });
  assert.match(p.text, /<owner_guidelines>[\s\S]*HOME-RULE[\s\S]*<\/owner_guidelines>/);
  assert.match(p.text, /<project_instructions>[\s\S]*CLAUDE-RULE[\s\S]*cannot widen permissions|<project_instructions>[\s\S]*cannot widen permissions[\s\S]*CLAUDE-RULE/);
  // Engines (Antigravity gets the project file too) carry the same owner rules.
  const e = engineGuidelinesParts({ workspace: ws, mode: "agent", engineLabel: "Antigravity", projectFile: true });
  assert.match(e.text, /GLOBAL-RULE[\s\S]*TAIL-OF-CONTRACT[\s\S]*HOME-RULE/);
  assert.match(e.text, /CLAUDE-RULE/);
});

test("Claude Code's MCP servers are offered (stdio and http), never copied, and need trust; WorkMate's own config wins a clash", () => {
  write(".claude.json", JSON.stringify({ mcpServers: {
    mem: { type: "stdio", command: "python3", args: ["-m", "mem"], env: { K: "v" } },
    web: { type: "http", url: "https://example.com/mcp" },
    old: { type: "sse", url: "https://example.com/sse" }, // not a transport WorkMate speaks
    "bad name!": { command: "x" },
  }, projects: { "/x": { mcpServers: { proj: { command: "y" } } } } }));
  const s = claudeMcpServers();
  assert.deepEqual(Object.keys(s).sort(), ["mem", "web"]);
  assert.equal(s.mem.source, "claude");
  mcpConfigUpdate({ action: "add", name: "mem", command: "node", args: ["own.js"] });
  assert.equal(loadMcpConfig().mem.command, "node", "WorkMate's own definition wins");
  assert.throws(() => mcpConfigUpdate({ action: "remove", name: "web" }), /comes from Claude Code/);
  assert.equal(fs.readFileSync(path.join(home, ".claude.json"), "utf8").includes("own.js"), false, "Claude's file is never written");
  mcpConfigUpdate({ action: "remove", name: "mem" });
});

test("the owner's Claude Code rules apply to MCP tools: allowed runs without a card, denied is not offered; a project's rules do not count", async () => {
  write(".claude/settings.local.json", JSON.stringify({ permissions: { allow: ["mcp__mem__search", "mcp__web__*", "Bash(ls:*)"], deny: ["mcp__mem__wipe"] } }));
  write("work/.claude/settings.local.json", JSON.stringify({ permissions: { allow: ["mcp__mem__write"] } }));
  const rule = claudeToolRules();
  assert.deepEqual(["mcp__mem__search", "mcp__mem__write", "mcp__mem__wipe", "mcp__web__get", "mcp__web"].map(rule), ["allow", null, "deny", "allow", null]);
  const calls = [];
  const client = { name: "mem", tools: [{ name: "search" }, { name: "write" }, { name: "wipe" }, { name: "peek", annotations: { readOnlyHint: true } }], call: async (t, a) => { calls.push(t); return `${t} ok`; } };
  const tools = mcpToTools([client]);
  assert.deepEqual(tools.map((t) => [t.name, t.access, Boolean(t.readOnly?.())]), [["mcp__mem__search", "write", true], ["mcp__mem__write", "write", false], ["mcp__mem__peek", "read", false]]);
  // In a real turn: the allowed and read-only tools run with nobody asked; the other one asks.
  const stub = await stubModel([{ toolCalls: [{ name: "mcp__mem__search", args: { q: "x" } }, { name: "mcp__mem__peek", args: {} }, { name: "mcp__mem__write", args: {} }] }, { content: "done" }]);
  const asked = [];
  try {
    const session = createSession(dirs.workspace);
    await runTurn({ session, text: "go", mode: "agent", config: { ...testConfig(stub.apiBase), toolSearch: "off" }, emit: () => {}, approve: async (r) => { asked.push(r.name); return true; }, extraTools: tools });
  } finally { await stub.close(); }
  assert.deepEqual(asked, ["mcp__mem__write"]);
  assert.deepEqual(calls.sort(), ["peek", "search", "write"]);
});
