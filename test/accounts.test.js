// Accounts: separate sign-ins per engine (folder variables), WorkMate key accounts, defaults, checks, sign-in.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tempDirs, stubModel, testConfig } from "./helpers.js";
import { runTurn } from "../src/agent.js";
import { createSession, getSession } from "../src/sessions.js";
import { startServer } from "../src/server.js";
import { listAccounts, createAccount, updateAccount, removeAccount, accountFor, envFor, checkAccount, signInCommand, openSignIn } from "../src/accounts.js";

const dirs = tempDirs();
after(() => dirs.cleanup());
const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const config = { ...testConfig("http://127.0.0.1:9/v1"), claudeBin: path.join(FIX, "fake-claude.cjs"), codexBin: path.join(FIX, "fake-codex.cjs") };
const lastCall = (f) => JSON.parse(fs.readFileSync(path.join(dirs.workspace, f), "utf8"));

test("every engine has a built-in account; separate sign-ins get a private folder and the engine's variable", () => {
  const ids = listAccounts().map((a) => a.id);
  assert.deepEqual(ids, ["workmate:settings", "claude:system", "codex:system", "workbuddy:system", "antigravity:system", "copilot:system", "opencode:system"]);
  assert.ok(listAccounts().every((a) => a.default), "built-ins are the defaults to begin with");
  const work = createAccount({ engine: "claude", label: "  Work  " });
  assert.equal(work.label, "Work");
  const env = envFor(work);
  assert.deepEqual(Object.keys(env), ["CLAUDE_CONFIG_DIR"]);
  assert.equal(fs.statSync(env.CLAUDE_CONFIG_DIR).mode & 0o777, 0o700);
  assert.deepEqual(envFor(accountFor("claude")), {}, "This Mac's login changes nothing");
  assert.deepEqual(Object.keys(envFor(createAccount({ engine: "codex", label: "Alt" }))), ["CODEX_HOME"]);
  assert.deepEqual(Object.keys(envFor(createAccount({ engine: "workbuddy", label: "WB" }))), ["CODEBUDDY_CONFIG_DIR", "HOME"], "WorkBuddy keeps its sign-in by HOME");
  assert.deepEqual(Object.keys(envFor(createAccount({ engine: "antigravity", label: "G" }))), ["GEMINI_HOME"]);
  assert.throws(() => createAccount({ engine: "claude", label: "" }), /label/);
  assert.throws(() => removeAccount("claude:system"), /built-in/);
  assert.throws(() => updateAccount("claude:system", { label: "x" }), /built-in/);
});

test("a task runs under its account; the agent session does not continue across accounts; defaults apply", async () => {
  const work = createAccount({ engine: "claude", label: "Work 2" });
  const s = Object.assign(createSession(dirs.workspace), { engine: "claude", account: work.id });
  await runTurn({ session: s, text: "first", mode: "agent", config, emit: () => {} });
  assert.equal(lastCall("fake-claude-call.json").env.CLAUDE_CONFIG_DIR, envFor(work).CLAUDE_CONFIG_DIR);
  assert.deepEqual(getSession(s.id).engineSession, { engine: "claude", account: work.id, id: "sess-123", upto: 2 });
  const again = getSession(s.id);
  again.account = undefined; // switch to This Mac's login
  await runTurn({ session: again, text: "second", mode: "agent", config, emit: () => {} });
  const c = lastCall("fake-claude-call.json");
  assert.equal(c.env.CLAUDE_CONFIG_DIR, null);
  assert.ok(!c.args.includes("--resume"), "another account starts a new conversation");
  updateAccount(work.id, { makeDefault: true });
  assert.equal(accountFor("claude").id, work.id);
  await runTurn({ session: Object.assign(createSession(dirs.workspace), { engine: "claude" }), text: "x", mode: "agent", config, emit: () => {} });
  assert.equal(lastCall("fake-claude-call.json").env.CLAUDE_CONFIG_DIR, envFor(work).CLAUDE_CONFIG_DIR, "a task without an account uses the default");
  removeAccount(work.id);
  assert.equal(accountFor("claude").id, "claude:system", "removing the default falls back to the built-in");
  assert.equal(fs.existsSync(envFor({ ...work }).CLAUDE_CONFIG_DIR), false, "its folder (its sign-in) is gone");
});

