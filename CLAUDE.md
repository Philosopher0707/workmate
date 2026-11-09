# WorkMate: project notes for agents

- What it is and how to run it: `README.md`. How WorkBuddy (the model for it) works: `knowledge/workbuddy-analysis.md`.
- Test: `npm test` (Node built-in runner; `node --test test/` does not work on Node 26, use the glob in package.json).
- No runtime dependencies. Keep it that way unless a dependency removes real complexity.
- WorkMate is an original implementation. Never copy code or prompt text from the WorkBuddy bundle.
- One authority per decision: tool policy per mode lives in `toolsForMode` (src/agent.js); the approval gate in
  `executeCall`; the workspace boundary in `resolveInWorkspace` (src/tools.js); paths of user data in src/config.js.
- Knowledge base (search before repeating an experiment, update after each milestone):
  `AGENTS_LEARNING.md` (lessons with evidence), `CONTEXT.md` (current state, next steps), `knowledge/`.
