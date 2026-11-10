// Engines: run a task on a coding agent installed on this computer (Claude Code, Codex) instead of
// WorkMate's own loop. Like OpenMausBot, WorkMate starts the agent's own command-line program in headless
// mode; the program uses its own login and subscription. WorkMate never reads or copies their credentials.
// The agent's events are translated into WorkMate's (text, tool calls, results, task list), and the next
// message continues the same agent session.
import { spawn, execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const HOME = os.homedir();
// The desktop app starts with a minimal PATH; these are where these programs are usually installed.
const EXTRA_PATH = ["/opt/homebrew/bin", "/usr/local/bin", `${HOME}/.local/bin`, `${HOME}/.npm-global/bin`, `${HOME}/.bun/bin`, `${HOME}/.claude/local`, `${HOME}/.volta/bin`, "/usr/bin", "/bin"];
const KILL_GRACE_MS = 3000;
const DEFAULT_MAX_MINUTES = 60;

export const ENGINES = {
  claude: { label: "Claude Code", bin: "claude" },
  codex: { label: "Codex", bin: "codex" },
  // Google Antigravity's CLI (`agy -p … --output-format stream-json`). Experimental: its event fields were taken
  // from agy's own release notes (init, step_update with tool_info, result with finished_reason) and are read
  // tolerantly until a live run confirms them.
  antigravity: { label: "Antigravity", bin: "agy", experimental: true },
  // WorkBuddy's own agent: the CodeBuddy Code CLI bundled inside the WorkBuddy app, run with Node. Its headless
  // output is Claude Code's stream-json, so it shares that translation. It needs its own sign-in (once, in a
  // terminal: start it and type /login); WorkMate does not take the WorkBuddy app's session.
  workbuddy: { label: "WorkBuddy (CodeBuddy)", script: "/Applications/WorkBuddy AI.app/Contents/Resources/app.asar.unpacked/cli/dist/codebuddy-lite-wb.mjs", shape: "claude" },
};

/** How to start an engine: { cmd, prefix } (prefix = arguments before its own), or null when not found. */
export function resolveCommand(id, config = {}) {
  const e = ENGINES[id];
  if (!e) return null;
  if (e.script) {
    const script = config[`${id}Cli`] || e.script;
    if (!fs.existsSync(script)) return null;
    const node = findOnPath("node");
    if (node) return { cmd: node, prefix: [script], env: {} };
    // Inside the desktop app, Electron's own Node runs it.
    if (process.versions.electron) return { cmd: process.execPath, prefix: [script], env: { ELECTRON_RUN_AS_NODE: "1" } };
    return null;
  }
  const bin = findBinary(id, config);
  return bin ? { cmd: bin, prefix: [], env: {} } : null;
}

function findOnPath(name) {
  for (const dir of childPath().split(":")) {
    const p = path.join(dir, name);
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch { /* next */ }
  }
  return null;
}

export const childPath = () => [...new Set([...(process.env.PATH || "").split(":").filter(Boolean), ...EXTRA_PATH])].join(":");

/** Where an engine's program is: the path set in Settings, or the first match on PATH and the usual places. */
export function findBinary(id, config = {}) {
  const set = config[`${id}Bin`];
  if (set) return fs.existsSync(set) ? set : null;
  return ENGINES[id]?.bin ? findOnPath(ENGINES[id].bin) : null;
}

let detected = { at: 0, list: [] };
/** Installed engines with their versions (cached a minute). */
export async function detectEngines(config = {}, { fresh = false } = {}) {
  if (!fresh && Date.now() - detected.at < 60000) return detected.list;
  const list = [];
  for (const [id, e] of Object.entries(ENGINES)) {
    const run = resolveCommand(id, config);
    const bin = run?.cmd;
    let version = null;
    let problem = null;
    if (run) version = await new Promise((r) => execFile(run.cmd, [...run.prefix, "--version"], { timeout: 20000, env: { ...childEnv(), ...run.env } }, (err, out) => {
      if (err && (err.signal === "SIGKILL" || err.code === 137)) problem = "macOS refused to start it (security policy); a restart of the Mac usually clears this";
      r(err ? null : String(out).trim().split("\n")[0].slice(0, 80) || "installed");
    }));
    list.push({ id, label: e.label, available: Boolean(bin && version), path: run ? [run.cmd, ...run.prefix].join(" ") : null, version, experimental: Boolean(e.experimental), problem: bin ? problem : "not installed" });
  }
  detected = { at: Date.now(), list };
  return list;
}

/** The engine's environment: the user's, minus WorkMate's own secrets and Electron's switch. */
export function childEnv() {
  const env = { ...process.env, PATH: childPath() };
  for (const k of ["ELECTRON_RUN_AS_NODE", "OPENROUTER_API_KEY", "WORKMATE_API_KEY", "TAVILY_API_KEY", "BRAVE_API_KEY"]) delete env[k];
  return env;
}

/** Plain-language reason for the usual engine failures (login, plan, model), or the message itself. */
export function explainEngineError(id, message) {
  const m = String(message || "");
  const label = ENGINES[id]?.label || id;
  if (/exited with code (137|-9|null)|SIGKILL|killed/i.test(m) || m === "") return `${label} could not start: macOS refused to run its program (security policy). Restarting the Mac usually clears this.`;
  if (/usage limit|upgrade to plus|rate limit|quota/i.test(m)) return `${label} reports a usage limit on your account: ${m.slice(0, 200)}`;
  if (/not supported when using .* (ChatGPT|account)|model.*not (supported|available)/i.test(m)) return `${label} cannot use that model on your account: ${m.slice(0, 200)} Set another model for ${label} in Settings.`;
  if (/not logged in|log ?in|authenticat|unauthori[sz]ed|401|invalid api key|credentials/i.test(m)) {
    const how = id === "workbuddy" ? `In Terminal run: node "${ENGINES.workbuddy.script}" and type /login (once).` : `Open a terminal and run \`${ENGINES[id]?.bin} login\` (or start it once) to sign in.`;
    return `${label} is not signed in. ${how} ${m.slice(0, 160)}`;
  }
  return `${label}: ${m.slice(0, 400)}`;
}

const text = (c) => (typeof c === "string" ? c : Array.isArray(c) ? c.map((x) => x?.text ?? (typeof x === "string" ? x : "")).join("") : JSON.stringify(c ?? ""));

/** Command line for one turn of an engine. */
export function engineArgs(id, { mode, config, resumeId, prompt, workspace }) {
  if (id === "workbuddy") {
    const perm = mode !== "agent" ? "plan" : config.engineApproval === "full" ? "bypassPermissions" : "acceptEdits";
    return { args: ["-p", "--output-format", "stream-json", "--permission-mode", perm, ...(config.workbuddyModel ? ["--model", config.workbuddyModel] : []), ...(resumeId ? ["--resume", resumeId] : []), prompt], stdin: null };
  }
  if (id === "claude") {
    const perm = mode !== "agent" ? "plan" : config.engineApproval === "full" ? "bypassPermissions" : "acceptEdits";
    return { args: ["-p", "--output-format", "stream-json", "--verbose", "--permission-mode", perm, ...(config.claudeModel ? ["--model", config.claudeModel] : []), ...(resumeId ? ["--resume", resumeId] : [])], stdin: prompt };
  }
  if (id === "codex") {
    const sandbox = mode !== "agent" ? "read-only" : config.engineApproval === "full" ? "danger-full-access" : "workspace-write";
    const common = ["--json", "--skip-git-repo-check", "-c", `sandbox_mode="${sandbox}"`, ...(config.codexModel ? ["-m", config.codexModel] : [])];
    return { args: resumeId ? ["exec", "resume", resumeId, ...common, prompt] : ["exec", ...common, "-C", workspace, prompt], stdin: null };
  }
  if (id === "antigravity") {
    const perm = mode === "agent" && config.engineApproval === "full" ? ["--dangerously-skip-permissions"] : [];
    const readOnly = mode !== "agent" ? ["--sandbox"] : [];
    return { args: ["-p", prompt, "--output-format", "stream-json", ...perm, ...readOnly, ...(config.antigravityModel ? ["--model", config.antigravityModel] : []), ...(resumeId ? ["--conversation", resumeId] : [])], stdin: null };
  }
  throw new Error(`unknown engine: ${id}`);
}

/** First present field among names (agy's stream fields are read tolerantly). */
const pick = (o, ...names) => { for (const n of names) if (o && o[n] !== undefined && o[n] !== null && o[n] !== "") return o[n]; return undefined; };

/**
 * Translate one line of an engine's JSON output into WorkMate events. `st` holds per-turn state
 * (tool names by id, the session id, the final text, the outcome).
 */
export function translate(id, e, st, emit) {
  if (id === "claude" || ENGINES[id]?.shape === "claude") {
    if (e.type === "system" && e.subtype === "init") { st.sessionId = e.session_id; st.model = e.model; return; }
    if (e.type === "assistant") {
      for (const c of e.message?.content || []) {
        if (c.type === "text" && c.text) { emit({ type: "text", delta: c.text }); emit({ type: "assistant_done" }); st.final = c.text; }
        if (c.type === "tool_use") {
          st.tools.set(c.id, c.name);
          emit({ type: "tool_call", id: c.id, name: c.name, args: c.input || {} });
          if (c.name === "TodoWrite" && Array.isArray(c.input?.todos)) emit({ type: "todos", todos: c.input.todos.map((t) => ({ content: t.content, status: t.status })) });
        }
      }
      return;
    }
    if (e.type === "user") {
      for (const c of e.message?.content || []) if (c?.type === "tool_result") emit({ type: "tool_result", id: c.tool_use_id, name: st.tools.get(c.tool_use_id) || "tool", ok: !c.is_error, output: text(c.content).slice(0, 4000), images: 0 });
      return;
    }
    if (e.type === "result") {
      st.sessionId = e.session_id || st.sessionId;
      if (e.permission_denials?.length) emit({ type: "notice", message: `${ENGINES[id]?.label || "The agent"} was not allowed to use: ${[...new Set(e.permission_denials.map((d) => d.tool_name))].join(", ")}. Settings → Engines → allow everything lets it.` });
      if (e.is_error || (e.subtype && e.subtype !== "success")) { st.error = e.result || st.final || e.subtype; st.outcome = "error"; }
      else { st.outcome = "completed"; if (e.result && !st.final) st.final = e.result; }
      if (typeof e.total_cost_usd === "number") st.cost = e.total_cost_usd;
    }
    return;
  }
  if (id === "antigravity") {
    const conv = pick(e, "conversation_id", "conversationId", "session_id");
    if (conv) st.sessionId = conv;
    if (e.type === "init") { st.model = pick(e, "model", "model_display_name"); return; }
    if (e.type === "step_update") {
      const key = String(pick(e, "step_index", "idx", "step_id", "id") ?? st.tools.size);
      const ti = e.tool_info;
      const status = String(pick(e, "status") || "").toLowerCase();
      const done = /done|complete|success|finished|error|fail/.test(status);
      if (ti) {
        const name = pick(ti, "name", "tool_name", "canonical_name") || String(pick(e, "step_type") || "tool").toLowerCase();
        if (!st.tools.has(key)) { st.tools.set(key, name); emit({ type: "tool_call", id: key, name, args: pick(ti, "parameters", "params", "arguments") || {} }); }
        if (done && !st.tools.get(`${key}:done`)) {
          st.tools.set(`${key}:done`, true);
          const out = pick(ti, "output", "result", "error");
          emit({ type: "tool_result", id: key, name, ok: !/error|fail/.test(status), output: (typeof out === "string" ? out : JSON.stringify(out ?? "")).slice(0, 4000), images: 0 });
        }
        return;
      }
      const t = pick(e, "text", "delta", "text_delta", "content", "response");
      if (typeof t === "string" && t) { st.partial = (st.partial || "") + t; emit({ type: "text", delta: t }); if (done) { emit({ type: "assistant_done" }); st.final = st.partial; st.partial = ""; } }
      return;
    }
    if (e.type === "result") {
      if (st.partial) { emit({ type: "assistant_done" }); st.final = st.final || st.partial; st.partial = ""; }
      const r = pick(e, "result", "text", "response");
      const reason = String(pick(e, "finished_reason") || "");
      if (e.is_error || e.error || /error|fail/.test(reason)) { st.error = pick(e, "error", "result") || reason || "Antigravity reported an error"; st.outcome = "error"; }
      else { st.outcome = "completed"; if (typeof r === "string" && r && !st.final) { emit({ type: "text", delta: r }); emit({ type: "assistant_done" }); st.final = r; } }
      if (reason && reason !== "completed" && reason !== "stop" && !st.error) emit({ type: "notice", message: `Antigravity ended early: ${reason}` });
    }
    return;
  }
  if (id === "codex") {
    if (e.type === "thread.started") { st.sessionId = e.thread_id; return; }
    const it = e.item || {};
    if (e.type === "item.started" && it.type === "command_execution") { emit({ type: "tool_call", id: it.id, name: "shell", args: { command: it.command } }); return; }
    if (e.type === "item.completed") {
      if (it.type === "agent_message" && it.text) { emit({ type: "text", delta: it.text }); emit({ type: "assistant_done" }); st.final = it.text; }
      else if (it.type === "command_execution") emit({ type: "tool_result", id: it.id, name: "shell", ok: it.exit_code === 0 || it.status === "completed", output: String(it.aggregated_output ?? "").slice(0, 4000), images: 0 });
      else if (it.type === "file_change") {
        emit({ type: "tool_call", id: it.id, name: "edit", args: { files: (it.changes || []).map((c) => `${c.kind} ${c.path}`) } });
        emit({ type: "tool_result", id: it.id, name: "edit", ok: it.status !== "failed", output: (it.changes || []).map((c) => `${c.kind} ${c.path}`).join("\n"), images: 0 });
      } else if (it.type === "todo_list" && Array.isArray(it.items)) emit({ type: "todos", todos: it.items.map((t) => ({ content: t.text, status: t.completed ? "completed" : "pending" })) });
      else if (it.type === "mcp_tool_call" || it.type === "web_search") {
        emit({ type: "tool_call", id: it.id, name: it.type === "web_search" ? "web_search" : `${it.server}.${it.tool}`, args: it.query ? { query: it.query } : it.arguments || {} });
        emit({ type: "tool_result", id: it.id, name: it.type, ok: it.status !== "failed", output: text(it.result ?? it.error ?? "").slice(0, 4000), images: 0 });
      }
      return;
    }
    if (e.type === "error") { st.error = e.message; return; }
    if (e.type === "turn.failed") { st.error = st.error || e.error?.message || JSON.stringify(e.error || {}); st.outcome = "error"; return; }
    if (e.type === "turn.completed") { st.outcome = "completed"; return; }
  }
}

/**
 * Run one user turn on an engine. Same contract as the built-in loop: appends to session.messages,
 * emits UI events, returns "completed" | "error" | "aborted".
 */
export async function runEngineTurn({ engine, session, text: prompt, mode = "agent", config = {}, emit = () => {}, signal, persist = () => {}, account = null, accountEnv = {} }) {
  const run = resolveCommand(engine, config);
  if (!run) {
    const msg = `${ENGINES[engine]?.label || engine} is not installed (or not found). Install it, or set its path in Settings → Engines.`;
    void account;
    emit({ type: "error", message: msg }); emit({ type: "done", reason: "error" }); return "error";
  }
  if (session.messages.length === 0 && session.title === "New task") session.title = prompt.slice(0, 60);
  session.messages.push({ role: "user", content: prompt });
  persist();
  // A conversation continues only on the same engine and the same account (another account cannot see it).
  const same = session.engineSession?.engine === engine && (session.engineSession.account || null) === (account?.id || null);
  const resumeId = same ? session.engineSession.id : null;
  const { args, stdin } = engineArgs(engine, { mode, config, resumeId, prompt, workspace: session.workspace });
  const st = { tools: new Map(), sessionId: null, final: "", outcome: null, error: null };
  const child = spawn(run.cmd, [...run.prefix, ...args], { cwd: session.workspace, env: { ...childEnv(), ...run.env, ...accountEnv }, stdio: [stdin == null ? "ignore" : "pipe", "pipe", "pipe"], detached: true });
  if (stdin != null) { child.stdin.on("error", () => {}); child.stdin.end(stdin); }
  const killGroup = (sig) => { try { process.kill(-child.pid, sig); } catch { /* gone */ } };
  let stopped = false;
  const stop = () => { if (stopped) return; stopped = true; killGroup("SIGTERM"); setTimeout(() => killGroup("SIGKILL"), KILL_GRACE_MS).unref(); };
  signal?.addEventListener("abort", stop, { once: true });
  const limit = setTimeout(() => { st.error = `stopped after ${config.engineMaxMinutes || DEFAULT_MAX_MINUTES} minutes`; stop(); }, (config.engineMaxMinutes || DEFAULT_MAX_MINUTES) * 60000);
  let buf = "", stderr = "";
  child.stdout.on("data", (d) => {
    buf += d;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
      if (!line.startsWith("{")) continue;
      try { translate(engine, JSON.parse(line), st, emit); } catch { /* a line we do not understand */ }
    }
  });
  child.stderr.on("data", (d) => { stderr = (stderr + d).slice(-4000); });
  const exitCode = await new Promise((resolve) => { child.on("error", (err) => { st.error = err.message; resolve(-1); }); child.on("close", (code, sig) => resolve(code ?? (sig === "SIGKILL" ? 137 : sig))); });
  clearTimeout(limit);
  signal?.removeEventListener("abort", stop);
  if (st.sessionId) session.engineSession = { engine, account: account?.id || null, id: st.sessionId };
  if (st.final) session.messages.push({ role: "assistant", content: st.final });
  if (signal?.aborted) { persist(); emit({ type: "done", reason: "aborted" }); return "aborted"; }
  const failed = st.outcome !== "completed" || st.error;
  if (failed) {
    const why = st.error || stderr.trim().split("\n").filter((l) => !/Reading additional input from stdin/.test(l)).slice(-2).join(" ") || `exited with code ${exitCode}`;
    emit({ type: "error", message: explainEngineError(engine, why) });
    persist();
    emit({ type: "done", reason: "error" });
    return "error";
  }
  persist();
  emit({ type: "done", reason: "completed" });
  return "completed";
}
