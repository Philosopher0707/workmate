# WorkBuddy AI 5.9.4 vs WorkMate: gap study (REA, 2026-11-10)

Subject: `/Applications/WorkBuddy AI.app` 5.9.4 (was 5.7.6 in `workbuddy-analysis.md`). Method: REA `analyze_javascript_application` on
`app.asar` (summary; entry files `package.json`, `main/index.js`, `preload/index.js`: 6,983 relevant files, 59 contextBridge APIs, 110 IPC
operations, 52 main handlers, 63 limitations, integrity metadata contradicts observed bytes on 30+ native files: untrusted), plus reading
the shipped, unpacked `cli/product.json` and `resources/` directly. Labels: **observed** = read from those files. Concepts only: no WorkBuddy
code or prompt text is reused.

## Observed in 5.9.4 (agent `cli`, 58 tools)
Agent, Read/Write/Edit/Bash/PowerShell/Glob/Grep, EnterPlanMode/ExitPlanMode, TaskCreate/Get/Update/List/Stop/Output, WebFetch/WebSearch,
Skill/SkillManage, AskUserQuestion, **AskUserForStructuredInput**, StructuredOutput, **ToolSearch/DeferExecuteTool**, SendMessage/SendUserMessage,
TeamCreate/Delete, NotebookEdit, LSP, ImageGen/ImageEdit/ViewImage/VideoGen/AudioTranscribe/LibraryUpload, **EnterWorktree/LeaveWorktree**,
CronCreate/Delete/List, DelegateTool, WeChat/WeCom reply, PushNotification, ReportFindings, ComputerUse, MCP resources, **Workflow**, **Monitor**, REPL, A2A (4).
Also: **slash commands** (`/init`, `/compact`, `/statusline`, `/security-review`, `/insights`), **output styles** (Default, Proactive, Concise,
Explanatory, Learning), **auto-compaction thresholds** (compact at 0.4 of context emergency, 0.5 for deepseek; warn 0.6, critical 0.7, preMessage 0.5),
`requestMaxStepLimit` 100, built-in subagents (code-explorer, ...), a **vendored OS sandbox** (sandbox-center, brokered-sandbox-native,
network extension), **betterleaks** (secret scanner), **genie-trash** (deletes go to the trash), process-snapshot, plugin marketplaces, 20 builtin skills.

## WorkMate today (20 tools) and the gap
| WorkBuddy 5.9.4 | WorkMate before this round | Decision |
|---|---|---|
| Auto-compaction + `/compact` | `fitContext` only blanks old tool output; a long text conversation cannot shrink | **build** (wb2-compact) |
| Slash commands | none | **build**: /compact /init /security-review /style /help (wb2-commands) |
| Output styles | one voice | **build**: concise, proactive, explanatory, learning (wb2-styles) |
| ToolSearch / deferred tools | every MCP/browser tool schema sent on every request | **build** (wb2-toolsearch) |
| Monitor | `job_output` already has `wait` + `until` | already covered |
| Task list with ids | `todo_write` | enough for now |
| Worktrees, structured-input forms, Workflow engine, LSP, media tools, teams/A2A, IM (WeCom etc.), OS sandbox for bash | none | deferred nodes with reasons in `plan/workflow.json` |
| betterleaks / genie-trash | secret masking shipped 2026-11-10; checkpoints undo edits | covered for edits; trash-on-`rm` deferred |
