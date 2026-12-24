// The task list of an engine that changes it one item at a time (src/engine-tasks.js).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { engineTaskList, storedTasks } from "../src/engine-tasks.js";

const does = (l, id, name, args, output, ok = true) => { l.call({ id, name, args }); return l.result({ id, output, ok }); };

test("calls sent together get their numbers from their own replies, in any order", () => {
  const l = engineTaskList();
  l.call({ id: "a", name: "TaskCreate", args: { subject: "A" } }); l.call({ id: "b", name: "TaskCreate", args: { subject: "B" } });
  l.result({ id: "b", output: "Task #2 created successfully: B", ok: true });
  assert.deepEqual(l.result({ id: "a", output: "Task #1 created successfully: A", ok: true }).map((t) => t.id + t.content), ["1A", "2B"]);
  assert.equal(l.result({ id: "a", output: "Task #1 created successfully: A", ok: true }), null, "one reply counts once");
});
test("a new conversation starts a new list; a continued one goes on; items of another engine's list are dropped", () => {
  const old = [{ id: "1", content: "old", status: "completed" }, { content: "no number", status: "pending" }];
  assert.deepEqual(does(engineTaskList({ todos: old }), "x", "TaskCreate", { subject: "new" }, "Task #1 created successfully: new").map((t) => t.content), ["new"]);
  assert.deepEqual(does(engineTaskList({ todos: old, resumed: true }), "x", "TaskCreate", { subject: "new" }, "Task #2 created successfully: new").map((t) => t.content), ["old", "new"]);
});
test("TaskList puts the list right; other tools, unknown numbers and unknown replies change nothing", () => {
  const l = engineTaskList();
  assert.deepEqual(does(l, "l", "TaskList", {}, "#1 [completed] Buy milk\n#2 [in_progress] Read book\n\nSummary: 2 total"), [{ id: "1", content: "Buy milk", status: "completed" }, { id: "2", content: "Read book", status: "in_progress" }]);
  assert.equal(does(l, "r", "Read", { file_path: "x" }, "Task #3 created"), null);
  assert.equal(does(l, "u", "TaskUpdate", { taskId: "9", status: "completed" }, "Updated task #9 status"), null);
  assert.equal(does(l, "c", "TaskCreate", { subject: "x" }, "something else"), null);
});
test("the list WorkBuddy keeps on disk is read in number order; a broken file and a strange name are skipped", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "wm-tasks-"));
  try {
    const dir = path.join(home, "tasks", "conv-12345"); fs.mkdirSync(dir, { recursive: true });
    for (const [n, st] of [[10, "pending"], [2, "completed"]]) fs.writeFileSync(path.join(dir, `${n}.json`), JSON.stringify({ id: String(n), subject: `t${n}`, status: st }));
    fs.writeFileSync(path.join(dir, "3.json"), "{"); fs.writeFileSync(path.join(dir, "x.json"), "{}");
    assert.deepEqual(storedTasks(home, "conv-12345").map((t) => t.id), ["2", "10"]);
    assert.equal(storedTasks(home, "../conv-12345"), null);
    assert.equal(storedTasks(home, "not-there-1"), null);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
