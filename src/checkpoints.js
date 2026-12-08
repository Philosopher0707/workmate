// Checkpoints: what each task changed in the workspace, so it can be reviewed and undone. Before a tool
// writes a file, its old content is kept; after, the new content. Contents live once each in
// ~/.workmate/checkpoints/blobs/<sha256>; each session's runs are listed in ~/.workmate/checkpoints/<id>.json.
// Undo restores the old content only if the file still holds what the task wrote: anything changed since
// (by the user or a later task) is reported as a conflict and left alone. Files changed some other way (a shell
// command, an engine's own tool) are found by comparing the workspace with its state at the turn's start (watch.js);
// a file whose old content is not known there is listed as "unknown", without a diff or undo.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { userDir, readJsonFile, writeJsonFile } from "./config.js";

const MAX_FILE = 5_000_000; // larger files are listed but not kept
const KEEP_RUNS = 30; // per session
const KEEP_DAYS = 14;
const DIFF_MAX_LINES = 2000;

const base = () => path.join(userDir(), "checkpoints");
const blobDir = () => path.join(base(), "blobs");
const listFile = (sessionId) => path.join(base(), `${sessionId}.json`);
const hash = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

function putBlob(buf) {
  const h = hash(buf);
  const f = path.join(blobDir(), h);
  if (!fs.existsSync(f)) { fs.mkdirSync(blobDir(), { recursive: true }); fs.writeFileSync(f, buf); }
  return h;
}
const getBlob = (h) => { try { return fs.readFileSync(path.join(blobDir(), h)); } catch { return null; } };

/** The current state of a file: null when absent, "big" when too large to keep, else a blob hash. */
function snapshot(abs) {
  try {
    const st = fs.statSync(abs);
    if (!st.isFile()) return null;
    if (st.size > MAX_FILE) return "big";
    return putBlob(fs.readFileSync(abs));
  } catch { return null; }
}

/** Old content to keep: read now (undefined), absent (null), or given. */
const keep = (abs, known) => (known === undefined ? snapshot(abs) : known === null ? null : known.length > MAX_FILE ? "big" : putBlob(known));

/** Records one run's file changes. */
export function createRecorder({ sessionId, workspace, prompt = "", engine = "" }) {
  const files = new Map(); // rel -> { before, after, tool, exact }
  const commands = [];
  const root = fs.realpathSync(workspace);
  const rel = (abs) => path.relative(root, abs);
  return {
    // `known`: the old content when it was learned another way (null: the file did not exist), for a write reported
    // after it happened. `exact`: the engine itself reported it, so it replaces a copy taken earlier in this run.
    before(abs, known, exact = false) {
      const r = rel(abs);
      const f = files.get(r);
      if (!f) files.set(r, { before: keep(abs, known), after: undefined, tool: null, exact });
      else if (exact && !f.exact && known !== undefined) { f.before = keep(abs, known); f.exact = true; }
    },
    after(abs, tool) { const f = files.get(rel(abs)); if (f) { f.after = snapshot(abs); f.tool = tool; } },
    // From the workspace comparison at the end of the turn (watch.js): `old` is the content when the turn started
    // (exact, replaces anything a tool reported) or undefined when not known (a tool's report, if any, stays).
    settle(abs, old, tool) {
      const r = rel(abs);
      if (r.startsWith("..")) return;
      let f = files.get(r);
      if (!f) { f = { before: old === undefined ? "unknown" : keep(abs, old), after: undefined, tool: null, exact: old !== undefined }; files.set(r, f); }
      else if (old !== undefined) { f.before = keep(abs, old); f.exact = true; }
      f.after = snapshot(abs);
      f.tool ||= tool;
    },
    /** Absolute paths recorded so far. */
    paths() { return [...files.keys()].map((r) => path.join(root, r)); },
    command(cmd) { commands.push(String(cmd).slice(0, 300)); },
    /** Save the run if it changed anything; returns its summary (or null). */
    // `unwatched`: why changes made outside tools could not be looked for this time (shown on the card).
    finish({ unwatched = null, more = 0 } = {}) {
      const changed = [...files].filter(([, f]) => f.after !== undefined && f.after !== f.before);
      if (!changed.length && !commands.length) return null;
      const run = { id: crypto.randomBytes(4).toString("hex"), at: new Date().toISOString(), prompt: String(prompt).slice(0, 120), ...(typeof engine === "string" && engine ? { engine } : {}), workspace: root, files: Object.fromEntries(changed.map(([p, f]) => [p, { before: f.before, after: f.after, tool: f.tool }])), commands, undone: {}, ...(unwatched ? { unwatched } : {}), ...(more ? { more } : {}) };
      const list = readJsonFile(listFile(sessionId), []);
      list.push(run);
      writeJsonFile(listFile(sessionId), list.slice(-KEEP_RUNS));
      return summarize(run);
    },
  };
}

// A final newline ends the last line; it does not start an empty one.
const lines = (h) => {
  if (!h || h === "big") return [];
  const t = getBlob(h)?.toString("utf8") ?? "";
  return t === "" ? [] : t.replace(/\n$/, "").split("\n");
};

/** Line counts of a change, from a longest-common-subsequence diff (cheap counts for very large files). */
function counts(before, after) {
  const a = lines(before), b = lines(after);
  if (a.length > DIFF_MAX_LINES || b.length > DIFF_MAX_LINES) return { added: Math.max(0, b.length - a.length), removed: Math.max(0, a.length - b.length), approximate: true };
  const ops = diffOps(a, b);
  return { added: ops.filter((o) => o.t === "+").length, removed: ops.filter((o) => o.t === "-").length };
}

