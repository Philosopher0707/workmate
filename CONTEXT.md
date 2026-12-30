# Current state (2026-12-30, v0.4.0, `main` @ `855ef15`)

The rounds before this rewrite (2026-11-09 … 2026-11-16) are in `knowledge/rounds-2026-11.md`; the dated record is
`knowledge/history-2026-11.md`; lessons with evidence are in `AGENTS_LEARNING.md` and `advanced_learning.md`; the work
plan is `plan/workflow.json` (`python3 scripts/workflow.py next`).

## API agent hardening & automated verification gate (2026-12-27 … 2026-12-30, `855ef15`, deployed)

Hardened the built-in API agent loop, sandbox, and memory boundaries (`855ef15`, deployed to
`desktop/dist/WorkMate.app/Contents/Resources/app/workmate` via `scripts/deploy-local.sh`, backup in
`desktop/dist/backup-2026-12-26/`):
- **Source & credential isolation (`src/sandbox.js`, `src/tools.js`, `src/skills.js`)**: `WORKMATE_ROOT` /
  `isWorkmateSource()` blocks `read_file`, `grep`, `installSkill`, built-in `skill` dir leaks, and OS Seatbelt reads
  (opt-in `WORKMATE_ALLOW_SELF_READ=1`). Seatbelt grants ancestor-only `file-read-metadata` traversal for
  `sandboxedCommand()` executables (e.g. `test/fixtures/fake-copilot.cjs`) while keeping `file-read-data` blocked and
  giving `sandboxedBash()` zero traversal exceptions. `extraWrite` auto-unhides its matching `DENY_HOME` dir.
- **Secret parity & memory safety (`src/sandbox.js`, `src/tools.js`, `src/memory.js`)**: single `isSecretFile()`
  predicate enforced by `read_file` and `grep` (allowing `.env.example/.sample/.template/.dist/.schema`); `shellEnv()`
  strips secret-like vars and agent sockets while preserving `MAX_TOKENS`; `writeMemory()` redacts secrets before disk
  write; `recall({ scope: "all" })` requires approval.
- **Live context calibration, single-turn compaction & overflow recovery (`src/context.js`, `src/compact.js`,
  `src/agent.js`)**: `calibrateCharsPerToken()` adapts `charsPerToken` via clamped EMA `[1.2, 4.2]`; `cutIndex()` falls
  back to safe assistant-turn boundaries without splitting tool pairs; `compactSession()` sizes transcripts to 85% of
  context budget and emits usage; `isContextOverflowError()` triggers emergency `keep: 1` compaction + `0.55x` ceiling
  single retry; `claim_check` skips on `turn === maxTurns - 1` to avoid tool-less final-turn deadlock.
- **Automated verification & living docs (2026-12-30)**: added Section E probes to `scripts/audit-inproc.mjs`, created
  `scripts/verify-hardening.mjs` (`npm run verify:hardening`, plus `--full` and non-destructive `--mutation` flags),
  and documented all invariants and root causes in `advanced_learning.md` and `AGENTS_LEARNING.md`.
- **Checks**: `npm test` (493 tests), `npm run verify:hardening`, `node scripts/verify-hardening.mjs --full --mutation`,
  `node scripts/audit-inproc.mjs`.

## Automations have backup agents (2026-12-25)

`fallbacks` on an automation (page: "backups" link; tool: automation_update): the next agent takes over when the one before
failed before doing anything. Order and rules: `automationSteps` (src/automations.js), `next` in `runAutomation`
(src/server.js). Nothing gets a permission it was not given: a backup engine needs its `<engine>:run` when the automation
grants tools. A run that began to act is never started again elsewhere. Owner's order (2026-12-25): Antigravity
gemini-helium, OpenCode deepseek-v4.1-flash-free, then WorkMate on OpenRouter's free models. Checks:
test/automation-fallback.test.js, `node scripts/ui-check-backups.mjs`.
Limit: an agent whose quota ends in the middle of the work fails the run; it does not move on.

## The task sidebar can be put away (2026-12-25)

