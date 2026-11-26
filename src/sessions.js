// Conversation sessions persisted as JSON under ~/.workmate/sessions.
import { cleanChoice } from "./catalog.js";
import crypto from "node:crypto";
import fs from "node:fs";
import { stringifyRedacted, REDACT_VERSION } from "./redact.js";
import path from "node:path";
import { userDir } from "./config.js";

const dir = () => path.join(userDir(), "sessions");
const ID_RE = /^[a-z0-9-]{8,64}$/;

export function createSession(workspace, title = "New task") {
  const s = { id: crypto.randomUUID(), title, workspace, createdAt: new Date().toISOString(), messages: [], todos: [] };
  saveSession(s);
  return s;
}

/**
 * The fields to change when a task moves to another folder. An engine's own conversation is tied to the folder it ran
 * in (resume fails elsewhere), so it starts fresh and is handed the task's earlier messages instead.
 */
export function rebindWorkspace(session, workspace) {
  return { workspace, engineSession: null };
}

export function getSession(id) {
  if (!ID_RE.test(id)) return null;
  const f = path.join(dir(), `${id}.json`);
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : null;
}

// The stored task's format. 1: the shape before versioning (no field); 2: carries `v`. A reader meeting a higher number
// than it knows refuses to rewrite the file (an older WorkMate must not drop fields a newer one added).
export const SESSION_VERSION = 2;

export function saveSession(s) {
  if (Number(s.v) > SESSION_VERSION) throw new Error(`this task was saved by a newer WorkMate (format ${s.v}); not overwriting it`);
  s.v = SESSION_VERSION;
  fs.mkdirSync(dir(), { recursive: true });
  const f = path.join(dir(), `${s.id}.json`);
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, stringifyRedacted(s, 1), { mode: 0o600 });
  fs.renameSync(tmp, f);
}

// Summaries keyed by file, reused while the file's mtime and size are unchanged: the page asks for the
// list every 15 s and sessions grow to megabytes, so re-parsing all of them each time does not scale.
const summaries = new Map(); // file -> { mtimeMs, size, summary }

export function listSessions() {
  if (!fs.existsSync(dir())) return [];
  const seen = new Set();
  const out = [];
  for (const f of fs.readdirSync(dir())) {
    if (!f.endsWith(".json")) continue;
    const file = path.join(dir(), f);
    seen.add(file);
    let st;
    try { st = fs.statSync(file); } catch { continue; }
    const hit = summaries.get(file);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) { if (hit.summary) out.push(hit.summary); continue; }
    let summary = null;
    try {
      const s = JSON.parse(fs.readFileSync(file, "utf8"));
      summary = {
        id: s.id, title: s.title, workspace: s.workspace, createdAt: s.createdAt,
        updatedAt: new Date(st.mtimeMs).toISOString(), pinned: Boolean(s.pinned),
        automation: String(s.title || "").startsWith("⏰"), messages: (s.messages || []).length, engine: s.engine || "workmate", account: s.account || null,
        ...(s.running ? { running: true } : {}),
      };
    } catch { /* unreadable: listed as nothing, retried when it changes */ }
    summaries.set(file, { mtimeMs: st.mtimeMs, size: st.size, summary });
    if (summary) out.push(summary);
  }
  for (const k of summaries.keys()) if (!seen.has(k)) summaries.delete(k);
  // Pinned first, then the most recently active.
  return out.sort((a, b) => (b.pinned - a.pinned) || b.updatedAt.localeCompare(a.updatedAt));
}

/**
 * Runs that were in progress when WorkMate last stopped (crash, kill, power loss, the Mac shutting down) are marked
 * on their task, so none ends silently: a journal end "interrupted" and lastError say what happened. A run still
 * alive in a running process is left alone (its pid answers). Seen 2026-11-09: four automation runs ended with only
 * the prompt and no reason.
 */
