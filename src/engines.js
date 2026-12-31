// Engines: run a task on a coding agent installed on this computer (Claude Code, Codex) instead of
// WorkMate's own loop. Like OpenMausBot, WorkMate starts the agent's own command-line program in headless
// mode; the program uses its own login and subscription. WorkMate never reads or copies their credentials.
// The agent's events are translated into WorkMate's (text, tool calls, results, task list), and the next
// message continues the same agent session.
import { spawn, execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { childPath, userDir } from "./config.js";
import { compactSession, contextSize } from "./compact.js";
import { stringifyRedacted } from "./redact.js";
import { engineGuidelinesParts, engineReminder, contextHandoff } from "./prompt.js";
import { createAcpClient, acpMcpServers, translateAcp } from "./acp.js";
import { openBridge, rebindBridge, bridgeAvailable, isBridgeToolName, BRIDGE_SERVER, BRIDGE_TOOLS } from "./bridge.js";
import { engineSubagents, keepSubagent } from "./subagents.js";
import { registerBackground, bgEvent, bgKeep, bgReport } from "./background.js";
import { argSummary } from "./journal.js";
import { engineTaskList, storedTasks } from "./engine-tasks.js";
import { sandboxedCommand, sandboxAvailable } from "./sandbox.js";
import { resolveInWorkspace } from "./tools.js";
import { classifyModelError, recordModelProblem, clearModelProblem, modelProblem } from "./model-problems.js";
// The facts every consumer shares (labels, program names, binary lookup, version check, child env, failure wording):
// one source in ~/SKILLS, a byte-identical copy here (scripts/sync-vendor.mjs; test/vendor.test.js).
import { ENGINE_FACTS, findBinary as findBinaryFacts, findOnPath as findOnPathFacts, versionStatus as versionStatusFacts,
  childEnv as childEnvFacts, explainError, parseVersion, compareVersions, workbuddyEnv } from "./vendor/engine_facts.mjs";

const HOME = os.homedir();
const KILL_GRACE_MS = 3000;
// An engine run ends when it has been silent too long (stalled), or at the overall limit. A fixed 60-minute limit cut
// eight busy OpenCode runs mid-work on 2026-11-22 (each had a step under a minute before the cut).
const DEFAULT_MAX_MINUTES = 240;
const DEFAULT_IDLE_MINUTES = 30;
const HOST_GRACE_MS = 5000;
// How each engine that can be kept between turns starts a sub-agent in the background (told in its guidelines).
const BACKGROUND_HOW = { opencode: "the subagent tool's background: true", claude: "the Agent tool's run_in_background: true" }; // a kept process ends this long after its last background sub-agent

// The main agent stays available while its sub-agents work (knowledge/subagent-window-design.md D2): when an OpenCode
// turn ends with sub-agents still running in the background, its process is kept for that task (registered in
// src/background.js, which stops and lists it), their events go to open pages, and the task's next turn is sent to the
// same process and session. When the last one ends, the main agent gets a follow-up turn (bgReport).
const liveHosts = new Map(); // task id -> kept host, for the next turn to reuse

// Claude Code's background work as it reports it (2.1.311, recorded 2026-11-12 and 2026-11-23): task_started with
// is_backgrounded (task_type local_agent for a sub-agent, local_bash for a command), task_notification when it ends,
// background_tasks_changed with what is still running.
function trackBackground(bg, e) {
  if (e.type !== "system") return;
  if (e.subtype === "task_started" && e.task_id && e.is_backgrounded) { bg.pending.add(e.task_id); bg.known.add(e.task_id); if (e.task_type === "local_agent" || e.subagent_type) bg.agents.add(e.task_id); }
  if (e.subtype === "task_notification" && bg.known.has(e.task_id)) { bg.pending.delete(e.task_id); bg.notified++; }
  if (e.subtype === "background_tasks_changed" && Array.isArray(e.tasks)) { const now = new Set(e.tasks.map((t) => t.task_id)); for (const t of bg.pending) if (!now.has(t)) bg.pending.delete(t); }
}
const agentsPending = (bg) => [...bg.pending].some((t) => bg.agents.has(t));

/** One engine process's lasting state across turns (OpenCode over ACP, Claude Code over stream-json): its sub-agent
 * cards and where their events go. */
function engineHost({ engine, account, label }) {
  const h = { engine, account, label, child: null, acp: null, bridge: null, heard: Date.now(), ended: false, kept: false, taskId: null,
    subCalls: [], childCard: new Map(), out: () => {}, keep: () => {}, timers: [], stop: () => {},
    stream: false, line: null, queue: [], queueReady: false, agentSubs: new Map(), bg: { pending: new Set(), known: new Set(), agents: new Set(), notified: 0, timer: null, said: false } };
  h.subSt = { tools: new Map(), onSubDone: (rec) => h.keep(rec) };
  h.subs = () => engineSubagents(h.subSt, (ev) => h.out(ev), { engine: label, argSummary });
  h.running = () => h.subSt.subtrack?.running() || 0;
  // A child session becomes a card under the subagent call that started it (matched by its title, the call's
  // description); its steps and text are that card's own, never the main agent's (recorded 2026-11-23,
  // test/fixtures/recorded/opencode-2.0.20-acp-subagent*.jsonl).
  h.onChild = (p) => {
    const cid = String(p.childSessionId || "");
    if (!cid) return;
    h.heard = Date.now();
    const subs = h.subs();
    let sub = h.childCard.get(cid);
    if (!sub) {
      const title = String(p.title || "");
      const call = h.subCalls.find((c) => !c.child && c.description === title) || h.subCalls.find((c) => !c.child);
      if (call) call.child = cid;
      sub = call ? call.id : cid;
      h.childCard.set(cid, sub);
      subs.start(sub, { description: title || call?.description || "sub-agent", prompt: call?.prompt, kind: call?.agent, background: call?.background });
    }
    if (p.type === "status") {
      if (["completed", "failed", "interrupted"].includes(p.status)) {
        subs.finish(sub, { status: p.status, ...(p.error ? { error: String(p.error.message || p.error) } : {}) });
        if (h.kept && h.running() === 0) { clearTimeout(h.grace); h.grace = setTimeout(() => { const id = h.taskId; h.shutdown("done"); bgReport(id, { label, text: "" }); }, HOST_GRACE_MS); h.grace.unref?.(); }
      }
      return;
    }
    if (p.type === "update" && p.update && typeof p.update === "object") {
      const u = { ...p.update };
      if (p.title && typeof u.title === "string" && u.title.startsWith(`${p.title}: `)) u.title = u.title.slice(String(p.title).length + 2);
      const c = subs.child(sub);
      translateAcp(u, c.st, c.emit);
    }
  };
  // Claude Code between turns: a sub-agent's lines go to its card; the main agent's own lines (its follow-up turn when
  // the work reports back: system init, assistant, result, recorded 2026-11-23) are held for the next turn, and once
  // that follow-up has ended with nothing left running, the main agent gets a turn to show it (bgReport, replay).
  // Questions it asks meanwhile are refused: nobody is there to answer them.
  h.bgLine = (e) => {
    if (e.type === "control_request") {
      const r = e.request || {};
      const response = r.subtype === "can_use_tool" ? { behavior: "deny", message: "Nobody is present in WorkMate to approve this while the work goes on in the background." } : {};
      try { h.child.stdin.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: e.request_id, response } }) + "\n"); } catch { /* gone */ }
      return;
    }
    trackBackground(h.bg, e);
    const sub = e.parent_tool_use_id || (e.type === "system" && /^task_/.test(e.subtype || "") ? e.tool_use_id : null);
    if (sub) { try { translate(engine, e, h.bgSt, (ev) => h.out(ev)); } catch { /* a line we do not understand */ } return; }
    if (e.type === "system" && e.subtype !== "init") return;
    h.queue.push(e);
    if (e.type === "result" && !agentsPending(h.bg)) { h.queueReady = true; bgReport(h.taskId, { label, text: "", replay: true, ready: () => h.queueReady && h.queue.length > 0 }); }
  };
  // Between turns: events to the sink, records saved with the task, WorkMate's tools without anyone to ask.
  h.toBackground = (taskId, { maxMin, idleMin }) => {
    h.kept = true; h.taskId = taskId;
    h.out = (ev) => bgEvent(taskId, ev);
    h.keep = (rec) => bgKeep(taskId, rec);
    h.unregister = registerBackground(taskId, { label, stop: (why) => h.shutdown(why) });
    if (h.stream) { h.bgSt = { tools: new Map(), subtrack: h.subSt.subtrack, agentSubs: h.agentSubs }; h.line = h.bgLine; }
    h.subSt.subtrack?.announce(); // a page or window that opens now learns each card from the background stream
    if (h.bridge) rebindBridge(h.bridge.token, { approve: null, ask: null, emit: h.out, signal: undefined });
    h.acp?.rebind({ st: { tools: new Map(), final: "", outcome: null, error: null }, emit: () => {}, onDone: () => {} });
    liveHosts.set(taskId, h);
    h.timers.push(setTimeout(() => h.shutdown("limit", `WorkMate ended ${label}'s background sub-agents at its ${maxMin}-minute limit.`), maxMin * 60000));
    h.timers.push(setInterval(() => { if (Date.now() - h.heard > idleMin * 60000) h.shutdown("stalled", `${label}'s background sub-agents sent nothing for ${idleMin} minutes; WorkMate ended them as stalled.`); }, Math.min(30000, idleMin * 60000)));
    for (const t of h.timers) t.unref?.();
  };
  // A new turn takes the kept process back.
  h.resume = () => { h.kept = false; h.unregister?.(); h.unregister = null; if (h.taskId && liveHosts.get(h.taskId) === h) liveHosts.delete(h.taskId); clearTimeout(h.grace); for (const t of h.timers) { clearTimeout(t); clearInterval(t); } h.timers = []; };
  h.shutdown = (why, message) => {
    if (h.ended) return;
    h.ended = true; h.resume();
    if (h.taskId && liveHosts.get(h.taskId) === h) liveHosts.delete(h.taskId);
    if (message) h.out({ type: "notice", message });
    h.subSt.subtrack?.endAll(why === "quit" ? "aborted" : why === "stopped" ? "stopped" : "unknown");
    h.bridge?.close();
    h.stop();
  };
  return h;
}
// After Claude Code's result, how long the line stays open for a background task's follow-up turn (bounded).
const BACKGROUND_WAIT_MS = 10 * 60000;

// Labels and program names come from the shared facts; `shape` (WorkMate's output translation) stays here.
export const ENGINES = {
  claude: { ...ENGINE_FACTS.claude },
  codex: { ...ENGINE_FACTS.codex },
  // Google Antigravity's CLI (`agy -p … --output-format stream-json`). Event fields confirmed by a live run on
  // agy 1.4.12 (2026-11-10). Its own --sandbox does NOT block writes, so an unapproved run also uses --mode plan and,
  // on macOS, runs under sandbox-exec (see READ_ONLY_PROFILE), which does enforce it.
  antigravity: { ...ENGINE_FACTS.antigravity },
  // GitHub Copilot CLI (`copilot -p … --output-format json`, JSONL events recorded from a live run on 1.0.107, 2026-11-11). Its permission
  // flags (--allow-tool/--deny-tool) are enforced by the CLI (live: "Permission to run this tool was denied due to the following rules"),
  // and WorkMate also runs it in the OS sandbox (writes only in the workspace and ~/.copilot, none at all when read-only).
  copilot: { ...ENGINE_FACTS.copilot },
  // OpenCode (`opencode acp`, ACP; 2.0.20 checked live 2026-11-16): every provider the owner signed in to in OpenCode,
  // including OpenCode Zen's free models (they work only inside OpenCode). Its tools run in the acp process itself, so
  // the OS sandbox holds a read-only run (live: "operation not permitted").
  opencode: { ...ENGINE_FACTS.opencode },
  // WorkBuddy's own agent: the CodeBuddy Code CLI bundled inside the WorkBuddy app, run with Node. Its headless
  // output is Claude Code's stream-json, so it shares that translation. It needs its own sign-in (once, in a
  // terminal: start it and type /login); WorkMate does not take the WorkBuddy app's session.
  workbuddy: { ...ENGINE_FACTS.workbuddy, shape: "claude" },
};

