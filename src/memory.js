// Two-tier memory, per scope (project and user):
//   MEMORY.md         curated long-term notes, injected into every prompt
//   YYYY-MM-DD.md     daily working log; today's and yesterday's are injected
import fs from "node:fs";
import path from "node:path";
import { projectDir, userDir } from "./config.js";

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

function readCapped(file, limit) {
  if (!fs.existsSync(file)) return "";
  const text = fs.readFileSync(file, "utf8");
  if (text.length <= limit) return text;
  // Keep the head of long-term notes and the tail of daily logs.
  return file.endsWith("MEMORY.md")
    ? `${text.slice(0, limit)}\n…[truncated: ${text.length - limit} more characters in ${file}]`
    : `…[earlier entries truncated]\n${text.slice(-limit)}`;
}

/** Collect memory for the system prompt. Missing files contribute nothing. */
export function loadMemory(workspace, now = new Date()) {
  const yesterday = new Date(now.getTime() - 86400000);
  const sections = [];
  for (const scope of ["user", "project"]) {
    const dir = memoryDir(scope, workspace);
    const long = readCapped(path.join(dir, "MEMORY.md"), LONG_TERM_LIMIT);
    if (long.trim()) sections.push({ scope, kind: "long_term", file: path.join(dir, "MEMORY.md"), text: long });
    for (const day of [dayStamp(yesterday), dayStamp(now)]) {
      const f = path.join(dir, `${day}.md`);
      const t = readCapped(f, DAILY_LIMIT);
      if (t.trim()) sections.push({ scope, kind: "daily", file: f, text: t });
    }
  }
  return sections;
}

/** Write to memory. Daily entries are always appended with a time stamp. */
export function writeMemory(workspace, { scope = "project", kind = "daily", content, mode = "append" }, now = new Date()) {
  if (typeof content !== "string" || !content.trim()) throw new Error("content must be a non-empty string");
  if (!["project", "user"].includes(scope)) throw new Error(`unknown scope: ${scope}`);
  if (!["long_term", "daily"].includes(kind)) throw new Error(`unknown kind: ${kind}`);
  const dir = memoryDir(scope, workspace);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, kind === "long_term" ? "MEMORY.md" : `${dayStamp(now)}.md`);
  if (kind === "daily") {
    const time = now.toTimeString().slice(0, 5);
    const header = fs.existsSync(file) ? "" : `# ${dayStamp(now)}\n`;
    fs.appendFileSync(file, `${header}\n## ${time}\n${content.trim()}\n`);
  } else if (mode === "replace") {
    fs.writeFileSync(file, content.trim() + "\n");
  } else {
    fs.appendFileSync(file, (fs.existsSync(file) ? "\n" : "") + content.trim() + "\n");
  }
  return file;
}
