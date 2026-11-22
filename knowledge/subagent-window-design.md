# Sub-agent windows and a main agent that stays available (2026-11-23)

Owner, 2026-11-23: "design the UI/UX for seeing the subagents working by clicking the subagents cards which opens a
new window, and also main agent should remain available while subagents work". Starting point: the owner's
"opensand Project" task (OpenCode engine, 90 sub-agents) showed every sub-agent step as the main agent's, their text
inside its answer, 1,778 shell steps without their command, and eight runs cut at 60 minutes (labelled as a model
failure). Those are fixed first (D0).

## What OpenCode offers (recorded live, opencode 2.0.20, `test/fixtures/recorded/opencode-2.0.20-acp-subagent*.jsonl`)

- Client capability `_meta["opencode/child-session-updates"]: true` makes it send each sub-agent's events as the
  notification `opencode/session/child_update` {childSessionId, parentSessionId, depth, title, type: status|update,
  status: created|running|completed|interrupted|failed, update}. Without it, the same events come on the main session
  marked `_meta["opencode/child-session"]`, step ids prefixed with the child's id and titles with "Title: ".
- Its `subagent` tool takes `background: true` ("return immediately; you will be notified when it completes") and
  `sessionID` (continue an earlier sub-agent). In the background the main turn ends at once; the child keeps
  streaming as long as the `opencode acp` process lives; the next prompt on the session knows its report.
- One prompt at a time per session ("Session already has an active ACP prompt").

## Decisions

**D0. Truthful steps and limits (shipped first).** A step is drawn once its input says what it does (not at OpenCode's
`pending {cwd}`). Child sessions become sub-agent cards under the `subagent` call (matched by title = description);
their steps and text are the card's, never the main agent's. Engine runs end when silent for 30 minutes
(`engineIdleMinutes`; time waiting on the person does not count) or at 240 minutes (`engineMaxMinutes`), said as
WorkMate's decision; the engine's reply to being ended no longer replaces it.

**D1. A sub-agent opens in its own window.** Every sub-agent row gets "Open in window" (and the description is a link).
It opens `/?task=<id>&sub=<sub>`: the same page in sub-agent mode, one column, nothing else on it.
- Header: 🤖 description, engine, status dot (running / done / failed / stopped), elapsed time, steps, tokens if known.
- "What it was asked" (the prompt, collapsed), then its steps and text live, the same rows as the main log (command
  shown, expand for output), thinking collapsed.
- When it ends: the report, exactly what the main agent received, and the end reason.
- Stop (WorkMate's own sub-agents) or "stop the whole task to stop it" (engines), as on the card.
- Live: it attaches to the task's run stream and keeps only this sub-agent's events; after the run, it shows the kept
  record. It re-attaches by itself when the window is reopened, and a background sub-agent keeps updating it.
- Desktop: the app opens these as its own windows (same origin, sandboxed, no Node), one per sub-agent (a second click
  focuses it). In a browser it is a normal new window/tab.
- Hostile text (description, prompt, steps, report) renders as text, like the card (audit probe).

**D2. The main agent stays available while sub-agents work (OpenCode first).**
- WorkMate tells OpenCode: for long or parallel work start sub-agents with `background: true`, tell the user what was
  started, and end the turn; do not wait or poll.
- The turn then ends (the input is free: "done"), but the `opencode acp` process of this task is kept while any of its
  sub-agents runs, bounded by the idle and overall limits above. Their events keep flowing to the cards and windows
  through the task's background stream (`/api/live`, kept in the task's activity), and their records are kept.
- The next message to that task is sent to the same live process and session (one prompt at a time, as OpenCode
  requires), so the main agent answers while its sub-agents keep working; OpenCode delivers their reports to it.
- When the last sub-agent ends and no turn is running, the process ends after a short grace. Stopping the task ends
  it and its sub-agents. Quitting WorkMate ends them (said in the card: "ended when WorkMate quit").
- A read-only turn (Plan, Ask, declined) is held by the OS sandbox the process was started in, so a kept process
  started without it is never reused for one: its sub-agents are ended (said on their cards) and the turn starts its
  own sandboxed process. (Not covered by a test yet: the fake engine cannot run inside the read-only sandbox.)
- One authority for work that outlives its turn: `src/background.js` (which tasks have it, stop all or one, where its
  events, records and reports go; the daemon sets the sink).

**D3. Every agent that can (2026-11-23, owner: "do this for other agents too").**
- WorkMate's own agent: the `task` tool takes `background: true`. The call returns at once and the turn ends; the
  children go on (read-only, bounded by their turn limit and the task's spend limit, their cost written to the day's
  ledger), each can be stopped from its card, and their events reach the cards and windows on the background stream.
  Refused, and run inside the turn with the reason said, when nobody is present (automations), for a sub-agent in its
  own worktree, or when off in Settings (`subagentBackground: false`).
- Claude Code (2.1.311, recorded `test/fixtures/recorded/claude-2.1.311-background-agent.jsonl`): the Agent tool's
  `run_in_background: true`. With `--replay-user-messages` the CLI echoes each message it takes (`isReplay: true`)
  and starts every turn with `system init`; a message sent while a background agent works is answered at once; when
  the agent ends, the CLI starts its own follow-up turn (init, no echo, its answer, result). WorkMate ends the turn
  at a result with agents still pending and keeps the process (someone present, same permission mode); between turns
  a sub-agent's lines go to its card and the main agent's own follow-up is held; a person's next message shows the
  held follow-up first and ends at the result after its own echo; if nobody writes, the held follow-up is shown as a
  follow-up turn. Background shell commands keep the old behaviour (the line stays open, bounded).
- Follow-up turn: when a task's last background sub-agent ends and no turn runs, the daemon starts one turn, marked as
  WorkMate's ("📬"), in the person's last mode: WorkMate's own agent gets the reports; OpenCode is told its sub-agents
  finished (it holds the reports); Claude Code's held follow-up is replayed (nothing is sent to it). Not after the
  person stopped the task (the reports then wait in the task for their next message), and at most 3 in a row without
  the person (`backgroundFollowUp: false` turns them off; the reports then wait and the person is told).
- Codex, Copilot CLI, Antigravity and CodeBuddy run one process per turn with no background sub-agents in their
  headless modes, so their sub-agents finish inside the turn; their cards and windows work as for any engine.

## Not done here (written down, not hidden)

- A spend-limit question from a background sub-agent after its turn has nobody to ask, so it stops (fail closed).
- Claude Code's background sub-agents' permission questions between turns are refused (nobody to answer).

- Stopping one OpenCode sub-agent from WorkMate: the protocol offers no per-child stop; stop the task.
- Exact tokens per OpenCode sub-agent: not reported per child over ACP.
- Grand-children (a sub-agent's own sub-agents) get their own card under the task, not nested.

## Acceptance (each a check that fails without the change)

1. Recorded OpenCode run: one card under the subagent call, its shell step with the command, its read step, its
   report; none of its steps or text in the main answer (test/acp.test.js).
2. A run stopped at WorkMate's limit, and a silent run, say so; OpenCode's "Internal service failure" does not replace it.
3. Real browser: clicking "Open in window" on a card opens the sub-agent page, which shows the steps live and the report
   at the end, and the same after a reload (scripts/ui-check-subagents.mjs).
4. Recorded background run: the turn ends with the input free while the card is still running; the card then gets the
   child's steps and report; a second message goes to the same process (test).
