// Slash commands typed in the composer. Action commands run here (no agent turn); prompt commands expand into a
// prompt the agent then works on. Only known commands are intercepted, so a path like /etc/hosts reaches the model.
import { compactSession } from "./compact.js";
import { compactEngineSession } from "./engines.js";
import { recall } from "./recall.js";
import { STYLES } from "./prompt.js";
import { listPlaybooks, validatePlaybook, runPlaybook, reportText, EXAMPLE } from "./playbooks.js";

export const COMMANDS = {
  help: "List the commands",
  compact: "Summarize older turns to free context. /compact [what to keep in focus]",
  style: `Set the answer style for this task: ${Object.keys(STYLES).join(", ")}, or default. /style concise`,
  init: "Study this folder and save a project overview to project memory",
  recall: "Search earlier tasks and memory without the model. /recall tile lead time (add --all for every folder)",
  playbook: "Steps that only count as done when their receipt verifies. /playbook (list), /playbook <name> (run), /playbook check <name>, /playbook example",
  "security-review": "Review the uncommitted changes in this folder for security problems (read-only)",
};

const PROMPTS = {
  init: "(/init) Study this workspace: its structure, README, how it is built, tested and run, and its conventions. Then save a concise project overview (what it is, key folders, build/test commands, conventions, gotchas) as long-term project memory with memory_write (kind long_term, scope project, mode replace). Say what you saved.",
  "security-review": "(/security-review) Review the pending changes in this workspace for security problems. Use `git status` and `git diff` (and `git diff --staged`) to see them. Look for injection, unsafe file or shell use, secrets, missing authorization, unsafe deserialization and risky dependencies. Do not modify anything. Report each finding with file:line, severity (high/medium/low), why it matters and a fix; if there is nothing to report, say so plainly and what you checked.",
};

export function parseCommand(text) {
  const m = /^\/([a-z][a-z-]*)(?:\s+([\s\S]*))?$/.exec(String(text).trim());
  return m && COMMANDS[m[1]] ? { name: m[1], arg: (m[2] || "").trim() } : null;
}

/** Run a command. Returns { done: true, outcome } when it is fully handled, or { prompt } to give the agent. */
export async function runCommand(cmd, { session, config, emit, chat, signal, persist, approve, ask, runTurn, account = null, accountEnv = {} }) {
  const say = (text) => {
    session.messages.push({ role: "user", content: asked }, { role: "assistant", content: text }); // after the action, so /compact does not count itself as a kept turn
    emit({ type: "text", delta: text }); emit({ type: "assistant_done" }); persist(); // the run kernel says "done"
    return { done: true, outcome: "completed" };
  };
  const asked = (cmd.arg ? `/${cmd.name} ${cmd.arg}` : `/${cmd.name}`);
  if (PROMPTS[cmd.name]) return { prompt: cmd.arg ? `${PROMPTS[cmd.name]}\nExtra instructions: ${cmd.arg}` : PROMPTS[cmd.name] };
  if (cmd.name === "help") return say(`Commands:\n${Object.entries(COMMANDS).map(([n, d]) => `- /${n}: ${d}`).join("\n")}`);
  if (cmd.name === "style") {
    const want = cmd.arg.toLowerCase();
    if (!want) return say(`Style for this task: ${session.style || config.outputStyle || "default"}. Choose: default, ${Object.keys(STYLES).join(", ")}.`);
    if (want !== "default" && !STYLES[want]) return say(`Unknown style "${cmd.arg}". Choose: default, ${Object.keys(STYLES).join(", ")}.`);
    if (want === "default") delete session.style; else session.style = want;
    return say(`Style set to ${want} for this task.`);
  }
  if (cmd.name === "recall") {
    const all = /(^|\s)--all\b/.test(cmd.arg), q = cmd.arg.replace(/(^|\s)--all\b/, " ").trim();
    if (!q) return say("Usage: /recall <words to look for> [--all]. Searches earlier tasks in this folder and memory notes.");
    const r = recall(session.workspace, q, { scope: all ? "all" : "workspace", limit: 6, excludeId: session.id });
    return say(r.hits.length ? `Found ${r.hits.length} (searched ${r.searched} passages):\n${r.hits.map((h, i) => `${i + 1}. ${h.where}\n   ${h.snippet}`).join("\n")}` : `Nothing found for "${q}" in ${r.searched} passages${all ? "" : ". Add --all to search tasks from every folder"}.`);
  }
  if (cmd.name === "playbook") return playbookCommand(cmd, { session, config, emit, chat, signal, persist, approve, ask, runTurn, say, asked });
  if (cmd.name === "compact") {
    try {
      if (session.engine && session.engine !== "workmate") {
        const r = await compactEngineSession({ engine: session.engine, session, config, instructions: cmd.arg, signal, account, accountEnv, chat, emit });
        if (r.empty) return say(r.message || "Nothing to compact yet.");
        if (r.ok) return say(r.message || "Conversation compacted.");
        return say(`Could not compact: ${r.error || "unknown error"}. Nothing was changed.`);
      }
      const r = await compactSession(session, { chat, config, instructions: cmd.arg, signal });
      if (!r) return say("Nothing to compact yet: the conversation is short.");
      return say(`Compacted: ${r.replaced} earlier messages replaced by a summary (${Math.round(r.before / 1000)}k → ${Math.round(r.after / 1000)}k characters). The originals are archived.`);
    } catch (err) {
      if (signal?.aborted) throw err;
      return say(`Could not compact: ${err.message}. Nothing was changed.`);
    }
  }
  return say("Unknown command.");
}