/** How to start an engine: { cmd, prefix } (prefix = arguments before its own), or null when not found. */
export function resolveCommand(id, config = {}) {
  const e = ENGINES[id];
  if (!e) return null;
  if (e.script) {
    const script = config[`${id}Cli`] || e.script;
    if (!fs.existsSync(script)) return null;
    const node = findOnPathFacts("node", childPath().split(":"));
    const own = id === "workbuddy" ? workbuddyEnv() : {}; // its own home and sign-in, not the WorkBuddy app's
    if (node) return { cmd: node, prefix: [script], env: own };
    // Inside the desktop app, Electron's own Node runs it.
    if (process.versions.electron) return { cmd: process.execPath, prefix: [script], env: { ...own, ELECTRON_RUN_AS_NODE: "1" } };
    return null;
  }
  const bin = findBinary(id, config);
  return bin ? { cmd: bin, prefix: [], env: {} } : null;
}

export { childPath }; // where programs are looked for (config.js, shared with MCP servers)

/** Where an engine's program is: the path set in Settings, or the first match on PATH and the usual places. */
export function findBinary(id, config = {}) {
  const set = config[`${id}Bin`];
  // A script engine (WorkBuddy) is found only by its path set in Settings, as before; resolveCommand names its script.
  if (ENGINES[id]?.script) return set && fs.existsSync(set) ? set : null;
  return findBinaryFacts(id, { bin: set, pathDirs: childPath().split(":") });
}

// The versions each engine's output translation was checked against (live runs, or recordings in test/fixtures/recorded).
// Engines change their headless output between releases without notice (Antigravity's once changed and the old parser read
// none of it), so a run on a version outside this range says so, and output WorkMate cannot read at all is an error.
// 2026-11-23: codex 0.171.0, copilot 1.0.114 and agy 1.5.14 answered a live Plan turn through runEngineTurn (text, session);
// their tool events on these versions were checked through the same shapes by ~/SKILLS agent_wrap.mjs live runs (codex write/denied write).
// 2026-12-01 (scripts/model-matrix.mjs, live, Plan turn through runTurn): claude 2.1.330 (sonnet, opus), codex 0.172.0
// (gpt-6-luna), agy 1.5.21 (gemini-4-hydrogen, ACP) answered with text and the engine's model; opencode 2.4.3 ran ACP
// end to end (session, model set, its own error read: the account's free limit). Copilot 1.0.118 not run (premium requests).
export const TESTED_VERSIONS = { claude: ["2.1.292", "2.1.330"], codex: ["0.166.0", "0.172.0"], copilot: ["1.0.107", "1.0.114"], antigravity: ["1.4.12", "1.5.21"], opencode: ["2.0.20", "2.4.3"] };
const ACP_MIN_AGY = [1, 5, 9];
const ACP_SYSTEM_PROMPT = new Set(["antigravity"]); // ACP engines that take a system-prompt addition (_meta)

/** Where this version stands against what WorkMate was checked with: tested, newer, older, unknown (unreadable), unchecked. */
export function versionStatus(id, text) {
  return versionStatusFacts(text, TESTED_VERSIONS[id]);
}

const versionCache = new Map(); // cmd|mtime -> version text
export const forgetEngineVersions = () => { versionCache.clear(); detectKnown.clear(); }; // tests, and after an engine update
/** The engine program's version (asked once per installed binary). */
async function engineVersion(run) {
  let key = run.cmd;
  try { key = `${run.cmd}|${run.prefix.join(" ")}|${fs.statSync(run.prefix[0] || run.cmd).mtimeMs}`; } catch { /* as is */ }
  if (versionCache.has(key)) return versionCache.get(key);
  const v = await new Promise((r) => execFile(run.cmd, [...run.prefix, "--version"], { timeout: 20000, env: { ...childEnv(), ...run.env } }, (err, out) => r(err ? null : String(out).trim().split("\n")[0].slice(0, 80))));
  versionCache.set(key, v);
  return v;
}

let detected = { at: 0, list: [] };
const detectKnown = new Map(); // binary|mtime -> { version, problem }: a binary that did not change is not started again
/**
 * Installed engines with their versions (cached a minute). The engines are asked at once, and a program whose file did
 * not change since it last answered is not started again: /api/state waits on this, and asking six programs one after
 * another took about 2 s on a busy Mac (2026-12-02), so every page refresh stalled once a minute.
 */
export async function detectEngines(config = {}, { fresh = false, maxAge = 60000 } = {}) {
  if (!fresh && Date.now() - detected.at < maxAge) return detected.list;
  const list = await Promise.all(Object.entries(ENGINES).map(async ([id, e]) => {
    const run = resolveCommand(id, config);
    const bin = run?.cmd;
    let key = null;
    if (run) { try { key = `${run.cmd}|${run.prefix.join(" ")}|${fs.statSync(run.prefix[0] || run.cmd).mtimeMs}`; } catch { /* no stat: ask every time */ } }
    let got = !fresh && key ? detectKnown.get(key) : null;
    if (run && !got) {
      got = await new Promise((r) => execFile(run.cmd, [...run.prefix, "--version"], { timeout: 20000, env: { ...childEnv(), ...run.env } }, (err, out) => {
        const problem = err && (err.signal === "SIGKILL" || err.code === 137) ? "macOS refused to start it (security policy); a restart of the Mac usually clears this" : null;
        r({ version: err ? null : String(out).trim().split("\n")[0].slice(0, 80) || "installed", problem });
      }));
      if (key && got.version) detectKnown.set(key, got); // a failure is asked again next time
    }
    const version = got?.version || null;
    return { id, label: e.label, available: Boolean(bin && version), path: run ? [run.cmd, ...run.prefix].join(" ") : null, version, contract: version ? versionStatus(id, version).status : null, experimental: Boolean(e.experimental), problem: bin ? got?.problem || null : "not installed" };
  }));
  detected = { at: Date.now(), list };
  return list;
}

/**
 * The model and effort Codex really ran a thread on. `codex exec --json` does not say; its own session record
 * (<CODEX_HOME>/sessions/YYYY/MM/DD/rollout-…-<thread id>.jsonl) has a turn_context line per turn with both. Only that
 * line is read; the newest three day folders are searched. Returns { model, effort } or null.
 */
export function codexThreadModel(home, threadId, now = Date.now()) {
  if (!home || !/^[0-9a-f-]{8,64}$/i.test(String(threadId || ""))) return null;
  for (let d = 0; d < 3; d++) {
    const t = new Date(now - d * 86400000);
    const dir = path.join(home, "sessions", String(t.getFullYear()), String(t.getMonth() + 1).padStart(2, "0"), String(t.getDate()).padStart(2, "0"));
    let name;
    try { name = fs.readdirSync(dir).find((f) => f.endsWith(`-${threadId}.jsonl`)); } catch { continue; }
    if (!name) continue;
    let text = "";
    try { const file = path.join(dir, name); const st = fs.lstatSync(file); if (!st.isFile() || st.size > 32 * 1024 * 1024) return null; text = fs.readFileSync(file, "utf8"); } catch { return null; }
    let found = null;
    for (const line of text.split("\n")) {
      if (!line.includes('"turn_context"')) continue;
      try { const p = JSON.parse(line).payload; if (p?.model) found = { model: String(p.model).slice(0, 200), effort: p.effort ? String(p.effort).slice(0, 40) : "" }; } catch { /* a line cut short */ }
    }
    return found;
  }
  return null;
}

/** The engine's environment: the user's, minus WorkMate's own secrets and Electron's switch. */
export function childEnv() {
  return childEnvFacts(["OPENROUTER_API_KEY", "WORKMATE_API_KEY", "TAVILY_API_KEY", "BRAVE_API_KEY"], { ...process.env, PATH: childPath() });
}

/** Plain-language reason for the usual engine failures (login, plan, model), or the message itself. */
export function explainEngineError(id, message) {
  // An empty message is read as the system refusing to start the program (WorkMate's rule; the shared default says "ended without saying why").
  return explainError(id, message, { settings: "Settings", emptyIsRefusal: true });
}

const text = (c) => (typeof c === "string" ? c : Array.isArray(c) ? c.map((x) => x?.text ?? (typeof x === "string" ? x : "")).join("") : JSON.stringify(c ?? ""));

/**
 * Command line for one turn of an engine. `prompt` already carries the context handoff; `guidelines` are WorkMate's
 * conventions; `runApproved` is the user's per-run yes (engines that cannot ask per action).
 */
// Engines that can mount WorkMate's tools for one run (an MCP server given on the command line). Antigravity (agy 1.5)
// has only a persistent `agy mcp add`, which would change the user's own setup, and WorkBuddy is not verified.
export const MOUNTS_TOOLS = new Set(["claude", "codex", "copilot", "antigravity", "opencode"]); // antigravity: over ACP only
const toml = (v) => JSON.stringify(v); // a JSON string or array of strings is valid TOML for codex -c

/**
 * mcp: { server: {command,args,env}, file } when WorkMate's tools are mounted (the file holds the config for engines
 * that read one). reminder: sent in the message on later turns by engines whose instructions travel in the message.
 */
