// Notifications: what an unattended run did, said where the owner will see it. Automation results become
// a short message that quotes the run's own FAIL lines; a morning brief sums up the last 24 hours from the
// log and the automation store (no model involved). Delivered to open pages (desktop notifications) and,
// when enabled, to Telegram.
import fs from "node:fs";
import path from "node:path";
import { userDir, readJsonFile, writeJsonFile } from "./config.js";
import { loadAutomations } from "./automations.js";
import { logDir } from "./log.js";
import { dayStamp } from "./memory.js";

const FAIL_LINE = /^\s*(?:[-*•]\s*)?(?:\*\*)?(FAIL|FAILED|❌)\b.*$/gim;

/** The run's own FAIL lines (as the watchdog writes them), at most `max`. */
export function failLines(text, max = 3) {
  return (String(text || "").match(FAIL_LINE) || []).map((l) => l.replace(/\*\*/g, "").trim().slice(0, 200)).slice(0, max);
}

/**
 * Whether and what to say about a finished automation run. `a.notify`: "failures" (default) | "always" | "never".
 * Returns { title, body, level } or null.
 */
export function automationMessage(a, { outcome, problems = [], answer = "", didNothing = false, error, streak, prev = 0 }) {
  const mode = a.notify || "failures";
  if (mode === "never") return null;
  const fails = failLines(answer);
  const bad = outcome !== "completed" || didNothing || fails.length > 0 || problems.length > 0;
  // A failure that stands is reported on its first run, on the third, the tenth and then daily-ish, and its end is
  // reported once: a 4-hourly watchdog that stays red must not push six notices a day. (streak undefined = every run.)
  if (mode === "failures" && streak !== undefined) {
    if (!bad && prev > 0) return { title: `✓ ${a.title}`, body: `Recovered after ${prev} failing run${prev === 1 ? "" : "s"} in a row.`, level: "info" };
    if (bad && !(streak === 1 || streak === 3 || streak === 10 || (streak > 10 && streak % 24 === 0))) return null;
  }
  if (!bad && mode !== "always") return null;
  let body;
  if (didNothing) body = `Did nothing: ${String(error || "the model did not answer").split("\n")[0].slice(0, 160)}`;
  else if (outcome === "timeout") body = `Stopped at its time limit. ${fails[0] || ""}`.trim();
  else if (outcome !== "completed") body = `Ended with ${outcome}${error ? `: ${String(error).split("\n")[0].slice(0, 160)}` : ""}`;
  else if (fails.length) body = fails.join("\n");
  else if (problems.length) body = `${problems.length} step(s) failed or were refused, e.g. ${String(problems[0]).slice(0, 140)}`;
  else body = String(answer).split("\n").filter((l) => l.trim()).slice(-3).join("\n").slice(0, 400) || "Finished.";
  if (bad && streak > 1) body = `Still failing: ${streak} runs in a row. ${body}`;
  return { title: `${bad ? "⚠ " : "✓ "}${a.title}`, body, level: bad ? "warn" : "info" };
}

const briefFile = () => path.join(userDir(), "brief-state.json");

/** True when today's brief is due at `time` ("HH:MM", local) and has not been sent. */
export function briefDue(time, now = new Date()) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(time || "").trim());
  if (!m) return false;
  const at = new Date(now); at.setHours(Number(m[1]), Number(m[2]), 0, 0);
  return now >= at && readJsonFile(briefFile(), {}).lastDay !== dayStamp(now);
}

export const markBriefSent = (now = new Date()) => writeJsonFile(briefFile(), { lastDay: dayStamp(now), at: now.toISOString() });

/** A deterministic summary of the last 24 hours: automation runs, failures, model switches, problems. */
export function morningBrief(now = new Date()) {
  const since = now.getTime() - 24 * 3600000;
  const events = [];
  for (const d of [new Date(now.getTime() - 86400000), now]) {
    const f = path.join(logDir(), `daemon-${dayStamp(d)}.jsonl`);
    if (!fs.existsSync(f)) continue;
    for (const line of fs.readFileSync(f, "utf8").split("\n")) {
      try { const e = JSON.parse(line); if (Date.parse(e.at) >= since) events.push(e); } catch { /* torn line */ }
    }
  }
  const lines = [];
  for (const a of loadAutomations()) {
    const runs = events.filter((e) => e.kind === "automation_end" && e.automation === a.id);
    if (!runs.length && !a.enabled) continue;
    const failed = runs.filter((e) => e.outcome !== "completed" || e.problems > 0 || e.fails > 0 || e.level !== "info").length;
    const fails = failLines(a.lastSummary, 2);
    const state = !runs.length ? "no runs" : failed ? `${failed} of ${runs.length} runs had problems` : `${runs.length} run(s), all fine`;
    lines.push(`• ${a.title}: ${state}${fails.length ? ` — last: ${fails.join("; ")}` : ""}${a.nextRunAt ? ` (next ${new Date(a.nextRunAt).toLocaleString([], { hour: "2-digit", minute: "2-digit", weekday: "short" })})` : ""}`);
  }
  const switches = events.filter((e) => e.kind === "model_switch");
  if (switches.length) lines.push(`• Model switched ${switches.length} time(s), e.g. ${switches.at(-1).from} → ${switches.at(-1).to} (${switches.at(-1).reason})`);
  const errors = events.filter((e) => e.level === "error" && e.kind !== "automation_end");
  if (errors.length) lines.push(`• ${errors.length} error(s) in the log, latest: ${String(errors.at(-1).message || errors.at(-1).finding || errors.at(-1).kind).split("\n")[0].slice(0, 140)}`);
  const audit = events.filter((e) => e.kind === "audit_done").at(-1);
  if (audit) lines.push(`• Session audit: ${audit.problems} problem(s) in ${audit.sessions} session(s)`);
  if (!lines.length) lines.push("• Nothing ran and nothing went wrong.");
  const bad = lines.some((l) => /problems|error\(s\)|switched/.test(l) && !/0 problem/.test(l));
  return { title: `${bad ? "⚠" : "☀"} WorkMate morning brief`, body: lines.join("\n"), level: bad ? "warn" : "info" };
}
