// Playbooks with receipts: steps count as done only when WorkMate's own check verifies them.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tempDirs, stubModel, testConfig, httpStub } from "./helpers.js";
import { runTurn } from "../src/agent.js";
import { createSession } from "../src/sessions.js";
import { checkReceipt, validateExpect, fill } from "../src/receipts.js";
import { validatePlaybook, EXAMPLE, listPlaybooks } from "../src/playbooks.js";
import { failLines } from "../src/notify.js";

const dirs = tempDirs();
after(() => dirs.cleanup());
const pbDir = path.join(dirs.workspace, ".workmate", "playbooks");
const save = (pb, name = pb.name) => { fs.mkdirSync(pbDir, { recursive: true }); fs.writeFileSync(path.join(pbDir, `${name}.json`), JSON.stringify(pb)); };
const said = (events) => events.filter((e) => e.type === "text").map((e) => e.delta).join("");
async function play(text, script, { approve = async () => true } = {}) {
  const stub = await stubModel(script);
  const session = createSession(dirs.workspace);
  const events = [];
  try {
    const outcome = await runTurn({ session, text, mode: "agent", config: testConfig(stub.apiBase), emit: (e) => events.push(e), approve });
    return { outcome, events, requests: stub.requests, session, report: events.filter((e) => e.type === "text").map((e) => e.delta).join("") };
  } finally { await stub.close(); }
}

test("validation: the example is valid; mistakes are named", () => {
  assert.deepEqual(validatePlaybook(EXAMPLE), []);
  const bad = validatePlaybook({ name: "Bad Name", steps: [{ id: "a" }, { id: "a", do: "x", attempts: 9 }, { id: "c", expect: { file: "x", nonsense: 1 } }, { id: "d", expect: { file: "x", http: "y" } }] });
  const text = bad.join("\n");
  for (const want of [/name:/, /needs "do", "expect" or both/, /used twice/, /attempts/, /unknown field "nonsense"/, /exactly one of/]) assert.match(text, want);
  assert.deepEqual(validateExpect({ file: "a", matches: "(" }), ["expect[0]: matches is not a valid regular expression"]);
  assert.throws(() => fill("{{nope}}", { workspace: "/w" }), /unknown variable \{\{nope\}\}/);
  assert.equal(fill("r/{{date}}.md", { workspace: "/w", now: new Date("2026-11-10T23:30:00Z") }), "r/2026-11-10.md");
});

test("receipts: file exists, fresh, content and JSON; stale and missing are named", async () => {
  const f = path.join(dirs.workspace, "r.json");
  fs.writeFileSync(f, JSON.stringify({ overall: "pass", n: { ok: true } }));
  const ctx = { workspace: dirs.workspace, config: {} };
  assert.equal((await checkReceipt({ file: "r.json", json: { overall: "pass", "n.ok": true }, fresh_minutes: 5 }, ctx)).ok, true);
  assert.match((await checkReceipt({ file: "r.json", json: { overall: "fail" } }, ctx)).evidence, /overall is "pass", wanted "fail"/);
  assert.match((await checkReceipt({ file: "missing.md" }, ctx)).evidence, /does not exist/);
  fs.utimesSync(f, new Date(Date.now() - 3600000), new Date(Date.now() - 3600000));
  assert.match((await checkReceipt({ file: "r.json", fresh_minutes: 10 }, ctx)).evidence, /stale: 60 min old, limit 10/);
  assert.match((await checkReceipt({ file: "../outside.txt" }, ctx)).evidence, /outside|escape|workspace/i, "confined to the workspace");
  fs.writeFileSync(path.join(dirs.workspace, "empty.txt"), "");
  assert.match((await checkReceipt({ file: "empty.txt" }, ctx)).evidence, /is empty/);
});

test("receipts: http only for allowed local addresses; command needs approval", async () => {
  const srv = await httpStub((req, res) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ status: "ok", items: 12 })); });
  try {
    const port = new URL(srv.url).port;
    const url = `http://localhost:${port}/health`;
    assert.match((await checkReceipt({ http: url }, { workspace: dirs.workspace, config: {} })).evidence, /GET .*: .*/, "not allowed unless listed");
    assert.equal((await checkReceipt({ http: url }, { workspace: dirs.workspace, config: {} })).ok, false);
    const ok = await checkReceipt({ http: url, json: { status: "ok", items: 12 } }, { workspace: dirs.workspace, config: { localOrigins: `localhost:${port}` } });
    assert.equal(ok.ok, true, ok.evidence);
  } finally { await srv.close(); }
  const cmd = { command: "test -f r.json && echo hi", stdout_contains: "hi" };
  assert.match((await checkReceipt(cmd, { workspace: dirs.workspace })).evidence, /no approval/);
  assert.match((await checkReceipt(cmd, { workspace: dirs.workspace, approve: async () => "Refused: not allowed" })).evidence, /Refused: not allowed/);
  assert.equal((await checkReceipt(cmd, { workspace: dirs.workspace, approve: async () => true })).ok, true);
  assert.match((await checkReceipt({ command: "exit 3" }, { workspace: dirs.workspace, approve: async () => true })).evidence, /exited 3, wanted 0/);
});

