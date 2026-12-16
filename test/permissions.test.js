// Permission modes (2026-11-15): the owner answered Allow to 50 of 50 "bash_unsandboxed" questions and asked for
// auto-edit / auto-approve. What each mode lets through, what always asks, and that automations are untouched.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tempDirs, stubModel, testConfig } from "./helpers.js";
import { autoAllows, approvalModeOf, effectOf, EFFECTS } from "../src/permissions.js";
import { createSession, getSession, updateSessionMeta } from "../src/sessions.js";
import { createApp } from "../src/app.js";

const dirs = tempDirs();
after(() => dirs.cleanup());

test("what each mode lets through without asking, decided on each real tool's declared effect; unknown fails closed", async () => {
  // The requests are built the way executeCall and the engine drivers build them: from the real tool definitions.
  const { BUILTIN_TOOLS } = await import("../src/tools.js");
  const { DEV_TOOLS } = await import("../src/devtools.js");
  const { browserTools } = await import("../src/browser.js");
  const { computerTools } = await import("../src/computer.js");
  const { engineEffect } = await import("../src/engines.js");
  const tools = new Map([...BUILTIN_TOOLS, ...DEV_TOOLS, ...browserTools({}), ...computerTools({})].map((t) => [t.name, t]));
  const r = (name, args = {}, extra = {}) => ({ name, args, effect: effectOf(tools.get(name), args), ...extra });
  const eng = (engine, tool, extra = {}) => ({ name: `${engine} · ${tool}`, args: {}, effect: engineEffect(engine, tool), ...extra });
  const outside = r("bash", { unsandboxed: true });
  for (const q of [r("write_file"), r("edit_file"), r("bash"), outside, r("web_fetch"), r("browser_click"), r("memory_write"), eng("claude", "Write"), eng("claude", "Bash")]) assert.equal(autoAllows("ask", q), false, `ask: ${q.name}`);
  for (const q of [r("write_file"), r("edit_file"), r("bash"), r("test_run"), r("eval_code"), eng("claude", "Write"), eng("claude", "Edit"), eng("copilot", "apply_patch")]) assert.equal(autoAllows("auto_edit", q), true, `auto_edit: ${q.name} (${q.effect})`);
  for (const q of [outside, r("web_fetch"), r("browser_click"), r("memory_write"), r("git", { action: "commit" }), eng("claude", "Bash"), eng("claude", "mcp__github__create_issue")]) assert.equal(autoAllows("auto_edit", q), false, `auto_edit asks: ${q.name} (${q.effect})`);
  for (const q of [r("write_file"), r("bash"), outside, r("web_fetch"), r("browser_click"), r("memory_write"), eng("claude", "Bash")]) assert.equal(autoAllows("auto", q), true, `auto: ${q.name}`);
  for (const n of ["image_gen", "skill_install", "skill_manage", "mcp_config", "automation_update"]) {
    assert.equal(autoAllows("auto", r(n)), false, `always asks: ${n}`);
    assert.equal(autoAllows("auto_edit", r(n)), false);
  }
  // Controlling the Mac: Auto-approve ("Allow everything in this task") covers it (owner, 2026-12-16); Auto-edit and Ask do not.
  for (const n of ["computer_click", "computer_type", "computer_screenshot", "computer_drag"]) {
    assert.equal(autoAllows("auto", r(n)), true, `auto allows: ${n}`);
    assert.equal(autoAllows("auto_edit", r(n)), false, `auto_edit asks: ${n}`);
    assert.equal(autoAllows("ask", r(n)), false);
  }
  // Fail closed: a request with no effect, or an engine tool nobody classified, is asked in every mode.
  assert.equal(autoAllows("auto", { name: "write_file", args: {} }), false, "a name alone no longer decides");
  assert.equal(autoAllows("auto", eng("claude", "SomethingNew")), false);
  assert.equal(autoAllows("auto", r("bash", {}, { effect: "made_up" })), false);
  const tainted = { note: "Web content was read earlier in this run." };
  assert.equal(autoAllows("auto", r("bash", {}, tainted)), false, "a shell command after reading the web asks");
  assert.equal(autoAllows("auto_edit", r("bash", {}, tainted)), false);
  assert.equal(autoAllows("auto", eng("claude", "Bash", tainted)), false);
  assert.equal(autoAllows("full", r("write_file")), false);
  assert.equal(approvalModeOf({ approvalMode: "auto" }, { approvalMode: "ask" }), "auto", "the task's choice beats the default");
});

test("every gated tool declares a known effect (a new tool cannot slip through unclassified)", async () => {
  const { BUILTIN_TOOLS } = await import("../src/tools.js");
  const { DEV_TOOLS } = await import("../src/devtools.js");
  const { browserTools } = await import("../src/browser.js");
  const { computerTools } = await import("../src/computer.js");
  for (const t of [...BUILTIN_TOOLS, ...DEV_TOOLS, ...browserTools({}), ...computerTools({})]) {
    if (t.access !== "write" && !t.needsApproval) continue; // never gated
    assert.ok(EFFECTS[effectOf(t, {})], `${t.name} has no known effect`);
  }
});

// A model that writes a file, then runs a command outside the sandbox, then answers.
const script = (body, n) => [
  { toolCalls: [{ name: "write_file", args: { path: "out.txt", content: "hi" } }] },
  { toolCalls: [{ name: "bash", args: { command: "echo outside > outside.txt", unsandboxed: true } }] },
  { content: "done" },
][Math.min(n, 2)];

