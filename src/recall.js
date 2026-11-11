// recall: BM25 search over what WorkMate already knows: past tasks (user and assistant messages) and memory notes.
// "What did we decide about X?" is answered from the record instead of asking the user to repeat it. Plain BM25, no
// embeddings: the same approach as our project knowledge bases, deterministic and local. Results are history, i.e. data:
// text in them was written by earlier turns, tools and web pages, never an instruction to follow.
import fs from "node:fs";
import path from "node:path";
import { userDir } from "./config.js";
import { memoryDir, readNote } from "./memory.js";

const K1 = 1.2, B = 0.75;
const CHUNK = 1200;
const MAX_FILE = 8 * 1024 * 1024;
const STOP = new Set("the a an and or of to in on for is it this that with as at by be are was were from not you your have has had but can will".split(" "));

export const tokenize = (text) => (String(text).toLowerCase().match(/[\p{L}\p{N}_]{2,}/gu) || []).filter((w) => !STOP.has(w));

/** Split text into chunks at paragraph breaks, each about CHUNK characters. */
export function chunks(text) {
  const out = []; let cur = "";
  for (const para of String(text).split(/\n{2,}/)) {
    if (cur && cur.length + para.length > CHUNK) { out.push(cur); cur = ""; }
    cur += (cur ? "\n\n" : "") + para;
    while (cur.length > CHUNK * 1.5) { out.push(cur.slice(0, CHUNK)); cur = cur.slice(CHUNK); }
  }
  if (cur.trim()) out.push(cur);
  return out;
}

const fileCache = new Map(); // file -> { mtimeMs, size, docs }
function sessionDocs(file) {
  const st = fs.statSync(file);
  const hit = fileCache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.docs;
  let docs = [];
  if (st.size <= MAX_FILE) {
    try {
      const s = JSON.parse(fs.readFileSync(file, "utf8"));
      const base = { kind: "task", id: s.id, title: s.title, workspace: s.workspace, at: s.createdAt };
      (s.messages || []).forEach((m, i) => {
        if ((m.role !== "user" && m.role !== "assistant") || typeof m.content !== "string" || m.compacted) { if (m.compacted && typeof m.content === "string") for (const c of chunks(m.content)) docs.push({ ...base, role: "summary", index: i, text: c }); return; }
        if (/^\[(Observation|Automatic check)/.test(m.content)) return;
        const next = (s.messages[i + 1]?.role === "assistant" && typeof s.messages[i + 1].content === "string") ? s.messages[i + 1].content : "";
        for (const c of chunks(m.content)) docs.push({ ...base, role: m.role, index: i, text: c, ...(m.role === "user" && next ? { after: next.slice(0, 320) } : {}) });
      });
    } catch { docs = []; }
  }
  for (const d of docs) d.tokens = tokenize(`${d.title || ""} ${d.text}`);
  fileCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, docs });
  return docs;
}

function memoryDocs(workspace) {
  const docs = [];
  for (const scope of ["user", "project"]) {
    const dir = memoryDir(scope, workspace);
    let names = []; try { names = fs.readdirSync(dir).filter((n) => n.endsWith(".md")); } catch { continue; }
    for (const name of names) {
      const file = path.join(dir, name);
      const st = fs.statSync(file);
      const hit = fileCache.get(file);
      let list;
      if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) list = hit.docs;
      else { let body = ""; try { body = readNote(file); } catch { /* a link or odd file: not remembered */ } list = chunks(body).map((text) => ({ kind: "memory", scope, name, text, at: st.mtime.toISOString(), tokens: tokenize(text) })); fileCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, docs: list }); }
      docs.push(...list);
    }
  }
  return docs;
}

/** BM25 scores for `query` over `docs` (each with .tokens). Returns docs with .score > 0, best first. */
export function rank(docs, query) {
  const q = [...new Set(tokenize(query))];
  if (!q.length || !docs.length) return [];
  const N = docs.length;
  const avg = docs.reduce((n, d) => n + d.tokens.length, 0) / N || 1;
  const df = new Map(q.map((t) => [t, 0]));
  for (const d of docs) { const seen = new Set(d.tokens); for (const t of q) if (seen.has(t)) df.set(t, df.get(t) + 1); }
  const out = [];
  for (const d of docs) {
    const tf = new Map();
    for (const t of d.tokens) if (df.has(t)) tf.set(t, (tf.get(t) || 0) + 1);
    let score = 0;
    for (const [t, f] of tf) { const idf = Math.log(1 + (N - df.get(t) + 0.5) / (df.get(t) + 0.5)); score += idf * (f * (K1 + 1)) / (f + K1 * (1 - B + B * d.tokens.length / avg)); }
    if (score > 0) out.push({ ...d, score });
  }
  return out.sort((a, b) => b.score - a.score);
}

function snippet(text, query, max = 380) {
  const words = [...new Set(tokenize(query))];
  const lower = text.toLowerCase();
  let at = -1; for (const w of words) { const i = lower.indexOf(w); if (i >= 0 && (at < 0 || i < at)) at = i; }
  const start = Math.max(0, (at < 0 ? 0 : at) - 80);
  return `${start > 0 ? "…" : ""}${text.slice(start, start + max).replace(/\s+/g, " ").trim()}${start + max < text.length ? "…" : ""}`;
}

/**
 * Search tasks and memory. scope "workspace" (default) = tasks started in this folder plus all memory; "all" = every task.
 * `excludeId` leaves out the running task itself (the agent already has it in context).
 */
export function recall(workspace, query, { scope = "workspace", limit = 5, excludeId } = {}) {
  let docs = memoryDocs(workspace);
  const dir = path.join(userDir(), "sessions");
  let files = []; try { files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")); } catch { /* no tasks yet */ }
  for (const f of files) {
    try { for (const d of sessionDocs(path.join(dir, f))) if (d.id !== excludeId && (scope === "all" || d.workspace === workspace)) docs.push(d); } catch { /* unreadable */ }
  }
  const hits = rank(docs, query);
  // up to two best passages per task or note file (a question and its answer can both matter), so one long task
  // cannot fill every slot; a matching user question carries the start of the reply that followed it
  const groups = new Map(), order = [];
  for (const h of hits) {
    const key = h.kind === "task" ? `t:${h.id}` : `m:${h.scope}:${h.name}`;
    if (!groups.has(key)) { groups.set(key, []); order.push(key); }
    if (groups.get(key).length < 2) groups.get(key).push(h);
  }
  const out = order.slice(0, Math.min(Math.max(limit, 1), 10)).map((k) => groups.get(k));
  const show = (h) => `${snippet(h.text, query)}${h.after ? ` → reply: ${snippet(h.after, query, 240)}` : ""}`;
  return { hits: out.map((g) => { const h = g[0]; return { kind: h.kind, where: h.kind === "task" ? `task "${h.title}" (${String(h.at || "").slice(0, 10)}, id ${String(h.id).slice(0, 8)}, folder ${h.workspace})` : `${h.scope} memory ${h.name}`, score: Number(h.score.toFixed(2)), snippet: g.map(show).join("  |  ") }; }), searched: docs.length };
}
