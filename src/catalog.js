// What each engine offers: its models and the reasoning effort levels each one takes, read from the engine itself so
// the composer's picker never shows a list someone typed in by hand. One source per engine (checked live 2026-11-26):
//
//   workmate     the API's model list (OpenRouter: reasoning.supported_efforts and default_effort per model)
//   claude       its stream-json "initialize" answer: the models this account has, each with its levels; an older CLI
//                that does not answer: the aliases and levels `claude --help` names
//   codex        `codex debug models`: the model catalog, with supported_reasoning_levels per model
//   antigravity  ACP (`agy acp`): session/new's "model" option and its "thought_level" option
//   opencode     ACP (`opencode acp`): the "model" option (every signed-in provider) and its "effort" option
//   copilot      ACP (`copilot --acp`) for the models; `copilot --help` for --reasoning-effort's levels
//   workbuddy    its own answer to "get_available_models" (the account's models), `--help` for the --effort levels
//
// A list that cannot be read says why (error) and the picker still accepts a typed model id. Lists are cached for a
// while: reading them starts a process (or a network request), and an ACP probe opens an empty session.
import { spawn, execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveCommand, childEnv } from "./engines.js";
import { effortOptionOf } from "./acp.js";

export const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
export const EFFORT_LABELS = { none: "None", minimal: "Minimal", low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max", ultra: "Ultra" };
const CATALOG_ENGINES = ["workmate", "claude", "codex", "antigravity", "opencode", "copilot", "workbuddy"];
const TTL_MS = 6 * 3600000;
const cache = new Map(); // key -> catalog

/** Levels in EFFORTS order, known ones only (an engine's own spelling outside the list is dropped, never guessed). */
export const sortEfforts = (list) => EFFORTS.filter((e) => (list || []).map((x) => String(x).toLowerCase()).includes(e));

/** Parse `--help` text: the levels listed after an effort flag ("(low, medium, high)" or "[possible values: …]"). */
export function effortsFromHelp(text, flag) {
  const i = String(text || "").indexOf(flag);
  if (i < 0) return [];
  const tail = text.slice(i, i + 600);
  const m = tail.match(/possible values:\s*([^\]]+)\]/i) || tail.match(/\(([a-z]+(?:\s*[,|]\s*[a-z]+)+)\)/i);
  return m ? sortEfforts(m[1].split(/[\s,|]+/)) : [];
}

/** Claude Code's model aliases as its --help names them ("e.g. 'fable', 'opus', or 'sonnet'"). */
export function claudeAliases(help) {
  const i = String(help || "").indexOf("--model <model>");
  if (i < 0) return [];
  const block = help.slice(i, i + 400).split(/\n\s*--/)[0];
  return [...new Set([...block.matchAll(/'([a-z][a-z0-9.-]*)'/g)].map((m) => m[1]))];
}

/**
 * Copilot's model list as `copilot help config` prints it (the "model" key's quoted values). Its ACP session offers only
 * "auto" (1.0.118, 2026-12-01), so without this a task could not pick a Copilot model.
 */
export function copilotConfigModels(text) {
  const i = String(text || "").search(/`model`:/);
  if (i < 0) return [];
  const out = [];
  for (const line of text.slice(i).split("\n").slice(1)) {
    const m = line.match(/^\s*-\s*"([A-Za-z0-9._:\/-]{1,80})"\s*$/);
    if (m) out.push(m[1]); else if (/^\s*`[A-Za-z]+`:/.test(line)) break;
  }
  return [...new Set(out)];
}

/** Models a --help names after --model ("Currently supported: (fast-model, balanced-model)", CodeBuddy). */
export function helpModels(help) {
  const line = String(help || "").split("\n").find((l) => /^\s*--model\b/.test(l)) || "";
  const m = line.match(/supported:\s*\(([^)]+)\)/i);
  return m ? m[1].split(/\s*,\s*/).map((x) => x.trim()).filter((x) => /^[\w.:/-]+$/.test(x)) : [];
}

