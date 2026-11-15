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
