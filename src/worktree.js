// Isolated sub-agents: a git worktree of the workspace for one sub-agent, so it can edit and run commands without
// touching the user's checkout. Its work ends as a commit on its own branch, which the main agent (or the user)
// merges, or nothing at all when it changed nothing.
//
// Lessons from the first version (258ef63, withdrawn 2026-11-15): switching `session.workspace` mid-run did not move
// the run's tools (they keep the folder the turn started with, and the next message rebinds the task to the chosen
// folder), so the agent wrote into the main checkout; and git ran outside the sandbox, so a filter or hook planted in
// the repository's config ran with WorkMate's rights. Here the worktree is the sub-agent's own workspace from its first
// step, and every git command that touches the working files runs through the sandboxed shell, as bash does.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ToolError, runShell } from "./tools.js";
import { git } from "./devtools.js";

export const WORKTREE_DIR = path.join(".workmate", "worktrees");
const UNSET_GIT = "unset $(env | sed -n 's/^\\(GIT_[A-Za-z0-9_]*\\)=.*/\\1/p'); ";
const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const ok = (out) => out.startsWith("exit: 0");
const body = (out) => out.slice(out.indexOf("\n") + 1).trim();

/** Create a worktree on a new branch from HEAD. Throws ToolError with the reason when it cannot. */
export async function worktreeOpen(workspace, label, { config = {}, signal } = {}) {
  const root = fs.realpathSync(workspace);
  const box = { box: config };
  let top;
  try { top = fs.realpathSync((await git(["rev-parse", "--show-toplevel"], root, signal, box)).trim()); } catch { throw new ToolError("isolation needs a git repository: the workspace is not one"); }
  // The sandbox lets commands write only inside the workspace, and git writes the repository's .git folder.
  if (top !== root) throw new ToolError(`isolation needs the repository's top folder as the workspace (${top}), not a folder inside it`);
  const base = (await git(["rev-parse", "--verify", "-q", "HEAD"], root, signal, box).catch(() => "")).trim();
  if (!base) throw new ToolError("isolation needs at least one commit in the repository");
  // Keep the worktrees out of the user's `git status` (a local exclude, never .gitignore).
  const exclude = path.resolve(root, (await git(["rev-parse", "--git-path", "info/exclude"], root, signal, box)).trim());
  const line = "/.workmate/";
  const had = fs.existsSync(exclude) ? fs.readFileSync(exclude, "utf8") : "";
  if (!had.split("\n").includes(line)) { fs.mkdirSync(path.dirname(exclude), { recursive: true }); fs.appendFileSync(exclude, `${had && !had.endsWith("\n") ? "\n" : ""}${line}\n`); }
  const slug = String(label || "task").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30) || "task";
  const name = `${slug}-${crypto.randomBytes(3).toString("hex")}`;
  const branch = `workmate/${name}`;
  const dir = path.join(root, WORKTREE_DIR, name);
  const out = await runShell(`${UNSET_GIT}git worktree add -q -b ${q(branch)} ${q(dir)} ${q(base)}`, root, signal, 120000, { config, network: false });
  if (!ok(out)) throw new ToolError(`could not create the worktree: ${body(out).slice(0, 800)}`);
  return { dir: fs.realpathSync(dir), branch, base, name, root };
}

/**
 * End a worktree: commit what the sub-agent left (on its branch), remove the folder, and say what to merge.
 * A branch with no change is deleted. If committing fails, the folder is kept and the report says where.
 */
export async function worktreeClose(wt, { message, config = {} } = {}) {
  const { root, dir, branch, base } = wt;
  const sh = (cmd, ms = 120000) => runShell(`${UNSET_GIT}${cmd}`, root, undefined, ms, { config, network: false });
  const G = `git -C ${q(dir)}`;
  // The commit is WorkMate's record of the sub-agent's work on a scratch branch; the project's hooks run when the
  // work is merged and committed for real, so they are skipped here (a failing hook would lose the work).
  const id = `$(git config user.email >/dev/null || echo "-c user.name=WorkMate -c user.email=workmate@localhost")`;
  const commit = await sh(`${G} add -A && { ${G} diff --cached --quiet || ${G} ${id} commit -q --no-verify -m ${q(String(message || "WorkMate sub-agent").slice(0, 200))}; }`);
  if (!ok(commit)) return `The sub-agent's changes could not be committed, so its worktree was kept at ${path.relative(root, dir)} (branch ${branch}): ${body(commit).slice(0, 500)}`;
  const stat = await sh(`git diff --shortstat ${q(base)} ${q(branch)} && git diff --name-status ${q(base)} ${q(branch)} | head -40`);
  await sh(`git worktree remove --force ${q(dir)}`);
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  await sh("git worktree prune");
  const changes = ok(stat) ? body(stat) : "";
  if (!changes) {
    await sh(`git branch -D ${q(branch)}`);
    return "It changed no files (its worktree and branch were removed).";
  }
  return `Its changes are on branch ${branch} (not in your checkout yet):\n${changes}\nTo bring them in: \`git merge ${branch}\` (or review first with \`git diff HEAD...${branch}\`). Delete the branch with \`git branch -D ${branch}\` to drop them.`;
}
