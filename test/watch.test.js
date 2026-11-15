// The workspace comparison (watch.js): files a turn changed by any means are found against the state at its start,
// with exact old content in git and an honest "unknown" elsewhere.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { tempDirs } from "./helpers.js";
import { createRecorder, fileDiff, undoChanges } from "../src/checkpoints.js";
import { takeBaseline, settleChanges } from "../src/watch.js";

const dirs = tempDirs();
after(() => dirs.cleanup());
let n = 0;
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
const folder = (files, { git = false } = {}) => {
  const ws = path.join(dirs.workspace, `w${n++}`);
  fs.mkdirSync(ws, { recursive: true });
  for (const [f, body] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(ws, f)), { recursive: true }); fs.writeFileSync(path.join(ws, f), body); }
  const g = (...a) => assert.equal(spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: ws, env }).status, 0, a.join(" "));
  if (git) { g("init", "-q"); g("add", "-A"); g("commit", "-qm", "base"); }
  return { ws, g, W: (f) => path.join(ws, f) };
};
// One turn: baseline, the change (a stand-in for any tool or command), comparison, finish.
const turn = async (ws, change, limits) => {
  const sessionId = `s${n++}`;
  const rec = createRecorder({ sessionId, workspace: ws });
  const base = await takeBaseline(ws, { limits });
  await change();
  const c = rec.finish(await settleChanges(rec, base, "command"));
  return { sessionId, c, rows: (c?.files || []).map((f) => [f.path, f.status, f.unknown ? "unknown" : `+${f.added} -${f.removed}`]).sort() };
};

test("git: edits, a new file, a deletion and an untracked file's edit are found with exact old content, and undone", async () => {
  const { ws, W } = folder({ "a.txt": "a1\na2\n", "gone.txt": "bye\n" }, { git: true });
  fs.writeFileSync(W("draft.txt"), "d1\n"); // untracked before the turn: copied at the start
  const { sessionId, c, rows } = await turn(ws, () => {
    fs.writeFileSync(W("a.txt"), "a1\nA2\n"); fs.mkdirSync(W("new")); fs.writeFileSync(W("new/n.txt"), "n\n".repeat(3)); fs.rmSync(W("gone.txt")); fs.appendFileSync(W("draft.txt"), "d2\n");
  });
  assert.deepEqual(rows, [["a.txt", "modified", "+1 -1"], ["draft.txt", "modified", "+1 -0"], ["gone.txt", "deleted", "+0 -1"], ["new/n.txt", "created", "+3 -0"]]);
  assert.equal(c.watched, true);
  assert.match(fileDiff(sessionId, c.id, "a.txt"), /-a2\n\+A2/);
  const r = undoChanges(sessionId, c.id);
  assert.deepEqual(r.restored.sort(), ["a.txt", "draft.txt", "gone.txt", "new/n.txt"]);
  assert.equal(fs.readFileSync(W("gone.txt"), "utf8"), "bye\n");
  assert.equal(fs.readFileSync(W("draft.txt"), "utf8"), "d1\n");
  assert.equal(fs.existsSync(W("new/n.txt")), false);
});

test("git: a commit made during the turn does not hide what it changed; an untouched dirty file is not listed", async () => {
  const { ws, g, W } = folder({ "a.txt": "a1\n", "b.txt": "b1\n" }, { git: true });
  fs.writeFileSync(W("b.txt"), "b-dirty\n"); // dirty before, not touched by the turn
  const { rows } = await turn(ws, () => { fs.writeFileSync(W("a.txt"), "a2\n"); g("commit", "-qm", "agent commit", "--", "a.txt"); });
  assert.deepEqual(rows, [["a.txt", "modified", "+1 -1"]]);
});

test("no git: a new file is exact; a changed file's earlier content is unknown: listed, no diff, no undo", async () => {
  const { ws, W } = folder({ "old.txt": "o1\n" });
  const { sessionId, c, rows } = await turn(ws, () => { fs.writeFileSync(W("made.txt"), "m\n"); fs.writeFileSync(W("old.txt"), "o1\no2\n"); });
  assert.deepEqual(rows, [["made.txt", "created", "+1 -0"], ["old.txt", "modified", "unknown"]]);
  assert.match(fileDiff(sessionId, c.id, "old.txt"), /not known/);
  const r = undoChanges(sessionId, c.id);
  assert.deepEqual(r.restored, ["made.txt"]);
  assert.match(r.conflicts.find((x) => x.path === "old.txt").reason, /not known/);
  assert.equal(fs.readFileSync(W("old.txt"), "utf8"), "o1\no2\n", "left as it is");
});

test("a tool's own record keeps its old content where the comparison cannot know it", async () => {
  const { ws, W } = folder({ "old.txt": "o1\n" });
  const sessionId = `s${n++}`;
  const rec = createRecorder({ sessionId, workspace: ws });
  const base = await takeBaseline(ws);
  rec.before(W("old.txt")); fs.writeFileSync(W("old.txt"), "o2\n"); rec.after(W("old.txt"), "write_file"); // as WorkMate's own tools record
  const c = rec.finish(await settleChanges(rec, base, "command"));
  assert.deepEqual(c.files.map((f) => [f.path, f.tool, f.unknown ?? false, f.added, f.removed]), [["old.txt", "write_file", false, 1, 1]]);
});

test("a workspace too large to list is said, not silently skipped; tool records still count", async () => {
  const { ws, W } = folder({ "1.txt": "1", "2.txt": "2", "3.txt": "3", "4.txt": "4" });
  const { c, rows } = await turn(ws, () => fs.writeFileSync(W("5.txt"), "5\n"), { files: 2 });
  assert.equal(c, null, "nothing recorded by a tool and nothing compared: no change set");
  const sessionId = `s${n++}`;
  const rec = createRecorder({ sessionId, workspace: ws });
  const base = await takeBaseline(ws, { limits: { files: 2 } });
  assert.equal(base.mode, "none");
  rec.before(W("6.txt")); fs.writeFileSync(W("6.txt"), "6\n"); rec.after(W("6.txt"), "write_file");
  const c2 = rec.finish(await settleChanges(rec, base, "command"));
  assert.equal(c2.watched, false);
  assert.match(c2.unwatched, /more than 2 files/);
  assert.deepEqual(c2.files.map((f) => f.path), ["6.txt"]);
});
