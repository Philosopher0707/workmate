# WorkMate history, October–November 2026

The dated session records that used to live in CONTEXT.md (moved here 2026-11-10, unchanged below this
line). Current state: `CONTEXT.md`.


## Done

- WorkBuddy analysed with REA: `knowledge/workbuddy-analysis.md` (architecture, tools, and the mapping to WorkMate).
- WorkMate 0.2: desktop app (Electron shell + supervised daemon), Agent/Plan/Ask with Run-this-plan, 19 built-in
  tools plus browser (7) and computer (5) tools, sub-agents, ask_user, web search, image generation, skills with
  audit/install/enable, MCP stdio+HTTP with Trust, automations, memory, Telegram and Slack channels, settings UI.
- `npm test`: 56/56 pass. Mutation probe: 34/34 guards killed.
- First real run analysed and fixed (search blocked by CAPTCHA, lost sub-agent errors, budget stop, overload); see AGENTS_LEARNING.md.
- Live with the user's free OpenRouter model: one search task and a three-sub-agent task completed.
- `desktop/dist/WorkMate.app` built (Electron 44.7.0, ad-hoc signed, 287 MB) and verified by
  `desktop/scripts/verify-packaged.mjs` (bundled daemon routes + full app smoke run).
- UI driven by hand in the browser pane: trust a connector, plan → run, question, sub-agents, approval, file.
- Live: DuckDuckGo search returned real results (after one retry); Swift helper compiled and refused input
  without Accessibility permission, as designed.

## 2026-11-09: recon fixes (branch `fix/recon-gaps`, one commit per node; `main` is the baseline)

- Git repository created (`main` = baseline `ff92af9`). Work graph: `plan/workflow.json`.
- Fixed with regression tests (`test/gaps.test.js`, each checked to fail on the old code where practical):
  P1/P2 boundary (dangling links, grep), P3 bash process group, P4 stream idle watchdog + max_tokens
  truncation, P5 network guard + long-term-memory approval, tool-argument schema checks, context budget,
  one running-session registry. `npm test`: 70/70 (77/77 after the second pass, below).
