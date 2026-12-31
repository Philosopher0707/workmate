// Standing instructions the main agent works by, as a developer does: the owner's own operating contract (one file
// every agent they use loads), the workspace's project instructions, and where sub-projects keep theirs.
// The owner's file is theirs (trusted, like user memory). Project files come from the folder, which may be someone
// else's repository: they set conventions for work there, never permissions (labelled in the prompt).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ownerFile = () => path.join(os.homedir(), "SKILLS", "WORKFLOW.md");
const PROJECT_FILES = ["AGENTS.md", "CLAUDE.md"];
// Per file. WORKFLOW.md outgrew the old 12 000 (13 695 on 2026-12-01) and every task lost its last sections.
const OWNER_CHARS = 24_000;
const OWNER_TOTAL = 48_000;
const IMPORT_DEPTH = 4; // Claude Code follows @imports up to five hops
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

const tilde = (f) => f.replace(os.homedir(), "~");

/**
 * The owner's file with its `@path` lines replaced by the files they name (Claude Code's import syntax: a line that is
 * only "@~/x.md" or "@x.md", relative to the importing file). Bounded in depth; a file already read is not read twice
 * (the operating contract is imported by ~/.workmate/AGENTS.md). Only regular files; a missing one is left as written.
 */
function withImports(file, seen, depth = 0) {
  const text = readPlain(file, OWNER_CHARS);
  if (text == null) return null;
  seen.add(file);
  return text.replace(/^@(\S+)\s*$/gm, (line, ref) => {
    if (depth >= IMPORT_DEPTH) return line;
    const target = path.resolve(path.dirname(file), ref.replace(/^~(?=\/)/, os.homedir()));
    if (seen.has(target)) return `(${tilde(target)}: included above)`;
    const inner = withImports(target, seen, depth + 1);
    return inner == null ? line : `<!-- from ${tilde(target)} -->\n${inner}\n<!-- end of ${tilde(target)} -->`;
  });
}

/**
 * Unified, Claude-free instruction loading:
 *   owner   ~/.workmate/AGENTS.md with its @imports (which can bring in ~/SKILLS/WORKFLOW.md), else WORKFLOW.md alone;
 *           then ~/AGENTS.md when the workspace is under the home folder. Never reads ~/.claude/CLAUDE.md or ~/CLAUDE.md.
 *   project AGENTS.md (falling back to CLAUDE.md when absent) in folders between home and the workspace, then the
 *           workspace's AGENTS.md and CLAUDE.md (conventions only, never permissions).
 * Returns { owner: {file, files, text} | null, project: {file, text} | null, nested: [relative paths] }.
 * config.ownerGuidelines === "off" leaves the owner's files out; config.ownerGuidelinesFile names one file instead.
 */
export function loadInstructions(workspace, config = {}) {
  const home = os.homedir();
  const wmHome = process.env.WORKMATE_HOME || path.join(home, ".workmate");
  let owner = null;
  if (!(config.ownerGuidelines === "off" || process.env.WORKMATE_OWNER_GUIDELINES === "0")) {
    const seen = new Set(); const pieces = [];
    const add = (f, text) => { if (text) pieces.push({ file: tilde(f), text }); };
    if (config.ownerGuidelinesFile) add(config.ownerGuidelinesFile, readPlain(config.ownerGuidelinesFile, OWNER_CHARS));
    else {
      const user = path.join(wmHome, "AGENTS.md");
      const u = withImports(user, seen);
      if (u) add(user, u);
      if (!seen.has(ownerFile())) add(ownerFile(), readPlain(ownerFile(), OWNER_CHARS));
      let ws = workspace; try { ws = fs.realpathSync(workspace); } catch { /* keep */ }
      const homeReal = (() => { try { return fs.realpathSync(home); } catch { return home; } })();
      if (ws === homeReal || ws.startsWith(homeReal + path.sep)) { const h = path.join(home, "AGENTS.md"); if (!seen.has(h)) add(h, withImports(h, seen)); }
    }
    if (pieces.length) {
      let text = pieces.length === 1 ? pieces[0].text : pieces.map((x) => `<!-- ${x.file} -->\n${x.text}`).join("\n\n");
      if (text.length > OWNER_TOTAL) text = `${text.slice(0, OWNER_TOTAL)}\n…[cut at ${OWNER_TOTAL} characters; read the files for the rest]`;
      owner = { file: pieces[0].file, files: pieces.map((x) => x.file), text };
    }
  }
  // Project: folders between home and the workspace (outermost first), then the workspace itself.
  const proj = [];
  let ws = workspace; try { ws = fs.realpathSync(workspace); } catch { /* keep */ }
  const homeReal = (() => { try { return fs.realpathSync(home); } catch { return home; } })();
  if (ws.startsWith(homeReal + path.sep)) {
    const ups = [];
    for (let d = path.dirname(ws); d.startsWith(homeReal + path.sep); d = path.dirname(d)) ups.unshift(d);
    for (const d of ups) {
      const chosen = PROJECT_FILES.find((n) => readPlain(path.join(d, n), PROJECT_CHARS, d) !== null);
      if (chosen) proj.push({ file: tilde(path.join(d, chosen)), text: readPlain(path.join(d, chosen), PROJECT_CHARS, d) });
    }
  }
  const inWs = [];
  for (const n of PROJECT_FILES) { const text = readPlain(path.join(workspace, n), PROJECT_CHARS, workspace); if (text && !inWs.some((x) => x.text === text)) inWs.push({ file: n, text }); }
  const all = [...proj, ...inWs];
  const project = !all.length ? null : all.length === 1 ? all[0] : { file: all.map((x) => x.file).join(", "), text: all.map((x) => `<!-- ${x.file} -->\n${x.text}`).join("\n\n") };
  let nested = [];
  try { nested = nestedInstructionFiles(fs.realpathSync(workspace)); } catch { /* no workspace */ }
  return { owner, project, nested };
}
