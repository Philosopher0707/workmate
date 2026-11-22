// Work that outlives its turn (knowledge/subagent-window-design.md D2): sub-agents started in the background by
// WorkMate's own task tool or by an engine (OpenCode's background sub-agents, Claude Code's background agents). The
// one authority for which tasks have such work, how to stop it, and where its events, records and reports go
// (the daemon sets the sink: events to open pages, records into the task, reports back to the main agent).
const active = new Map(); // task id -> Set of entries { label, stop(why), subs: Map(sub id -> stop()) }
let sink = { event: () => {}, keep: () => {}, report: () => {} };

/** { event(taskId, ev), keep(taskId, record), report(taskId, { text, label, mode }) }; unset parts stay as they were. */
export function setBackgroundSink(s) { sink = { ...sink, ...s }; }
export const bgEvent = (taskId, ev) => sink.event(taskId, ev);
export const bgKeep = (taskId, record) => sink.keep(taskId, record);
export const bgReport = (taskId, report) => sink.report(taskId, report);

/** Register background work for a task; returns a function that unregisters it. */
export function registerBackground(taskId, entry) {
  const set = active.get(taskId) || new Set();
  const e = { subs: new Map(), ...entry };
  set.add(e);
  active.set(taskId, set);
  return () => { set.delete(e); if (!set.size && active.get(taskId) === set) active.delete(taskId); };
}

/** Tasks with sub-agents still working after their turn. */
export const backgroundTasks = () => [...active.keys()];
export const hasBackground = (taskId) => active.has(taskId);

/** Stop one background sub-agent by its card id; false when no such one runs. */
export function stopBackgroundSub(taskId, sub) {
  for (const e of active.get(taskId) || []) { const stop = e.subs.get(sub); if (stop) { stop(); return true; } }
  return false;
}

export function stopBackground(taskId, why = "stopped") {
  const set = active.get(taskId);
  if (!set) return false;
  for (const e of [...set]) e.stop(why);
  return true;
}

export function stopAllBackground(why = "quit") { for (const id of [...active.keys()]) stopBackground(id, why); }
