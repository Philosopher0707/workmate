# CONTEXT — WorkMate (session state)

## NOW (2026-12-30): v0.4.0 hardened & docs synced (`main` @ `7eef87c`, ahead 3 of `origin/main`)
- **Latest (`082f5f5`, `855ef15`, deployed)**: Built-in API agent loop, Seatbelt traversal/source isolation (`WORKMATE_ROOT` / `isWorkmateSource()`), secret-file parity (`isSecretFile()`), `shellEnv()` stripping, memory redaction, live `charsPerToken` EMA calibration, safe single-turn compaction, emergency overflow retry, and `npm run verify:hardening`.
- **Docs organized (`7eef87c`)**: `plan/WORKFLOW.md` regenerated (all 95 nodes in sync with `plan/workflow.json`), `knowledge/README.md` indexed across all 14 docs + `advanced_learning.md`.
- **Verified**: `npm test` **493/493** on Node `v26.7.0` (`PATH="/opt/homebrew/bin:$PATH"` — default nvm `v22` lacks SQLite `setAuthorizer`).
- **Next**: Owner testing (`owner-testing`) or pick one `wb2-*` slice (`wb2-lsp`, `wb2-media`, `wb2-teams`, `wb2-im`); push `main` when ready.

## Key Authorities & Layout
- Decisions: tool policy `toolsForMode` (`src/agent.js`), approval gate `executeCall`, effect allow-list `autoAllows` (`src/permissions.js`), run lifecycle `runTask` (`src/run.js`), event shapes `EVENT_SCHEMA` (`src/events.js`), context budget `contextBudget` (`src/context.js`), spend limits `spendBudget` (`src/run.js`).
- Deep hardening rules & invariants: `advanced_learning.md` (`AGENTS_LEARNING.md` for chronological log — search, do not read full).
- Knowledge index: `knowledge/README.md` · public repo: `Philosopher0707/workmate` (archive: `workmate-archive`).
- Merges: delegated (tag checkpoint first). Deploy **only** via `scripts/deploy-local.sh` (never replace bundle by hand).

## Known Open Limits
- `prefs` (engine, model, task-list choices) still live in `localStorage` and reset on restart (`wm-side` cookie persists sidebar state).
- Automation fallback stops mid-run if quota expires after an agent already acted.
- Unverified live / paused nodes: Codex live, WorkBuddy CLI live, `wb2-im`, `wb2-media`, `wb2-teams`, `wb2-lsp`.

## Verify Commands
- Fast tests (Node 26!): `PATH="/opt/homebrew/bin:$PATH" npm test`
- Hardening gate: `npm run verify:hardening` (also `--full --mutation`)
- Security audit: `npm run audit:security`
- Live smoke & audit: `node scripts/live-smoke.mjs`, `node scripts/session-audit.mjs`

## History
Older December rounds (2026-11-16 to 2026-12-25) were moved verbatim to `knowledge/history-2026-12.md` on 2026-12-31. Earlier rounds live in `knowledge/rounds-2026-11.md` and `knowledge/history-2026-11.md`.
