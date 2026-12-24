// The task's journal: what happened in each run, kept with the task so the page can show it again after a reload,
// a restart or days later. Messages hold the conversation; the journal holds everything around it: each model call
// (what it carried, what it cost), each tool step (who let it run, how long, sandbox), sub-agents, notices, errors,
// WorkMate's own automatic decisions (model switch, compaction, injection warning, claim check) and how the run ended.
// One recorder wraps the emit of every run (app.runTurn), whatever started it: the window, a channel, an automation.

export const JOURNAL_MAX = 3000; // entries per task; past it the oldest tenth goes and the count is kept
const ARG_CHARS = 300;

/** One line that says what a tool call does, for the journal and the page (never the full content). */
export function argSummary(name, args = {}) {
  const a = args && typeof args === "object" ? args : {};
  const pick = a.command ?? a.cmd ?? a.CommandLine ?? a.path ?? a.Path ?? a.file_path ?? a.filePath ?? a.notebook_path ?? a.url ?? a.query ?? a.pattern ?? a.name ?? a.subject ?? a.description;
  if (pick !== undefined) return String(pick).slice(0, ARG_CHARS);
  if (name === "task" && Array.isArray(a.tasks)) return a.tasks.map((t) => t?.description).filter(Boolean).join("; ").slice(0, ARG_CHARS);
  const s = JSON.stringify(a);
  return s === "{}" ? "" : s.slice(0, ARG_CHARS);
}

/**
 * Wrap a run's emit so its events are also kept in session.activity. Returns { emit, end } where end(outcome) is
 * for runs that finish without a "done" event (an exception). `m` is the index of the message the run starts with.
 */
export function journalRecorder(session, emit = () => {}, { m = session.messages?.length || 0, mode, engine, now = () => new Date() } = {}) {
  const started = now().getTime();
  const list = (session.activity ||= []);
  const byTool = new Map(); // call id -> entry
  const bySub = new Map(); // sub id -> entry
  const totals = { turns: 0, input: 0, output: 0, cost: null, tools: 0 };
  let lastTurn = null;
  let ended = false;
  const add = (e) => {
    const entry = { at: now().toISOString(), m, ...e };
    list.push(entry);
    if (list.length > JOURNAL_MAX) {
      const drop = Math.ceil(JOURNAL_MAX / 10);
      list.splice(0, drop);
      session.activityDropped = (session.activityDropped || 0) + drop;
    }
    return entry;
  };
  add({ k: "run", mode, engine: engine || session.engine || "workmate" });

  const record = (e) => {
    switch (e.type) {
      case "turn": totals.turns++; lastTurn = add({ k: "turn", n: e.n, max: e.max, model: e.model, ...(e.last ? { last: true } : {}) }); break;
      case "context":
        if (lastTurn) lastTurn.ctx = { chars: e.chars, budget: e.budget, messages: e.messages, omitted: e.omitted, imagesDropped: e.imagesDropped, tools: e.tools?.length, deferred: e.deferred?.length, memory: (e.memory || []).map((x) => `${x.scope}:${String(x.file).split("/").pop()}`), system: (e.system || []).reduce((n, s) => n + s.chars, 0) };
        break;
      case "usage":
        totals.input += e.input || 0; totals.output += e.output || 0;
        if (typeof e.cost === "number") totals.cost = (totals.cost || 0) + e.cost;
        if (lastTurn) Object.assign(lastTurn, { input: e.input, output: e.output, ...(e.cost !== undefined ? { cost: e.cost } : {}), ...(e.provider ? { provider: e.provider } : {}), ...(e.model ? { served: e.model } : {}) });
        break;
      case "tool_call": totals.tools++; byTool.set(e.id, add({ k: "tool", id: e.id, name: e.name, args: argSummary(e.name, e.args) })); break;
      case "tool_info": { const t = byTool.get(e.id); if (t) for (const f of ["sandbox", "network", "background"]) if (e[f] !== undefined) t[f] = e[f]; break; }
      case "tool_result": {
        const t = byTool.get(e.id) || add({ k: "tool", id: e.id, name: e.name });
        Object.assign(t, { ok: e.ok, ...(e.gate ? { gate: e.gate } : {}), ...(e.ms !== undefined ? { ms: e.ms } : {}), ...(e.ok ? {} : { error: String(e.output || "").split("\n")[0].slice(0, 200) }) });
        break;
      }
      case "subagent": {
        let s = bySub.get(e.sub);
        if (!s) { s = add({ k: "sub", sub: e.sub, call: e.call, index: e.index, description: e.description }); bySub.set(e.sub, s); }
        s.status = e.status;
        for (const f of ["startedAt", "endedAt", "ms", "turns", "tools", "usage", "error"]) if (e[f] !== undefined) s[f] = e[f];
        break;
      }
      case "notice": add({ k: "notice", message: String(e.message).slice(0, 500) }); break;
      case "error": add({ k: "error", message: String(e.message).slice(0, 500) }); break;
      case "diagnostic": { const { type, ...rest } = e; add({ k: "decision", ...rest }); break; }
      case "changes": add({ k: "changes", files: (e.files || []).length, commands: (e.commands || []).length }); break;
      case "sub": // a sub-agent's model calls count toward what the run used (its record has its own numbers)
        if (e.e?.type === "usage") { totals.input += e.e.input || 0; totals.output += e.e.output || 0; if (typeof e.e.cost === "number") totals.cost = (totals.cost || 0) + e.e.cost; }
        break;
      case "done": end(e.reason); break;
      default: break; // text, assistant_done, todos, present_files, sub: in the messages or the sub-agent records
    }
  };
  function end(reason) {
    if (ended) return;
    ended = true;
    add({ k: "end", reason, ms: now().getTime() - started, turns: totals.turns, tools: totals.tools, input: totals.input, output: totals.output, ...(totals.cost !== null ? { cost: totals.cost } : {}) });
  }
  // Questions to the user (or to an automation's permission list) and their answers are kept with who answered.
  const answerText = (v) => (v === "always" ? "always" : v === true ? "allowed" : typeof v === "string" ? `refused: ${v.slice(0, 200)}` : "declined");
  return {
    emit: (e) => { try { record(e); } catch { /* the journal never breaks a run */ } emit(e); },
    end,
    approve: (fn, by) => fn && (async (req) => {
      const entry = add({ k: "approval", id: req.id, name: req.name, args: argSummary(req.name, req.args), by, ...(req.note ? { note: req.note } : {}), ...(req.who ? { who: String(req.who).slice(0, 300) } : {}) });
      const v = await fn(req);
      entry.answer = answerText(v);
      return v;
    }),
    /** A request the task's permission mode allowed without asking. */
    auto: (req, mode) => add({ k: "approval", id: req.id, name: req.name, args: argSummary(req.name, req.args), by: "auto", mode, answer: "allowed", ...(req.who ? { who: String(req.who).slice(0, 300) } : {}) }),
    ask: (fn) => fn && (async (req) => {
      const entry = add({ k: "question", question: String(req.question || req.form?.title || "").slice(0, 300) });
      const v = await fn(req);
      entry.answer = String(v ?? "").slice(0, 300);
      return v;
    }),
  };
}