export function engineArgs(id, { mode, config, resumeId, prompt, workspace, guidelines = "", runApproved = false, mcp = null, reminder = "" }) {
  // Instructions in the message: the full text on a fresh conversation, a short reminder on every later turn.
  const inMessage = (p) => (!guidelines ? p : resumeId ? `${reminder}${p}` : `<workmate_instructions>\n${guidelines}\n</workmate_instructions>\n\n${p}`);
  // No engine runs with its own checks switched off: the task's permission mode (src/permissions.js) answers its
  // questions, so every action stays visible and recorded. (engineApproval "full" used to bypass them; it now only
  // sets the default mode to Auto-approve, see config.js.)
  const full = false;
  if (id === "workbuddy") {
    // Not approved (or not Agent mode): plan mode, i.e. read-only, as the user was told.
    const perm = mode === "agent" && (full || runApproved) ? "bypassPermissions" : "plan";
    return { args: ["-p", "--output-format", "stream-json", "--permission-mode", perm, "--include-partial-messages", ...(guidelines ? ["--append-system-prompt", guidelines] : []), ...(config.workbuddyModel ? ["--model", config.workbuddyModel] : []), ...(config.workbuddyEffort ? ["--effort", config.workbuddyEffort] : []), ...(resumeId ? ["--resume", resumeId] : []), prompt], stdin: null };
  }
  if (id === "claude") {
    // Prompts go in as stream-json and stdin stays open: Claude Code asks WorkMate before each tool that needs
    // permission (control_request can_use_tool, the SDK host protocol), and WorkMate shows its approval card.
    const perm = mode !== "agent" ? "plan" : full ? "bypassPermissions" : "default";
    return {
      args: ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--replay-user-messages", "--permission-mode", perm, "--permission-prompt-tool", "stdio", ...(guidelines ? ["--append-system-prompt", guidelines] : []), ...(mcp ? ["--mcp-config", mcp.file, "--allowedTools", `mcp__${BRIDGE_SERVER}`] : []), ...(config.claudeModel ? ["--model", config.claudeModel] : []), ...(config.claudeEffort ? ["--effort", config.claudeEffort] : []), ...(resumeId ? ["--resume", resumeId] : [])],
      stdin: JSON.stringify({ type: "user", message: { role: "user", content: prompt } }) + "\n", keepStdinOpen: true,
    };
  }
  if (id === "codex") {
    const sandbox = mode !== "agent" ? "read-only" : full ? "danger-full-access" : runApproved ? "workspace-write" : "read-only";
    // Codex takes WorkMate's instructions as developer instructions, on every turn (a resumed one too).
    const server = mcp ? [`mcp_servers.${BRIDGE_SERVER}.command=${toml(mcp.server.command)}`, `mcp_servers.${BRIDGE_SERVER}.args=${toml(mcp.server.args)}`, `mcp_servers.${BRIDGE_SERVER}.env={${Object.entries(mcp.server.env).map(([k, v]) => `${k}=${toml(v)}`).join(",")}}`, `mcp_servers.${BRIDGE_SERVER}.tool_timeout_sec=3600`, `mcp_servers.${BRIDGE_SERVER}.startup_timeout_sec=20`].flatMap((c) => ["-c", c]) : [];
    const common = ["--json", "--skip-git-repo-check", "-c", `sandbox_mode="${sandbox}"`, ...(guidelines ? ["-c", `developer_instructions=${toml(guidelines)}`] : []), ...server, ...(config.codexModel ? ["-m", config.codexModel] : []), ...(config.codexEffort ? ["-c", `model_reasoning_effort=${toml(config.codexEffort)}`] : [])];
    return { args: resumeId ? ["exec", "resume", resumeId, ...common, prompt] : ["exec", ...common, "-C", workspace, prompt], stdin: null };
  }
  if (id === "opencode") return { args: ["acp"], stdin: "", keepStdinOpen: true, acp: true };
  if (id === "antigravity" && config.antigravityProtocol !== "print") {
    // ACP (agy acp, src/acp.js): the session is set up over stdin (identity, WorkMate's tools, mode, model); see runEngineTurn.
    return { args: ["acp"], stdin: "", keepStdinOpen: true, acp: true };
  }
  if (id === "antigravity") {
    const approvedRun = mode === "agent" && (full || runApproved);
    const skip = approvedRun ? ["--dangerously-skip-permissions"] : [];
    const readOnly = approvedRun ? [] : ["--mode", "plan", "--sandbox"];
    return { args: ["-p", inMessage(prompt), "--output-format", "stream-json", ...skip, ...readOnly, ...(config.antigravityModel ? ["--model", config.antigravityModel] : []), ...(config.antigravityEffort ? ["--effort", config.antigravityEffort] : []), ...(resumeId ? ["--conversation", resumeId] : [])], stdin: null };
  }
  if (id === "copilot") {
    const approvedRun = mode === "agent" && (full || runApproved);
    // Unapproved: reads only, enforced by the CLI itself (deny rules win). Approved: its tools run without asking, inside the sandbox.
    // WorkMate's own tools are always allowed to Copilot: each call is gated in WorkMate itself (src/bridge.js).
    const perm = approvedRun ? ["--allow-all-tools"] : ["--allow-tool", "read", "--deny-tool", "write", "--deny-tool", "shell", ...(mcp ? ["--allow-tool", BRIDGE_SERVER] : [])];
    return { args: ["-p", inMessage(prompt), ...(mcp ? ["--additional-mcp-config", `@${mcp.copilotFile}`] : []), "--output-format", "json", "--disable-client-telemetry", "--secret-env-vars", "OPENROUTER_API_KEY,WORKMATE_API_KEY,TAVILY_API_KEY,BRAVE_API_KEY", ...perm, ...(mode === "plan" ? ["--mode", "plan"] : []), ...(config.copilotModel ? ["--model", config.copilotModel] : []), ...(config.copilotEffort ? ["--reasoning-effort", config.copilotEffort] : []), ...(resumeId ? ["--resume", resumeId] : [])], stdin: null };
  }
  throw new Error(`unknown engine: ${id}`);
}

// Engines that cannot ask per action get one approval per run (Agent mode), WorkMate-style.
// A limit that was hit, not any mention of one ("Reminder: renew the API quota" is an answer).
const SPENT = /\b(reached|exceeded|hit|exhausted|used up|out of|ran out of)\b.{0,60}\b(quota|limit|credits)\b|\b(quota|limit|credits)\b.{0,30}\b(reached|exceeded|exhausted|used up)\b/i;
export const RUN_SCOPE = { codex: "run commands and edit files in this folder (Codex's sandbox: this folder only, no network)", workbuddy: "run commands and edit files with your user's permissions", antigravity: "run commands and edit files with your user's permissions", copilot: "run commands and edit files in this folder (GitHub Copilot: this folder only, inside WorkMate's sandbox)" , opencode: "run commands and edit files with your user's permissions" };

// Antigravity has no enforced read-only mode of its own (live test: --sandbox let a write through), so an unapproved
// run is started under macOS's sandbox-exec with file writes denied everywhere except the places the program needs
// for its own state (temp and cache folders, its ~/.gemini folder). The workspace is denied last, so it stays
// read-only even when it lives under a temp folder. Tested live: "operation not permitted" on the write, run completes.
const READ_ONLY_PROFILE = `(version 1)(allow default)(deny file-write*)
(allow file-write* (subpath "/dev") (subpath "/private/var/folders") (subpath "/private/tmp")
  (subpath (string-append (param "HOME") "/.gemini")) (subpath (string-append (param "HOME") "/.local/share"))
  (subpath (string-append (param "HOME") "/.cache")) (subpath (string-append (param "HOME") "/Library/Caches"))
  (subpath (string-append (param "HOME") "/Library/Application Support/Antigravity")))
(deny file-write* (subpath (param "WS")))`;
const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
// The mode an ACP engine does its work in, as it lists it (live 2026-11-17: OpenCode build/plan; agy default/plan/...).
const ACP_WORK_MODE = { opencode: "build", antigravity: "default" };
const ENFORCED_ENGINES = new Set(["antigravity", "copilot", "opencode"]);
/** Whether an unapproved run of this engine can be sandboxed by the OS here. */
const canEnforceReadOnly = (engine, config) => ENFORCED_ENGINES.has(engine) && process.platform === "darwin" && config.engineSandbox !== false && fs.existsSync(SANDBOX_EXEC);
function sandboxed(run, workspace) {
  let ws = workspace; try { ws = fs.realpathSync(workspace); } catch { /* use as given */ }
  return { ...run, cmd: SANDBOX_EXEC, prefix: ["-D", `WS=${ws}`, "-D", `HOME=${os.homedir()}`, "-p", READ_ONLY_PROFILE, run.cmd, ...run.prefix] };
}

// Engines whose read-only mode is a request to the agent, not enforcement (observed live: agy's --sandbox let a write through).
const SOFT_READ_ONLY = { antigravity: " Antigravity's read-only mode is advisory here (no OS sandbox available): it was asked not to change anything." };
const ENFORCED_NOTE = " The operating system blocks its file writes.";
const soft = (engine, config = {}) => (canEnforceReadOnly(engine, config) ? ENFORCED_NOTE : SOFT_READ_ONLY[engine] || "");

/** First present field among names (agy's stream fields are read tolerantly). */
const pick = (o, ...names) => { for (const n of names) if (o && o[n] !== undefined && o[n] !== null && o[n] !== "") return o[n]; return undefined; };

// File writes an engine reports, for the Changes card: the old content is kept when the write starts and the new one
// when it ends, keyed by the call (one call can write several files). Paths outside the workspace are not ours to undo.
// A copy read at the announcement is a first guess (an engine that writes before WorkMate reads the line beats it);
// at the end of the turn the workspace comparison (watch.js) replaces it with the exact old content when it knows it.
function writeStarted(st, callId, p, tool, known) {
  if (!st?.recorder || !st.workspace || typeof p !== "string" || !p) return;
  let abs; try { abs = resolveInWorkspace(st.workspace, p); } catch { return; }
  st.recorder.before(abs, known);
  const list = (st.writes ||= new Map()).get(callId) || [];
  if (!list.some((w) => w.abs === abs)) list.push({ abs, tool });
  st.writes.set(callId, list);
}
function writeEnded(st, callId) {
  for (const w of st.writes?.get(callId) || []) st.recorder.after(w.abs, w.tool);
  st.writes?.delete(callId);
}
const CLAUDE_WRITES = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const AGY_WRITES = /^(write|edit|replace|multi_replace|create)/i;
const COPILOT_WRITES = new Set(["create", "edit", "apply_patch"]);
/** Files named in an apply_patch body (`*** Add File: p`, `*** Update File: p`, `*** Delete File: p`, `*** Move to: p`). */
const patchPaths = (args) => Object.values(args || {}).filter((v) => typeof v === "string")
  .flatMap((v) => [...v.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)].map((m) => m[1].trim()));

/**
 * Translate one line of an engine's JSON output into WorkMate events. `st` holds per-turn state
 * (tool names by id, the session id, the final text, the outcome).
 */
// What an engine's own tool does, in WorkMate's terms (permissions.js decides on this, never on the name). Each engine's
// vocabulary lives here, with its driver; a tool not listed is "unknown" and is always asked.
const ENGINE_EFFECTS = {
  claude: {
    read: ["Read", "Glob", "Grep", "LS", "NotebookRead", "TodoWrite", "TodoRead", "BashOutput", "Task", "ExitPlanMode", "ListMcpResourcesTool", "ReadMcpResourceTool"],
    edit: ["Write", "Edit", "MultiEdit", "NotebookEdit"],
    shell_outside: ["Bash", "KillShell", "KillBash"], // Claude Code's shell is not under WorkMate's sandbox
    network: ["WebFetch", "WebSearch"],
  },
  copilot: { read: ["view", "glob", "grep", "list"], edit: ["create", "edit", "str_replace", "str_replace_editor", "apply_patch"], shell: ["shell", "bash"], network: ["web_fetch"] },
};
/** An ACP tool kind (read, edit, delete, move, search, execute, think, fetch, switch_mode, other) in WorkMate's terms. */
export function acpEffect(kind) {
  return { read: "read", search: "read", think: "read", edit: "edit", delete: "edit", move: "edit", execute: "shell_outside", fetch: "network" }[kind] || "unknown";
}

export function engineEffect(engine, toolName) {
  const name = String(toolName || "");
  if (/^mcp__workmate__/.test(name)) return "read"; // WorkMate's own tools: each call is gated again by WorkMate (bridge)
  if (/^mcp__/.test(name)) return "external";
  for (const [effect, names] of Object.entries(ENGINE_EFFECTS[engine] || {})) if (names.includes(name)) return effect;
  return "unknown";
}

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/** Ends the streamed block that is open, and remembers it (the last 20) until its whole copy arrives. */
function closeStreamed(st, emit) {
  if (st.partial) emit({ type: "assistant_done" });
  for (const t of [st.thought, st.partial]) if (t) (st.streamed ||= []).push(t.trim());
  if (st.partial) st.final = st.partial;
  if (st.streamed?.length > 20) st.streamed.splice(0, st.streamed.length - 20);
  st.partial = ""; st.thought = "";
}