test("WorkMate key accounts: the task's key is the one sent; the key never comes back out", async () => {
  const stub = await stubModel([{ content: "ok" }]);
  try {
    const k = createAccount({ engine: "workmate", label: "Team key", apiKey: "sk-or-v1-TEAMKEY1234567" });
    assert.equal(k.keyHint, "sk-or-v1…567");
    assert.ok(!JSON.stringify(listAccounts()).includes("TEAMKEY"), "no account listing carries the key");
    const s = Object.assign(createSession(dirs.workspace), { account: k.id });
    await runTurn({ session: s, text: "hi", mode: "ask", config: testConfig(stub.apiBase), emit: () => {} });
    assert.equal(stub.requests[0].headers.authorization, "Bearer sk-or-v1-TEAMKEY1234567");
    const s2 = createSession(dirs.workspace);
    await runTurn({ session: s2, text: "hi", mode: "ask", config: testConfig(stub.apiBase), emit: () => {} });
    assert.equal(stub.requests[1].headers.authorization, "Bearer test-key", "without an account: the Settings key");
    assert.throws(() => createAccount({ engine: "workmate", label: "x" }), /API key is required/);
  } finally { await stub.close(); }
});

test("Antigravity and Copilot checks report the real sign-in (they said 'unknown' whatever it was)", async () => {
  const cfg = { ...config, antigravityBin: path.join(FIX, "fake-agy.cjs"), copilotBin: path.join(FIX, "fake-copilot.cjs"), ghBin: path.join(FIX, "no-such-gh") };
  const agy = await checkAccount("antigravity:system", cfg);
  assert.deepEqual([agy.state, agy.detail], ["ok", "signed in · 2 models available"]);
  process.env.FAKE_AGY_SIGNED_OUT = "1";
  try { assert.equal((await checkAccount("antigravity:system", cfg)).state, "signed_out"); } finally { delete process.env.FAKE_AGY_SIGNED_OUT; }

  const home = fs.mkdtempSync(path.join(dirs.workspace, "copilot-home-"));
  const saved = Object.fromEntries(["COPILOT_HOME", "COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"].map((k) => [k, process.env[k]]));
  for (const k of Object.keys(saved)) delete process.env[k];
  process.env.COPILOT_HOME = home;
  try {
    assert.deepEqual([(await checkAccount("copilot:system", cfg)).state], ["signed_out"], "no login, no token, no GitHub CLI");
    fs.writeFileSync(path.join(home, "config.json"), '// written by copilot\n{ "loggedInUsers": [{ "host": "https://github.com", "login": "octo", "kind": "user" }], "lastLoggedInUser": { "host": "https://github.com", "login": "octo" } }\n');
    const c = await checkAccount("copilot:system", cfg);
    assert.deepEqual([c.state, c.identity], ["ok", "octo"]);
    fs.rmSync(path.join(home, "config.json"));
    process.env.GH_TOKEN = "ghp_not_a_real_token_000";
    const t = await checkAccount("copilot:system", cfg);
    assert.deepEqual([t.state, t.detail], ["ok", "signed in with the GH_TOKEN token"]);
    assert.ok(!JSON.stringify(t).includes("ghp_"), "the token is never reported");
  } finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
});

