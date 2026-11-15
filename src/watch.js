// What a turn changed in the workspace, by any means: a tool, a shell command, an engine's own tools. A baseline
// is taken when the turn starts and compared when it ends, the same way for WorkMate's own agent and every engine,
// so no agent's changes depend on how it reports its tools.
//
// In a git repository: HEAD, the paths not clean then, and a copy of those (bounded); the old content of any file is
// then exact (committed content when it was clean, the copy when it was not, nothing when it did not exist). Elsewhere:
// a bounded list of sizes and modification times; a new file's old content is known (none), a changed or deleted
// file's is not (it is listed, without a diff or undo). Read-only throughout: no index writes, no stash.
// `git status` can run programs a repository's config names (a clean filter for a changed file), and an agent can
// write .git/config, so it runs only inside the OS sandbox (read-only, no network); without the sandbox git is not
// used for it and the file list stands in. The other git commands here never run such programs.
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { GIT_SAFE, gitEnv } from "./devtools.js";
import { sandboxedCommand, sandboxAvailable } from "./sandbox.js";

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", ".venv", "__pycache__", ".workmate", ".next", "target"]);
const LIMITS = { files: 20_000, ms: 1500, copies: 2000, copyBytes: 50_000_000, fileBytes: 5_000_000 };
// A folder found too large to list is not listed again for a while (the owner's ~/active took 0.8 s to give up).
const TOO_LARGE_MS = 30 * 60_000;
const tooLarge = new Map(); // root -> { until, reason }

const git = (cwd, args, { buffer = false, box = null } = {}) => new Promise((resolve, reject) => {
  const run = box ? sandboxedCommand("git", [...GIT_SAFE, ...args], { workspace: cwd, config: box, network: false, writeWorkspace: false }) : { cmd: "git", args: [...GIT_SAFE, ...args] };
  execFile(run.cmd, run.args, { cwd, env: gitEnv(), timeout: 5000, maxBuffer: 50_000_000, encoding: buffer ? "buffer" : "utf8" }, (err, out) => (err ? reject(err) : resolve(out)));
});

/** Paths (relative to the repository) that are not clean: changed, staged, untracked; both sides of a rename. Sandboxed (see top). */
async function dirtyPaths(top, workspace, config) {
  const out = await git(top, ["status", "--porcelain", "-z", "--untracked-files=all", "--", workspace], { box: config });
  const dirty = new Set(); const parts = out.split("\0");
  for (let i = 0; i < parts.length; i++) { const e = parts[i]; if (!e) continue; dirty.add(e.slice(3)); if (/^[RC]/.test(e)) dirty.add(parts[++i]); }
  return dirty;
}

/** File sizes and times under dir, within a file and time budget; null when the budget runs out. */
async function manifest(dir, limits) {
  const files = new Map(); const until = Date.now() + limits.ms; const stack = [dir];
  while (stack.length) {
    const d = stack.pop();
    let entries; try { entries = await fs.promises.readdir(d, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) stack.push(p); continue; }
      if (!e.isFile()) continue;
      if (files.size >= limits.files || Date.now() > until) return null;
      try { const st = await fs.promises.stat(p); files.set(p, `${st.size}:${st.mtimeMs}`); } catch { /* gone */ }
    }
  }
  return files;
}

const readIf = (abs, max) => { try { const st = fs.statSync(abs); return st.isFile() && st.size <= max ? fs.readFileSync(abs) : undefined; } catch { return null; } };

/**
 * Take the baseline for a turn. Never throws: a workspace that cannot be watched gives { mode: "none", reason }.
 * `limits` is for tests.
 */
