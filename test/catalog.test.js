// Model and effort choice per task (src/catalog.js): each engine's list is read from the engine itself, the choice
// reaches the engine's own flag or option, and a bad value is refused. Shapes below are trimmed from live output
// (2026-11-26: claude 2.1.311, codex 0.171.0, copilot 1.0.114, agy 1.5.14, opencode 2.0.20, OpenRouter /models).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import "./helpers.js";
import { workbuddyModels, probeWorkbuddy, effortsFromHelp, claudeAliases, codexModels, apiModels, acpCatalog, helpModels, withChoice, cleanChoice, engineCatalog, clearCatalogCache, effortsFor, probeClaude } from "../src/catalog.js";
import { engineArgs } from "../src/engines.js";
import { createAcpClient } from "../src/acp.js";

const CLAUDE_HELP = `  --effort <level>                      Effort level for the current session
                                        (low, medium, high, xhigh, max)
  --model <model>                       Model for the current session. Provide
                                        an alias for the latest model (e.g.
                                        'fable', 'opus', or 'sonnet') or a
                                        model's full name.
  -n, --name <name>                     Set a display name for this session`;
const COPILOT_HELP = `      --reasoning-effort <level>
          Set the reasoning effort level; supported levels depend on the model [possible values: none, minimal, low, medium, high, xhigh, max]`;
const WB_HELP = `  --model <model>                                  Model for the current session. Please provide the model ID. Currently supported: (fast-model, balanced-model, primary-model, deep-model)
  --effort <level>                                 Reasoning effort level (minimal, low, medium, high, xhigh, max)`;