test("checks ask each tool for its status (free) and the provider for key usage", async () => {
  const sys = await checkAccount("claude:system", config);
  assert.deepEqual([sys.state, sys.identity], ["ok", "me@example.com"]);
  assert.match(sys.detail, /Claude subscription · max/);
  const alt = createAccount({ engine: "claude", label: "Alt claude" });
  assert.equal((await checkAccount(alt.id, config)).state, "signed_out");
  fs.writeFileSync(path.join(envFor(alt).CLAUDE_CONFIG_DIR, "signed-in"), "1"); // what a real sign-in leaves
  const now = await checkAccount(alt.id, config);
  assert.deepEqual([now.state, now.identity], ["ok", "work@example.com"]);
  assert.equal(listAccounts().find((a) => a.id === alt.id).check.state, "ok", "the result is kept for the cards");
  assert.equal((await checkAccount("codex:system", config)).state, "ok");
  const codexAlt = createAccount({ engine: "codex", label: "Codex alt" });
  assert.equal((await checkAccount(codexAlt.id, config)).state, "signed_out");
  const key = createAccount({ engine: "workmate", label: "Metered", apiKey: "sk-or-v1-METERED99999" });
  const fetchImpl = async (url, init) => {
    assert.match(url, /\/key$/);
    assert.equal(init.headers.authorization, "Bearer sk-or-v1-METERED99999");
    return new Response(JSON.stringify({ data: { label: "sk-or-v1-met…999", usage: 4.2, limit: 5 } }), { status: 200 });
  };
  const k = await checkAccount(key.id, config, { fetchImpl });
  assert.deepEqual([k.state, k.detail], ["ok", "$4.20 of $5.00 used"]);
  assert.deepEqual(k.usage, { used: 4.2, limit: 5 });
  const full = await checkAccount(key.id, config, { fetchImpl: async () => new Response(JSON.stringify({ data: { usage: 5, limit: 5 } })) });
  assert.equal(full.state, "limit");
  assert.equal((await checkAccount(key.id, config, { fetchImpl: async () => new Response("{}", { status: 401 }) })).state, "signed_out");
});

