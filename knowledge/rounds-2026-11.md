# Current state (2026-11-12, v0.3.0, `main`; newest round at the end)

Dated history: `knowledge/history-2026-11.md`. Designs: `knowledge/accounts-design.md`. The audit that started this
round: `knowledge/recon-2026-11-09.md`. Work plan: `plan/workflow.json` (`python3 scripts/workflow.py next`).
Lessons with evidence: `AGENTS_LEARNING.md`.

## After the Mac restart (owner restarting 2026-11-10): do these in order

1. **Deploy** if it has not happened: `scripts/deploy-local.sh` (refuses while a task runs; deploys committed `main`).
   Check: `/usr/bin/grep -c '"credit"' desktop/dist/WorkMate.app/Contents/Resources/app/workmate/src/models.js` → 1.
2. **Open WorkMate** (done 2026-11-10 11:38 local, daemon pid 837) (Finder or `open desktop/dist/WorkMate.app`); automations only run while it is open.
3. **Antigravity: DONE 2026-11-10.** `agy` 1.4.12 runs; live runs through WorkMate's engine code confirmed the real event
   shape (`{event, <event>:{…}}`; the old parser read none of it). Its own `--sandbox` did not block a write, so an
   unapproved run now also gets `--mode plan` and, on macOS, runs under `sandbox-exec` with file writes denied (workspace
   included): verified live (declined run asked to write, no file made) and by test. "experimental" dropped.
4. **Fresh bundle:** `cd desktop && WORKMATE_ELECTRON_APP=dist/WorkMate.app WORKMATE_APP_OUT=dist/next/WorkMate.app
   node scripts/package-mac.mjs`, then launch it. If it starts, macOS's refusals are gone; record it.
5. **Accounts:** open ◉ Accounts and press Check on each row; WorkBuddy needs its one-time `/login` (Sign in button).
6. **ai-digest: DONE 2026-11-10.** Daily maintenance (`026fe81d`) now runs in the ai-digest root with exact relative paths
   (same permissions: bash, edit_file, write_file; backup `~/.workmate/automations.backup-2026-11-10-b.json`). The watchdog's
   FAILs (stale harness report, stalled ingest) are real; the 09:00 run is meant to repair them: check tomorrow's report.

## Hardening round (2026-11-10, commits after 6e82efc)

- `~/.workmate` was 0755 (sessions 0644, browser profile, checkpoints readable by any other account): the daemon now forces
  it to 0700 at start (`ensurePrivateHome`), sessions are written 0600.
- Every response carries nosniff / frame-deny / no-referrer; the page has a CSP (self only, inline script kept). Token compare
  is constant-time. Real-browser checks pass under the CSP (`scripts/ui-check-*.mjs`; the accounts one had a stale expectation).
- Antigravity read-only is OS-enforced (above). Not applied to WorkBuddy/Codex (Codex has its own sandbox; WorkBuddy unverified).

## Round 2 (2026-11-10): budget guard, folder tag, automation health

- **Budget guard (`src/llm.js`):** a 402 "can only afford N" lowers the reply limit to 90% of N (min 1024), retries at once and
  remembers it 10 min per model. A hopeless balance is still an error (then the backup-model chain). Seen live: key could pay
  6416 of 16384.
- **Folder tag:** task rows show the folder when it is not the chosen one; the composer shows "📁 folder" (files are written only
  there). A person's message rebinds an old task to the chosen folder (notice, `session_rebound` log).
- **Automation health:** `failStreak`, `failingSince`, `lastOkAt` per automation; with notify "failures" a standing failure is
  announced on runs 1, 3, 10 (then daily-ish) and its recovery once; the list shows "failing N runs in a row" / "ok".
- Checks: `scripts/ui-check-folder-tag.mjs` (real browser), `npm test` 140/140.

## Round 3 (2026-11-10): WorkBuddy 5.9.4 study and what it lacked (graph nodes `wb2-*`)

Study (REA + shipped files): `knowledge/workbuddy-5.9.4-gap.md`. Built and live-verified:
- **Compaction (`src/compact.js`):** past 60% of the context budget (and on `/compact`) older turns become a model summary; the last 2 user
  turns stay verbatim; originals archived (masked) in `~/.workmate/sessions/archive/`; max 2 per message; a failed summary falls back to
  `fitContext`. Live: facts survived (kitchen budget/contractor recalled after compaction).