export function translate(id, e, st, emit) {
  const claudeShape = id === "claude" || ENGINES[id]?.shape === "claude";
  // A sub-agent's own events (Claude Code: parent_tool_use_id; Copilot: data.parentToolCallId) are shown under the
  // call that started it, never as the main agent's: the same translation runs with that sub-agent's own state.
  const parent = claudeShape ? e.parent_tool_use_id : id === "copilot" ? e.data?.parentToolCallId : null;
  if (parent && e.type !== "system") {
    const subs = engineSubagents(st, emit, { engine: ENGINES[id]?.label, argSummary });
    if (id === "copilot" && e.type === "assistant.turn_start") subs.turn(parent);
    const c = subs.child(parent);
    return translate(id, claudeShape ? { ...e, parent_tool_use_id: null } : { ...e, data: { ...e.data, parentToolCallId: undefined } }, c.st, c.emit);
  }
  if (claudeShape) {
    if (e.type === "system" && e.subtype === "init") { st.sessionId = e.session_id; st.model = e.model; if (e.model) emit({ type: "diagnostic", kind: "engine_model", engine: id, model: String(e.model) }); return; }
    // Sub-agent lifecycle as the CLI reports it (2.1.311): started, progress (a plain phrase and counts), notification.
    if (e.type === "system" && e.tool_use_id && /^task_/.test(e.subtype || "")) {
      // The same events report commands Claude Code runs in the background (task_type local_bash, seen in the owner's
      // deck task): those are its own steps, shown on the step's row, never as sub-agents.
      if (!st.subtrack?.has(e.tool_use_id) && e.task_type !== "local_agent" && !e.subagent_type) {
        if (e.subtype === "task_started") emit({ type: "tool_info", id: e.tool_use_id, background: "running" });
        if (e.subtype === "task_notification") emit({ type: "tool_info", id: e.tool_use_id, background: String(e.status || "done").slice(0, 40) });
        return;
      }
      const subs = engineSubagents(st, emit, { engine: ENGINES[id]?.label, argSummary });
      if (e.task_id) (st.agentSubs ||= new Map()).set(e.task_id, e.tool_use_id);
      if (e.subtype === "task_started") subs.start(e.tool_use_id, { description: e.description, prompt: e.prompt, kind: e.subagent_type });
      else if (e.subtype === "task_progress") subs.progress(e.tool_use_id, { now: e.description, tools: e.usage?.tool_uses, total: e.usage?.total_tokens, ms: e.usage?.duration_ms });
      else if (e.subtype === "task_notification") subs.finish(e.tool_use_id, { status: e.status, report: e.summary, tools: e.usage?.tool_uses, total: e.usage?.total_tokens, ms: e.usage?.duration_ms });
      return;
    }
    if (e.type === "stream_event") { // --include-partial-messages: the answer and thoughts in pieces, before the whole message
      const d = e.event?.delta || {};
      if (e.event?.type === "content_block_delta") {
        if (d.type === "text_delta" && d.text) { st.partial = (st.partial || "") + d.text; emit({ type: "text", delta: d.text }); }
        if (d.type === "thinking_delta" && d.thinking) { st.thought = (st.thought || "") + d.thinking; emit({ type: "thinking", text: d.thinking.slice(0, 8000) }); }
      } else if (e.event?.type === "content_block_stop") closeStreamed(st, emit);
      return;
    }
    if (e.type === "assistant") {
      closeStreamed(st, emit);
      // A block that was already shown piece by piece comes again whole: it is not shown twice.
      const shown = (t) => { const i = (st.streamed || []).indexOf(t.trim()); if (i >= 0) st.streamed.splice(i, 1); return i >= 0; };
      for (const c of e.message?.content || []) {
        if (c.type === "text" && c.text) { if (!shown(c.text)) { emit({ type: "text", delta: c.text }); emit({ type: "assistant_done" }); } st.final = c.text; }
        if (c.type === "thinking" && c.thinking && !shown(String(c.thinking))) emit({ type: "thinking", text: String(c.thinking).slice(0, 8000) });
        if (c.type === "tool_use") {
          st.tools.set(c.id, c.name);
          if (CLAUDE_WRITES.has(c.name)) writeStarted(st, c.id, c.input?.file_path || c.input?.notebook_path || c.input?.path, c.name);
          if (c.name === "Bash" && c.input?.command) st.recorder?.command(c.input.command);
          emit({ type: "tool_call", id: c.id, name: c.name, args: c.input || {} });
          if (c.name === "TodoWrite" && Array.isArray(c.input?.todos)) emit({ type: "todos", todos: c.input.todos.map((t) => ({ content: t.content, status: t.status })) });
          if (c.name === "Agent" || c.name === "Task") engineSubagents(st, emit, { engine: ENGINES[id]?.label, argSummary }).start(c.id, { description: c.input?.description, prompt: c.input?.prompt, kind: c.input?.subagent_type });
        }
      }
      return;
    }
    if (e.type === "user") {
      for (const c of e.message?.content || []) {
        if (c?.type !== "tool_result") continue;
        const toolName = st.tools.get(c.tool_use_id) || "tool";
        // The CLI reports what the file held before (originalFile; null for a new file): exact, so it replaces any earlier copy.
        const r = e.tool_use_result;
        if (r && typeof r === "object" && "originalFile" in r && st.writes?.has(c.tool_use_id)) {
          for (const w of st.writes.get(c.tool_use_id)) st.recorder.before(w.abs, r.originalFile === null ? null : Buffer.from(String(r.originalFile)), true);
        }
        writeEnded(st, c.tool_use_id);
        emit({ type: "tool_result", id: c.tool_use_id, name: toolName, ok: !c.is_error, output: text(c.content).slice(0, 4000), images: 0 });
        // A sub-agent that runs in the background answers "launched" at once; its result comes later (notification).
        if (st.subtrack?.has(c.tool_use_id) && !e.tool_use_result?.isAsync) st.subtrack.finish(c.tool_use_id, { status: c.is_error ? "error" : "completed", report: text(c.content) });
      }
      return;
    }
    if (e.type === "result") {
      closeStreamed(st, emit);
      st.sessionId = e.session_id || st.sessionId;
      if (e.permission_denials?.length) emit({ type: "notice", message: `${ENGINES[id]?.label || "The agent"} was not allowed to use: ${[...new Set(e.permission_denials.map((d) => d.tool_name))].join(", ")}. Settings → Engines → allow everything lets it.` });
      if (e.is_error || (e.subtype && e.subtype !== "success")) { st.error = e.result || st.final || e.subtype; st.outcome = "error"; }
      else { st.outcome = "completed"; if (e.result && !st.final) st.final = e.result; }
      if (typeof e.total_cost_usd === "number") st.cost = e.total_cost_usd;
      // What the run used, as Claude Code reports it (its cost is the API price; a subscription may cover it).
      if (e.usage || typeof e.total_cost_usd === "number") emit({ type: "usage", engine: id, input: num(e.usage?.input_tokens) + num(e.usage?.cache_read_input_tokens) + num(e.usage?.cache_creation_input_tokens), output: num(e.usage?.output_tokens), ...(typeof e.total_cost_usd === "number" ? { cost: e.total_cost_usd } : {}) });
    }
    return;
  }
  if (id === "antigravity") {
    // Real shape (agy 1.4.12, observed live): {event, <event>: {...}}. init has no model; step_update carries
    // state ACTIVE|DONE, step_type user_input|agent_response|tool, text_delta, tool_info {name, parameters, output};
    // result has status SUCCESS|ERROR, response, error.
    const kind = e.event;
    const body = (kind && typeof e[kind] === "object" && e[kind]) || {};
    const conv = body.conversation_id || e.conversation_id;
    if (conv) st.sessionId = conv;
    if (kind === "step_update") {
      const key = String(body.step_index ?? st.tools.size);
      const done = body.state === "DONE";
      if (body.step_type === "tool") {
        const ti = body.tool_info || {};
        const name = ti.name || body.tool_name || "tool";
        const params = ti.parameters || {};
        const p = params.Path ?? params.path ?? params.file_path ?? params.filePath;
        const cmd = params.CommandLine ?? params.command ?? params.cmd;
        if (!st.tools.has(key)) {
          st.tools.set(key, name);
          if (AGY_WRITES.test(name)) writeStarted(st, key, p, name);
          if (cmd && /^(run_command|bash|shell)/i.test(name)) st.recorder?.command(cmd);
          emit({ type: "tool_call", id: key, name, args: params });
        }
        if (done && !st.tools.get(`${key}:done`)) {
          st.tools.set(`${key}:done`, true);
          writeEnded(st, key);
          let out = ti.output ?? ti.error;
          if (out === undefined || out === null || out === "") {
            if (ti.error) out = ti.error;
            else if (/write|create/i.test(name)) out = `wrote ${p || "file"}`;
            else if (/edit|replace/i.test(name)) out = `edited ${p || "file"}`;
            else out = "success";
          }
          emit({ type: "tool_result", id: key, name, ok: !ti.error, output: (typeof out === "string" ? out : JSON.stringify(out)).slice(0, 4000), images: 0 });
        }
        return;
      }
      if (body.step_type === "agent_response") {
        if (typeof body.text_delta === "string" && body.text_delta) { st.partial = (st.partial || "") + body.text_delta; emit({ type: "text", delta: body.text_delta }); }
        if (done && st.partial) { emit({ type: "assistant_done" }); st.final = st.partial; st.partial = ""; }
      }
      return;
    }
    if (kind === "result") {
      if (st.partial) { emit({ type: "assistant_done" }); st.final = st.final || st.partial; st.partial = ""; }
      const reason = String(body.finished_reason || "");
      if (body.status !== "SUCCESS" || body.error) { st.error = body.error || body.response || reason || "Antigravity reported an error"; st.outcome = "error"; }
      else { st.outcome = "completed"; if (typeof body.response === "string" && body.response && !st.final) { emit({ type: "text", delta: body.response }); emit({ type: "assistant_done" }); st.final = body.response; } }
    }
    return;
  }
  if (id === "copilot") {
    const d = e.data || {};
    // Names as the CLI uses them; shown the way WorkMate's own tools are named.
    const nice = { view: "read_file", create: "write_file", edit: "edit_file", apply_patch: "edit_file", bash: "shell", grep: "grep", glob: "glob" };
    if (e.type === "assistant.message_delta") { if (d.deltaContent) { st.partial = (st.partial || "") + d.deltaContent; emit({ type: "text", delta: d.deltaContent }); } return; }
    if (e.type === "assistant.message") {
      const text = String(d.content || "");
      if (st.partial) { emit({ type: "assistant_done" }); st.final = text || st.partial; st.partial = ""; }
      else if (text) { emit({ type: "text", delta: text }); emit({ type: "assistant_done" }); st.final = text; }
      return;
    }
    if (e.type === "tool.execution_start") {
      st.tools.set(d.toolCallId, nice[d.toolName] || d.toolName);
      const args = d.arguments && typeof d.arguments === "object" ? d.arguments : { input: String(d.arguments ?? "").slice(0, 4000) };
      if (COPILOT_WRITES.has(d.toolName)) for (const p of [args.path || args.file_path || args.filePath, ...patchPaths(args)]) writeStarted(st, d.toolCallId, p, d.toolName);
      if (d.toolName === "bash" && args.command) st.recorder?.command(args.command);
      emit({ type: "tool_call", id: d.toolCallId, name: st.tools.get(d.toolCallId), args });
      if (d.toolName === "task") engineSubagents(st, emit, { engine: ENGINES[id]?.label, argSummary }).start(d.toolCallId, { description: args.description, prompt: args.prompt, kind: args.agent_type });
      return;
    }
    if (e.type === "tool.execution_complete") {
      const toolName = st.tools.get(d.toolCallId) || "tool";
      writeEnded(st, d.toolCallId);
      const out = d.success ? (d.result?.content ?? "") : (d.error?.message ?? d.result?.content ?? "failed");
      const shown = (typeof out === "string" ? out : JSON.stringify(out)).slice(0, 4000);
      emit({ type: "tool_result", id: d.toolCallId, name: toolName, ok: Boolean(d.success), output: shown, images: 0 });
      if (st.subtrack?.has(d.toolCallId)) st.subtrack.finish(d.toolCallId, { status: d.success ? "completed" : "error", report: shown });
      return;
    }
    // Sub-agent lifecycle (1.0.107): started (which agent), completed (tool calls, tokens, time) or failed.
    if (e.type === "subagent.started") { engineSubagents(st, emit, { engine: ENGINES[id]?.label, argSummary }).start(d.toolCallId, { kind: d.agentName, description: st.subtrack?.has(d.toolCallId) ? undefined : d.agentDisplayName }); return; }
    if (e.type === "subagent.completed") { engineSubagents(st, emit, { engine: ENGINES[id]?.label, argSummary }).finish(d.toolCallId, { status: "completed", tools: d.totalToolCalls, total: d.totalTokens, ms: d.durationMs }); return; }
    if (e.type === "subagent.failed") { engineSubagents(st, emit, { engine: ENGINES[id]?.label, argSummary }).finish(d.toolCallId, { status: "error", error: d.error?.message || d.error || "the sub-agent failed" }); return; }
    if (e.type === "result") {
      if (e.sessionId) st.sessionId = e.sessionId;
      if (e.exitCode === 0) st.outcome = "completed"; else { st.outcome = "error"; st.error = st.error || `GitHub Copilot ended with exit code ${e.exitCode}`; }
      st.resultSeen = true;
    }
    return;
  }
  if (id === "codex") {
    if (e.type === "thread.started") { st.sessionId = e.thread_id; return; }
    const it = e.item || {};
    // A started step may already have acted (an edit, a connector call) though its card comes when it completes.
    if (e.type === "item.started" && it.id && !["agent_message", "reasoning", "todo_list"].includes(it.type)) emit({ type: "tool_info", id: String(it.id) });
    // In case a Codex version announces the change before making it: the old content is then read from the file.
    if (e.type === "item.started" && it.type === "file_change") { for (const c of it.changes || []) writeStarted(st, it.id, c.path, "edit"); return; }
    if (e.type === "item.started" && it.type === "command_execution") {
      if (it.command) st.recorder?.command(it.command);
      emit({ type: "tool_call", id: it.id, name: "shell", args: { command: it.command } });
      return;
    }
    if (e.type === "item.completed") {
      if (it.type === "agent_message" && it.text) { emit({ type: "text", delta: it.text }); emit({ type: "assistant_done" }); st.final = it.text; }
      else if (it.type === "command_execution") emit({ type: "tool_result", id: it.id, name: "shell", ok: it.exit_code === 0 || it.status === "completed", output: String(it.aggregated_output ?? "").slice(0, 4000), images: 0 });
      else if (it.type === "file_change") {
        // Reported only after the write: a new file had nothing; otherwise the old content is left to the workspace
        // comparison at the end of the turn (a copy read now would be the new content).
        const announced = Boolean(st.writes?.get(it.id)?.length);
        for (const c of announced || !st.recorder ? [] : it.changes || []) {
          try { st.recorder.settle(resolveInWorkspace(st.workspace, c.path), c.kind === "add" ? null : undefined, "edit"); } catch { /* outside the workspace */ }
        }
        writeEnded(st, it.id);
        emit({ type: "tool_call", id: it.id, name: "edit", args: { files: (it.changes || []).map((c) => `${c.kind} ${c.path}`) } });
        emit({ type: "tool_result", id: it.id, name: "edit", ok: it.status !== "failed", output: (it.changes || []).map((c) => `${c.kind} ${c.path}`).join("\n"), images: 0 });
      } else if (it.type === "todo_list" && Array.isArray(it.items)) emit({ type: "todos", todos: it.items.map((t) => ({ content: t.text, status: t.completed ? "completed" : "pending" })) });
      else if (it.type === "mcp_tool_call" || it.type === "web_search") {
        emit({ type: "tool_call", id: it.id, name: it.type === "web_search" ? "web_search" : `${it.server}.${it.tool}`, args: it.query ? { query: it.query } : it.arguments || {} });
        emit({ type: "tool_result", id: it.id, name: it.type, ok: it.status !== "failed", output: text(it.result ?? it.error ?? "").slice(0, 4000), images: 0 });
      } else if (it.type === "reasoning" && it.text) emit({ type: "thinking", text: String(it.text).slice(0, 8000) });
      else if (it.type) {
        // Nothing Codex reports is dropped: an item WorkMate has no special view for (its experimental sub-agents,
        // collab_tool_call, for example) is still shown as a step, with what Codex said about it.
        const { id: _id, type, ...rest } = it;
        emit({ type: "tool_call", id: it.id, name: `codex ${type}`, args: rest.tool ? { tool: rest.tool } : {} });
        emit({ type: "tool_result", id: it.id, name: `codex ${type}`, ok: it.status !== "failed", output: JSON.stringify(rest).slice(0, 4000), images: 0 });
      }
      return;
    }
    if (e.type === "error") { st.error = e.message; return; }
    if (e.type === "turn.failed") { st.error = st.error || e.error?.message || JSON.stringify(e.error || {}); st.outcome = "error"; return; }
    if (e.type === "turn.completed") { st.outcome = "completed"; if (e.usage && (e.usage.input_tokens || e.usage.output_tokens)) emit({ type: "usage", engine: id, input: num(e.usage.input_tokens), output: num(e.usage.output_tokens) }); return; }
  }
}

