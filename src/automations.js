// Automations: one-time or recurring prompts run by the scheduler.
// Recurring schedules use a small RRULE subset:
//   FREQ=HOURLY|DAILY|WEEKLY; INTERVAL=n; BYHOUR=h; BYMINUTE=m; BYDAY=MO,TU,...
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { userDir } from "./config.js";

const file = () => path.join(userDir(), "automations.json");
const DAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
const SEARCH_LIMIT = 800; // candidate slots examined before giving up (bounded search)

export function parseRRule(rrule) {
  const out = {};
  for (const part of String(rrule || "").replace(/^RRULE:/i, "").split(";")) {
    const [k, v] = part.split("=");
    if (k && v !== undefined) out[k.trim().toUpperCase()] = v.trim().toUpperCase();
  }
  const freq = out.FREQ;
  if (!["HOURLY", "DAILY", "WEEKLY"].includes(freq)) throw new Error(`unsupported FREQ: ${freq ?? "(missing)"}; use HOURLY, DAILY or WEEKLY`);
  const num = (k, lo, hi, dflt) => {
    if (out[k] === undefined) return dflt;
    const n = Number(out[k]);
    if (!Number.isInteger(n) || n < lo || n > hi) throw new Error(`${k} must be an integer in ${lo}..${hi}`);
    return n;
  };
  const byday = out.BYDAY ? out.BYDAY.split(",").map((d) => {
    const i = DAYS.indexOf(d.trim());
    if (i < 0) throw new Error(`unknown BYDAY value: ${d}`);
    return i;
  }) : null;
  return { freq, interval: num("INTERVAL", 1, 1000, 1), hour: num("BYHOUR", 0, 23, 9), minute: num("BYMINUTE", 0, 59, 0), byday };
}

const parseDate = (s, endOfDay = false) => {
  if (!s) return null;
  const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T${endOfDay ? "23:59:59" : "00:00:00"}` : s);
  if (Number.isNaN(d.getTime())) throw new Error(`invalid date: ${s}`);
  return d;
};

/** Next run strictly after `after`, or null when the automation is finished. */
export function nextRun(a, after = new Date()) {
  const validFrom = parseDate(a.validFrom);
  const validUntil = parseDate(a.validUntil, true);
  const inWindow = (d) => (!validFrom || d >= validFrom) && (!validUntil || d <= validUntil);

  if (a.scheduleType === "once") {
    const at = parseDate(a.scheduledAt);
    if (!at) throw new Error("scheduledAt is required for a one-time automation");
    return at > after && !a.lastRunAt && inWindow(at) ? at : null;
  }
  const r = parseRRule(a.rrule);
  const anchor = parseDate(a.validFrom) || parseDate(a.createdAt) || after;
  const start = new Date(Math.max(after.getTime(), validFrom?.getTime() ?? 0));

  if (r.freq === "HOURLY") {
    const c = new Date(start); c.setMinutes(r.minute, 0, 0);
    for (let i = 0; i < SEARCH_LIMIT * 24; i++, c.setHours(c.getHours() + 1)) {
      const hours = Math.floor((c - anchor) / 3600000);
      if (c > after && inWindow(c) && hours >= 0 && hours % r.interval === 0) return new Date(c);
      if (validUntil && c > validUntil) return null;
    }
    return null;
  }
  const c = new Date(start); c.setHours(r.hour, r.minute, 0, 0);
  const anchorDay = new Date(anchor); anchorDay.setHours(0, 0, 0, 0);
  const days = r.byday ?? (r.freq === "WEEKLY" ? [anchor.getDay()] : null);
  for (let i = 0; i < SEARCH_LIMIT; i++, c.setDate(c.getDate() + 1)) {
    if (validUntil && c > validUntil) return null;
    const day = new Date(c); day.setHours(0, 0, 0, 0);
    const dayIdx = Math.round((day - anchorDay) / 86400000);
    const unit = r.freq === "WEEKLY" ? Math.floor(dayIdx / 7) : dayIdx;
    if (c <= after || !inWindow(c) || unit < 0 || unit % r.interval !== 0) continue;
    if (days && !days.includes(c.getDay())) continue;
    return new Date(c);
  }
  return null;
}

export function loadAutomations() {
  if (!fs.existsSync(file())) return [];
  return JSON.parse(fs.readFileSync(file(), "utf8"));
}

function save(list) {
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  const tmp = `${file()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(list, null, 1));
  fs.renameSync(tmp, file());
}