test("a playbook run: verified, retried until verified, unverified when no receipt, one stream end", async () => {
  save({ name: "demo", description: "d", steps: [
    { id: "note", do: "Write note.txt containing hi", expect: { file: "note.txt", contains: "hi" } },
    { id: "gate", expect: { command: "test -f note.txt", exit: 0 } },
    { id: "second", do: "Write second.txt", expect: { file: "second.txt" }, attempts: 2 },
    { id: "loose", do: "Say ok" },
  ] });
  const r = await play("/playbook demo", [
    { toolCalls: [{ name: "write_file", args: { path: "note.txt", content: "hi there" } }] }, { content: "written" },
    { content: "done (but I wrote nothing)" },                                                                  // second, attempt 1: no file
    { toolCalls: [{ name: "write_file", args: { path: "second.txt", content: "2" } }] }, { content: "now written" }, // attempt 2 fixes it
    { content: "ok" },
  ]);
  assert.equal(r.outcome, "completed");
  assert.match(r.report, /3 verified, 0 failed, 1 unverified, 0 skipped/);
  assert.match(r.report, /^PASS note — file note\.txt/m);
  assert.match(r.report, /^PASS gate — `test -f note\.txt` exited 0/m);
  assert.match(r.report, /^PASS second — file second\.txt .* \(attempt 2\)/m);
  assert.match(r.report, /^UNVERIFIED loose — ran, but no receipt was defined, so it is not counted as done/m);
  assert.match(r.requests[3].body.messages.at(-1).content, /attempt 2\) The check for this step failed: file second\.txt does not exist/, "the retry carries the reason");
  assert.equal(r.events.filter((e) => e.type === "done").length, 1, "the stream ends once, at the end");
  assert.equal(r.session.messages.at(-1).role, "assistant");
  assert.equal(r.session.messages[0].content, "/playbook demo");
  assert.deepEqual(failLines(r.report), [], "no FAIL lines when nothing failed");
});

test("a failed receipt stops the playbook, skips the rest and shows FAIL lines automations notice", async () => {
  save({ name: "broken", steps: [{ id: "make", do: "Write out.txt", expect: { file: "out.txt" }, attempts: 2 }, { id: "after", do: "never runs", expect: { file: "x" } }] });
  const r = await play("/playbook broken", [{ content: "claimed done" }, { content: "claimed done again" }]);
  assert.match(r.report, /0 verified, 1 failed, 0 unverified, 1 skipped/);
  assert.match(r.report, /^FAIL make — file out\.txt does not exist \(after 2 attempts\)/m);
  assert.match(r.report, /^SKIPPED after — not run: step make failed/m);
  assert.equal(r.requests.length, 2, "bounded: two attempts, then stop; the skipped step never reached the model");
  assert.equal(failLines(r.report).length, 1);
});

test("unattended, a command receipt is refused unless bash is allowed; list, check, example and invalid playbooks", async () => {
  save({ name: "cmdonly", steps: [{ id: "c", expect: { command: "echo hi" } }] });
  const quiet = await play("/playbook cmdonly", [], { approve: null });
  assert.match(quiet.report, /^FAIL c — command not run: no approval/m);
  save({ name: "wrong", steps: [{ id: "x" }] });
  assert.match((await play("/playbook wrong", [])).report, /has problems and was not run:\n- steps\[0\]: needs "do", "expect" or both/);
  const list = (await play("/playbook", [])).report;
  assert.match(list, /- demo \(project, 4 steps\): d[\s\S]*- wrong \(project, 1 steps\) — INVALID/);
  assert.match((await play("/playbook check demo", [])).report, /Playbook demo is valid: 4 steps/);
  assert.match((await play("/playbook example", [])).report, /"expect": \{[\s\S]*"file": "reports\/\{\{date\}\}\.md"/);
  assert.match((await play("/playbook nope", [])).report, /No playbook named "nope"\. Available: broken, cmdonly, demo, wrong/);
  assert.equal(listPlaybooks(dirs.workspace).length, 4);
});

test("a receipt file the agent typed itself is rejected when the step says it must come from a command (live run: the model tried to write the harness report)", async () => {
  save({ name: "forge", steps: [{ id: "report", do: "Produce harness.json", expect: { file: "harness.json", json: { overall: "pass" }, not_written_by_agent: true }, attempts: 1 }] });
  const r = await play("/playbook forge", [
    { toolCalls: [{ name: "write_file", args: { path: "harness.json", content: JSON.stringify({ overall: "pass" }) } }] }, { content: "harness is green" },
  ]);
  assert.match(r.report, /^FAIL report — file harness\.json was written by the agent's own file tools, not produced by a command/m);
  const honest = await play("/playbook forge", [{ toolCalls: [{ name: "bash", args: { command: `echo '{"overall":"pass"}' > harness.json` } }] }, { content: "ran it" }]);
  assert.match(honest.report, /^PASS report — file harness\.json/m, "a command-produced file passes");
});

test("command receipts take their own timeout (a harness run needs more than two minutes)", async () => {
  assert.deepEqual(validateExpect({ command: "x", timeout_s: 0 }), ["expect[0]: timeout_s must be 1-1800"]);
  assert.deepEqual(validateExpect({ command: "x", timeout_s: 900 }), []);
  const slow = await checkReceipt({ command: "sleep 3; echo done", stdout_contains: "done", timeout_s: 10 }, { workspace: dirs.workspace, approve: async () => true });
  assert.equal(slow.ok, true, slow.evidence);
  const cut = await checkReceipt({ command: "sleep 5", timeout_s: 1 }, { workspace: dirs.workspace, approve: async () => true });
  assert.equal(cut.ok, false);
  assert.match(cut.evidence, /exited/);
});
