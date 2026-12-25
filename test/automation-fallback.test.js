// Automation backups (owner, 2026-12-25): an automation names the agents to try in order (Antigravity, then OpenCode, then
// WorkMate's own model chain). The next one starts only when the one before failed without doing anything; it gets the
// same task, the same permissions and what is left of the same time limit. The engines are fakes that end as the prompt
// tells each of them to (test/fixtures/fake-acp-steps.cjs).
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns/promises";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stubModel, tempDirs, testConfig, waitUntil } from "./helpers.js";
import { startServer } from "../src/server.js";
import * as automations from "../src/automations.js";
import { createSession, getSession, listSessions } from "../src/sessions.js";
import { runTurn } from "../src/agent.js";
import { logDir } from "../src/log.js";
import { resetModelHealth, switchReason } from "../src/models.js";
import { createAccount } from "../src/accounts.js";
import { BUILTIN_TOOLS } from "../src/tools.js";

const { automationUpdate, loadAutomations } = automations;
const dirs = tempDirs();
after(() => dirs.cleanup());
beforeEach(() => resetModelHealth());

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-acp-steps.cjs");
const CALLS = path.join(dirs.root, "engine-calls.jsonl");
const bin = (engine) => {
  const f = path.join(dirs.root, `fake-${engine}.cjs`);
  fs.writeFileSync(f, `#!/usr/bin/env node\nprocess.env.FAKE_STEPS_ENGINE = ${JSON.stringify(engine)};\nprocess.env.FAKE_STEPS_LOG = ${JSON.stringify(CALLS)};\nrequire(${JSON.stringify(FAKE)});\n`, { mode: 0o755 });
  return f;
};
const ENGINES = { antigravityBin: bin("antigravity"), opencodeBin: bin("opencode"), codexBin: bin("codex"), claudeBin: path.join(path.dirname(FAKE), "fake-claude.cjs"), engineSandbox: false };

const GEMINI = "gemini-helium", DEEPSEEK = "opencode/deepseek-v4.1-flash-free";
const AGY = `antigravity:${GEMINI}`, OC = `opencode:${DEEPSEEK}`;
const TO_OPENCODE = [{ engine: "opencode", model: DEEPSEEK }];
const BOTH_RUN = ["antigravity:run", "opencode:run"];
const LATER = { scheduleType: "once", scheduledAt: "2099-01-01T00:00:00Z" };
const file = () => path.join(process.env.WORKMATE_HOME, "automations.json");
const stored = (id) => loadAutomations().find((a) => a.id === id);
const lines = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const logged = (id, kind) => (fs.existsSync(logDir()) ? fs.readdirSync(logDir()) : []).filter((f) => f.startsWith("daemon-")).sort()
  .flatMap((f) => lines(path.join(logDir(), f))).filter((e) => e.kind === kind && e.automation === id);
const notifications = (title) => fs.readdirSync(logDir()).filter((f) => f.startsWith("daemon-"))
  .flatMap((f) => lines(path.join(logDir(), f))).filter((e) => e.kind === "notification" && JSON.stringify(e).includes(title));

let n = 0;
/** An Antigravity automation; its prompt carries a unique marker (its title) and what each fake engine does. */
function make(plan, fields = {}) {
  const title = `job-${++n}-${process.pid}`;
  return automationUpdate({ mode: "create", ...LATER, title, prompt: `${title} DO[${plan}]`, engine: "antigravity", model: GEMINI, ...fields }, dirs.workspace);
}
const calls = (a) => lines(CALLS).filter((c) => c.prompt.includes(a.title));
const setMinutes = (id, m) => fs.writeFileSync(file(), JSON.stringify(loadAutomations().map((a) => (a.id === id ? { ...a, maxMinutes: m } : a)))); // the API takes whole minutes only

/** A server with both fake engines and a stub model: fn({ srv, stub, call, start, run }). */
async function withServer(fn, { script = [{ content: "done by workmate" }], config = {} } = {}) {
  const stub = await stubModel(script);
  const srv = await startServer({ workspace: dirs.workspace, config: { ...testConfig(stub.apiBase), ...ENGINES, ...config }, port: 0, scheduler: false, mcp: false, channels: false });
  const call = (p, init = {}) => fetch(new URL(p, srv.url), { ...init, headers: { "content-type": "application/json", "x-workmate-token": srv.token } });
  const start = async (a) => (await (await call(`/api/automations/${a.id}/run`, { method: "POST" })).json()).sessionId;
  const ended = async (a, count) => { await waitUntil(() => logged(a.id, "automation_end").length >= count, 30000); await new Promise((r) => setTimeout(r, 100)); };
  const run = async (a) => {
    const before = logged(a.id, "automation_end").length;
    const sessionId = await start(a);
    await ended(a, before + 1);
    return getSession(sessionId);
  };
  try { return await fn({ srv, stub, call, start, ended, run }); } finally { await srv.close(); await stub.close(); }
}
const engineOf = (s) => s.engine || "workmate";
const userMessages = (s) => s.messages.filter((m) => m.role === "user");

