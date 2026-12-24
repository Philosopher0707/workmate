// The task list of an engine that changes it one item at a time (WorkBuddy, Claude Code: TaskCreate, TaskUpdate,
// TaskList), kept as WorkMate's todos: [{ id, content, status }]. The number of a new task is only in the reply
// ("Task #1 created successfully: ..."), so a call counts when its result has come, and a refused one never does.
import fs from "node:fs";
import path from "node:path";

const MAX = 100;
const NAMES = new Set(["taskcreate", "taskupdate", "tasklist"]);
const STATUS = new Set(["pending", "in_progress", "completed"]);
const words = (x) => String(x ?? "").trim().slice(0, 500);

/** What WorkBuddy itself holds for a conversation (<its folder>/tasks/<conversation>/<n>.json), or null. */
export function storedTasks(folder, conversation) {
  if (!folder || !/^[\w-]{8,80}$/.test(String(conversation || ""))) return null;
  const dir = path.join(folder, "tasks", conversation);
  let names;
  try { names = fs.readdirSync(dir).filter((f) => /^\d+\.json$/.test(f)); } catch { return null; }
  const list = [];
  for (const f of names.sort((a, b) => parseInt(a, 10) - parseInt(b, 10)).slice(0, MAX)) {
    try {
      const t = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
      if (words(t.subject) && STATUS.has(t.status)) list.push({ id: String(t.id ?? parseInt(f, 10)), content: words(t.subject), status: t.status });
    } catch { /* being written, or not a task */ }
  }
  return list.length ? list : null;
}

/** One turn's tracker. `todos`: the list so far; `resumed`: the engine continues its conversation (its numbers go on).
 * call(ev) takes each tool_call; result(ev) returns the whole new list when that call changed it, else null. */
export function engineTaskList({ todos = [], resumed = false } = {}) {
  let list = resumed && Array.isArray(todos) ? todos.filter((t) => t?.id !== undefined) : []; // another list's items have no number
  const open = new Map();
  return {
    call(ev) { if (NAMES.has(String(ev.name || "").toLowerCase())) open.set(ev.id, { kind: ev.name.toLowerCase(), args: ev.args || {} }); },
    result(ev) {
      const c = open.get(ev.id);
      if (!c) return null;
      open.delete(ev.id);
      const said = String(ev.output || "");
      if (ev.ok === false) return null;
      if (c.kind === "taskcreate") {
        const id = /Task #(\d+) created/i.exec(said)?.[1], content = words(c.args.subject ?? c.args.description);
        if (!id || !content) return null;
        list = [...list.filter((t) => t.id !== id), { id, content, status: "pending" }].sort((a, b) => a.id - b.id).slice(-MAX);
      } else if (c.kind === "taskupdate") {
        const id = String(c.args.taskId ?? "").replace(/^#/, ""), at = list.findIndex((t) => t.id === id);
        if (at < 0 || !/updated task|deleted/i.test(said)) return null;
        if (c.args.status === "deleted") list = list.filter((t) => t.id !== id);
        else list = list.map((t, i) => (i !== at ? t : { ...t, content: words(c.args.subject) || t.content, status: STATUS.has(c.args.status) ? c.args.status : t.status }));
      } else {
        const all = [...said.matchAll(/^#(\d+) \[(pending|in_progress|completed)\] (.+)$/gm)].map((m) => ({ id: m[1], content: words(m[3]), status: m[2] }));
        if (!all.length) return null;
        list = all.slice(-MAX);
      }
      return list;
    },
  };
}