test("--help text gives the effort levels and the models it names", () => {
  assert.deepEqual(effortsFromHelp(CLAUDE_HELP, "--effort"), ["low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(effortsFromHelp(COPILOT_HELP, "--reasoning-effort"), ["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(effortsFromHelp(WB_HELP, "--effort"), ["minimal", "low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(effortsFromHelp("no such flag", "--effort"), []);
  assert.deepEqual(claudeAliases(CLAUDE_HELP), ["fable", "opus", "sonnet"]);
  assert.deepEqual(helpModels(WB_HELP), ["fast-model", "balanced-model", "primary-model", "deep-model"]);
});

test("codex's catalog: listed models only, in its order, each with its own levels", () => {
  const models = codexModels({ models: [
    { slug: "b", display_name: "B", priority: 2, visibility: "list", default_reasoning_level: "medium", supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }] },
    { slug: "hidden", visibility: "hide", supported_reasoning_levels: [] },
    { slug: "a", display_name: "A", priority: 1, visibility: "list", default_reasoning_level: "low", supported_reasoning_levels: [{ effort: "ultra" }, { effort: "low" }, { effort: "weird" }] },
  ] });
  assert.deepEqual(models.map((m) => m.id), ["a", "b"]);
  assert.deepEqual(models[0].efforts, ["low", "ultra"], "known levels only, in order");
  assert.equal(models[1].defaultEffort, "medium");
});

test("OpenRouter's list: effort levels and default per model, free and context noted", () => {
  const list = apiModels({ data: [
    { id: "x/r", name: "R", context_length: 262144, pricing: { prompt: "0", completion: "0" }, reasoning: { supported_efforts: ["max", "high", "low"], default_effort: "high", mandatory: true } },
    { id: "x/p", name: "P", pricing: { prompt: "0.1", completion: "0.2" } },
  ] });
  assert.deepEqual(list.map((x) => x.id), ["x/p", "x/r"], "sorted by name");
  const [plain, m] = list;
  assert.deepEqual(m.efforts, ["low", "high", "max"]);
  assert.equal(m.defaultEffort, "high"); assert.equal(m.free, true); assert.equal(m.context, 262144); assert.equal(m.reasoningRequired, true);
  assert.deepEqual(plain.efforts, []); assert.equal(plain.free, undefined);
});

test("an ACP session's options: models (grouped ones flattened, duplicates once) and the effort option by its name", () => {
  const c = acpCatalog([
    { id: "model", currentValue: "auto", options: [{ value: "auto", name: "Auto" }, { group: "g", options: [{ value: "auto", name: "Auto" }, { value: "m2", name: "M2" }] }] },
    { id: "thought_level", currentValue: "high", options: [{ value: "low" }, { value: "high" }, { value: "xhigh" }] },
  ]);
  assert.deepEqual(c.models.map((m) => m.id), ["auto", "m2"]);
  assert.deepEqual(c.efforts, ["low", "high", "xhigh"]);
  assert.equal(c.effortOption, "thought_level");
  assert.equal(c.currentEffort, "high");
});

test("engineCatalog reads each engine its own way and says why when it cannot", async () => {
  clearCatalogCache();
  const calls = [];
  const deps = {
    run: async (cmd, args) => { calls.push(args.join(" ")); return { ok: true, out: args.includes("debug") ? JSON.stringify({ models: [{ slug: "m", visibility: "list", supported_reasoning_levels: [{ effort: "high" }] }] }) : COPILOT_HELP, err: "" }; },
    probeAcp: async () => ({ configOptions: [{ id: "model", currentValue: "auto", options: [{ value: "auto", name: "Auto" }] }] }),
    fetch: async (url, opts) => { calls.push(`${url} ${opts.headers.authorization ? "key" : "nokey"}`); return { ok: true, json: async () => ({ data: [{ id: "a/b", reasoning: { supported_efforts: ["low"] } }] }) }; },
  };
  const bin = (id) => ({ [`${id}Bin`]: process.execPath }); // any program that exists: the runner is faked
  const codex = await engineCatalog("codex", bin("codex"), { deps });
  assert.equal(codex.models[0].id, "m"); assert.deepEqual(effortsFor(codex, "m"), ["high"]);
  const cop = await engineCatalog("copilot", bin("copilot"), { deps });
  assert.deepEqual(cop.models.map((m) => m.id), ["auto"]); assert.ok(cop.efforts.includes("xhigh"), "Copilot's levels come from its --help");
  const wm = await engineCatalog("workmate", { apiBase: "https://openrouter.ai/api/v1", apiKey: "k" }, { deps });
  assert.deepEqual(wm.models[0].efforts, ["low"]);
  assert.ok(calls.includes("https://openrouter.ai/api/v1/models key"));
  const again = await engineCatalog("codex", bin("codex"), { deps });
  assert.equal(again, codex, "cached");
  const failing = await engineCatalog("antigravity", bin("antigravity"), { deps: { ...deps, probeAcp: async () => ({ error: "no answer within 45 s" }) } });
  assert.match(failing.error, /no answer/); assert.deepEqual(failing.models, []);
  await assert.rejects(engineCatalog("nope", {}), /unknown engine/);
});

test("a task's choice reaches each engine's own flag", () => {
  const args = (id, config) => engineArgs(id, { mode: "agent", config, prompt: "p", workspace: "/tmp" }).args;
  const pair = (a, flag) => a[a.indexOf(flag) + 1];
  assert.equal(pair(args("claude", withChoice({}, "claude", { model: "opus", effort: "max" })), "--effort"), "max");
  assert.equal(pair(args("claude", withChoice({}, "claude", { model: "opus", effort: "max" })), "--model"), "opus");
  const codex = args("codex", withChoice({}, "codex", { model: "gpt-6-luna", effort: "xhigh" }));
  assert.ok(codex.includes('model_reasoning_effort="xhigh"')); assert.equal(pair(codex, "-m"), "gpt-6-luna");
  assert.equal(pair(args("copilot", withChoice({}, "copilot", { effort: "low" })), "--reasoning-effort"), "low");
  assert.equal(pair(args("antigravity", { antigravityProtocol: "print", ...withChoice({}, "antigravity", { effort: "high" }) }), "--effort"), "high");
  assert.equal(pair(args("workbuddy", withChoice({}, "workbuddy", { model: "deep-model", effort: "max" })), "--effort"), "max");
  for (const id of ["claude", "codex", "copilot", "workbuddy"]) assert.ok(!args(id, {}).some((a) => /effort/.test(a)), `${id}: no effort flag unless chosen`);
  const wm = withChoice({ model: "a", fallbackModels: "b" }, "workmate", { model: "x/y", effort: "high" });
  assert.equal(wm.model, "x/y"); assert.equal(wm.reasoningEffort, "high"); assert.equal(wm.fallbackModels, "b");
  assert.deepEqual(withChoice({ model: "a" }, "workmate", undefined), { model: "a" });
});

test("a choice is checked before it is kept", () => {
  assert.deepEqual(cleanChoice({ engine: "codex", model: " gpt-6-luna ", effort: "HIGH" }), { engine: "codex", model: "gpt-6-luna", effort: "high" });
  assert.throws(() => cleanChoice({ engine: "codex", effort: "turbo" }), /effort must be one of/);
  assert.throws(() => cleanChoice({ engine: "evil", model: "x" }), /engine must be one of/);
  assert.throws(() => cleanChoice({ engine: "codex", model: "a\nb" }), /not a model id/);
  assert.throws(() => cleanChoice({ engine: "codex", model: "x".repeat(201) }), /not a model id/);
});

test("the task keeps one choice per engine, and an empty one goes back to the defaults", async () => {
  const { applyMeta } = await import("../src/sessions.js");
  const s = {};
  applyMeta(s, { modelChoice: { engine: "codex", model: "m", effort: "high" } });
  applyMeta(s, { modelChoice: { engine: "workmate", effort: "low" } });
  assert.deepEqual(s.modelChoice, { codex: { model: "m", effort: "high" }, workmate: { effort: "low" } });
  applyMeta(s, { modelChoice: { engine: "codex", model: "", effort: "" } });
  assert.deepEqual(s.modelChoice, { workmate: { effort: "low" } });
  assert.throws(() => applyMeta(s, { modelChoice: { engine: "codex", effort: "x" } }));
});

// A scripted ACP engine: answers each request from `answers` and records what it was sent.
function acpHarness(sessionOptions, { setAnswer = () => ({}) } = {}) {
  const sent = [], notices = [];
  let client;
  const st = {};
  const done = new Promise((resolve) => {
    client = createAcpClient({
      write: (m) => {
        sent.push(m);
        if (m.id === undefined) return;
        const result = m.method === "initialize" ? { agentCapabilities: {} } : m.method === "session/new" ? { sessionId: "s1", configOptions: sessionOptions } : m.method === "session/set_config_option" ? setAnswer(m.params) : m.method === "session/prompt" ? { stopReason: "end_turn" } : {};
        queueMicrotask(() => client.feed({ jsonrpc: "2.0", id: m.id, result }));
      },
      setup: { engine: "antigravity", label: "Antigravity", cwd: "/tmp", prompt: "hi", mcpServers: [], model: "gem", effort: "xhigh" },
      hooks: { st, emit: () => {}, onNotice: (t) => notices.push(t), onDone: resolve, onPermission: async () => null },
    });
  });
  return { sent, notices, st, run: async () => { await client.start(); await done; } };
}

test("ACP: the effort is set through the engine's own option after the model, from the model's own levels", async () => {
  const h = acpHarness([{ id: "model", currentValue: "other", options: [{ value: "gem", name: "Gem" }, { value: "other", name: "Other" }] }, { id: "thought_level", currentValue: "high", options: [{ value: "low" }, { value: "high" }] }],
    // The chosen model brings its own levels (as a set_config_option answer does): xhigh exists only on it.
    { setAnswer: (p) => (p.configId === "model" ? { configOptions: [{ id: "model", currentValue: "gem", options: [{ value: "gem" }] }, { id: "thought_level", currentValue: "high", options: [{ value: "low" }, { value: "high" }, { value: "xhigh" }] }] } : {}) });
  await h.run();
  const sets = h.sent.filter((m) => m.method === "session/set_config_option").map((m) => `${m.params.configId}=${m.params.value}`);
  assert.deepEqual(sets, ["model=gem", "thought_level=xhigh"]);
  assert.equal(h.st.effort, "xhigh"); assert.deepEqual(h.notices, []);
  assert.ok(h.sent.findIndex((m) => m.method === "session/prompt") > h.sent.findIndex((m) => m.params?.configId === "thought_level"), "set before the prompt");
});

test("ACP: a level the model does not take is said once, and the turn still runs", async () => {
  const h = acpHarness([{ id: "model", currentValue: "gem", options: [{ value: "gem" }] }, { id: "effort", currentValue: "medium", options: [{ value: "low" }, { value: "medium" }] }]);
  await h.run();
  assert.ok(!h.sent.some((m) => m.params?.configId === "effort"));
  assert.match(h.notices[0], /does not offer effort "xhigh" for this model \(it offers low, medium\)/);
  assert.ok(h.sent.some((m) => m.method === "session/prompt"));
});

test("WorkMate's own model gets OpenRouter's reasoning effort only when one is chosen", async () => {
  const { streamChat } = await import("../src/llm.js");
  const bodies = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    bodies.push(JSON.parse(opts.body));
    const sse = 'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
    return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(sse)); c.close(); } }), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  try {
    const base = { apiKey: "k", apiBase: "http://127.0.0.1:9", model: "m", maxTokens: 10, retryDelaysMs: [] };
    await streamChat({ ...base, reasoningEffort: "high" }, { messages: [{ role: "user", content: "hi" }] });
    await streamChat(base, { messages: [{ role: "user", content: "hi" }] });
  } finally { globalThis.fetch = realFetch; }
  assert.deepEqual(bodies[0].reasoning, { effort: "high" });
  assert.equal(bodies[1].reasoning, undefined);
});