// ---- A. the model chain ----

test("A1: OpenRouter's \"unavailable for free\" moves on to the backup model, never to the paid slug it names", async () => {
  const message = "This model is unavailable for free. The paid version is available now - use this slug instead: deepseek/deepseek-v4.1-flash";
  for (const status of [404, 400]) assert.equal(switchReason({ status, message }), "retired", `HTTP ${status}`);
  assert.equal(switchReason({ status: 401, message }), null, "an account error stays an account error");
  for (const status of [404, 400]) {
    resetModelHealth();
    const stub = await stubModel((body) => (body.model === "good/model:free" ? { content: "answer from the backup" } : { status, body: JSON.stringify({ error: { message, code: status } }) }));
    try {
      const session = createSession(dirs.workspace);
      const outcome = await runTurn({ session, text: "hi", mode: "ask", config: { ...testConfig(stub.apiBase), model: "deepseek/deepseek-v4.1-flash:free", fallbackModels: "good/model:free" }, emit: () => {} });
      assert.equal(outcome, "completed", `HTTP ${status}`);
      assert.equal(session.messages.at(-1).content, "answer from the backup");
      assert.deepEqual([...new Set(stub.requests.map((r) => r.body.model))], ["deepseek/deepseek-v4.1-flash:free", "good/model:free"], "only the chosen models are ever requested");
    } finally { await stub.close(); }
  }
});

// ---- B. the field ----

test("B1: fallbacks are stored as objects, empty keys left out, workmate kept by name", () => {
  const a = make("", { fallbacks: [{ engine: "opencode", model: DEEPSEEK, effort: "", account: "" }, { engine: "codex", effort: "high", account: "codex:system" }, { engine: "workmate" }] });
  const want = [{ engine: "opencode", model: DEEPSEEK }, { engine: "codex", effort: "high", account: "codex:system" }, { engine: "workmate" }];
  assert.deepEqual(a.fallbacks, want);
  assert.deepEqual(stored(a.id).fallbacks, want, "and written to disk");
  assert.deepEqual(automationUpdate({ mode: "update", id: a.id, title: a.title }, dirs.workspace).fallbacks, want, "an update that does not name them keeps them");
});

test("B1: the string form splits the engine at the first colon and takes an effort", () => {
  const parse = (fallbacks) => make("", { fallbacks }).fallbacks;
  assert.deepEqual(parse(`opencode:${DEEPSEEK}, workmate`), [{ engine: "opencode", model: DEEPSEEK }, { engine: "workmate" }]);
  assert.deepEqual(parse("workmate:deepseek/deepseek-v4:free"), [{ engine: "workmate", model: "deepseek/deepseek-v4:free" }], "a later colon belongs to the model");
  assert.deepEqual(parse("codex:gpt-6-luna high, claude low"), [{ engine: "codex", model: "gpt-6-luna", effort: "high" }, { engine: "claude", effort: "low" }]);
});

test("B2: [] or \"\" clears the backups; five are allowed", () => {
  const five = ["claude", "codex", "copilot", "opencode", "workmate"].map((engine) => ({ engine }));
  for (const empty of [[], ""]) {
    const a = make("", { fallbacks: five });
    assert.equal(a.fallbacks.length, 5);
    automationUpdate({ mode: "update", id: a.id, fallbacks: empty }, dirs.workspace);
    assert.equal(stored(a.id).fallbacks, undefined, `${JSON.stringify(empty)} clears`);
  }
});

test("B2: a backup is validated like the automation's own choice, and an invalid one writes nothing", () => {
  const a = make("", { fallbacks: TO_OPENCODE });
  const before = fs.readFileSync(file(), "utf8");
  const cases = [
    [[{ engine: "gpt-9" }], /engine must be one of/],
    ["gpt-9:some/model", /engine must be one of/],
    [[{ engine: "codex", effort: "turbo" }], /effort must be one of/],
    [[{ engine: "codex", model: "x".repeat(201) }], /model is not valid/],
    [[{ engine: "codex", model: "a\u0001b" }], /model is not valid/],
    [[{ engine: "codex", account: "a\u0001b" }], /account is not valid/],
    [[{ engine: "opencode" }, { engine: "gpt-9" }], /engine must be one of/],
    [Array.from({ length: 6 }, (_, i) => ({ engine: "workmate", model: `m/${i}` })), /fallbacks/],
    ["claude, codex, copilot, opencode, antigravity, workmate", /fallbacks/],
  ];
  for (const [fallbacks, error] of cases) {
    const what = JSON.stringify(fallbacks).slice(0, 80);
    assert.throws(() => automationUpdate({ mode: "update", id: a.id, title: "changed", fallbacks }, dirs.workspace), error, what);
    assert.throws(() => automationUpdate({ mode: "create", ...LATER, title: "new", prompt: "p", fallbacks }, dirs.workspace), error, what);
    assert.equal(fs.readFileSync(file(), "utf8"), before, `nothing written: ${what}`);
  }
});

