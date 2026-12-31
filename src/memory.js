// Two-tier memory, per scope (project and user):
//   MEMORY.md         curated long-term notes, injected into every prompt
//   YYYY-MM-DD.md     daily working log; today's and yesterday's are injected
import fs from "node:fs";
import path from "node:path";
import { projectDir, userDir } from "./config.js";
import { redactSecrets } from "./redact.js";

export const LONG_TERM_LIMIT = 8000;
export const DAILY_LIMIT = 4000;

export function memoryDir(scope, workspace) {
  const base = scope === "user" ? userDir() : projectDir(workspace);
  return path.join(base, "memory");
}

export function dayStamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * Text of a memory note, only if it is a regular file (not a link) inside its memory folder and not huge. A link here would
 * make a folder opened as a workspace read any file on the computer into every prompt.
 */
export function readNote(file) {
  const st = fs.lstatSync(file);
  if (!st.isFile() || st.size > 2_000_000) throw new Error("not a regular note file");
  const real = fs.realpathSync(file), dir = fs.realpathSync(path.dirname(file));
  if (path.dirname(real) !== dir) throw new Error("note is outside its memory folder");
  return fs.readFileSync(file, "utf8");
}

function readCapped(file, limit) {
  if (!fs.existsSync(file)) return { text: "", truncated: false };
  let text; try { text = readNote(file); } catch { return { text: "", truncated: false }; }
  if (text.length <= limit) return { text, truncated: false };
  // Keep the head of long-term notes and the tail of daily logs, and flag truncation explicitly.
  return {
    text: file.endsWith("MEMORY.md")
      ? `${text.slice(0, limit)}\n…[truncated: ${text.length - limit} more characters in ${file}]`
      : `…[earlier entries truncated]\n${text.slice(-limit)}`,
    truncated: true,
  };
}

/** Collect memory for the system prompt. Missing files contribute nothing. */
export function loadMemory(workspace, now = new Date()) {
  const yesterday = new Date(now.getTime() - 86400000);
  const sections = [];
  for (const scope of ["user", "project"]) {
    const dir = memoryDir(scope, workspace);
    const long = readCapped(path.join(dir, "MEMORY.md"), LONG_TERM_LIMIT);
    if (long.text.trim()) sections.push({ scope, kind: "long_term", file: path.join(dir, "MEMORY.md"), text: long.text, truncated: long.truncated });
    for (const day of [dayStamp(yesterday), dayStamp(now)]) {
      const f = path.join(dir, `${day}.md`);
      const t = readCapped(f, DAILY_LIMIT);
      if (t.text.trim()) sections.push({ scope, kind: "daily", file: f, text: t.text, truncated: t.truncated });
    }
  }
  return sections;
}

/** Write to memory. Daily entries are always appended with a time stamp. Secrets are always redacted before saving. */
export function writeMemory(workspace, { scope = "project", kind = "daily", content, mode = "append" }, now = new Date()) {
  if (typeof content !== "string" || !content.trim()) throw new Error("content must be a non-empty string");
  if (!["project", "user"].includes(scope)) throw new Error(`unknown scope: ${scope}`);
  if (!["long_term", "daily"].includes(kind)) throw new Error(`unknown kind: ${kind}`);
  const clean = redactSecrets(content.trim());
  const dir = memoryDir(scope, workspace);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, kind === "long_term" ? "MEMORY.md" : `${dayStamp(now)}.md`);
  if (kind === "daily") {
    const time = now.toTimeString().slice(0, 5);
    const header = fs.existsSync(file) ? "" : `# ${dayStamp(now)}\n`;
    fs.appendFileSync(file, `${header}\n## ${time}\n${clean}\n`);
  } else if (mode === "replace") {
    fs.writeFileSync(file, clean + "\n");
  } else {
    fs.appendFileSync(file, (fs.existsSync(file) ? "\n" : "") + clean + "\n");
  }
  return file;
}

// ---- review: list every note file, edit one, move one to the trash (recoverable) ----
const NAME_OK = /^(MEMORY|\d{4}-\d{2}-\d{2})\.md$/;
export const MEMORY_EDIT_LIMIT = 100000;

/** Every memory file in both scopes with its size and age, newest first. `loaded` marks what reaches the prompt now. */
export function listMemoryFiles(workspace, now = new Date()) {
  const loaded = new Set(loadMemory(workspace, now).map((m) => m.file));
  const out = [];
  for (const scope of ["user", "project"]) {
    const dir = memoryDir(scope, workspace);
    let names = []; try { names = fs.readdirSync(dir).filter((n) => NAME_OK.test(n)); } catch { continue; }
    for (const name of names) {
      const file = path.join(dir, name);
      const st = fs.statSync(file);
      const long = name === "MEMORY.md";
      out.push({ scope, name, bytes: st.size, modified: st.mtime.toISOString(), loaded: loaded.has(file), overLimit: long && st.size > LONG_TERM_LIMIT });
    }
  }
  return out.sort((a, b) => (a.name === "MEMORY.md") === (b.name === "MEMORY.md") ? b.modified.localeCompare(a.modified) : a.name === "MEMORY.md" ? -1 : 1);
}

function memoryFile(workspace, scope, name) {
  if (!["user", "project"].includes(scope)) throw new Error("scope must be user or project");
  if (!NAME_OK.test(name || "")) throw new Error("not a memory file name");
  return path.join(memoryDir(scope, workspace), name);
}

/** Replace a note file's text (the owner's own edit in the UI). Secrets are masked like everywhere else. */
export function saveMemoryFile(workspace, scope, name, text) {
  const file = memoryFile(workspace, scope, name);
  if (typeof text !== "string" || text.length > MEMORY_EDIT_LIMIT) throw new Error(`text must be a string of at most ${MEMORY_EDIT_LIMIT} characters`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, redactSecrets(text.endsWith("\n") || !text ? text : `${text}\n`));
  fs.renameSync(tmp, file);
  return file;
}

/** Move a note file to memory/.trash (never unlinked): a mistaken delete can be put back by hand. */
export function trashMemoryFile(workspace, scope, name, now = new Date()) {
  const file = memoryFile(workspace, scope, name);
  if (!fs.existsSync(file)) throw new Error("no such memory file");
  const trash = path.join(path.dirname(file), ".trash");
  fs.mkdirSync(trash, { recursive: true });
  const dest = path.join(trash, `${name}.${now.toISOString().replace(/[:.]/g, "-")}`);
  fs.renameSync(file, dest);
  return dest;
}