- **Slash commands (`src/commands.js`):** /help /compact /style /init /security-review; only known commands are intercepted; composer shows hints.
- **Output styles:** concise, proactive, explanatory, learning (Settings default, `/style` per task).
- **Tool search:** MCP tool schemas beyond 8,000 chars are sent by name only; `tool_search` loads them (kept per task); saves the connector's schema size on every request.
- Deferred (nodes in the graph with reasons): worktrees, structured forms, workflow engine, LSP, media tools, teams/A2A, more IM channels, bash OS sandbox.
- Checks: `npm test` 152/152; `scripts/ui-check-commands.mjs`.

## Round 4 (2026-11-10): our own designs (graph nodes `wb3-*`)

- **Playbooks with receipts (`src/playbooks.js`, `src/receipts.js`):** `/playbook <name>` runs a JSON playbook (`.workmate/playbooks/` or
  `~/.workmate/playbooks`; `/playbook example` prints one). A step has `do` (a prompt for the agent) and/or `expect` (a receipt WorkMate
  checks itself: `file` exists/fresh/contains/json, `http` to an allowed local URL, `command` through bash approval). Done only when the
  receipt verifies; a failed receipt retries with the reason (bounded, default 2, max 5) then stops and skips the rest; no receipt =
  reported UNVERIFIED, never done. Report lines `PASS/FAIL/UNVERIFIED/SKIPPED id — evidence`: `FAIL` lines trigger automation alerts, so an
  automation whose prompt is `/playbook name` gets real verdicts. Live: it caught a model claim that a file had 5 lines (it had 4 newlines).
- **`ask_form`:** several typed answers in one step (text, number, yes_no, choice, multi); form card in the page, `name: value` lines in chats;
  answers validated and typed. The real-browser check found a bug no unit test could (a `:` in a pending id broke a `#id` selector).
- **Memory review:** every note file listed (older ones marked), editable in the page (secrets masked), Delete moves to `memory/.trash`;
  a MEMORY.md over 8000 characters is flagged (its end never reaches a prompt).
- Checks: `npm test` 161 tests; real-browser `scripts/ui-check-{forms,memory,commands,folder-tag,task-menu,accounts}.mjs`.

## Round 5 (2026-11-10): claims and recall (graph nodes `wb4-*`)

- **Claim checker (`src/claims.js`):** before a turn ends (agent mode, top level) the files the answer says it created/wrote/saved are looked
  up in the workspace; if any is missing the agent gets ONE automatic correction (`[Automatic check, not from the user] …`), else the
  answer stands. Negations, URLs, outside-workspace paths, code blocks and file names inside prose are not claims. Bounded: once per message.
- **recall (`src/recall.js`):** BM25 over past tasks (user/assistant text, summaries) and memory notes, mtime-cached; tool `recall` and
  `/recall words [--all]` (no model call). Results are framed as history/data. Live: 659 passages searched in 34 ms cold, 2 ms warm.
- Checks: `npm test` 167 tests.

## Live playbook run on ai-digest (2026-11-10, evening)

Ran `/playbook daily-maintenance` on the real project (bash only, 25-minute cap). It failed honestly at step 1 ("the agent hit an error"): the
model's replies were cut by a 402 (below). Findings that changed the design: (1) the free model tried to write `latest-report.json` itself
(file tool, refused) and then forged it with `echo` (bash): a file receipt is forgeable by an agent with a shell, so the harness step now uses a
`command` receipt (WorkMate runs `.agent/setup.sh --full` itself, `timeout_s` up to 1800) plus `not_written_by_agent` on the file; (2) my
playbook looked for `overall` but the real report has `summary.overall` (caught by running it for real); (3) the real harness was re-run
afterwards to regenerate a genuine report (4/4 sensors pass). **OpenRouter:** key limit $5, used $1.71, so the key is fine; the 402 says the
*account* can afford only ~2-4k tokens per reply: top up the OpenRouter account credit (not the key limit).

## Security and bug audit (2026-11-11)

`knowledge/security-audit-2026-11-11.md`: 8 findings fixed with regression tests (ReDoS guard `src/safere.js`; linked SKILL.md/memory/playbooks and
untrusted project skills; browser request guard against redirects/scripts to internal addresses; IPv6 SSRF forms; keys stripped from
command environments; git-host check for skill installs; approval card shows hidden characters and edit text), 100+ probes that held,
and residual risks. Re-run with `npm run audit:security` (needs Chrome for the two UI audits).

