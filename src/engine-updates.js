// Engine updates: keep the coding agents WorkMate wraps (Claude Code, Codex, Copilot, Antigravity, OpenCode) current
// from inside the app. How an engine is updated follows how it was installed, read from where its program really lives:
//
//   the engine's own updater   copilot (`copilot update`), antigravity (`agy update`): they download into their own
//                              folder and decide the version that runs, so they go first
//   Homebrew cask / formula    .../Caskroom/<cask>/... or .../Cellar/<formula>/...: `brew upgrade`
//   npm global package         .../lib/node_modules/<pkg>/...: `npm install -g <pkg>@latest`
//   WorkBuddy                  ships inside the WorkBuddy app, which updates it
//
// The newest version comes from the same place (Homebrew's index after `brew update`, npm's registry) and is compared
// with the version the engine itself reports. Antigravity has no way to ask, so its updater simply runs once a day.
// An engine is never updated while a task uses it. One update at a time (Homebrew holds a lock). Never throws on a
// failed check or update: the record says what went wrong.
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { userDir } from "./config.js";
import { detectEngines, resolveCommand, childEnv, forgetEngineVersions } from "./engines.js";
import { parseVersion, compareVersions, findOnPath } from "./vendor/engine_facts.mjs";
import { logEvent } from "./log.js";

const DAY = 24 * 3600000;
const CHECK_TIMEOUT_MS = 120000;
const UPDATE_TIMEOUT_MS = 10 * 60000;
const SELF_UPDATE = { copilot: ["update"], antigravity: ["update"] };
const NO_CHECK = new Set(["antigravity"]); // its updater is the only way to learn of a newer version
const cacheFile = () => path.join(userDir(), "engine-updates.json");

const pathDirs = () => childEnv().PATH.split(":");
export const brewBin = () => ["/opt/homebrew/bin/brew", "/usr/local/bin/brew"].find((p) => fs.existsSync(p)) || findOnPath("brew", pathDirs());
const npmBin = () => findOnPath("npm", pathDirs());

/** Run a program; resolves { ok, out, err, code } (never rejects). */
export function runProgram(cmd, args, { timeout = CHECK_TIMEOUT_MS, env = {} } = {}) {
  return new Promise((resolve) => {
    const child = execFile(cmd, args, { timeout, maxBuffer: 8 * 1024 * 1024, env: { ...childEnv(), NONINTERACTIVE: "1", ...env } }, (err, out, stderr) => {
      resolve({ ok: !err, out: String(out || ""), err: String(stderr || err?.message || ""), code: err ? (err.code ?? err.signal ?? 1) : 0 });
    });
    child.stdin?.end();
  });
}

/** How this engine is updated, from where its program really lives. */
export function howToUpdate(id, cmdPath) {
  if (id === "workbuddy") return { via: "app", note: "updated by the WorkBuddy app" };
  if (!cmdPath) return { via: "none", note: "not installed" };
  let real = cmdPath;
  try { real = fs.realpathSync(cmdPath); } catch { /* keep the path as given */ }
  const cask = /\/Caskroom\/([^/]+)\//.exec(real)?.[1];
  const formula = /\/Cellar\/([^/]+)\//.exec(real)?.[1];
  const pkg = /\/lib\/node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(real)?.[1];
  const brew = cask ? { brewCask: cask } : formula ? { brewFormula: formula } : {};
  if (SELF_UPDATE[id]) return { via: "self", args: SELF_UPDATE[id], ...brew }; // Homebrew's index still tells the newest version
  if (cask) return { via: "brew", ...brew };
  if (formula) return { via: "brew", ...brew };
  if (pkg) return { via: "npm", npmPackage: pkg };
  return { via: "none", note: "installed in a way WorkMate cannot update; update it the way you installed it" };
}

const readCache = () => { try { return JSON.parse(fs.readFileSync(cacheFile(), "utf8")); } catch { return { checkedAt: 0, engines: {} }; } };
const writeCache = (rec) => { try { fs.mkdirSync(path.dirname(cacheFile()), { recursive: true }); fs.writeFileSync(cacheFile(), JSON.stringify(rec, null, 1), { mode: 0o600 }); } catch { /* best effort */ } };
const versionOf = (text) => { const v = parseVersion(text); return v ? v.join(".") : null; };
const behind = (installed, latest) => { try { return Boolean(installed && latest) && compareVersions(installed, latest) < 0; } catch { return false; } };

