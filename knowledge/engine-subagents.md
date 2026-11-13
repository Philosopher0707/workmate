# Engines' sub-agents: what each CLI shows (recorded 2026-11-12)

## Claude Code 2.1.311 sub-agent events Agent tool parent_tool_use_id task_started task_progress task_notification

- The sub-agent tool is now **`Agent`** (input: `description`, `subagent_type`, `prompt`); older versions called it `Task`.
  WorkMate treats both as a delegation.
- Every event of the child carries **`parent_tool_use_id`** (the Agent call's id) and `agent_id`; the child's own
  user message is the prompt. WorkMate used to show the child's steps as the main agent's (observed live: the child's
  `Read` appeared right after the main agent was told not to read the file).
- Lifecycle arrives as `system` events: `task_started` {task_id, tool_use_id, description, subagent_type, prompt},
  `task_progress` {description: a plain phrase such as "Running Dump raw bytes of b.txt", usage {total_tokens,
  tool_uses, duration_ms}, last_tool_name}, `task_updated` {task_id, patch}, `task_notification` {tool_use_id,
  status, summary (the report), usage}.
- A child's permission question (`control_request can_use_tool`) carries `agent_id` and `tool_use_id`; `agent_id`
  equals the `task_id` of `task_started`, so the approval card can name the sub-agent.
- **Foreground vs background.** In WorkMate's mode (`--input-format stream-json`, stdin open, permission prompts
  through WorkMate) the Agent call ran in the foreground: its tool_result came after the child finished. With plain
  `claude -p "…"` the Agent ran in the background: the tool_result said "Async agent launched" at once, a first
  `result` came while the child still worked, and a second `result` (`origin.kind: "task-notification"`) carried the
  real answer. WorkMate finishes a card only on a non-async tool_result or on `task_notification`.
- **Background commands are not sub-agents** (seen in the owner's deck task, 2026-11-12). `task_started` with
  `task_type: "local_bash"` is a Bash command run in the background; only `local_agent` is a sub-agent. WorkMate shows
  the others as a `background` tag on their step (`tool_info {background}`). When backgrounded work
  (`is_backgrounded`) reports, Claude Code starts a follow-up turn ending in a second `result`, so WorkMate keeps
  stdin open until that work has reported, bounded by `engineBackgroundWaitMs` (10 min). Closing stdin at the first
  `result` made the follow-up turn's permission requests fail with "Stream closed". Fixture scenarios BACKGROUND and
  BGSTUCK in `fake-claude.cjs`.
- Recording: `test/fixtures/recorded/claude-2.1.311-subagent.jsonl` (hook events, paths and the init lists removed);
  replayed by `test/fixtures/fake-claude.cjs` for a prompt containing SUBAGENT.

## GitHub Copilot CLI 1.0.107 sub-agent events subagent.started subagent.completed parentToolCallId task tool

- The `task` tool starts a sub-agent (arguments: `description`, `prompt`; agents such as `explore`).
- `subagent.started` {toolCallId (the task call), agentName, agentDisplayName, agentDescription, model},
  `subagent.completed` {toolCallId, totalToolCalls, totalTokens, durationMs}, `subagent.failed` (seen in the bundle,
  not in a run), `subagent.selected`/`configured` (setup).
- The child's `assistant.turn_start`, `assistant.message`, `tool.execution_start/complete` carry
  **`data.parentToolCallId`**. WorkMate used to show the child's message as the main agent's text.
- Read-only runs (`--allow-tool read`) do not allow `task`; approved runs (`--allow-all-tools`) do.
- Recording: `test/fixtures/recorded/copilot-1.0.107-subagent.jsonl` (setup and token-delta events removed).

## Codex 0.166 collab_tool_call multi-agent

- The binary has multi-agent items (`collab_tool_call`, `collab_agent_spawn_begin/end`, …) behind a feature WorkMate
  does not turn on. Not recorded. Any item type WorkMate has no view for is now shown as a step (`codex <type>`) with
  what Codex said, never dropped; `reasoning` items are shown as thinking.

## Antigravity (agy 1.4.12) and CodeBuddy

- agy's binary mentions sub-agents (`subagent`, `parent_step_indices`) but no run with one was recorded; its tool
  steps still show as steps. CodeBuddy speaks Claude Code's stream-json, so the same attribution applies if it sends
  `parent_tool_use_id` (not recorded).

## What WorkMate cannot do for engines

- Stop one engine sub-agent: the CLIs expose no control for it. Cards say "stop the whole task to stop it"
  (`stoppable: false`).
- Exact input/output tokens per engine sub-agent: Claude and Copilot report a total only.