/** `codex debug models` JSON → models (listed ones only; hidden ones are internal). */
export function codexModels(json) {
  const list = Array.isArray(json?.models) ? json.models : [];
  return list.filter((m) => m && typeof m.slug === "string" && m.visibility !== "hide").sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99)).map((m) => ({
    id: m.slug, name: m.display_name || m.slug, description: String(m.description || "").slice(0, 160),
    efforts: sortEfforts((m.supported_reasoning_levels || []).map((l) => (typeof l === "string" ? l : l?.effort))),
    defaultEffort: m.default_reasoning_level || null,
  }));
}

/** An OpenAI-compatible /models answer → models; OpenRouter adds reasoning.supported_efforts per model. */
export function apiModels(json) {
  const list = Array.isArray(json?.data) ? json.data : [];
  return list.filter((m) => m && typeof m.id === "string").map((m) => {
    const r = m.reasoning && typeof m.reasoning === "object" ? m.reasoning : null;
    const efforts = sortEfforts(r?.supported_efforts || []);
    const free = m.pricing && Number(m.pricing.prompt) === 0 && Number(m.pricing.completion) === 0;
    return {
      id: m.id, name: m.name || m.id, efforts, defaultEffort: r?.default_effort || null,
      ...(r?.mandatory ? { reasoningRequired: true } : {}),
      ...(m.context_length ? { context: Number(m.context_length) } : {}), ...(free ? { free: true } : {}),
    };
  }).sort((a, b) => a.name.localeCompare(b.name));
}

/** ACP session/new configOptions → { models, efforts, effortOption, current }. Grouped options are flattened. */
export function acpCatalog(configOptions = []) {
  const flat = (o) => (o?.options || []).flatMap((v) => (Array.isArray(v?.options) ? v.options : [v])).filter((v) => v && typeof v.value === "string");
  const opts = Array.isArray(configOptions) ? configOptions : [];
  const model = opts.find((o) => o?.id === "model" || o?.category === "model");
  const effort = effortOptionOf(opts);
  const seen = new Set();
  const models = flat(model).filter((v) => !seen.has(v.value) && seen.add(v.value)).map((v) => ({ id: v.value, name: v.name || v.value, ...(v.description && v.description !== v.name ? { description: String(v.description).slice(0, 160) } : {}) }));
  return { models, efforts: sortEfforts(flat(effort).map((v) => v.value)), effortOption: effort?.id || null, currentModel: model?.currentValue || null, currentEffort: effort?.currentValue || null };
}

const run = (cmd, args, env, timeout = 30000) => new Promise((resolve) => {
  execFile(cmd, args, { timeout, env: { ...childEnv(), ...env }, maxBuffer: 32 * 1024 * 1024 }, (err, out, errOut) => resolve({ ok: !err, out: String(out || ""), err: String(errOut || err?.message || "") }));
});

/** Claude Code's own model list (its answer to the "initialize" control request) -> { models, efforts, defaultModel }. */
export function claudeModels(list) {
  const rows = (Array.isArray(list) ? list : []).filter((m) => m && typeof m.value === "string");
  const levels = (m) => sortEfforts(Array.isArray(m?.supportedEffortLevels) ? m.supportedEffortLevels : []);
  const preset = rows.find((m) => m.value === "default");   // not a model: it says which one runs when none is chosen
  const models = rows.filter((m) => m !== preset).map((m) => ({ id: m.value, name: String(m.displayName || m.value).slice(0, 120), description: String(m.description || "").slice(0, 160), efforts: levels(m) }));
  const same = preset && rows.find((m) => m !== preset && m.resolvedModel && m.resolvedModel === preset.resolvedModel);
  return { models, efforts: levels(preset), defaultModel: same ? same.value : null };
}

