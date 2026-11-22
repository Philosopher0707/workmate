// What is kept of a sub-agent's work with its task (WorkMate's own sub-agents and engines' alike), so it can be
// reviewed after the run. Bounded: a research child can fetch many large pages.
const SUB_TOOL_CHARS = 4000; // each tool output in the kept transcript
const SUB_TEXT_CHARS = 20000; // each assistant message in the kept transcript
const SUB_TRANSCRIPT_CHARS = 300000; // one transcript
const SUB_RECORDS_CHARS = 3000000; // all transcripts of one task; past it the oldest keep their report and numbers only

/** A sub-agent's messages, bounded for keeping: long outputs are cut, images dropped, and the middle goes first. */
export function capTranscript(messages, limit = SUB_TRANSCRIPT_CHARS) {
  const cut = (c, n) => (typeof c === "string" && c.length > n ? `${c.slice(0, n)}\n[… ${c.length - n} more characters not kept]` : c);
  const out = messages.map((m) => {
    const content = Array.isArray(m.content) ? m.content.map((p) => (p.type === "image_url" ? { type: "text", text: "[image not kept]" } : p)) : cut(m.content, m.role === "tool" ? SUB_TOOL_CHARS : SUB_TEXT_CHARS);
    return { role: m.role, content, ...(m.tool_calls ? { tool_calls: m.tool_calls } : {}), ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}) };
  });
  let total = out.reduce((n, m) => n + JSON.stringify(m).length, 0);
  let dropped = 0;
  while (total > limit && out.length > 2) { total -= JSON.stringify(out.splice(1, 1)[0]).length; dropped++; }
  if (dropped) out.splice(1, 0, { role: "note", content: `[${dropped} earlier steps not kept: a sub-agent's transcript is capped at ${limit} characters]` });
  return out;
}

/** Keep a sub-agent's record with its task. Past the total cap the oldest records keep their report and numbers only. */
export function keepSubagent(session, record, limit = SUB_RECORDS_CHARS) {
  if (!session || session.ephemeral) return;
  const list = [...(session.subagents || []), record];
  let total = list.reduce((n, r) => n + (r.transcript ? JSON.stringify(r.transcript).length : 0), 0);
  for (const r of list) {
    if (total <= limit) break;
    if (!r.transcript || r === record) continue;
    total -= JSON.stringify(r.transcript).length;
    delete r.transcript;
    r.transcriptDropped = true;
  }
  session.subagents = list;
}


const ENGINE_STATUS = { completed: "completed", success: "completed", failed: "error", error: "error", killed: "stopped", stopped: "stopped", cancelled: "stopped", interrupted: "stopped" };

/**
 * An engine's sub-agents (Claude Code's Agent tool, Copilot's task tool). Their own events are re-emitted wrapped as
 * `sub` events under the call that started them, their lifecycle as `subagent` events like WorkMate's own, and a
 * record (steps, transcript, report) goes to st.onSubDone to be kept with the task. Engines cannot stop one of
 * their sub-agents from outside, so the cards say so (stoppable: false).
 */