test("B3: automationSteps is the own choice, then the backups, without exact duplicates", () => {
  const { automationSteps } = automations;
  const step = (engine, model = "", effort = "", account = "") => ({ engine, model, effort, account });
  assert.deepEqual(automationSteps({}), [step("workmate")]);
  assert.deepEqual(automationSteps({ engine: "antigravity", model: GEMINI, effort: "medium", account: "antigravity:system", fallbacks: [{ engine: "opencode", model: DEEPSEEK }, { engine: "workmate" }] }),
    [step("antigravity", GEMINI, "medium", "antigravity:system"), step("opencode", DEEPSEEK), step("workmate")]);
  assert.deepEqual(automationSteps({ fallbacks: [{ engine: "workmate" }, { engine: "codex" }, { engine: "codex" }, { engine: "codex", effort: "low" }] }),
    [step("workmate"), step("codex"), step("codex", "", "low")], "only exact duplicates go");
});

test("B4: the automation_update tool takes fallbacks without a permission question, and offers no empty choice", async () => {
  const tool = BUILTIN_TOOLS.find((t) => t.name === "automation_update");
  const schema = tool.parameters.properties.fallbacks;
  assert.equal(schema?.type, "array");
  assert.equal(schema.items?.type, "object");
  for (const k of ["engine", "model", "effort", "account"]) assert.ok(schema.items.properties[k], `fallbacks[].${k}`);
  for (const [k, v] of Object.entries(schema.items.properties)) assert.ok(!(v.enum || []).includes(""), `${k}: no "" in the enum`);
  const made = JSON.parse(await tool.run({ mode: "create", ...LATER, title: "by tool", prompt: "p", fallbacks: TO_OPENCODE }, { workspace: dirs.workspace }));
  assert.deepEqual(stored(made.id).fallbacks, TO_OPENCODE);
  assert.equal(tool.alwaysAsk({ mode: "update", fallbacks: TO_OPENCODE }), false, "backups grant nothing");
  assert.equal(tool.alwaysAsk({ mode: "update", fallbacks: TO_OPENCODE, allowedTools: ["opencode:run"] }), true, "a permission is still always asked");
});

// ---- C. the run ----

test("C1/C3: the first engine fails doing nothing; the second does the job in the same task, with nothing left over from the first", async () => {
  await withServer(async ({ run }) => {
    const a = make("antigravity=textfail opencode=ok", { effort: "medium", account: "antigravity:system", fallbacks: TO_OPENCODE, allowedTools: BOTH_RUN });
    const s = await run(a);
    assert.deepEqual(calls(a).map((c) => c.engine), ["antigravity", "opencode"], "each tried once, in order");
    assert.equal(s.engine, "opencode");
    assert.equal(s.account, "opencode:system", "OpenCode's own account (a run pins the account it used to its task)");
    assert.deepEqual(s.modelChoice, { opencode: { model: DEEPSEEK, effort: "" } });
    assert.equal(calls(a)[0].model, GEMINI);
    assert.equal(calls(a)[1].model, DEEPSEEK, "the engine is told its own model");
    assert.equal(calls(a)[1].mode, "build", "opencode:run lets it work");

    assert.deepEqual(s.messages.map((m) => [m.role, m.content]), [["user", a.prompt], ["assistant", "done by opencode"]], "the prompt once, the failed attempt's text gone");
    assert.equal(calls(a)[1].prompt.split(a.title).length - 1, 1, "the second engine reads the prompt once");
    assert.ok(!/<workmate_context>|half an answer/.test(calls(a)[1].prompt), "and gets no handover of the failed attempt");
    assert.equal(s.engineSession.engine, "opencode");
    assert.equal(s.engineSession.id, "opencode-session");
    assert.ok(!s.lastError, "the task does not look failed");
    assert.equal(listSessions().filter((x) => String(x.title).includes(a.title)).length, 1, "one task, not one per attempt");
  });
});