/** WorkBuddy's own answer to "get_available_models" -> { models, signedIn }. Signed out it names only its generic "*-model" choices. */
export function workbuddyModels(list) {
  const rows = (Array.isArray(list) ? list : []).filter((m) => m && typeof m.modelId === "string" && m.modelId);
  const names = rows.map((m) => String(m.name || m.modelId));
  return {
    signedIn: rows.some((m) => !/^(fast|balanced|primary|deep)-model$/.test(m.modelId)),
    // Two models may carry one name (a free and a paid one): the id tells them apart.
    models: rows.map((m, i) => ({ id: m.modelId, name: (names.filter((n) => n === names[i]).length > 1 ? `${names[i]} (${m.modelId})` : names[i]).slice(0, 120) })),
  };
}

/** True only when Claude Code is configured in `env` (so probing never spawns `claude -p` and recreates ~/.claude/). */
export function claudeConfigured(env = process.env) {
  if (env.CLAUDE_CONFIG_DIR) return fs.existsSync(env.CLAUDE_CONFIG_DIR);
  const home = env.HOME || os.homedir();
  return ["settings.json", "settings.local.json", ".credentials.json"].some((f) => fs.existsSync(path.join(home, ".claude", f)));
}

/**
 * Ask Claude Code for its model list over stream-json: { models } or { error }. No prompt is sent, so no model is called. --safe-mode keeps the
 * user's hooks, plugins and MCP servers from starting for this; sign-in and model access stay as they are.
 * It answers in well under a second; the limit is short because a turn may be waiting for this (a CLI that stays silent falls back to --help).
 */
export function probeClaude(cmd, prefix, env, timeoutMs = 8000) {
  return probeControl(cmd, [...prefix, "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--permission-mode", "plan", "--no-session-persistence", "--safe-mode"],
    env, timeoutMs, "initialize", "models");
}

/** Ask WorkBuddy's program which models the signed-in account has: { models } or { error }. No prompt is sent, so no model is called. */
export function probeWorkbuddy(cmd, prefix, env, timeoutMs = 8000) {
  return probeControl(cmd, [...prefix, "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--permission-mode", "plan"],
    env, timeoutMs, "get_available_models", "availableModels");
}

/** One control request over stream-json in an empty folder, answered with a list under `field`. The program is stopped right after. */
function probeControl(cmd, args, env, timeoutMs, subtype, field) {
  return new Promise((resolve) => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "models-catalog-"));
    let child, buf = "", errText = "", done = false, timer = null;
    const finish = (r) => {
      if (done) return; done = true; clearTimeout(timer);
      try { if (child?.pid) process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch { /* gone */ } }
      fs.rm(cwd, { recursive: true, force: true }, () => {});
      resolve(r);
    };
    try { child = spawn(cmd, args, { cwd, env, detached: true, stdio: ["pipe", "pipe", "pipe"] }); } catch (e) { return finish({ error: `could not start it: ${e.message}` }); }
    timer = setTimeout(() => finish({ error: `no answer within ${Math.round(timeoutMs / 1000)} s` }), timeoutMs);
    child.on("error", (e) => finish({ error: `could not start it: ${e.message}` }));
    child.on("exit", (code) => finish({ error: `it exited (${code}) before answering${errText.trim() ? `: ${errText.trim().slice(-200)}` : ""}` }));
    child.stderr.on("data", (d) => { errText = (errText + d).slice(-2000); });
    child.stdin.on("error", () => {});
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      buf += d;
      if (buf.length > 2 * 1024 * 1024) return finish({ error: "its answer was too large" });
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let msg; try { msg = JSON.parse(line); } catch { continue; }
        if (msg?.type !== "control_response" || msg.response?.request_id !== "models-1") continue;
        const models = msg.response.response?.[field];
        return finish(msg.response.subtype === "success" && Array.isArray(models) ? { models } : { error: "it did not name its models" });
      }
    });
    child.stdin.write(`${JSON.stringify({ type: "control_request", request_id: "models-1", request: { subtype } })}\n`);
  });
}

