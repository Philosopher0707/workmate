# Current state (2026-11-16, v0.3.0, `main`)

The rounds before this rewrite (2026-11-09 … 2026-11-16) are in `knowledge/rounds-2026-11.md`; the dated record is
`knowledge/history-2026-11.md`; lessons with evidence are in `AGENTS_LEARNING.md`; the work plan is
`plan/workflow.json` (`python3 scripts/workflow.py next`).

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

- `npm test` (297 on 2026-11-16, local fakes only), `npm run audit:security`, `node scripts/ui-check-*.mjs`
  (real browser; `ui-check-spend.mjs` is new), `node scripts/live-smoke.mjs`, `npm run eval`,
  `node scripts/session-audit.mjs` after every shipped round.
- Deploy only with `scripts/deploy-local.sh` (it refuses while a task runs).

## Not verified / open

- Codex live (the account rejects every model), WorkBuddy (not installed), real Telegram/Slack, computer use.
- Antigravity gets WorkMate's identity but not its tools (only a persistent `agy mcp add` exists).
- `session.allowedTools` still mixes key formats (`write_file`, `claude:Write`, `codex:run`); kept for stored tasks.
- Evals: 10 tasks, not the ~20 proposed; no engine eval run yet (each uses the owner's engine quota).
- No API or page yet for reading a task's event log (it is written and read by `readEventLog`).
- Paused behind the kernel, now unblocked: `wb2-im`, `wb2-media`, `wb2-teams`; `wb2-lsp`; owner testing continues.
