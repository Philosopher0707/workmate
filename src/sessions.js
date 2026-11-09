// Conversation sessions persisted as JSON under ~/.workmate/sessions.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { userDir } from "./config.js";

const dir = () => path.join(userDir(), "sessions");
const ID_RE = /^[a-z0-9-]{8,64}$/;

export function createSession(workspace, title = "New task") {
  const s = { id: crypto.randomUUID(), title, workspace, createdAt: new Date().toISOString(), messages: [], todos: [] };
  saveSession(s);
  return s;
}

export function getSession(id) {
  if (!ID_RE.test(id)) return null;
  const f = path.join(dir(), `${id}.json`);
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : null;
}

export function saveSession(s) {
  fs.mkdirSync(dir(), { recursive: true });
  const f = path.join(dir(), `${s.id}.json`);
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(s, null, 1));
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
      summary = { id: s.id, title: s.title, workspace: s.workspace, createdAt: s.createdAt };
    } catch { /* unreadable: listed as nothing, retried when it changes */ }
    summaries.set(file, { mtimeMs: st.mtimeMs, size: st.size, summary });
    if (summary) out.push(summary);
  }
  for (const k of summaries.keys()) if (!seen.has(k)) summaries.delete(k);
  return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