test("C1: the first step's account, model and effort do not reach a later step of the same engine", async () => {
  await withServer(async ({ run }) => {
    const second = createAccount({ engine: "antigravity", label: "second sign-in" });
    const a = make("antigravity=fail", { effort: "high", account: second.id, fallbacks: [{ engine: "antigravity" }], allowedTools: BOTH_RUN });
    const s = await run(a);
    const [one, two, ...more] = calls(a);
    assert.equal(more.length, 0);
    assert.equal(one.model, GEMINI);
    assert.match(String(one.home), new RegExp(second.id), "the first step uses the account it names");
    assert.equal(two.model, "", "the second names no model: the engine's own default");
    assert.ok(!String(two.home || "").includes(second.id), "nor an account: the default sign-in");
    assert.equal(s.account, "antigravity:system");
    assert.ok(!/gemini|high/.test(JSON.stringify(s.modelChoice || {})), JSON.stringify(s.modelChoice));
  });
});

test("C3: a later step on the same engine and account starts a new conversation, not the failed one", async () => {
  await withServer(async ({ run }) => {
    const a = make("antigravity=fail", { fallbacks: [{ engine: "antigravity", model: "gemini-other" }], allowedTools: BOTH_RUN });
    await run(a);
    assert.deepEqual(calls(a).map((c) => [c.model, c.loaded]), [[GEMINI, false], ["gemini-other", false]]);
    assert.ok(!/<workmate_context>/.test(calls(a)[1].prompt));
  });
});

test("C3: while the next step works, the task no longer shows the failed step's error", async () => {
  await withServer(async ({ start, ended, call }) => {
    const a = make("antigravity=fail opencode=hang", { fallbacks: TO_OPENCODE, allowedTools: BOTH_RUN });
    const id = await start(a);
    await waitUntil(() => calls(a).some((c) => c.engine === "opencode"), 20000);
    const during = getSession(id);
    await call(`/api/sessions/${id}/stop`, { method: "POST" });
    await ended(a, 1);
    assert.ok(!during.lastError, JSON.stringify(during.lastError));
    assert.ok(!/overloaded/.test(String(logged(a.id, "automation_end")[0].error || "")), "a stopped second step is not blamed on the first one's error");
  });
});

test("C1: down to WorkMate's own model: no engine set, and no engine's model asked of the provider", async () => {
  await withServer(async ({ run, stub }) => {
    const a = make("antigravity=fail opencode=fail", { fallbacks: [...TO_OPENCODE, { engine: "workmate" }], allowedTools: BOTH_RUN });
    const s = await run(a);
    assert.deepEqual(calls(a).map((c) => c.engine), ["antigravity", "opencode"]);
    assert.equal(engineOf(s), "workmate");
    assert.equal(s.account, "workmate:settings", "WorkMate's own key");
    assert.ok(!/gemini|deepseek/.test(JSON.stringify(s.modelChoice || {})), JSON.stringify(s.modelChoice));
    assert.deepEqual([...new Set(stub.requests.map((r) => r.body.model))], ["stub/model"]);
    assert.equal(userMessages(s).length, 1);
    assert.equal(s.messages.at(-1).content, "done by workmate");
    assert.equal(stub.requests[0].body.messages.filter((m) => m.role === "user" && JSON.stringify(m.content).includes(a.title)).length, 1);
  });
});

test("C1: a workmate backup with its own model uses that model", async () => {
  await withServer(async ({ run, stub }) => {
    const a = make("antigravity=fail", { fallbacks: [{ engine: "workmate", model: "other/model:free" }], allowedTools: BOTH_RUN });
    const s = await run(a);
    assert.equal(s.messages.at(-1).content, "done by workmate");
    assert.equal(stub.requests[0].body.model, "other/model:free");
  });
});

test("C2: a run that already did a step and then fails is not started again on another engine", async () => {
  await withServer(async ({ run, stub }) => {
    const a = make("antigravity=toolfail opencode=ok", { fallbacks: [...TO_OPENCODE, { engine: "workmate" }], allowedTools: BOTH_RUN });
    const s = await run(a);
    assert.deepEqual(calls(a).map((c) => c.engine), ["antigravity"]);
    assert.equal(stub.requests.length, 0);
    assert.equal(s.engine, "antigravity");
    assert.equal(stored(a.id).lastOutcome, "error");
    assert.equal(logged(a.id, "automation_fallback").length, 0);
  });
});