/** Create, update, delete or list automations. Validates before writing. */
const ENGINE_IDS = ["claude", "codex", "copilot", "antigravity", "opencode", "workbuddy"];
const EFFORT_LEVELS = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];

// One rule per field, for the automation's own agent and for its backups. Each returns the cleaned value ("" = unset).
const cleanEngine = (v) => {
  const e = String(v || "").trim();
  if (e && e !== "workmate" && !ENGINE_IDS.includes(e)) throw new Error(`engine must be one of workmate, ${ENGINE_IDS.join(", ")}`);
  return e;
};
const cleanName = (k, v) => {
  const s = String(v || "").trim();
  if (s.length > 200 || /[\u0000-\u001f]/.test(s)) throw new Error(`${k} is not valid`);
  return s;
};
const cleanEffort = (v) => {
  const s = String(v || "").trim().replace(/^default$/, "");
  if (s && !EFFORT_LEVELS.includes(s)) throw new Error(`effort must be one of ${EFFORT_LEVELS.join(", ")}`);
  return s;
};

const MAX_FALLBACKS = 5;
/** "engine[:model][ effort]": the engine ends at the first colon (model ids hold colons too), the last word is the effort. */
function parseStep(text) {
  const sp = text.lastIndexOf(" ");
  const head = sp < 0 ? text : text.slice(0, sp), effort = sp < 0 ? "" : text.slice(sp + 1);
  const i = head.indexOf(":");
  return i < 0 ? { engine: head, effort } : { engine: head.slice(0, i), model: head.slice(i + 1), effort };
}
/** The backups as stored: [{ engine, model?, effort?, account? }], from that array or from "engine[:model][ effort], ...". */
function cleanFallbacks(v) {
  const list = Array.isArray(v) ? v : typeof v === "string" || v === null ? String(v || "").split(",").map((s) => s.trim()).filter(Boolean).map(parseStep) : null;
  if (!list || list.length > MAX_FALLBACKS || list.some((f) => !f || typeof f !== "object" || Array.isArray(f))) throw new Error(`fallbacks must be at most ${MAX_FALLBACKS} of { engine, model, effort, account }`);
  return list.map((f) => {
    const step = { engine: cleanEngine(f.engine), model: cleanName("model", f.model), effort: cleanEffort(f.effort), account: cleanName("account", f.account) };
    if (!step.engine) throw new Error("fallbacks: each one needs an engine");
    return Object.fromEntries(Object.entries(step).filter(([, x]) => x));
  });
}

/** What a run tries, in order: the automation's own agent, then its backups, each once. Missing values are "". */
export function automationSteps(a) {
  const steps = [{ ...a, engine: a.engine || "workmate" }, ...(a.fallbacks || [])].map(({ engine, model = "", effort = "", account = "" }) => ({ engine, model, effort, account }));
  const seen = new Set();
  return steps.filter((s) => { const k = JSON.stringify(s); return !seen.has(k) && seen.add(k); });
}

