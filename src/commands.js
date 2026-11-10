// Slash commands typed in the composer. Action commands run here (no agent turn); prompt commands expand into a
// prompt the agent then works on. Only known commands are intercepted, so a path like /etc/hosts reaches the model.
import { compactSession } from "./compact.js";
import { STYLES } from "./prompt.js";

export const COMMANDS = {
  help: "List the commands",
  compact: "Summarize older turns to free context. /compact [what to keep in focus]",
  style: `Set the answer style for this task: ${Object.keys(STYLES).join(", ")}, or default. /style concise`,
  init: "Study this folder and save a project overview to project memory",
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
export async function runCommand(cmd, { session, config, emit, chat, signal, persist }) {
  const say = (text) => {
    session.messages.push({ role: "user", content: asked }, { role: "assistant", content: text }); // after the action, so /compact does not count itself as a kept turn
    emit({ type: "text", delta: text }); emit({ type: "assistant_done" }); persist(); emit({ type: "done", reason: "completed" });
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
  if (cmd.name === "compact") {
    try {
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