## Security round 2 (2026-11-11): residual risks decided and built (`sec2-*` nodes)

Bash and background jobs run in a macOS sandbox by default (`src/sandbox.js`; `bash_unsandboxed` = separate approval, every time, listed explicitly
for automations); taint gate (no network for unattended bash after web content, `networkAfterWeb` per automation: the daily maintenance has it);
injection signals (`src/injection.js`); browser through a pinning proxy (`src/pinproxy.js`); runtime patch check (`npm run check:versions`).
Setting `bashSandbox` on/off. Table with proof: `knowledge/security-audit-2026-11-11.md` (Round 2). **Owner decision owed:** Electron 44.7.0 is 4 patch
releases behind (44.11.1); updating means downloading Electron (~110 MB, graph gate "download") and a fresh bundle (macOS AMFI risk, checklist step 4).

## GitHub Copilot engine (2026-11-11)

`copilot` is a sixth engine (Run on → GitHub Copilot): events recorded from a live run, `--deny-tool` read-only (CLI-enforced) unless the run is approved,
always inside the OS sandbox, ended 4 s after its result. Details and the recorded event shapes: `knowledge/copilot-cli.md`. Live-verified through WorkMate on the
real binary (read, denied write, approved write). Settings: `copilotModel`, `copilotBin`.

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

## 2026-11-12: chat scrolling bug

- Bug: every streamed event and every `add()` set `#log.scrollTop = 1e9`, so the reader could not scroll up while the agent worked (measured: scrolled to 0, a new line moved it to 5824).
- Fix (`public/index.html`): `pinned` state; the log follows output only while within 80 px of the bottom; a "↓ Latest" button (`#jump`) appears when scrolled up; the user's own message, approval/question cards and opening a task always scroll into view. Check: `scripts/ui-check-scroll.mjs` (failed before the fix, passes after).

## Glass box round (2026-11-12, graph nodes `gb-*`): nothing behind the curtain

Owner: "take the authority and build this workmate as you think it should be … user should be able to see what the
subagents are doing." Design and decisions: `knowledge/glass-box-design.md`; engines: `knowledge/engine-subagents.md`.
- **Sub-agents** are announced (queued), stream their own steps under their card, can be stopped one by one
  (`POST /api/sessions/:id/subagents/:sub/stop`), and leave a record with the task (`session.subagents`: prompt,
  steps, capped transcript, report, numbers). Claude Code's and Copilot's sub-agents show the same way (from recorded
  runs; their CLIs cannot stop one sub-agent, the card says so).
- **Every model call** says what it carried and cost (`turn`, `context`, `usage` events; OpenRouter sends usage and
  the serving provider without being asked). **Every step** says who let it run (`gate`), how long, sandbox/network.
- **Journal** (`src/journal.js`, `session.activity`, 3000 entries) from one recorder in `app.runTurn`: the Activity
  panel, run summary lines and history all read it. **What it sees** sheet: the exact last prompt by section
  (`GET .../context`). **Always allowed here** chips with ✕ (PATCH can only narrow `allowedTools`).
- WorkMate's own messages carry `meta {by: workmate}` (stripped before every request by `forModel`) and show as notes.
- Checks: `test/glassbox.test.js` (mutation-checked), `scripts/ui-check-run.mjs`, `scripts/ui-check-subagents.mjs`,
  `scripts/audit-xss.mjs` (extended; it found unescaped journal numbers, fixed), live-smoke `glassbox` case.
- Limits: sessions with many sub-agents grow (transcripts up to 3 MB per task, written on each save); engines report
  only total tokens per sub-agent; the sheet shows the last call's prompt (the journal has every call's manifest).
- Shipped: fffaf87 (glass box), f5da564 (network failures no longer rest the model; "Can't reach host" wording),
  7365842 (Claude Code background Bash is a step tag, not a sub-agent; stdin stays open for the follow-up turn,
  bounded 10 min). All deployed; 216 tests, ui-checks and audit:security pass.
- Owner's deck task 7c7a0a6a still holds 7 bogus sub-agent records from before 7365842 (left as they are: history).
- **Deferred by the owner (2026-11-14): spend limits** (graph node `spend-limits`, gate owner): today WorkMate measures
  tokens/cost and fits context but has no per-task or daily cap. Proposal in the node; build only when the owner says.