/** Open an ACP session in an empty folder and read its configuration options. Sends no prompt, so no model is called. */
export function probeAcp(cmd, args, env = {}, timeoutMs = 45000) {
  return new Promise((resolve) => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "workmate-catalog-"));
    const child = spawn(cmd, args, { cwd, env: { ...childEnv(), ...env }, stdio: ["pipe", "pipe", "pipe"] });
    let buf = "", errText = "", id = 0, done = false;
    const pending = new Map();
    const finish = (r) => {
      if (done) return; done = true; clearTimeout(timer);
      try { child.kill(); } catch { /* gone */ }
      fs.rm(cwd, { recursive: true, force: true }, () => {});
      resolve(r);
    };
    const timer = setTimeout(() => finish({ error: `no answer within ${Math.round(timeoutMs / 1000)} s` }), timeoutMs);
    const request = (method, params) => new Promise((r) => { const n = ++id; pending.set(n, r); child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: n, method, params })}\n`); });
    child.on("error", (e) => finish({ error: `could not start it: ${e.message}` }));
    child.on("exit", (code) => finish({ error: `it exited (${code}) before answering${errText.trim() ? `: ${errText.trim().slice(-200)}` : ""}` }));
    child.stderr.on("data", (d) => { errText = (errText + d).slice(-2000); });
    child.stdin.on("error", () => {});
    child.stdout.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let msg; try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id !== undefined && !msg.method && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
        else if (msg.id !== undefined && msg.method) child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "WorkMate only reads the model list here" } })}\n`);
      }
    });
    (async () => {
      const init = await request("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
      if (init.error) return finish({ error: `initialize failed: ${init.error.message || ""}` });
      const s = await request("session/new", { cwd, mcpServers: [] });
      if (s.error) return finish({ error: `session/new failed: ${s.error.message || ""}` });
      finish({ configOptions: s.result?.configOptions || [] });
    })().catch((e) => finish({ error: e.message }));
  });
}

/**
 * The catalog of one engine: { engine, models: [{ id, name, efforts?, defaultEffort? }], efforts (levels when they do
 * not depend on the model), defaultModel, source, fetchedAt, error? }. deps lets tests replace the process and network.
 */
