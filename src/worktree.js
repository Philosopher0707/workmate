// Git worktree management for WorkMate: isolated worktrees under .workmate/worktrees/
// Allows safe, speculative refactoring and testing without dirtying the user's primary working directory.
import fs from "node:fs";
import path from "node:path";
import { ToolError } from "./tools.js";
import { git } from "./devtools.js";

const SAFE_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const SAFE_REF = /^[\w./~^@{}-]+(?:\.\.\.?[\w./~^@{}-]+)?$/;

/** Parse `git worktree list --porcelain` into [{ path, commit, branch, detached, locked, bare, active }]. */
export function parseWorktreeList(stdout, currentPath = null) {
  const list = [];
  let cur = null;
  const norm = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  const target = currentPath ? norm(currentPath) : null;

  for (const raw of stdout.split("\n")) {
    const l = raw.trim();
    if (!l) {
      if (cur?.path) {
        cur.active = Boolean(target && norm(cur.path) === target);
        list.push(cur);
      }
      cur = null;
      continue;
    }
    const [key, ...rest] = l.split(" ");
    const val = rest.join(" ");
    if (key === "worktree") cur = { path: val, commit: null, branch: null, detached: false, locked: false, bare: false, active: false };
    else if (cur && key === "HEAD") cur.commit = val;
    else if (cur && key === "branch") cur.branch = val.replace(/^refs\/heads\//, "");
    else if (cur && key === "detached") cur.detached = true;
    else if (cur && key === "locked") cur.locked = true;
    else if (cur && key === "bare") cur.bare = true;
  }
  if (cur?.path) {
    cur.active = Boolean(target && norm(cur.path) === target);
    list.push(cur);
  }
  return list;
}

/** List all worktrees for repository at cwd. */
export async function worktreeList(cwd, currentPath, signal) {
  const root = fs.realpathSync(cwd);
  const out = await git(["worktree", "list", "--porcelain"], root, signal);
  return parseWorktreeList(out, currentPath || root);
}

/** Enter a new or existing worktree under .workmate/worktrees/<name>. */
export async function worktreeEnter({ name, branch, create_branch = true }, cwd, session, signal) {
  if (!name || !SAFE_NAME.test(name)) throw new ToolError("name must be 1-64 alphanumeric characters, hyphens or underscores (e.g. 'feat-auth')");
  if (branch !== undefined && (!SAFE_REF.test(branch) || /^-/.test(branch))) throw new ToolError("invalid branch name");
  if (session?.worktree) throw new ToolError(`already inside worktree "${session.worktree.name}" (${session.worktree.path}); call git_worktree with action='leave' first`);

  const root = fs.realpathSync(cwd);
  // Ensure we are inside a git worktree or repo
  try {
    const isInside = (await git(["rev-parse", "--is-inside-work-tree"], root, signal)).trim();
    if (isInside !== "true") throw new Error("not a git repository");
  } catch (err) {
    throw new ToolError(`git repository required: ${err.message}`);
  }

  const repoTop = (await git(["rev-parse", "--show-toplevel"], root, signal)).trim();
  const baseDir = path.join(repoTop, ".workmate", "worktrees");
  fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
  const wtPath = path.join(baseDir, name);

  if (fs.existsSync(wtPath)) {
    throw new ToolError(`worktree directory already exists: ${path.relative(root, wtPath)}. Leave or prune it first.`);
  }

  const targetBranch = branch || `worktree/${name}`;
  if (create_branch) {
    await git(["worktree", "add", "-b", targetBranch, wtPath], root, signal);
  } else {
    await git(["worktree", "add", wtPath, targetBranch], root, signal);
  }

  const realWt = fs.realpathSync(wtPath);
  if (session) {
    session.originalWorkspace = session.workspace || root;
    session.workspace = realWt;
    session.worktree = { name, path: realWt, branch: targetBranch, createdAt: new Date().toISOString() };
  }

  return `Entered isolated worktree "${name}" at ${path.relative(root, realWt) || realWt} on branch "${targetBranch}". Session workspace is now isolated; changes will not touch the primary branch.`;
}

/** Leave the current worktree: keep, discard, or merge. */
export async function worktreeLeave({ leave_action = "keep", keep_branch = false, message }, cwd, session, signal) {
  if (!session?.worktree) {
    throw new ToolError("not currently inside an isolated worktree; nothing to leave");
  }
  const wt = session.worktree;
  const orig = session.originalWorkspace ? fs.realpathSync(session.originalWorkspace) : cwd;
  const wtPath = wt.path;

  // Restore workspace first
  session.workspace = orig;
  delete session.originalWorkspace;
  delete session.worktree;

  if (leave_action === "keep") {
    return `Left worktree "${wt.name}". Working directory restored to ${orig}. The worktree directory (${wtPath}) and branch "${wt.branch}" were kept.`;
  }

  if (leave_action === "merge") {
    // Check if there are changes inside the worktree
    if (fs.existsSync(wtPath)) {
      const status = (await git(["status", "--porcelain"], wtPath, signal)).trim();
      if (status) {
        if (!message) throw new ToolError(`uncommitted changes in worktree "${wt.name}"; pass message to commit them before merging, or commit first`);
        await git(["add", "-A"], wtPath, signal);
        await git(["commit", "-m", message], wtPath, signal);
      }
    }
    // Remove the worktree directory
    await git(["worktree", "remove", "--force", wtPath], orig, signal).catch(() => {});
    if (fs.existsSync(wtPath)) fs.rmSync(wtPath, { recursive: true, force: true });

    // Merge into original branch
    let mergeOut = "";
    try {
      mergeOut = await git(["merge", "--no-ff", "-m", message || `Merge branch '${wt.branch}' from workmate worktree`, wt.branch], orig, signal);
    } catch (err) {
      throw new ToolError(`merge conflict or error merging "${wt.branch}": ${err.message}. Resolve in ${orig}.`);
    }

    if (!keep_branch) {
      await git(["branch", "-d", wt.branch], orig, signal).catch(() => git(["branch", "-D", wt.branch], orig, signal).catch(() => {}));
    }

    return `Merged branch "${wt.branch}" into ${path.basename(orig)} and removed worktree "${wt.name}".\n${mergeOut.trim()}`;
  }

  if (leave_action === "discard") {
    // Remove the worktree directory
    await git(["worktree", "remove", "--force", wtPath], orig, signal).catch(() => {});
    if (fs.existsSync(wtPath)) fs.rmSync(wtPath, { recursive: true, force: true });

    if (!keep_branch) {
      await git(["branch", "-D", wt.branch], orig, signal).catch(() => {});
    }

    return `Discarded and removed worktree "${wt.name}" (branch "${wt.branch}" ${keep_branch ? "kept" : "deleted"}). Working directory restored to ${orig}.`;
  }

  throw new ToolError(`unknown leave_action: ${leave_action}`);
}
