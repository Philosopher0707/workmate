# Glass box: everything the agent does is visible (design, 2026-11-12)

Owner, 2026-11-12: "take the authority and build this workmate as you think it should be … nothing should be behind the
curtain, whether it is the working of the subagents, user should be able to see what the subagents are doing … design
the UI and all the system according to it." Claude decides the design (owner-level delegation) and reports it.

## What is hidden today (observed in the code, 2026-11-12, commit c8acdb5)

1. **Sub-agents are a black box.** The `task` tool (src/agent.js `taskTool`) runs children whose events are dropped:
   only notices are forwarded. The page shows one line per child ("↳ sub-agent 1: X (running)", later "(completed)").
   Children are `ephemeral`, so after the run nothing of their work is kept; what they returned to the main agent is
   never shown.
2. **Silence during a model call.** Between events (a model call takes 5-60 s) the page shows nothing: no "thinking",
   no turn count, no elapsed time. It looks frozen.
3. **A run's history is lost.** Notices, approvals and who granted them, model switches, compaction, injection
   warnings and sub-agent statuses live only in `run.events` (memory, server.js) while the run lasts. Reopening a task
   shows the messages only.
4. **WorkMate's own messages look like the user's.** The claim check ("[Automatic check, not from the user] …"), the
   compaction summary and image observations are `role: user` messages and render as the user's own bubbles.
5. **"Always allow" is invisible.** After the click it is kept in `session.allowedTools` with no display and no undo.
6. **Tool cards say little.** Name and raw JSON; after a reload no ✓/✗; no duration; no who-approved; no sandbox state.
7. **What the model saw cannot be inspected.** Memory files, skills, style, tools offered or deferred, outputs omitted
   to fit the window: all invisible.
8. **No tokens or cost.** The stream's usage block is ignored.
9. **Engines' sub-agents are mixed in.** Claude Code marks a sub-agent's messages with `parent_tool_use_id`; WorkMate
   ignores it, so a child's tool calls appear as the main agent's (to be confirmed on a recorded run).

## Principles

- **Attributed:** every visible step says who did it (the assistant, sub-agent N, an engine, WorkMate itself, you).
- **Live and kept:** what is shown live is the same thing shown after a reload or a restart (one journal, persisted).
- **Decisions are visible:** every automatic decision WorkMate takes (approve by rule, retry, switch model, summarize,
  omit old output, refuse, warn) is a journal entry with its reason.
- **Inspectable inputs:** the user can open exactly what the model was sent (system prompt sections, memory, tools).
- **Control where it matters:** stop one sub-agent; revoke an "always allow".
- **Bounded:** every new store has a cap (journal entries, transcript size, rendered rows).
- **Same events, additive:** new event types only; old consumers (automation problem lists, channels) keep their
  meaning.

## Decisions

**D1. Event stream v2 (additive).**
- `turn` {n, max, model}: emitted before each model call (top level and in sub-agents).
- `usage` {input, output, cost?}: after each model call, when the provider reports it.
- `context` {manifest}: what this call carried (system sections with sizes, memory files, skill count, tools offered
  and deferred, messages sent, outputs omitted, images dropped).