test("sign-in opens Terminal with the account's folder set, through AppleScript (no new executable)", async () => {
  const a = createAccount({ engine: "claude", label: "Sign me" });
  const cmd = signInCommand(a.id, config);
  assert.match(cmd, new RegExp(`export CLAUDE_CONFIG_DIR='${envFor(a).CLAUDE_CONFIG_DIR.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}';`));
  assert.match(cmd, /fake-claude\.cjs' auth login$/);
  assert.match(signInCommand("codex:system", config), /fake-codex\.cjs' login$/);
  assert.equal(signInCommand("workmate:settings", config), null);
  const calls = [];
  const r = await openSignIn(a.id, config, { runner: async (cmdName, args) => { calls.push([cmdName, args]); return { code: 0 }; } });
  if (process.platform === "darwin") {
    assert.equal(r.opened, true);
    assert.equal(calls[0][0], "osascript");
    assert.match(calls[0][1].at(-1), /^tell application "Terminal" to do script ".*auth login"$/);
  }
  await assert.rejects(openSignIn("workmate:settings", config), /API key/);
});

// WorkBuddy's CLI 2.165.0 has no working /login screen (its interactive mode exits at once, seen 2026-11-17), so the
// Terminal sign-in could never succeed. Sign-in asks the CLI's own web server for the vendor's login page instead.
test("WorkBuddy sign-in opens the vendor's login page from the CLI's own server, with the account's folder; nothing else is opened", async () => {
  const cfg = { ...config, workbuddyCli: path.join(FIX, "fake-codebuddy.cjs") };
  const { stopWorkbuddyLogin } = await import("../src/accounts.js");
  const a = createAccount({ engine: "workbuddy", label: "WB sign-in" });
  const calls = [];
  const lookupImpl = async () => [{ address: "43.169.32.91", family: 4 }]; // a country WorkBuddy serves
  const runner = async (cmdName, args) => { calls.push([cmdName, args]); return { code: 0 }; };
  try {
    const r = await openSignIn(a.id, cfg, { runner, lookupImpl });
    assert.deepEqual(r, { opened: true, browser: true });
    assert.equal(calls.length, 1, "no Terminal: one call, the browser");
    assert.equal(calls[0][0], "open");
    assert.match(calls[0][1][0], /^https:\/\/www\.workbuddy\.ai\/login\?/);
    const seen = JSON.parse(fs.readFileSync(path.join(os.tmpdir(), "fake-codebuddy-serve-home.json"), "utf8"));
    assert.equal(seen.home, envFor(a).CODEBUDDY_CONFIG_DIR, "the server runs with the account's own folder");
    // A page that is not the vendor's own https login page is never opened.
    for (const bad of ["http://www.workbuddy.ai/login", "https://evil.example/login", "https://workbuddy.ai.evil.example/x", "file:///etc/passwd"]) {
      process.env.FAKE_WB_LOGIN_URL = bad; calls.length = 0;
      await assert.rejects(openSignIn(a.id, cfg, { runner, lookupImpl }), /gave no WorkBuddy login page/);
      assert.equal(calls.length, 0, `${bad} was not opened`);
    }
  } finally { delete process.env.FAKE_WB_LOGIN_URL; stopWorkbuddyLogin(); }
});

// Seen 2026-11-17 from India: www.workbuddy.ai resolves to 0.0.0.1 (64:ff9b::1 over NAT64); a US address gets a real one.
test("WorkBuddy from a country it refuses: the check and the sign-in say so, never 'not signed in'", async () => {
  const cfg = { ...config, workbuddyCli: path.join(FIX, "fake-codebuddy.cjs") };
  const blocked = async () => [{ address: "0.0.0.1", family: 4 }, { address: "64:ff9b::1", family: 6 }];
  const real = async () => [{ address: "43.169.32.91", family: 4 }, { address: "64:ff9b::2ba9:205b", family: 6 }];
  const prev = process.env.FAKE_CODEBUDDY_SIGNED_OUT; process.env.FAKE_CODEBUDDY_SIGNED_OUT = "1";
  try {
    const c = await checkAccount("workbuddy:system", cfg, { lookupImpl: blocked });
    assert.equal(c.state, "blocked"); assert.match(c.detail, /0\.0\.0\.1/);
    assert.equal((await checkAccount("workbuddy:system", cfg, { lookupImpl: real })).state, "signed_out", "a real address is a plain sign-out");
    assert.equal((await checkAccount("workbuddy:system", cfg, { lookupImpl: async () => { throw new Error("ENOTFOUND"); } })).state, "signed_out", "cannot tell is not claimed");
    const calls = [];
    await assert.rejects(openSignIn("workbuddy:system", cfg, { lookupImpl: blocked, runner: async (...a) => { calls.push(a); return { code: 0 }; } }), /cannot be reached from this network/);
    assert.equal(calls.length, 0, "nothing opened");
  } finally { if (prev === undefined) delete process.env.FAKE_CODEBUDDY_SIGNED_OUT; else process.env.FAKE_CODEBUDDY_SIGNED_OUT = prev; }
});

test("the accounts API lists, creates, renames, makes default, checks and removes; secrets stay inside", async () => {
  const stub = await stubModel([{ content: "x" }]);
  const srv = await startServer({ workspace: dirs.workspace, config: { ...testConfig(stub.apiBase), claudeBin: config.claudeBin, codexBin: config.codexBin }, port: 0, scheduler: false, mcp: false, channels: false });
  const api = async (p, init = {}) => { const r = await fetch(new URL(p, srv.url), { ...init, headers: { "content-type": "application/json", "x-workmate-token": srv.token } }); return { status: r.status, body: await r.json() }; };
  try {
    const created = await api("/api/accounts", { method: "POST", body: JSON.stringify({ engine: "workmate", label: "API test", apiKey: "sk-or-v1-SECRETSECRET123" }) });
    assert.equal(created.status, 200);
    assert.ok(!JSON.stringify(created.body).includes("SECRETSECRET"));
    assert.equal((await api(`/api/accounts/${created.body.id}`, { method: "PATCH", body: JSON.stringify({ label: "Renamed", makeDefault: true }) })).body.default, true);
    const st = await api("/api/state");
    assert.ok(st.body.accounts.some((a) => a.id === created.body.id && a.label === "Renamed"));
    assert.ok(!JSON.stringify(st.body).includes("SECRETSECRET"));
    assert.equal((await api("/api/accounts/claude:system/check", { method: "POST" })).body.state, "ok");
    const s = (await api("/api/sessions", { method: "POST" })).body;
    assert.equal((await api(`/api/sessions/${s.id}`, { method: "PATCH", body: JSON.stringify({ engine: "claude", account: "claude:system" }) })).body.account, "claude:system");
    assert.equal((await api(`/api/sessions/${s.id}`, { method: "PATCH", body: JSON.stringify({ account: "../../etc" }) })).status, 400);
    assert.equal((await api(`/api/accounts/${created.body.id}`, { method: "DELETE" })).body.ok, true);
    assert.equal((await api("/api/accounts/claude:system", { method: "DELETE" })).status, 400);
  } finally { await srv.close(); await stub.close(); }
});

test("an OpenCode Zen key account: its own model (no Settings backups), checked through the provider's model list", async () => {
  const { createAccount, configFor, checkAccount, PROVIDERS } = await import("../src/accounts.js");
  const zen = PROVIDERS.find((p) => p.id === "opencode-zen");
  assert.equal(zen.apiBase, "https://opencode.ai/zen/v1");
  const a = createAccount({ engine: "workmate", label: "Zen", apiKey: "zen-test-key-123456", apiBase: zen.apiBase, model: "big-pickle" });
  const cfg = configFor(a, { model: "nvidia/x:free", fallbackModels: "openrouter/free", apiBase: "https://openrouter.ai/api/v1" });
  assert.deepEqual([cfg.apiBase, cfg.model, cfg.fallbackModels, cfg.apiKey], [zen.apiBase, "big-pickle", "", "zen-test-key-123456"]);
  assert.throws(() => createAccount({ engine: "workmate", label: "Bad", apiKey: "k-123456789012", model: "has space" }), /model must be a model id/);
  const models = { data: [{ id: "big-pickle", api: { "chat-completions": {} }, limit: { context: 200000 } }, { id: "only-responses", api: { responses: {} } }] };
  const fetchImpl = async (url) => (url.endsWith("/key") ? { ok: false, status: 404 } : { ok: true, status: 200, json: async () => models });
  assert.match((await checkAccount(a.id, {}, { fetchImpl })).detail, /2 models offered; big-pickle is one of them/);
  const b = createAccount({ engine: "workmate", label: "Zen2", apiKey: "zen-test-key-123456", apiBase: zen.apiBase, model: "only-responses" });
  const cb = await checkAccount(b.id, {}, { fetchImpl });
  assert.deepEqual([cb.state, /not chat completions/.test(cb.detail)], ["error", true]);
  const c = createAccount({ engine: "workmate", label: "Zen3", apiKey: "zen-test-key-123456", apiBase: zen.apiBase, model: "nope" });
  assert.match((await checkAccount(c.id, {}, { fetchImpl })).detail, /nope is not in this provider's list/);
  const denied = await checkAccount(a.id, {}, { fetchImpl: async (url) => (url.endsWith("/key") ? { ok: false, status: 404 } : { ok: false, status: 401 }) });
  assert.equal(denied.state, "signed_out");
  const { learnModelWindows, contextBudget, forgetModelWindows } = await import("../src/context.js");
  await learnModelWindows(cfg, { fetchImpl: async () => ({ ok: true, json: async () => models }) });
  assert.ok(contextBudget(cfg) > 400000 && contextBudget(cfg) < 500000, "Zen's limit.context sets the budget");
  forgetModelWindows();
});

test("a task can be switched to every engine (OpenCode was refused), and a refused switch changes nothing", async () => {
  const { ENGINES } = await import("../src/engines.js");
  const { SESSION_ENGINES, applyMeta } = await import("../src/sessions.js");
  assert.deepEqual([...SESSION_ENGINES].sort(), ["workmate", ...Object.keys(ENGINES)].sort(), "every engine can be chosen for a task");
  const s = { engine: "antigravity", account: "antigravity:system", engineSession: { id: "x" } };
  applyMeta(s, { engine: "opencode", account: "opencode:system" });
  assert.deepEqual([s.engine, s.account, s.engineSession], ["opencode", "opencode:system", undefined]);
  assert.throws(() => applyMeta(s, { engine: "nope", account: "claude:system" }), /engine must be one of/);
  assert.deepEqual([s.engine, s.account], ["opencode", "opencode:system"], "neither changed");
});
