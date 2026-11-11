// Playbooks: a named, ordered list of steps. Each step says what to do (a prompt for the agent) and what proves it was
// done (a receipt WorkMate checks itself). The run reports per step: verified, failed or unverified (no receipt was
// defined: said plainly, never counted as done). A failed receipt gives the agent a bounded number of retries with the
// reason. Files: {workspace}/.workmate/playbooks/<name>.json (project) and ~/.workmate/playbooks (user).
import fs from "node:fs";
import path from "node:path";
import { projectDir, userDir } from "./config.js";
import { checkReceipt, validateExpect, fill } from "./receipts.js";
import { resolveInWorkspace } from "./tools.js";

export const MAX_STEPS = 30;
export const MAX_ATTEMPTS = 5;
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

export const playbookDirs = (workspace) => [["project", path.join(projectDir(workspace), "playbooks")], ["user", path.join(userDir(), "playbooks")]];

export function validatePlaybook(pb) {
  const errors = [];
  if (!pb || typeof pb !== "object") return ["a playbook is a JSON object"];
  if (!NAME_RE.test(pb.name || "")) errors.push("name: lowercase letters, digits and dashes, 1-40 characters");
  if (!Array.isArray(pb.steps) || !pb.steps.length) return [...errors, "steps: a non-empty list"];
  if (pb.steps.length > MAX_STEPS) errors.push(`steps: at most ${MAX_STEPS}`);
  const seen = new Set();
  pb.steps.forEach((s, i) => {
    const at = `steps[${i}]`;
    if (!s || typeof s !== "object") return errors.push(`${at}: must be an object`);
    if (!/^[a-z0-9][a-z0-9-]{0,29}$/.test(s.id || "")) errors.push(`${at}.id: lowercase letters, digits and dashes, 1-30 characters`);
    else if (seen.has(s.id)) errors.push(`${at}.id: "${s.id}" is used twice`); else seen.add(s.id);
    if (s.do === undefined && s.expect === undefined) errors.push(`${at}: needs "do", "expect" or both`);
    if (s.do !== undefined && (typeof s.do !== "string" || !s.do.trim() || s.do.length > 4000)) errors.push(`${at}.do: a prompt of up to 4000 characters`);
    if (s.attempts !== undefined && !(Number.isInteger(s.attempts) && s.attempts >= 1 && s.attempts <= MAX_ATTEMPTS)) errors.push(`${at}.attempts: a whole number 1-${MAX_ATTEMPTS}`);
    if (s.expect !== undefined) errors.push(...validateExpect(s.expect, `${at}.expect`));
    if (s.do === undefined && s.attempts > 1) errors.push(`${at}.attempts: a check-only step has nothing to retry`);
  });
  return errors;
}