/**
 * Run one user turn on an engine. Same contract as the built-in loop: appends to session.messages,
 * emits UI events, returns "completed" | "error" | "aborted".
 */
/**
 * The engine driver: runs one turn of a task on an engine. The run kernel (src/run.js) has already added the user's
 * message and records what changes; this returns the outcome and never emits "done" or "changes".
 */
/** An engine tool call that carries its whole task list, as WorkMate's todos; null for any other call. Antigravity
 * (agy 1.5, over ACP) keeps its list with update_steps {steps: [{title, status: pending|in_progress|done}]} (345 calls
 * in the owner's runs by 2026-12-14, none shown); OpenCode's todowrite takes {todos: [{content, status}]}. */
export function todosFromEngineTool(name, args) {
  const n = String(name || "").toLowerCase();
  const list = n === "update_steps" ? args?.steps : n === "todowrite" || n === "todo_write" ? args?.todos : null;
  if (!Array.isArray(list) || !list.length) return null;
  const status = (x) => (["completed", "done", "complete"].includes(x) ? "completed" : ["in_progress", "active", "running"].includes(x) ? "in_progress" : "pending");
  const todos = list.filter((t) => t && typeof t === "object").map((t) => ({ content: String(t.title ?? t.content ?? t.description ?? "").slice(0, 500), status: status(String(t.status || "").toLowerCase()) })).filter((t) => t.content);
  return todos.length ? todos.slice(0, 100) : null;
}

