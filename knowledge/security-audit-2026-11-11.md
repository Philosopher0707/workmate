# Security and bug audit, 2026-11-11

Method: threat model by entry point (who can send WorkMate text or bytes), then probes that try to break each one, in the real app where
possible: `npm run audit:security` runs `scripts/audit-http.mjs` (53 probes of the HTTP API), `audit-inproc.mjs` (43: network guard, file
tools vs symlinks, regex hangs), `audit-xss.mjs` (hostile text in every rendered field, in a real browser, with a positive control that
proves it can fail) and `audit-approval.mjs`. Every finding below has a regression test in `test/security.test.js` (or `test/browser.test.js`).
Labels: **confirmed** = reproduced by a probe before the fix; **residual** = known, accepted or deferred.

## Who can send us untrusted text
1. The model's own output and tool arguments (prompt injection steers it). 2. Web pages and files it reads. 3. A folder opened as a workspace
(a cloned repo can carry `.workmate/skills`, `.workmate/memory`, `.workmate/playbooks`). 4. MCP servers. 5. Chat users (Telegram/Slack allow-lists).
6. Other web pages in the owner's browser (CSRF, DNS rebinding) and other local processes.

## Findings (all fixed)
| # | Severity | Finding (confirmed) | Fix |
|---|---|---|---|
| 1 | High (availability) | A catastrophic regex hangs the whole daemon (one event loop): `grep` and `job_output until` take model-chosen patterns, receipts take playbook patterns. Reproduced: `(a+)+$` froze the process. | `src/safere.js` refuses repeated groups that repeat or whose alternatives overlap, long patterns, back-references; subjects are capped (grep line 5000, until 200 KB). |
| 2 | Medium | A folder opened as a workspace could make WorkMate read ANY file into the prompt: `.workmate/skills/x/SKILL.md` (and `memory/MEMORY.md`, playbooks) as a symlink to e.g. `~/.workmate/.env`. Reproduced: body `TOPSECRET…` returned by the `skill` tool. | Notes, skills and playbooks must be regular files inside their folder (`readSkillFile`, `readNote`). |
| 3 | Medium | A project skill could shadow a built-in or user skill (`deep-research`) with attacker text under a trusted name; project skill descriptions went into the system prompt as trusted text. | Project skills never replace others, descriptions cut to 300 characters, listed as "project folder, untrusted"; `skill` output carries `trust="untrusted…"`; project memory is tagged `source="project folder…"`. (An existing test that required project to shadow user was changed on purpose.) |
| 4 | Medium | The agent's browser followed a redirect, or a page script, to addresses on this computer or the LAN and the model read the answer (router page, dev server, metadata). | CDP `Fetch` interception checks every request with the web_fetch rule (`requestGuard`); test: redirect and `fetch()` to an internal address both blocked, and the test fails without the guard. |
| 5 | Medium | SSRF guard accepted IPv6 forms that carry a private IPv4: NAT64 `64:ff9b::7f00:1`, 6to4 `2002:7f00:1::`, IPv4-compatible `::7f00:1`, Teredo. | `expandV6` + embedded-address checks in `isPrivateAddress`. |
| 6 | Medium | Commands the agent runs (bash, background jobs) inherited WorkMate's own API keys (`OPENROUTER_API_KEY`…) when set in the environment: `env` or `echo $KEY` leaks them. | `shellEnv()` strips them (engines already did). |
| 7 | Low | `skill_install` from a git URL could probe internal hosts (error text returns to the model) and allowed any git protocol helper. | Internal/non-public hosts refused; `GIT_ALLOW_PROTOCOL=https:ssh`, no prompts. |
| 8 | Low | The approval card could hide what runs: bidi/zero-width characters in a command, and `edit_file` showed only the new text. | Control and bidi characters shown as `‹U+202E›`; edit shows replace/with. |

## Held (probed, no finding)
HTTP: no token / token in query / foreign or lookalike Host / CORS preflight / the file key opening the API / `..`, encoded, NUL, absolute and
symlink paths on `/api/file` / hostile session ids / mass assignment and prototype pollution on PATCH / 2 MB bodies / invalid JSON / settings
newline injection (`.env` key smuggling) / memory name traversal / every-second automations / shell metacharacters in an account label. File
tools: symlinked file, symlinked directory, dangling link, `..` for read, write, edit, list, grep. Network: 30 spellings of private
addresses and non-http schemes; web_fetch redirects from an allowed to an internal address. UI: no script runs from hostile titles, messages,
tool names/results, todos, automations, skills, log events, question and form fields, file names (real browser). Electron: contextIsolation,
sandbox, no node integration, navigation and window-open limited to the daemon's origin. Telegram/Slack: empty allow-list denies.

