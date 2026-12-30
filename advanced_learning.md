# Advanced Engineering Learnings — WorkMate Hardening & Automation

This file captures deep, verified engineering learnings, failure-mode analyses, invariants, and automation gates from the WorkMate API agent hardening session (`855ef15`, 2026-12-27) and its automation pass (2026-12-30). Every rule below is backed by code and an automated check (`npm run verify:hardening`).

---

## 1. macOS Seatbelt (`sandbox-exec`) Directory Traversal vs. File Read Isolation

### Problem Observed
When locking down WorkMate's own source/install directory (`WORKMATE_ROOT`) with `(deny file-read* (subpath ".../workmate"))` inside `src/sandbox.js`, **6 Copilot tests failed** (`test/engines.test.js` ×5, `test/channels.test.js` ×1) even after adding `(allow file-read* (subpath ".../workmate/test/fixtures"))`.

### Root Cause
In macOS Seatbelt (SBPL), `(deny file-read* ...)` blocks **both** `file-read-data` (reading file contents / listing directories) and `file-read-metadata` (`lstat`, `stat`, `realpath`). Because `test/fixtures/fake-copilot.cjs` sits beneath `WORKMATE_ROOT`, Node (`#!/usr/bin/env node`) could not `lstat`/`realpath` the ancestor directories (`.../workmate`, `.../workmate/test`) to resolve the executable path, causing an immediate `EPERM` exit before any fixture code ran.

