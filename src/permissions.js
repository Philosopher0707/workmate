// Permission modes: how much a task may do without asking. The one place that decides it (app.runTurn applies it to
// WorkMate's own tools and to engines' requests alike). Seen in the owner's tasks (2026-11-12..14): 50 questions for
// bash_unsandboxed, all answered Allow, mostly plain commands (git status, ruff, tests) in a folder next to the chosen
// one; "asked every time" with no way to say "yes for this task".
//
//   ask       every change asks (the "always allow X in this task" button still works)          — the default
//   auto_edit file edits and sandboxed shell commands run without asking (they stay in the folder and can be undone)
//   auto      also shell outside the sandbox, web pages, the browser, memory and engines' shell
//
// Still asked in every mode: controlling the Mac (computer_*), spending money (image_gen), changing WorkMate itself
// (skills, connectors, automations), and a shell command after this run read web or connector content (the request
// carries that warning: a page may have planted it). Only attended runs use a mode: an automation keeps its own list.
// Engines (Claude Code, Codex, Copilot, …) follow the same mode: it is the one setting for what runs without asking.

export const APPROVAL_MODES = ["ask", "auto_edit", "auto"];
export const APPROVAL_LABELS = { ask: "Ask every time", auto_edit: "Auto-edit", auto: "Auto-approve" };

const ALWAYS_ASK = /^(computer_|image_gen$|skill_install$|skill_manage$|mcp_config$|automation_update$|spend_limit$)/;
// "bash" is the sandboxed one (outside it is "bash_unsandboxed"); "task_worktree" starts sub-agents in their own git
// worktree (a branch; their own edits and commands are then asked one by one under the same mode).
const EDIT_TOOLS = new Set(["write_file", "edit_file", "bash", "task_worktree"]);
// Engines name their requests "<Engine> · <Tool>" (Claude Code · Write, Codex · apply_patch, …).
const ENGINE_EDIT = /^(write|edit|multiedit|notebookedit|read|glob|grep|ls|view|create|str_replace\w*|apply_patch|todowrite)$/i;
const SHELL = /^(bash|bash_unsandboxed|shell|exec|run_shell_command|terminal)$/i;

export function approvalModeOf(session, config = {}) {
  const m = session?.approvalMode || config.approvalMode;
  return APPROVAL_MODES.includes(m) ? m : "ask";
}

/** Whether `mode` lets this approval request through without asking. Unknown is never allowed (fail closed). */
export function autoAllows(mode, req = {}) {
  if (mode !== "auto_edit" && mode !== "auto") return false;
  const name = String(req.name || "");
  if (ALWAYS_ASK.test(name)) return false;
  const engineTool = name.includes(" · ") ? name.split(" · ").pop() : null;
  const tool = engineTool ?? name;
  if (req.note && SHELL.test(tool)) return false; // web content was read earlier in this run
  // Engines that cannot ask per action ask once per run ("Codex · run"): Auto-edit allows it only when the engine's
  // work is held to the folder by a sandbox (Codex's own, Copilot under macOS's); the others act as your user.
  if (engineTool === "run") return mode === "auto" || req.args?.sandboxed === true;
  if (mode === "auto_edit") return engineTool !== null ? ENGINE_EDIT.test(engineTool) : EDIT_TOOLS.has(name);
  return true;
}
