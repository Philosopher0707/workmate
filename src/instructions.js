// Standing instructions the main agent works by, as a developer does: the owner's own operating contract (one file
// every agent they use loads), the workspace's project instructions, and where sub-projects keep theirs.
// The owner's file is theirs (trusted, like user memory). Project files come from the folder, which may be someone
// else's repository: they set conventions for work there, never permissions (labelled in the prompt).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ownerFile = () => path.join(os.homedir(), "SKILLS", "WORKFLOW.md");
const PROJECT_FILES = ["AGENTS.md", "CLAUDE.md"];
const OWNER_CHARS = 12_000;
const PROJECT_CHARS = 8_000;
const NESTED_MAX = 40, NESTED_DEPTH = 3, NESTED_MS = 300, NESTED_TTL_MS = 10 * 60_000;
const SKIP = new Set(["node_modules", ".git", "dist", "build", ".venv", "__pycache__", ".workmate", ".next", "target", "Library"]);

/** A regular file (not a link) under maxBytes, else null. `inside`: its real path must be within that folder. */
function readPlain(file, max, inside = null) {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size > 1_000_000) return null;
    if (inside) { const real = fs.realpathSync(file), top = fs.realpathSync(inside); if (!real.startsWith(top + path.sep)) return null; }
    const text = fs.readFileSync(file, "utf8");
    return text.length > max ? `${text.slice(0, max)}\n…[cut at ${max} characters; read the file for the rest]` : text;
  } catch { return null; }
}

const nestedCache = new Map(); // workspace -> { at, list }
/** Sub-folders (up to 3 levels down) that hold their own AGENTS.md or CLAUDE.md, bounded in count and time. */
export function nestedInstructionFiles(workspace, now = Date.now()) {
  const hit = nestedCache.get(workspace);
  if (hit && now - hit.at < NESTED_TTL_MS) return hit.list;
  const list = []; const until = Date.now() + NESTED_MS;
  const visit = (dir, depth) => {
    if (depth > NESTED_DEPTH || list.length >= NESTED_MAX || Date.now() > until) return;
    let entries; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    if (depth > 0) { const f = PROJECT_FILES.find((n) => entries.some((e) => e.name === n && e.isFile())); if (f) list.push(path.relative(workspace, path.join(dir, f))); }
    for (const e of entries) if (e.isDirectory() && !SKIP.has(e.name) && !e.name.startsWith(".")) visit(path.join(dir, e.name), depth + 1);
  };
  visit(workspace, 0);
  list.sort();
  nestedCache.set(workspace, { at: now, list });
  return list;
}

/**
 * { owner: {file, text} | null, project: {file, text} | null, nested: [relative paths] }.
 * config.ownerGuidelines === "off" leaves the owner's file out; config.ownerGuidelinesFile names another one.
 */
export function loadInstructions(workspace, config = {}) {
  const file = config.ownerGuidelinesFile || ownerFile();
  const ownerText = config.ownerGuidelines === "off" || process.env.WORKMATE_OWNER_GUIDELINES === "0" ? null : readPlain(file, OWNER_CHARS);
  let project = null;
  for (const n of PROJECT_FILES) { const text = readPlain(path.join(workspace, n), PROJECT_CHARS, workspace); if (text) { project = { file: n, text }; break; } }
  let nested = [];
  try { nested = nestedInstructionFiles(fs.realpathSync(workspace)); } catch { /* no workspace */ }
  return { owner: ownerText ? { file: file.replace(os.homedir(), "~"), text: ownerText } : null, project, nested };
}