export async function engineCatalog(engine, config = {}, { fresh = false, accountKey = "", env = {}, deps = {} } = {}) {
  if (!CATALOG_ENGINES.includes(engine)) throw new Error(`unknown engine: ${engine}`);
  const key = `${engine}|${accountKey}|${engine === "workmate" ? config.apiBase : config[`${engine}Bin`] || ""}`;
  const hit = cache.get(key);
  if (!fresh && hit && Date.now() - Date.parse(hit.fetchedAt) < TTL_MS && !hit.error && !/not signed in/.test(hit.source)) return hit;
  const exec = deps.run || run;
  const acp = deps.probeAcp || probeAcp;
  const fetchImpl = deps.fetch || fetch;
  const base = { engine, models: [], efforts: [], defaultModel: null, fetchedAt: new Date().toISOString() };
  let out;
  try { out = { ...base, ...(await read()) }; } catch (e) { out = { ...base, source: base.source || "", error: String(e.message || e).slice(0, 300) }; }
  cache.set(key, out);
  return out;

  async function read() {
    if (engine === "workmate") {
      const apiBase = String(config.apiBase || "https://openrouter.ai/api/v1").replace(/\/$/, "");
      const r = await fetchImpl(`${apiBase}/models`, { headers: config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}, signal: AbortSignal.timeout(20000) });
      if (!r.ok) throw new Error(`the model list answered HTTP ${r.status}`);
      return { source: `${new URL(apiBase).host}/models`, models: apiModels(await r.json()), defaultModel: config.model || null };
    }
    const cmd = resolveCommand(engine, config);
    if (!cmd) throw new Error("not installed");
    const argv = (a) => [...cmd.prefix, ...a];
    const e = { ...cmd.env, ...env };
    if (engine === "claude") {
      const claudeEnv = { ...childEnv(), ...e };
      const live = deps.probeClaude
        ? await deps.probeClaude(cmd.cmd, cmd.prefix || [], claudeEnv)
        : claudeConfigured(claudeEnv)
          ? await probeClaude(cmd.cmd, cmd.prefix || [], claudeEnv)
          : { error: "claude is not configured (skipping live probe)" };
      const got = claudeModels(live.models);
      if (got.models.length) return { source: "claude (live)", ...got };
      const h = await exec(cmd.cmd, argv(["--help"]), e);
      if (!h.ok) throw new Error(`claude --help failed: ${h.err.slice(0, 160)}`);
      const efforts = effortsFromHelp(h.out, "--effort");
      return { source: "claude --help (its live list could not be read)", efforts, models: claudeAliases(h.out).map((a) => ({ id: a, name: a[0].toUpperCase() + a.slice(1), description: "latest model of this family", efforts })) };
    }
    if (engine === "codex") {
      const r = await exec(cmd.cmd, argv(["debug", "models"]), e, 45000);
      if (!r.ok) throw new Error(`codex debug models failed: ${r.err.slice(0, 160)}`);
      const models = codexModels(JSON.parse(r.out));
      return { source: "codex debug models", models, efforts: [] };
    }
    if (engine === "workbuddy") {
      const own = { ...childEnv(), ...e };
      const [live, h] = await Promise.all([(deps.probeWorkbuddy || probeWorkbuddy)(cmd.cmd, cmd.prefix || [], own), exec(cmd.cmd, argv(["--help"]), own)]);
      const efforts = h.ok ? effortsFromHelp(h.out, "--effort") : [];
      const got = workbuddyModels(live.models);
      if (got.models.length) return { source: got.signedIn ? "workbuddy (live)" : "workbuddy (not signed in)", efforts, models: got.models.map((m) => ({ ...m, efforts })) };
      if (!h.ok) throw new Error(`--help failed: ${h.err.slice(0, 160)}`);
      return { source: "codebuddy --help (its live list could not be read)", efforts, models: helpModels(h.out).map((id) => ({ id, name: id.replace(/-/g, " ").replace(/^./, (c) => c.toUpperCase()), efforts })) };
    }
    // ACP engines (and Copilot's model list).
    const acpArgs = engine === "copilot" ? ["--acp"] : ["acp"];
    const p = await acp(cmd.cmd, argv(acpArgs), e);
    if (p.error) throw new Error(`${engine === "copilot" ? "copilot --acp" : `${engine} acp`}: ${p.error}`);
    const c = acpCatalog(p.configOptions);
    let efforts = c.efforts;
    let models = c.models;
    if (engine === "copilot") {
      const h = await exec(cmd.cmd, argv(["--help"]), e);
      efforts = h.ok ? effortsFromHelp(h.out, "--reasoning-effort") : [];
      const cfg = await exec(cmd.cmd, argv(["help", "config"]), e);
      const listed = cfg.ok ? copilotConfigModels(cfg.out) : [];
      const have = new Set(models.map((m) => m.id));
      models = [...models, ...listed.filter((id) => !have.has(id)).map((id) => ({ id, name: id, efforts }))];
    }
    return { source: engine === "copilot" ? "copilot --acp, --help, help config" : `${engine === "antigravity" ? "agy" : engine} acp`, models, efforts, defaultModel: c.currentModel, defaultEffort: c.currentEffort && c.currentEffort !== "default" ? c.currentEffort : null };
  }
}

export const clearCatalogCache = () => cache.clear();

/** The levels a model takes in this catalog: its own list, else the engine-wide one. */
export function effortsFor(catalog, modelId) {
  const m = (catalog?.models || []).find((x) => x.id === modelId);
  return m?.efforts?.length ? m.efforts : catalog?.efforts || [];
}

/**
 * A task's choice applied to the run's configuration: { model, effort } for `engine` from session.modelChoice. WorkMate
 * takes config.model (its backups stay behind it) and config.reasoningEffort; an engine takes <engine>Model and
 * <engine>Effort, which engineArgs and the ACP setup read.
 */
