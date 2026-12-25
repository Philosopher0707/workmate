// The agent daemon: serves the UI, streams agent events over SSE, holds pending
// approvals and questions, runs the automation scheduler, and exposes settings,
// connectors, skills and channels. Binds to 127.0.0.1 only.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensurePrivateHome } from "./config.js";
import { COMMANDS } from "./commands.js";
import { MODES } from "./agent.js";
import { createApp } from "./app.js";
import { listChanges, fileDiff, undoChanges, pruneCheckpoints } from "./checkpoints.js";
import { fullConversation, journalForPage } from "./compact.js";
import { scrubStoredSessions, saveSession, rebindWorkspace, createSession, getSession, listSessions, updateSessionMeta, applyMeta, deleteSession, restoreSession, pruneTrash, sessionMarkdown, markInterruptedRuns, eventLogFile } from "./sessions.js";
import { automationUpdate, automationSteps, dueAutomations, loadAutomations, recordRun, checkOnline } from "./automations.js";
import { listAllSkills, setSkillEnabled } from "./skills.js";
import { loadMemory, memoryDir, listMemoryFiles, saveMemoryFile, trashMemoryFile } from "./memory.js";
import { resolveInWorkspace } from "./tools.js";
import { logEvent, pruneLogs, readProblems, logDir } from "./log.js";
import { writeAudit, auditFile } from "./audit.js";
import { refreshVersions } from "./versions.js";
import { checkModel } from "./llm.js";
import { modelHealth } from "./models.js";
import { usageSummary } from "./usage.js";
import { ENGINES, RUN_SCOPE, detectEngines } from "./engines.js";
import { checkEngineUpdates, lastEngineCheck, updateEngine, autoUpdateEngines, engineUpdating } from "./engine-updates.js";
import { setBackgroundSink, backgroundTasks, hasBackground, stopBackground, stopBackgroundSub } from "./background.js";
import { keepSubagent } from "./subagents.js";
import { bridgeRequest, setBridgeUrl, clearBridgeUrl } from "./bridge.js";
import { listAccounts, createAccount, updateAccount, removeAccount, checkAccount, openSignIn, accountFor, envFor, configFor } from "./accounts.js";
import { engineCatalog } from "./catalog.js";
import { withProblems } from "./model-problems.js";
import { automationMessage, briefDue, markBriefSent, morningBrief, failLines } from "./notify.js";
import { spawn } from "node:child_process";

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public");
const BODY_LIMIT = 1_000_000;
const WAIT_TIMEOUT_MS = 10 * 60 * 1000;
const SCHEDULER_TICK_MS = 30000;
const EVENT_LIMIT = 5000;
const AUTOMATION_MAX_MINUTES = 120;
const WAKE_SETTLE_MS = 60000; // after the computer wakes, wait this long before starting automations
const RETRY_AFTER_MS = 5 * 60000; // one retry for an automation that failed before doing anything // wall-clock bound for one automation run unless it sets maxMinutes // events kept per run for a page that attaches late
const MIME = { ".html": "text/html", ".htm": "text/html", ".md": "text/plain; charset=utf-8", ".txt": "text/plain; charset=utf-8", ".json": "application/json", ".csv": "text/csv", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".svg": "image/svg+xml", ".pdf": "application/pdf" };

// Headers for every response: no framing (clickjacking), no sniffing, no referrer leak. The page also gets a policy
// that allows only itself (its inline script and style stay), so an injected tag cannot load or send anywhere else.
const HARDENING = { "x-content-type-options": "nosniff", "x-frame-options": "DENY", "referrer-policy": "no-referrer", "cross-origin-resource-policy": "same-origin" };
const PAGE_CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; frame-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
/** A task without its heavy parts: sub-agent transcripts (fetched one at a time) and the full last prompt. */
export function lightSession(s) {
  const lp = s.lastPrompt;
  // Compaction shortens what the model gets, not what the user sees: the archived originals come back as `earlier`,
  // and journal entries carry their place in that full list (`gm`).
  const full = s.compactions?.length ? fullConversation(s) : null;
  return {
    ...s,
    ...(full ? { earlier: full.earlier, activity: journalForPage(s.activity, full.globalIndex) } : {}),
    ...(s.subagents ? { subagents: s.subagents.map(({ transcript, ...r }) => ({ ...r, hasTranscript: Boolean(transcript) })) } : {}),
    ...(lp ? { lastPrompt: { at: lp.at, model: lp.model, engine: lp.engine, turn: lp.turn, chars: String(lp.system || "").length } } : {}),
  };
}

/** Constant-time comparison, so the token cannot be guessed byte by byte from response timing. */
const sameSecret = (given, secret) => { const a = Buffer.from(String(given ?? "")), b = Buffer.from(secret); return a.length === b.length && crypto.timingSafeEqual(a, b); };