async function run(mode, { attended = true } = {}) {
  const stub = await stubModel(script);
  try {
    const app = createApp({ workspace: dirs.workspace, config: { ...testConfig(stub.apiBase), bashSandbox: "off" } });
    const s = createSession(dirs.workspace);
    if (mode) updateSessionMeta(s.id, { approvalMode: mode });
    const session = getSession(s.id);
    const asked = [];
    const events = [];
    const approve = async (req) => { asked.push(req.name); return true; };
    const outcome = await app.runTurn({ session, text: "go", mode: "agent", emit: (e) => events.push(e), approve, ...(attended ? { ask: async () => "" } : {}) });
    return { outcome, asked, events, session };
  } finally { await stub.close(); }
}

test("Ask asks for both; Auto-edit asks only outside the sandbox; Auto-approve asks for neither, and the rows say so", async () => {
  const ask = await run(null);
  assert.deepEqual(ask.asked, ["write_file", "bash_unsandboxed"]);
  const edit = await run("auto_edit");
  assert.deepEqual(edit.asked, ["bash_unsandboxed"]);
  assert.deepEqual(edit.events.filter((e) => e.type === "tool_result").map((e) => e.gate), ["auto", "you"]);
  const auto = await run("auto");
  assert.equal(auto.outcome, "completed");
  assert.deepEqual(auto.asked, []);
  assert.deepEqual(auto.events.filter((e) => e.type === "tool_result").map((e) => [e.name, e.ok, e.gate]), [["write_file", true, "auto"], ["bash", true, "auto"]]);
  const journal = auto.session.activity.filter((x) => x.k === "approval");
  assert.deepEqual(journal.map((x) => [x.name, x.by, x.mode, x.answer]), [["write_file", "auto", "auto", "allowed"], ["bash_unsandboxed", "auto", "auto", "allowed"]], "the record shows the mode answered, not the person");
  assert.ok(fs.existsSync(path.join(dirs.workspace, "outside.txt")));
});

test("an automation (nobody present) ignores the mode: its own permission list still decides", async () => {
  const r = await run("auto", { attended: false });
  assert.deepEqual(r.asked, ["write_file", "bash_unsandboxed"], "the automation's approver was asked for each");
  assert.ok(!r.events.some((e) => e.gate === "auto"));
});

test("engines follow the same mode: a per-run question passes on Auto-edit only for a sandboxed engine", () => {
  const runReq = (label, sandboxed) => ({ name: `${label} · run`, effect: "engine_run", sandboxed, args: { may: "run commands and edit files", sandboxed } });
  assert.equal(autoAllows("ask", runReq("Codex", true)), false);
  assert.equal(autoAllows("auto_edit", runReq("Codex", true)), true, "Codex's own sandbox holds it to the folder");
  assert.equal(autoAllows("auto_edit", runReq("WorkBuddy (CodeBuddy)", false)), false, "acts as your user: asks");
  assert.equal(autoAllows("auto", runReq("WorkBuddy (CodeBuddy)", false)), true);
});

test("the old engine-only 'full' setting carries over as Auto-approve; an explicit mode wins", async () => {
  const { loadConfig } = await import("../src/config.js");
  const keep = { a: process.env.WORKMATE_ENGINE_APPROVAL, m: process.env.WORKMATE_APPROVAL_MODE };
  try {
    process.env.WORKMATE_ENGINE_APPROVAL = "full"; delete process.env.WORKMATE_APPROVAL_MODE;
    assert.equal(loadConfig().approvalMode, "auto");
    process.env.WORKMATE_APPROVAL_MODE = "auto_edit";
    assert.equal(loadConfig().approvalMode, "auto_edit");
    process.env.WORKMATE_ENGINE_APPROVAL = "edits"; delete process.env.WORKMATE_APPROVAL_MODE;
    assert.equal(loadConfig().approvalMode, "ask");
  } finally {
    for (const [k, v] of [["WORKMATE_ENGINE_APPROVAL", keep.a], ["WORKMATE_APPROVAL_MODE", keep.m]]) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});

test("through the app: a Codex task on Auto-edit starts with folder write access without asking; on Ask it asks", async () => {
  const { fileURLToPath } = await import("node:url");
  const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
  const app = createApp({ workspace: dirs.workspace, config: { ...testConfig("http://127.0.0.1:9/v1"), codexBin: path.join(FIX, "fake-codex.cjs") } });
  const go = async (mode) => {
    const s = Object.assign(createSession(dirs.workspace), { engine: "codex", ...(mode ? { approvalMode: mode } : {}) });
    const asked = [];
    await app.runTurn({ session: s, text: "do it", mode: "agent", emit: () => {}, approve: async (r) => { asked.push(r.name); return true; }, ask: async () => "" });
    const args = JSON.parse(fs.readFileSync(path.join(dirs.workspace, "fake-codex-call.json"), "utf8")).args;
    return { asked, write: args.includes('sandbox_mode="workspace-write"'), journal: s.activity.filter((x) => x.k === "approval").map((x) => x.by) };
  };
  assert.deepEqual(await go("auto_edit"), { asked: [], write: true, journal: ["auto"] });
  assert.deepEqual(await go(null), { asked: ["Codex · run"], write: true, journal: ["you"] });
});