## Residual risks (not fixed)
- **Bash runs with the user's permissions by design.** The approval card is the control; "Always allow bash in this task" removes it for that task.
  An OS sandbox for bash is a graph node (`wb2-bash-sandbox`) that needs a profile proven against the real ai-digest automation first.
- **Unattended automations with bash/edit/write allowed** follow whatever an injected page tells them; the only bound is the allow-list and time limit.
- **DNS rebinding between our check and Chrome's own lookup** in the browser request guard (the check resolves, Chrome resolves again). web_fetch pins the
  address; the browser cannot be pinned the same way without a proxy.
- **Same-user local processes** can read the daemon's port, the CDP port and the files: the same trust boundary as the user.
- Electron and Chrome patch levels are not audited here (`desktop/package.json` pins Electron; update on advisories).
- Prompt injection itself is not solved, only bounded: data labels, URL provenance, approvals, claim checks, receipts.

## Round 2 (2026-11-11): decisions on the residual risks

Owner asked for decisions that make the residuals robust and safe. Each was decided, built, tested and (where possible) proven live.

| Residual | Decision | What was built | Proof |
|---|---|---|---|
| Bash runs with the user's permissions | **Sandbox by default; leaving it is a separate, stronger permission.** macOS `sandbox-exec`: writes only in the workspace, temp and tool caches; reads of keys, `~/.workmate`, shell rc files, keychain folder denied; hint to the model on hitting the wall. `bash_unsandboxed` has its own approval name, is asked every time, is never covered by "always", and an automation must list it explicitly. | `src/sandbox.js`, bash tool + background jobs, setting `bashSandbox`, approval card warning | The real ai-digest harness (typecheck, lint, tests, build) and `pnpm ingest` (network + DB writes) pass under it; 8 tests incl. a hostile workspace name and a symlinked home (which the first profile got wrong) |
| "Always allow bash" removes the control | The sandbox is what makes "always" acceptable; the unsandboxed escape can never be "always". | as above | test: 'always' covered plain bash, not the unsandboxed calls |
| Automations with bash follow a malicious page | **Taint gate.** Once untrusted content (web_fetch, web_search, browser_*, connector output) entered a run, an unattended run's bash has NO network unless the automation opted in (`networkAfterWeb`); attended approval cards say "Web content was read earlier in this run". The daily maintenance automation opted in (it legitimately mixes web checks and `pnpm ingest`); the read-only watchdog has no bash. | `taint` in `src/agent.js`, `networkAfterWeb`, profile without network | test: connection attempt denied by the sandbox for tainted unattended runs; allowed when opted in or attended |
| Browser DNS rebinding | **Pinning proxy.** Chrome goes through a local proxy that resolves once, checks with the web_fetch rule and connects to exactly that address (CONNECT tunnelled, loopback not bypassed). | `src/pinproxy.js` | test: a name that answers public then private is resolved once and then refused; live: HTTPS site loads, internal addresses refused |
| Electron/Chrome patch levels | **Measured, cached, reported.** Daily check against the npm registry and Chrome for Testing; findings in the session audit and the log. | `src/versions.js`, `npm run check:versions` | live result: **Electron 44.7.0, 44.11.1 is out (patch releases behind)**; Chrome 158 is current. The update needs a download (gate) |
| Prompt injection | **Bounded further, still not solved.** Hidden tag/bidi characters are removed from untrusted content; instruction-like text ("ignore previous instructions", role markers, "do not tell the user", "send X to URL", data-carrying image links) is flagged to the model and the user, never blocked (a page about injection stays readable). | `src/injection.js`, screening in `executeCall` | 8 attack strings flagged, 7 benign pages (incl. "assistant professor", release notes) untouched |

Still residual: prompt injection can still steer a sandboxed, approval-gated agent inside the workspace (it can read and change the workspace);
the sandbox does not exist off macOS (the setting falls back to plain bash and says so); the version check needs network.

## 2026-11-15: git config programs ran outside the sandbox (confirmed, fixed)

- **Confirmed:** a clean filter planted in a repository's config (`filter.<x>.clean`, also through `include.path`) ran
  from the git tool's `status` and `diff` (read-only, so no approval) and from `secret_scan`'s diff, outside the bash
  sandbox, with network and the owner's keys. An agent can plant it from a sandboxed command (the workspace's `.git`
  is writable). git reads a file through the filter only when a changed file keeps its size.
- **Fixed:** git reads of the working files run in the sandbox (read-only, no network); without the sandbox the
  repository's own filters are switched off; the workspace comparison (`src/watch.js`) uses `git status` only inside
  the sandbox. Test `test/security.test.js` (control included) and probe in `scripts/audit-inproc.mjs`.
- **Residual:** `git_worktree` enter/leave run git unsandboxed after approval (hooks, filters); node `worktree-sandbox`.