export async function runEngineTurn({ engine, session, text: prompt, mode = "agent", config = {}, emit = () => {}, signal, persist = () => {}, account = null, accountEnv = {}, approve = null, ask = null, workmateTools = null, recorder = null, note = null }) {
  const run = resolveCommand(engine, config);
  if (!run) {
    const msg = `${ENGINES[engine]?.label || engine} is not installed (or not found). Install it, or set its path in Settings → Engines.`;
    emit({ type: "error", message: msg }); return "error";
  }
  // A conversation continues only on the same engine and the same account (another account cannot see it).
  const same = session.engineSession?.engine === engine && (session.engineSession.account || null) === (account?.id || null);
  const resumeId = same ? session.engineSession.id : null;
  const label = ENGINES[engine]?.label || engine;
  // A version WorkMate was not checked with is said once per task and version; the run goes ahead.
  const version = config.engineVersionCheck === "off" ? null : await engineVersion(run);
  const vs = versionStatus(engine, version);
  if (["newer", "older", "unknown"].includes(vs.status) && session.engineVersionNoted !== `${engine}@${version}`) {
    session.engineVersionNoted = `${engine}@${version}`;
    emit({ type: "notice", message: `${label} ${vs.version || `(version not readable: ${String(version || "none").slice(0, 40)})`} is ${vs.status === "older" ? "older" : vs.status === "newer" ? "newer" : "not a version"} than WorkMate was checked with (${vs.tested.join(" to ")}). It should still work; if its steps or answer look wrong, its output format may have changed.` });
    emit({ type: "diagnostic", kind: "engine_version", engine, version: vs.version || null, status: vs.status });
  }
  // ACP was checked live on agy 1.5.9; an older agy (or one whose version cannot be read) keeps the proven print mode.
  if (engine === "antigravity" && config.antigravityProtocol !== "print") {
    const v = parseVersion(version);
    if (!v || compareVersions(v, ACP_MIN_AGY) < 0) config = { ...config, antigravityProtocol: "print" };
  }
  // The effort set for this run (Settings, the task's own pick or its automation's) is one this engine takes: a
  // command-line engine gets the nearest level it lists. ACP sessions check it themselves (acp.js). Bounded: a catalog
  // that does not answer in 15 s leaves the level as set.
  const viaAcp = engine === "opencode" || (engine === "antigravity" && config.antigravityProtocol !== "print");
  if (config[`${engine}Effort`] && !viaAcp && config.engineEffortCheck !== "off") {
    const { engineCatalog, conformChoice } = await import("./catalog.js");
    const cat = await Promise.race([engineCatalog(engine, config, { accountKey: account?.id || "", env: accountEnv }).catch(() => null), new Promise((r) => setTimeout(r, 15000, null).unref?.())]);
    const c = conformChoice(engine, config, cat, label);
    if (c.notice) { config = c.config; emit({ type: "notice", message: c.notice }); }
  }
  // A model this account refused before is said first (the run still goes ahead: the plan or the limit may have changed).
  const chosenModel = config[`${engine}Model`] || "";
  const known = modelProblem(engine, account?.id, chosenModel);
  if (known) emit({ type: "notice", message: `${label} refused ${chosenModel} on this account ${new Date(known.at).toLocaleString()}: ${known.reason}${known.kind === "limit" ? " (a usage limit; it may have reset)" : " Pick another model next to Send if it fails again."}` });
  // What the engine has not seen of this task: all of it when it starts fresh, else what happened since its turn.
  const fromIndex = resumeId ? (session.engineSession.upto ?? session.messages.length - 1) : 0;
  const handoff = contextHandoff(session.messages, { fromIndex, engineLabel: label });
  if (handoff) emit({ type: "notice", message: `${label} receives this task's earlier conversation${resumeId ? " since its last turn" : ""}.` });
  // WorkMate's own tools for this run (src/bridge.js), for engines that can mount them. Opened just before the engine
  // starts and closed when it exits, so a run that never starts leaves no open door.
  const overAcp = engine === "antigravity" && config.antigravityProtocol !== "print";
  const mountTools = Boolean(workmateTools && MOUNTS_TOOLS.has(engine) && (engine !== "antigravity" || overAcp) && session.workspace && bridgeAvailable());
  const built = engineGuidelinesParts({ workspace: session.workspace, mode, config, engineLabel: label, tools: mountTools, projectFile: engine === "antigravity", backgroundSubagents: config.engineBackground !== false && mode === "agent" && (approve || engine === "opencode") ? BACKGROUND_HOW[engine] || false : false });
  const guidelines = built.text;
  const allowed = new Set(session.allowedTools || []);
  const remember = (key) => { allowed.add(key); session.allowedTools = [...allowed]; };
  // One approval per run for engines that cannot ask per action.
  let runApproved = false;
  if (RUN_SCOPE[engine] && mode === "agent") {
    if (allowed.has(`${engine}:run`)) runApproved = true;
    else if (approve) {
      const sandboxed = engine === "codex" || (engine === "copilot" && sandboxAvailable(config));
      const answer = await approve({ id: `${engine}-run-${Date.now()}`, name: `${label} · run`, key: `${engine}:run`, effect: "engine_run", sandboxed, args: { engine: label, may: RUN_SCOPE[engine], folder: session.workspace, task: prompt.slice(0, 300), sandboxed } });
      if (answer === "always") remember(`${engine}:run`);
      runApproved = answer === true || answer === "always";
      if (!runApproved) emit({ type: "notice", message: `Not allowed: ${label} runs read-only this time (it can read and answer, not change anything).${soft(engine, config)}` });
    } else emit({ type: "notice", message: `Nobody is here to approve, so ${label} runs read-only.${soft(engine, config)}` });
  }
  const enforce = !runApproved && canEnforceReadOnly(engine, config);
  // What the engine is handed, as the page shows it: WorkMate's guidelines, the conversation it had not seen, the message.
  session.lastPrompt = { at: new Date().toISOString(), engine: label, mode, system: guidelines, memory: built.memory, handoff, prompt: String(prompt).slice(0, 4000), readOnly: !runApproved && mode === "agent" ? (enforce ? "enforced" : "asked") : mode !== "agent" ? "mode" : false };
  emit({ type: "context", engine: label, system: [{ tag: "workmate_guidelines", chars: guidelines.length }, ...(handoff ? [{ tag: "workmate_context", chars: handoff.length }] : [])], memory: built.memory, skills: [], tools: mountTools ? BRIDGE_TOOLS.map((n) => `workmate.${n}`) : [], deferred: [], messages: 1, omitted: 0, imagesDropped: 0, chars: guidelines.length + handoff.length + prompt.length });
  // Time spent waiting on the person (an approval, ask_user) is not the engine being silent.
  const waiting = { n: 0 };
  const waitsOnPerson = (f) => f && (async (...a) => { waiting.n++; try { return await f(...a); } finally { waiting.n--; } });
  // A task whose OpenCode or Claude Code process was kept for background sub-agents: this turn goes to that process.
  const keepable = (engine === "opencode" || engine === "claude") && config.engineBackground !== false;
  const claudePerm = mode !== "agent" ? "plan" : "default"; // a kept Claude Code process keeps the permission mode it started with
  let host = keepable ? liveHosts.get(session.id) || null : null;
  if (host && (host.ended || host.account !== (account?.id || null))) { host.shutdown("replaced"); host = null; }
  // A read-only turn is held by the OS sandbox the process was started in: a process started without it is not reused
  // for one (its sub-agents are ended, said on their cards), and the turn starts its own sandboxed process.
  if (host && host.stream && host.perm !== claudePerm) { host.shutdown("stopped", `${label}'s background sub-agents were ended: this turn is in ${mode === "agent" ? "Agent" : mode === "plan" ? "Plan" : "Ask"} mode, and their process was started in another.`); host = null; }
  // The process was started with one model and effort: a task switched to another starts a fresh process, or the next
  // turn would quietly run on the old model (2026-12-02).
  const choiceKey = `${config[`${engine}Model`] || ""}|${config[`${engine}Effort`] || ""}`;
  if (host && host.choiceKey !== undefined && host.choiceKey !== choiceKey) { host.shutdown("stopped", `${label}'s background sub-agents were ended: this task now uses another model or effort, and their process was started with the old one.`); host = null; }
  if (host && host.enforce !== enforce) { host.shutdown("stopped", `${label}'s background sub-agents were ended: this turn must be read-only, and their process was not started that way.`); host = null; }
  const reused = Boolean(host);
  if (reused) host.resume();
  let bridge = null;
  if (reused) { bridge = host.bridge; if (bridge) rebindBridge(bridge.token, { session, mode, emit, approve: waitsOnPerson(approve), ask: waitsOnPerson(ask), signal }); }
  else if (mountTools) {
    try { bridge = openBridge({ session, mode, workspace: session.workspace, config, emit, approve: waitsOnPerson(approve), ask: waitsOnPerson(ask), signal, label, execute: workmateTools.execute, toolsForMode: workmateTools.toolsForMode }); }
    catch (err) { emit({ type: "notice", message: `WorkMate's own tools could not be given to ${label} this time: ${err.message}` }); }
  }
  const { args, stdin, keepStdinOpen, acp: acpMode } = engineArgs(engine, { mode, config, resumeId, prompt: handoff + prompt, workspace: session.workspace, guidelines, runApproved, mcp: bridge, reminder: engineReminder({ engineLabel: label, tools: mountTools }) });
  const st = { tools: new Map(), sessionId: null, final: "", outcome: null, error: null, recorder, workspace: session.workspace, onSubDone: (rec) => keepSubagent(session, rec) };
  let launch = enforce ? sandboxed(run, session.workspace) : run;
  // Copilot always runs in the OS sandbox: writes only in the workspace (none when read-only) and its own state folder; it signs in through
  // GitHub CLI's credentials and the keychain, so those stay readable for it and nothing else changes.
  if (engine === "copilot" && sandboxAvailable(config)) {
    const box = sandboxedCommand(run.cmd, run.prefix, { workspace: session.workspace, config, extraWrite: [path.join(os.homedir(), ".copilot"), path.join(os.homedir(), ".config", "gh")], unhide: [".config/gh", "Library/Keychains"], allowRead: bridge ? [bridge.dir] : [], writeWorkspace: runApproved && mode === "agent" });
    launch = { ...run, cmd: box.cmd, prefix: box.args };
  }
  // A WorkMate tool can wait on the user (an approval, ask_user): Claude Code's MCP tool timeout is raised to match.
  const bridgeEnv = bridge && engine === "claude" ? { MCP_TOOL_TIMEOUT: String(3600_000) } : {};
  const child = reused ? host.child : spawn(launch.cmd, [...launch.prefix, ...args], { cwd: session.workspace, env: { ...childEnv(), ...run.env, ...accountEnv, ...bridgeEnv }, stdio: [stdin == null ? "ignore" : "pipe", "pipe", "pipe"], detached: true });
  if (!reused && stdin != null) { child.stdin.on("error", () => {}); if (keepStdinOpen) child.stdin.write(stdin); else child.stdin.end(stdin); }
  // An ACP engine (Antigravity): WorkMate's identity goes in as a system-prompt addition, its tools as the session's MCP
  // server, the engine's per-action questions become approval cards (or follow the run's one approval), and a resumed
  // conversation is loaded by id. When the turn's answer arrives, input is closed and the process ends.
  let acp = null;
  if (acpMode && !host) { host = engineHost({ engine, account: account?.id || null, label }); host.child = child; host.bridge = bridge; host.enforce = enforce; host.choiceKey = choiceKey; }
  // Claude Code with someone present: one process can take later turns, so it can be kept for background sub-agents.
  if (engine === "claude" && keepable && !host && keepStdinOpen && approve) { host = engineHost({ engine, account: account?.id || null, label }); Object.assign(host, { child, bridge, enforce, stream: true, perm: claudePerm, choiceKey }); }
  // Claude Code's sub-agent cards live with the process, so a card started in one turn is followed in the next.
  if (host?.stream) { host.subs(); st.subtrack = host.subSt.subtrack; st.agentSubs = host.agentSubs; }
  // This turn's view of the process: the cards' events and records go to this run.
  if (host) { host.out = (ev) => engineEmit(ev); host.keep = (rec) => keepSubagent(session, rec); }
  let turnKept = null; // resolves this turn's wait when the process is kept for background sub-agents
  // The turn is over: the process ends, unless OpenCode sub-agents still work in the background (then it is kept).
  const acpDone = () => {
    if (host && engine === "opencode" && config.engineBackground !== false && !signal?.aborted && host.running() > 0 && turnKept) { turnKept(); return; }
    try { child.stdin.end(); } catch { /* gone */ }
    setTimeout(() => stop(), 3000).unref();
  };
  if (acpMode && reused) {
    st.writeStarted = (id, p, tool) => writeStarted(st, id, p, tool);
    st.writeEnded = (id) => writeEnded(st, id);
    const approvedRun = mode === "agent" && runApproved;
    acp = host.acp;
    acp.rebind({ st, emit: (ev) => engineEmit(ev), onNotice: (message) => emit({ type: "notice", message }), onDone: () => acpDone(),
      onPermission: async (p) => { const tc = p.toolCall || {}; const opt = (kind) => (p.options || []).find((o) => o.kind === kind) || null; if (acpEffect(tc.kind) === "read") return opt("allow_once"); return approvedRun ? opt("allow_once") : opt("reject_once"); } });
    acp.nextPrompt = `${engineReminder({ engineLabel: label, tools: mountTools })}${handoff}${prompt}`;
    acp.nextSetup = { modeId: approvedRun ? ACP_WORK_MODE[engine] : "plan", modeVia: "config", model: config[`${engine}Model`] || null, effort: config[`${engine}Effort`] || null };
  } else if (acpMode) {
    st.writeStarted = (id, p, tool) => writeStarted(st, id, p, tool);
    st.writeEnded = (id) => writeEnded(st, id);
    const approvedRun = mode === "agent" && runApproved;
    acp = createAcpClient({
      write: (o) => { try { child.stdin.write(`${JSON.stringify(o)}\n`); } catch { /* gone */ } },
      setup: {
        engine, label, cwd: session.workspace, resumeId, mcpServers: acpMcpServers(BRIDGE_SERVER, bridge?.server),
        // Antigravity takes WorkMate's instructions as a system-prompt addition; OpenCode has no such channel, so they
        // travel in the message (all of them on a new conversation, a reminder on later turns), like Copilot's.
        ...(ACP_SYSTEM_PROMPT.has(engine)
          ? { systemPrompt: guidelines, prompt: handoff + prompt, fallbackPrompt: contextHandoff(session.messages, { fromIndex: 0, engineLabel: label }) + prompt }
          : { prompt: `${resumeId ? engineReminder({ engineLabel: label, tools: mountTools }) : `<workmate_instructions>\n${guidelines}\n</workmate_instructions>\n\n`}${handoff}${prompt}`, fallbackPrompt: `<workmate_instructions>\n${guidelines}\n</workmate_instructions>\n\n${contextHandoff(session.messages, { fromIndex: 0, engineLabel: label })}${prompt}` }),
        // An approved run sets the engine's working mode too: a loaded session keeps the mode it was left in, so after
        // a Plan or Ask turn it would stay read-only (seen 2026-11-17: OpenCode refused every later Agent turn's edits).
        modeId: approvedRun ? ACP_WORK_MODE[engine] : "plan", modeVia: engine === "opencode" ? "config" : "mode", model: config[`${engine}Model`] || null, effort: config[`${engine}Effort`] || null,
      },
      hooks: {
        st, emit: (ev) => engineEmit(ev), onNotice: (message) => emit({ type: "notice", message }),
        onDone: () => acpDone(),
        onChild: (p) => host.onChild(p),
        onPermission: async (p) => {
          const tc = p.toolCall || {};
          const opt = (kind) => (p.options || []).find((o) => o.kind === kind) || null;
          // Reading always passes. A change passes only under the run's approval (asked once, above): Plan/Ask mode, a
          // declined run and a run nobody could approve are read-only, so the engine is refused without asking again.
          if (acpEffect(tc.kind) === "read") return opt("allow_once");
          return approvedRun ? opt("allow_once") : opt("reject_once");
        },
      },
    });
  }
  // Claude Code's permission questions (control_request can_use_tool) become WorkMate approval cards.
  const answerControl = async (e) => {
    const r = e.request || {};
    const reply = (response) => { try { child.stdin.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: e.request_id, response } }) + "\n"); } catch { /* process gone */ } };
    if (r.subtype !== "can_use_tool") return reply({});
    const key = `${engine}:${r.tool_name}`;
    // Plan and Ask mode change nothing, whoever would approve: only reading passes. Leaving plan mode (ExitPlanMode)
    // is the engine asking to start the work, which is the person's step (they switch to Agent). Seen in the eval
    // 2026-11-16: Claude Code in Plan mode asked ExitPlanMode, then Write, and an approver said yes to both.
    if (mode !== "agent" && (r.tool_name === "ExitPlanMode" || engineEffect(engine, r.tool_name) !== "read")) {
      return reply({ behavior: "deny", message: `This task is in ${mode === "plan" ? "Plan" : "Ask"} mode in WorkMate: nothing may be changed. ${mode === "plan" ? "Give the plan as your answer and stop; the user switches to Agent mode to run it." : "Answer from what you can read."}` });
    }
    if (allowed.has(key)) return reply({ behavior: "allow", updatedInput: r.input });
    if (!approve) return reply({ behavior: "deny", message: "Nobody is here to approve this action in WorkMate." });
    // A question a sub-agent asks says so: the card names it (the request carries the sub-agent's id).
    const sub = r.agent_id && st.agentSubs?.get(r.agent_id);
    const who = (sub && st.subtrack?.label(sub)) || (r.agent_id ? `${label}'s sub-agent` : null);
    const answer = await waitsOnPerson(approve)({ id: e.request_id, name: `${label} · ${r.display_name || r.tool_name}`, key, effect: engineEffect(engine, r.tool_name), args: r.input || {}, ...(who ? { who } : {}) });
    if (answer === "always") remember(key);
    reply(answer === true || answer === "always" ? { behavior: "allow", updatedInput: r.input } : { behavior: "deny", message: "The user declined this action in WorkMate. Adapt rather than retrying it unchanged." });
  };
  // Claude Code with background work (a command or sub-agent running in the background) sends a result for the turn,
  // then starts a follow-up turn when the work reports back, ending with another result. Its input must stay open
  // until then: closed at the first result, the follow-up's permission questions failed ("Stream closed", recorded
  // 2026-11-12). Bounded: past the wait the input is closed anyway and the run ends.
  const bg = host?.bg || { pending: new Set(), known: new Set(), agents: new Set(), notified: 0, timer: null, said: false };
  bg.notified = 0; bg.said = false;
  const endInput = () => { clearTimeout(bg.timer); try { child.stdin.end(); } catch { /* gone */ } };
  const onResult = () => {
    // Sub-agents still working in the background, someone present: the turn ends and the process is kept (D2).
    if (host?.stream && turnKept && !signal?.aborted && agentsPending(bg)) { clearTimeout(bg.timer); turnKept(); return; }
    const more = bg.pending.size > 0 || bg.notified > 0;
    bg.notified = 0;
    if (!more) return endInput();
    if (!bg.said) { bg.said = true; emit({ type: "notice", message: `${label} is still working on something it started in the background; WorkMate keeps the line open so its questions and approvals still reach you.` }); }
    clearTimeout(bg.timer);
    const wait = config.engineBackgroundWaitMs || BACKGROUND_WAIT_MS;
    bg.timer = setTimeout(() => { emit({ type: "notice", message: `WorkMate stopped waiting after ${Math.round(wait / 60000) || 1} minute(s) for ${label}'s background work and ended the run.` }); endInput(); }, wait);
  };
  const killGroup = (sig) => { try { process.kill(-child.pid, sig); } catch { /* gone */ } };
  let stopped = false;
  const stop = () => { if (stopped) return; stopped = true; killGroup("SIGTERM"); setTimeout(() => killGroup("SIGKILL"), KILL_GRACE_MS).unref(); };
  signal?.addEventListener("abort", stop, { once: true });
  if (host) { host.stop = stop; host.acp = acp; }
  if (acp) { signal?.addEventListener("abort", () => acp.cancel(), { once: true }); (reused ? acp.next(acp.nextPrompt, acp.nextSetup) : acp.start()).catch((err) => { st.error = err.message; stop(); }); }
  // Limits are WorkMate's decisions and said as such; the engine's reply to being ended must not replace them (acp fail()).
  const maxMin = config.engineMaxMinutes || DEFAULT_MAX_MINUTES, idleMin = config.engineIdleMinutes || DEFAULT_IDLE_MINUTES;
  const clock = host || { heard: Date.now() };
  clock.heard = Date.now();
  const limit = setTimeout(() => { st.error = st.error || `WorkMate ended ${label}'s run at its ${maxMin}-minute limit (Settings → engineMaxMinutes). Its work so far is kept; say "continue" to go on.`; stop(); }, maxMin * 60000);
  const idle = setInterval(() => {
    if (waiting.n > 0) { clock.heard = Date.now(); return; }
    if (Date.now() - clock.heard > idleMin * 60000) { st.error = st.error || `${label} sent nothing for ${idleMin} minutes, so WorkMate ended the run as stalled. Its work so far is kept; say "continue" to go on.`; stop(); }
  }, Math.min(30000, idleMin * 60000)).unref();
  // A call to WorkMate's own tools is shown once, by WorkMate (with who allowed it); the engine's report of it is dropped.
  const bridged = new Set();
  // WorkBuddy keeps its list on disk: a conversation that goes on starts from what is there.
  const stored = engine === "workbuddy" && resumeId ? storedTasks({ ...run.env, ...accountEnv }.CODEBUDDY_CONFIG_DIR, resumeId) : null;
  if (stored && JSON.stringify(stored) !== JSON.stringify(session.todos)) { session.todos = stored; emit({ type: "todos", todos: stored }); }
  const taskList = engineTaskList({ todos: session.todos, resumed: Boolean(resumeId) });
  const engineEmit = (ev) => {
    if (/^(tool_|sub)/.test(ev.type)) st.acted = true; // this turn did something (WorkMate's own tools too)
    if (ev.type === "tool_call" && isBridgeToolName(ev.name)) { bridged.add(ev.id); return; }
    // An engine's own task list is shown and kept with the task, like WorkMate's todo_write (a reload showed none).
    if (ev.type === "tool_call") { const todos = todosFromEngineTool(ev.name, ev.args); if (todos) { emit(ev); ev = { type: "todos", todos }; } }
    if (ev.type === "tool_call") taskList.call(ev);
    if (ev.type === "tool_result") { const todos = taskList.result(ev); if (todos) { session.todos = todos; emit({ type: "todos", todos }); } }
    if (ev.type === "todos" && Array.isArray(ev.todos)) session.todos = ev.todos;
    if (host && ev.type === "tool_call" && ev.name === "subagent") host.subCalls.push({ id: ev.id, description: String(ev.args?.description || ""), prompt: ev.args?.prompt, agent: ev.args?.agent, background: ev.args?.background === true });
    if ((ev.type === "tool_result" || ev.type === "tool_info") && bridged.has(ev.id)) return;
    emit(ev);
  };
  // One line of a stream engine's output, in this turn. On a reused Claude Code process, lines before this turn's
  // message comes back (isReplay: --replay-user-messages) are its own follow-up turn, shown here but not ending the
  // turn; the result after the echo does.
  let echoed = !reused;
  const onLine = (e) => {
    if (e.type === "control_request") { answerControl(e); return; }
    // Only work run in the background starts a follow-up turn; a foreground sub-agent reports inside its own turn.
    trackBackground(bg, e);
    if (!echoed && e.type === "user" && e.isReplay) {
      echoed = true;
      if (st.final) { session.messages.splice(-1, 0, { role: "assistant", content: st.final }); st.final = ""; } // its follow-up came before this message
    }
    try { translate(engine, e, st, engineEmit); } catch { /* a line we do not understand */ }
    if (keepStdinOpen && e.type === "result" && echoed) onResult();
    if (engine === "copilot" && e.type === "result") setTimeout(() => stop(), 4000).unref(); // the CLI can linger after its result (live run); end it, the turn is complete
  };
  if (host?.stream) host.line = onLine;
  // A reused Claude Code process: what it said by itself meanwhile is shown first. A follow-up turn WorkMate started
  // for it (note) is just that; a person's turn then sends their message.
  if (reused && host.stream) {
    const held = host.queue.splice(0), followUp = note === "background_reports" && host.queueReady;
    host.queueReady = false;
    if (followUp) echoed = true;
    for (const e of held) onLine(e);
    if (!followUp) { try { child.stdin.write(stdin); } catch { /* gone: the close below ends the turn */ } }
  }
  let buf = "", stderr = "";
  if (!reused) child.stdout.on("data", (d) => {
    clock.heard = Date.now();
    buf += d;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
      if (!line.startsWith("{")) continue;
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      if (acp) { acp.feed(e); continue; }
      if (host?.stream) { host.line(e); continue; } // this turn's onLine, or the background reader between turns
      onLine(e);
    }
  });
  if (!reused) child.stderr.on("data", (d) => { stderr = (stderr + d).slice(-4000); });
  if (!reused && host) child.once("close", () => { if (!host.ended) host.shutdown("exited", host.running() ? `${label} ended while sub-agents were still working.` : undefined); });
  const exitCode = await new Promise((resolve) => {
    if (reused && (host.ended || child.exitCode !== null)) return resolve(child.exitCode ?? -1);
    const onErr = (err) => { st.error = err.message; done(-1); };
    const onClose = (code, sig) => done(code ?? (sig === "SIGKILL" ? 137 : sig));
    const done = (v) => { child.off("error", onErr); child.off("close", onClose); turnKept = null; resolve(v); };
    turnKept = () => done("kept");
    child.on("error", onErr); child.on("close", onClose);
  });
  const kept = exitCode === "kept";
  if (!kept) bridge?.close();
  clearTimeout(limit);
  clearInterval(idle);
  clearTimeout(bg.timer);
  signal?.removeEventListener("abort", stop);
  if (!kept) st.subtrack?.endAll(signal?.aborted ? "aborted" : "unknown"); // kept: Claude Code's cards are the process's, still working
  if (host && !kept && !host.ended) { host.subSt.subtrack?.endAll(signal?.aborted ? "aborted" : "unknown"); host.ended = true; liveHosts.delete(session.id); }
  if (kept) {
    const n = host.running();
    host.toBackground(session.id, { maxMin, idleMin });
    emit({ type: "notice", message: `${label} goes on with ${n} sub-agent${n === 1 ? "" : "s"} in the background. You can keep talking to it; their cards update as they work, and their reports reach it.` });
  }
  if (st.final) session.messages.push({ role: "assistant", content: st.final });
  // upto: how much of the conversation this engine has seen, so its next turn gets only what came after.
  if (st.sessionId) session.engineSession = { engine, account: account?.id || null, id: st.sessionId, upto: session.messages.length };
  if (engine === "codex" && st.sessionId && !st.model) {
    const ran = codexThreadModel((accountEnv.CODEX_HOME || run.env?.CODEX_HOME || process.env.CODEX_HOME || path.join(os.homedir(), ".codex")), st.sessionId);
    if (ran) { st.model = ran.model; emit({ type: "diagnostic", kind: "engine_model", engine, model: ran.model, effort: ran.effort || undefined }); }
  }
  // A write still open (the engine stopped mid-tool) is read as it was left; the kernel then settles the changes.
  for (const id of [...(st.writes?.keys() || [])]) writeEnded(st, id);
  if (signal?.aborted) { persist(); return "aborted"; }
  // The program ended normally but nothing it printed was understood: its output format has likely changed. Said plainly,
  // instead of a silent empty answer.
  if (exitCode === 0 && !st.outcome && !st.final && !st.error) {
    emit({ type: "error", message: `WorkMate could not read ${label}'s output${version ? ` (${version})` : ""}: it ended normally, but none of what it printed matched the format WorkMate knows${TESTED_VERSIONS[engine] ? ` (checked with ${TESTED_VERSIONS[engine].join(" to ")})` : ""}. Its output format may have changed; check for a WorkMate update or use another engine for now.` });
    emit({ type: "diagnostic", kind: "engine_unreadable", engine, version: version || null });
    persist();
    return "error";
  }
  // With nobody present, "completed" without a step and without an answer, or with only a notice that the quota or the
  // sign-in is gone, is a failure: an automation then goes on to its backup agent.
  if (!ask && !kept && !st.acted && st.outcome === "completed" && !st.error) {
    const said = String(st.final || "").trim();
    if (!said) st.error = `${label} ended without doing anything or giving an answer`;
    else if (said.length <= 400 && (SPENT.test(said) || /\bnot (signed|logged) in\b|authentication (is )?(required|failed)|please sign in (again|to continue)/i.test(said))) st.error = said;
  }
  const failed = st.outcome !== "completed" || st.error;
  const ranModel = st.model || chosenModel;
  if (failed) {
    for (const [id, t] of st.tools) if (t?.shown === false) emit({ type: "tool_info", id: String(id) }); // announced, never shown: it may have run
    const why = st.error || stderr.trim().split("\n").filter((l) => !/Reading additional input from stdin/.test(l)).slice(-2).join(" ") || `exited with code ${exitCode}`;
    const kind = classifyModelError(why);
    // Kept under what was chosen (what the picker lists: "sonnet", "Gemini 4 Hydrogen") and what really ran.
    if (kind) for (const m of new Set([chosenModel, st.model].filter(Boolean))) recordModelProblem(engine, account?.id, m, kind, why);
    emit({ type: "error", message: explainEngineError(engine, why) });
    persist();
    return "error";
  }
  if (ranModel) clearModelProblem(engine, account?.id, ranModel);
  if (chosenModel && chosenModel !== ranModel) clearModelProblem(engine, account?.id, chosenModel);
  persist();
  return "completed";
}

