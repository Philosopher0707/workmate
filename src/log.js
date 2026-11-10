// The daemon's log: one JSON line per event in ~/.workmate/logs/daemon-YYYY-MM-DD.jsonl, kept 14 days.
// It records what the screen alone used to show and then lose: model errors and retries, automation
// results, scheduler decisions, daemon starts and stops. The Problems panel reads warnings and errors.
import fs from "node:fs";
import path from "node:path";
import { stringifyRedacted } from "./redact.js";
import { userDir } from "./config.js";
import { dayStamp } from "./memory.js";

export const KEEP_DAYS = 14;
const MAX_FIELD = 2000;

export const logDir = () => path.join(userDir(), "logs");
const fileFor = (d) => path.join(logDir(), `daemon-${dayStamp(d)}.jsonl`);

const clip = (v) => (typeof v === "string" && v.length > MAX_FIELD ? `${v.slice(0, MAX_FIELD)}…` : v);

/** Append one event. Never throws: a full disk must not take the agent down with it. */
export function logEvent(level, kind, data = {}) {
  try {
    fs.mkdirSync(logDir(), { recursive: true });
    const entry = { at: new Date().toISOString(), level, kind };
    for (const [k, v] of Object.entries(data)) entry[k] = clip(v);
    fs.appendFileSync(fileFor(new Date()), stringifyRedacted(entry) + "\n");
  } catch { /* logging is best effort */ }
}

/** Delete log files older than KEEP_DAYS. */
export function pruneLogs(now = new Date()) {
  try {
    const cutoff = dayStamp(new Date(now.getTime() - KEEP_DAYS * 86400000));
    for (const f of fs.readdirSync(logDir())) {
      const m = f.match(/^(?:daemon|audit)-(\d{4}-\d{2}-\d{2})\.(jsonl|md)$/);
      if (m && m[1] < cutoff) fs.rmSync(path.join(logDir(), f), { force: true });
    }
  } catch { /* nothing to prune */ }
}

/** Newest warnings and errors from the last `days` days. */
export function readProblems({ limit = 50, days = 3, now = new Date() } = {}) {
  const out = [];
  for (let i = 0; i < days && out.length < limit; i++) {
    const f = fileFor(new Date(now.getTime() - i * 86400000));
    if (!fs.existsSync(f)) continue;
    const lines = fs.readFileSync(f, "utf8").trim().split("\n").reverse();
    for (const line of lines) {
      if (out.length >= limit) break;
      try { const e = JSON.parse(line); if (e.level === "error" || e.level === "warn") out.push(e); } catch { /* torn line */ }
    }
  }
  return out;
}
