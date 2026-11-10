# Accounts: design (2026-11-10)

Owner: "how would I select the account to run WorkMate?" → build accounts end to end, clean card UI, look at
OpenMausBot first. This note is the design; the code follows it.

## Goal

Several accounts per engine (e.g. "Claude · personal", "Claude · work", two OpenRouter keys), one chosen per task
from the composer, a default per engine, live sign-in status on every account, and sign-in without WorkMate ever
reading another tool's credentials.

## How an account is kept apart (same idea as OpenMausBot's engine homes)

| Engine | Account kinds | Separation | Free status check | Sign in |
|---|---|---|---|---|
| WorkMate | API key accounts (OpenRouter or any OpenAI-compatible base) | its own key, stored in `~/.workmate/accounts/<id>/key` (0600), never sent back to the UI | `GET <base>/key` (OpenRouter: label, usage, limit) | paste the key in the card |
| Claude Code | *This Mac's login* (the CLI's normal home) or a separate sign-in | `CLAUDE_CONFIG_DIR=~/.workmate/accounts/<id>/home` | `claude auth status --json` → loggedIn, method, email | `claude auth login` in Terminal |
| Codex | same | `CODEX_HOME=<home>` | `codex login status` | `codex login` in Terminal |
| WorkBuddy (CodeBuddy) | same | `CODEBUDDY_CONFIG_DIR=<home>` | none free: on request, a one-line test turn | start the CLI, type `/login` |
| Antigravity | same | `GEMINI_HOME=<home>` (as OpenMausBot) | none yet (macOS blocks agy here) | start `agy` |

- "This Mac's login" needs no folder: it is whatever the tool is signed into. It always exists, cannot be removed.
- Sign-in opens **Terminal** through AppleScript (`do script`) with the account's variable set, so no new executable
  file is created (this Mac kills some freshly made executables) and the login happens in the tool's own UI.
- WorkMate stores labels, engine, folder and the last check result in `~/.workmate/accounts.json` (0600); the only
  secrets it holds are its own API keys. Removing a separate sign-in deletes its folder (that is signing out).

## Data

```
accounts.json  { accounts: [{ id, engine, label, kind: "system" | "home" | "key", color, createdAt,
                              check: { state: "ok" | "signed_out" | "limit" | "blocked" | "error" | "unknown",
                                       detail, identity, usage, at } }],
                 defaults: { <engine>: <accountId> } }
session        engine, account, engineSession { engine, account, id }   (a new account starts a new agent session)
```

## Layers

1. `src/accounts.js`: store, create/rename/default/remove, `envFor(account)`, `configFor(account, config)`
   (WorkMate keys), `checkAccount`, `signInCommand`, `openSignIn` (Terminal via osascript).
2. `src/engines.js`: spawn with the account's environment; resume only within the same account.
3. `src/agent.js`: WorkMate engine uses the account's key/base; engines get the account.
4. `src/server.js`: `GET/POST /api/accounts`, `PATCH/DELETE /api/accounts/:id`, `POST …/:id/check`,
   `POST …/:id/signin`; `/api/state` carries accounts (no secrets); sessions take `account`.
5. UI: an **Accounts** sheet (sidebar button) and a **Run on** picker in the composer.
6. Tests (fake CLIs that print what the env pointed them at), real-browser checks with real clicks, live checks
   (claude auth status, codex login status, OpenRouter key info).

## UI

```
┌ Accounts ─────────────────────────────────────────────────────────────── ✕ ┐
│ Each engine signs in with its own account. Pick one per task in "Run on".   │
│                                                                              │
│ ┌ ◆ WorkMate · OpenRouter ───────────────────────────────── + Add key ┐     │
│ │ ┌───────────────────────────────────────────────────────────────┐   │     │
│ │ │ ● Main key            DEFAULT                     Check  ⋯     │   │     │
│ │ │   sk-or-v1-b44…23c · $1.70 of $5.00 used  ▓▓▓▓▓▓░░░░░░        │   │     │
│ │ └───────────────────────────────────────────────────────────────┘   │     │
│ └──────────────────────────────────────────────────────────────────────┘     │
│ ┌ ◆ Claude Code · 2.1.292 ─────────────────────────── + Add account ┐       │
│ │ │ ● This Mac's login    DEFAULT   you@example.com   · claude.ai  │       │
│ │ │ ○ Work                needs sign-in            Sign in  Check ⋯ │       │
│ └────────────────────────────────────────────────────────────────────┘       │
│ ┌ ◆ Codex · 0.166.0 … ┐  ┌ ◆ WorkBuddy … ┐  ┌ ◆ Antigravity · blocked by macOS ┐ │
└──────────────────────────────────────────────────────────────────────────────┘

Composer:  [Agent|Plan|Ask]   Run on: ● Claude Code · Work ▾        Stop  Send
           popover: grouped by engine, each account with its status dot; "Manage accounts…"
```

- One card per engine (header: name, version, install state), one row per account inside it.
- Status dot: green signed in, amber needs attention (limit, sign-in), grey unknown, red blocked or error.
- Rows show identity (email or key label), plan or method, and for OpenRouter keys a usage meter.
- Actions are text buttons on the row; rename and remove sit in the row's ⋯ menu (the body-level menu pattern
  that already works).
- Light and dark themes through the existing color variables.

## Out of scope (recorded)

- Automations keep running on WorkMate's own loop (their tool permissions are WorkMate's); they may pin a
  WorkMate key account. Pinning an engine account to an unattended run waits for an approval design.
- Per-account spending limits.
