// Configuration: one place decides where data lives and which model is used.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DATA_FOLDER = ".workmate";

/** User-level data folder (~/.workmate), overridable for tests with WORKMATE_HOME. */
export function userDir() {
  return process.env.WORKMATE_HOME || path.join(os.homedir(), DATA_FOLDER);
}

/**
 * Make the data folder private to this user. It holds conversations, the browser profile (cookies), file
 * checkpoints and keys; a 0755 folder let any other account on the Mac read them. Mode 0700 on the folder
 * blocks traversal, so it protects everything beneath it, including files written earlier with 0644.
 */
export function ensurePrivateHome() {
  const d = userDir();
  fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  try { if ((fs.statSync(d).mode & 0o077) !== 0) fs.chmodSync(d, 0o700); } catch { /* not ours to change: leave it */ }
  return d;
}

/** Project-level data folder ({workspace}/.workmate). */
export function projectDir(workspace) {
  return path.join(workspace, DATA_FOLDER);
}

export const envFile = () => path.join(userDir(), ".env");

/** Parse a dotenv-style file into an object. Values are never logged. */
export function parseEnvFile(file) {
  const out = {};
  if (!file || !fs.existsSync(file)) return out;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

/** Write a JSON file atomically, private to the user when it may hold secrets. */
export function writeJsonFile(file, value, { secret = false } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 1), { mode: secret ? 0o600 : 0o644 });
  fs.renameSync(tmp, file);
}

