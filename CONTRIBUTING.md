# Contributing to WorkMate

Thank you for helping. WorkMate has no runtime dependencies and should stay that way unless a dependency
removes real complexity.

## Set up

```sh
git clone https://github.com/Philosopher0707/workmate.git
cd workmate
npm start            # serves the app at http://127.0.0.1:4317
npm run desktop      # the macOS app (Electron), after `npm --prefix desktop install`
```

Node 22 or newer. macOS is the main platform; most of the agent also runs on Linux.

## Before you open a pull request

- `npm test` passes (Node's built-in runner; tests use local fakes, no model or keys).
- A fix comes with a test that fails without it.
- A change to the server, tools, browser, prompts or anything that reads outside text also passes
  `npm run audit:security` and adds a probe or a regression test (see the README's Security model).
- One decision has one place in the code (see "One authority per decision" in [CLAUDE.md](CLAUDE.md)).
- WorkMate is an original implementation: never copy code or prompt text from other products.

## Where things are

- `src/` the daemon and agent, `public/index.html` the page, `desktop/` the Electron shell, `test/` the tests,
  `scripts/` checks and tools, `knowledge/` design notes.
- `AGENTS_LEARNING.md` (lessons with evidence), `CONTEXT.md` (current state) and `plan/workflow.json` (the work
  plan) are the project's working notes; `CLAUDE.md` holds the rules coding agents follow here.