- Next candidates: move transcripts to their own files if sessions get slow; stop-one for engines if a CLI adds it;
  record Codex multi-agent and agy sub-agent shapes if the owner turns them on.

## Loop robustness round (2026-11-14)

From the session audit of the owner's 71 tasks: bash accepts `timeout` (bounded 1 s..10 min); stuck detection
(`src/stuck.js`: note on the 2nd identical failure, 3rd not run, run wraps up as `stuck`; same error 3 times → one
note); runs cut by a crash are marked `interrupted` at the next start, a run stopped by quitting says so
(`session.running`, `markInterruptedRuns`). Checks: `test/robustness.test.js` (8, mutation-checked), 224 tests,
ui-checks, audit:security, live-smoke 8/8. Still owed: spend limits (deferred), a whole-run time limit for
attended tasks (automations already have maxMinutes).

## Codebase review (2026-11-14): done, and recorded for later

Done: actionable tool errors and near-miss arguments (098beff), dead `engineGuidelines` removed, `obj`/`groupAlive`
shared from tools.js, audit-xss race fixed. Measured and recorded, not changed:
- Saving a task rewrites its whole JSON synchronously after every step: 22 ms for the largest real task (1.5 MB);
  sub-agent transcripts can add up to 3 MB. Split transcripts/activity into their own files if saves pass ~50 ms.
- `public/index.html` is one 1,400-line file (no build step by design); split into modules only with a CSP review.
- ~45 exports used only inside their own file (constants mostly): harmless, left.
- Owed: whole-run time limit for attended tasks; spend limits (deferred by the owner).

## Permission modes (2026-11-15)

Owner: "sandbox ki cmd ne baar baar pooch kar dukhi kar diya". `src/permissions.js` (Ask / Auto-edit / Auto-approve),
default in Settings (`approvalMode`, WORKMATE_APPROVAL_MODE), per task next to Send, "Allow everything in this task"
on the approval card. Checks: `test/permissions.test.js` (mutation-checked), `scripts/ui-check-permissions.mjs`.
The composer row now wraps (Send was pushed off-screen at 800 px).

## Developer tools round (2026-11-15)

