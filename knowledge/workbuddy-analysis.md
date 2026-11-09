# WorkBuddy AI 5.7.6: how it works (REA analysis, 2026-10-12)

Subject: `/Applications/WorkBuddy AI.app` (bundle id `com.workbuddy.workbuddy-ai`, version 5.7.6),
`app.asar` package `@genie/workbuddy-desktop`. This note records structure and behaviour only;
WorkMate reuses none of WorkBuddy's code or prompt text.

Labels: **observed** = read directly from the shipped files or REA output; **inferred** = strongly
supported by what was observed; **unknown** = not examined.

## How it was examined

- REA 6.4.0 (`~/active/tools/rea`, built with `npm ci && npm run build:cached`):
  `rea analyze-javascript-application app.asar --source-path main/index.js --source-path main/module.app-server.js --source-path main/daemon-app-server-main.js --source-path preload/index.js --source-path main/handler-registry.js --integrity-policy record-and-continue --format json`
  → exit 0, confidence `derived`, authority `shipped-artifact`, coverage `partial` (5 of 10,732 relevant files parsed; 44 integrity contradictions recorded, not investigated). Output (357 MB) in the session scratchpad, not kept.
- The asar was extracted read-only with a small reader of my own (11,306 files; 1,970 entries live in `app.asar.unpacked`).
- Prompt templates, plugin and CLI layout read directly from `app.asar.unpacked`.

## Process architecture (observed)

```
Renderer (React/Vite UI, renderer/assets)  ──preload contextBridge──▶  Electron main (main/*.js)
                                                                         │ spawns per session
                                                                         ▼
                                     CodeBuddy agent CLI (@genie/agent-cli, cli/dist/codebuddy-headless.js)
                                     started as: <node> codebuddy --serve --no-session-persistence
                                       --setting-sources user [--mcp-config FILE] --strict-mcp-config   (port 0)
```

- The desktop app is an Electron shell; the agent itself is a separate headless CLI (a CodeBuddy build)
  run with `--serve` on an ephemeral port (`port:0`) and reached over local HTTP (observed in `main/*.js`,
  `CodeBuddyCodeBackend.resolveCLIPath`). `CODEBUDDY_CODE_PATH` overrides the CLI path.
- REA summary of the preload/main boundary: 46 `contextBridge` APIs, 42 IPC operations (26 literal channels,
  16 dynamic), 17 sender-validation observations, 0 `ipcMain` handlers in the selected files (the handlers
  live in files not selected). Most UI↔main traffic goes through a generic bridge: `__wbInvoke`, `__wbOn`,
  `__wbOff`, `__wbEventBridge`; the rest are named channels such as `workbuddy:browser-tabs:command`,
  `remote-window:close-request`, `workbuddy:tencentDocs:setTheme`.
- Main-process dependencies include `@openai/agents`, `@modelcontextprotocol/sdk`, `better-sqlite3`,
  `node-pty`, `nunjucks` (prompt templates), `chokidar`, and IM SDKs (Lark, Slack, DingTalk, WeCom, QQ, Telegram, Discord).

## Agent behaviour (observed from `resources/templates/*.tpl`)

- **System prompt** is a Nunjucks template per mode and edition (`workbuddy-prompt.tpl`, `-craft-*`, `-expert-*`,
  `-ask-*`, `-quick-*`), with variables for product name, data folder, language, OS, edition and four memory slots
  (`WorkbuddyMemory_1`, `WorkingMemoryContent`, `UserLocalMemoryContent`, `UserMemoryContent`).
- **Three modes:** Agent ("you say, I do"), Plan (plan, then run after the user confirms), Ask (talk and read only).
- **Agent loop** spelled out in the prompt: analyse → think → pick tool → execute → observe → repeat, then
  *present* deliverables with `present_files` and give a self-contained final answer.
- **Tools** referenced in the CLI bundle: `Read`, `Write`, `Edit`, `MultiEdit`, `Bash`, `Grep`, `Glob`, `LS`,
  `WebFetch`, `WebSearch`, `Task`, `TodoWrite`, `AskUserQuestion`, `Skill`, `NotebookEdit`, `ImageGen`,
  `ComputerUse`, `BrowserUse`, `present_files`, `automation_update`, `search_and_install_skills`, `skill_management`.
- **Automations:** one-time (`scheduledAt`) or recurring (`rrule`) prompts, created only through
  `automation_update`; the stored prompt must be self-contained.
- **Skills:** `SKILL.md` folders at user level (`~/<data>/skills`) and project level (`{ws}/<data>/skills`);
  a security audit skill must run before installing a new one. ~20 built-in skills ship in
  `resources/plugins/workbuddy-builtin/skills` (finance, smartsheet, Tencent Docs, image/video generation, …).
- **MCP:** servers in `~/<data>/mcp.json` (`mcpServers`); a new server stays inactive until the user marks it trusted.
- **Memory** (observed in user workspaces, e.g. `~/active/.workbuddy-ai/memory/`): a curated `MEMORY.md`
  plus daily `YYYY-MM-DD.md` logs per project.
- **Workflows:** `cli/builtin/workflows/deep-research.workflow.js`.

## How WorkMate 0.2 maps to it

| WorkBuddy | WorkMate 0.2 |
|---|---|
| Electron shell + agent CLI started with `--serve` on port 0 | Electron shell (`desktop/main.cjs`) starts `bin/workmate.js serve --port 0 --ready-json` with Electron's Node, supervises it (3 restarts/min), stops it with the app |
| Generic preload bridge (`__wbInvoke`, `__wbOn`) | Page talks to the daemon over HTTP+SSE with a per-start token; preload exposes only `pickWorkspace`, `notify`, `onCommand` |
| Agent / Plan / Ask | Same, enforced in code (`toolsForMode`); Plan ends with *Run this plan* |
| Read/Write/Edit/Bash/Grep/Glob/LS/WebFetch/WebSearch/TodoWrite | read_file, write_file, edit_file, bash, grep, list_files, web_fetch, web_search, todo_write |
| Task (sub-agents) | `task`: parallel read-only children, no approver, cannot spawn |
| AskUserQuestion | `ask_user`, answered in the UI or by channel buttons |
| present_files, automation_update | same names |
| Skill, search_and_install_skills, skill_management, skills-security-check | `skill`, `skill_install` (audit P0/P1/P2, confirmation for risk), `skill_manage` |
| ImageGen | `image_gen` via an image-output model |
| BrowserUse | `browser_*` over CDP in a dedicated profile |
| ComputerUse (native launcher) | `computer_*`: screencapture + Swift CoreGraphics helper, off by default |
| mcp.json + "Trust" before activation | same, with a config fingerprint so a changed server needs trust again; stdio and Streamable HTTP |
| MEMORY.md + daily logs | same two tiers, user and project scope |
| IM channels (WeCom, Lark, DingTalk, QQ, Slack, Telegram, Discord) | Telegram and Slack |
| deep-research workflow | built-in `deep-research` skill using `task` + `web_search` |
| Not reproduced | WeCom/Lark/DingTalk/QQ/Discord, Tencent Docs, experts marketplace, cloud sandbox, telemetry |

## Unknown

- How the CLI's HTTP protocol is shaped (routes, auth between main and CLI): not examined.
- Which model backends WorkBuddy calls (`/api/v1/llm/completions` was seen; host not resolved).
- The 44 integrity contradictions REA reported.