export function readJsonFile(file, fallback) {
  if (!fs.existsSync(file)) return fallback;
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

// Settings the UI may change, mapped to their environment names.
export const SETTING_KEYS = {
  apiKey: "WORKMATE_API_KEY",
  apiBase: "WORKMATE_API_BASE",
  model: "WORKMATE_MODEL",
  imageModel: "WORKMATE_IMAGE_MODEL",
  maxTokens: "WORKMATE_MAX_TOKENS",
  maxTurns: "WORKMATE_MAX_TURNS",
  language: "WORKMATE_LANGUAGE",
  outputStyle: "WORKMATE_OUTPUT_STYLE",
  bashSandbox: "WORKMATE_BASH_SANDBOX",
  tavilyKey: "TAVILY_API_KEY",
  braveKey: "BRAVE_API_KEY",
  searchProvider: "WORKMATE_SEARCH_PROVIDER",
  subagentParallel: "WORKMATE_SUBAGENT_PARALLEL",
  localOrigins: "WORKMATE_LOCAL_ORIGINS",
  fallbackModels: "WORKMATE_FALLBACK_MODELS",
  briefTime: "WORKMATE_BRIEF_TIME",
  engineApproval: "WORKMATE_ENGINE_APPROVAL",
  approvalMode: "WORKMATE_APPROVAL_MODE",
  spendTaskUsd: "WORKMATE_SPEND_TASK_USD",
  spendDayUsd: "WORKMATE_SPEND_DAY_USD",
  claudeBin: "WORKMATE_CLAUDE_BIN",
  codexBin: "WORKMATE_CODEX_BIN",
  claudeModel: "WORKMATE_CLAUDE_MODEL",
  codexModel: "WORKMATE_CODEX_MODEL",
  copilotBin: "WORKMATE_COPILOT_BIN",
  copilotModel: "WORKMATE_COPILOT_MODEL",
  antigravityBin: "WORKMATE_ANTIGRAVITY_BIN",
  antigravityModel: "WORKMATE_ANTIGRAVITY_MODEL",
  antigravityEffort: "WORKMATE_ANTIGRAVITY_EFFORT",
  opencodeEffort: "WORKMATE_OPENCODE_EFFORT",
  opencodeModel: "WORKMATE_OPENCODE_MODEL",
  opencodeBin: "WORKMATE_OPENCODE_BIN",
  workbuddyCli: "WORKMATE_WORKBUDDY_CLI",
  workbuddyModel: "WORKMATE_WORKBUDDY_MODEL",
};
export const SECRET_SETTINGS = new Set(["apiKey", "tavilyKey", "braveKey"]);
export const MODEL_ID = /^[\w.-]+\/[\w.:-]*[A-Za-z0-9]$/;

/**
 * Resolve the model configuration. Precedence: explicit overrides, then process
 * environment, then ~/.workmate/.env, then defaults.
 */
export function loadConfig(overrides = {}) {
  const fileEnv = parseEnvFile(envFile());
  const get = (k) => overrides[k] ?? process.env[k] ?? fileEnv[k];
  return {
    apiBase: get("WORKMATE_API_BASE") || "https://openrouter.ai/api/v1",
    apiKey: get("WORKMATE_API_KEY") || get("OPENROUTER_API_KEY") || "",
    model: get("WORKMATE_MODEL") || "openai/gpt-4o-mini",
    imageModel: get("WORKMATE_IMAGE_MODEL") || "google/gemini-2.5-flash-image",
    // 4096 cut real file writes off mid-JSON; 16k fits most single files and is still bounded.
    maxTokens: Number(get("WORKMATE_MAX_TOKENS") || 16384),
    maxTurns: Number(get("WORKMATE_MAX_TURNS") || 25),
    language: get("WORKMATE_LANGUAGE") || "the same language the user writes in",
    tavilyKey: get("TAVILY_API_KEY") || "",
    braveKey: get("BRAVE_API_KEY") || "",
    searchUrl: get("WORKMATE_SEARCH_URL") || "https://html.duckduckgo.com/html/",
    // auto: Tavily or Brave when a key is set, else DuckDuckGo. openrouter: OpenRouter's paid web search.
    searchProvider: get("WORKMATE_SEARCH_PROVIDER") || "auto",
    subagentParallel: Number(get("WORKMATE_SUBAGENT_PARALLEL") || 3),
    // Characters of history sent per request (older tool output is elided beyond it).
    contextChars: Number(get("WORKMATE_CONTEXT_CHARS")) || undefined, // a ceiling; otherwise the model's window decides (context.js)
    // Answer style for every task unless /style changes it: default, concise, proactive, explanatory, learning.
    outputStyle: get("WORKMATE_OUTPUT_STYLE") || "default",
    // on (default): bash and background jobs run in an OS sandbox (macOS). off: plain bash.
    bashSandbox: get("WORKMATE_BASH_SANDBOX") === "off" ? "off" : "on",
    // Local addresses (host:port on this computer) web_fetch and browser_navigate may open without asking.
    localOrigins: get("WORKMATE_LOCAL_ORIGINS") || "",
    // Backup models, tried in order when the main one is retired, rate-limited or failing.
    fallbackModels: get("WORKMATE_FALLBACK_MODELS") || "",
    // Local time of the daily morning brief ("08:30"); empty means no brief.
    briefTime: get("WORKMATE_BRIEF_TIME") || "",
    // Coding-agent engines (Claude Code, Codex): what they may do in Agent mode ("edits": edit files in the
    // workspace; "full": everything, no prompts), where their programs are, which model each uses.
    engineApproval: get("WORKMATE_ENGINE_APPROVAL") || "edits",
    // One permission setting for WorkMate and engines. The old engine-only "full" carries over as Auto-approve.
    approvalMode: get("WORKMATE_APPROVAL_MODE") || (get("WORKMATE_ENGINE_APPROVAL") === "full" ? "auto" : "ask"),
    // Spend limits in dollars (src/run.js): per task (asks to continue, or stops an automation) and per day (automations
    // wait until tomorrow). Empty: the defaults ($2, $5); 0: off.
    spendTaskUsd: get("WORKMATE_SPEND_TASK_USD") ?? "",
    spendDayUsd: get("WORKMATE_SPEND_DAY_USD") ?? "",
    claudeBin: get("WORKMATE_CLAUDE_BIN") || "",
    codexBin: get("WORKMATE_CODEX_BIN") || "",
    claudeModel: get("WORKMATE_CLAUDE_MODEL") || "",
    codexModel: get("WORKMATE_CODEX_MODEL") || "",
    copilotBin: get("WORKMATE_COPILOT_BIN") || "",
    copilotModel: get("WORKMATE_COPILOT_MODEL") || "",
    antigravityBin: get("WORKMATE_ANTIGRAVITY_BIN") || "",
    antigravityModel: get("WORKMATE_ANTIGRAVITY_MODEL") || "",
    // Reasoning effort every task uses unless it picks its own (empty: the engine's default, which an update can change:
    // Antigravity 1.5.21 moved its default from medium to high, 2026-12-01).
    antigravityEffort: get("WORKMATE_ANTIGRAVITY_EFFORT") || "",
    opencodeEffort: get("WORKMATE_OPENCODE_EFFORT") || "",
    // OpenCode: provider/model as OpenCode names it (e.g. opencode/big-pickle); empty = OpenCode's own default.
    opencodeModel: get("WORKMATE_OPENCODE_MODEL") || "",
    opencodeBin: get("WORKMATE_OPENCODE_BIN") || "",
    workbuddyCli: get("WORKMATE_WORKBUDDY_CLI") || "",
    workbuddyModel: get("WORKMATE_WORKBUDDY_MODEL") || "",
  };
}

/** Validate and persist settings to ~/.workmate/.env (mode 600), then return the new config. */
export function saveSettings(changes) {
  const current = parseEnvFile(envFile());
  for (const [k, v] of Object.entries(changes)) {
    const env = SETTING_KEYS[k];
    if (!env) throw new Error(`unknown setting: ${k}`);
    if (v === undefined) continue;
    const s = String(v).trim();
    if (/[\r\n]/.test(s)) throw new Error(`${k} must be a single line`);
    if (k === "searchProvider" && s && !["auto", "tavily", "brave", "duckduckgo", "openrouter"].includes(s)) throw new Error("searchProvider must be auto, tavily, brave, duckduckgo or openrouter");
    if (k === "subagentParallel" && s && !(Number.isInteger(Number(s)) && Number(s) >= 1 && Number(s) <= 8)) throw new Error("subagentParallel must be 1-8");
    if ((k === "maxTokens" || k === "maxTurns") && s && !(Number.isInteger(Number(s)) && Number(s) > 0 && Number(s) <= 1_000_000)) throw new Error(`${k} must be a positive integer`);
    if (k === "apiBase" && s && !/^https?:\/\//.test(s)) throw new Error("apiBase must be an http(s) URL");
    // Model ids: provider/name[:variant], ending in a letter or digit. A stray "." once sent every request to a
    // paid model variant (HTTP 402) while the free model was meant.
    if (["model", "imageModel"].includes(k) && s && !MODEL_ID.test(s)) throw new Error(`${k} must be a model id like provider/model or provider/model:free (no spaces or trailing punctuation)`);
    if (k === "engineApproval" && s && !["edits", "full"].includes(s)) throw new Error("engineApproval must be edits or full");
    if (/Effort$/.test(k) && s && !["none", "minimal", "low", "medium", "high", "xhigh", "max"].includes(s)) throw new Error(`${k} must be one of none, minimal, low, medium, high, xhigh, max`);
    if (k === "approvalMode" && s && !["ask", "auto_edit", "auto"].includes(s)) throw new Error("approvalMode must be ask, auto_edit or auto");
    if ((k === "claudeBin" || k === "codexBin" || k === "antigravityBin" || k === "copilotBin" || k === "workbuddyCli") && s && !s.startsWith("/")) throw new Error(`${k} must be an absolute path`);
    if (k === "briefTime" && s && !/^([01]?\d|2[0-3]):[0-5]\d$/.test(s)) throw new Error("briefTime must be HH:MM (24-hour), or empty for none");
    if (k === "fallbackModels" && s && !s.split(/[\s,]+/).filter(Boolean).every((m) => MODEL_ID.test(m))) throw new Error("fallbackModels must be model ids like provider/model, separated by commas");
    if (k === "bashSandbox" && s && !["on", "off"].includes(s)) throw new Error("bashSandbox must be on or off");
    if (k === "outputStyle" && s && !["default", "concise", "proactive", "explanatory", "learning"].includes(s)) throw new Error("outputStyle must be default, concise, proactive, explanatory or learning");
    if (k === "localOrigins" && s && !s.split(/[\s,]+/).filter(Boolean).every((o) => /^(https?:\/\/)?(localhost|127\.0\.0\.1|\[::1\]):\d{1,5}$/.test(o))) throw new Error("localOrigins must be local host:port entries, e.g. localhost:3000, localhost:3001");
    if (s) current[env] = s; else delete current[env];
  }
  fs.mkdirSync(userDir(), { recursive: true });
  const tmp = `${envFile()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, Object.entries(current).map(([k, v]) => `${k}=${v}`).join("\n") + "\n", { mode: 0o600 });
  fs.renameSync(tmp, envFile());
  return loadConfig();
}

/** Settings as the UI may see them: secrets reduced to whether they are set. */
export function publicSettings(config) {
  const out = {};
  for (const k of Object.keys(SETTING_KEYS)) {
    out[k] = SECRET_SETTINGS.has(k) ? Boolean(config[k]) : config[k];
  }
  return out;
}

// The desktop app starts with a minimal PATH; these are where programs (engine CLIs, MCP servers) are usually installed.
const EXTRA_PATH = ["/opt/homebrew/bin", "/usr/local/bin", `${os.homedir()}/.local/bin`, `${os.homedir()}/.npm-global/bin`, `${os.homedir()}/.bun/bin`, `${os.homedir()}/.claude/local`, `${os.homedir()}/.volta/bin`, "/usr/bin", "/bin"];
/** PATH for programs WorkMate starts: the app's own plus the usual install folders. */
export const childPath = () => [...new Set([...(process.env.PATH || "").split(":").filter(Boolean), ...EXTRA_PATH])].join(":");