test("C2: a run its person stopped is not carried on by a backup", async () => {
  await withServer(async ({ start, ended, call }) => {
    const a = make("antigravity=hang opencode=ok", { fallbacks: TO_OPENCODE, allowedTools: BOTH_RUN });
    const id = await start(a);
    await waitUntil(() => calls(a).length === 1, 20000);
    await call(`/api/sessions/${id}/stop`, { method: "POST" });
    await ended(a, 1);
    assert.deepEqual(calls(a).map((c) => c.engine), ["antigravity"]);
    assert.equal(logged(a.id, "automation_fallback").length, 0);
  });
});

test("C2: with the network down no backup is tried; the later retry stays as it was", async () => {
  // A host name no resolver accepts (a label over 63 characters) fails at once, without a query leaving the Mac.
  await withServer(async ({ run }) => {
    const a = make("antigravity=fail opencode=ok", { fallbacks: TO_OPENCODE, allowedTools: BOTH_RUN });
    await run(a);
    assert.deepEqual(calls(a).map((c) => c.engine), ["antigravity"]);
    assert.equal(logged(a.id, "automation_fallback").length, 0);
    assert.equal(logged(a.id, "automation_retry_scheduled").length, 1);
  }, { config: { apiBase: `http://${"a".repeat(64)}.invalid/v1` } });
});

test("C2: nothing new is started while the server is closing", async () => {
  await withServer(async ({ srv, start }) => {
    const a = make("antigravity=fail:1000 opencode=ok", { fallbacks: TO_OPENCODE, allowedTools: BOTH_RUN });
    await start(a);
    await waitUntil(() => calls(a).length === 1, 20000);
    await srv.close();
    await new Promise((r) => setTimeout(r, 2500));
    assert.deepEqual(calls(a).map((c) => c.engine), ["antigravity"]);
  });
});

test("C4: a backup engine without its own :run is skipped, with the reason logged, and the next step does the job", async () => {
  await withServer(async ({ run }) => {
    const a = make("antigravity=fail opencode=ok", { fallbacks: [...TO_OPENCODE, { engine: "workmate" }], allowedTools: ["antigravity:run"] });
    const s = await run(a);
    assert.deepEqual(calls(a).map((c) => c.engine), ["antigravity"], "OpenCode is never started");
    assert.equal(engineOf(s), "workmate");
    assert.equal(s.messages.at(-1).content, "done by workmate");
    const skipped = logged(a.id, "automation_fallback_skipped");
    assert.equal(skipped.length, 1);
    assert.match(JSON.stringify(skipped[0]), /opencode/);
    assert.match(String(skipped[0].reason), /\S/);
    assert.deepEqual(stored(a.id).allowedTools, ["antigravity:run"], "no permission was added");
  });
});

test("C4: the same permission list judges the backup: a tool it does not name is refused there too", async () => {
  await withServer(async ({ run, stub }) => {
    const a = make("antigravity=fail", { fallbacks: [{ engine: "workmate" }], allowedTools: ["antigravity:run"] });
    await run(a);
    assert.ok(stub.requests.length >= 2, "the model tried a command and was answered");
    assert.equal(fs.existsSync(path.join(dirs.workspace, "not-allowed.txt")), false);
    assert.match(JSON.stringify(stub.requests[1].body.messages), /not allowed to use bash/);
  }, { script: [{ toolCalls: [{ name: "bash", args: { command: "echo x > not-allowed.txt" } }] }, { content: "not done" }] });
});

test("C4: an automation that grants nothing runs its backup engine read-only", async () => {
  await withServer(async ({ run }) => {
    const a = make("antigravity=fail opencode=ok", { fallbacks: TO_OPENCODE });
    const s = await run(a);
    assert.deepEqual(calls(a).map((c) => [c.engine, c.mode]), [["antigravity", "plan"], ["opencode", "plan"]]);
    assert.equal(s.messages.at(-1).content, "done by opencode");
    assert.equal(logged(a.id, "automation_fallback_skipped").length, 0);
  });
});

test("C4: the first step is never skipped: without its :run it runs read-only, as before", async () => {
  await withServer(async ({ run }) => {
    const a = make("antigravity=ok", { fallbacks: TO_OPENCODE, allowedTools: ["opencode:run"] });
    await run(a);
    assert.deepEqual(calls(a).map((c) => [c.engine, c.mode]), [["antigravity", "plan"]]);
  });
});

test("C5: one time limit covers all steps together", async () => {
  await withServer(async ({ run }) => {
    // 6 s in all: 3.5 s go to the first engine, so the second (5 s) fits a limit of its own but not what is left.
    const a = make("antigravity=fail:3500 opencode=ok:5000", { fallbacks: TO_OPENCODE, allowedTools: BOTH_RUN });
    setMinutes(a.id, 0.1);
    const t0 = Date.now();
    await run(a);
    assert.deepEqual(calls(a).map((c) => c.engine), ["antigravity", "opencode"], "the backup was started");
    assert.equal(stored(a.id).lastOutcome, "timeout");
    assert.ok(Date.now() - t0 < 9000, `took ${Date.now() - t0} ms`);
  });
});

