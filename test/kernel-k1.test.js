// Design review k1 (2026-11-16): the prompt's unchanged beginning (prompt caching), a context budget that follows the
// model's window, and the Anthropic cache breakpoint.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { tempDirs } from "./helpers.js";
import { buildSystemPromptParts, engineGuidelinesParts } from "../src/prompt.js";
import { contextBudget, learnModelWindows, forgetModelWindows, DEFAULT_CONTEXT_CHARS } from "../src/context.js";
import { withCacheBreakpoint } from "../src/llm.js";

const dirs = tempDirs();
afterEach(() => forgetModelWindows());

test("the system prompt's beginning is identical across turns and minutes; memory and the clock come last", () => {
  const o = { workspace: dirs.workspace, mode: "agent", config: { model: "m", language: "English" } };
  const a = buildSystemPromptParts({ ...o, now: new Date("2026-11-16T10:00:00Z") });
  const b = buildSystemPromptParts({ ...o, now: new Date("2026-11-16T10:07:00Z") });
  assert.notEqual(a.text, b.text, "the clock is in the prompt");
  assert.ok(a.stableChars > 1000);
  assert.equal(a.text.slice(0, a.stableChars), b.text.slice(0, b.stableChars));
  assert.ok(!a.text.slice(0, a.stableChars).includes("Now:"), "no clock in the cached part");
  assert.equal(a.sections.at(-1).tag, "environment");
  assert.match(a.text, /^You are WorkMate/);
  const e = engineGuidelinesParts({ ...o, engineLabel: "X" }).text;
  assert.match(e, /^You are WorkMate/);
  assert.ok(e.lastIndexOf("<environment>") > e.indexOf("<working_rules>"), "engines: the clock last too");
});

test("the context budget follows the model's window; the owner's setting is a ceiling; unknown keeps the default", async () => {
  const config = { apiBase: "https://models.example/v1", model: "small" };
  assert.equal(contextBudget(config), DEFAULT_CONTEXT_CHARS, "nothing known yet");
  let calls = 0;
  const fetchImpl = async (url) => { calls++; assert.equal(url, "https://models.example/v1/models"); return { ok: true, json: async () => ({ data: [{ id: "small", context_length: 32000 }, { id: "big", context_length: 1000000 }, { id: "odd" }] }) }; };
  await learnModelWindows(config, { fetchImpl });
  await learnModelWindows(config, { fetchImpl });
  assert.equal(calls, 1, "the list is read once, then reused");
  const small = contextBudget(config);
  assert.ok(small < 100000 && small > 24000, `32k-token model: ${small}`);
  assert.ok(contextBudget(config, "big") > 2000000, "1M-token model gets far more than the old 400k");
  assert.equal(contextBudget(config, "odd"), DEFAULT_CONTEXT_CHARS, "no window listed");
  assert.equal(contextBudget({ ...config, contextChars: 50000 }, "big"), 50000, "the owner's ceiling wins");
  assert.equal(contextBudget({ ...config, contextChars: 900000 }, "small"), small, "but never past the model's window");
});

test("a failing or local model list never throws and is not asked", async () => {
  await learnModelWindows({ apiBase: "https://down.example/v1" }, { fetchImpl: async () => { throw new Error("offline"); } });
  assert.equal(contextBudget({ apiBase: "https://down.example/v1", model: "x" }), DEFAULT_CONTEXT_CHARS);
  let asked = false;
  await learnModelWindows({ apiBase: "http://127.0.0.1:9/v1" }, { fetchImpl: async () => { asked = true; return { ok: false }; } });
  assert.equal(asked, false, "a local server (a test stub, Ollama) is not asked");
});

test("Anthropic models get a cache breakpoint at the end of the unchanged part; others are left alone", () => {
  const msgs = [{ role: "system", content: "STABLEtail" }, { role: "user", content: "hi" }];
  const out = withCacheBreakpoint("anthropic/claude-sonnet", msgs, 6);
  assert.deepEqual(out[0].content, [{ type: "text", text: "STABLE", cache_control: { type: "ephemeral" } }, { type: "text", text: "tail" }]);
  assert.equal(out[1], msgs[1]);
  assert.equal(msgs[0].content, "STABLEtail", "the caller's messages are not changed");
  assert.equal(withCacheBreakpoint("openai/gpt-4o-mini", msgs, 6), msgs);
  assert.equal(withCacheBreakpoint("anthropic/x", msgs, undefined), msgs);
});