- New app built at `desktop/dist/next/WorkMate.app` (bundle == source; bundled daemon routes all 200/401
  under system Node). **Blocked:** macOS AMFI kills the new bundle at launch (exit 137, "adhoc signed ...
  code signature validation failed"), and even an unchanged `ditto` copy of the running app. Small ad-hoc
  binaries run. Needs the owner: open it from Finder, approve in Privacy & Security if asked. Do not quit
  the running old app until the new one is confirmed: it may not relaunch either (unknown).

## Not verified

- Larger research tasks on the free model (rate limits); OpenRouter web search (paid, not run).
- Real Telegram and Slack accounts (only local fakes of their APIs).
- Computer-use clicks and typing (needs the user to grant Accessibility; only read-only helper commands ran).
- Image generation against a real image model (stub only).
- Third-party MCP servers (only the echo fixture and an HTTP stub).
- Long-running scheduler timer (tests call `tick()`).

## Next

0. Recon 2026-11-09: `knowledge/recon-2026-11-09.md` (confirmed gaps P1-P6 and the suggested order).
1. Owner opens `desktop/dist/next/WorkMate.app` from Finder (approve if macOS asks); then run
   `WORKMATE_APP_OUT=dist/next/WorkMate.app node scripts/verify-packaged.mjs` in `desktop/`, then swap it in.
2. Grant permissions and try computer use on a harmless task.
3. ~~Not a git repository yet.~~ Done 2026-11-09.
4. ~~Open from the recon~~: all fixed 2026-11-09 (second pass): runs survive reload and re-attach (also
   checked in a real headless Chrome: reload during an approval, replay, Allow, finished); API token only
   in the header (read-only file key for links); MCP stdio restart, bounded; Telegram groups need allowed
   users; URL provenance gate for unseen URLs. `npm test`: 77/77.
5. ~~Remaining, smaller~~: done 2026-11-09 (graph nodes search-egress, bg-reaper, dns-pin). `npm test`: 80/80.
   Residual, by design: browser_navigate is checked before Chrome resolves the host (cannot be pinned);
   search-query screening is pattern-based.
6. ~~Waiting on the owner~~: merged (main `9bdfe34`, tag `checkpoint/2026-11-09/main-before-recon-merge`) and
   deployed in place into the running `desktop/dist/WorkMate.app` (only `Contents/Resources/app/workmate/`
   replaced; old code in `desktop/dist/backup-2026-11-09/`; executable cdhash unchanged; daemon restarted by
   the app's supervisor). Live page checked: file key, Telegram allowed users, re-attach code present; state
   intact (19 sessions, 2 automations, key set).
7. Next: the owner tests and reports gaps (node owner-testing). To redeploy after a change: copy bin/src/public/
   skills into that folder and SIGTERM the daemon (`pgrep -f "dist/WorkMate.app/.*workmate.js serve"`).
   Rollback: copy `desktop/dist/backup-2026-11-09/workmate` back and SIGTERM the daemon.

## 2026-11-09 16:00: audit of the owner's real sessions → fixes (main 680bfed, deployed live)

- Local origins (`localhost:3000, localhost:3001` set for the owner; the watchdog's health check needed it).
- Per-automation `allowedTools` (Automations → permissions); none granted yet: the daily maintenance run needs
  bash/edit_file/write_file and the owner must grant them. Runs record `lastProblems`. grep `(?i)`.
- Deploy with `scripts/deploy-local.sh` (refuses while a task runs). 84/84 tests.
- Next: check the 16:00 watchdog run's outcome and lastProblems; owner decides the daily run's permissions.

## 2026-11-09 evening: reliable and productive pass (feat/reliable-productive → main)

- Owner said yes: daily maintenance automation granted bash, edit_file, write_file. Owner's reply limit raised to 16384.
- Scheduler verified live: the watchdog ran hourly on the new code (11:35, 12:35, 13:30 UTC).
- New: readable network errors; write_file append; automations side by side with a time limit; background
  jobs (bash background=true, job_output wait/until, job_stop); cached session list. 91/91 tests.
- Live run on the owner's model (CLI, throwaway workspace): background server, wait, curl 200, stop, append,
  read back all worked; it exposed Python pipe buffering and joined appends (both fixed).
- Still not verified: real Telegram/Slack, computer-use input, a real image model, third-party MCP servers,
  (Relaunch after in-place deploys is verified: the app process was started again at 17:10 and runs the
  deployed code; live state after deploy b23be3c: maxTokens 16384, local origins set, daily job's tools granted.)

## 2026-11-10: observability (daemon log, audit, live smoke) and a retired model

- OpenRouter retired the owner's model `stealth/crouton-alpha` (404). Switched the owner to
  `nvidia/nemotron-3-ultra-550b-a55b:free` (live suite 7/7). The daemon now detects a retired model.
- Overnight empty watchdog runs: started during macOS DarkWakes (pmset log); scheduler now waits 60 s after a
  wake, holds caffeinate during runs, retries once.
- Tools: `node scripts/live-smoke.mjs [--model m] [--only a,b]`, `node scripts/session-audit.mjs [--days 7]`;
  logs and reports in `~/.workmate/logs/`. 99/99 tests.
- Free-model limits: OpenRouter caps free models per day (lower without purchased credit); a long agent task
  can hit it. Watch Problems for 429s.
- Owner's watchdog findings (from the audit): its prompt says `workspace/ai-digest` but the model often tries
  `ai-digest` (5 ENOENT); it tries bash 10 times without permission.

## 2026-11-10: owner's watchdog fixed

- Automation 35f75b96 now runs in the ai-digest root (`…/workspace/workspace/workspace/ai-digest`), read-only (no
  tools beyond read/list/grep/web_fetch to localhost:3001/3000), 20-minute limit, explicit paths, UTC report date,
  FAIL on missing receipts. Old definition: `~/.workmate/automations.backup-2026-11-10.json`.
- Verified with "run now": 5 tool calls, 0 problems, four PASS lines + "all green".
- WorkMate change: the system prompt carries local time with UTC offset ("Now"), not only the date.

## 2026-11-12: chat scrolling fix and the glass box round

- c8acdb5: the chat follows new output only at the bottom; "↓ Latest" button.
- 0e2f9b5..: glass box (nodes gb-events, gb-journal, gb-context, gb-engine-subs, gb-ui-*, gb-verify): sub-agents
  live/stoppable/kept, every call's context and cost, every step's gate, the journal and Activity panel, What it sees,
  always-allow chips, WorkMate notes; Claude Code and Copilot sub-agents attributed (recorded 2.1.311 / 1.0.107).
- Live: glassbox smoke PASS on nvidia/nemotron-3.5-super-vl:free (30k tokens, cost 0); a real Claude Code task with
  an Agent sub-agent attributed correctly.
- f5da564: a network failure (connect timeout to OpenRouter in the owner's 16:13 task) no longer sets the model aside
  or switches to a backup; each retry says what it waits out.
- 7365842: the owner's deck task showed background Bash as 7 sub-agents and "Stream closed" on the follow-up turn's
  permission requests; fixed (only local_agent is a sub-agent; stdin open while backgrounded work is pending).

## 2026-11-14: loop robustness

- Cloudflare 403 worded as a network block, not a sign-in (c67ccf1).
- bash `timeout`, stuck detection (outcome `stuck`), interrupted runs marked; from the 71-task audit.
