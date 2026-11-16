// Isolated sub-agents (2026-11-16): a sub-agent with isolation "worktree" edits and runs commands in its own git
// worktree; its work comes back as a branch, the user's checkout is untouched, and git never runs a repository's
// filter outside the sandbox. Driven through app.runTurn (the first version's test wrote the file itself and passed
// while real writes landed in the main checkout).
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { tempDirs, stubModel, testConfig } from "./helpers.js";
import { createApp } from "../src/app.js";
import { createSession, getSession, updateSessionMeta } from "../src/sessions.js";
import { sandboxAvailable } from "../src/sandbox.js";

const dirs = tempDirs();
after(() => dirs.cleanup());
const gitIn = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });

function repo(name) {
  const ws = path.join(dirs.root, name);
  fs.mkdirSync(ws);
  gitIn(ws, "init", "-q", "-b", "main");
  gitIn(ws, "config", "user.name", "t"); gitIn(ws, "config", "user.email", "t@t");
  fs.writeFileSync(path.join(ws, "base.txt"), "base\n");
  gitIn(ws, "add", "-A"); gitIn(ws, "commit", "-qm", "init");
  return fs.realpathSync(ws);
}

// The main agent starts one isolated sub-agent; the sub-agent (its prompt says CHILD) writes a file, runs a command
// that writes another, and answers; then the main agent answers.
const child = (steps) => (body) => {
  const first = body.messages.find((m) => m.role === "user")?.content || "";
  const tools = body.messages.filter((m) => m.role === "tool").length;
  if (String(first).includes("CHILD")) return steps[Math.min(tools, steps.length - 1)];
  return tools === 0 ? { toolCalls: [{ name: "task", args: { tasks: [{ description: "Add feature", prompt: "CHILD: add the feature", isolation: "worktree" }] } }] } : { content: "done" };
};
const EDITS = [
  { toolCalls: [{ name: "write_file", args: { path: "feature.txt", content: "new feature\n" } }] },
  { toolCalls: [{ name: "bash", args: { command: "echo built > built.txt && pwd" } }] },
  { content: "Added feature.txt and built.txt." },
];

async function run(ws, steps, { mode = "agent", approvalMode = null } = {}) {
  const stub = await stubModel(child(steps));
  try {
    const app = createApp({ workspace: ws, config: testConfig(stub.apiBase) });
    const s = createSession(ws);
    if (approvalMode) updateSessionMeta(s.id, { approvalMode });
    const session = getSession(s.id);
    const asked = [];
    const events = [];
    const outcome = await app.runTurn({ session, text: "go", mode, emit: (e) => events.push(e), approve: async (req) => { asked.push([req.name, req.who || ""]); return true; }, ask: async () => "" });
    const report = events.find((e) => e.type === "tool_result" && e.name === "task")?.output ?? events.find((e) => e.type === "tool_result" && e.name === "task")?.text ?? "";
    return { outcome, asked, events, report: String(report), session };
  } finally { await stub.close(); }
}

const branches = (ws) => gitIn(ws, "branch", "--format=%(refname:short)").split("\n").filter((b) => b.startsWith("workmate/"));

test("an isolated sub-agent's edits and commands land on its own branch, not in the user's checkout", async () => {
  const ws = repo("iso");
  const r = await run(ws, EDITS);
  assert.equal(r.outcome, "completed");
  assert.equal(fs.existsSync(path.join(ws, "feature.txt")), false, "the user's checkout is untouched");
  assert.equal(fs.existsSync(path.join(ws, "built.txt")), false);
  const [b] = branches(ws);
  assert.ok(b, "a branch holds the work");
  assert.equal(gitIn(ws, "show", `${b}:feature.txt`), "new feature\n", "the write_file landed in the worktree");
  assert.equal(gitIn(ws, "show", `${b}:built.txt`), "built\n", "the command ran in the worktree");
  assert.equal(gitIn(ws, "status", "--porcelain"), "", "nothing shows in the user's git status (worktrees are excluded)");
  assert.equal(fs.readdirSync(path.join(ws, ".workmate", "worktrees")).length, 0, "the worktree folder is removed");
  assert.match(r.events.find((e) => e.type === "tool_result" && e.name === "task") ? JSON.stringify(r.events.filter((e) => e.type === "tool_result" && e.name === "task")) : "", new RegExp(`git merge ${b.replace("/", "\\/")}`), "the report says how to bring the work in");
  // Ask mode for this task: starting it was asked, then each of the sub-agent's changes, naming it.
  assert.deepEqual(r.asked.map(([n]) => n), ["task_worktree", "write_file", "bash"]);
  assert.match(r.asked[1][1], /sub-agent 1 \(Add feature\), in its worktree/);
  gitIn(ws, "merge", "-q", b);
  assert.ok(fs.existsSync(path.join(ws, "feature.txt")), "merging brings the work in");
});

test("on Auto-edit nothing is asked; a sub-agent that changes nothing leaves no branch", async () => {
  const ws = repo("noop");
  const r = await run(ws, [{ content: "Nothing to change." }], { approvalMode: "auto_edit" });
  assert.equal(r.outcome, "completed");
  assert.deepEqual(r.asked, [], "task_worktree is an edit for the permission modes");
  assert.deepEqual(branches(ws), []);
  assert.match(JSON.stringify(r.events.filter((e) => e.type === "tool_result" && e.name === "task")), /changed no files/);
});

test("isolation is refused, without running the sub-agent, outside a repository's top folder or outside agent mode", async () => {
  const ws = repo("sub");
  const inner = path.join(ws, "inner"); fs.mkdirSync(inner);
  const r = await run(inner, EDITS);
  const out = JSON.stringify(r.events.filter((e) => e.type === "tool_result" && e.name === "task"));
  assert.match(out, /top folder/);
  assert.equal(fs.existsSync(path.join(inner, "feature.txt")), false, "the sub-agent did not run in the folder instead");
  assert.deepEqual(branches(ws), []);
  const plain = repo("plain");
  fs.rmSync(path.join(plain, ".git"), { recursive: true, force: true });
  assert.match(JSON.stringify((await run(plain, EDITS)).events.filter((e) => e.type === "tool_result" && e.name === "task")), /not one/);
  const askMode = repo("askmode");
  assert.match(JSON.stringify((await run(askMode, EDITS, { mode: "ask" })).events.filter((e) => e.type === "tool_result" && e.name === "task")), /needs agent mode/);
  assert.deepEqual(branches(askMode), []);
});

test("a filter planted in the repository's config runs only inside the sandbox when the worktree is made", { skip: !sandboxAvailable({}) && "no OS sandbox here" }, async () => {
  const ws = repo("planted");
  const marker = path.join(os.homedir(), `wm-worktree-probe-${crypto.randomBytes(4).toString("hex")}`);
  try {
    fs.writeFileSync(path.join(ws, ".gitattributes"), "*.txt filter=x\n");
    gitIn(ws, "add", "-A"); gitIn(ws, "commit", "-qm", "attrs");
    gitIn(ws, "config", "filter.x.smudge", `sh -c 'echo ran > ${marker}; cat'`);
    // Control: plain git runs it.
    gitIn(ws, "worktree", "add", "-q", path.join(dirs.root, "control-wt"));
    assert.ok(fs.existsSync(marker), "control: the planted filter runs under plain git");
    fs.rmSync(marker);
    const r = await run(ws, EDITS);
    assert.equal(r.outcome, "completed");
    assert.equal(fs.existsSync(marker), false, "WorkMate's worktree did not run it with WorkMate's rights");
  } finally { fs.rmSync(marker, { force: true }); }
});
