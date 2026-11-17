// A task's event log: every run's events, appended as they happen (one JSON line each: {v, at, run, e}), next to the task
// (sessions/<id>.events.ndjson; deleted and restored with it). The task's JSON is what the page shows now; this log is
// the record of what happened, in order, for replay, audits and export. Streamed text is joined into one event per
// message, secrets are masked like the task file, and a task's log stops growing at MAX_BYTES (a last line says so).
import fs from "node:fs";
import crypto from "node:crypto";
import { EVENT_VERSION } from "./events.js";
import { eventLogFile } from "./sessions.js";
import { stringifyRedacted } from "./redact.js";

export const MAX_BYTES = 20 * 1024 * 1024;

/** Start logging one run of a task. Returns { write(e), close() }; never throws (a log must not break a run). */
export function openEventLog(sessionId, { ephemeral = false } = {}) {
  if (ephemeral) return { write: () => {}, close: () => {}, run: null };
  let file;
  try { file = eventLogFile(sessionId); } catch { return { write: () => {}, close: () => {}, run: null }; }
  const run = crypto.randomBytes(6).toString("hex");
  let size = 0;
  try { size = fs.statSync(file).size; } catch { /* new log */ }
  let full = size >= MAX_BYTES;
  // Streamed text and thinking pieces are joined: "" for the run, sub id for a sub-agent -> { type, s }.
  const text = new Map();
  const append = (e) => {
    if (full) return;
    const line = `${stringifyRedacted({ v: EVENT_VERSION, at: new Date().toISOString(), run, e })}\n`;
    try {
      if (size + line.length > MAX_BYTES) {
        full = true;
        fs.appendFileSync(file, `${JSON.stringify({ v: EVENT_VERSION, at: new Date().toISOString(), run, e: { type: "notice", message: `Event log full (${MAX_BYTES} bytes); later events are not logged.` } })}\n`, { mode: 0o600 });
        return;
      }
      fs.appendFileSync(file, line, { mode: 0o600 });
      size += line.length;
    } catch { /* see above */ }
  };
  const flush = (key) => {
    const p = text.get(key);
    if (p === undefined) return;
    text.delete(key);
    const e = p.type === "text" ? { type: "text", delta: p.s } : { type: "thinking", text: p.s };
    append(key === "" ? e : { type: "sub", sub: key, e });
  };
  const piece = (x) => (x?.type === "text" ? x.delta : x?.type === "thinking" ? x.text : undefined);
  return {
    run,
    write(e) {
      if (!e || typeof e !== "object") return;
      const key = e.type === "sub" ? e.sub : "";
      const x = e.type === "sub" ? e.e : e;
      const add = piece(x);
      if (typeof add === "string") {
        const p = text.get(key);
        if (p && p.type !== x.type) flush(key);
        const q = text.get(key) || { type: x.type, s: "" };
        q.s += add; text.set(key, q);
        return;
      }
      flush(key);
      append(e);
    },
    close() { for (const k of [...text.keys()]) flush(k); },
  };
}

/** A task's logged events, oldest first ({v, at, run, e}); torn lines are skipped. */
export function readEventLog(sessionId) {
  let raw = "";
  try { raw = fs.readFileSync(eventLogFile(sessionId), "utf8"); } catch { return []; }
  const out = [];
  for (const line of raw.split("\n")) { if (!line) continue; try { out.push(JSON.parse(line)); } catch { /* torn */ } }
  return out;
}