export function automationUpdate(input, workspace) {
  const list = loadAutomations();
  const mode = input.mode || "create";
  if (mode === "list") return list;
  if (mode === "delete") {
    const next = list.filter((a) => a.id !== input.id);
    if (next.length === list.length) throw new Error(`no automation with id ${input.id}`);
    save(next);
    return { deleted: input.id };
  }
  let a;
  if (mode === "update") {
    a = list.find((x) => x.id === input.id);
    if (!a) throw new Error(`no automation with id ${input.id}`);
  } else if (mode === "create") {
    a = { id: crypto.randomUUID().slice(0, 8), createdAt: new Date().toISOString(), workspace, enabled: true, lastRunAt: null };
    list.push(a);
  } else throw new Error(`unknown mode: ${mode}`);
  for (const k of ["title", "prompt", "scheduleType", "scheduledAt", "rrule", "validFrom", "validUntil", "enabled", "workspace"]) {
    if (input[k] !== undefined) a[k] = input[k];
  }
  // Tools this automation may use with nobody present. Granted by the user (in the UI, or by approving
  // an automation_update that lists them); runs refuse every other gated tool.
  if (input.networkAfterWeb !== undefined) a.networkAfterWeb = input.networkAfterWeb === true; // default false: no network for bash once a web page was read
  if (input.notify !== undefined) {
    if (!["failures", "always", "never"].includes(input.notify)) throw new Error("notify must be failures, always or never");
    a.notify = input.notify;
  }
  if (input.maxMinutes !== undefined) {
    const m = Number(input.maxMinutes);
    if (!(Number.isInteger(m) && m >= 1 && m <= 24 * 60)) throw new Error("maxMinutes must be a whole number of minutes, 1-1440");
    a.maxMinutes = m;
  }
  if (input.allowedTools !== undefined) {
    const list = Array.isArray(input.allowedTools) ? input.allowedTools : String(input.allowedTools).split(/[\s,]+/);
    const clean = [...new Set(list.map((t) => String(t).trim()).filter(Boolean))];
    // A tool name, or "<engine>:run": that engine may change files and run commands in this automation's runs.
    if (clean.length > 30 || clean.some((t) => !/^[A-Za-z0-9_-]{1,64}$/.test(t) && !new RegExp(`^(${ENGINE_IDS.join("|")}):run$`).test(t))) throw new Error("allowedTools must be tool names (e.g. bash, edit_file) or <engine>:run (e.g. antigravity:run)");
    a.allowedTools = clean;
  }
  // Which agent does the work (owner, 2026-12-01: the research automation was meant for Antigravity, but automations
  // had no such choice and always ran on WorkMate's own model). Empty or "workmate" = WorkMate itself.
  if (input.engine !== undefined) {
    const e = cleanEngine(input.engine);
    if (!e || e === "workmate") delete a.engine; else a.engine = e;
  }
  for (const k of ["account", "model"]) {
    if (input[k] === undefined) continue;
    const v = cleanName(k, input[k]);
    if (v) a[k] = v; else delete a[k];
  }
  if (input.effort !== undefined) {
    const v = cleanEffort(input.effort);
    if (v) a.effort = v; else delete a.effort;
  }
  // Who does the work when that agent cannot start it (src/server.js runAutomation). It grants nothing: permissions stay allowedTools.
  if (input.fallbacks !== undefined) {
    const f = cleanFallbacks(input.fallbacks);
    if (f.length) a.fallbacks = f; else delete a.fallbacks;
  }
  if (!a.prompt || !a.title) throw new Error("title and prompt are required");
  if (!["once", "recurring"].includes(a.scheduleType)) throw new Error("scheduleType must be 'once' or 'recurring'");
  const n = nextRun(a); // throws on an invalid schedule
  a.nextRunAt = n ? n.toISOString() : null;
  save(list);
  return a;
}

/** Mark a run and compute the next one. */
/**
 * Record a finished run. `bad` is the caller's verdict (a failed run, failed steps, or FAIL lines in its own answer);
 * without it only the outcome and problems count. Tracks how many runs in a row went bad so a standing failure is
 * reported once, then again if it persists, then as recovered, instead of on every run. `fallback` ({ from, to, reason,
 * at }) says a backup agent did this run; without it the automation's own agent did. Returns { streak, prev }.
 */
export function recordRun(id, at = new Date(), outcome = "ok", problems = [], summary, bad, fallback) {
  const list = loadAutomations();
  const a = list.find((x) => x.id === id);
  if (!a) return { streak: 0, prev: 0 };
  const failed = bad ?? (!["ok", "completed"].includes(outcome) || problems.length > 0);
  const prev = a.failStreak || 0;
  a.failStreak = failed ? prev + 1 : 0;
  if (!failed) a.lastOkAt = at.toISOString();
  if (failed && !prev) a.failingSince = at.toISOString(); else if (!failed) delete a.failingSince;
  a.lastRunAt = at.toISOString();
  a.lastOutcome = outcome;
  if (fallback) a.lastFallback = fallback; else delete a.lastFallback;
  // Steps that failed or were refused: a run that "completed" without doing them did not succeed.
  a.lastProblems = problems.length;
  a.lastProblemSample = problems.slice(0, 3).map((p) => String(p).slice(0, 200));
  if (summary !== undefined) a.lastSummary = String(summary).slice(0, 1500); // the run's final answer, for the brief and the list
  const n = a.scheduleType === "once" ? null : nextRun(a, at);
  a.nextRunAt = n ? n.toISOString() : null;
  if (!n) a.enabled = a.scheduleType === "once" ? false : a.enabled;
  save(list);
  return { streak: a.failStreak, prev };
}

export function dueAutomations(now = new Date()) {
  return loadAutomations().filter((a) => a.enabled && a.nextRunAt && new Date(a.nextRunAt) <= now);
}

/** Check internet connectivity with a lightweight DNS lookup. */
export async function checkOnline(host = "openrouter.ai", timeoutMs = 4000) {
  try {
    const { lookup } = await import("node:dns/promises");
    await Promise.race([
      lookup(host),
      new Promise((_, reject) => setTimeout(() => reject(new Error("dns timeout")), timeoutMs)),
    ]);
    return true;
  } catch {
    return false;
  }
}

