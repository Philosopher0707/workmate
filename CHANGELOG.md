# Changelog

All notable changes to WorkMate. Dates are when the release was made.

## Unreleased

### Interface
- The changed-files card is one line that opens on a click, and no longer lists the commands that were run.
- Model, engine and account stay with their own task: a pick for a new task no longer shows on other tasks, the picked
  account is used, and the pick is remembered after a restart.
- The task sidebar can be hidden and shown (button or ⌘B); the choice is remembered, and a dot shows when a hidden
  task needs you.

### Automations
- Backup agents: when an automation's agent fails before doing anything, the next one takes over in the same task.
- A free OpenRouter model that ended no longer blocks the backup models.

## 0.4.0 (2026-12-16)

### Computer use
- Works again, and says why when it cannot: before acting it checks Screen Recording, Accessibility and a locked
  screen, and every refusal names the permission and the fix. That includes the case where System Settings shows
  WorkMate as allowed but the grant belongs to an older build.
- Settings → Hands-on tools shows what macOS allows right now. "Ask macOS for permission" clears a stale grant and
  asks again.
- One task controls the screen at a time, and actions never overlap. Each action returns a fresh screenshot.
- Keys: punctuation, F1–F12 and aliases, with modifiers pressed as real keys. Typing turns newlines and tabs into
  keys. Scroll at a point or sideways. New `computer_move` and `computer_drag`.
- "Allow everything in this task" (Auto-approve) now covers computer use, and one "Always allow computer use"
  covers every computer tool.

### Interface
- New colour tokens and SVG icons, a one-row composer with a mode hint, tasks grouped by state, a Workspace sheet,
  approvals pinned in view with Y/A/N keys, and a sidebar drawer in narrow windows.
- The task list has a close button. Task lists from engines (Antigravity's steps, OpenCode's todos) are shown and
  kept with the task.
- Checkpoints record the engine that did each run.

### Project
- MIT license, CI on every pull request, contributing and security guides, issue and pull request templates.

## 0.3.1 (2026-12-02)

- A task keeps the model, effort and account it started with. The model button shows "→ ran X" when a backup
  model ran.
- Codex reports the model it really ran on. Network failures are explained in plain words.
- Engine versions are checked in parallel. Gemini/Antigravity no longer refuses every request.

## 0.3.0 (2026-11-16)

- Run kernel with one lifecycle for every surface, an event log per task, spend limits, a usage ledger, golden-task
  evals and engine version contracts. Antigravity runs over ACP. See `knowledge/history-2026-11.md`.