/** The newest versions Homebrew knows for these names (after refreshing its index). { name: version } */
async function brewLatest(names, run, brew) {
  if (!brew || !names.length) return { latest: {}, error: names.length ? "Homebrew not found" : null };
  await run(brew, ["update", "--quiet"], { timeout: CHECK_TIMEOUT_MS });
  const r = await run(brew, ["info", "--json=v2", ...names], { timeout: 60000, env: { HOMEBREW_NO_AUTO_UPDATE: "1" } });
  if (!r.ok) return { latest: {}, error: `brew info: ${r.err.trim().split("\n").pop()?.slice(0, 160)}` };
  try {
    const d = JSON.parse(r.out);
    const latest = {};
    for (const c of d.casks || []) latest[c.token] = c.version;
    for (const f of d.formulae || []) latest[f.name] = f.versions?.stable;
    return { latest, error: null };
  } catch (err) { return { latest: {}, error: `brew info: ${err.message}` }; }
}

/**
 * Check every installed engine for a newer version. Cached for a day unless `force`. `run` is injectable for tests.
 * Returns { checkedAt, engines: { id: { label, installed, latest, via, behind, canUpdate, note, error } } }.
 */
export async function checkEngineUpdates(config = {}, { force = false, now = Date.now(), run = runProgram, engines, brew = brewBin() } = {}) {
  const old = readCache();
  if (!force && old.checkedAt && now - old.checkedAt < DAY) return old;
  const list = engines || await detectEngines(config, { fresh: true });
  const rows = {};
  for (const e of list) {
    if (!e.available) continue;
    const plan = howToUpdate(e.id, resolveCommand(e.id, config)?.cmd);
    rows[e.id] = { label: e.label, installed: versionOf(e.version), latest: null, ...plan, canUpdate: ["self", "brew", "npm"].includes(plan.via), error: null };
  }
  const names = Object.values(rows).map((r) => r.brewCask || r.brewFormula).filter(Boolean);
  const fromBrew = await brewLatest(names, run, brew);
  for (const [id, r] of Object.entries(rows)) {
    const name = r.brewCask || r.brewFormula;
    if (name) { r.latest = versionOf(fromBrew.latest[name]); if (!r.latest) r.error = fromBrew.error || `Homebrew does not know ${name}`; }
    else if (r.npmPackage) {
      const v = await run(npmBin() || "npm", ["view", r.npmPackage, "version"], { timeout: 60000 });
      r.latest = v.ok ? versionOf(v.out) : null;
      if (!r.latest) r.error = `npm view: ${v.err.trim().slice(0, 160)}`;
    } else if (NO_CHECK.has(id)) r.note = "no way to ask for the newest version; its updater runs once a day";
    r.behind = behind(r.installed, r.latest);
  }
  const rec = { checkedAt: now, engines: rows };
  writeCache(rec);
  return rec;
}

/** The last check, without asking anyone (for the page). */
export const lastEngineCheck = () => readCache();

/** The version this one engine reports now (its own --version; no other engine is started). */
async function versionNow(id, config) {
  const run = resolveCommand(id, config);
  if (!run) return null;
  const r = await runProgram(run.cmd, [...run.prefix, "--version"], { timeout: 20000, env: run.env });
  return r.ok ? versionOf(r.out) : null;
}

let updating = null; // the engine being updated now
export const engineUpdating = () => updating;

/**
 * Update one engine now. `inUse(id)` says whether a task uses it (then nothing happens).
 * Returns { ok, engine, before, after, changed, message }.
 */
/**
 * What an update changed in the engine's own defaults (its default model and reasoning effort), read from the engine
 * before and after. Antigravity 1.5.21 moved its default effort from medium to high and every task got slower
 * (2026-12-01): a silent change like that is now said. Returns a sentence, or "" when nothing changed or it cannot tell.
 */
