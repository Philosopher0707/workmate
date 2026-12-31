import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "workmate-compact-eng-"));
process.env.WORKMATE_HOME = tmpHome;

const { compactEngineSession, compactCodexThread } = await import("../src/engines.js");
const { parseCommand, runCommand } = await import("../src/commands.js");

test("compactEngineSession returns empty when session has no history or active engine session", async () => {
  const session = { id: "s-empty", engine: "antigravity", messages: [], engineSession: null };
  const r = await compactEngineSession({ engine: "antigravity", session });
  assert.equal(r.ok, false);
  assert.equal(r.empty, true);
});

test("compactEngineSession triggers native Codex compaction via thread/compact/start", async () => {
  let called = null;
  const session = {
    id: "s-codex",
    engine: "codex",
    workspace: tmpHome,
    messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }],
    engineSession: { engine: "codex", account: null, id: "thread-123", upto: 0 },
  };
  const r = await compactEngineSession({
    engine: "codex",
    session,
    compactCodex: async (opts) => {
      called = opts;
      return { ok: true };
    },
  });
  assert.equal(r.ok, true);
  assert.equal(r.mode, "native");
  assert.equal(called.sessionId, "thread-123");
  assert.equal(session.engineSession.upto, 2);
});

test("compactCodexThread speaks JSON-RPC initialize -> thread/resume -> thread/compact/start", async () => {
  const fakeScript = path.join(tmpHome, "fake-codex.mjs");
  fs.writeFileSync(fakeScript, `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id === 1 && msg.method === "initialize") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }));
  } else if (msg.id === 2 && msg.method === "thread/resume") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { threadId: msg.params.threadId } }));
  } else if (msg.id === 3 && msg.method === "thread/compact/start") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: 3, result: {} }));
    console.log(JSON.stringify({ jsonrpc: "2.0", method: "thread/compacted", params: { threadId: msg.params.threadId } }));
  }
});
`);
  const res = await compactCodexThread({
    run: { cmd: process.execPath, prefix: [fakeScript], env: {} },
    sessionId: "thread-rpc-1",
    cwd: tmpHome,
    timeoutMs: 10000,
  });
  assert.equal(res.ok, true);
});

for (const eng of ["claude", "workbuddy"]) {
  test(`compactEngineSession triggers native /compact in plan mode for ${eng}`, async () => {
    let seen = null;
    const session = {
      id: `s-${eng}`,
      engine: eng,
      workspace: tmpHome,
      messages: [{ role: "user", content: "audit repo" }, { role: "assistant", content: "done" }],
      engineSession: { engine: eng, account: null, id: `${eng}-sess-1`, upto: 1 },
    };
    const r = await compactEngineSession({
      engine: eng,
      session,
      instructions: "keep file paths",
      runTurn: async (opts) => {
        seen = opts;
        opts.session.engineSession = { engine: eng, account: null, id: `${eng}-sess-1`, upto: 2 };
        return "completed";
      },
    });
    assert.equal(r.ok, true);
    assert.equal(r.mode, "native");
    assert.equal(seen.mode, "plan");
    assert.equal(seen.text, "/compact keep file paths");
    assert.equal(session.engineSession.id, `${eng}-sess-1`);
    assert.equal(session.engineSession.upto, 2);
  });
}

for (const eng of ["antigravity", "copilot", "opencode"]) {
  test(`compactEngineSession runs structured checkpoint compaction and resets session for ${eng}`, async () => {
    let seen = null;
    const session = {
      id: `s-${eng}`,
      engine: eng,
      workspace: tmpHome,
      messages: [
        { role: "user", content: "update CLAUDE.md and AGENTS.md ".repeat(40) },
        { role: "assistant", content: "Updated both files and verified tests. ".repeat(40) },
      ],
      engineSession: { engine: eng, account: null, id: `${eng}-sess-9`, upto: 2 },
    };
    const r = await compactEngineSession({
      engine: eng,
      session,
      instructions: "keep exact paths",
      runTurn: async (opts) => {
        seen = opts;
        opts.emit({ type: "text", delta: "1. GOAL: Update CLAUDE.md & AGENTS.md\n2. DONE: Edited both." });
        return "completed";
      },
    });
    assert.equal(r.ok, true);
    assert.equal(r.mode, "structured");
    assert.equal(seen.mode, "plan");
    assert.match(seen.text, /GOAL/);
    assert.match(seen.text, /keep exact paths/);
    assert.equal(session.engineSession, null);
    assert.equal(session.messages[0].compacted, true);
    assert.match(session.messages[0].content, /Update CLAUDE\.md/);
    assert.equal(session.compactions.length, 1);
  });
}

test("runCommand(/compact) routes external engines to compactEngineSession instead of failing when chat is null", async () => {
  const session = {
    id: "s-cmd",
    engine: "antigravity",
    workspace: tmpHome,
    messages: [],
    engineSession: null,
  };
  const emitted = [];
  const cmd = parseCommand("/compact");
  const r = await runCommand(cmd, {
    session,
    config: {},
    emit: (e) => emitted.push(e),
    chat: null,
    persist: () => {},
  });
  assert.equal(r.done, true);
  assert.equal(r.outcome, "completed");
  assert.match(emitted.find((e) => e.type === "text")?.delta || "", /Nothing to compact yet/i);
});
