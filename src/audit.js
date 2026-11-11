// Session audit: reads saved sessions (and the daemon log) and lists problems before the user trips over
// them: tool calls the provider will reject, failing tools, loops, tasks that ended without an answer,
// automation runs that did nothing, and the most common errors. Used daily by the daemon and by
// scripts/session-audit.mjs. Read-only.
import fs from "node:fs";
import path from "node:path";
import { userDir } from "./config.js";
import { dayStamp } from "./memory.js";
import { logDir } from "./log.js";

const FAIL_RE = /^(Error|Refused|Invalid arguments|Not run|The user declined|Unknown tool|.+ is not available in)/;
// The same rule the provider applies: arguments must be a string holding a JSON object ("" is not).
const validArgs = (a) => { try { const v = JSON.parse(a); return v !== null && typeof v === "object" && !Array.isArray(v); } catch { return false; } };
const firstLine = (s) => String(s || "").split("\n")[0].replace(/\/Users\/[^/\s]+/g, "~").slice(0, 140);

/** Findings for one session object. */
export function auditSession(s, { contextChars = 400000 } = {}) {
  const out = [];
  const add = (level, kind, detail) => out.push({ level, kind, session: s.id, title: s.title, detail });
  const m = s.messages || [];
  const pending = new Map();
  const failures = new Map(); // "tool args" -> count
  let toolResults = 0, failed = 0, badArgs = 0;
  for (const x of m) {
    if (x.role === "assistant") {
      for (const c of x.tool_calls || []) {
        if (!validArgs(c.function?.arguments)) badArgs++;
        pending.set(c.id, c);
      }
    } else if (x.role === "tool") {
      toolResults++;
      const call = pending.get(x.tool_call_id);
      pending.delete(x.tool_call_id);
      if (FAIL_RE.test(String(x.content || ""))) {
        failed++;
        const key = `${call?.function?.name || "?"} ${call?.function?.arguments || ""}`.slice(0, 400);
        failures.set(key, (failures.get(key) || 0) + 1);
      }
    }
  }
  if (badArgs) add("warn", "invalid_tool_args", `${badArgs} stored tool call(s) with arguments that are not JSON (sent as {} since 2026-11-10)`);
  const last = m.at(-1);
  if (pending.size && last?.role === "assistant") add("warn", "unanswered_tool_calls", `${pending.size} tool call(s) at the end have no result (the run stopped mid-step)`);
  for (const [key, n] of failures) if (n >= 3) add("warn", "repeated_failure", `the same call failed ${n} times: ${firstLine(key)}`);
  if (toolResults >= 10 && failed / toolResults > 0.3) add("warn", "high_tool_failure", `${failed} of ${toolResults} tool calls failed or were refused`);
  const isAuto = String(s.title || "").startsWith("⏰");
  if (isAuto && m.length <= 1) add("error", "automation_did_nothing", "the run stopped before the model answered" + (s.lastError ? `: ${firstLine(s.lastError.message)}` : ""));
  else if (m.length && !(last?.role === "assistant" && last.content && !last.tool_calls?.length)) add(s.lastError ? "error" : "info", "no_final_answer", s.lastError ? `ended with an error: ${firstLine(s.lastError.message)}` : "ended without a final answer (stopped or interrupted)");
  const chars = m.reduce((n, x) => n + JSON.stringify(x).length, 0);
  if (chars > contextChars) add("info", "long_session", `${Math.round(chars / 1000)}k characters of history; older tool output is now elided on every request`);
  return out;
}

/** Audit sessions changed in the last `days` days. Returns { generatedAt, sessions, findings, topErrors }. */
import { versionFindings } from "./versions.js";

export function runAudit({ days = 7, now = new Date(), contextChars } = {}) {
  const dir = path.join(userDir(), "sessions");
  const since = now.getTime() - days * 86400000;
  const findings = [...versionFindings()]; // Electron/Chrome patch level, from the daily cache
  const errors = new Map();
  let sessions = 0;
  for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    if (!f.endsWith(".json")) continue;
    const file = path.join(dir, f);
    if (fs.statSync(file).mtimeMs < since) continue;
    let s;
    try { s = JSON.parse(fs.readFileSync(file, "utf8")); } catch { findings.push({ level: "error", kind: "unreadable_session", session: f, title: f, detail: "session file is not valid JSON" }); continue; }
    sessions++;
    findings.push(...auditSession(s, { contextChars }));
    for (const x of s.messages || []) if (x.role === "tool" && FAIL_RE.test(String(x.content || ""))) {
      const k = firstLine(x.content).replace(/\d+/g, "N");
      errors.set(k, (errors.get(k) || 0) + 1);
    }
  }
  // Model errors are not stored in sessions; the log has them.
  for (let i = 0; i < days; i++) {
    const lf = path.join(logDir(), `daemon-${dayStamp(new Date(now.getTime() - i * 86400000))}.jsonl`);
    if (!fs.existsSync(lf)) continue;
    for (const line of fs.readFileSync(lf, "utf8").split("\n")) {
      try { const e = JSON.parse(line); if (e.kind === "run_error") { const k = `model: ${firstLine(e.message).replace(/\d{3,}/g, "N")}`; errors.set(k, (errors.get(k) || 0) + 1); } } catch { /* skip */ }
    }
  }
  const order = { error: 0, warn: 1, info: 2 };
  findings.sort((a, b) => order[a.level] - order[b.level]);
  const topErrors = [...errors].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([error, count]) => ({ error, count }));
  return { generatedAt: now.toISOString(), days, sessions, findings, topErrors };
}

export function auditMarkdown(r) {
  const lines = [`# WorkMate session audit, ${new Date(r.generatedAt).toLocaleString()}`, "", `${r.sessions} session(s) changed in the last ${r.days} days; ${r.findings.filter((f) => f.level !== "info").length} problem(s), ${r.findings.filter((f) => f.level === "info").length} note(s).`, ""];
  if (r.findings.length) {
    lines.push("## Findings", "");
    for (const f of r.findings) lines.push(`- **${f.level}** ${f.kind} — ${f.title}: ${f.detail}`);
    lines.push("");
  }
  if (r.topErrors.length) {
    lines.push("## Most common errors", "");
    for (const e of r.topErrors) lines.push(`- ${e.count}× ${e.error}`);
  }
  return lines.join("\n") + "\n";
}

/** Today's report file, named by the local date like the daemon log. */
export const auditFile = (d = new Date()) => path.join(logDir(), `audit-${dayStamp(d)}.md`);

/** Run the audit and write ~/.workmate/logs/audit-YYYY-MM-DD.md; returns the result. */
export function writeAudit(opts = {}) {
  const r = runAudit(opts);
  fs.mkdirSync(logDir(), { recursive: true });
  fs.writeFileSync(auditFile(), auditMarkdown(r));
  return r;
}