/** Playbooks visible from this workspace (project ones shadow user ones of the same name). */
export function listPlaybooks(workspace) {
  const out = new Map();
  for (const [level, dir] of [...playbookDirs(workspace)].reverse()) { // user first, project overrides
    let files = []; try { files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")); } catch { continue; }
    for (const f of files) {
      let pb, errors;
      try { const st = fs.lstatSync(path.join(dir, f)); if (!st.isFile() || st.size > 200_000) throw new Error("not a regular file under 200 KB"); pb = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")); errors = validatePlaybook(pb); } catch (err) { pb = { name: f.replace(/\.json$/, ""), steps: [] }; errors = [`not valid JSON: ${err.message}`]; }
      if (!errors.length && pb.name !== f.replace(/\.json$/, "")) errors.push(`name "${pb.name}" must match the file name`);
      out.set(f.replace(/\.json$/, ""), { name: f.replace(/\.json$/, ""), description: String(pb.description || "").slice(0, 200), level, steps: pb.steps?.length || 0, errors, file: path.join(dir, f), pb });
    }
  }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export const EXAMPLE = {
  name: "daily-check",
  description: "Run the checks, then prove they passed",
  steps: [
    { id: "tests", title: "Run the tests", do: "Run the project's test command and fix any failure you caused.", expect: { command: "npm test", exit: 0 }, attempts: 2 },
    { id: "report", title: "Write today's report", do: "Write a short status report to reports/{{date}}.md.", expect: { file: "reports/{{date}}.md", fresh_minutes: 30 } },
    { id: "health", title: "Server is healthy", expect: { http: "http://localhost:3000/api/health", json: { status: "ok" } } },
  ],
};

/**
 * Run a playbook. `runTurn` is the agent's turn function (passed in: this module must not import the agent). Nested turns'
 * "done" events are held back so the caller's stream ends once, at the end of the playbook.
 */
export async function runPlaybook(pb, { session, config, emit, signal, approve, ask, chat, runTurn, now = () => new Date() }) {
  const results = [];
  let aborted = false;
  // Files the agent wrote with write_file/edit_file during the run: a receipt marked not_written_by_agent rejects them.
  const agentWritten = new Set();
  const stepEmit = (e) => {
    if (e.type === "tool_call" && (e.name === "write_file" || e.name === "edit_file") && e.args?.path) { try { agentWritten.add(resolveInWorkspace(session.workspace, e.args.path)); } catch { /* outside: not a receipt candidate */ } }
    if (e.type !== "done") emit(e);
  };
  const ctxFor = () => ({ workspace: session.workspace, config, signal, approve, now: now(), agentWritten });
  for (let i = 0; i < pb.steps.length && !aborted; i++) {
    const step = pb.steps[i];
    const label = `${i + 1}/${pb.steps.length} ${step.title || step.id}`;
    const attempts = step.do ? (step.attempts || 2) : 1;
    emit({ type: "notice", message: `Playbook ${pb.name}: step ${label}` });
    let verdict = { ok: null, evidence: "no receipt defined" };
    let tries = 0, lastWhy = "";
    for (let a = 1; a <= attempts; a++) {
      tries = a;
      if (step.do) {
        let base;
        try { base = fill(step.do, ctxFor()); } catch (err) { verdict = { ok: false, evidence: `step prompt: ${err.message}` }; lastWhy = verdict.evidence; break; }
        const text = a === 1 ? `(playbook ${pb.name}, step ${label}) ${base}` : `(playbook ${pb.name}, step ${label}, attempt ${a}) The check for this step failed: ${lastWhy}. Find the cause, fix it, and finish the step again.`;
        const outcome = await runTurn({ session, text, mode: "agent", config, emit: stepEmit, signal, approve, ask, chat, playbookStep: true });
        if (outcome === "aborted") { aborted = true; verdict = { ok: false, evidence: "stopped" }; break; }
        if (outcome === "error") { lastWhy = "the agent hit an error"; verdict = { ok: false, evidence: lastWhy }; continue; }
      }
      if (step.expect === undefined) break;
      verdict = await checkReceipt(step.expect, ctxFor());
      if (verdict.ok) break;
      lastWhy = verdict.evidence;
    }
    const status = verdict.ok === true ? "verified" : verdict.ok === false ? "failed" : "unverified";
    results.push({ id: step.id, title: step.title || step.id, status, attempts: tries, evidence: verdict.evidence });
    if (status === "failed" && !step.continue_on_failure) {
      for (const rest of pb.steps.slice(i + 1)) results.push({ id: rest.id, title: rest.title || rest.id, status: "skipped", attempts: 0, evidence: `not run: step ${step.id} failed` });
      break;
    }
  }
  return { results, aborted };
}


/** The run's report. FAIL lines start at the line's beginning so automations notice them (see failLines). */
export function reportText(pb, { results, aborted }) {
  const n = (s) => results.filter((r) => r.status === s).length;
  const lines = results.map((r) => (r.status === "verified" ? `PASS ${r.id} — ${r.evidence}${r.attempts > 1 ? ` (attempt ${r.attempts})` : ""}` : r.status === "failed" ? `FAIL ${r.id} — ${r.evidence} (after ${r.attempts} attempt${r.attempts === 1 ? "" : "s"})` : r.status === "unverified" ? `UNVERIFIED ${r.id} — ran, but no receipt was defined, so it is not counted as done` : `SKIPPED ${r.id} — ${r.evidence}`));
  return `Playbook ${pb.name}${aborted ? " (stopped)" : ""}: ${n("verified")} verified, ${n("failed")} failed, ${n("unverified")} unverified, ${n("skipped")} skipped.\n\n${lines.join("\n")}`;
}