export function defaultsChanged(before, after, label = "it") {
  if (!before || !after || before.error || after.error) return "";
  const out = [];
  if (before.defaultEffort && after.defaultEffort && before.defaultEffort !== after.defaultEffort) out.push(`reasoning effort ${before.defaultEffort} → ${after.defaultEffort}`);
  if (before.defaultModel && after.defaultModel && before.defaultModel !== after.defaultModel) out.push(`model ${before.defaultModel} → ${after.defaultModel}`);
  return out.length ? `${label} now defaults to a different ${out.join(" and ")}; tasks that leave it on the default use the new one (set it under Settings to keep the old).` : "";
}

const CATALOGED = new Set(["claude", "codex", "copilot", "antigravity", "opencode"]);
const defaultCatalog = async (id, config, fresh) => (await import("./catalog.js")).engineCatalog(id, config, { fresh });

export async function updateEngine(id, config = {}, { inUse = () => false, run = runProgram, brew = brewBin(), catalog = defaultCatalog } = {}) {
  if (updating) return { ok: false, engine: id, message: `another engine (${updating}) is being updated; try again in a minute` };
  if (inUse(id)) return { ok: false, engine: id, busy: true, message: "a task is using it; it is updated when that task ends" };
  const cmd = resolveCommand(id, config)?.cmd;
  const plan = howToUpdate(id, cmd);
  let program, args;
  if (plan.via === "self") { program = cmd; args = plan.args; }
  else if (plan.via === "brew" && brew) { program = brew; args = plan.brewCask ? ["upgrade", "--cask", "--greedy", plan.brewCask] : ["upgrade", plan.brewFormula]; }
  else if (plan.via === "npm") { program = npmBin() || "npm"; args = ["install", "-g", `${plan.npmPackage}@latest`]; }
  else return { ok: false, engine: id, message: plan.note || "WorkMate cannot update it" };
  updating = id;
  try {
    const before = await versionNow(id, config);
    const catBefore = CATALOGED.has(id) ? await catalog(id, config, false).catch(() => null) : null;
    const r = await run(program, args, { timeout: UPDATE_TIMEOUT_MS });
    forgetEngineVersions();
    detectEngines(config, { fresh: true }).catch(() => {}); // the page shows the new version
    const after = await versionNow(id, config);
    const changed = Boolean(before && after && before !== after);
    const shift = r.ok && changed && catBefore ? defaultsChanged(catBefore, await catalog(id, config, true).catch(() => null), "It") : "";
    const message = r.ok ? (changed ? `updated ${before} → ${after}${shift ? `. ${shift}` : ""}` : `already the newest it can get (${after || before || "version unknown"})`)
      : `the update failed: ${(r.err || r.out).trim().split("\n").slice(-3).join(" ").slice(0, 300)}`;
    logEvent(r.ok ? "info" : "warn", "engine_update", { engine: id, via: plan.via, before, after, ok: r.ok, message });
    // Keep the page's record true without asking the registries again.
    const rec = readCache();
    if (rec.engines?.[id]) { rec.engines[id].installed = after || rec.engines[id].installed; rec.engines[id].behind = behind(rec.engines[id].installed, rec.engines[id].latest); writeCache(rec); }
    return { ok: r.ok, engine: id, before, after, changed, message, defaultsChanged: Boolean(shift) };
  } finally { updating = null; }
}

/**
 * The daily pass: check, then update every engine that is behind and not in use (Antigravity's updater always runs,
 * since it cannot be asked). Returns { done, waiting }: the updates made or failed (the caller tells the person) and
 * the engines skipped because a task used them (the caller tries again soon).
 */
export async function autoUpdateEngines(config = {}, { inUse = () => false, run = runProgram, now = Date.now(), brew = brewBin(), engines, catalog = defaultCatalog } = {}) {
  const rec = await checkEngineUpdates(config, { run, now, brew, engines });
  const done = [], waiting = [];
  for (const [id, r] of Object.entries(rec.engines || {})) {
    if (!r.canUpdate || !(r.behind || NO_CHECK.has(id))) continue;
    if (NO_CHECK.has(id) && now - (r.selfRanAt || 0) < DAY) continue;
    const u = await updateEngine(id, config, { inUse, run, brew, catalog });
    if (NO_CHECK.has(id) && !u.busy) { const c = readCache(); if (c.engines?.[id]) { c.engines[id].selfRanAt = now; writeCache(c); } }
    if (u.busy) waiting.push(id);
    else if (u.changed || !u.ok) done.push({ ...u, label: r.label });
  }
  return { done, waiting };
}