Button in the sidebar's head, or ⌘B; the same button in the top bar (with New task beside it) brings it back, and a dot
on it means a task needs you. `toggleSide` in public/index.html is the one switch: wide window = collapse, narrow = the
drawer. Kept in the cookie `wm-side`, because the app's port changes at every start. Check: `node
scripts/ui-check-collapse.mjs`. Open: `prefs` (engine, model, task-list choices) are still in localStorage and so are
forgotten when the app restarts.

## WorkBuddy signs in on its own (2026-12-24)

Its program uses `~/.workbuddy-cli-home`, not the WorkBuddy app's encrypted sign-in (`workbuddyEnv` in the shared
engine_facts.mjs). Settings > Accounts > Sign in works with a VPN on; Fledge uses the same sign-in.

## Claude's live model list (2026-12-24)

The picker shows the models Claude Code itself names (`probeClaude` in src/catalog.js), not the three aliases of `--help`.
The same reader is in `~/SKILLS/coding-agent-engines/scripts/engine_catalog.mjs` (Fledge uses that one).

## Telegram answers from every engine (2026-12-23)

Antigravity and OpenCode answers never reached Telegram (`assistant_done` missing in src/acp.js); fixed there and in
src/channels.js. Live check of a chat channel with the real engines, without the owner's bot:
`node scripts/channel-live.mjs antigravity: opencode: claude: codex: copilot: workmate:`.

## Public on GitHub (2026-12-16)

`Philosopher0707/workmate` is public (MIT, CI on every pull request, v0.4.0 release). Its history was rewritten so
every commit carries the GitHub noreply address; this checkout commits with it too (repo-level git config). The old
private repository with all PRs #1-#13, branches and checkpoint tags is `Philosopher0707/workmate-archive` (remote
`archive` here); backups in `~/dev/_archive/workmate-pre-public-2026-12-16.git` and
`workmate-local-all-2026-12-16.bundle`. `main` has a ruleset: no force-push, no deletion.

## Computer use made robust (2026-12-16, PR #8, main aedb995, deployed)

Every real computer-use run had failed as "Error: 1": macOS holds WorkMate's Screen Recording and Accessibility
grants for an older build (TCC cdhash 2604…, running bundle 94d2…). Now: permission and locked-screen preflight with
plain fixes, Settings status + "Ask macOS for permission" button (GET/POST /api/computer), lease + queue, a
screenshot after every action, key parser, drag/move/scroll-at-point. Live check: `node scripts/computer-check.mjs`
(2026-12-16: both REFUSED through the app, as the TCC rows predicted). The owner re-granted after a
`tccutil reset`; `node scripts/computer-live.mjs` passed through the app (2026-12-16). The Settings button now clears a
refused grant itself before asking macOS. Auto-approve ("Allow everything in this task") covers computer use and one "Always allow
computer use" covers all computer tools (PR #11); the live check runs on Auto-approve and passed with 0 approvals.

## UI upgrade 2 (2026-12-18)

Owner: "use UI/UX skill and upgrade the design". Design from the UI UX Pro Max skill (AI-Native UI + Minimalism):
`knowledge/design-2026-12-18/README.md`; before/after pictures in `review.html` there. Neutral surfaces, one indigo
accent (blue and teal shown as alternatives), radius/shadow/motion tokens, focus rings, brand mark, Accounts and
Settings in the sidebar foot, task title in the top bar, suggestion cards, steps as a timeline, one card style, raised
composer, skill switches; fixed the composer `.who` style drawing a pill in the Accounts sheet. Pictures:
`SHOTS=<dir> node scripts/ui-shots.mjs [scene]` (`ACCENT=` tries another accent). Nodes `ui2-s1` … `ui2-s4`.
Checkpoint: tag `checkpoint/2026-12-18/main-before-ui-upgrade-2`. Note: `plan/WORKFLOW.md` is stale (only the first
node); `workflow.py graph` prints it but nothing checks it.

## UI upgrade (2026-12-14, all five slices built)

Design: `knowledge/design-2026-12-14/workmate-redesign.html` (open in a browser; also a private claude.ai artifact).
Five slices as graph nodes `ui-s1-tokens-icons` … `ui-s5-narrow`, PRs #2-#6, deployed with `scripts/deploy-local.sh`.
Browser checks added: ui-check-icons, -composer, -sidebar, -approval-keys, -narrow. Not built from the design: skill
switches (still enable/disable links), one merged engine+model picker (grouped instead), suggestion cards with icons.
Checkpoint before it: tag `checkpoint/2026-12-14/main-before-ui-upgrade`, app code copy in
`desktop/dist/backup-2026-12-14-pre-ui/`. Emoji ratchet in `test/ui-tokens-icons.test.js` shrinks per slice.
Preview servers: `serve --no-mcp --no-channels --no-scheduler` (else the daily engine-update job runs).

## Architecture after the design review (nodes k1-k6, 2026-11-16)

```
 page / Telegram / Slack / automations ──► app.runTurn (busy registry, journal, permission mode)
                                              │
                                    src/run.js  run kernel: settings snapshot, slash commands, title + message,
                                              │  changes, spend limits, usage ledger, event log, the one "done"
                     ┌────────────────────────┴───────────────────────┐
         driver: WorkMate loop (agent.js)              driver: engine (engines.js runEngineTurn)
         model → tools → model; executeCall gate        Claude Code / Codex / Copilot / Antigravity / WorkBuddy;
                                                        WorkMate's tools over the bridge (bridge.js)
