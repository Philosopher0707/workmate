// The run kernel: one lifecycle for every top-level run, whatever does the work. A driver (WorkMate's own loop, or an
// engine such as Claude Code or Codex) only produces the work and its events; the kernel owns everything around it:
// the settings the run uses (a snapshot: a change in Settings applies from the next run), slash commands, the task's
// title and the user's message, what the run changed in the workspace, spend limits, the usage ledger and the one
// "done" event. Drivers return an outcome and never emit "done" or "changes" themselves.
import { parseCommand, runCommand } from "./commands.js";
import { createRecorder } from "./checkpoints.js";
import { takeBaseline, settleChanges } from "./watch.js";
import { noteUrls } from "./provenance.js";
import { saveSession } from "./sessions.js";
import { recordUsage, spentToday } from "./usage.js";
import { openEventLog } from "./eventlog.js";
import { eventProblem } from "./events.js";

export const MODES = ["agent", "plan", "ask"];
export const DEFAULT_SPEND = { taskUsd: 2, dayUsd: 5 }; // the owner's real runs cost $0 over 14 days (2026-11-16)
const GROW = 1.5; // "continue" raises a task's limit by half

/**
 * Run one top-level turn. o: { session, text, mode, config, emit, approve, ask, signal, chat, playbookStep, note, ... }
 * (note: a message WorkMate wrote, by its kind, such as "background_reports": marked, never read as a command;
 * startNotice: something to tell the person as the run starts, kept with the task like any notice).
 * driverFor(session) → { label, prepare(o) → { config, ... }, run(ctx) → outcome }.
 */
export async function runTask(o, driverFor) {
  const { session, text: rawText, mode = "agent", playbookStep } = o;
  if (!MODES.includes(mode)) throw new Error(`unknown mode: ${mode}`);
  const driver = driverFor(session);
  const prep = driver.prepare(o);
  const config = { ...prep.config }; // this run's settings, fixed for its length
  const persist = () => { if (!session.ephemeral) saveSession(session); };
  const outer = o.emit || (() => {});
  const attended = Boolean(o.ask);

  // The run stops on the caller's signal or on a spend limit.
  const ac = new AbortController();
  const onAbort = () => ac.abort();
  if (o.signal?.aborted) ac.abort(); else o.signal?.addEventListener("abort", onAbort, { once: true });
  const budget = spendBudget({ config, attended, approve: o.approve, emit: outer, stop: () => ac.abort() });
  // Every event is logged with the task (src/eventlog.js) and, under WORKMATE_CHECK_EVENTS=1 (tests), checked against the
  // protocol (src/events.js): a run that sent an undescribed event fails at its end.
  const log = openEventLog(session.id, { ephemeral: session.ephemeral });
  log.write({ type: "user", text: String(rawText).slice(0, 20000), mode });
  const check = process.env.WORKMATE_CHECK_EVENTS === "1";
  const problems = [];
  // Every reported cost counts, a sub-agent's too.
  const emit = (e) => {
    if (check) { const p = eventProblem(e); if (p && problems.length < 5) problems.push(p); }
    if (e?.type === "usage") budget.add(e); else if (e?.type === "sub" && e.e?.type === "usage") budget.add(e.e);
    log.write(e);
    outer(e);
  };
  let finished = false;
  const done = (reason) => { if (!finished) { finished = true; emit({ type: "done", reason }); } return reason; };

  try {
    if (o.startNotice) emit({ type: "notice", message: o.startNotice });
    // Over today's limit: an automation does not start; a person is told and the run goes ahead.
    const day = budget.dayCheck();
    if (day && !attended) { emit({ type: "notice", message: day }); return done("budget"); }
    if (day) emit({ type: "notice", message: day });

    // Slash commands (not inside a playbook step): action commands are finished here, prompt commands become the prompt.
    let text = rawText;
    if (!playbookStep && !o.note) {
      const cmd = parseCommand(rawText);
      if (cmd) {
        const r = await runCommand(cmd, { session, config, emit, chat: o.chat, signal: ac.signal, persist, approve: o.approve, ask: o.ask, account: prep.account ?? o.account ?? null, accountEnv: prep.accountEnv ?? o.accountEnv ?? {}, runTurn: (x) => o.runTurn({ ...x, skipLedger: true }) }); // a playbook's steps are counted by this run
        if (r.done) return done(r.outcome);
        text = r.prompt;
      }
    }

    if (session.messages.length === 0 && session.title === "New task") session.title = String(text).slice(0, 60);
    // A message WorkMate wrote (a playbook step, a command's expanded prompt) is marked, so the page never shows it as typed by the user.
    const mark = playbookStep ? { by: "workmate", kind: "playbook_step" } : o.note ? { by: "workmate", kind: o.note } : text !== rawText ? { by: "workmate", kind: "command", typed: String(rawText).slice(0, 200) } : null;
    session.messages.push({ role: "user", content: text, ...(mark ? { meta: mark } : {}) });
    noteUrls(session, text);
    persist();

    // What this run changes in the workspace (any tool, any command, any engine) is recorded so it can be reviewed and undone.
    const workspace = session.workspace;
    const recorder = workspace ? createRecorder({ sessionId: session.id, workspace, prompt: text, engine: session.engine || "workmate" }) : null;
    const base = recorder ? await takeBaseline(workspace, { config }) : null;
    let changesDone = false;
    const finishChanges = async () => {
      if (changesDone || !recorder) return;
      changesDone = true;
      const c = recorder.finish(await settleChanges(recorder, base, driver.changeLabel || driver.label));
      if (c) emit({ type: "changes", ...c });
    };

    let outcome;
    try {
      outcome = await driver.run({ ...o, ...prep, config, text, mode, emit, signal: ac.signal, persist, recorder, budget, finishChanges });
    } finally {
      await finishChanges();
      o.signal?.removeEventListener("abort", onAbort);
    }
    if (budget.stopped && outcome !== "completed") outcome = "budget";
    persist();
    return done(outcome);
  } finally {
    log.close();
    if (problems.length) throw new Error(`run sent events outside the protocol (src/events.js): ${problems.join("; ")}`);
    if (!o.skipLedger) recordUsage({ session: session.id, engine: session.engine || "workmate", mode, ...budget.totals(), ...(session.automation ? { automation: session.automation } : {}) });
  }
}