const STRUCTURED_COMPACT_PROMPT = [
  "Summarize our conversation so far as a concise, faithful continuation checkpoint for a fresh session.",
  "Do NOT run any tools, commands, or file edits; answer in plain text only.",
  "Include:",
  "1. GOAL: The user's main objective and current task.",
  "2. DONE: Key actions completed, files created/modified (exact paths), and verified test results.",
  "3. DECISIONS: Important constraints, user preferences, and technical decisions.",
  "4. STATE: Current blockers, pending work, or exact next steps.",
  "5. FACTS: Critical IDs, numbers, commands, or error messages needed to continue.",
  "Keep it under 600 words and preserve exact file paths, identifiers, and figures.",
].join("\n");

/**
 * Trigger Codex's native context compaction (`thread/compact/start`) over `codex app-server` JSON-RPC.
 */
export async function compactCodexThread({ run, sessionId, cwd = process.cwd(), env = {}, timeoutMs = 120000, signal } = {}) {
  if (!run?.cmd) return { ok: false, error: "Codex is not installed (or not found)." };
  if (!sessionId) return { ok: false, error: "No active Codex thread to compact." };
  return await new Promise((resolve) => {
    const child = spawn(run.cmd, [...(run.prefix || []), "app-server"], {
      cwd,
      env: { ...childEnv(), ...(run.env || {}), ...env },
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });
    let settled = false;
    let buf = "";
    let stderr = "";
    let compactAcked = false;
    const killGroup = (sig) => { try { process.kill(-child.pid, sig); } catch { /* gone */ } };
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      try { child.stdin.end(); } catch { /* gone */ }
      killGroup("SIGTERM");
      setTimeout(() => killGroup("SIGKILL"), KILL_GRACE_MS).unref();
    };
    const finish = (res) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(res);
    };
    const send = (obj) => { try { child.stdin.write(`${JSON.stringify(obj)}\n`); } catch { /* gone */ } };
    const onAbort = () => finish({ ok: false, error: "Compaction cancelled." });
    if (signal?.aborted) return finish({ ok: false, error: "Compaction cancelled." });
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => finish({ ok: false, error: "Codex native compaction timed out." }), timeoutMs);
    timer.unref?.();
    child.on("error", (err) => finish({ ok: false, error: err.message }));
    child.stderr.on("data", (d) => { stderr = (stderr + d).slice(-2000); });
    child.stdout.on("data", (d) => {
      buf += d;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith("{")) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id === 1) {
          if (msg.error) return finish({ ok: false, error: msg.error.message || "Codex initialize failed" });
          send({ jsonrpc: "2.0", method: "initialized", params: {} });
          send({ jsonrpc: "2.0", id: 2, method: "thread/resume", params: { threadId: sessionId } });
        } else if (msg.id === 2) {
          if (msg.error) return finish({ ok: false, error: msg.error.message || "Codex thread/resume failed" });
          send({ jsonrpc: "2.0", id: 3, method: "thread/compact/start", params: { threadId: sessionId } });
        } else if (msg.id === 3) {
          if (msg.error) return finish({ ok: false, error: msg.error.message || "Codex thread/compact/start failed" });
          compactAcked = true;
        } else if (msg.method === "thread/compacted" || (compactAcked && msg.method === "turn/completed")) {
          return finish({ ok: true });
        } else if (msg.method === "error" && msg.params?.message) {
          return finish({ ok: false, error: String(msg.params.message) });
        }
      }
    });
    child.on("close", (code) => {
      if (settled) return;
      if (compactAcked && code === 0) return finish({ ok: true });
      finish({ ok: false, error: stderr.trim() || `Codex app-server exited with code ${code}` });
    });
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "workmate", version: "1.0.0" } } });
  });
}