```

- **Decisions and their one authority:** tool policy per mode `toolsForMode` (agent.js); the approval gate
  `executeCall`; what runs without asking `autoAllows` on the request's **effect** (permissions.js; tools declare
  `effect`, engines classify theirs in `engineEffect`); run lifecycle `runTask` (run.js); event shapes
  `EVENT_SCHEMA` (events.js); context budget `contextBudget` (context.js); spend limits `spendBudget` (run.js).
- **Prompt:** the unchanged part first, memory and the clock last (`stableChars`); Anthropic models get a cache
  breakpoint there. Budget is ~70% of the model's window from the provider's list; WORKMATE_CONTEXT_CHARS is a ceiling.
- **Spend:** per task $2 (asks to continue +50%; automations stop), per day $5 (automations wait); Settings → Spend
  limits, 0 = off. Usage ledger `~/.workmate/usage/YYYY-MM-DD.ndjson`, `GET /api/usage`, shown in Settings.
- **Event log:** `~/.workmate/sessions/<id>.events.ndjson` ({v, at, run, e}), trashed/restored with the task, 20 MB
  cap. Tests run with WORKMATE_CHECK_EVENTS=1: a run sending an event outside the schema fails. Tasks carry `v: 2`.
- **Evals:** `npm run eval [-- --model m | --engine claude]`, 10 golden tasks scored on the workspace and the answer;
  reports in `~/.workmate/evals/`, compared with the previous one. Baseline 2026-11-16: free model
  `nvidia/nemotron-3.5-super-vl:free` 10/10, 35 turns, 60 s, $0.
- **Engine contracts:** `TESTED_VERSIONS` in engines.js; another version is noted once per task; output nothing can
  read is an error. Installed here: claude 2.1.311, codex 0.166.0, copilot 1.0.112, agy 1.5.9.

## Checks

- `npm test` (310 on 2026-11-16, local fakes only), `npm run audit:security`, `node scripts/ui-check-*.mjs`
  (real browser; `ui-check-spend.mjs` is new), `node scripts/live-smoke.mjs`, `npm run eval`,
  `node scripts/session-audit.mjs` after every shipped round.
- Deploy only with `scripts/deploy-local.sh` (it refuses while a task runs).

## After the design review (2026-11-16, same day)

- Antigravity runs over ACP (`agy acp`, src/acp.js, agy >= 1.5.9): identity as a system-prompt addition, WorkMate's
  tools as the session's MCP server, resume by id, Plan mode set and enforced. Live-checked.
- Plan/Ask mode is enforced on Claude Code's questions (the first engine eval found Claude Code leaving plan mode and
  writing when an approver said yes).
- "Always allow" chips hold the daemon's key (approval cards carry `key`); `edit_file replace_all`; task menu
  "Download event log"; evals at 20 tasks.
- Eval baselines (20 tasks, 2026-11-16): free model nemotron-3.5-super-vl 20/20 (221 s, $0); Claude Code haiku 19/20
  before the Plan-mode fix (plan task passes after); Antigravity over ACP 20/20 (856 s); Copilot 19/20, the miss was a
  checker bug (a typographic apostrophe), passes after the fix. Engines report no turn count; Copilot reports no tokens.

- **OpenCode** (2026-11-16): an engine over ACP (`opencode acp`, 2.0.20) with every provider signed in to in OpenCode,
  including OpenCode Zen's free models (they work only inside OpenCode: the Zen API refuses them to other clients with
  FreeUsageLimitError). Settings → OpenCode model, e.g. `opencode/big-pickle`. And **OpenCode Zen as a provider** for
  WorkMate's own loop: Accounts → WorkMate → + Add key → OpenCode Zen, with a Zen API key and a model (paid models;
  only models served over chat completions work, Check says which).
  OpenCode eval (opencode/big-pickle, free): 9/9 passed until Zen's free usage limit stopped the rest (the run
  says so: "OpenCode reports a usage limit on your account"). Eval reports now keep why a run ended in error.

- **Summarized tasks keep every prompt on the page** (2026-11-17, 8a6fc30): the model gets the summary; the page and
  the export rebuild the conversation from the compaction archives (`fullConversation`, src/compact.js); journal
  entries carry `gm`, their place in that list. Check: `node scripts/ui-check-compacted.mjs`.

- **Sub-agents you can watch, and a main agent that stays free** (2026-11-23, design `knowledge/subagent-window-design.md`):
  OpenCode's sub-agents are cards with their own steps (shell commands shown) and reports, never the main answer;
  every sub-agent row has "Open in window" (`/?task=<id>&sub=<sub>`, an in-app window after the next app launch, a
  browser window until then); OpenCode is told to start long work with `background: true`, the turn then ends with the
  input free while the task's `opencode acp` process is kept (`liveHosts`, src/engines.js) and the next message goes to
  it; background events reach pages as `{type:"bg"}` on `/api/live` (replay: `GET /api/sessions/:id/background`),
  records are saved with the task, the sidebar marks such tasks ◑, Stop ends them, quitting ends them. Engine limits:
  30 min of silence (`engineIdleMinutes`) or 240 min (`engineMaxMinutes`), said as WorkMate's. Checks: acp.test.js
  (recorded opencode 2.0.20), `scripts/ui-check-subagents.mjs`, `scripts/ui-check-background.mjs`.

## Not verified / open

- Codex live (the account rejects every model), WorkBuddy (not installed), real Telegram/Slack, computer use.
- Antigravity's own permission preset (the owner's is AUTO) means it never asks per action; WorkMate's run approval
  decides, and Plan/declined runs are read-only (plan mode plus the sandbox).
- `session.allowedTools` keys: a WorkMate tool name, or `<engine>:<tool>` / `<engine>:run`; the page labels them.
- Paused behind the kernel, now unblocked: `wb2-im`, `wb2-media`, `wb2-teams`; `wb2-lsp`; owner testing continues.

## 2026-11-23 (later): background sub-agents for every agent that can (owner: "do this for other agents too")
- Done: WorkMate's own `task` tool `background: true`; Claude Code kept process (`--replay-user-messages`, held own
  follow-up); follow-up turns with the reports (daemon, max 3 in a row, none after Stop); `src/background.js` is the one
  authority; `scripts/ui-check-background-own.mjs`. Design: `knowledge/subagent-window-design.md` D3.
- Not possible headless: Codex, Copilot, Antigravity, CodeBuddy (one process per turn); cards and windows work.
- Owed: wb2 flaky test under load; per-child stop for OpenCode; spend question from a background child stops it.

## 2026-12-01: first launch after a restart, and engine updates from the app

- WorkMate opens on the first try after a Mac restart: MCP connectors start in the background and in parallel; the
  shell waits up to 60 s (commit 55f1e10). Proof owed: the owner's next restart.
- Engines update from inside the app (`src/engine-updates.js`): Accounts shows what is behind with Update now and
  Check now; once a day the idle ones update by themselves (Settings switch, on by default). Owed: first real daily
  pass in the owner's app (watch `engine_update` lines in `~/.workmate/logs/daemon-*.jsonl`).