test("C2/C5: a step that used up the time limit is not followed by another", async () => {
  await withServer(async ({ run }) => {
    const a = make("antigravity=hang opencode=ok", { fallbacks: TO_OPENCODE, allowedTools: BOTH_RUN });
    setMinutes(a.id, 0.05);
    await run(a);
    assert.ok(!calls(a).some((c) => c.engine === "opencode"));
    assert.equal(stored(a.id).lastOutcome, "timeout");
  });
});

test("C6: a job a backup did counts once, as a success", async () => {
  await withServer(async ({ run }) => {
    const a = make("antigravity=fail opencode=ok", { fallbacks: TO_OPENCODE, allowedTools: BOTH_RUN, notify: "always" });
    await run(a);
    const r = stored(a.id);
    assert.equal(r.failStreak, 0);
    assert.equal(r.lastOutcome, "completed");
    assert.equal(r.lastProblems, 0);
    assert.equal(r.lastSummary, "done by opencode");
    assert.equal(logged(a.id, "automation_end").length, 1);
    assert.equal(logged(a.id, "automation_end")[0].outcome, "completed");
    assert.equal(logged(a.id, "automation_retry_scheduled").length, 0);
    assert.equal(notifications(a.title).length, 1, "one notification, for the run that counted");
  });
});

test("C6: every step failing is one failure, with one retry planned", async () => {
  await withServer(async ({ run }) => {
    const a = make("antigravity=fail opencode=fail", { fallbacks: TO_OPENCODE, allowedTools: BOTH_RUN });
    const s = await run(a);
    assert.deepEqual(calls(a).map((c) => c.engine), ["antigravity", "opencode"]);
    const r = stored(a.id);
    assert.equal(r.failStreak, 1);
    assert.equal(r.lastOutcome, "error");
    assert.equal(logged(a.id, "automation_end").length, 1);
    assert.equal(logged(a.id, "automation_retry_scheduled").length, 1);
    assert.equal(notifications(a.title).length, 1);
    assert.equal(userMessages(s).length, 1);
    assert.ok(s.lastError, "the task says it failed");
  });
});

test("C7: a move is logged and said in the task: which engine failed, why (one short line) and what goes on", async () => {
  await withServer(async ({ run }) => {
    const a = make("antigravity=fail opencode=ok", { fallbacks: TO_OPENCODE, allowedTools: BOTH_RUN });
    const s = await run(a);
    const moves = logged(a.id, "automation_fallback");
    assert.equal(moves.length, 1);
    const { level, title, session, from, to, reason } = moves[0];
    assert.deepEqual({ level, title, session, from, to }, { level: "warn", title: a.title, session: s.id, from: AGY, to: OC });
    assert.match(reason, /overloaded/);
    // Nobody watches an automation run, so what the person sees is what the task keeps.
    const notice = s.activity.filter((x) => x.k === "notice").find((x) => /antigravity/i.test(x.message) && /opencode/i.test(x.message) && /overloaded/.test(x.message));
    assert.ok(notice, `no such notice in the task: ${JSON.stringify(s.activity.filter((x) => x.k === "notice").map((x) => x.message.slice(0, 160)))}`);
    for (const t of [reason, notice.message]) assert.ok(!/SECOND LINE/.test(t), "the first line only");
    assert.ok(reason.length <= 200, `the reason is cut at 200 characters (${reason.length})`);
    assert.ok(!notice.message.includes("x".repeat(201)));
  });
});

test("C8: lastFallback says which step did the last run, and goes when the first one works again", async () => {
  await withServer(async ({ run }) => {
    const a = make("antigravity=fail opencode=ok", { fallbacks: TO_OPENCODE, allowedTools: BOTH_RUN });
    await run(a);
    const f = stored(a.id).lastFallback;
    assert.deepEqual([f?.from, f?.to], [AGY, OC]);
    assert.match(f.reason, /overloaded/);
    assert.ok(!Number.isNaN(Date.parse(f.at)), `at: ${f.at}`);
    automationUpdate({ mode: "update", id: a.id, prompt: `${a.title} DO[antigravity=ok]` }, dirs.workspace);
    assert.ok(stored(a.id).lastFallback, "still there until a run says otherwise");
    await run(a);
    assert.equal(calls(a).at(-1).engine, "antigravity");
    assert.equal("lastFallback" in stored(a.id), false);
  });
});