/**
 * Spend limits in dollars (what providers report). A task over its limit asks the person to continue (+50%) or stops;
 * an unattended run stops. Free models report $0 and never reach a limit. 0 turns a limit off.
 */
export function spendBudget({ config = {}, attended = false, approve = null, emit = () => {}, stop = () => {} }) {
  const lim = (v, d) => { const n = Number(v); return v === undefined || v === null || v === "" || !Number.isFinite(n) || n < 0 ? d : n; };
  let taskLimit = lim(config.spendTaskUsd, DEFAULT_SPEND.taskUsd);
  const dayLimit = lim(config.spendDayUsd, DEFAULT_SPEND.dayUsd);
  const t = { input: 0, output: 0, cost: null, models: {} };
  let asking = null;
  const b = {
    stopped: false,
    totals: () => ({ input: t.input, output: t.output, ...(t.cost !== null ? { cost: t.cost } : {}), models: t.models }),
    spent: () => t.cost || 0,
    taskLimit: () => taskLimit,
    add(e) {
      t.input += Number(e.input) || 0; t.output += Number(e.output) || 0;
      if (typeof e.cost === "number" && Number.isFinite(e.cost)) t.cost = (t.cost || 0) + e.cost;
      const m = String(e.chosen || e.model || e.engine || "unknown");
      const u = t.models[m] || (t.models[m] = { input: 0, output: 0, cost: 0 });
      u.input += Number(e.input) || 0; u.output += Number(e.output) || 0; u.cost += typeof e.cost === "number" ? e.cost : 0;
      // An engine cannot be paused between its calls: it is stopped when what it reports passes the limit.
      if (e.engine && b.over() && !b.stopped) { b.stopped = true; emit({ type: "notice", message: stoppedText(b.spent(), taskLimit) }); stop(); }
    },
    over: () => taskLimit > 0 && b.spent() >= taskLimit,
    /** Before the next model call: true to go on. Over the limit, a person is asked; nobody there → stop. */
    async allow() {
      if (!b.over()) return true;
      if (attended && approve) {
        asking ??= (async () => {
          const answer = await approve({ id: `spend-${Date.now()}`, name: "spend_limit", effect: "spend", args: { spent: `$${b.spent().toFixed(2)}`, limit: `$${taskLimit.toFixed(2)}`, next: `$${(taskLimit * GROW).toFixed(2)}` } });
          if (answer === true || answer === "always") { taskLimit *= GROW; emit({ type: "notice", message: `Spend limit raised to $${taskLimit.toFixed(2)} for this task.` }); return true; }
          return false;
        })();
        const ok = await asking; asking = null;
        if (ok) return true;
      }
      b.stopped = true;
      emit({ type: "notice", message: stoppedText(b.spent(), taskLimit) });
      return false;
    },
    /** Today's limit: the message when it is reached, else null. */
    dayCheck(now = new Date()) {
      if (!(dayLimit > 0)) return null;
      const spent = spentToday(now);
      if (spent < dayLimit) return null;
      return attended
        ? `Today's spend ($${spent.toFixed(2)}) is past the daily limit ($${dayLimit.toFixed(2)}, Settings → Spend). This task runs because you started it.`
        : `Not run: today's spend ($${spent.toFixed(2)}) is past the daily limit ($${dayLimit.toFixed(2)}, Settings → Spend). Automations wait until tomorrow.`;
    },
  };
  return b;
}

const stoppedText = (spent, limit) => `Stopped: this task has used $${spent.toFixed(2)}, its spend limit is $${limit.toFixed(2)} (Settings → Spend).`;
