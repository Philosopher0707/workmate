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

export function listSessions() {
  if (!fs.existsSync(dir())) return [];
  return fs.readdirSync(dir())
    .filter((f) => f.endsWith(".json"))
    .map((f) => {
      try {
        const s = JSON.parse(fs.readFileSync(path.join(dir(), f), "utf8"));
        return { id: s.id, title: s.title, workspace: s.workspace, createdAt: s.createdAt };
      } catch { return null; }
    })
    .filter(Boolean)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