test("C8: a step without a model is named by its engine alone", async () => {
  await withServer(async ({ run }) => {
    const a = make("antigravity=fail", { model: "", fallbacks: [{ engine: "workmate" }], allowedTools: BOTH_RUN });
    await run(a);
    const f = stored(a.id).lastFallback;
    assert.deepEqual([f?.from, f?.to], ["antigravity", "workmate"]);
  });
});

// ---- Faults an independent review proved (2026-12-25) ----

const ALL_RUN = ["antigravity:run", "opencode:run", "codex:run"];
const WORKMATE = [{ engine: "workmate" }];
/** The first agent may have acted: no backup, no later retry, one failure. */
async function staysWith(engine, what) {
  await withServer(async ({ run, stub }) => {
    const a = make(`${engine}=${what}`, { engine, model: "", fallbacks: WORKMATE, allowedTools: ALL_RUN });
    const s = await run(a);
    assert.deepEqual(calls(a).map((c) => c.engine), [engine]);
    assert.equal(stub.requests.length, 0, "no second agent");
    assert.equal(s.engine, engine);
    assert.equal(logged(a.id, "automation_fallback").length, 0);
    assert.equal(logged(a.id, "automation_retry_scheduled").length, 0, "and no retry in five minutes");
    assert.equal(stored(a.id).lastOutcome, "error");
    assert.equal(stored(a.id).failStreak, 1);
  });
}
test("review 1a: Codex output nobody could read may hide work: nothing is started again", () => staysWith("codex", "unreadable"));
test("review 1b: Codex failed after starting an edit: nothing is started again", () => staysWith("codex", "edit"));
test("review 1c: Codex failed after starting a connector call: nothing is started again", () => staysWith("codex", "mcp"));
test("review 1d: a step still pending when the turn failed: nothing is started again", () => staysWith("opencode", "pending"));
test("review 1e: a sub-agent's step with no visible parent call: nothing is started again", () => staysWith("opencode", "child"));
test("review 3: a tool call without a result: no backup and no retry", () => staysWith("antigravity", "started"));

test("review 1, control: Codex failing before any step does go on to the backup", async () => {
  await withServer(async ({ run }) => {
    const a = make("codex=fail", { engine: "codex", model: "", fallbacks: WORKMATE, allowedTools: ALL_RUN });
    assert.equal((await run(a)).messages.at(-1).content, "done by workmate");
  });
});

test("review 2: engineApproval \"full\" gives an automation that grants nothing no write access, first step or backup", async () => {
  await withServer(async ({ run }) => {
    const a = make("antigravity=fail opencode=ok", { fallbacks: TO_OPENCODE });
    await run(a);
    assert.deepEqual(calls(a).map((c) => [c.engine, c.mode]), [["antigravity", "plan"], ["opencode", "plan"]]);
    const granted = make("antigravity=fail opencode=ok", { fallbacks: TO_OPENCODE, allowedTools: BOTH_RUN });
    await run(granted);
    assert.deepEqual(calls(granted).map((c) => [c.engine, c.mode]), [["antigravity", "default"], ["opencode", "build"]], "granted, both may work");
  }, { config: { engineApproval: "full" } });
});

test("review 3: stopped while the network is checked between two attempts: no backup, no retry, aborted", async () => {
  const real = dns.lookup;
  let checking = false, release;
  const gate = new Promise((r) => { release = r; });
  dns.lookup = async (...x) => { checking = true; await gate; return real(...x); };
  syncBuiltinESMExports();
  try {
    await withServer(async ({ start, ended, call, stub }) => {
      const a = make("antigravity=fail", { fallbacks: WORKMATE, allowedTools: ALL_RUN });
      const id = await start(a);
      await waitUntil(() => checking, 20000);
      assert.equal((await call(`/api/sessions/${id}/stop`, { method: "POST" })).status, 200);
      release();
      await ended(a, 1);
      assert.equal(stub.requests.length, 0, "no backup");
      assert.equal(logged(a.id, "automation_fallback").length, 0);
      assert.equal(logged(a.id, "automation_retry_scheduled").length, 0);
      assert.equal(stored(a.id).lastOutcome, "aborted");
      assert.equal(logged(a.id, "automation_end")[0].outcome, "aborted");
    });
  } finally { release(); dns.lookup = real; syncBuiltinESMExports(); }
});