export function engineSubagents(st, emit, { engine = "The engine", argSummary = (n, a) => JSON.stringify(a || {}).slice(0, 300) } = {}) {
  if (st.subtrack) return st.subtrack;
  const subs = new Map();
  const card = (r) => ({ type: "subagent", sub: r.sub, call: r.sub, index: r.index, description: r.description, engine, stoppable: false });
  const get = (sub) => {
    let r = subs.get(sub);
    if (!r) {
      r = { sub, index: subs.size, description: "sub-agent", prompt: "", started: Date.now(), tools: 0, turns: 0, steps: [], transcript: [], text: "", lastText: "", final: false, childSt: { tools: new Map(), final: "", outcome: null, error: null, recorder: st.recorder, workspace: st.workspace } };
      subs.set(sub, r);
    }
    return r;
  };
  const t = {
    has: (sub) => subs.has(sub),
    running() { let n = 0; for (const r of subs.values()) if (!r.final) n++; return n; },
    /** Say again what each working one is (its card), for a stream that starts now (the background one after a turn). */
    announce() { for (const r of subs.values()) if (!r.final) emit({ ...card(r), status: "running", startedAt: new Date(r.started).toISOString(), ...(r.prompt ? { prompt: r.prompt } : {}), ...(r.kind ? { kind: r.kind } : {}) }); },
    start(sub, info = {}) {
      const r = get(sub);
      if (info.description) r.description = String(info.description).slice(0, 300);
      if (info.prompt && !r.prompt) { r.prompt = String(info.prompt).slice(0, 4000); r.transcript.unshift({ role: "user", content: r.prompt }); }
      if (info.kind) r.kind = String(info.kind).slice(0, 80);
      if (r.final) return;
      emit({ ...card(r), status: "running", startedAt: new Date(r.started).toISOString(), ...(r.prompt ? { prompt: r.prompt } : {}), ...(r.kind ? { kind: r.kind } : {}) });
    },
    progress(sub, info = {}) {
      const r = get(sub);
      if (r.final) return;
      emit({ ...card(r), status: "running", ...(info.now ? { now: String(info.now).slice(0, 200) } : {}), ...(info.tools !== undefined ? { tools: info.tools } : {}), ...(info.total ? { usage: { total: info.total } } : {}), ...(info.ms !== undefined ? { ms: info.ms } : {}) });
    },
    turn(sub) { get(sub).turns++; },
    finish(sub, info = {}) {
      const r = get(sub);
      if (r.final) return;
      r.final = true;
      if (r.text) { r.transcript.push({ role: "assistant", content: r.text }); r.lastText = r.text; r.text = ""; }
      const ended = Date.now();
      const status = ENGINE_STATUS[info.status] || info.status || "completed";
      const out = {
        ...card(r), status, startedAt: new Date(r.started).toISOString(), endedAt: new Date(ended).toISOString(), ms: info.ms ?? ended - r.started,
        turns: r.turns || undefined, tools: info.tools ?? r.tools, usage: info.total ? { total: info.total } : {},
        report: String(info.report || r.lastText || "").slice(0, 20000), ...(info.error ? { error: String(info.error).slice(0, 500) } : {}), ...(r.kind ? { kind: r.kind } : {}),
      };
      emit(out);
      st.onSubDone?.({ ...out, type: undefined, prompt: r.prompt, steps: r.steps, transcript: capTranscript(r.transcript) });
    },
    /** The state and emit to translate one of this sub-agent's own events with. */
    child(sub) {
      const r = get(sub);
      return {
        st: r.childSt,
        emit: (x) => {
          if (x.type === "text") r.text += x.delta || "";
          if (x.type === "assistant_done" && r.text) { r.transcript.push({ role: "assistant", content: r.text }); r.lastText = r.text; r.text = ""; }
          if (x.type === "tool_call") {
            r.tools++;
            if (r.steps.length < 200) r.steps.push({ id: x.id, name: x.name, args: argSummary(x.name, x.args) });
            r.transcript.push({ role: "assistant", content: "", tool_calls: [{ id: x.id, type: "function", function: { name: x.name, arguments: JSON.stringify(x.args || {}).slice(0, 4000) } }] });
          }
          if (x.type === "tool_result") {
            const s = r.steps.find((y) => y.id === x.id); if (s) s.ok = x.ok;
            r.transcript.push({ role: "tool", tool_call_id: x.id, content: String(x.output ?? "") });
          }
          emit({ type: "sub", sub, e: x });
        },
      };
    },
    label(sub) { const r = subs.get(sub); return r ? `${engine}'s sub-agent “${r.description}”` : null; },
    /** At the end of the engine's run: any sub-agent the engine never reported on ends here, said plainly. */
    endAll(status) { for (const [sub, r] of subs) if (!r.final) t.finish(sub, { status, error: status === "aborted" ? "the task was stopped" : `${engine} ended without reporting this sub-agent's result` }); },
  };
  st.subtrack = t;
  return t;
}