### Invariant & Rule
- In `src/sandbox.js` (`profile()`), when `allowRead` is non-empty, grant **only** `(allow file-read-metadata (literal "<ancestor>"))` for each parent directory of `allowRead`, never `(allow file-read* ...)` on `WORKMATE_ROOT`.
- Keep `allowRead` strictly scoped to `sandboxedCommand()` (for executables living under a denied subtree, such as test fixtures); `sandboxedBash()` (the API agent's shell tool) must **never** receive `file-read-metadata` or `file-read*` exceptions for `WORKMATE_ROOT`.
- Any directory explicitly passed in `extraWrite` (e.g., `~/.copilot`) must automatically be un-hidden from `DENY_HOME` via `isUnhidden()` so engine state folders remain functional without weakening unrelated credential directories (`.claude`, `.codex`, `.gemini`, `.config/opencode`, `.workbuddy-cli-home`, `.terraform.d`, `.npmrc`, `.pypirc`, `.pgpass`, `.my.cnf`, `.vault-token`).

[checked: `test/security.test.js`, `test/engines.test.js`, `test/channels.test.js`, `scripts/audit-inproc.mjs`, `scripts/verify-hardening.mjs`]

---

## 2. Defense-in-Depth for Self-Source Isolation (`WORKMATE_ROOT`)

### Problem Observed
OS sandboxing protects shell commands, but built-in JS file tools (`read_file`, `grep`), `installSkill()`, and built-in `skill` tool outputs operate inside the daemon process and could expose WorkMate's own source code or installation path if pointed at `WORKMATE_ROOT`.

### Invariant & Rule
- Centralize the check in one authoritative predicate: `isWorkmateSource(p)` in `src/sandbox.js` (resolving symlinks via `fs.realpathSync`, with explicit opt-in escape hatch `WORKMATE_ALLOW_SELF_READ=1` for developing WorkMate itself).
- Enforce `isWorkmateSource()` in `resolveInWorkspace()` (`src/tools.js`) and `installSkill()` (`src/skills.js`), and strip `dir="..."` / install paths from built-in `skill` tool output.

[checked: `test/security.test.js`, `scripts/audit-inproc.mjs`, `scripts/verify-hardening.mjs --mutation`]

---

## 3. Single Authoritative Secret-File, Env, and Memory Guard

### Problem Observed
Even inside a legitimate user workspace, `.env`, private keys, and service-account JSONs can be read by `read_file` or harvested by `grep`, leaked into child shells via inherited `process.env`, or persisted unredacted into `MEMORY.md` / daily memory files.

### Invariant & Rule
- **File parity (`isSecretFile()` in `src/sandbox.js`)**: One shared predicate blocks `.env`, `.env.*` (except safe templates `.env.example`, `.env.sample`, `.env.template`, `.env.dist`, `.env.schema`), `.npmrc`, `.netrc`, `.pypirc`, `.pgpass`, `.my.cnf`, `.git-credentials`, `.vault-token`, SSH private keys (`id_rsa`, `id_ed25519`, `id_ecdsa`, `id_dsa`), `credentials.json`, `*.pem/*.key/*.p12/*.pfx/*.jks/*.kdbx`, and `service[-_]account*.json`. Both `read_file` (throws) and `grep` (silently skips) enforce it.
- **Process env stripping (`shellEnv()` in `src/tools.js`)**: Strip secret-like env vars (`*_API_KEY`, `*_TOKEN`, `*_SECRET`, `*_PASSWORD`, etc.) and agent sockets (`SSH_AUTH_SOCK`, `GPG_AGENT_INFO`) while preserving benign config vars (`MAX_TOKENS`, `SAFE_FLAG`).
- **Memory redaction & cross-workspace recall (`src/memory.js`, `src/tools.js`)**: `writeMemory()` always runs `redactSecrets()` before writing to disk; `recall({ scope: "all" })` requires explicit approval while workspace-scoped recall stays frictionless.

[checked: `test/security.test.js`, `scripts/audit-inproc.mjs`, `scripts/verify-hardening.mjs --mutation`]

---

## 4. Live Context Calibration (`charsPerToken`), Single-Turn Compaction & Overflow Recovery

### Problem Observed
1. A static `CHARS_PER_TOKEN = 3.5` overestimates budget for dense/non-Latin scripts (e.g., Devanagari/Hindi, JSON, or minified code), causing unexpected provider 400/413 context-window errors.
2. Long single-user-turn agentic loops (1 prompt followed by dozens of tool calls) had `users.length <= KEEP_USER_TURNS`, so `cutIndex()` returned `-1` and compaction never fired.
3. Compaction prompt size was capped at a fixed `MAX_TRANSCRIPT = 120000` regardless of the active model's window, and compaction token usage was not emitted to the run's usage ledger.
4. When a provider returned HTTP 400/413 context overflow, the run died immediately instead of recovering.
5. `claim_check` firing on `turn === maxTurns - 1` forced a follow-up turn whose `tool_choice` was `"none"` (`last === true`), creating an unrecoverable deadlock where the model couldn't call tools to fix the claim.

### Invariants & Rules
- **Live EMA calibration (`calibrateCharsPerToken()` in `src/context.js`)**: After each turn with `sentChars >= 500` and `promptTokens >= 100`, update `charsPerToken` via 50/50 EMA clamped to `[1.2, 4.2]`, and feed it into `contextBudget(config, model, { charsPerToken })`.
- **System-prompt-inclusive trigger (`src/agent.js`)**: Trigger compaction when `system.length + contextSize(session.messages) > budget * COMPACT_TRIGGER`, and subtract `system.length` when packing `fitContext`.
- **Safe single-turn fallback (`cutIndex()` in `src/compact.js`)**: When `users.length <= keep`, walk backward from `messages.length - KEEP_TAIL_MESSAGES` (4) to the latest `assistant` boundary whose predecessor is not `assistant`, guaranteeing `tool_calls` and their `tool` results are never separated.
- **Dynamic compaction transcript & usage accounting (`compactSession()` in `src/compact.js`)**: Cap `transcript()` at `Math.floor(contextBudget(config, model) * 0.85)` and emit `{ type: "usage", ...r.usage }` on compaction.
- **Single-retry emergency overflow recovery (`isContextOverflowError()` in `src/agent.js`)**: On HTTP 400/413 matching context-window error patterns, emit `diagnostic: context_overflow`, run emergency `compactSession(..., { keep: 1 })`, tighten `overflowCeiling = Math.max(16000, Math.floor(packed.sentChars * 0.55))`, and retry once.
- **No `claim_check` on `maxTurns - 1`**: Skip unverified-claim retry when the next turn is already the tool-less final turn.

[checked: `test/agent.test.js`, `test/gaps.test.js`, `scripts/verify-hardening.mjs --mutation`]

---

## 5. Verification & Automation Discipline

- **Nested `node:test` trap**: Any automation script that invokes `node --test` as a child process must delete `NODE_TEST_CONTEXT` from the child environment; otherwise Node silently skips inner test suites when the script is invoked from inside a test context.
- **Transient parallel browser flake vs. real regression**: Under heavy parallel suite load (`npm test`, 493 tests), `test/browser.test.js` can rarely hit a transient `ECONNRESET` on local proxy/headless Chromium; verify whether `src/browser.js`, `src/pinproxy.js`, and `src/netguard.js` were touched before chasing a phantom regression.
- **One-command automation gate**: Use `npm run verify:hardening` (fast invariants + `audit-inproc.mjs` + targeted tests), `node scripts/verify-hardening.mjs --full` (adds Copilot sandbox engine/channel tests), and `node scripts/verify-hardening.mjs --mutation` (runs non-destructive temp-copy mutation probes proving all four core guards fail-closed if weakened).

[checked: `scripts/verify-hardening.mjs`, `scripts/audit-inproc.mjs`, `package.json`]