const CLAUDE_LIVE = [   // trimmed from claude 2.1.352, 2026-12-24
  { value: "default", resolvedModel: "claude-opus-5-5", displayName: "Default (recommended)", supportedEffortLevels: ["low", "high"] },
  { value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus 5.5", description: "For complex work", supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
  { value: "claude-opus-5-6", resolvedModel: "claude-opus-5-6", displayName: "Opus 5.6", supportedEffortLevels: ["low", "max"] },
  { value: "claude-haiku-4-5-20251001", displayName: "Haiku 4.5" }, { nonsense: 1 }, null,
];

test("claude's own live list: every model with its levels, the default named, and the --help aliases only as the way back", async () => {
  const config = { claudeBin: process.execPath };   // any program that exists: the probe itself is replaced
  let asked = 0;
  const deps = { run: async () => { asked++; return { ok: true, out: CLAUDE_HELP, err: "" }; }, probeClaude: async () => ({ models: CLAUDE_LIVE }) };
  const c = await engineCatalog("claude", config, { fresh: true, deps });
  assert.deepEqual(c.models.map((m) => m.id), ["opus", "claude-opus-5-6", "claude-haiku-4-5-20251001"]);
  assert.equal(c.models[1].name, "Opus 5.6");
  assert.deepEqual(c.models[1].efforts, ["low", "max"]);
  assert.equal(c.defaultModel, "opus");
  assert.equal(c.source, "claude (live)");
  assert.equal(asked, 0, "--help is not needed");
  const old = await engineCatalog("claude", config, { fresh: true, deps: { ...deps, probeClaude: async () => ({ error: "it exited (1) before answering" }) } });
  assert.deepEqual(old.models.map((m) => m.id), ["fable", "opus", "sonnet"]);
  assert.match(old.source, /could not be read/, "the picker says the list is not the live one");
});

test("the claude probe asks for the list only: no prompt, no hooks, and it ends when the program answers, exits or hangs", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-probe-"));
  const fake = path.join(dir, "fake.mjs");
  fs.writeFileSync(fake, `const how = process.env.HOW; if (how === "exit") { console.error("unknown option"); process.exit(1); }
process.stdin.on("data", (d) => { if (how === "hang") return; const m = JSON.parse(String(d).trim()); console.log("not json"); console.log(JSON.stringify({ type: "system" }));
  console.log(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: { models: [{ value: "sent", displayName: JSON.stringify([m.type, m.request, process.argv.slice(2)]) }] } } })); });`);
  try {
    const go = (HOW, ms) => probeClaude(process.execPath, [fake], { ...process.env, HOW }, ms);
    const [type, request, args] = JSON.parse((await go("ok")).models[0].displayName);
    assert.deepEqual([type, request], ["control_request", { subtype: "initialize" }]);
    assert.ok(args.includes("--safe-mode") && args.includes("--no-session-persistence") && args[args.indexOf("--permission-mode") + 1] === "plan");
    assert.match((await go("exit")).error, /exited \(1\).*unknown option/);
    assert.match((await go("hang", 400)).error, /no answer/);
    assert.match((await probeClaude("/no/such/claude", [], {})).error, /could not start/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("WorkBuddy: the account's own models, not the four generic names in --help; those only when it does not answer", async () => {
  const LIVE = [{ modelId: "auto", name: "Fast" }, { modelId: "kimi-k3", name: "Kimi-K3" }, { modelId: "hy", name: "Hy4" }, { modelId: "hy-paid", name: "Hy4" }, { name: "no id" }];
  assert.deepEqual(workbuddyModels(LIVE), { signedIn: true, models: [{ id: "auto", name: "Fast" }, { id: "kimi-k3", name: "Kimi-K3" }, { id: "hy", name: "Hy4 (hy)" }, { id: "hy-paid", name: "Hy4 (hy-paid)" }] });
  assert.equal(workbuddyModels([{ modelId: "fast-model", name: "Fast" }]).signedIn, false);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-models-")), fake = path.join(dir, "cb.cjs");
  try {
    fs.writeFileSync(fake, `process.stdin.on("data", (d) => { const m = JSON.parse(String(d)); if (process.env.HOW !== "quiet" && m.request.subtype === "get_available_models") console.log(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: { availableModels: ${JSON.stringify(LIVE)} } } })); });`);
    assert.equal((await probeWorkbuddy(process.execPath, [fake], { ...process.env })).models.length, 5);
    assert.match((await probeWorkbuddy(process.execPath, [fake], { ...process.env, HOW: "quiet" }, 300)).error, /no answer/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("claude live probe is skipped when Claude Code is not configured (never recreates ~/.claude/)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wm-claude-retired-"));
  const home = path.join(dir, "home");
  fs.mkdirSync(home, { recursive: true });
  const fake = path.join(dir, "fake-claude.mjs");
  const touched = path.join(home, ".claude", "touched");
  fs.writeFileSync(fake, `import fs from "node:fs"; import path from "node:path";
if (process.argv.includes("stream-json")) { fs.mkdirSync(path.dirname(${JSON.stringify(touched)}), { recursive: true }); fs.writeFileSync(${JSON.stringify(touched)}, "1"); console.log(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: "models-1", response: { models: [{ value: "opus" }] } } })); }`);
  const wrapper = path.join(dir, "claude-wrapper.sh");
  fs.writeFileSync(wrapper, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fake)} "$@"\n`, { mode: 0o755 });
  try {
    const c = await engineCatalog("claude", { claudeBin: wrapper }, {
      fresh: true,
      env: { HOME: home },
      deps: { run: async () => ({ ok: true, out: CLAUDE_HELP, err: "" }) },
    });
    assert.equal(fs.existsSync(touched), false, "must not spawn claude -p when unconfigured");
    assert.match(c.source, /could not be read/);
    assert.deepEqual(c.models.map((m) => m.id), ["fable", "opus", "sonnet"]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
