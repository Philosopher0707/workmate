// Models an engine refused on an account, remembered (owner, 2026-12-01: any model, any provider, per task, and it
// must work well). Engines list models an account cannot use: Codex offers gpt-6.2-sol to a ChatGPT sign-in that
// refuses it, OpenCode lists an Ollama cloud model its proxy cannot stream, a free tier runs out. The engine's own
// refusal is the only reliable signal, so it is kept per engine + account + model: the picker marks the model and the
// next run on it is warned first. A run that works on the model forgets it. Never blocks: the account may change.
import path from "node:path";
import { userDir, readJsonFile, writeJsonFile } from "./config.js";

const file = () => path.join(userDir(), "model-problems.json");
// How long a refusal is believed: a model the plan does not include stays out for two weeks; a used-up limit resets.
const TTL = { unsupported: 14 * 86400000, limit: 6 * 3600000 };
const MAX = 200;

/** What kind of refusal an engine's error is: "unsupported" (this account cannot use the model), "limit", or null. */
export function classifyModelError(message) {
  const m = String(message || "");
  if (/usage limit|quota|rate limit reached|limit reached|insufficient (credits|quota)|out of credits/i.test(m)) return "limit";
  if (/not supported when using|model .{0,80}(is )?not (supported|available|found)|does not offer the model|unknown model|invalid model|no such model|not have access to (the )?model|streaming is not supported/i.test(m)) return "unsupported";
  return null;
}

const key = (engine, account, model) => `${engine}|${account || ""}|${String(model).toLowerCase()}`;
const load = () => { const d = readJsonFile(file(), {}); return d && typeof d === "object" && !Array.isArray(d) ? d : {}; };

export function recordModelProblem(engine, account, model, kind, reason, now = Date.now()) {
  if (!model || !TTL[kind]) return;
  const d = load();
  d[key(engine, account, model)] = { engine, account: account || null, model: String(model), kind, reason: String(reason || "").slice(0, 300), at: new Date(now).toISOString() };
  const keep = Object.entries(d).sort((a, b) => Date.parse(b[1].at) - Date.parse(a[1].at)).slice(0, MAX);
  writeJsonFile(file(), Object.fromEntries(keep));
}

export function clearModelProblem(engine, account, model) {
  if (!model) return;
  const d = load(); const k = key(engine, account, model);
  if (d[k]) { delete d[k]; writeJsonFile(file(), d); }
}

const live = (p, now) => p && now - Date.parse(p.at) < (TTL[p.kind] || 0);

/** The remembered refusal of this model on this account, if still believed; else null. */
export function modelProblem(engine, account, model, now = Date.now()) {
  if (!model) return null;
  const p = load()[key(engine, account, model)];
  return live(p, now) ? p : null;
}

/** A catalog with each model's remembered refusal attached (model.problem = { kind, reason, at }). */
export function withProblems(catalog, engine, account, now = Date.now()) {
  if (!catalog?.models?.length) return catalog;
  const d = load();
  return { ...catalog, models: catalog.models.map((m) => { const p = d[key(engine, account, m.id)]; return live(p, now) ? { ...m, problem: { kind: p.kind, reason: p.reason, at: p.at } } : m; }) };
}
