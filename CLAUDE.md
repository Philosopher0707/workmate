# WorkMate: project notes for agents

- What it is and how to run it: `README.md`. How WorkBuddy (the model for it) works: `knowledge/workbuddy-analysis.md`.
- Test: `npm test` (Node built-in runner; `node --test test/` does not work on Node 26, use the glob in package.json).
- No runtime dependencies. Keep it that way unless a dependency removes real complexity.
- WorkMate is an original implementation. Never copy code or prompt text from the WorkBuddy bundle.
- One authority per decision: tool policy per mode lives in `toolsForMode` (src/agent.js); the approval gate in
  `executeCall`; what runs without asking in `autoAllows` on the request's effect (src/permissions.js; a new gated tool
  declares `effect`); a run's lifecycle in `runTask` (src/run.js: drivers never emit done/changes); event shapes in
  `EVENT_SCHEMA` (src/events.js: add a new event there first); the workspace boundary in `resolveInWorkspace`
  (src/tools.js); paths of user data in src/config.js.
- Engines (Claude Code, Codex, Copilot, Antigravity, OpenCode, CodeBuddy): load the `coding-agent-engines` skill before
  changing src/engines.js, src/acp.js, src/bridge.js or src/accounts.js; add new engine lessons there too.
- Quality: `npm run eval` (golden tasks, evals/tasks.js) after a change to the prompt, the loop or tools.
- Operations: deploy to the owner's running app only with `scripts/deploy-local.sh` (never replace the bundle: macOS
  kills fresh ad-hoc bundles here); prove changes with `npm test`, then `node scripts/live-smoke.mjs` on the real
  model when the change touches the loop or tools; check real use with `node scripts/session-audit.mjs` and
  `~/.workmate/logs/`. Never print `~/.workmate/.env`.
- Several tasks at once on different engines/models: `node scripts/concurrent-check.mjs claude:sonnet claude:haiku
  codex:gpt-6-luna workmate:` against the running app (after every deploy that touches engines, models or sessions).
  New live checks build on `scripts/lib/daemon-client.mjs`. Process: `~/SKILLS/coding-agent-engines/references/concurrent-models.md`.
  Red-check a fix: `python3 ~/SKILLS/testing-and-verification/scripts/mutation_probe.py --red <files> -- npx node --test <test>`.
  Deploy while tasks run: `python3 ~/SKILLS/engineering-workflow/scripts/retry_while_busy.py -- scripts/deploy-local.sh`.
- Chat channels with the real engines (after a change to src/channels.js, src/acp.js or src/engines.js):
  `node scripts/channel-live.mjs antigravity: opencode: claude: codex: copilot: workmate:`.
- Knowledge base (search before repeating an experiment, update after each milestone):
  `AGENTS_LEARNING.md` (lessons with evidence), `CONTEXT.md` (current state, next steps), `knowledge/`
  (`history-2026-11.md` is the dated record).

## Work graph (plan/workflow.json)
- Start every session with `python3 scripts/workflow.py next`, after checking this checkout is
  at the head of the work (`git branch --show-current`, `git worktree list`).
- Loop: planner → research/code/test/review nodes (`.claude/agents/`), review findings back to
  code at most 3 times, `workflow.py done <id>`, update the knowledge base, next node.
- Stop at a gate that is not approved and ask the owner once. Gates live in `plan/workflow.json`.
- Knowledge base: `CONTEXT.md` (session state), `AGENTS_LEARNING.md` (lessons), `knowledge/`.

## Security audit habit (added 2026-11-11)
- Method and checklist for any "find bugs / attack surfaces" request: `~/SKILLS/testing-and-verification/references/security-audit.md`.
  This project's findings, what held and the residual risks: `knowledge/security-audit-2026-11-11.md`.
- `npm run audit:security` (HTTP API, in-process boundaries, hostile-text XSS and approval card in a real browser) must pass before deploying a change
  that touches the server, tools, browser, network guard, skills, memory, playbooks, prompts or anything that reads text, files, URLs or patterns from
  outside. A new feature that does so gets a probe in `scripts/audit-*.mjs` and a regression test in `test/security.test.js`.
- Rules learned the hard way: a regex from outside text goes through `src/safere.js`; files read into prompts are regular files inside their own
  folder (`readNote`, `readSkillFile`); child processes get `shellEnv()`; URLs go through `assertPublicUrl` (and the browser through its request
  guard); a receipt the agent can type is not evidence (prefer `command` receipts).


## Proactive by default (owner, 2026-11-14)
- After every shipped round, before reporting: run `node scripts/session-audit.mjs`, read every finding and the
  "most common errors", and fix the recurring ones and the design gaps they reveal (same round, same checks). The
  owner should not have to ask "is it robust?". Ask only for spend, permissions, public actions or deferred nodes.
