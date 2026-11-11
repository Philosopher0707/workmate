// Background commands: `bash` with background=true starts a job (a dev server, a long build) that keeps
// running while the agent works on; job_output reads it, job_stop ends it. Every job runs in its own
// process group, keeps a bounded tail of its output, and is ended when WorkMate stops.
import { safeRegExp, MAX_SUBJECT } from "./safere.js";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { ToolError, shellEnv } from "./tools.js";
import { sandboxedBash } from "./sandbox.js";

const MAX_RUNNING = 10;
const TAIL_BYTES = 200_000; // output kept per job
const WAIT_MAX_S = 60;
const KILL_GRACE_MS = 2000;

const jobs = new Map(); // id -> job

const groupAlive = (pgid) => { try { process.kill(-pgid, 0); return true; } catch { return false; } };

export function startJob(command, cwd, { config = {}, network = true, unsandboxed = false } = {}) {
  const running = [...jobs.values()].filter((j) => j.exit === null);
  if (running.length >= MAX_RUNNING) throw new ToolError(`${MAX_RUNNING} background jobs are already running; stop one with job_stop first`);
  const id = `job-${crypto.randomBytes(3).toString("hex")}`;
  // Programs block-buffer output into a pipe, so a job's log stays empty until it fills (python -m
  // http.server printed nothing in a live run). Ask the common runtimes to write output as it happens.
  const env = shellEnv({ PYTHONUNBUFFERED: "1", NODE_NO_READLINE: "1", FORCE_COLOR: "0" });
  const box = unsandboxed ? { cmd: "/bin/bash", args: ["-c", command], sandboxed: false } : sandboxedBash(command, { workspace: cwd, network, config });
  const child = spawn(box.cmd, box.args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
  const job = { id, command, sandboxed: box.sandboxed, pid: child.pid, cwd, startedAt: new Date(), exit: null, out: "", dropped: 0, waiters: new Set() };
  const add = (d) => {
    job.out += d;
    if (job.out.length > TAIL_BYTES) { job.dropped += job.out.length - TAIL_BYTES; job.out = job.out.slice(-TAIL_BYTES); }
    for (const w of job.waiters) w();
  };
  child.stdout.on("data", add);
  child.stderr.on("data", add);
  child.on("error", (err) => { add(`\n[could not start: ${err.message}]\n`); });
  child.on("exit", (code, sig) => { job.exit = code ?? sig; for (const w of job.waiters) w(); });
  jobs.set(id, job);
  return job;
}

const describe = (j) => `${j.id} [${j.exit === null ? "running" : `exited ${j.exit}`}] pid ${j.pid}, started ${j.startedAt.toLocaleTimeString()}: ${j.command.slice(0, 120)}`;

/** Output of a job (its newest `lines` lines). With wait, block until `until` matches, the job ends, or wait seconds pass. */
export async function jobOutput(id, { lines = 80, wait = 0, until, signal } = {}) {
  if (!id) return [...jobs.values()].map(describe).join("\n") || "no background jobs";
  const j = jobs.get(id);
  if (!j) throw new ToolError(`no job ${id}; call job_output without an id to list jobs`);
  let re = null;
  if (until) { try { re = safeRegExp(until, "i"); } catch (e) { throw new ToolError(`invalid until pattern: ${e.message}`); } }
  const seconds = Math.max(0, Math.min(WAIT_MAX_S, Number(wait) || 0));
  if (seconds && j.exit === null && !(re && re.test(j.out.slice(-MAX_SUBJECT)))) {
    await new Promise((resolve) => {
      const done = () => { clearTimeout(t); j.waiters.delete(check); signal?.removeEventListener("abort", done); resolve(); };
      const check = () => { if (j.exit !== null || (re && re.test(j.out.slice(-MAX_SUBJECT)))) done(); };
      const t = setTimeout(done, seconds * 1000);
      j.waiters.add(check);
      signal?.addEventListener("abort", done, { once: true });
    });
  }
  const tail = j.out.split("\n").slice(-Math.max(1, Math.min(2000, lines))).join("\n");
  const matched = re ? (re.test(j.out.slice(-MAX_SUBJECT)) ? `\n[until pattern matched]` : `\n[until pattern not seen yet]`) : "";
  return `${describe(j)}${j.dropped ? `\n[${j.dropped} earlier characters dropped]` : ""}\n${tail}${matched}`;
}

async function endGroup(pgid) {
  if (!groupAlive(pgid)) return;
  try { process.kill(-pgid, "SIGTERM"); } catch { /* gone */ }
  const end = Date.now() + KILL_GRACE_MS;
  while (Date.now() < end && groupAlive(pgid)) await new Promise((r) => setTimeout(r, 50));
  if (groupAlive(pgid)) { try { process.kill(-pgid, "SIGKILL"); } catch { /* gone */ } }
}

export async function stopJob(id) {
  const j = jobs.get(id);
  if (!j) throw new ToolError(`no job ${id}`);
  await endGroup(j.pid);
  return `stopped ${j.id}`;
}

/** End every job (WorkMate is stopping). */
export async function stopAllJobs() {
  await Promise.all([...jobs.values()].map((j) => endGroup(j.pid)));
  jobs.clear();
}