export function markInterruptedRuns(now = new Date()) {
  const alive = (pid) => { if (!pid) return false; if (pid === process.pid) return true; try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
  const out = [];
  for (const sum of listSessions()) {
    if (!sum.running) continue;
    const s = getSession(sum.id);
    if (!s?.running || alive(s.running.pid)) continue;
    const since = s.running.since;
    const at = now.toISOString();
    (s.activity ||= []).push({ at, m: s.running.m ?? (s.messages || []).length, k: "end", reason: "interrupted", why: "WorkMate stopped while this ran (quit, crash or the Mac shut down)" });
    s.lastError = { at, message: `Interrupted: WorkMate stopped while this was running (started ${since}). It was quit, crashed or the Mac shut down, and the run did not finish.` };
    delete s.running;
    saveSession(s);
    out.push({ id: s.id, title: s.title, since });
  }
  return out;
}

const trashDir = () => path.join(userDir(), "trash", "sessions");
export const TRASH_DAYS = 30;

/** Rename or pin a saved session. Returns the updated session, or null when there is none. */
export function updateSessionMeta(id, { title, pinned, engine, account, allowedTools, approvalMode, modelChoice } = {}) {
  const s = getSession(id);
  if (!s) return null;
  applyMeta(s, { title, pinned, engine, account, allowedTools, approvalMode, modelChoice });
  // The list is ordered by activity (file time); renaming or pinning is not activity, so keep the old time.
  const f = path.join(dir(), `${id}.json`);
  const before = fs.statSync(f).mtime;
  saveSession(s);
  fs.utimesSync(f, new Date(), before);
  return s;
}

/** Engines a task can run on: "workmate" and every engine in ENGINES (engines.js; a test keeps the two equal). */
export const SESSION_ENGINES = ["workmate", "claude", "codex", "antigravity", "workbuddy", "copilot", "opencode"];

/** Validate and apply title/pinned to a session object (also used on a running session's live object). */
export function applyMeta(s, { title, pinned, engine, account, allowedTools, approvalMode, modelChoice } = {}) {
  // The task's model and reasoning effort for one engine ({ engine, model, effort }; both empty: back to the defaults).
  if (modelChoice !== undefined && modelChoice !== null) {
    const c = cleanChoice(modelChoice);
    const all = { ...(s.modelChoice || {}) };
    if (c.model || c.effort) all[c.engine] = { ...(c.model ? { model: c.model } : {}), ...(c.effort ? { effort: c.effort } : {}) };
    else delete all[c.engine];
    s.modelChoice = Object.keys(all).length ? all : undefined;
  }
  // The task's permission mode is the person's explicit choice in the window (null: back to the Settings default).
  if (approvalMode !== undefined) {
    if (approvalMode !== null && !["ask", "auto_edit", "auto"].includes(approvalMode)) throw new Error("approvalMode must be ask, auto_edit or auto");
    s.approvalMode = approvalMode || undefined;
  }
  // "Always allow" can only be taken back here, never widened: granting stays an answer to an approval card.
  if (allowedTools !== undefined) {
    if (!Array.isArray(allowedTools) || allowedTools.some((t) => typeof t !== "string")) throw new Error("allowedTools must be a list of tool names");
    const now = s.allowedTools || [];
    const extra = allowedTools.filter((t) => !now.includes(t));
    if (extra.length) throw new Error(`allowedTools can only be narrowed here (not allowed yet: ${extra.join(", ").slice(0, 200)})`);
    s.allowedTools = now.filter((t) => allowedTools.includes(t));
  }
  // Both checked before either changes: a refused engine must not leave the task on the new account.
  if (account !== undefined && account !== null && !/^[a-z]+(:system|:settings|-[0-9a-f]{6})$/.test(String(account))) throw new Error("unknown account");
  if (engine !== undefined && !SESSION_ENGINES.includes(engine)) throw new Error(`engine must be one of ${SESSION_ENGINES.join(", ")}`);
  if (account !== undefined) s.account = account || undefined; // the agent session continues only within one account (engines.js)
  if (engine !== undefined && s.engine !== engine) { s.engine = engine; delete s.engineSession; } // another engine starts its own conversation
  if (title !== undefined) {
    const t = String(title).replace(/\s+/g, " ").trim();
    if (!t || t.length > 120) throw new Error("title must be 1-120 characters");
    s.title = t;
  }
  if (pinned !== undefined) s.pinned = Boolean(pinned);
  return s;
}

/** Move a session to the trash (kept TRASH_DAYS days, restorable). Returns false when there is none. */
export function deleteSession(id) {
  if (!ID_RE.test(id)) return false;
  const f = path.join(dir(), `${id}.json`);
  if (!fs.existsSync(f)) return false;
  fs.mkdirSync(trashDir(), { recursive: true });
  fs.renameSync(f, path.join(trashDir(), `${id}.json`));
  moveIfThere(eventLogFile(id), path.join(trashDir(), `${id}.events.ndjson`)); // its event log goes with it
  return true;
}

/** Bring a deleted session back. Returns the session or null. */
export function restoreSession(id) {
  if (!ID_RE.test(id)) return null;
  const t = path.join(trashDir(), `${id}.json`);
  if (!fs.existsSync(t)) return null;
  fs.mkdirSync(dir(), { recursive: true });
  const f = path.join(dir(), `${id}.json`);
  fs.renameSync(t, f);
  moveIfThere(path.join(trashDir(), `${id}.events.ndjson`), eventLogFile(id));
  fs.utimesSync(f, new Date(), new Date()); // listed by activity: a restored task shows where the user expects it
  return getSession(id);
}

/** Where a task's event log lives (src/eventlog.js): next to the task, so it is deleted and restored with it. */
export function eventLogFile(id) {
  if (!ID_RE.test(String(id))) throw new Error("bad task id");
  return path.join(dir(), `${id}.events.ndjson`);
}
function moveIfThere(from, to) { try { fs.renameSync(from, to); } catch { /* no log */ } }

/** Delete trashed sessions older than TRASH_DAYS. */
export function pruneTrash(now = Date.now()) {
  try {
    for (const f of fs.readdirSync(trashDir())) {
      const p = path.join(trashDir(), f);
      if (now - fs.statSync(p).mtimeMs > TRASH_DAYS * 86400000) fs.rmSync(p, { force: true });
    }
  } catch { /* no trash yet */ }
}

/** A session as Markdown: the user's messages, the answers, and one line per tool call. */
export function sessionMarkdown(s) {
  const out = [`# ${s.title}`, "", `Created ${s.createdAt} · workspace ${s.workspace}`, ""];
  for (const m of s.messages || []) {
    if (m.role === "user" && typeof m.content === "string") out.push(m.meta?.by === "workmate" ? `## WorkMate (automatic: ${m.meta.kind})` : "## You", "", m.content, "");
    else if (m.role === "assistant") {
      if (m.content) out.push("## WorkMate", "", m.content, "");
      for (const c of m.tool_calls || []) out.push(`- tool \`${c.function.name}\` ${String(c.function.arguments || "").slice(0, 200).replace(/\n/g, " ")}`);
      if (m.tool_calls?.length) out.push("");
    }
  }
  // What each sub-agent was asked and reported, so the export hides nothing the task did.
  if (s.subagents?.length) {
    out.push("## Sub-agents", "");
    for (const r of s.subagents) {
      out.push(`### ${r.description} (${r.status})`, "", `${r.turns ?? 0} model turns, ${r.tools ?? 0} tool steps, ${Math.round((r.ms || 0) / 1000)} s${r.usage?.input ? `, ${r.usage.input + (r.usage.output || 0)} tokens` : ""}`, "");
      if (r.prompt) out.push("Asked:", "", r.prompt, "");
      out.push(r.report || "(no report)", "");
    }
  }
  return out.join("\n");
}

/**
 * Scrub secrets out of tasks saved before masking existed, once per rule version (a marker file records it).
 * Only files that actually change are rewritten. Returns how many were changed.
 */
export function scrubStoredSessions() {
  const marker = path.join(userDir(), "scrub-state.json");
  try { if (JSON.parse(fs.readFileSync(marker, "utf8")).version === REDACT_VERSION) return 0; } catch { /* not run yet */ }
  let changed = 0;
  try {
    for (const f of fs.readdirSync(dir())) {
      if (!f.endsWith(".json")) continue;
      const file = path.join(dir(), f);
      try {
        const raw = fs.readFileSync(file, "utf8");
        const clean = stringifyRedacted(JSON.parse(raw), 1);
        if (clean === raw) continue;
        const tmp = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, clean, { mode: 0o600 });
        fs.renameSync(tmp, file);
        changed++;
      } catch { /* an unreadable file is left as it is */ }
    }
    fs.writeFileSync(marker, JSON.stringify({ version: REDACT_VERSION, at: new Date().toISOString(), changed }), { mode: 0o600 });
  } catch { /* no sessions folder yet */ }
  return changed;
}
