// Permission modes (2026-11-15): the owner answered Allow to 50 of 50 "bash_unsandboxed" questions and asked for
// auto-edit / auto-approve. What each mode lets through, what always asks, and that automations are untouched.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tempDirs, stubModel, testConfig } from "./helpers.js";
import { autoAllows, approvalModeOf } from "../src/permissions.js";
import { createSession, getSession, updateSessionMeta } from "../src/sessions.js";
import { createApp } from "../src/app.js";

const dirs = tempDirs();
after(() => dirs.cleanup());

test("what each mode lets through without asking; unknown modes and requests fail closed", () => {
  const r = (name, extra = {}) => ({ name, args: {}, ...extra });
  for (const n of ["write_file", "edit_file", "bash", "bash_unsandboxed", "web_fetch", "browser_click", "memory_write", "Claude Code · Write", "Claude Code · Bash"]) assert.equal(autoAllows("ask", r(n)), false, `ask: ${n}`);
  for (const n of ["write_file", "edit_file", "bash", "Claude Code · Write", "Claude Code · Edit", "Codex · apply_patch"]) assert.equal(autoAllows("auto_edit", r(n)), true, `auto_edit: ${n}`);
  for (const n of ["bash_unsandboxed", "web_fetch", "browser_click", "memory_write", "Claude Code · Bash"]) assert.equal(autoAllows("auto_edit", r(n)), false, `auto_edit asks: ${n}`);
  for (const n of ["write_file", "bash", "bash_unsandboxed", "web_fetch", "browser_click", "memory_write", "Claude Code · Bash"]) assert.equal(autoAllows("auto", r(n)), true, `auto: ${n}`);
  for (const n of ["computer_click", "computer_type", "image_gen", "skill_install", "skill_manage", "mcp_config", "automation_update"]) {
    assert.equal(autoAllows("auto", r(n)), false, `always asks: ${n}`);
    assert.equal(autoAllows("auto_edit", r(n)), false);
  }
  const tainted = { note: "Web content was read earlier in this run." };
  assert.equal(autoAllows("auto", r("bash", tainted)), false, "a shell command after reading the web asks");
  assert.equal(autoAllows("auto_edit", r("bash", tainted)), false);
  assert.equal(autoAllows("auto", r("Claude Code · Bash", tainted)), false);
  assert.equal(autoAllows("full", r("write_file")), false);
  assert.equal(approvalModeOf({ approvalMode: "auto" }, { approvalMode: "ask" }), "auto", "the task's choice beats the default");
  assert.equal(approvalModeOf({}, { approvalMode: "auto_edit" }), "auto_edit");
  assert.equal(approvalModeOf({ approvalMode: "yolo" }, {}), "ask");
  assert.throws(() => updateSessionMeta(createSession(dirs.workspace).id, { approvalMode: "yolo" }), /approvalMode must be/);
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
  const runReq = (label, sandboxed) => ({ name: `${label} · run`, args: { may: "run commands and edit files", sandboxed } });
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
