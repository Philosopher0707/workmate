// What runs used and cost, kept in one small file per day (~/.workmate/usage/YYYY-MM-DD.ndjson, local date), so the daily
// spend limit and the usage view read a few lines instead of every task. One line per run, written when the run ends.
import fs from "node:fs";
import path from "node:path";
import { userDir } from "./config.js";

const dir = () => path.join(userDir(), "usage");
export const localDay = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const fileFor = (day) => path.join(dir(), `${day}.ndjson`);

/** Add one run's numbers to today's file. Never throws: a failed write must not fail a run. */
export function recordUsage(entry, now = new Date()) {
  try {
    fs.mkdirSync(dir(), { recursive: true, mode: 0o700 });
    const line = { at: now.toISOString(), ...entry };
    fs.appendFileSync(fileFor(localDay(now)), `${JSON.stringify(line)}\n`, { mode: 0o600 });
  } catch { /* see above */ }
}

function readDay(day) {
  let text = "";
  try { text = fs.readFileSync(fileFor(day), "utf8"); } catch { return []; }
  const out = [];
  for (const line of text.split("\n")) { if (!line) continue; try { out.push(JSON.parse(line)); } catch { /* a torn line */ } }
  return out;
}

/** Dollars spent today (runs that reported a cost). */
export function spentToday(now = new Date()) {
  return readDay(localDay(now)).reduce((n, e) => n + (typeof e.cost === "number" ? e.cost : 0), 0);
}

/** Today and the last `days` days, by day, by model or engine and by automation, for the usage view. */
export function usageSummary({ days = 7, now = new Date() } = {}) {
  const byDay = [];
  const byModel = new Map();
  const byAutomation = new Map();
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(now); d.setDate(d.getDate() - i);
    const day = localDay(d);
    const t = { day, runs: 0, input: 0, output: 0, cost: 0 };
    for (const e of readDay(day)) {
      t.runs++; t.input += e.input || 0; t.output += e.output || 0; t.cost += typeof e.cost === "number" ? e.cost : 0;
      for (const [m, u] of Object.entries(e.models || {})) add(byModel, m, u);
      if (e.automation) add(byAutomation, e.automation, e);
    }
    byDay.push(t);
  }
  const rows = (map) => [...map.entries()].map(([name, v]) => ({ name, ...v })).sort((a, b) => b.cost - a.cost || b.input - a.input);
  return { today: byDay.at(-1), days: byDay, models: rows(byModel), automations: rows(byAutomation) };
}

function add(map, key, u) {
  const v = map.get(key) || { runs: 0, input: 0, output: 0, cost: 0 };
  v.runs += u.runs ?? 1; v.input += u.input || 0; v.output += u.output || 0; v.cost += typeof u.cost === "number" ? u.cost : 0;
  map.set(key, v);
}
