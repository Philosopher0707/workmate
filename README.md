# WorkMate

[![CI](https://github.com/Philosopher0707/workmate/actions/workflows/ci.yml/badge.svg)](https://github.com/Philosopher0707/workmate/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Release](https://img.shields.io/github/v/release/Philosopher0707/workmate)](https://github.com/Philosopher0707/workmate/releases)
![Platform: macOS](https://img.shields.io/badge/platform-macOS-lightgrey)

A local AI work agent and macOS desktop app, re-engineered from how WorkBuddy AI works and written from
scratch. It runs an agent loop against any OpenAI-compatible model (OpenRouter by default) inside one folder,
your workspace.

How WorkBuddy itself is built, as found with REA, and how WorkMate maps to it:
[knowledge/workbuddy-analysis.md](knowledge/workbuddy-analysis.md).

## What it does

| Area | What you get |
|---|---|
| Engines | each task runs on **WorkMate**'s own agent (any OpenAI-compatible model) or on a **coding agent installed on this computer: Claude Code, Codex, Antigravity (`agy`), GitHub Copilot (`copilot`) or WorkBuddy's own agent (the CodeBuddy CLI inside WorkBuddy AI.app, which needs its own one-time `/login`)**. Like OpenMausBot, WorkMate starts the agent's own program headless and it uses its own login and subscription; WorkMate never reads their credentials. Their tool calls, replies and task lists show in the chat, the next message continues the same agent session, Stop ends it. They follow WorkMate's conventions: they get WorkMate's working rules, the mode's meaning and your memory, and the task's earlier conversation (or what they missed since their last turn) when you switch engines. In Agent mode Claude Code asks before each action through WorkMate's own approval card (Allow, Always allow in this task, Deny); Codex, WorkBuddy and Antigravity, which cannot ask mid-run, ask once per run (declined: read-only). Settings → Engines → 'do everything' skips the questions; Plan and Ask keep them read-only |
| Accounts | **Accounts** at the top of the sidebar: one card per engine, one row per account with live status (signed in, needs sign-in, limit, blocked), identity, plan or usage meter; add a separate sign-in for Claude Code, Codex, WorkBuddy or Antigravity (a private folder the tool signs into, through Terminal) or another API key for WorkMate; make default, rename, remove. **Run on** in the composer picks engine and account per task |
| Model & effort | The button next to **Run on** opens a searchable list of the models the task's engine offers right now, read from the engine itself (OpenRouter's model list, `codex debug models`, the ACP session of OpenCode, Antigravity and Copilot, Claude Code's own list for the signed-in account, CodeBuddy's `--help`), and the reasoning effort levels the chosen model takes (Auto = the model's default). The choice is kept per task and per engine and reaches the engine's own flag or option; Settings still holds the defaults. ↻ fetches the list again; a list that cannot be read says why and still takes a typed model id |
| Modes | **Agent** does the work, **Plan** proposes steps first (then *Run this plan*), **Ask** only talks and reads |
| Tasks | grouped by what they need (Needs you, Running, Pinned, Today, Earlier); skills, connectors, channels, memory, automations and problems are in the **Workspace** sheet (the folder button at the bottom of the sidebar); search the task list; **⋯** on a task to rename (or double-click), pin to the top, export as Markdown, or delete (moved to `~/.workmate/trash/sessions` for 30 days, with Undo); runs of automations are hidden unless you show them; reloading or closing the window leaves a running task going |
| Files & shell | read, list, grep, write (large files in parts: `append` adds each part on a new line), edit files in the workspace; run shell commands (2-minute limit); background jobs for dev servers and long builds (`bash` with `background`, then `job_output` with wait/until, `job_stop`) |
| Developer tools | `code_outline` & `find_symbol` (AST symbol navigation in JS/TS, Python, Go, Rust, Ruby, Java/C++/C#/Swift, Markdown), `test_run` (sandboxed test runner returning structured failure reports and stripping passing noise), `git` (status, diff, log, and checked commit with secret blocking), `port_inspect` (diagnose TCP port collisions), `http_probe` (loopback dev server HTTP client), `sqlite_query` (safe out-of-process read-only SQLite inspector), `secret_scan` (credential scanner) |
| Research | `web_search` (Tavily, Brave, or keyless DuckDuckGo), `web_fetch`, parallel read-only **sub-agents** (`task`) |
| Approvals | a waiting approval stays pinned above the composer with the command or the diff; **Y** allows, **A** always allows that tool in the task, **N** denies (not while you are typing); *Allow everything* takes a click |
| Seeing what it does | a status bar (what it is doing now, turn, time, tokens, cost); every step says who allowed it; **sub-agent cards** with each one's live steps, Stop, and the report it returned; an **Activity** panel (every model call, step, approval, WorkMate decision); **What it sees** (the exact prompt, memory and tools sent); "always allowed" chips you can take back |
| Hands-on | **browser use** (its own Chrome window and profile), **computer use** on macOS (screen, mouse, keyboard; off by default) |
| Output | task list (also from an engine's own list: Claude Code's TodoWrite, Codex's plan, Antigravity's steps, OpenCode's todos; kept with the task; its ✕ closes it until the list changes), `present_files` deliverables, `image_gen` through an image-capable model |
| Asking | `ask_user` questions with option buttons |
| Memory | `MEMORY.md` + daily logs, per project and per user, injected into every prompt |
| Skills | built-in `deep-research`, `data-analysis`, `html-slides`, `skill-creator`; install more with a security audit |
| Connectors | MCP servers over stdio or Streamable HTTP; a new or changed server runs only after you click **Trust** |
| Automations | one-time or recurring (HOURLY/DAILY/WEEKLY RRULE) tasks run side by side by the daemon's scheduler, each with its own tool permissions (Automations → permissions) and time limit (default 120 min); a run's failed or refused steps are shown; after the Mac sleeps, runs wait until it has been awake a minute, and a run that fails before doing anything is retried once |
| Models | a chain: your model, then **backup models** (Settings); a retired, rate-limited or failing model hands the turn to the next one and rests (retired or restricted 24 h, rate-limited or out of credit 15 min, failing 5 min); every switch is shown in the task and logged, and the top bar shows the model in use |
| Notifications | automation alerts that quote the run's own FAIL lines (desktop and, optionally, Telegram); per automation: alerts on failures, always or never; a **morning brief** at a set time summarising the last 24 hours (built from the log, no model) |
| Changes | after a task that changed files, a **Changes** card: files with lines added and removed, a diff per file, **undo** per file or all; undo never overwrites a file changed since; shell commands are listed as not undoable |
| Health | a **Problems** panel (model errors, retries, automation results, daily session audit), a banner when the configured model is no longer offered, and the last error shown on a session |
| Channels | talk to it from **Telegram** or **Slack** (Socket Mode), with approval buttons and allow-lists |
| Desktop | Electron window, tray, menus, notifications, folder picker; the agent runs in a supervised daemon |

**Approvals.** Anything that writes, runs a command, clicks in a browser, controls the computer, installs a skill,
calls a connector, generates an image or schedules work waits for *Allow* (or *Always allow in this task*).
Runs with nobody to approve (sub-agents, `run` without a terminal) are refused those actions; an automation may
use only the tools you allowed for it under Automations → permissions. A web address the task has not seen, a
search query that looks like it carries data, and changes to long-term memory also ask first.

## Run it

Needs Node 22 or later for the daemon and CLI. No runtime dependencies.

**Desktop app (macOS):**

```bash
cd desktop && npm install && npm run package && open dist/WorkMate.app
```

or, without packaging, `npm run desktop` from the project root. Open **Settings** and paste your OpenRouter key.

**Daemon + browser UI:**

```bash
node bin/workmate.js serve --workspace ~/some/project --open
node bin/workmate.js serve --workspace /tmp/x --port 4290 --no-mcp --no-channels --no-scheduler   # a preview: no automations, brief or engine updates
```

**One-off from the terminal:**

```bash
node bin/workmate.js run "Summarise the CSV files here into report.md" --workspace ~/some/project
```

## Settings

All of these can be set in the app's Settings dialog (saved to `~/.workmate/.env`, mode 600) or the environment:

| Variable | Default |
|---|---|
| `OPENROUTER_API_KEY` / `WORKMATE_API_KEY` | none (required) |
| `WORKMATE_MODEL` | `openai/gpt-4o-mini` (pick a model with good tool calling) |
| `WORKMATE_IMAGE_MODEL` | `google/gemini-2.5-flash-image` |
| `WORKMATE_API_BASE` | `https://openrouter.ai/api/v1` |
| `WORKMATE_MAX_TOKENS` / `WORKMATE_MAX_TURNS` | `16384` / `25` |
| `TAVILY_API_KEY`, `BRAVE_API_KEY` | optional search providers |
| `WORKMATE_BROWSER_USE` | on (`0` turns it off) |
| `WORKMATE_COMPUTER_USE` | off (`1` turns it on) |
| `WORKMATE_CHROME` | path to a Chrome/Chromium executable (found automatically otherwise) |
| `WORKMATE_HOME` | `~/.workmate` |
| `WORKMATE_SPEND_TASK_USD` / `WORKMATE_SPEND_DAY_USD` | `2` / `5`: spend limits in dollars (per task: asks to continue, automations stop; per day: automations wait). `0` turns one off |
| `WORKMATE_CONTEXT_CHARS` | unset: the model's own context window decides (about 70% of it, from the provider's model list; 400000 when unknown). Set: a ceiling |
| `WORKMATE_ENGINE_APPROVAL` | `edits` (engines may edit files in the workspace; `full` = their own bypass mode) |
| `WORKMATE_CLAUDE_MODEL`, `WORKMATE_CODEX_MODEL` | none (each agent's own default) |
| `WORKMATE_WORKBUDDY_MODEL`, `WORKMATE_WORKBUDDY_CLI` | none / the CLI inside `/Applications/WorkBuddy AI.app` |
| `WORKMATE_ANTIGRAVITY_MODEL`, `WORKMATE_ANTIGRAVITY_BIN` | none / found on PATH (`~/.local/bin/agy`) |
| `WORKMATE_COPILOT_MODEL`, `WORKMATE_COPILOT_BIN` | none (auto) / found on PATH (`/opt/homebrew/bin/copilot`) |
| `WORKMATE_CLAUDE_BIN`, `WORKMATE_CODEX_BIN` | found on PATH and the usual install folders |
| `WORKMATE_FALLBACK_MODELS` | none (backup models, comma separated, tried in order) |
| `WORKMATE_BRIEF_TIME` | none (local `HH:MM` for the daily morning brief) |
| `WORKMATE_LOCAL_ORIGINS` | none (local `host:port` entries, e.g. `localhost:3000, localhost:3001`, that `web_fetch`/`browser_navigate` may open without asking: your own dev servers) |
| `WORKMATE_ALLOW_PRIVATE_NETWORK` | off (`1` lets `web_fetch`/`browser_navigate` open any local and private address; for development) |

Channels live in `~/.workmate/channels.json` (mode 600), edited from Settings:

- **Telegram:** create a bot with @BotFather, paste the token, enable, then message the bot: it replies with your
  chat id, which you add to the allow-list. In a group chat, also list the Telegram user ids of the people who may
  give it tasks and press Allow (Allowed users); others in the group are refused. Commands: `/new`, `/mode agent|plan|ask`, `/stop`.
- **Slack:** create an app with Socket Mode on, an app-level token (`connections:write`) and a bot token
  (`chat:write`, `app_mentions:read`, `im:history`, `files:write`), subscribe to `app_mention` and `message.im`,
  enable Interactivity. Add allowed user ids.

Connectors: ask WorkMate to add one ("add the GitHub MCP server"), or edit `~/.workmate/mcp.json`:

```json
{ "mcpServers": {
  "filesystem": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "/Users/me/Documents"] },
  "remote": { "url": "https://example.com/mcp", "headers": { "Authorization": "Bearer …" } }
} }
```

Then click **Trust** next to it in the Workspace sheet (the folder button at the bottom of the sidebar, Connectors tab).

Computer use needs **Screen Recording** and **Accessibility** permission for the app that runs WorkMate
(System Settings → Privacy & Security). The input helper is compiled with `swiftc` on first use.
Settings → Hands-on tools shows what macOS allows right now and has a button that asks macOS for the permissions;
`node scripts/computer-check.mjs` prints the same for the running app. If WorkMate shows as allowed in System
Settings but is still refused, the grant belongs to an older build of the app (switching it off and on does not
help): press "Ask macOS for permission", which clears the old grant and asks again, then switch WorkMate on and
reopen it. `node scripts/computer-live.mjs` runs a real task through the app (it uses the screen). One task controls the screen at a time, and every
action returns a fresh screenshot. Each action asks for approval unless the task is on Auto-approve ("Allow everything
in this task") or you chose "Always allow computer use" once.

## Operations

| What | How |
|---|---|
| Logs | `~/.workmate/logs/daemon-YYYY-MM-DD.jsonl` (14 days): model errors and retries, automation results, scheduler decisions, starts, stops, crashes |
| Session audit | daily in the daemon (`~/.workmate/logs/audit-YYYY-MM-DD.md`, problems also in the Problems panel), or now: `node scripts/session-audit.mjs [--days 7]` |
| Live smoke | `node scripts/live-smoke.mjs [--model m] [--only files,edit,...]`: 7 short real tasks on your configured model with checks of what they did, in a throwaway workspace; report in `~/.workmate/logs/` |
| Morning brief | Settings → brief time, or **brief now** next to Problems; Telegram too when its alerts are on |
| Vet a model | `node scripts/live-smoke.mjs --model <id>` before adding it as a backup |
| Model check | at start and daily the daemon checks the model is still offered (`GET /models`); if not, a banner and a Problem name free alternatives |
| Update the running app | `scripts/deploy-local.sh`: copies the daemon code into `desktop/dist/WorkMate.app` and restarts its daemon; refuses while a task is running; keeps a backup in `desktop/dist/backup-<date>/` |

## Test

```bash
npm test                      # the full suite: units, agent loop, daemon API, runs, logs, MCP, channels, real browser, devtools, regressions
npm run package:mac           # build desktop/dist/WorkMate.app and verify the packaged artifact
# WORKMATE_APP_OUT=<path> builds elsewhere; WORKMATE_ELECTRON_APP=<an existing WorkMate.app> reuses its Electron runtime
```

Tests drive the real code against local fakes (model API, Telegram, Slack Socket Mode, MCP over stdio and HTTP)
and a real headless Chromium when one is installed; they need no keys and make no outside calls.

## Layout

```
bin/workmate.js        CLI: serve | run   (serve --ready-json is the desktop handshake)
src/app.js             composition root: live config, connectors, channels, browser, computer
src/agent.js           agent loop, mode → tool policy, approvals, sub-agents, image observations
src/llm.js             OpenAI-compatible streaming client, bounded retries
src/tools.js           built-in tools, workspace boundary, web search, image generation
src/browser.js         browser use over the Chrome DevTools Protocol
src/computer.js        macOS computer use (screencapture + Swift CoreGraphics helper)
src/channels.js        Telegram and Slack channels
src/mcp.js             MCP stdio and HTTP clients, trust manager, mcp_config
src/skills.js          skill discovery, enable/disable, audit, install
src/memory.js          MEMORY.md + daily logs
src/automations.js     schedule store, permissions, time limits and next-run calculation
src/jobs.js            background commands (bash background=true, job_output, job_stop)
src/log.js             the daemon log and the Problems list
src/models.js          the model chain: backups, rest periods, switching
src/accounts.js        accounts: separate sign-ins, key accounts, checks, sign-in
src/engines.js         coding-agent engines: find, start and translate claude / codex / copilot / agy / opencode / codebuddy headless
src/acp.js             Agent Client Protocol client (Antigravity and OpenCode): identity, WorkMate's tools, modes, resume
src/run.js             the run kernel: one lifecycle for every top-level run (WorkMate's loop and engines are drivers), spend limits
src/events.js          the run event protocol (types, required fields, version)
src/eventlog.js        a task's event log (sessions/<id>.events.ndjson)
src/usage.js           the daily usage ledger and the usage view
src/evals.js           eval harness (evals/tasks.js, npm run eval)
src/context.js         context budget per model (the provider's context window), WORKMATE_CONTEXT_CHARS as a ceiling
src/notify.js          automation alerts and the morning brief
src/checkpoints.js     what each task changed: before/after contents, diffs, undo
src/audit.js           session audit (daily and on demand)
src/netguard.js        which URLs may be opened without approval
src/schema.js          tool-argument checks against each tool's JSON schema
src/provenance.js      which URLs a task has seen (unseen ones need approval)
src/devtools.js        developer tools: code_outline, find_symbol, test_run, git, port_inspect, http_probe, sqlite_query, secret_scan, eval_code
src/bridge.js          WorkMate's own tools for engines (per-run MCP bridge, bin/workmate-mcp.js), gated like its own calls
src/worktree.js        isolated sub-agents: a git worktree per sub-agent, its work returned as a branch
src/eval.js            eval_code: JavaScript in a separate sandboxed Node process (no network; gated like bash)
src/prompt.js          system prompt
src/server.js          the daemon: HTTP API, SSE, runs that outlive the page, approvals, questions, scheduler, daily checks
public/index.html      the UI
skills/                built-in skills
desktop/               Electron shell (main.cjs, preload.cjs), packaging and verification scripts
scripts/               live-smoke.mjs, session-audit.mjs, deploy-local.sh, workflow.py (the work plan)
```

## Security model

- The daemon binds to 127.0.0.1; every API call needs the per-start token in the `x-workmate-token` header (never
  in a URL), and the Host header must be `127.0.0.1` or `localhost`. File links carry a separate key that only
  reads workspace files.
- A task runs in the daemon, not in the page: closing or reloading the window leaves it running, and the page
  re-attaches (`GET /api/sessions/:id/events`). Stop ends it. The desktop window loads only the daemon's origin; its preload exposes two actions.
- File tools resolve real paths and refuse anything outside the workspace, including through symlinks.
  Files opened from the UI are served with `Content-Security-Policy: sandbox`.
- `bash` runs in a macOS sandbox (`src/sandbox.js`): it writes only in the workspace, temp folders and tool caches, and
  cannot read keys and sign-ins (`~/.ssh`, cloud credentials, WorkMate's own folder, shell rc files, the keychain).
  Running outside it is a separate approval (`bash_unsandboxed`), asked every time. Computer use acts with your user's
  permissions after you approve it. `bash` runs each command in its own process group: Stop and the time limit end
  everything it started.
- Engines run as WorkMate: Codex in its own sandbox, Copilot under the macOS sandbox, Claude Code with each action
  asked (or allowed by the task's permission mode). WorkMate's own tools reach them over a per-run MCP bridge with a
  private token (`src/bridge.js`).
- `web_fetch` and `browser_navigate` run without approval, so they refuse this computer and the local network
  (loopback, private, link-local, cloud metadata), checked after DNS and on every redirect (`src/netguard.js`).
- Unapproved `web_fetch`/`browser_navigate` go only to URLs the task has seen verbatim (your messages, search
  results, pages, files) or a seen host's bare root; any other URL is shown for approval (`src/provenance.js`),
  so a prompt-injected page cannot quietly send data out in a URL it builds.
- Tool arguments are checked against each tool's schema before the approval prompt.
- `web_fetch` connects only to the addresses its guard checked (no DNS rebinding). A search query that looks
  like it carries data (key-shaped tokens, long numbers, over 200 characters) is shown for approval first.
- Processes a `bash` command leaves running are ended when WorkMate stops.
- Long-term memory (`MEMORY.md`, injected into every prompt) changes only with approval; the daily log is free.
- Browser use runs in its own profile (`~/.workmate/browser-profile`), never your everyday browser.
- MCP servers get only `PATH`, `HOME` and the `env` you configure. A changed server definition must be trusted again.
  A crashed stdio server is restarted at most 3 times in 10 minutes, then stays off until you click Trust.
- Skills are audited before install (static patterns: remote code piped to a shell, credential reads, secret
  exfiltration, instructions to hide actions, …); risky ones need your explicit confirmation.
- Channel, connector and settings files holding secrets are written with mode 600; the UI never receives secrets back.

## Contributing, security and license

- How to contribute: [CONTRIBUTING.md](CONTRIBUTING.md). What changed in each release: [CHANGELOG.md](CHANGELOG.md).
- Report security problems privately: [SECURITY.md](SECURITY.md).
- MIT licensed: [LICENSE](LICENSE).
