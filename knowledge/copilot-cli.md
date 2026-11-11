# GitHub Copilot CLI as a WorkMate engine (2026-11-11)

Binary: `copilot` (cask `copilot-cli`, self-updating; observed 1.0.107). Headless: `copilot -p <prompt> --output-format json` prints JSONL.
Observed from a live run (not guessed): events `{type, data, id, timestamp}`; the useful ones are `assistant.message_delta` (`data.deltaContent`, the
final answer streaming), `assistant.message` (`data.content` and `data.toolRequests`), `tool.execution_start` (`toolCallId`, `toolName` view/bash/apply_patch/…,
`arguments`), `tool.execution_complete` (`success`, `result.content` or `error.message`), and a last line `{type:"result", sessionId, exitCode, usage}`.
Resume: `--resume <sessionId>`. The CLI can linger after `result` (a live run held the shell for minutes), so WorkMate ends it 4 s after the result.

Permissions (live-tested, enforced by the CLI): `--allow-tool read --deny-tool write --deny-tool shell` gives reads only; a denied call returns
"Permission to run this tool was denied due to the following rules: `write`" and nothing is written. `--allow-all-tools` runs tools without asking; paths
stay limited to the working folder unless `--allow-all-paths`. WorkMate uses: unapproved or Ask/Plan = deny rules; approved Agent run = `--allow-all-tools`.
Also passed: `--disable-client-telemetry`, `--secret-env-vars OPENROUTER_API_KEY,...`.

OS sandbox (WorkMate, on top): the CLI runs under `sandbox-exec` with writes only in the workspace (none when read-only) and `~/.copilot`/`~/.config/gh`.
Bisected live: Copilot signs in through GitHub CLI's credentials (`~/.config/gh`, keychain), so those stay readable for it; denying them gives
"No authentication information found". Account model: one system sign-in (separate sign-in folders are not supported).
