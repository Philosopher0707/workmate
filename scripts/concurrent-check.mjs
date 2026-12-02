#!/usr/bin/env node
// Live check through the owner's RUNNING app (WorkMate's tools mounted, as real tasks run): several tasks on different
// engines and models start at the same moment, each in Plan mode with "Reply with exactly PONG<n><random>". A row is OK
// when the task completed, its answer has its own word and no other task's word. "ran-on" is the model the engine itself
// reported. The tasks are deleted afterwards. (Owner, 2026-12-02: two sessions at once on different models must work.)
// Usage: node scripts/concurrent-check.mjs [--json] claude:sonnet claude:haiku antigravity:gemini-4-hydrogen@low codex:gpt-6-luna workmate:
// Uses the engines' own accounts (Claude/Codex usage); it never picks a paid model by itself. Exit 0 all OK, 1 any not.
// Process and checklist: ~/SKILLS/coding-agent-engines/references/concurrent-models.md.
import { connectDaemon } from "./lib/daemon-client.mjs";

const argv = process.argv.slice(2);
const asJson = argv.includes("--json");
const cases = argv.filter((a) => a !== "--json").map((c) => { const [engine, rest = ""] = c.split(":"); const [model, effort = ""] = rest.split("@"); return { engine, model, effort }; });
if (!cases.length) { console.error("usage: node scripts/concurrent-check.mjs [--json] engine:model[@effort] ..."); process.exit(2); }

const d = await connectDaemon();
const t0 = Date.now();
const run = async ({ engine, model, effort }, i) => {
  const word = `PONG${i}${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
  const task = await d.createTask({ title: `concurrency check ${i}`, engine, model, effort });
  const start = Date.now();
  try {
    const r = await d.send(task.id, `Reply with exactly ${word} and nothing else.`, { mode: "plan" });
    const st = await d.getTask(task.id).catch(() => ({}));
    const others = (r.text.match(/PONG\d[A-Z0-9]{4}/g) || []).filter((w) => w !== word);
    return { i, engine, model: model || "(default)", effort, startedAfterMs: start - t0, secs: (Date.now() - start) / 1000, outcome: r.outcome, ownWord: r.text.includes(word), leaked: others, ranOn: r.models.join(",") || st.engineModel?.model || "", errors: r.errors.map((e) => e.slice(0, 200)) };
  } catch (err) {
    return { i, engine, model: model || "(default)", effort, startedAfterMs: start - t0, secs: (Date.now() - start) / 1000, outcome: "error", ownWord: false, leaked: [], ranOn: "", errors: [err.message] };
  } finally { await d.removeTask(task.id).catch(() => {}); }
};
const rows = await Promise.all(cases.map(run));
const ok = (r) => r.outcome === "completed" && r.ownWord && !r.leaked.length;
if (asJson) console.log(JSON.stringify({ ok: rows.every(ok), rows }, null, 1));
else for (const r of rows) console.log(`${ok(r) ? "OK  " : "FAIL"} #${r.i} ${r.engine}:${r.model}${r.effort ? "@" + r.effort : ""} started +${r.startedAfterMs}ms ${r.secs}s ran-on=${r.ranOn || "-"}${r.leaked.length ? ` LEAK ${r.leaked}` : ""} ${r.errors.join(" | ")}`);
process.exitCode = rows.every(ok) ? 0 : 1;