function summarize(run) {
  return {
    id: run.id, at: run.at, prompt: run.prompt, ...(run.engine ? { engine: run.engine } : {}), commands: run.commands, watched: !run.unwatched, ...(run.unwatched ? { unwatched: run.unwatched } : {}), ...(run.more ? { more: run.more } : {}),
    files: Object.entries(run.files).map(([p, f]) => ({
      path: p, tool: f.tool, undone: Boolean(run.undone[p]),
      status: f.before === null ? "created" : f.after === null ? "deleted" : "modified",
      big: f.before === "big" || f.after === "big",
      ...(f.before === "unknown" ? { unknown: true, added: 0, removed: 0 } : counts(f.before, f.after)),
    })),
  };
}

/** Runs of a session that changed something, newest last. */
export function listChanges(sessionId) {
  return readJsonFile(listFile(sessionId), []).map(summarize);
}

/** Edit script between two line arrays: [{ t: " " | "-" | "+", line }]. */
export function diffOps(a, b) {
  const n = a.length, m = b.length;
  const w = m + 1;
  const L = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i * w + j] = a[i] === b[j] ? L[(i + 1) * w + j + 1] + 1 : Math.max(L[(i + 1) * w + j], L[i * w + j + 1]);
  const ops = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { ops.push({ t: " ", line: a[i] }); i++; j++; }
    else if (L[(i + 1) * w + j] >= L[i * w + j + 1]) ops.push({ t: "-", line: a[i++] });
    else ops.push({ t: "+", line: b[j++] });
  }
  while (i < n) ops.push({ t: "-", line: a[i++] });
  while (j < m) ops.push({ t: "+", line: b[j++] });
  return ops;
}

/** A unified diff (3 lines of context) of one file in one run. */
export function fileDiff(sessionId, runId, rel) {
  const run = readJsonFile(listFile(sessionId), []).find((r) => r.id === runId);
  const f = run?.files[rel];
  if (!f) return null;
  if (f.before === "big" || f.after === "big") return `${rel}: too large to show (over ${MAX_FILE / 1e6} MB)`;
  if (f.before === "unknown") return `${rel}: changed in this task; what it held before is not known (not in git, and no tool reported it), so there is no diff`;
  const a = lines(f.before), b = lines(f.after);
  if (a.length > DIFF_MAX_LINES || b.length > DIFF_MAX_LINES) return `${rel}: too long to diff here (${a.length} → ${b.length} lines)`;
  const ops = diffOps(a, b);
  const out = [`--- ${f.before === null ? "/dev/null" : `a/${rel}`}`, `+++ ${f.after === null ? "/dev/null" : `b/${rel}`}`];
  const keep = new Set();
  ops.forEach((o, k) => { if (o.t !== " ") for (let d = -3; d <= 3; d++) keep.add(k + d); });
  let gap = false;
  ops.forEach((o, k) => {
    if (!keep.has(k)) { gap = true; return; }
    if (gap && out.length > 2) out.push("@@ … @@");
    gap = false;
    out.push(`${o.t}${o.line}`);
  });
  return out.join("\n");
}

/**
 * Undo one file or a whole run. Restores only files that still hold what the run wrote.
 * Returns { restored: [], conflicts: [{ path, reason }], skipped: [] }.
 */
export function undoChanges(sessionId, runId, onlyPath) {
  const list = readJsonFile(listFile(sessionId), []);
  const run = list.find((r) => r.id === runId);
  if (!run) throw new Error("no such change set");
  const result = { restored: [], conflicts: [], skipped: [] };
  for (const [rel, f] of Object.entries(run.files)) {
    if (onlyPath && rel !== onlyPath) continue;
    if (run.undone[rel]) { result.skipped.push(rel); continue; }
    const abs = path.join(run.workspace, rel);
    if (path.relative(run.workspace, abs).startsWith("..")) { result.conflicts.push({ path: rel, reason: "outside the workspace" }); continue; }
    if (f.before === "big" || f.after === "big") { result.conflicts.push({ path: rel, reason: "too large to have been kept" }); continue; }
    if (f.before === "unknown") { result.conflicts.push({ path: rel, reason: "what it held before is not known, so it cannot be restored" }); continue; }
    const now = snapshot(abs);
    if (now !== f.after) { result.conflicts.push({ path: rel, reason: "changed since this task wrote it (by you or a later task); left as it is" }); continue; }
    if (f.before === null) fs.rmSync(abs, { force: true });
    else {
      const buf = getBlob(f.before);
      if (!buf) { result.conflicts.push({ path: rel, reason: "the saved copy is missing" }); continue; }
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, buf);
    }
    run.undone[rel] = new Date().toISOString();
    result.restored.push(rel);
  }
  writeJsonFile(listFile(sessionId), list);
  return result;
}

/** Drop runs older than KEEP_DAYS and contents no run refers to. */
export function pruneCheckpoints(now = Date.now()) {
  try {
    const used = new Set();
    for (const f of fs.readdirSync(base())) {
      if (!f.endsWith(".json")) continue;
      const file = path.join(base(), f);
      const list = readJsonFile(file, []).filter((r) => now - Date.parse(r.at) < KEEP_DAYS * 86400000);
      if (list.length) writeJsonFile(file, list); else fs.rmSync(file, { force: true });
      for (const r of list) for (const x of Object.values(r.files)) for (const h of [x.before, x.after]) if (h && h !== "big" && h !== "unknown") used.add(h);
    }
    for (const h of fs.existsSync(blobDir()) ? fs.readdirSync(blobDir()) : []) if (!used.has(h)) fs.rmSync(path.join(blobDir(), h), { force: true });
  } catch { /* nothing kept yet */ }
}
