// Permission modes: how much a task may do without asking. The one place that decides it (app.runTurn applies it to
// WorkMate's own tools, engines' requests and the bridge alike). It decides on what an action DOES (its effect), never on
// a tool's or an engine's name: each tool declares its effect (`effect` in its definition), each engine driver classifies
// its own tools (engineEffect in engines.js), and a request without a known effect is asked (fail closed).
// Seen in the owner's tasks (2026-11-12..14): 50 questions for bash_unsandboxed, all answered Allow, mostly plain commands
// in a folder next to the chosen one; "asked every time" with no way to say "yes for this task".
//
//   ask       every change asks (the "always allow X in this task" button still works)          — the default
//   auto_edit file edits, sandboxed shell commands, isolated sub-agents and sandboxed engine runs run without asking
//             (they stay in the folder and can be undone)
//   auto      also shell outside the sandbox, web pages, the browser, memory, connectors, git commits, engine runs and
//             controlling the Mac (screen, mouse, keyboard: owner, 2026-12-16, "allow everything in the task" must
//             stop the computer-use questions too)
//
// Still asked in every mode: spending money, changing WorkMate itself (skills, connectors, automations), and a shell command after this run read web or connector content (the request carries that warning: a
// page may have planted it) until the person allows one such command; content that looks like instructions asks again. Only attended runs use a mode: an automation keeps its own list.

export const APPROVAL_MODES = ["ask", "auto_edit", "auto"];
export const APPROVAL_LABELS = { ask: "Ask every time", auto_edit: "Auto-edit", auto: "Auto-approve" };

// What an action does. Tools and engine drivers name one of these.
export const EFFECTS = {
  read: "reads only",
  edit: "edits files in the workspace (recorded, can be undone)",
  shell: "runs a command in the sandbox (writes only in the workspace)",
  delegate: "starts sub-agents in their own git worktree",
  engine_run: "lets an engine work on this task",
  shell_outside: "runs a command outside the sandbox, as your user",
  network: "opens a web address or sends a search",
  browser: "acts in the browser window",
  memory: "changes long-term memory",
  external: "acts through a connector (outside this computer)",
  vcs: "commits in git",
  control: "controls the Mac (screen, mouse, keyboard)",
  spend: "spends money",
  self: "changes WorkMate itself (skills, connectors, automations)",
};
const NEVER_AUTO = new Set(["spend", "self"]);
const AUTO_EDIT = new Set(["read", "edit", "shell", "delegate"]);
const SHELLS = new Set(["shell", "shell_outside"]);

export function approvalModeOf(session, config = {}) {
  const m = session?.approvalMode || config.approvalMode;
  return APPROVAL_MODES.includes(m) ? m : "ask";
}

/** The effect a tool call has: the tool's own declaration (a value or a function of the arguments); unknown otherwise. */
export function effectOf(tool, args = {}) {
  const e = typeof tool?.effect === "function" ? tool.effect(args) : tool?.effect;
  if (EFFECTS[e]) return e;
  return tool?.access === "read" ? "read" : "unknown";
}

/** Whether `mode` lets this approval request through without asking. Decided on req.effect; unknown is asked. */
export function autoAllows(mode, req = {}) {
  if (mode !== "auto_edit" && mode !== "auto") return false;
  const effect = req.effect;
  if (!EFFECTS[effect] || NEVER_AUTO.has(effect)) return false;
  if (req.note && SHELLS.has(effect)) return false; // web content was read earlier in this run
  // An engine that cannot ask per action asks once per run: Auto-edit allows it only when the engine's work is held to
  // the folder by a sandbox (Codex's own, Copilot under macOS's); otherwise it acts as your user.
  if (effect === "engine_run") return mode === "auto" || req.sandboxed === true;
  if (mode === "auto_edit") return AUTO_EDIT.has(effect);
  return true;
}