export function withChoice(config, engine, choice) {
  if (!choice || typeof choice !== "object") return config;
  const out = { ...config };
  if (engine === "workmate" || !engine) {
    if (choice.model) out.model = choice.model;
    if (choice.effort) out.reasoningEffort = choice.effort;
  } else {
    if (choice.model) out[`${engine}Model`] = choice.model;
    if (choice.effort) out[`${engine}Effort`] = choice.effort;
  }
  return out;
}

/**
 * Pin what a task runs on (owner, 2026-12-02: a new task's model showed up in a task already running; "jo chale wo
 * dikhna bhi chahiye"). A task that has not chosen its own model, effort or account takes the ones this run resolved
 * (the defaults of the moment) and keeps them: changing the defaults in Settings afterwards changes new tasks only, and
 * what the task shows is what it runs. An engine left to its own default model (nothing set anywhere) is not pinned;
 * the model the engine reports is shown instead. Returns true when the task changed (the caller saves it).
 */
export function pinChoice(session, engine, config, accountId = null) {
  if (!session || session.ephemeral) return false;
  const key = engine || "workmate";
  const model = key === "workmate" ? config?.model : config?.[`${key}Model`];
  const effort = key === "workmate" ? config?.reasoningEffort : config?.[`${key}Effort`];
  const cur = { ...(session.modelChoice?.[key] || {}) };
  let changed = false;
  if (!cur.model && model) { cur.model = String(model); changed = true; }
  if (!cur.effort && effort) { cur.effort = String(effort); changed = true; }
  if (changed) session.modelChoice = { ...(session.modelChoice || {}), [key]: cur };
  // accountId is the account this run really uses (accountFor): none set, another engine's, or one since removed → pinned to it.
  if (accountId && session.account !== accountId) { session.account = accountId; changed = true; }
  return changed;
}

/**
 * Make a run's effort one the engine takes (owner, 2026-12-01: "the other agent engines conform to it"). A level the
 * engine's catalog does not list for the model becomes the nearest level it does list (ties go to the lower, cheaper
 * one), and the run is told. ACP engines do this themselves at the session (acp.js); this covers the command-line
 * ones, which would otherwise refuse the run or silently ignore the flag. With no catalog, or a catalog that lists no
 * levels, the level is passed as set: the engine is the judge then. Returns { config, notice }.
 */
export function conformChoice(engine, config, catalog, label = engine) {
  const key = `${engine}Effort`;
  const want = String(config?.[key] || "").toLowerCase();
  if (!want || !catalog || catalog.error) return { config, notice: "" };
  const offered = effortsFor(catalog, config[`${engine}Model`] || catalog.defaultModel || "");
  if (!offered.length || offered.includes(want)) return { config, notice: "" };
  const rank = (e) => EFFORTS.indexOf(e);
  const near = [...offered].sort((a, b) => Math.abs(rank(a) - rank(want)) - Math.abs(rank(b) - rank(want)) || rank(a) - rank(b))[0];
  return { config: { ...config, [key]: near }, notice: `${label} does not take reasoning effort "${want}"${config[`${engine}Model`] ? ` for ${config[`${engine}Model`]}` : ""} (it offers ${offered.join(", ")}); this run uses "${near}".` };
}

/** Validate a { engine, model, effort } change for a task. Returns the cleaned value; throws on bad input. */
export function cleanChoice(v) {
  if (!v || typeof v !== "object") throw new Error("modelChoice must be { engine, model, effort }");
  if (!CATALOG_ENGINES.includes(v.engine)) throw new Error(`modelChoice.engine must be one of ${CATALOG_ENGINES.join(", ")}`);
  const model = v.model == null ? "" : String(v.model).trim();
  if (model.length > 200 || /[\u0000-\u001f]/.test(model)) throw new Error("modelChoice.model is not a model id");
  const effort = v.effort == null ? "" : String(v.effort).trim().toLowerCase();
  if (effort && !EFFORTS.includes(effort)) throw new Error(`modelChoice.effort must be one of ${EFFORTS.join(", ")}`);
  return { engine: v.engine, model, effort };
}