/** One unattended Antigravity turn that ends "completed" with no step; the backup is WorkMate. */
const answered = (what, check) => withServer(async ({ run, stub }) => {
  const a = make(`antigravity=${what}`, { fallbacks: WORKMATE, allowedTools: ALL_RUN });
  check({ a, s: await run(a), stub, r: stored(a.id) });
});
const wentOn = ({ a, s, r }) => {
  assert.equal(logged(a.id, "automation_fallback").length, 1);
  assert.deepEqual(s.messages.map((m) => [m.role, m.content]), [["user", a.prompt], ["assistant", "done by workmate"]]);
  assert.equal(r.lastOutcome, "completed");
};
const stayed = (text) => ({ a, s, r, stub }) => {
  assert.equal(stub.requests.length, 0);
  assert.equal(logged(a.id, "automation_fallback").length, 0);
  assert.match(s.messages.at(-1).content, text);
  assert.equal(r.lastOutcome, "completed");
  assert.equal(r.failStreak, 0);
};
test("review 4a: \"completed\" with no step and no answer goes on to the backup", () => answered("empty", wentOn));
test("review 4b: a short quota notice as the whole answer goes on to the backup", () => answered("quota", wentOn));
test("review 4b: a short not-signed-in notice as the whole answer goes on to the backup", () => answered("signedout", wentOn));
test("review 4c: a normal short answer without steps is a finished job", () => answered("reminder", stayed(/^Reminder: water the plants$/)));
test("review 4c: a short answer about a quota is an answer, not a used-up quota", () => answered("quotatopic", stayed(/^Reminder: renew the API quota/)));
test("review 4d: a long answer that mentions quota is a finished job", () => answered("longquota", stayed(/API quota was half used/)));

test("review 4e: with a person present a short quota answer is shown as the answer, as before", async () => {
  const events = [];
  const session = Object.assign(createSession(dirs.workspace), { engine: "antigravity" });
  const outcome = await runTurn({ session, text: "attended DO[antigravity=quota]", mode: "agent", config: { ...testConfig("http://127.0.0.1:9/v1"), ...ENGINES }, emit: (e) => events.push(e), approve: async () => true, ask: async () => "" });
  assert.equal(outcome, "completed");
  assert.match(session.messages.at(-1).content, /reached your quota limit/);
  assert.equal(events.filter((e) => e.type === "error").length, 0);
});

const claudeCall = path.join(dirs.workspace, "fake-claude-call.json");
test("review 5: a Claude backup in an automation that grants tools is skipped, even with claude:run (it asks per action)", async () => {
  await withServer(async ({ run }) => {
    fs.rmSync(claudeCall, { force: true });
    const a = make("antigravity=fail", { fallbacks: [{ engine: "claude" }, ...WORKMATE], allowedTools: ["antigravity:run", "claude:run"] });
    const s = await run(a);
    assert.equal(fs.existsSync(claudeCall), false, "Claude Code is never started");
    const skipped = logged(a.id, "automation_fallback_skipped");
    assert.deepEqual(skipped.map((e) => e.to), ["claude"]);
    assert.match(String(skipped[0].reason), /\S/);
    assert.equal(s.messages.at(-1).content, "done by workmate");
  });
});

test("review 5: with nothing granted, a Claude backup runs", async () => {
  await withServer(async ({ run }) => {
    fs.rmSync(claudeCall, { force: true });
    const a = make("antigravity=fail", { fallbacks: [{ engine: "claude" }, ...WORKMATE] });
    const s = await run(a);
    assert.match(JSON.parse(fs.readFileSync(claudeCall, "utf8")).prompt, new RegExp(a.title));
    assert.equal(s.engine, "claude");
    assert.equal(logged(a.id, "automation_fallback_skipped").length, 0);
  });
});

test("review 6: the failed agent's task list does not stay with the task", async () => {
  await withServer(async ({ run }) => {
    const control = make("antigravity=todofail", { allowedTools: ALL_RUN });
    assert.match(JSON.stringify((await run(control)).todos), /plan of antigravity/, "without a backup the list is kept");
    const a = make("antigravity=todofail", { fallbacks: WORKMATE, allowedTools: ALL_RUN });
    const s = await run(a);
    assert.equal(s.messages.at(-1).content, "done by workmate");
    assert.ok(!s.todos?.length, JSON.stringify(s.todos));
  });
});

// ---- D. what the page saves through ----

test("D2: POST /api/automations takes the string form the page sends, and refuses a bad one", async () => {
  await withServer(async ({ call }) => {
    const a = make("");
    const post = (fallbacks) => call("/api/automations", { method: "POST", body: JSON.stringify({ mode: "update", id: a.id, fallbacks }) });
    assert.equal((await post(`opencode:${DEEPSEEK}, workmate`)).status, 200);
    assert.deepEqual(stored(a.id).fallbacks, [{ engine: "opencode", model: DEEPSEEK }, { engine: "workmate" }]);
    assert.notEqual((await post("gpt-9")).status, 200);
    assert.equal(stored(a.id).fallbacks.length, 2, "the good ones are kept");
  });
});