export async function startServer({ workspace, config, port = 4317, host = "127.0.0.1", mcp = true, channels = true, scheduler = true, chat, app: givenApp } = {}) {
  ensurePrivateHome();
  { const n = scrubStoredSessions(); if (n) logEvent("info", "sessions_scrubbed", { files: n }); }
  const token = crypto.randomBytes(16).toString("hex");
  // File links (<a>, <img>) cannot send a header, so they carry a separate key that can only read
  // workspace files. The API token itself is accepted only in the x-workmate-token header, so it never
  // ends up in a URL, the history or a log.
  const fileKey = crypto.randomBytes(16).toString("hex");
  const app = givenApp || createApp({ workspace, config, chat });
  await app.start({ mcp, channels });
  pruneLogs();
  pruneTrash();
  pruneCheckpoints();
  const interrupted = markInterruptedRuns();
  for (const r of interrupted) logEvent("warn", "run_interrupted", { session: r.id, title: r.title, since: r.since });
  if (interrupted.length) app.channels?.tellInterrupted?.(interrupted).catch(() => {});
  logEvent("info", "daemon_start", { workspace: app.workspace, pid: process.pid, model: app.config.model });
  const pending = new Map(); // `${sessionId}:${id}` -> resolve, for approvals and questions
  const runs = new Map(); // session id -> { ac, events, listeners, done, promise }
  const activeAutomations = new Set(); // automation ids with a run in progress
  // Pages that are open listen here for notifications (GET /api/live); Telegram gets them too when enabled.
  const liveListeners = new Set();
  // Sub-agents still working after their task's turn ended (src/engines.js, kept OpenCode processes): their events go
  // to open pages as { type: "bg", session, e } and are kept (bounded) so a page opened later can replay them; their
  // records are saved with the task (into a running turn's copy when one is going, else the stored task).
  const bgEvents = new Map(); // task id -> recent background events
  const BG_LIMIT = 3000;
  setBackgroundSink({
    event: (id, e) => {
      const list = bgEvents.get(id) || []; list.push(e); if (list.length > BG_LIMIT) list.splice(0, list.length - BG_LIMIT); bgEvents.set(id, list);
      for (const l of liveListeners) l({ type: "bg", session: id, e });
    },
    keep: function keep(id, rec, tries = 0) {
      const live = runs.get(id)?.session;
      if (live) return keepSubagent(live, rec);
      if (app.busy.has(id)) { if (tries < 120) setTimeout(() => keep(id, rec, tries + 1), 5000).unref(); return; } // a channel's run saves the task: wait for it
      const stored = getSession(id);
      if (stored) { keepSubagent(stored, rec); saveSession(stored); }
    },
    report: (id, r) => { const list = bgReports.get(id) || []; list.push(r); bgReports.set(id, list); deliverReports(id); },
  });
  // When a task's last background sub-agent ends, its main agent gets a follow-up turn with their reports (WorkMate's
  // own sub-agents: the reports themselves; an engine already holds them), in the mode the person last used. Not while
  // a turn runs (then at its end); at most FOLLOW_UPS in a row without the person, after that the reports wait in the
  // task for the person's next message and they are told.
  const bgReports = new Map(); // task id -> [{ label, text }] not yet given to the main agent
  const followUps = new Map(); // task id -> follow-up turns since the person's last message
  const lastMode = new Map(); // task id -> the mode of the person's last message
  const FOLLOW_UPS = 3;
  function deliverReports(id, tries = 0) {
    // A report whose content was already shown (a person's turn showed Claude Code's held follow-up) is dropped.
    const list = (bgReports.get(id) || []).filter((r) => !r.ready || r.ready());
    if (!list.length) { bgReports.delete(id); return; }
    if (hasBackground(id) || runs.has(id)) return;
    if (app.busy.has(id)) { if (tries < 120) setTimeout(() => deliverReports(id, tries + 1), 5000).unref(); return; } // a channel's run
    const session = getSession(id);
    if (!session) { bgReports.delete(id); return; }
    bgReports.delete(id);
    const texts = list.map((r) => r.text).filter(Boolean);
    // Claude Code went on by itself (its follow-up is replayed, nothing is sent to it): the note says that.
    const text = list.every((r) => r.replay) ? `[From WorkMate] ${list[0].label}'s sub-agents working in the background finished, and it went on by itself with their reports.`
      : `[From WorkMate, not from the user] Your sub-agents working in the background have finished.${texts.length ? ` Their reports:\n\n${texts.join("\n\n")}\n\n` : " You have their reports. "}Continue the user's request with them, and tell the user what they found.`;
    const n = followUps.get(id) || 0;
    const stopped = list.some((r) => r.stopped);
    if (stopped || n >= FOLLOW_UPS || app.config.backgroundFollowUp === false) {
      session.messages.push({ role: "user", meta: { by: "workmate", kind: "background_reports" }, content: text });
      saveSession(session);
      if (!stopped) notify({ title: "Sub-agents finished", body: `“${session.title}”: their reports are kept in the task and reach the assistant with your next message.` });
      return;
    }
    followUps.set(id, n + 1);
    logEvent("info", "background_follow_up", { session: id, reports: list.length });
    startRun(session, text, lastMode.get(id) || session.lastMode || "ask", { note: "background_reports" });
    for (const l of liveListeners) l({ type: "run_started", session: id });
  }
  const notify = async (msg) => {
    logEvent(msg.level === "warn" ? "warn" : "info", "notification", { title: msg.title, message: msg.body });
    for (const l of liveListeners) l({ type: "notify", ...msg });
    try { await app.channels?.notify(`${msg.title}\n${msg.body}`); } catch (err) { logEvent("warn", "notify_channel_error", { message: err.message }); }
  };

  const json = (res, code, body) => { res.writeHead(code, { "content-type": "application/json", ...HARDENING }); res.end(JSON.stringify(body)); };
  const readBody = (req) => new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on("data", (c) => { size += c.length; if (size > BODY_LIMIT) { reject(new Error("body too large")); req.destroy(); } else chunks.push(c); });
    req.on("end", () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks)) : {}); } catch { reject(new Error("invalid JSON")); } });
    req.on("error", reject);
  });

  // Runs belong to the daemon, not to an HTTP response: closing or reloading the page leaves the run going,
  // and any page can attach to it again (GET /api/sessions/:id/events) and replay what it missed.
  // next(outcome, run): asked when an attempt ends; a notice text means "again, in the same session" (an automation's
  // backup agent), null means the run is over. All attempts are one run here (one entry, one stop signal, one stream), so
  // a stop, a time limit, a quit or an attached page cannot fall between two of them.
  // Any sign that an agent started to act: also a step it only announced, a sub-agent's, or output nobody could read.
  const WORK_EVENTS = new Set(["tool_call", "tool_result", "tool_info", "sub", "subagent", "changes"]);
  function startRun(session, text, mode, { attended = true, approver, note, next } = {}) {
    // controls: stop functions for this run's sub-agents, keyed by their sub id (POST .../subagents/:sub/stop).
    const run = { ac: new AbortController(), events: [], listeners: new Set(), done: false, session, controls: new Map() };
    const subTail = new Map(); // sub id -> that sub-agent's newest kept event, so its streamed text is merged too
    const push = (evt) => {
      if (evt.type === "error") {
        session.lastError = { at: new Date().toISOString(), message: evt.message };
        logEvent("error", "run_error", { session: session.id, title: session.title, message: evt.message });
      } else if (evt.type === "notice" && /retrying/.test(evt.message)) {
        logEvent("warn", "model_retry", { session: session.id, title: session.title, message: evt.message });
      } else if (evt.type === "diagnostic" && evt.kind === "model_switch" && evt.from === app.config.model && ["retired", "restricted"].includes(evt.reason)) {
        // The configured model cannot be used at all: say so in the banner, not only in this task.
        modelProblem = { model: evt.from, reason: evt.reason === "restricted" ? `${evt.from} is limited by the provider to other apps` : `${evt.from} is no longer offered`, suggestions: String(app.config.fallbackModels || "").split(/[\s,]+/).filter(Boolean) };
        logEvent("error", "model_unavailable", { message: `${modelProblem.reason}; tasks continue on ${evt.to}. Pick another model in Settings.` });
        logEvent("warn", evt.kind, { session: session.id, title: session.title, ...evt, type: undefined, kind: undefined });
      } else if (evt.type === "turn" && evt.model && (!session.engine || session.engine === "workmate")) {
        session.engineModel = { engine: "workmate", model: String(evt.model), at: new Date().toISOString() }; // what WorkMate's own turn really called
      } else if (evt.type === "diagnostic" && evt.kind === "engine_model") {
        session.engineModel = { engine: evt.engine, model: evt.model, at: new Date().toISOString() }; // shown with the task; not a warning
      } else if (evt.type === "diagnostic") {
        logEvent("warn", evt.kind, { session: session.id, title: session.title, ...evt, type: undefined, kind: undefined });
      } else if (evt.type === "done" && evt.reason === "completed") session.lastError = null;
      if (WORK_EVENTS.has(evt.type) || evt.kind === "engine_unreadable") run.began = true; // kept apart from events, whose oldest are dropped
      const last = run.events.at(-1);
      const tail = evt.type === "sub" ? subTail.get(evt.sub) : null;
      if (evt.type === "text" && last?.type === "text") last.delta += evt.delta; // replay needs no token-by-token history
      else if (evt.type === "sub" && evt.e?.type === "text" && tail?.e.type === "text") tail.e.delta += evt.e.delta; // sub-agents stream side by side
      else {
        const kept = evt.type === "sub" ? { ...evt, e: { ...evt.e } } : { ...evt };
        if (evt.type === "sub") subTail.set(evt.sub, kept);
        run.events.push(kept);
        if (run.events.length > EVENT_LIMIT) run.events.splice(1, run.events.length - EVENT_LIMIT); // keep the opening event
      }
      for (const l of run.listeners) l(evt);
    };
    const wait = (key, event) => new Promise((resolve) => {
      const pid = `${session.id}:${key}`;
      const t = setTimeout(() => done(null), WAIT_TIMEOUT_MS);
      // The page may be showing another task: tell every open page that this one waits for its person, and when not.
      const done = (v) => { clearTimeout(t); if (pending.delete(pid)) for (const l of liveListeners) l({ type: "waiting", session: session.id, done: true }); resolve(v); };
      pending.set(pid, done);
      for (const l of liveListeners) l({ type: "waiting", session: session.id, title: String(session.title || "").slice(0, 120), what: event.type === "approval" ? `allow ${String(event.name || "").slice(0, 80)}?` : "a question" });
      run.ac.signal.addEventListener("abort", () => done(null), { once: true });
      push({ ...event, pendingId: pid });
    });
    const approve = async ({ id: callId, name, args, note, who, key }) => {
      // key: what "Always" stores for this task (null: asked every time, so the page offers no "Always").
      const v = await wait(callId, { type: "approval", name, args, key: typeof key === "string" ? key : null, ...(note ? { note } : {}), ...(who ? { who: String(who).slice(0, 300) } : {}) });
      return v === "always" ? "always" : v === true;
    };
    const ask = async ({ question, options, form }) => (await wait(crypto.randomBytes(4).toString("hex"), { type: "question", question, options, ...(form ? { form } : {}) })) || "";
    // A task keeps the folder it was made in, but the header shows the folder chosen now. A person's message
    // works in the chosen folder (never silently in the old one); unattended runs keep their own folder.
    if (attended && session.workspace !== app.workspace) {
      const from = session.workspace;
      Object.assign(session, rebindWorkspace(session, app.workspace));
      saveSession(session);
      logEvent("info", "session_rebound", { session: session.id, from, to: app.workspace });
      push({ type: "notice", message: `This task was started in ${from}. It now works in the folder you chose, ${app.workspace}.` });
    }
    const opening = () => push({ type: "user", text, mode, messageIndex: session.messages.length, at: new Date().toISOString(), ...(note ? { note } : {}) });
    opening();
    runs.set(session.id, run);
    // Unattended runs (automations) get no approver and nobody to ask, so anything that changes things is refused.
    const attempt = (startNotice) => app.runTurn({ session, text, mode, emit: push, signal: run.ac.signal, controls: run.controls, ...(note ? { note } : {}), ...(startNotice ? { startNotice } : {}), ...(attended ? { approve, ask } : approver ? { approve: approver } : {}) })
      .catch((err) => { push({ type: "error", message: err.message }); push({ type: "done", reason: "error" }); return "error"; });
    const work = async () => {
      let outcome = await attempt();
      for (let notice; next && (notice = await next(outcome, run)); ) { // bounded by the caller's list of agents
        // What the failed attempt streamed is not part of the task any more: a page opened now replays only this one.
        run.events = []; subTail.clear(); run.began = false;
        opening();
        outcome = await attempt(notice);
      }
      return next && outcome === "error" && run.ac.signal.aborted ? "aborted" : outcome; // stopped while the next agent was being chosen
    };
    run.promise = work()
      .finally(() => { run.done = true; runs.delete(session.id); for (const l of run.listeners) l(null); setImmediate(() => deliverReports(session.id)); });
    return run;
  }

  /** Stream a run's events to a response: what happened so far, then live events until it ends. */
  function attach(res, run) {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
    const send = (evt) => res.write(`data: ${JSON.stringify(evt)}\n\n`);
    // An approval or question that was answered (or timed out) is no longer offered.
    for (const e of run.events) if (!e.pendingId || pending.has(e.pendingId)) send(e);
    if (run.done) return res.end();
    // A comment line every 25 s keeps the stream alive through long silences (a model retrying for minutes): an idle
    // connection was dropped and the page said "network error" while the run went on (2026-11-23).
    const ping = setInterval(() => res.write(": ping\n\n"), 25000);
    const l = (evt) => (evt ? send(evt) : (clearInterval(ping), res.end()));
    run.listeners.add(l);
    res.on("close", () => { clearInterval(ping); run.listeners.delete(l); });
  }

  function runAutomation(a) {
    activeAutomations.add(a.id);
    const session = createSession(a.workspace || app.workspace, `⏰ ${a.title}`);
    session.automation = a.id; // its usage is counted under the automation (usage view)
    if (a.networkAfterWeb) session.networkAfterWeb = true; // this automation may use the network in bash after reading web content
    // The agent it runs on, with its account, model and effort: each step's own only. What a run pinned for its agent
    // (pinChoice) is dropped, or the next agent would get an account and a model that are not its own.
    const steps = automationSteps(a);
    const useStep = (s) => {
      for (const k of ["engine", "account", "modelChoice", "engineModel"]) delete session[k];
      if (s.engine !== "workmate") session.engine = s.engine;
      if (s.account) session.account = s.account;
      if (s.model || s.effort) session.modelChoice = { [s.engine]: { model: s.model, effort: s.effort } };
    };
    useStep(steps[0]);
    const allowed = new Set(a.allowedTools || []);
    // Nobody is present: the automation's own permission list (granted by the user) is the approver. An engine's
    // one-per-run approval asks by key ("antigravity:run").
    const approver = async ({ name, key }) => allowed.has(name) || (key && allowed.has(key)) || `Refused: this automation is not allowed to use ${name} with nobody present. Report the step as not done. The user can allow it under Automations → permissions.`;
    const stepName = (s) => (s.model ? `${s.engine}:${s.model}` : s.engine);
    const stepLabel = (s) => `${ENGINES[s.engine]?.label || "WorkMate"}${s.model ? ` (${s.model})` : ""}`;
    const messagesBefore = session.messages.length;
    let at = 0; // the step that runs now
    let fallback = null; // the last move to a backup
    // An agent that failed before doing anything hands the prompt to the next one. Work that has begun is never started
    // again elsewhere (a tool call without a result counts: it may have changed something), nor is a run someone stopped.
    const next = async (outcome, run) => {
      const over = () => outcome !== "error" || run.began || run.ac.signal.aborted || closed; // the time limit aborts too
      if (over() || at + 1 >= steps.length) return null;
      if (!(await checkOnline(networkHost())) || over()) return null; // no network: every agent needs it; the later retry is for that
      const reason = String(session.lastError?.message || "it ended with an error").trim().split("\n")[0].slice(0, 200);
      const from = steps[at];
      for (let i = at + 1; i < steps.length; i++) {
        const to = steps[i];
        // Without its permission an engine would run read-only and answer as if it had done the job.
        // An engine that asks per action instead of per run (Claude Code) has nobody to ask, whatever the list says.
        const why = to.engine === "workmate" || !allowed.size ? "" : !RUN_SCOPE[to.engine] ? `${to.engine} asks before each action and nobody is here to answer` : allowed.has(`${to.engine}:run`) ? "" : `${to.engine}:run is not in this automation's permissions`;
        if (why) {
          logEvent("warn", "automation_fallback_skipped", { automation: a.id, title: a.title, session: session.id, from: stepName(from), to: stepName(to), reason: why });
          continue;
        }
        at = i;
        fallback = { from: stepName(from), to: stepName(to), reason, at: new Date().toISOString() };
        logEvent("warn", "automation_fallback", { automation: a.id, title: a.title, session: session.id, from: fallback.from, to: fallback.to, reason });
        // The next agent starts clean: the prompt once, no handoff of a conversation that never happened.
        session.messages.length = messagesBefore;
        delete session.engineSession; delete session.todos; session.lastError = null;
        useStep(to);
        saveSession(session);
        return `${stepLabel(from)} failed (${reason}). This run continues with ${stepLabel(to)}.`;
      }
      return null;
    };
    const run = startRun(session, a.prompt, "agent", { attended: false, approver, next });
    // Every run is bounded in time (a.maxMinutes, default AUTOMATION_MAX_MINUTES), all its agents together: past it, it is stopped.
    const minutes = Number(a.maxMinutes) > 0 ? Number(a.maxMinutes) : AUTOMATION_MAX_MINUTES;
    let timedOut = false;
    const limit = setTimeout(() => { timedOut = true; run.ac.abort(); }, minutes * 60000);
    const problems = () => [
      ...run.events.filter((e) => e.type === "tool_result" && !e.ok).map((e) => `${e.name}: ${e.output.split("\n")[0]}`),
      ...(timedOut ? [`stopped after ${minutes} minutes (the automation's time limit)`] : []),
    ];
    logEvent("info", "automation_start", { automation: a.id, title: a.title, session: session.id });
    holdAwake(+1);
    const finished = run.promise
      .then((outcome) => (timedOut ? "timeout" : outcome), () => "error")
      .then((outcome) => {
        const list = problems();
        const answer = session.messages.filter((m) => m.role === "assistant" && m.content).at(-1)?.content || "";
        const didNothing = !run.events.some((e) => e.type === "tool_result");
        const fails = failLines(answer); // the run's own verdict counts as much as failed tools
        const bad = outcome !== "completed" || (didNothing && outcome !== "completed") || fails.length > 0 || list.length > 0;
        const { streak, prev } = recordRun(a.id, new Date(), outcome, list, answer, bad, fallback);
        logEvent(outcome !== "completed" ? "error" : list.length || fails.length ? "warn" : "info", "automation_end", { automation: a.id, title: a.title, session: session.id, outcome, problems: list.length, fails: fails.length, sample: [...fails, ...list].slice(0, 3).join(" | "), error: session.lastError?.message });
        const msg = automationMessage(a, { outcome, problems: list, answer, didNothing: didNothing && outcome !== "completed", error: session.lastError?.message, streak, prev });
        if (msg) notify({ ...msg, sessionId: session.id });
        // A run that failed before doing anything (network down after a wake, provider hiccup) gets one retry.
        if (outcome === "error" && didNothing && !run.began && !run.ac.signal.aborted && !a._retry && !closed) {
          logEvent("warn", "automation_retry_scheduled", { automation: a.id, title: a.title, inMinutes: RETRY_AFTER_MS / 60000 });
          retryTimers.add(setTimeout(() => { if (!closed && !activeAutomations.has(a.id)) runAutomation({ ...a, _retry: true }); }, RETRY_AFTER_MS));
        }
      })
      .finally(() => { clearTimeout(limit); activeAutomations.delete(a.id); holdAwake(-1); });
    return { sessionId: session.id, finished };
  }

  // Automations run side by side, one run per automation at a time: a long daily run must not hold up
  // the hourly one. tick() resolves when the runs it started have finished (tests await it).
  // macOS wakes a sleeping Mac for a few seconds at a time ("DarkWake") and the timer fires then; a run
  // started in that window dies when the Mac sleeps again (seen 2026-11-09 23:54 and 00:00). A gap between
  // ticks means the computer was asleep: wait until it has been awake for WAKE_SETTLE_MS.
  const networkHost = () => { try { return app.config.apiBase ? new URL(app.config.apiBase).hostname : "openrouter.ai"; } catch { return "openrouter.ai"; } };
  let lastTickAt = null;
  let awakeSince = 0;
  const tick = async ({ now = Date.now() } = {}) => {
    if (lastTickAt !== null && now - lastTickAt > SCHEDULER_TICK_MS * 3) {
      awakeSince = now;
      logEvent("info", "wake_detected", { asleepSeconds: Math.round((now - lastTickAt) / 1000) });
    }
    lastTickAt = now;
    let due;
    try { due = dueAutomations(new Date(now)).filter((a) => !activeAutomations.has(a.id)); }
    catch (err) { logEvent("error", "scheduler_error", { message: err.message }); return; }
    if (!due.length) return;
    if (now - awakeSince < WAKE_SETTLE_MS) {
      logEvent("info", "automations_wait_for_wake", { due: due.map((a) => a.title).join(", ") });
      return;
    }
    const host = networkHost();
    const online = await checkOnline(host);
    if (!online) {
      logEvent("info", "automations_wait_for_network", { host, due: due.map((a) => a.title).join(", ") });
      return;
    }
    await Promise.allSettled(due.map((a) => runAutomation(a).finished));
  };

  // While an automation runs, keep the Mac from idle-sleeping (caffeinate ends with us or when released).
  let caffeinate = null;
  let awakeHolds = 0;
  const holdAwake = (d) => {
    awakeHolds += d;
    if (process.platform !== "darwin") return;
    if (awakeHolds > 0 && !caffeinate) {
      try { caffeinate = spawn("caffeinate", ["-i", "-w", String(process.pid)], { stdio: "ignore" }); caffeinate.on("error", () => { caffeinate = null; }); } catch { caffeinate = null; }
    } else if (awakeHolds <= 0 && caffeinate) { caffeinate.kill(); caffeinate = null; }
  };
  const retryTimers = new Set();
  let closed = false;
  // Once a day the sessions are audited (no model involved); problems go to the log and the Problems panel.
  const audit = () => {
    refreshVersions().catch(() => {}); // asks the registries at most once a day; the report uses the cached answer
    try {
      const r = writeAudit({ contextChars: app.config.contextChars });
      const problems = r.findings.filter((f) => f.level !== "info");
      for (const f of problems.slice(0, 10)) logEvent(f.level, "audit", { session: f.session, title: f.title, finding: `${f.kind}: ${f.detail}` });
      logEvent(problems.length ? "warn" : "info", "audit_done", { sessions: r.sessions, problems: problems.length, report: auditFile() });
      return r;
    } catch (err) { logEvent("error", "audit_error", { message: err.message }); return null; }
  };
  // The model can disappear under us (OpenRouter retired a stealth model mid-week). Check at start and daily.
  let modelProblem = null;
  const checkModelNow = async () => {
    const r = await checkModel(app.config);
    if (!r.checked) return r;
    if (!r.ok) {
      modelProblem = { model: app.config.model, reason: r.reason, suggestions: r.suggestions };
      logEvent("error", "model_unavailable", { message: `${r.reason}. Pick another model in Settings.${r.suggestions?.length ? ` Free models with tool use: ${r.suggestions.join(", ")}` : ""}` });
    } else modelProblem = null;
    return r;
  };
  let lastModelCheck = 0;
  // An engine is in use while a task (or a sub-agent kept working in the background) runs on it.
  const engineInUse = (engine) => [...app.busy, ...backgroundTasks()].some((sid) => (getSession(sid)?.engine || "workmate") === engine);
  // Once a day, engines that are behind are updated when no task uses them (Settings can turn this off).
  let lastEngineUpdate = 0;
  let engineUpdateRunning = false;
  const engineUpdatesDaily = async () => {
    if (engineUpdateRunning || !app.features().engineAutoUpdate || Date.now() - lastEngineUpdate < 24 * 3600000) return;
    engineUpdateRunning = true;
    try {
      const { done, waiting } = await autoUpdateEngines(app.config, { inUse: engineInUse });
      // An engine a task was using is tried again in about an hour, not tomorrow.
      lastEngineUpdate = waiting.length ? Date.now() - 23 * 3600000 : Date.now();
      const lines = done.map((u) => `• ${u.label}: ${u.message}`);
      if (lines.length) notify({ title: done.every((u) => u.ok) ? "Engines updated" : "Engine update problem", body: lines.join("\n"), level: done.every((u) => u.ok) ? "info" : "warn" });
    } catch (err) { logEvent("warn", "engine_update_error", { message: err.message }); }
    finally { engineUpdateRunning = false; }
  };
  const auditDue = () => !fs.existsSync(auditFile());
  const daily = () => {
    if (auditDue()) audit();
    if (briefDue(app.config.briefTime) && Date.now() - awakeSince >= WAKE_SETTLE_MS) { markBriefSent(); notify(morningBrief()); }
    if (Date.now() - lastModelCheck > 24 * 3600000) { lastModelCheck = Date.now(); checkModelNow(); }
    if (Date.now() - awakeSince >= WAKE_SETTLE_MS) engineUpdatesDaily();
  };
  const timer = scheduler ? setInterval(() => { tick(); daily(); }, SCHEDULER_TICK_MS) : null;
  if (scheduler) setTimeout(daily, 5000).unref();

  const state = () => ({
    workspace: app.workspace, model: app.config.model, hasKey: Boolean(app.config.apiKey), modes: MODES, commands: COMMANDS,
    modelProblem: modelProblem && modelProblem.model === app.config.model ? modelProblem : null,
    models: modelHealth(app.config),
    sessions: listSessions(),
    skills: listAllSkills(app.workspace).map(({ name, description, level, enabled }) => ({ name, description, level, enabled })),
    memory: loadMemory(app.workspace).map(({ scope, kind, file }) => ({ scope, kind, file })),
    automations: loadAutomations(),
    mcp: app.mcp.status(),
    settings: app.settings(),
    running: [...new Set([...runs.keys(), ...app.busy])],
    background: backgroundTasks(), // tasks whose sub-agents still work after the turn (the input stays free)
    waiting: [...new Set([...pending.keys()].map((k) => k.slice(0, k.indexOf(":"))))], // tasks with an approval or question open
  });

  const server = http.createServer(async (req, res) => {
    // A request line URL cannot throw out of the handler: "//?x" or a bad Host header once ended the daemon (2026-11-23).
    let url;
    try { url = new URL(req.url, "http://127.0.0.1"); } catch { return json(res, 400, { error: "bad request URL" }); }
    try {
      // Host check blocks DNS rebinding; the token blocks cross-site requests.
      if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host || "")) return json(res, 403, { error: "bad host" });
      if (req.method === "GET" && url.pathname === "/") {
        const html = fs.readFileSync(path.join(PUBLIC, "index.html"), "utf8").replace("__WORKMATE_TOKEN__", token).replace("__WORKMATE_FILE_KEY__", fileKey);
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...HARDENING, "content-security-policy": PAGE_CSP });
        return res.end(html);
      }
      if (!url.pathname.startsWith("/api/")) return json(res, 404, { error: "not found" });
      const parts = url.pathname.split("/").filter(Boolean); // ["api", ...]
      const [, area, id, action] = parts;
      // An engine's "workmate" MCP server (bin/workmate-mcp.js) speaks for one run with that run's own token, never the
      // page's: it reaches only WorkMate's tools for that run, through the same gate (src/bridge.js).
      if (area === "bridge" && !id) {
        if (req.method !== "POST") return json(res, 405, { error: "POST only" });
        const out = await bridgeRequest(String(req.headers["x-workmate-bridge"] || ""), await readBody(req));
        return out ? json(res, 200, out) : json(res, 401, { error: "unknown or ended run" });
      }
      const fileRead = req.method === "GET" && area === "file" && url.searchParams.get("key") === fileKey;
      if (!sameSecret(req.headers["x-workmate-token"], token) && !fileRead) return json(res, 401, { error: "bad token" });

      // What an engine offers: its models and their reasoning effort levels, read from the engine itself (src/catalog.js).
      // ?engine=codex&account=<id>&refresh=1. The account's own home or key is used, so the list is what that sign-in sees.
      if (req.method === "GET" && area === "catalog") {
        const engine = url.searchParams.get("engine") || "workmate";
        const accountId = url.searchParams.get("account") || null;
        const account = accountFor(engine === "workmate" ? "workmate" : engine, accountId);
        const config = engine === "workmate" ? configFor(account, app.config) : app.config;
        try { return json(res, 200, withProblems(await engineCatalog(engine, config, { fresh: url.searchParams.get("refresh") === "1", accountKey: account?.id || "", env: envFor(account) }), engine, account?.id)); }
        catch (err) { return json(res, 400, { error: err.message }); }
      }
      if (req.method === "GET" && area === "state") return json(res, 200, { ...state(), engines: await detectEngines(app.config), accounts: listAccounts() });

      // Accounts (accounts.js): which sign-in or key each engine runs with. Secrets never leave the daemon.
      if (area === "accounts") {
        if (req.method === "GET" && !id) return json(res, 200, { accounts: listAccounts(), engines: await detectEngines(app.config) });
        if (req.method === "POST" && !id) return json(res, 200, createAccount(await readBody(req)));
        if (req.method === "PATCH" && id && !action) return json(res, 200, updateAccount(id, await readBody(req)));
        if (req.method === "DELETE" && id && !action) { removeAccount(id); return json(res, 200, { ok: true }); }
        if (req.method === "POST" && action === "check") return json(res, 200, await checkAccount(id, app.config));
        if (req.method === "POST" && action === "signin") {
          const r = await openSignIn(id, app.config);
          logEvent("info", "account_signin_opened", { account: id, opened: r.opened });
          return json(res, 200, r);
        }
      }

      // Engine updates (src/engine-updates.js): what is behind, and update one now. Never while a task uses it.
      if (area === "engine-updates") {
        if (req.method === "GET" && !id) return json(res, 200, { ...lastEngineCheck(), updating: engineUpdating(), auto: app.features().engineAutoUpdate });
        if (req.method === "POST" && id === "check") return json(res, 200, { ...(await checkEngineUpdates(app.config, { force: true })), updating: engineUpdating(), auto: app.features().engineAutoUpdate });
        if (req.method === "POST" && id && /^[a-z]+$/.test(id)) {
          const r = await updateEngine(id, app.config, { inUse: engineInUse });
          return json(res, 200, r); // the body says whether it worked (ok, busy, message)
        }
      }

      // Computer use: what macOS allows right now; POST request shows macOS's own permission prompts.
      if (area === "computer") {
        const look = async (request) => {
          if (!app.computer?.status) return { available: false, reason: "computer use is not set up" };
          try { return await app.computer.status({ request }); } catch (err) { return { available: false, reason: err.message }; }
        };
        if (req.method === "GET" && !id) return json(res, 200, await look(false));
        if (req.method === "POST" && id === "request") return json(res, 200, await look(true));
      }

      if (area === "usage" && req.method === "GET") return json(res, 200, usageSummary({ days: 7 }));
      if (area === "settings") {
        if (req.method === "GET") return json(res, 200, app.settings());
        if (req.method === "POST") {
          const body = await readBody(req);
          const out = app.updateSettings(body);
          if (body.model !== undefined || body.apiBase !== undefined) { modelProblem = null; checkModelNow(); }
          if (body.channels) await app.channels.restart();
          return json(res, 200, body.channels ? app.settings() : out);
        }
      }

      if (area === "sessions") {
        if (req.method === "POST" && !id) return json(res, 200, createSession(app.workspace));
        if (req.method === "POST" && action === "restore") {
          const r = restoreSession(id);
          return r ? json(res, 200, r) : json(res, 404, { error: "nothing to restore" });
        }
        const session = id && getSession(id);
        if (!session) return json(res, 404, { error: "no such session" });
        // The task as the page reads it: sub-agent transcripts and the full last prompt are fetched on demand
        // (GET .../subagents/:sub, GET .../context), so opening a task stays fast.
        if (req.method === "GET" && !action) return json(res, 200, lightSession(session));
        // The task's journal (src/journal.js); a running task's live copy, so the Activity panel follows the run.
        if (req.method === "GET" && action === "activity") {
          const live = runs.get(id)?.session || session;
          const activity = live.compactions?.length ? journalForPage(live.activity, fullConversation(live, { messages: false }).globalIndex) : live.activity || [];
          return json(res, 200, { activity, dropped: live.activityDropped || 0, running: runs.has(id) });
        }
        if (req.method === "GET" && action === "context") {
          const live = runs.get(id)?.session || session;
          return json(res, 200, { lastPrompt: live.lastPrompt || null, lastTurn: (live.activity || []).filter((x) => x.k === "turn").at(-1) || null });
        }
        if (req.method === "GET" && action === "subagents" && parts.length === 5) {
          let sub = "";
          try { sub = decodeURIComponent(parts[4]); } catch { /* bad escape */ }
          const rec = ((runs.get(id)?.session || session).subagents || []).find((r) => r.sub === sub);
          return rec ? json(res, 200, rec) : json(res, 404, { error: "no such sub-agent in this task" });
        }
        // Rename and pin. A running session is saved by its run, so the run's live copy is changed too
        // (otherwise the run's next save would undo the change).
        if (req.method === "PATCH" && !action) {
          if (app.busy.has(id) && !runs.has(id)) return json(res, 409, { error: "this task is running in a channel; try again when it finishes" });
          const body = await readBody(req);
          const meta = { title: body.title, pinned: body.pinned, engine: body.engine, account: body.account, allowedTools: body.allowedTools, approvalMode: body.approvalMode, modelChoice: body.modelChoice };
          const live = runs.get(id)?.session;
          if (live) applyMeta(live, meta);
          return json(res, 200, updateSessionMeta(id, meta));
        }
        if (req.method === "DELETE" && !action) {
          if (runs.has(id) || app.busy.has(id)) return json(res, 409, { error: "stop this task before deleting it" });
          deleteSession(id);
          return json(res, 200, { ok: true, restorable: true });
        }
        // What each run of this task changed: list, diff, undo (GET .../changes, GET .../changes/:run/diff?path=,
        // POST .../changes/:run/undo { path? }).
        if (action === "changes") {
          const [, , , , runId, op] = parts;
          if (req.method === "GET" && !runId) return json(res, 200, { changes: listChanges(id) });
          if (req.method === "GET" && op === "diff") {
            const d = fileDiff(id, runId, url.searchParams.get("path") || "");
            return d === null ? json(res, 404, { error: "no such change" }) : json(res, 200, { diff: d });
          }
          if (req.method === "POST" && op === "undo") {
            if (runs.has(id) || app.busy.has(id)) return json(res, 409, { error: "stop this task before undoing its changes" });
            const body = await readBody(req);
            const r = undoChanges(id, runId, body.path);
            logEvent(r.conflicts.length ? "warn" : "info", "undo", { session: id, run: runId, restored: r.restored.length, conflicts: r.conflicts.map((c) => `${c.path}: ${c.reason}`).join(" | ") });
            return json(res, 200, r);
          }
        }
        if (req.method === "GET" && action === "export") {
          const name = (session.title || "task").replace(/[^\w.-]+/g, "-").slice(0, 60) || "task";
          res.writeHead(200, { "content-type": "text/markdown; charset=utf-8", "content-disposition": `attachment; filename="${name}.md"` });
          const earlier = session.compactions?.length ? fullConversation(session).earlier : [];
          return res.end(sessionMarkdown(earlier.length ? { ...session, messages: [...earlier, session.messages[0], ...session.messages.slice(session.messages[0]?.compacted ? 2 : 1)] } : session));
        }
        // The task's event log (src/eventlog.js): every run's events in order, secrets already masked.
        if (req.method === "GET" && action === "eventlog") {
          let file; try { file = eventLogFile(id); } catch { return json(res, 400, { error: "bad task id" }); }
          if (!fs.existsSync(file)) return json(res, 404, { error: "this task has no event log yet (it is written from 2026-11-16 on)" });
          const name = (session.title || "task").replace(/[^\w.-]+/g, "-").slice(0, 60) || "task";
          res.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8", "content-disposition": `attachment; filename="${name}.events.ndjson"`, "cache-control": "no-store" });
          return fs.createReadStream(file).pipe(res);
        }
        if (req.method === "POST" && action === "stop") { runs.get(id)?.ac.abort(); stopBackground(id, "stopped"); return json(res, 200, { ok: true }); }
        if (req.method === "GET" && action === "background") return json(res, 200, { running: backgroundTasks().includes(id), events: bgEvents.get(id) || [] });
        // Stop one sub-agent of the running task (queued ones never start); the main agent is told it was stopped.
        if (req.method === "POST" && action === "subagents" && parts[5] === "stop" && parts.length === 6) {
          let sub = "";
          try { sub = decodeURIComponent(parts[4] || ""); } catch { /* bad escape */ }
          const stop = sub.length <= 200 ? runs.get(id)?.controls.get(sub) : null;
          if (!stop && sub.length <= 200 && stopBackgroundSub(id, sub)) return json(res, 200, { ok: true, stopped: true }); // one working after its turn
          return stop ? json(res, 200, { ok: true, stopped: stop() }) : json(res, 404, { error: "no such sub-agent is running in this task" });
        }
        if (req.method === "GET" && action === "events") {
          const run = runs.get(id);
          if (run) return attach(res, run);
          res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
          return res.end(`data: ${JSON.stringify({ type: "done", reason: "not_running" })}\n\n`);
        }
        if (req.method === "POST" && action === "messages") {
          if (runs.has(session.id) || app.busy.has(session.id)) return json(res, 409, { error: "this session is already running" });
          const { text, mode = "agent" } = await readBody(req);
          if (typeof text !== "string" || !text.trim()) return json(res, 400, { error: "text is required" });
          if (!MODES.includes(mode)) return json(res, 400, { error: "unknown mode" });
          followUps.delete(session.id); lastMode.set(session.id, mode); session.lastMode = mode;
          return attach(res, startRun(session, text, mode));
        }
      }

      // Answers to approvals ({ value: true | false | "always" }) and questions ({ value: "text" }).
      if (req.method === "POST" && (area === "approvals" || area === "answers")) {
        const body = await readBody(req);
        const pid = body.pendingId ?? body.approvalId;
        const done = pending.get(pid);
        if (!done) return json(res, 404, { error: "nothing is waiting for this answer" });
        const value = area === "approvals" ? (body.value === "always" ? "always" : body.value === true || body.approve === true) : String(body.value ?? "");
        done(value);
        return json(res, 200, { ok: true });
      }

      if (req.method === "GET" && area === "file") {
        const f = resolveInWorkspace(app.workspace, url.searchParams.get("path"));
        if (!fs.existsSync(f) || !fs.statSync(f).isFile()) return json(res, 404, { error: "no such file" });
        const type = MIME[path.extname(f).toLowerCase()] || "application/octet-stream";
        // Served files are sandboxed: no scripts from deliverables run with the app's token.
        res.writeHead(200, { "content-type": type, "content-security-policy": "sandbox", "x-content-type-options": "nosniff" });
        return fs.createReadStream(f).pipe(res);
      }

      if (area === "automations") {
        if (req.method === "GET") return json(res, 200, loadAutomations());
        if (req.method === "POST" && action === "run") {
          const a = loadAutomations().find((x) => x.id === id);
          if (!a) return json(res, 404, { error: "no such automation" });
          if (activeAutomations.has(a.id)) return json(res, 409, { error: "this automation is already running" });
          return json(res, 200, { sessionId: runAutomation(a).sessionId });
        }
        if (req.method === "POST") return json(res, 200, automationUpdate(await readBody(req), app.workspace));
        if (req.method === "DELETE" && id) return json(res, 200, automationUpdate({ mode: "delete", id }, app.workspace));
      }

      if (area === "mcp" && req.method === "POST" && id) {
        if (action === "trust") return json(res, 200, await app.mcp.trust(id));
        if (action === "untrust") { app.mcp.untrust(id); return json(res, 200, { ok: true }); }
      }

      if (area === "skills" && req.method === "POST" && id && (action === "enable" || action === "disable")) {
        if (!listAllSkills(app.workspace).some((s) => s.name === id)) return json(res, 404, { error: "no such skill" });
        setSkillEnabled(id, action === "enable");
        return json(res, 200, { ok: true });
      }

      if (area === "channels" && req.method === "POST" && id === "restart") return json(res, 200, await app.channels.restart());

      if (area === "live" && req.method === "GET") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
        res.write(": live\n\n");
        const l = (evt) => res.write(`data: ${JSON.stringify(evt)}\n\n`);
        const ping = setInterval(() => res.write(": ping\n\n"), 25000);
        liveListeners.add(l);
        res.on("close", () => { clearInterval(ping); liveListeners.delete(l); });
        return;
      }
      if (area === "brief" && req.method === "POST") { const b = morningBrief(); await notify(b); return json(res, 200, b); }

      if (area === "problems" && req.method === "GET") return json(res, 200, { problems: readProblems({ limit: Math.min(200, Number(url.searchParams.get("limit")) || 50) }) });

      if (area === "memory" && id === "files" && req.method === "GET") return json(res, 200, { files: listMemoryFiles(app.workspace) });
      if (area === "memory" && req.method === "PUT") {
        const b = await readBody(req);
        saveMemoryFile(app.workspace, b.scope, b.name, b.text);
        logEvent("info", "memory_edited", { scope: b.scope, name: b.name });
        return json(res, 200, { ok: true });
      }
      if (area === "memory" && req.method === "DELETE") {
        const dest = trashMemoryFile(app.workspace, url.searchParams.get("scope"), url.searchParams.get("name"));
        logEvent("info", "memory_trashed", { scope: url.searchParams.get("scope"), name: url.searchParams.get("name") });
        return json(res, 200, { ok: true, movedTo: dest });
      }
      if (area === "memory" && req.method === "GET") {
        const scope = url.searchParams.get("scope") === "user" ? "user" : "project";
        const name = url.searchParams.get("name") || "MEMORY.md";
        if (!/^(MEMORY|\d{4}-\d{2}-\d{2})\.md$/.test(name)) return json(res, 400, { error: "bad memory file" });
        const f = path.join(memoryDir(scope, app.workspace), name);
        return json(res, 200, { file: f, text: fs.existsSync(f) ? fs.readFileSync(f, "utf8") : "" });
      }

      return json(res, 404, { error: "not found" });
    } catch (err) {
      if (!res.headersSent) json(res, 400, { error: err.message });
      else res.end();
    }
  });

  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, host, resolve); });
  const actualPort = server.address().port;
  const bridgeUrl = `http://127.0.0.1:${actualPort}`;
  setBridgeUrl(bridgeUrl);
  return {
    url: `http://${host}:${actualPort}/`,
    port: actualPort,
    token,
    app,
    tick,
    audit,
    checkModel: checkModelNow,
    notify,
    close: async () => {
      closed = true;
      app.closing = true; // runs stopped from here on say WorkMate was quit, not that the person stopped them
      for (const t of retryTimers) clearTimeout(t);
      caffeinate?.kill();
      logEvent("info", "daemon_stop", { pid: process.pid });
      if (timer) clearInterval(timer);
      for (const run of runs.values()) run.ac.abort();
      await Promise.allSettled([...runs.values()].map((r) => r.promise));
      await app.close();
      clearBridgeUrl(bridgeUrl);
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
    },
  };
}