async function playbookCommand(cmd, { session, config, emit, chat, signal, persist, approve, ask, runTurn, say, asked }) {
  const all = listPlaybooks(session.workspace);
  const [first, ...rest] = cmd.arg.split(/\s+/).filter(Boolean);
  if (!first) {
    if (!all.length) return say("No playbooks yet. A playbook is a JSON file in .workmate/playbooks/ (this folder) or ~/.workmate/playbooks. `/playbook example` shows one; ask me to write one for your routine.");
    return say(`Playbooks:\n${all.map((p) => `- ${p.name} (${p.level}, ${p.steps} steps)${p.errors.length ? ` — INVALID: ${p.errors[0]}` : ""}${p.description ? `: ${p.description}` : ""}`).join("\n")}\n\nRun one with /playbook <name>.`);
  }
  if (first === "example") return say(`Save this as .workmate/playbooks/daily-check.json, then run /playbook daily-check:\n\n\`\`\`json\n${JSON.stringify(EXAMPLE, null, 2)}\n\`\`\`\nA step needs "do" (what to do), "expect" (the receipt WorkMate checks itself: file, http or command), or both. A step with no "expect" is reported as unverified, never as done.`);
  if (first === "check") {
    const p = all.find((x) => x.name === rest[0]);
    if (!p) return say(`No playbook named "${rest[0] || ""}". ${all.length ? `Available: ${all.map((x) => x.name).join(", ")}` : "There are none yet."}`);
    return say(p.errors.length ? `Playbook ${p.name} has problems:\n${p.errors.map((e) => `- ${e}`).join("\n")}` : `Playbook ${p.name} is valid: ${p.steps} steps.`);
  }
  const p = all.find((x) => x.name === first);
  if (!p) return say(`No playbook named "${first}". ${all.length ? `Available: ${all.map((x) => x.name).join(", ")}` : "There are none yet; try /playbook example."}`);
  if (p.errors.length) return say(`Playbook ${p.name} has problems and was not run:\n${p.errors.map((e) => `- ${e}`).join("\n")}`);
  session.messages.push({ role: "user", content: asked });
  persist();
  const run = await runPlaybook(p.pb, { session, config, emit, signal, approve, ask, chat, runTurn });
  const report = reportText(p.pb, run);
  session.messages.push({ role: "assistant", content: report });
  emit({ type: "text", delta: report }); emit({ type: "assistant_done" }); persist();
  return { done: true, outcome: run.aborted ? "aborted" : "completed" };
}