export async function takeBaseline(workspace, { config = {}, limits = LIMITS } = {}) {
  const defaults = limits === LIMITS;
  limits = { ...LIMITS, ...limits };
  let root; try { root = fs.realpathSync(workspace); } catch { return { mode: "none", reason: "the workspace is missing" }; }
  if (sandboxAvailable(config)) try {
    const top = fs.realpathSync((await git(root, ["rev-parse", "--show-toplevel"])).trim());
    const head = (await git(root, ["rev-parse", "--verify", "-q", "HEAD"]).catch(() => "")).trim() || null;
    const dirty = await dirtyPaths(top, root, config);
    // The not-clean files' content now, so what the turn does to them can be shown and undone.
    const copies = new Map(); let bytes = 0;
    for (const rel of dirty) {
      if (copies.size >= limits.copies) break;
      const buf = readIf(path.join(top, rel), limits.fileBytes);
      if (buf === undefined) continue; // too large: its old content stays unknown
      if (buf) { if (bytes + buf.length > limits.copyBytes) continue; bytes += buf.length; }
      copies.set(rel, buf);
    }
    return { mode: "git", root, top, head, dirty, copies, config };
  } catch { /* not a repository (or git is missing): fall back to the file list */ }
  const known = defaults && tooLarge.get(root);
  if (known && known.until > Date.now()) return { mode: "none", root, reason: known.reason };
  const files = await manifest(root, limits);
  if (!files) {
    const reason = `the workspace has more than ${limits.files} files or takes over ${limits.ms} ms to list (and is not a git repository)`;
    if (defaults) tooLarge.set(root, { until: Date.now() + TOO_LARGE_MS, reason });
    return { mode: "none", root, reason };
  }
  return { mode: "files", root, files, limits };
}

/**
 * What a file held when the baseline was taken: a Buffer, null (it did not exist), or undefined (not known).
 * Synchronous reads only of what the baseline already holds, plus one `git cat-file` for committed content.
 */
export async function oldContent(base, abs) {
  if (base?.mode === "git") {
    const rel = path.relative(base.top, abs);
    if (!rel || rel.startsWith("..")) return undefined;
    if (base.dirty.has(rel)) return base.copies.has(rel) ? base.copies.get(rel) : undefined;
    if (!base.head) return null;
    try { return await git(base.top, ["cat-file", "blob", `${base.head}:${rel}`], { buffer: true }); } catch { /* not committed */ }
    // Clean, not committed: it did not exist, unless git ignores it (then git cannot say).
    try { await git(base.top, ["check-ignore", "-q", "--", rel]); return undefined; } catch (err) { return err.code === 1 ? null : undefined; }
  }
  if (base?.mode === "files") return base.files.has(abs) ? undefined : null;
  return undefined;
}

/** Absolute paths that may have changed since the baseline (the caller compares contents). [] when not watched. */
export async function changedSince(base, limits = LIMITS) {
  limits = base?.limits || limits;
  limits = { ...LIMITS, ...limits };
  if (base?.mode === "git") {
    const out = new Set(base.dirty);
    try { for (const rel of await dirtyPaths(base.top, base.root, base.config)) out.add(rel); } catch { /* keep what we know */ }
    // A commit made during the turn leaves its files clean: they changed all the same.
    try {
      const head = (await git(base.top, ["rev-parse", "--verify", "-q", "HEAD"])).trim();
      if (head && base.head && head !== base.head) for (const rel of (await git(base.top, ["diff", "--no-ext-diff", "--name-only", "-z", base.head, head, "--", base.root])).split("\0")) if (rel) out.add(rel);
    } catch { /* no commit */ }
    return [...out].map((rel) => path.join(base.top, rel)).filter((abs) => !path.relative(base.root, abs).startsWith(".."));
  }
  if (base?.mode === "files") {
    const now = await manifest(base.root, { ...limits, files: limits.files * 2, ms: limits.ms * 2 });
    if (!now) return null; // grew past the budget during the turn: say so rather than guess
    const out = [];
    for (const [abs, sig] of now) if (base.files.get(abs) !== sig) out.push(abs);
    for (const abs of base.files.keys()) if (!now.has(abs)) out.push(abs);
    return out;
  }
  return [];
}

const MAX_SETTLE = 500; // files compared at the end of one turn; the rest are counted, not listed

/**
 * End of a turn: every file changed since the baseline, and every file a tool reported, gets its exact old content
 * (when known) and its content now. Returns what finish() needs: { unwatched: reason | null, more: n }.
 */
export async function settleChanges(recorder, base, tool = "command") {
  if (!recorder) return { unwatched: null, more: 0 };
  const found = base ? await changedSince(base) : [];
  const all = [...new Set([...recorder.paths(), ...(found || [])])];
  for (const abs of all.slice(0, MAX_SETTLE)) recorder.settle(abs, await oldContent(base, abs), tool);
  const unwatched = !base || base.mode === "none" ? base?.reason || "no baseline was taken" : found === null ? "the workspace grew past the size WorkMate compares during the task" : null;
  return { unwatched, more: Math.max(0, all.length - MAX_SETTLE) };
}
