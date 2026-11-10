# Current state (2026-11-10, v0.3.0, `main`)

Dated history of how it got here: `knowledge/history-2026-11.md`. The audit that started this round:
`knowledge/recon-2026-11-09.md`. Work plan: `plan/workflow.json` (`python3 scripts/workflow.py next`).

## What is running for the owner

- **App:** `desktop/dist/WorkMate.app`, updated in place with `scripts/deploy-local.sh` (copies the daemon code
  into the bundle and restarts the daemon; refuses while a task runs; backup in `desktop/dist/backup-<date>/`).
  A freshly built bundle is killed by macOS at launch on this Mac (AMFI, exit 137), so do not replace the bundle;
  relaunching the existing app after in-place deploys is verified.
- **Model:** `nvidia/nemotron-3-ultra-550b-a55b:free` (OpenRouter). The previous `stealth/crouton-alpha` was retired
  by OpenRouter on 2026-11-10. Free models have daily request limits.
- **Owner settings:** reply limit 16384 tokens, 200 turns, local origins `localhost:3000, localhost:3001`,
  backup models `nvidia/nemotron-3.5-super-vl:free, openrouter/free` (both 7/7 on the live suite; gemma-4-31b was
  rate-limited 0/7), morning brief at 09:30.
- **Automations** (ai-digest at `~/active/workspace/workspace/workspace/ai-digest`):
  - `35f75b96` watchdog, every 4 hours, read-only (no extra tools), 20-minute limit, runs in the ai-digest root.
    Verified 2026-11-10: four PASS lines, 0 problems. Old definition: `~/.workmate/automations.backup-2026-11-10.json`.
  - `026fe81d` daily maintenance at 09:00, allowed `bash`, `edit_file`, `write_file` (owner said yes 2026-11-09).
    Its prompt still uses paths relative to `…/workspace/workspace`; not yet run on the new code.

## Checks

- `npm test`: 131/131 (Node 26.7.0). Tests use local fakes only.
- 2026-11-10: model chain (live: 7/7 with the retired model as main, all through backups), notifications
  (FAIL-line alerts, Telegram, morning brief), Changes card with undo. Real-browser checks with real clicks.
- Task list (2026-11-10): search, rename, pin, export, delete with undo (trash 30 days), scheduled runs hidden by
  default; API `PATCH/DELETE /api/sessions/:id`, `POST …/restore`, `GET …/export`. Checked in a real browser.
- `node scripts/live-smoke.mjs`: 7 real tasks on the configured model; 7/7 on 2026-11-10.
- `node scripts/session-audit.mjs`: audit of real sessions; the daemon also runs it daily.
- Logs, audit reports and smoke reports: `~/.workmate/logs/`. The app's Problems panel shows warnings and errors.

## Engines (2026-11-10)

- Tasks can run on Claude Code (2.1.292, /opt/homebrew/bin/claude) or Codex (0.166.0) via their headless modes.
  Live through WorkMate: Claude Code wrote and read a file and resumed its session on the next message.
  Codex is signed in with a free ChatGPT account: its default `gpt-6-sol` is refused; the plan's `gpt-6-luna`
  (set as the owner's Codex model) reports a usage limit until it resets. opencode is installed but its login fails
  ("User not found", 401); not wired.
- Antigravity (`~/.local/bin/agy` 1.0.2, Google-signed) is wired as an experimental engine (`agy -p … --output-format
  stream-json`, `--conversation` to resume). Not run live: macOS kills agy at exec on this Mac ("ASP: Security policy
  would not allow process"), the same family as the fresh-bundle kills; the owner should restart the Mac, then
  verify the event fields with a live run.
- WorkBuddy (CodeBuddy Code CLI 2.165.0 inside WorkBuddy AI.app 5.9.4, run as `node …/codebuddy-lite-wb.mjs`) is wired;
  its output is Claude Code's stream-json. Live: it answers "Authentication required. Please use /login" because the
  standalone CLI has no sign-in (the app keeps its own); the owner signs in once in Terminal. Not taking the app's session.
- Engines run the owner's global Claude hooks (board, commonplace) like any Claude Code session.

## Accounts (2026-11-10)

- Design: `knowledge/accounts-design.md`. Accounts sheet + Run-on picker; separate sign-ins via CLAUDE_CONFIG_DIR /
  CODEX_HOME / CODEBUDDY_CONFIG_DIR / GEMINI_HOME; WorkMate key accounts; free checks; Terminal sign-in. 128 tests;
  real-click check `scripts/ui-check-accounts.mjs` (dark and light).

## Engines follow WorkMate conventions (2026-11-10)

- Owner: switching to Claude lost the session's context and Claude could not use Bash. Now: context handoff (all of
  it on a fresh engine session, the missed part on resume), WorkMate guidelines + memory via --append-system-prompt
  (Codex/agy: in the first prompt), Claude Code per-action approvals over stdio (control_request can_use_tool ->
  WorkMate card), per-run approval for Codex/WorkBuddy/Antigravity. Live with real Claude Code: it answered from the
  handed-over conversation and ran an approved Bash command. Codex not run live (account usage limit).

## Not verified

- Real Telegram and Slack accounts (only local fakes).
- Computer-use clicks and typing (needs Accessibility and Screen Recording permission).
- Image generation against a real image model.
- Third-party MCP servers.
- The daily maintenance automation's first run with its new permissions (due 2026-11-10 09:00).

## Next

1. Check the 09:00 daily maintenance run (Problems panel or `lastProblems`) and fix its paths the same way as the
   watchdog's if it misses files.
2. Owner testing: each gap the owner reports becomes a node in `plan/workflow.json`.
3. After a Mac restart, try a fresh bundle again (`npm run package:mac`); if it launches, deploy by bundle again.
4. Known residuals: browser navigation is checked before Chrome resolves the host (cannot be pinned); search-query
   screening is pattern-based; free-model daily limits.