Added 8 zero-dependency developer tools (`src/devtools.js`) directly addressing code intelligence, test verification, git hygiene, and local debugging:
- **`code_outline` & `find_symbol`**: AST/pattern symbol extraction (JS/TS, Python, Go, Rust, Ruby, Java/C++/C#/Swift, Markdown) with line numbers and signatures; fast word-boundary symbol search separating definitions from references.
- **`test_run`**: Sandboxed test sensor auto-detecting runners (node:test, pytest, vitest, jest, mocha, cargo, go) or executing custom commands, returning compact structured summaries (pass/fail/skip counts, failed test names, failure snippets) and stripping passing noise.
- **`git`**: Status, diff, log, and pre-flight checked commit. Read-only actions strip `GIT_*` env vars and disable `core.fsmonitor` / `diff.external` to prevent arbitrary hook execution. `commit` verifies staged changes against secret patterns and `.env` files before committing.
- **`port_inspect`**: Inspects listening TCP sockets via `lsof -nP -iTCP -sTCP:LISTEN -Fpcn` to diagnose port collisions (`EADDRINUSE`).
- **`http_probe`**: Loopback-only HTTP client (localhost, 127.0.0.1, [::1]) for probing local dev servers and APIs with custom methods, headers, and payloads; marks local responses untrusted and taints the run.
- **`sqlite_query`**: Read-only SQLite inspector using a child worker (`src/sqlite-worker.js`) with an authorizer blocking ATTACH, extensions, PRAGMA mutations, and statement chaining; enforcing timeouts.
- **`secret_scan`**: Scans workspace files or git staged lines for API keys, private keys, bearer tokens, and credentials without returning the secret values.
- **Checks**: 243 tests pass (13 new in `test/devtools.test.js`), `npm run audit:security` passes with all probes holding, `live-smoke.mjs` case added.

## Advanced Agent Capabilities round (2026-11-15)

Implemented and verified the 6 advanced pillars extending WorkMate with zero external runtime npm dependencies:
- **Git worktree tool: WITHDRAWN 2026-11-15 (review).** After `enter`, the agent's file tools still used the turn's folder (a probe through `app.runTurn`: the write landed in the main checkout, none in the worktree; the next attended message rebinds the task to the chosen folder anyway), and `git worktree add`/`commit`/`merge` ran a planted smudge filter outside the sandbox (probe: marker written). The plan node `wb2-worktree` had deferred it for exactly this ("needs a design with the folder-rebind rule"). `src/worktree.js` removed; redo under that node.
- **Rebuilt 2026-11-16 as isolated sub-agents** (`task` with `isolation: "worktree"`, src/worktree.js): the worktree is the sub-agent's own workspace from its first step (agent mode, the parent's approver naming it, the task's permission mode applies; starting one is `task_worktree`, an edit for the modes). Git runs through the sandboxed shell; the worktree lives in `<repo>/.workmate/worktrees/` (locally excluded); at the end WorkMate commits the work on `workmate/<name>` (hooks skipped on that scratch commit), removes the folder, and reports the diff stat and `git merge <branch>`; no change, no branch. Needs the repository's top folder as the workspace and agent mode. test/worktree.test.js through app.runTurn (4 tests; both original bugs reintroduced were caught).
- **Automations wait for the network (`checkOnline` in src/automations.js, used by the scheduler tick)**: one DNS lookup of the model's host (apiBase), 4 s bound; when it fails the due automations are skipped this tick (logged `automations_wait_for_network`) and stay due. (Corrected 2026-11-15: there are no fallback resolvers.)
- **Hierarchical Context Compaction (`src/agent.js`)**: Two-pass context fitting in `fitContext`: Pass 1 compresses older large tool results (>500 chars) into informative breadcrumbs retaining first 2 lines (headers/file paths) and last line (exit status/summary), conserving up to 90% of token budget while preserving critical orientation. Pass 2 elides older outputs completely only if still over budget.
- **`eval_code` (src/eval.js)**: was an in-process `node:vm` with a vm escape to the daemon and no approval; since 42cc90a it runs in a separate Node process inside the bash sandbox, no network, gated like bash.
- **`agent_review`: WITHDRAWN 2026-11-15 (review).** It only built a prompt and returned it with "(Review request dispatched to … reviewer.)"; no engine was ever run. The `task` tool already runs a reviewing sub-agent.
- **Visual Artifact Viewer & Side-by-Side Diff Preview (`public/index.html`)**: Added inline interactive file preview (`👁 preview`) supporting sandboxed iframe rendering for HTML, SVG, Markdown, JSON, and code files directly on presented artifacts (`present_files`), plus visual side-by-side / unified diff rendering on the Changes inspection card.
- **Checks**: All 251 tests pass (`test/*.test.js`), `npm run audit:security` passes with all in-process and HTTP security probes holding.

## Engine Checkpoints & Antigravity Tool Precision round (2026-11-15)

Fixed tool descriptions, fallback result outputs, and file change checkpoints across external engines (specifically Antigravity `agy` and Claude Code):
- **PascalCase & Tool Naming Normalization (`src/journal.js`, `public/index.html`)**: Antigravity uses PascalCase arguments (`Path`, `CommandLine`, `Target`, `Replacement`) and alternate tool names (`write_to_file`, `replace_file_content`, `multi_replace_file_content`, `run_command`, `view_file`, `list_dir`, `grep_search`). `describeTool`, `argSummary`, and `showApproval` now recognize both PascalCase and snake_case parameters and tool names, ensuring tool rows display exact file targets (`Wrote <code>file</code>`, `Edited <code>file</code>`, `Ran <code>cmd</code>`) instead of empty tags or generic fallback text.
- **Engine File Change Checkpoints (`src/engines.js`)**: Wrapped `runEngineTurn` with `createRecorder`. Tool calls touching files (`engineTouch` on start and completion) now snapshot files before/after execution for Antigravity, Claude Code, Codex, and Copilot. When the engine run finishes, `finishChanges()` commits the checkpoint and emits `{ type: "changes" }`, activating the `Changes` card (`📝 Changed N file(s) +X −Y`) with interactive diffs and undo capability.
- **Antigravity Tool Result Fallback (`src/engines.js`)**: Antigravity's `stream-json` format omits `output` on successful `write_file`/`edit_file` executions. WorkMate now generates informative fallback outputs (`wrote <path>` / `edited <path>`) rather than emitting empty strings.
- **Checks**: 253 tests pass (`npm test`), `npm run audit:security` 100% green.

## Engine Changes card: exact old content (2026-11-15, follow-up)

- Codex and Copilot still recorded 0 changed files after the round above (Codex reports a change only after writing it;
  Copilot's tools were looked up under display names). `engineTouch` is replaced by `writeStarted`/`writeEnded` keyed by
  call, for every engine and its sub-agents. Old content, best source first: Claude Code's `originalFile`, then git at turn
  start (`gitBaseline`/`gitOldContent`, read-only, no index writes), then a copy read at the announcement. Codex writes
  with no known start get a notice instead of a count. Copilot `apply_patch` files are read from the patch body.
- Checks: 256 tests pass (3 new; two deliberate breaks caught), `npm run audit:security` green, one live agy 1.5.9 run
  counted note.txt +1 −1 and new.txt created. Not verified live: Codex (account rejects every model), Copilot (no
  live run; `create`/`edit` argument names assumed to be `path` like `view`).

## Same change tracking for every agent (2026-11-15, node uniform-changes)

- `src/watch.js` (takeBaseline / changedSince / settleChanges): every turn of WorkMate's own agent and of every engine
  compares the workspace with its start, so files changed by any tool or shell command reach the Changes card. The
  per-engine git code added earlier today was folded into it (one authority). Card: "earlier content unknown" rows, a
  line when the workspace could not be compared, "…and N more" past 500 files.
- Security: git reads of the working files (git tool status/diff, secret_scan diff, the comparison) run sandboxed; a
  repository-config filter can no longer run outside the sandbox (test + audit probe, control included).
- Checks: 264 tests, audit green, two mutation probes per new guard, live agy run. Next: layer 2 (WorkMate's tools
  offered to engines over MCP, so approvals and journal are the same too); `git_worktree` sandboxing (residual).


## One identity and one toolset for every engine (2026-11-16)

Owner: "jaise openmausbot me sabhi coding agent works under the single identity, why can't it work in workmate". Before:
engines were told "You are running as <engine> inside WorkMate", Codex/Copilot/Antigravity got the rules only in the
first message (lost on resume), and no WorkMate tool reached an engine. Studied OpenMausBot's installed server: soul via
`--append-system-prompt-file` / Codex `developer_instructions`, refreshed on resume; its MCP server mounted per run.
- **Identity** (src/prompt.js `engineGuidelinesParts`, `engineReminder`): "You are WorkMate … running on <engine>",
  WorkMate's rules, memory, the owner's contract (~/SKILLS/WORKFLOW.md), project file for Antigravity. Channel per engine:
  Claude Code/WorkBuddy system prompt (every run); Codex `-c developer_instructions` (every turn, resume too);
  Copilot/Antigravity have no system flag: full text on a new conversation, a short reminder on every later turn.
- **WorkMate's tools for engines** (src/bridge.js, bin/workmate-mcp.js, POST /api/bridge): present_files, ask_user,
  ask_form, memory_write, recall, skill, automation_update. Each call goes through `executeCall` (schema, approval
  under the task's permission mode with "who" = the engine, row, journal); the engine's own row for it is dropped.
  Mounted for Claude Code (`--mcp-config`, `--allowedTools mcp__workmate`, MCP_TOOL_TIMEOUT 1 h), Codex (`-c
  mcp_servers.workmate.*`, tool timeout 1 h), Copilot (`--additional-mcp-config @file`, `--allow-tool workmate`). Not
  Antigravity (only a persistent `agy mcp add`) or WorkBuddy (not installed, unverified).
- **Security**: one random token per run in `~/.workmate/bridge/run-*/run.json` (0600), never in argv; refused once the
  run ends. The sandbox now hides WorkMate's real folder wherever WORKMATE_HOME puts it (before: only `~/.workmate` by
  name), so no sandboxed command can read a token; sandboxed Copilot gets read access to its own run folder only.
- **Verified**: test/bridge.test.js (fake Claude spawns the real MCP server from --mcp-config; plan mode; ended/unknown
  tokens; sandbox), audit probes, 2 mutation probes caught; 276 tests; live Claude Code (haiku): "I am WorkMate … running
  on Claude Code", present_files via the bridge, one row, files cleaned; live Copilot (sandboxed): same; Codex: the real
  CLI parses the mcp_servers overrides (`codex mcp get workmate --json`); a live Codex turn not possible (account
  rejects every model).
- **Limits**: each vendor's base prompt stays (Claude Code still has its own), so a model may occasionally name its
  vendor; Antigravity gets identity but not WorkMate's tools.