function archiveAndReplaceMessages(session, summary, { by = "workmate" } = {}) {
  const before = contextSize(session.messages || []);
  const msgs = session.messages || [];
  const keepTail = msgs.length > 4 ? 2 : 0;
  const head = keepTail ? msgs.slice(0, msgs.length - keepTail) : msgs.slice();
  const tail = keepTail ? msgs.slice(msgs.length - keepTail) : [];
  const now = new Date();
  const dir = path.join(userDir(), "sessions", "archive");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const archive = path.join(dir, `${session.id || "session"}-${now.toISOString().replace(/[:.]/g, "-")}.json`);
  fs.writeFileSync(archive, stringifyRedacted(head, 1), { mode: 0o600 });
  const note = {
    role: "user",
    compacted: true,
    meta: { by, kind: "compaction", replaced: head.length, archive: path.basename(archive) },
    content: `[Summary of the earlier conversation, written to save context. It replaces ${head.length} earlier messages; any newer messages follow verbatim.]\n\n${summary}`,
  };
  const ack = { role: "assistant", content: "Understood. I will continue from this summary." };
  session.messages = [note, ack, ...tail];
  const after = contextSize(session.messages);
  (session.compactions ||= []).push({ at: now.toISOString(), replaced: head.length, before, after, archive: path.basename(archive) });
  return { replaced: head.length, before, after, archive: path.basename(archive) };
}

/**
 * Compact an external engine session.
 * - Native compaction: Codex (`thread/compact/start`), Claude Code (`/compact`), WorkBuddy (`/compact`).
 * - Structured compaction + fresh session reset: Antigravity, Copilot, OpenCode (or any engine without an active session yet).
 */
export async function compactEngineSession({
  engine,
  session,
  config = {},
  instructions = "",
  signal,
  account = null,
  accountEnv = {},
  chat = null,
  emit = () => {},
  runTurn = runEngineTurn,
  compactCodex = compactCodexThread,
}) {
  const label = ENGINES[engine]?.label || engine;
  const sameSession = session.engineSession?.engine === engine
    && (session.engineSession.account || null) === (account?.id || null)
    && Boolean(session.engineSession.id);
  const hasHistory = Array.isArray(session.messages) && session.messages.length > 0;
  if (!sameSession && !hasHistory) return { ok: false, empty: true, message: "Nothing to compact yet." };

  // 1. Native Codex compaction via app-server JSON-RPC
  if (engine === "codex" && sameSession) {
    const run = resolveCommand("codex", config);
    if (!run && compactCodex === compactCodexThread) return { ok: false, error: `${label} is not installed (or not found).` };
    const res = await compactCodex({ run, sessionId: session.engineSession.id, cwd: session.workspace || process.cwd(), env: accountEnv, signal });
    if (!res?.ok) return { ok: false, error: res?.error || `${label} native compaction failed` };
    session.engineSession = { ...session.engineSession, upto: (session.messages || []).length };
    return { ok: true, mode: "native", message: `Compacted ${label} context natively.` };
  }

  // 2. Native Claude Code / WorkBuddy compaction via read-only `/compact` turn on the live session
  if ((engine === "claude" || engine === "workbuddy") && sameSession) {
    const scratch = { ...session, messages: [...(session.messages || [])] };
    const prompt = instructions ? `/compact ${instructions}` : "/compact";
    let lastError = "";
    const outcome = await runTurn({
      engine,
      session: scratch,
      text: prompt,
      mode: "plan",
      config,
      signal,
      account,
      accountEnv,
      persist: () => {},
      emit: (ev) => { if (ev?.type === "error" && ev.message) lastError = ev.message; },
    });
    if (outcome !== "completed") return { ok: false, error: lastError || `${label} native compaction failed` };
    if (scratch.engineSession) session.engineSession = { ...scratch.engineSession, upto: (session.messages || []).length };
    return { ok: true, mode: "native", message: `Compacted ${label} context natively.` };
  }

  // 3. Structured compaction + fresh session reset (Antigravity, Copilot, OpenCode, or no native session yet)
  const closeKeptHost = () => {
    const host = liveHosts.get(session.id);
    if (host) host.shutdown("replaced");
  };
  if (chat && hasHistory) {
    const r = await compactSession(session, { chat, config, instructions, signal });
    if (r) {
      closeKeptHost();
      session.engineSession = null;
      return {
        ok: true,
        mode: "structured",
        replaced: r.replaced,
        before: r.before,
        after: r.after,
        message: `Compacted ${label} context: ${r.replaced} earlier messages replaced by a summary (${Math.round(r.before / 1000)}k → ${Math.round(r.after / 1000)}k characters), and reset the ${label} session so the next turn starts fresh.`,
      };
    }
  }

  const scratch = { ...session, messages: [...(session.messages || [])] };
  const prompt = instructions ? `${STRUCTURED_COMPACT_PROMPT}\nFocus on preserving: ${instructions}` : STRUCTURED_COMPACT_PROMPT;
  let summary = "";
  let lastError = "";
  const outcome = await runTurn({
    engine,
    session: scratch,
    text: prompt,
    mode: "plan",
    config,
    signal,
    account,
    accountEnv,
    persist: () => {},
    emit: (ev) => {
      if (ev?.type === "text" && ev.delta) summary += ev.delta;
      if (ev?.type === "error" && ev.message) lastError = ev.message;
    },
  });
  summary = summary.trim();
  if (!summary && scratch.messages.length > (session.messages || []).length) {
    const last = scratch.messages[scratch.messages.length - 1];
    if (last?.role === "assistant" && typeof last.content === "string") summary = last.content.trim();
  }
  if (outcome !== "completed" || !summary) {
    return { ok: false, error: lastError || `${label} did not return a compaction summary` };
  }
  const res = archiveAndReplaceMessages(session, summary, { by: engine });
  closeKeptHost();
  session.engineSession = null;
  return {
    ok: true,
    mode: "structured",
    replaced: res.replaced,
    before: res.before,
    after: res.after,
    message: `Compacted ${label} context into a structured checkpoint (${res.replaced} earlier messages archived; ${Math.round(res.before / 1000)}k → ${Math.round(res.after / 1000)}k characters) and reset the ${label} session for a fresh start.`,
  };
}
