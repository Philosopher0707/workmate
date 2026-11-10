# Current state (2026-11-10, v0.3.0, `main`)

Dated history: `knowledge/history-2026-11.md`. Designs: `knowledge/accounts-design.md`. The audit that started this
round: `knowledge/recon-2026-11-09.md`. Work plan: `plan/workflow.json` (`python3 scripts/workflow.py next`).
Lessons with evidence: `AGENTS_LEARNING.md`.

## After the Mac restart (owner restarting 2026-11-10): do these in order

1. **Deploy** if it has not happened: `scripts/deploy-local.sh` (refuses while a task runs; deploys committed `main`).
   Check: `/usr/bin/grep -c '"credit"' desktop/dist/WorkMate.app/Contents/Resources/app/workmate/src/models.js` → 1.
2. **Open WorkMate** (done 2026-11-10 11:38 local, daemon pid 837) (Finder or `open desktop/dist/WorkMate.app`); automations only run while it is open.
3. **Antigravity: DONE 2026-11-10.** `agy` 1.4.12 runs. A live run through WorkMate's engine code (declined and approved)
   confirmed the real event shape (`{event, <event>:{…}}`; the old parser read none of it, fixed + fake replays the real shape).
   Still "experimental": its `--sandbox` did NOT block a write; unapproved runs now add `--mode plan` (workspace unchanged
   in a live test, but it can still run read-only shell commands: advisory, and the notice says so). Drop "experimental"
   when an enforced read-only mode exists.
4. **Fresh bundle:** `cd desktop && WORKMATE_ELECTRON_APP=dist/WorkMate.app WORKMATE_APP_OUT=dist/next/WorkMate.app
   node scripts/package-mac.mjs`, then launch it. If it starts, macOS's refusals are gone; record it.
5. **Accounts:** open ◉ Accounts and press Check on each row; WorkBuddy needs its one-time `/login` (Sign in button).
6. **ai-digest:** the watchdog reported real FAILs at 10:16 local (harness report stale since 2026-11-09T21:31Z, ingest
   stalled since 22:14Z). The daily maintenance run (10:20 local) had 3 `read_file` ENOENT: its prompt uses paths
   relative to `…/workspace/workspace`; rewrite it like the watchdog (workspace = the ai-digest root, exact paths).

## What is running for the owner

- **App:** `desktop/dist/WorkMate.app`, updated in place by `scripts/deploy-local.sh` (backup in
  `desktop/dist/backup-<date>/`). Fresh bundles were killed by macOS at launch on this Mac before the restart.
- **WorkMate engine model:** `nvidia/nemotron-3.5-super-vl:free` (corrected 2026-11-10: the setting had a trailing
  "." that OpenRouter routed to a paid variant, so every request got HTTP 402; no money was spent, usage stayed
  $1.70 of $5). Backups: `nvidia/nemotron-3.5-super-vl:free, openrouter/free`. Free models have daily limits.
- **Engines** (Run on, per task): WorkMate · Claude Code 2.1.292 (signed in, Claude subscription) · Codex 0.166.0
  (ChatGPT free plan, usage limit reached; model `gpt-6-luna`) · WorkBuddy's CodeBuddy 2.165.0 (needs `/login`) ·
  Antigravity `agy` 1.0.2 (experimental; blocked by macOS before the restart).
- **Owner settings:** reply limit 16384 tokens, 200 turns, local origins `localhost:3000, localhost:3001`,
  morning brief 09:30, engine approval "edits" (WorkMate asks).
- **Automations** (ai-digest at `~/active/workspace/workspace/workspace/ai-digest`):
  - `35f75b96` watchdog, every 4 h, read-only, 20-minute limit, runs in the ai-digest root.
  - `026fe81d` daily maintenance 09:00, allowed `bash`, `edit_file`, `write_file`; paths need fixing (step 6 above).

## What WorkMate is now (v0.3.0)

- Own agent loop (OpenAI-compatible, OpenRouter by default) with Agent / Plan / Ask, approvals, sub-agents, web,
  browser and computer use, skills, MCP connectors, memory, automations, Telegram/Slack.
- **Engines:** a task can run on Claude Code, Codex, WorkBuddy (CodeBuddy) or Antigravity instead, through their own
  headless programs and own sign-ins. They follow WorkMate's conventions: guidelines and memory, the task's earlier
  conversation handed over (or what they missed since their last turn), WorkMate approval cards (Claude Code per
  action over stdio; the others once per run; declined or unattended = read-only).
- **Accounts:** ◉ Accounts sheet, one card per engine; separate sign-ins (CLAUDE_CONFIG_DIR, CODEX_HOME,
  CODEBUDDY_CONFIG_DIR, GEMINI_HOME) and extra WorkMate API keys; free status checks; Terminal sign-in.
- **Reliability:** model chain with backups (retired, restricted, rate-limited, failing, no-credit → next model);
  runs survive reloads; sleep-aware scheduler; daemon log, Problems panel, daily session audit, morning brief,
  notifications; Changes card with diff and undo; background jobs; network guard, URL provenance, schema checks.
- **Task list:** search, pin, rename, export, delete with undo; collapsible todo list.

## Checks

- `npm test`: 132/132 (Node 26.7.0), local fakes only.
- Real-browser checks with real clicks: `scripts/ui-check-task-menu.mjs`, `scripts/ui-check-accounts.mjs`.
- Live model suite: `node scripts/live-smoke.mjs [--model m]` (7 tasks). Session audit: `node scripts/session-audit.mjs`.
- Logs and reports: `~/.workmate/logs/`.

## Not verified

- Real Telegram and Slack accounts; computer-use input (needs Accessibility and Screen Recording).
- Image generation against a real image model; third-party MCP servers.
- Codex, WorkBuddy and Antigravity end to end on the owner's accounts (limit, sign-in, macOS block).
