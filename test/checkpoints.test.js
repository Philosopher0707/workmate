// Review and undo what a task changed: recorded before/after contents, diffs, undo with conflict checks.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tempDirs, stubModel, testConfig } from "./helpers.js";
import { startServer } from "../src/server.js";
import { diffOps, createRecorder, listChanges } from "../src/checkpoints.js";
import { userDir } from "../src/config.js";

const dirs = tempDirs();
after(() => dirs.cleanup());
const W = (f) => path.join(dirs.workspace, f);

async function withServer(script, fn) {
  const stub = await stubModel(script);
  const srv = await startServer({ workspace: dirs.workspace, config: testConfig(stub.apiBase), port: 0, scheduler: false, mcp: false, channels: false });
  const call = (p, init = {}) => fetch(new URL(p, srv.url), { ...init, headers: { "content-type": "application/json", "x-workmate-token": srv.token, ...(init.headers || {}) } });
  const runTask = async (text) => {
    const s = await (await call("/api/sessions", { method: "POST" })).json();
    const res = await call(`/api/sessions/${s.id}/messages`, { method: "POST", body: JSON.stringify({ text, mode: "agent" }) });
    const events = []; const dec = new TextDecoder(); let buf = "";
    for await (const c of res.body) { buf += dec.decode(c, { stream: true }); let i; while ((i = buf.indexOf("\n\n")) >= 0) { const e = JSON.parse(buf.slice(6, i)); buf = buf.slice(i + 2); events.push(e); if (e.type === "approval") await call("/api/approvals", { method: "POST", body: JSON.stringify({ pendingId: e.pendingId, value: true }) }); } }
    return { s, events };
  };
  try { return await fn({ call, runTask }); } finally { await srv.close(); await stub.close(); }
}

test("a task's file changes are listed with line counts and a diff, and the whole task can be undone", async () => {
  fs.writeFileSync(W("notes.md"), "one\ntwo\nthree\n");
  await withServer([
    { toolCalls: [{ name: "edit_file", args: { path: "notes.md", old_string: "two", new_string: "TWO\ntwo and a half" } }, { name: "write_file", args: { path: "new/report.md", content: "# Report\n" } }, { name: "bash", args: { command: "echo hi > side.txt" } }] },
    { content: "done" },
  ], async ({ call, runTask }) => {
    const { s, events } = await runTask("edit things");
    const ch = events.find((e) => e.type === "changes");
    assert.ok(ch, "the run ends with a changes event");
    assert.deepEqual(ch.files.map((f) => [f.path, f.status, f.added, f.removed]).sort(), [["new/report.md", "created", 1, 0], ["notes.md", "modified", 2, 1], ["side.txt", "created", 1, 0]].sort(), "a file a shell command made is found by comparing the workspace");
    assert.equal(ch.files.find((f) => f.path === "side.txt").tool, "command");
    assert.deepEqual(ch.commands, ["echo hi > side.txt"]);
    const { changes } = await (await call(`/api/sessions/${s.id}/changes`)).json();
    assert.equal(changes.length, 1);
    const { diff } = await (await call(`/api/sessions/${s.id}/changes/${ch.id}/diff?path=notes.md`)).json();
    assert.match(diff, /^--- a\/notes\.md\n\+\+\+ b\/notes\.md\n one\n-two\n\+TWO\n\+two and a half\n three/);
    const r = await (await call(`/api/sessions/${s.id}/changes/${ch.id}/undo`, { method: "POST", body: "{}" })).json();
    assert.deepEqual(r.restored.sort(), ["new/report.md", "notes.md", "side.txt"]);
    assert.equal(fs.readFileSync(W("notes.md"), "utf8"), "one\ntwo\nthree\n");
    assert.equal(fs.existsSync(W("new/report.md")), false, "a created file is removed again");
    assert.equal(fs.existsSync(W("side.txt")), false, "the shell-made file did not exist before the task, so undo removes it");
    const again = await (await call(`/api/sessions/${s.id}/changes/${ch.id}/undo`, { method: "POST", body: "{}" })).json();
    assert.deepEqual(again.restored, []);
    assert.equal((await (await call(`/api/sessions/${s.id}/changes`)).json()).changes[0].files.every((f) => f.undone), true);
  });
});

test("undo never overwrites a file changed after the task wrote it; one file can be undone alone", async () => {
  fs.writeFileSync(W("a.txt"), "a1\n");
  fs.writeFileSync(W("b.txt"), "b1\n");
  await withServer([
    { toolCalls: [{ name: "write_file", args: { path: "a.txt", content: "a2\n" } }, { name: "write_file", args: { path: "b.txt", content: "b2\n" } }] },
    { content: "done" },
  ], async ({ call, runTask }) => {
    const { s, events } = await runTask("rewrite");
    const ch = events.find((e) => e.type === "changes");
    fs.writeFileSync(W("a.txt"), "a3 edited by me\n"); // the user changes a.txt afterwards
    const r = await (await call(`/api/sessions/${s.id}/changes/${ch.id}/undo`, { method: "POST", body: "{}" })).json();
    assert.deepEqual(r.restored, ["b.txt"]);
    assert.equal(r.conflicts[0].path, "a.txt");
    assert.match(r.conflicts[0].reason, /changed since this task wrote it/);
    assert.equal(fs.readFileSync(W("a.txt"), "utf8"), "a3 edited by me\n", "the user's edit is kept");
    assert.equal(fs.readFileSync(W("b.txt"), "utf8"), "b1\n");
  });
});

test("a task that changes nothing records nothing; the diff helper is a real LCS", async () => {
  await withServer([{ content: "just talking" }], async ({ runTask }) => {
    const { events } = await runTask("hello");
    assert.equal(events.find((e) => e.type === "changes"), undefined);
  });
  const ops = diffOps(["a", "b", "c", "d"], ["a", "c", "d", "e"]).map((o) => o.t + o.line).join(",");
  assert.equal(ops, " a,-b, c, d,+e");
});

test("a run records the engine that did the work; a run with no engine has no engine key", () => {
  const sid = "engine-run";
  const file = path.join(userDir(), "checkpoints", `${sid}.json`);
  fs.writeFileSync(W("engine.txt"), "old\n");
  const withEngine = createRecorder({ sessionId: sid, workspace: dirs.workspace, prompt: "p", engine: "codex" });
  withEngine.before(W("engine.txt"));
  fs.writeFileSync(W("engine.txt"), "new\n");
  withEngine.after(W("engine.txt"), "write_file");
  withEngine.finish();
  const noEngine = createRecorder({ sessionId: sid, workspace: dirs.workspace, prompt: "p" });
  noEngine.before(W("engine.txt"));
  fs.writeFileSync(W("engine.txt"), "newer\n");
  noEngine.after(W("engine.txt"), "write_file");
  noEngine.finish();
  const [a, b] = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(a.engine, "codex", "the stored run names the engine");
  assert.equal(Object.hasOwn(b, "engine"), false, "a run with no engine has no engine key");
  assert.equal(listChanges(sid)[0].engine, "codex", "the listed summary carries the engine too");
  assert.equal(Object.hasOwn(listChanges(sid)[1], "engine"), false);
});
