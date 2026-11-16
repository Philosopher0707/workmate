// Evals: run golden tasks (evals/tasks.js) on one target (WorkMate's loop on a model, or an engine) and score them by
// what they produced, with turns, steps, tokens, cost and time. Each task runs in its own throwaway folder through the
// same run kernel a real task uses. A report is compared with the previous one for the same target, so a change to the
// prompt, the loop or the model shows up as tasks gained or lost.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TASK_TIMEOUT_MS = 6 * 60000;

/**
 * Run `tasks` with `runTurn` (agent.js's, through the kernel). target: { engine?: "claude"|…, label }.
 * opts: { config, chat, repeat, approve, only, onResult }. Returns the report.
 */
export async function runEvals(tasks, { runTurn, createSession, config, chat, target = { label: "workmate" }, repeat = 1, only = null, offline = false, onResult = () => {} }) {
  const results = [];
  const startedAt = new Date().toISOString();
  for (const task of tasks) {
    if (only && !only.has(task.id)) continue;
    for (let r = 0; r < Math.max(1, repeat); r++) {
      const res = await runOne(task, { runTurn, createSession, config, chat, target, offline });
      results.push(res); onResult(res);
    }
  }
  return { at: startedAt, target: target.label, model: target.engine ? null : config.model, repeat, ...summarize(results), results };
}

async function runOne(task, { runTurn, createSession, config, chat, target, offline }) {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `wm-eval-${task.id}-`)));
  const m = { id: task.id, pass: false, detail: "", outcome: null, turns: 0, steps: 0, input: 0, output: 0, cost: null, ms: 0 };
  let answer = "";
  const t0 = Date.now();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), TASK_TIMEOUT_MS);
  try {
    task.setup?.(ws);
    const session = Object.assign(createSession(ws, `eval ${task.id}`), target.engine ? { engine: target.engine } : {}, { ephemeral: true });
    // Every step is allowed (the run is in a throwaway folder); questions get an empty answer.
    m.outcome = await runTurn({
      session, text: task.prompt, mode: task.mode || "agent", config: { ...config, spendDayUsd: 0 }, signal: ac.signal, skipLedger: true,
      chat: offline ? scripted(task.offline) : chat,
      approve: async () => true, ask: async () => "",
      emit: (e) => {
        if (e.type === "text") answer += e.delta;
        if (e.type === "assistant_done") answer += "\n";
        if (e.type === "turn") m.turns++;
        if (e.type === "tool_call") m.steps++;
        if (e.type === "error") m.error = String(e.message).slice(0, 300); // why a run ended in error, kept in the report
        if (e.type === "usage") { m.input += e.input || 0; m.output += e.output || 0; if (typeof e.cost === "number") m.cost = (m.cost || 0) + e.cost; }
      },
    });
    const final = session.messages.filter((x) => x.role === "assistant" && x.content).at(-1)?.content || answer;
    const [pass, detail] = await task.check({ ws, answer: String(final) });
    Object.assign(m, { pass: Boolean(pass) && m.outcome === "completed", detail: m.outcome === "completed" ? String(detail).slice(0, 300) : `run ended: ${m.outcome}${m.error ? ` (${m.error})` : ""}; ${String(detail).slice(0, 200)}` });
  } catch (err) {
    m.detail = `error: ${String(err.message).slice(0, 300)}`;
  } finally {
    clearTimeout(timer);
    m.ms = Date.now() - t0;
    fs.rmSync(ws, { recursive: true, force: true });
  }
  return m;
}

/** A chat function that plays a task's ideal run (offline evals check the harness and the checkers). */
function scripted(steps = []) {
  let i = 0;
  return async (config, { onDelta = () => {} } = {}) => {
    const s = steps[Math.min(i++, steps.length - 1)] || { content: "" };
    if (s.content) onDelta(s.content);
    return { content: s.content || "", toolCalls: (s.toolCalls || []).map((c, n) => ({ id: `e${i}-${n}`, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args) } })), finishReason: s.toolCalls ? "tool_calls" : "stop", usage: null };
  };
}

export function summarize(results) {
  const n = results.length;
  const passed = results.filter((r) => r.pass).length;
  const sum = (k) => results.reduce((a, r) => a + (r[k] || 0), 0);
  const costed = results.filter((r) => typeof r.cost === "number");
  return { tasks: n, passed, rate: n ? passed / n : 0, turns: sum("turns"), steps: sum("steps"), input: sum("input"), output: sum("output"), cost: costed.length ? sum("cost") : null, ms: sum("ms") };
}

/** What changed since the previous report for the same target: tasks gained and lost, rate and cost deltas. */
export function compareReports(prev, cur) {
  if (!prev) return null;
  const passedIn = (rep) => { const by = new Map(); for (const r of rep.results) by.set(r.id, (by.get(r.id) || 0) + (r.pass ? 1 : 0)); return by; };
  const a = passedIn(prev), b = passedIn(cur);
  // Only tasks both reports ran are compared (a run with --only is not "losing" the others).
  const gained = [...b.keys()].filter((k) => a.has(k) && (b.get(k) || 0) > (a.get(k) || 0));
  const lost = [...b.keys()].filter((k) => a.has(k) && (b.get(k) || 0) < (a.get(k) || 0));
  return { previous: prev.at, rate: cur.rate - prev.rate, cost: cur.cost !== null && prev.cost !== null ? cur.cost - prev.cost : null, gained, lost };
}

export function reportText(rep, diff) {
  const pct = (x) => `${Math.round(x * 100)}%`;
  const lines = [`Evals for ${rep.target}${rep.model ? ` (${rep.model})` : ""}: ${rep.passed}/${rep.tasks} passed (${pct(rep.rate)}), ${rep.turns} turns, ${rep.steps} steps, ${rep.input + rep.output} tokens${rep.cost !== null ? `, $${rep.cost.toFixed(4)}` : ""}, ${Math.round(rep.ms / 1000)} s`];
  for (const r of rep.results) lines.push(`  ${r.pass ? "PASS" : "FAIL"} ${r.id} · ${r.turns} turns, ${r.steps} steps, ${Math.round(r.ms / 1000)} s · ${r.detail}`);
  if (diff) lines.push(`Since ${diff.previous}: rate ${diff.rate >= 0 ? "+" : ""}${pct(diff.rate)}${diff.gained.length ? `, gained ${diff.gained.join(", ")}` : ""}${diff.lost.length ? `, LOST ${diff.lost.join(", ")}` : ""}`);
  return lines.join("\n");
}
