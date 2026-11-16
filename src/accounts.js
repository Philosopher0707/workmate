// Accounts: which sign-in an engine runs with. Each engine has "This Mac's login" (the tool's own home, as
// installed) and any number of separate sign-ins kept apart by the engine's config-folder variable, the way
// OpenMausBot keeps engine homes apart. WorkMate's own engine uses API key accounts. WorkMate never reads the
// tools' credentials: it points them at a folder, asks them for their status, and opens Terminal for sign-in.
// Design: knowledge/accounts-design.md.
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { registerSecret } from "./redact.js";
import path from "node:path";
import { userDir, readJsonFile, writeJsonFile } from "./config.js";
import { ENGINES, resolveCommand, childEnv } from "./engines.js";

// OpenAI-compatible providers a WorkMate key account can point at (the page offers them; any other base URL works too).
// OpenCode Zen (2026-11-16): GET /models lists 87 models with limit.context; chat models answer at /chat/completions.
export const PROVIDERS = [
  { id: "openrouter", label: "OpenRouter", apiBase: "https://openrouter.ai/api/v1" },
  { id: "opencode-zen", label: "OpenCode Zen", apiBase: "https://opencode.ai/zen/v1" },
];
const MODEL_RE = /^[A-Za-z0-9._:\/@#+-]{1,120}$/;

export const ACCOUNT_ENGINES = ["workmate", "claude", "codex", "workbuddy", "antigravity", "copilot", "opencode"];
// The variable that moves each tool's sign-in (and its other state) to another folder.
export const HOME_VAR = { claude: "CLAUDE_CONFIG_DIR", codex: "CODEX_HOME", workbuddy: "CODEBUDDY_CONFIG_DIR", antigravity: "GEMINI_HOME" };
const COLORS = ["#2f6fde", "#1f8a4c", "#b9770e", "#8e44ad", "#c0392b", "#16a085", "#d35400"];

const file = () => path.join(userDir(), "accounts.json");
const base = () => path.join(userDir(), "accounts");
const load = () => readJsonFile(file(), { accounts: [], defaults: {}, checks: {} });
const save = (d) => writeJsonFile(file(), d, { secret: true });

/** The built-in account of an engine: the Settings key for WorkMate, the installed login for the others. */
const builtIn = (engine) => (engine === "workmate"
  ? { id: "workmate:settings", engine, label: "Settings key", kind: "settings", builtIn: true, color: "#6b6b66" }
  : { id: `${engine}:system`, engine, label: "This Mac's login", kind: "system", builtIn: true, color: "#6b6b66" });

/** Every account (built-in first), each with its last check and whether it is its engine's default. */
export function listAccounts() {
  const d = load();
  const all = [...ACCOUNT_ENGINES.map(builtIn), ...d.accounts];
  return all.map((a) => ({ ...a, default: defaultAccountId(a.engine, d) === a.id, check: (a.builtIn ? d.checks?.[a.id] : a.check) || null }));
}

export function getAccount(id) {
  if (!id) return null;
  return listAccounts().find((a) => a.id === id) || null;
}

function defaultAccountId(engine, d = load()) {
  const id = d.defaults?.[engine];
  return id && (id === builtIn(engine).id || d.accounts.some((a) => a.id === id)) ? id : builtIn(engine).id;
}

/** The account a task on `engine` uses when it names none (or names one that no longer exists). */
export function accountFor(engine, id) {
  const a = id && getAccount(id);
  return a && a.engine === engine ? a : getAccount(defaultAccountId(engine));
}

const keyFile = (id) => path.join(base(), id, "key");

/** Tell the scrubber every extra API key on disk, so a copy that reaches a task's history is masked. */
export function registerAccountKeys() {
  try { for (const id of fs.readdirSync(base())) { try { registerSecret(fs.readFileSync(keyFile(id), "utf8")); } catch { /* no key file */ } } } catch { /* no accounts yet */ }
}
const homeDir = (id) => path.join(base(), id, "home");

/** Add an account: a separate sign-in folder for a tool, or an API key for WorkMate. */
export function createAccount({ engine, label, apiKey, apiBase, model } = {}) {
  if (!ACCOUNT_ENGINES.includes(engine)) throw new Error(`unknown engine: ${engine}`);
  if (engine === "copilot") throw new Error("GitHub Copilot signs in through GitHub CLI (gh auth login / copilot login) for this Mac's user; a separate sign-in folder is not supported");
  if (engine === "opencode") throw new Error("OpenCode keeps one set of sign-ins per Mac user (opencode auth login adds providers to it); a separate sign-in folder is not supported");
  const name = String(label || "").replace(/\s+/g, " ").trim();
  if (!name || name.length > 40) throw new Error("label must be 1-40 characters");
  const d = load();
  const id = `${engine}-${crypto.randomBytes(3).toString("hex")}`;
  const a = { id, engine, label: name, kind: engine === "workmate" ? "key" : "home", color: COLORS[d.accounts.length % COLORS.length], createdAt: new Date().toISOString() };
  fs.mkdirSync(path.join(base(), id), { recursive: true, mode: 0o700 });
  if (a.kind === "key") {
    if (!apiKey || /[\s]/.test(String(apiKey).trim())) throw new Error("an API key is required (one line, no spaces)");
    fs.writeFileSync(keyFile(id), String(apiKey).trim(), { mode: 0o600 }); registerSecret(apiKey);
    if (apiBase) { if (!/^https?:\/\//.test(apiBase)) throw new Error("apiBase must be an http(s) URL"); a.apiBase = apiBase; }
    if (model) { if (!MODEL_RE.test(String(model))) throw new Error("model must be a model id, e.g. big-pickle"); a.model = String(model); }
    a.keyHint = hint(apiKey);
  } else fs.mkdirSync(homeDir(id), { recursive: true, mode: 0o700 });
  d.accounts.push(a);
  save(d);
  return getAccount(id);
}

const hint = (k) => { const s = String(k).trim(); return s.length > 12 ? `${s.slice(0, 8)}…${s.slice(-3)}` : "••••"; };

/** Rename, make default, or replace a WorkMate key. */
export function updateAccount(id, { label, makeDefault, apiKey, apiBase, model } = {}) {
  const d = load();
  const a = d.accounts.find((x) => x.id === id);
  const bi = ACCOUNT_ENGINES.map(builtIn).find((x) => x.id === id);
  if (!a && !bi) throw new Error("no such account");
  if (label !== undefined) {
    if (!a) throw new Error("the built-in account cannot be renamed");
    const name = String(label).replace(/\s+/g, " ").trim();
    if (!name || name.length > 40) throw new Error("label must be 1-40 characters");
    a.label = name;
  }
  if (apiKey !== undefined) {
    if (!a || a.kind !== "key") throw new Error("only key accounts take a key");
    if (!String(apiKey).trim() || /\s/.test(String(apiKey).trim())) throw new Error("an API key is required (one line, no spaces)");
    fs.writeFileSync(keyFile(id), String(apiKey).trim(), { mode: 0o600 }); registerSecret(apiKey);
    a.keyHint = hint(apiKey);
    delete a.check;
  }
  if (apiBase !== undefined && a?.kind === "key") a.apiBase = apiBase || undefined;
  if (model !== undefined && a?.kind === "key") {
    if (model && !MODEL_RE.test(String(model))) throw new Error("model must be a model id, e.g. big-pickle");
    a.model = model ? String(model) : undefined;
  }
  if (makeDefault) d.defaults = { ...(d.defaults || {}), [(a || bi).engine]: id };
  save(d);
  return getAccount(id);
}

/** Remove an account. A separate sign-in's folder is deleted, which signs it out. */
export function removeAccount(id) {
  const d = load();
  const a = d.accounts.find((x) => x.id === id);
  if (!a) throw new Error(id.endsWith(":system") || id.endsWith(":settings") ? "the built-in account cannot be removed" : "no such account");
  d.accounts = d.accounts.filter((x) => x.id !== id);
  for (const [e, v] of Object.entries(d.defaults || {})) if (v === id) delete d.defaults[e];
  save(d);
  fs.rmSync(path.join(base(), id), { recursive: true, force: true });
  return true;
}

/** Environment overrides that make a tool use this account's folder ({} for This Mac's login). */
export function envFor(account) {
  if (!account || account.kind !== "home") return {};
  const v = HOME_VAR[account.engine];
  return v ? { [v]: homeDir(account.id) } : {};
}

/** The model configuration for a WorkMate key account (the Settings key account changes nothing). */
export function configFor(account, config) {
  if (!account || account.kind !== "key") return config;
  let key = "";
  try { key = fs.readFileSync(keyFile(account.id), "utf8").trim(); } catch { /* removed meanwhile */ }
  // An account with its own model uses that model alone: the backups in Settings name another provider's models.
  return { ...config, apiKey: key, apiBase: account.apiBase || config.apiBase, ...(account.model ? { model: account.model, fallbackModels: "" } : {}) };
}

// A provider without OpenRouter's key endpoint (OpenCode Zen and other OpenAI-compatible ones): its model list says
// whether it is reachable and whether the account's model is served over chat completions (what WorkMate speaks).
async function checkByModels(cfg, a, fetchImpl, keyStatus) {
  const r = await fetchImpl(`${cfg.apiBase.replace(/\/$/, "")}/models`, { headers: { authorization: `Bearer ${cfg.apiKey}` }, signal: AbortSignal.timeout(15000) });
  if (r.status === 401 || r.status === 403) return { state: "signed_out", detail: "the provider rejected this key" };
  if (!r.ok) return { state: "unknown", detail: `this provider has no key-info endpoint (HTTP ${keyStatus}); the key is used as set` };
  const list = ((await r.json())?.data || []).filter((m) => typeof m?.id === "string");
  const m = a.model ? list.find((x) => x.id === a.model) : null;
  if (a.model && !m) return { state: "error", detail: `${a.model} is not in this provider's list (${list.length} models); pick one it offers` };
  if (m?.api && typeof m.api === "object" && !m.api["chat-completions"]) return { state: "error", detail: `${a.model} is served only as ${Object.keys(m.api).join(", ")}, not chat completions, which WorkMate uses; pick another model` };
  return { state: "unknown", detail: `${list.length} models offered${m ? `; ${a.model} is one of them` : ""}. The provider does not report the key's balance; a task will tell` };
}

function recordCheck(id, check) {
  const d = load();
  const a = d.accounts.find((x) => x.id === id);
  if (a) a.check = check; else d.checks = { ...(d.checks || {}), [id]: check };
  save(d);
  return check;
}

const run = (cmd, args, env, timeout = 30000) => new Promise((resolve) => {
  execFile(cmd, args, { timeout, env, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => resolve({ code: err ? (err.code ?? (err.signal === "SIGKILL" ? 137 : 1)) : 0, signal: err?.signal, out: String(stdout || ""), err: String(stderr || "") }));
});

/**
 * Ask an account's tool whether it is signed in (free where the tool has a status command). Saves and returns
 * { state, detail, identity?, usage?, at }. state: ok | signed_out | limit | blocked | error | unknown.
 */
export async function checkAccount(id, config = {}, { fetchImpl = fetch } = {}) {
  const a = getAccount(id);
  if (!a) throw new Error("no such account");
  const at = new Date().toISOString();
  const done = (c) => recordCheck(id, { ...c, at });
  if (a.engine === "workmate") {
    const cfg = configFor(a, config);
    if (!cfg.apiKey) return done({ state: "signed_out", detail: "no API key set" });
    try {
      const r = await fetchImpl(`${cfg.apiBase.replace(/\/$/, "")}/key`, { headers: { authorization: `Bearer ${cfg.apiKey}` }, signal: AbortSignal.timeout(15000) });
      if (r.status === 401 || r.status === 403) return done({ state: "signed_out", detail: "the provider rejected this key" });
      if (!r.ok) return done(await checkByModels(cfg, a, fetchImpl, r.status));
      const k = (await r.json()).data || {};
      const used = Number(k.usage) || 0, limit = k.limit == null ? null : Number(k.limit);
      const full = limit != null && used >= limit;
      return done({ state: full ? "limit" : "ok", detail: limit != null ? `$${used.toFixed(2)} of $${limit.toFixed(2)} used` : `$${used.toFixed(2)} used, no limit`, identity: k.label || a.keyHint, usage: { used, limit } });
    } catch (err) { return done({ state: "error", detail: `could not reach the provider (${err.cause?.code || err.name})` }); }
  }
  const cmd = resolveCommand(a.engine, config);
  if (!cmd) return done({ state: "error", detail: `${ENGINES[a.engine]?.label || a.engine} is not installed` });
  const env = { ...childEnv(), ...cmd.env, ...envFor(a) };
  const call = (args, timeout) => run(cmd.cmd, [...cmd.prefix, ...args], env, timeout);
  if (a.engine === "claude") {
    const r = await call(["auth", "status", "--json"]);
    if (r.code === 137) return done({ state: "blocked", detail: "macOS refused to start claude" });
    try {
      const s = JSON.parse(r.out);
      if (!s.loggedIn) return done({ state: "signed_out", detail: "not signed in" });
      return done({ state: "ok", detail: [s.authMethod === "claude.ai" ? "Claude subscription" : s.authMethod, s.subscriptionType].filter(Boolean).join(" · "), identity: s.email || s.orgName || null });
    } catch { return done({ state: "error", detail: (r.err || r.out).trim().slice(0, 200) || "no answer from claude auth status" }); }
  }
  if (a.engine === "codex") {
    const r = await call(["login", "status"]);
    const t = `${r.out}\n${r.err}`.trim();
    if (r.code === 137) return done({ state: "blocked", detail: "macOS refused to start codex" });
    if (/not logged in/i.test(t)) return done({ state: "signed_out", detail: "not signed in" });
    if (/logged in/i.test(t)) return done({ state: "ok", detail: t.split("\n").find((l) => /logged in/i.test(l)).trim() });
    return done({ state: "error", detail: t.slice(0, 200) || "no answer from codex login status" });
  }
  if (a.engine === "workbuddy") {
    // No status command: one tiny headless turn answers "Authentication required" when signed out.
    const r = await call(["-p", "--output-format", "stream-json", "--permission-mode", "plan", "Reply with exactly: OK"], 90000);
    if (r.code === 137) return done({ state: "blocked", detail: "macOS refused to start the CodeBuddy CLI" });
    if (/Authentication required|\/login/i.test(r.out)) return done({ state: "signed_out", detail: "not signed in" });
    if (/"subtype":"success"/.test(r.out)) return done({ state: "ok", detail: "signed in (a one-line test turn answered)" });
    return done({ state: "error", detail: (r.err || r.out).trim().split("\n").slice(-1)[0]?.slice(0, 200) || "no answer" });
  }
  if (a.engine === "copilot") {
    // Copilot's own record (copilot help environment, 1.0.112): a token variable wins, else the accounts `copilot login`
    // stored in $COPILOT_HOME/config.json (default ~/.copilot). Read without a model call; never the token itself.
    const v = await call(["--version"], 20000);
    if (v.code === 137 || v.signal === "SIGKILL") return done({ state: "blocked", detail: "macOS refused to start the Copilot CLI (security policy); a restart usually clears it" });
    const tokenVar = ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"].find((k) => env[k]);
    if (tokenVar) return done({ state: "ok", detail: `signed in with the ${tokenVar} token` });
    const users = copilotUsers(env);
    if (users.length) return done({ state: "ok", detail: "signed in with copilot login", identity: users.join(", ") });
    const gh = await run(config.ghBin || "gh", ["auth", "status"], env, 20000);
    const who = `${gh.out}\n${gh.err}`.match(/Logged in to \S+ account (\S+)/)?.[1];
    return done(who ? { state: "unknown", detail: `GitHub CLI is signed in as ${who}, but Copilot has no sign-in of its own; if a task fails, press Sign in` } : { state: "signed_out", detail: "not signed in (copilot login)" });
  }
  if (a.engine === "opencode") {
    // `opencode auth list` names the signed-in providers (never their keys); no model call.
    const r = await call(["auth", "list"]);
    if (r.code === 137 || r.signal === "SIGKILL") return done({ state: "blocked", detail: "macOS refused to start opencode (security policy); a restart usually clears it" });
    const providers = [...new Set(String(r.out).split("\n").map((l) => l.trim().split(/\s{2,}/)[0]).filter((x) => x && !/^(credentials|providers|environment)/i.test(x) && /^[A-Za-z]/.test(x)))];
    return done(providers.length ? { state: "ok", detail: `signed in to ${providers.join(", ")}` } : { state: "signed_out", detail: "no providers signed in (opencode auth login)" });
  }
  if (a.engine === "antigravity") {
    // `agy models` lists the account's models and answers "Please sign in" when signed out (agy 1.5.9); no model call.
    const r = await call(["models"], 45000);
    const t = `${r.out}\n${r.err}`;
    if (r.code === 137 || r.signal === "SIGKILL") return done({ state: "blocked", detail: "macOS refused to start agy (security policy); a restart usually clears it" });
    if (/sign in/i.test(t) && r.code !== 0) return done({ state: "signed_out", detail: "not signed in" });
    const models = t.split("\n").filter((l) => /^\S+\t/.test(l)).length;
    if (r.code === 0 && models) return done({ state: "ok", detail: `signed in · ${models} models available` });
    return done({ state: "error", detail: t.trim().split("\n").slice(-1)[0]?.slice(0, 200) || "no answer from agy models" });
  }
  return done({ state: "unknown", detail: "" });
}

/** The logins Copilot keeps in its config (JSON with comment lines); names only. */
function copilotUsers(env) {
  try {
    const dir = env.COPILOT_HOME || path.join(env.HOME || process.env.HOME || "", ".copilot");
    const text = fs.readFileSync(path.join(dir, "config.json"), "utf8").split("\n").filter((l) => !/^\s*\/\//.test(l)).join("\n");
    const c = JSON.parse(text);
    return (Array.isArray(c.loggedInUsers) ? c.loggedInUsers : []).map((u) => String(u?.login || "")).filter(Boolean);
  } catch { return []; }
}

const sq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/** The shell command that signs this account in, with its folder set. Null for WorkMate key accounts. */
export function signInCommand(id, config = {}) {
  const a = getAccount(id);
  if (!a || a.engine === "workmate") return null;
  const cmd = resolveCommand(a.engine, config);
  if (!cmd) return null;
  const exe = [cmd.cmd, ...cmd.prefix].map(sq).join(" ");
  const env = Object.entries({ ...cmd.env, ...envFor(a) }).map(([k, v]) => `export ${k}=${sq(v)};`).join(" ");
  const say = (t) => `echo ${sq(`WorkMate: ${t}`)};`;
  const step = { claude: `${exe} auth login`, codex: `${exe} login`, workbuddy: `${say("type /login, sign in, then /exit")} ${exe}`, antigravity: `${say("sign in when asked, then quit")} ${exe}`, copilot: `${exe} login`, opencode: `${exe} auth login` }[a.engine];
  return `${env ? `${env} ` : ""}${say(`signing in "${a.label}" for ${ENGINES[a.engine].label}`)} ${step}`;
}

/** Open Terminal running the sign-in command (AppleScript `do script`: no new executable file is made). */
export async function openSignIn(id, config = {}, { osascript = "osascript", runner = run } = {}) {
  const command = signInCommand(id, config);
  if (!command) throw new Error("this account signs in with an API key, not in Terminal");
  if (process.platform !== "darwin") return { opened: false, command };
  // Tests and UI checks must not open Terminal on the developer's screen.
  if (process.env.WORKMATE_SIGNIN_DRYRUN === "1") return { opened: false, dryRun: true, command };
  const as = command.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const r = await runner(osascript, ["-e", 'tell application "Terminal" to activate', "-e", `tell application "Terminal" to do script "${as}"`], process.env, 15000);
  return { opened: r.code === 0, command, ...(r.code ? { error: (r.err || "").trim().slice(0, 200) } : {}) };
}
