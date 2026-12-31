# CONTEXT — WorkMate (session state)

## NOW (2026-12-31): WorkMate is now Claude-free (`~/.workmate/` + `~/.agents/` + `~/SKILLS/`)
- **Decoupled from `~/.claude/` (TDD `test/fluency.test.js` 7/7)**:
  - `src/instructions.js`: reads `~/.workmate/AGENTS.md` + `~/SKILLS/WORKFLOW.md` + `~/AGENTS.md`, parent walk prefers `AGENTS.md` (ignores `~/.claude/CLAUDE.md` & `~/CLAUDE.md`).
  - `src/skills.js`: loads `~/.agents/skills` (not `~/.claude/skills`); 5 enabled Claude-only skills migrated into `~/.workmate/skills/`.
  - `src/mcp.js` + `src/agent.js`: sole authority is `~/.workmate/mcp.json` (live `headroom` added; dead `auto-browser` & duplicates dropped) + `~/.workmate/tool-rules.json` (corrupt JSON fails closed; `deny` beats `allow`).
  - `src/memory.js` + `src/prompt.js`: `~/.workmate/memory/MEMORY.md` distilled `23,379B -> 3,565 chars` (`truncated: false`; old files archived in `~/.workmate/memory/archive-2026-12/`); future over-limit files emit explicit `[memory_warning: ... truncated]`.
- **Live prompt impact**: `owner_guidelines` `38,933 -> 21,949 chars` (-44%); total system prompt `69,090 -> 56,618 chars` (-12.5K chars/turn).
- **Verified & next**: run full Node 26 `npm test`, `npm run audit:security`, commit, then deploy via `scripts/deploy-local.sh` so running app (`pid 1190`) matches source.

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