- `tool_result` gains `ms` and `gate`: `free` (read-only or nothing changed), `you`, `always` (allowed for the task),
  `rule` (an automation's permission list), `declined`, `refused` (nobody to ask).
- `subagent` gains a stable id `sub` (`<callId>:<i>`), the prompt, status `queued | running | completed | error |
  turn_limit | aborted | stopped`, and on finish: turns, tool calls, ms, tokens, and the report returned to the main
  agent (preview).
- `sub` {sub, e}: a child's own event (text, tool_call, tool_result, turn, usage, notice, error), wrapped so no old
  consumer mistakes it for the main agent's.

**D2. Sub-agents.** All tasks are announced `queued` first (the user sees the whole fan-out and the parallel limit).
Each child has its own AbortController chained to the run's: `POST /api/sessions/:id/subagents/:sub/stop` stops one;
the main agent is told it was stopped by the user. The child's transcript is kept in the parent session
(`session.subagents[]`), capped (tool outputs 4000 characters, 300 KB per child, the report always whole).

**D3. Journal.** `session.activity[]` records each run: start/end (outcome, ms, turns, tokens, cost), notices,
errors, approvals and their answer, gates, model switches, compaction, injection warnings, claim checks, sub-agent
lifecycle. One recorder inside `app.runTurn` (the single entry point for the window, channels and automations),
saved with the session. Capped at 3000 entries (oldest dropped, the drop is noted).

**D4. WorkMate's own messages are marked.** `meta: { by: "workmate", kind }` on claim checks, compaction summaries,
image observations. Stripped by one function before any request, so providers never see it. The page shows them as
WorkMate notes, not user bubbles.

**D5. Context inspector.** The last full system prompt and tool list are kept on the session (`lastPrompt`);
`GET /api/sessions/:id/context` returns it with the manifest. The page shows it as "What the assistant sees".

**D6. Usage.** Parse `usage` (and OpenRouter's `cost`) from the stream; never fail a reply over it. Observed
2026-11-12 on the owner's model: OpenRouter sends `usage` {prompt_tokens, completion_tokens, cost, …} plus `model` and
`provider` (the upstream that served the call) on the last chunk without being asked, so the request is unchanged. Run totals in the journal; per-sub-agent totals in its record.

**D7. Page.**
- *Run status bar* above the composer: spinner, what is happening now ("Thinking", "Writing the answer", "Running
  bash: npm test", "Waiting for your approval", "3 sub-agents working, 1 queued", "Summarizing"), elapsed, turn n of
  max, tokens and cost, Activity button.
- *Tool rows*: a plain summary ("Ran `npm test`", "Read src/agent.js", "Searched the web: …"), spinner/✓/✗, duration,
  chips for the gate and the sandbox; expand for arguments and output. Same rendering live and from history.
- *Sub-agent card* for each delegation: one row per sub-agent with status, its current step, turns, tools, time,
  tokens; Watch (its live transcript inline), Stop, Report (exactly what the main agent received).
- *Activity drawer*: the journal of the task, grouped by message, with filters (all, decisions, sub-agents, problems).
- *Context sheet*: system prompt sections (sizes and text), memory files loaded, skills, tools, what was omitted.
- *Permissions chip*: "Always allowed here: bash ✕" with revoke.
- *History*: reopening a task renders the same rows, cards, notes and journal.

**D8. Engines.** Claude Code: child events (with `parent_tool_use_id`) become `sub` events under the Task call; the
Task call becomes a sub-agent card. Codex, Copilot, Antigravity, CodeBuddy: record a real run; where the CLI does not
expose a sub-agent's steps, the page says so on the card instead of pretending.

## Limits (written down, not hidden)

- An engine's internal reasoning is shown only as far as its CLI reports it.
- Providers may not report usage or cost for every model; the page then shows "not reported".
- The context sheet shows the latest call's prompt, not every call's (the journal has every call's manifest).

## Acceptance (each is a check that fails without the change)

1. A run with two sub-agents shows both rows live with their tool steps; Stop on one stops only it; its report is
   viewable; after a page reload and after the run ended, the same card and transcripts show (real-browser check).
2. During a model call the status bar shows "Thinking" with turn and elapsed time (real-browser check).
3. Claim-check and compaction messages render as WorkMate notes, never as user bubbles (browser check).
4. "Always allow" shows as a chip and revoking it makes the next call ask again (test).
5. The context sheet lists the memory file that reached the prompt (browser check).
6. Requests to the model carry no `meta` field and are byte-identical to before for an ordinary turn (test).
7. Automation problem lists ignore sub-agent events (test).
8. Claude Code's sub-agent steps are attributed to its Task card (recorded fixture, test).
9. Hostile text in a sub-agent's description, prompt, report and tool output renders as text (audit probe).
