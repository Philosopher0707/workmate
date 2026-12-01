// Runs belong to the daemon: a page that goes away does not stop a run, and a page can attach again.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tempDirs, stubModel, testConfig, waitUntil } from "./helpers.js";
import { startServer } from "../src/server.js";
import { automationUpdate } from "../src/automations.js";

const dirs = tempDirs();
after(() => dirs.cleanup());

async function withServer(script, fn) {
  const stub = await stubModel(script);
  const srv = await startServer({ workspace: dirs.workspace, config: testConfig(stub.apiBase), port: 0, scheduler: false, mcp: false, channels: false });
  const call = (p, init = {}) => fetch(new URL(p, srv.url), { ...init, headers: { "content-type": "application/json", "x-workmate-token": srv.token, ...(init.headers || {}) } });
  try { return await fn({ srv, call }); } finally { await srv.close(); await stub.close(); }
}

/** Read SSE events until `stop(e)` is true or the stream ends; returns them. */
async function events(res, stop = () => false) {
  const out = [];
  const dec = new TextDecoder();
  let buf = "";
  const reader = res.body.getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return out;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const e = JSON.parse(buf.slice(6, i));
      buf = buf.slice(i + 2);
      out.push(e);
      if (stop(e)) { await reader.cancel(); return out; }
    }
  }
}

test("closing the page leaves the run going; a new page replays it, answers the approval and sees the end", async () => {
  await withServer([
    { content: "Writing it now." , toolCalls: [{ name: "write_file", args: { path: "kept.txt", content: "still here" } }] },
    { content: "Done." },
  ], async ({ call }) => {
    const s = await (await call("/api/sessions", { method: "POST" })).json();
    // Page one: starts the task and goes away while the approval is waiting.
    const first = await events(await call(`/api/sessions/${s.id}/messages`, { method: "POST", body: JSON.stringify({ text: "write it", mode: "agent" }) }), (e) => e.type === "approval");
    assert.equal(first[0].type, "user");
    await new Promise((r) => setTimeout(r, 100));
    assert.ok((await (await call("/api/state")).json()).running.includes(s.id), "the run outlives the page");

    // Page two: attaches, gets the history so far including the open approval, answers it, follows to the end.
    const res = await call(`/api/sessions/${s.id}/events`);
    const seen = [];
    const dec = new TextDecoder();
    let buf = "";
    for await (const chunk of res.body) {
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const e = JSON.parse(buf.slice(6, i));
        buf = buf.slice(i + 2);
        seen.push(e);
        if (e.type === "approval") await call("/api/approvals", { method: "POST", body: JSON.stringify({ pendingId: e.pendingId, value: true }) });
      }
    }
    // Each model call is announced (turn, then what it carries) before its text: the page shows "thinking" meanwhile.
    assert.deepEqual(seen.slice(0, 4).map((e) => e.type), ["user", "turn", "context", "text"]);
    assert.equal(seen[0].messageIndex, 0);
    assert.equal(seen.filter((e) => e.type === "approval").length, 1);
    assert.equal(seen.at(-1).type, "done");
    assert.equal(seen.at(-1).reason, "completed");
    assert.equal(fs.readFileSync(path.join(dirs.workspace, "kept.txt"), "utf8"), "still here");

    // A third page after the end is told nothing is running; an answered approval is never replayed.
    const after3 = await events(await call(`/api/sessions/${s.id}/events`));
    assert.deepEqual(after3, [{ type: "done", reason: "not_running" }]);
  });
});

test("Stop still ends a run that no page is watching", async () => {
  await withServer([{ toolCalls: [{ name: "bash", args: { command: "sleep 20" } }] }, { content: "x" }], async ({ call }) => {
    const s = await (await call("/api/sessions", { method: "POST" })).json();
    await events(await call(`/api/sessions/${s.id}/messages`, { method: "POST", body: JSON.stringify({ text: "wait", mode: "agent" }) }), (e) => e.type === "approval");
    await call(`/api/sessions/${s.id}/stop`, { method: "POST" });
    await waitUntil(async () => !(await (await call("/api/state")).json()).running.includes(s.id), 5000);
  });
});

test("'run now' on an automation answers at once and the run can be followed", async () => {
  await withServer([{ content: "digest ready" }], async ({ call }) => {
    const a = automationUpdate({ mode: "create", title: "digest", prompt: "make the digest", scheduleType: "once", scheduledAt: "2099-01-01T00:00:00Z" }, dirs.workspace);
    const { sessionId } = await (await call(`/api/automations/${a.id}/run`, { method: "POST" })).json();
    const evs = await events(await call(`/api/sessions/${sessionId}/events`));
    assert.ok(evs.at(-1).type === "done");
  });
});

test("the API token is refused in a URL; file links use a key that only reads files", async () => {
  await withServer([{ content: "x" }], async ({ srv, call }) => {
    fs.writeFileSync(path.join(dirs.workspace, "shown.txt"), "visible");
    const html = await (await fetch(srv.url)).text();
    const key = html.match(/const FILE_KEY = "([0-9a-f]{32})"/)[1];
    assert.notEqual(key, srv.token);
    assert.equal((await fetch(new URL(`/api/state?token=${srv.token}`, srv.url))).status, 401);
    assert.equal((await fetch(new URL(`/api/file?path=shown.txt&token=${srv.token}`, srv.url))).status, 401);
    const f = await fetch(new URL(`/api/file?path=shown.txt&key=${key}`, srv.url));
    assert.equal(f.status, 200);
    assert.equal(await f.text(), "visible");
    assert.equal((await fetch(new URL(`/api/state?key=${key}`, srv.url))).status, 401, "the file key opens nothing else");
    assert.equal((await fetch(new URL(`/api/sessions?key=${key}`, srv.url), { method: "POST" })).status, 401);
    assert.equal((await call("/api/state")).status, 200);
  });
});

test("a crashed MCP server drops its tools, restarts a bounded number of times, then stays off", async () => {
  const { McpManager } = await import("../src/mcp.js");
  const fixture = path.join(path.dirname(new URL(import.meta.url).pathname), "fixtures", "mcp-echo.js");
  const cfg = path.join(dirs.home, "mcp.json");
  fs.writeFileSync(cfg, JSON.stringify({ mcpServers: { flaky: { command: process.execPath, args: [fixture, "--crashable"] } } }));
  const m = new McpManager({ restartDelaysMs: [50, 50] });
  try {
    await m.trust("flaky");
    for (let round = 1; round <= 3; round++) {
      const c = m.clients.get("flaky");
      assert.ok(c, `connected before crash ${round}`);
      assert.equal(await c.call("echo", { text: "hi" }), "echo: hi");
      await assert.rejects(c.call("crash", {}), /exited \(3\)/);
      assert.equal(m.connected().length, 0, "its tools are gone at once");
      if (round < 3) await waitUntil(() => m.clients.has("flaky"), 5000);
    }
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(m.clients.has("flaky"), false, "no restart after the budget is spent");
    assert.match(m.status()[0].error, /stopped\. Click Trust/);
    await m.trust("flaky"); // the user's Trust resets the budget
    assert.ok(m.clients.has("flaky"));
  } finally { m.closeAll(); fs.rmSync(cfg, { force: true }); fs.rmSync(path.join(dirs.home, "mcp-trust.json"), { force: true }); }
});

test("the daemon is ready at once while slow MCP servers start in the background, in parallel (2026-12-01 restart bug)", async () => {
  const { fingerprint } = await import("../src/mcp.js");
  const fixture = path.join(path.dirname(new URL(import.meta.url).pathname), "fixtures", "mcp-echo.js");
  const cfg = path.join(dirs.home, "mcp.json");
  const trust = path.join(dirs.home, "mcp-trust.json");
  const slow = (name) => ({ command: process.execPath, args: [fixture, "--slow-init", "1500"], name });
  const servers = { slowA: slow("a"), slowB: slow("b") };
  fs.writeFileSync(cfg, JSON.stringify({ mcpServers: servers }));
  fs.writeFileSync(trust, JSON.stringify(Object.fromEntries(Object.entries(servers).map(([n, sp]) => [n, fingerprint(sp)]))));
  const t0 = Date.now();
  const srv = await startServer({ workspace: dirs.workspace, config: testConfig("http://127.0.0.1:9"), port: 0, scheduler: false, mcp: true, channels: false });
  try {
    assert.ok(Date.now() - t0 < 1200, `ready in ${Date.now() - t0} ms, before any MCP server answered`);
    const call = (p) => fetch(new URL(p, srv.url), { headers: { "x-workmate-token": srv.token } });
    assert.equal((await call("/api/state")).status, 200, "the page can load while connectors start");
    await waitUntil(() => srv.app.mcp.connected().length === 2, 10000);
    // Two 1.5 s servers in parallel take about 1.5 s, not 3 s one after another.
    assert.ok(Date.now() - t0 < 2900, `both connected in ${Date.now() - t0} ms`);
  } finally { await srv.close(); fs.rmSync(cfg, { force: true }); fs.rmSync(trust, { force: true }); }
});

test("a connector still starting when WorkMate quits is not left running", async () => {
  const { McpManager, fingerprint } = await import("../src/mcp.js");
  const fixture = path.join(path.dirname(new URL(import.meta.url).pathname), "fixtures", "mcp-echo.js");
  const cfg = path.join(dirs.home, "mcp.json");
  const trust = path.join(dirs.home, "mcp-trust.json");
  const spec = { command: process.execPath, args: [fixture, "--slow-init", "300"] };
  fs.writeFileSync(cfg, JSON.stringify({ mcpServers: { s: spec } }));
  fs.writeFileSync(trust, JSON.stringify({ s: fingerprint(spec) }));
  const m = new McpManager();
  try {
    const started = m.startAll();
    m.closeAll();
    await started;
    assert.equal(m.connected().length, 0, "the late server was closed, not kept");
  } finally { m.closeAll(); fs.rmSync(cfg, { force: true }); fs.rmSync(trust, { force: true }); }
});

test("an automation may use exactly the tools the user allowed for it", async () => {
  const { loadAutomations } = await import("../src/automations.js");
  await withServer([
    { toolCalls: [{ name: "bash", args: { command: "echo ran > allowed.txt" } }, { name: "write_file", args: { path: "denied.txt", content: "x" } }] },
    { content: "bash done; write_file was refused, so that step is not done." },
  ], async ({ call }) => {
    const a = automationUpdate({ mode: "create", title: "perm", prompt: "do both", scheduleType: "once", scheduledAt: "2099-01-01T00:00:00Z", allowedTools: "bash" }, dirs.workspace);
    assert.deepEqual(a.allowedTools, ["bash"]);
    const { sessionId } = await (await call(`/api/automations/${a.id}/run`, { method: "POST" })).json();
    await events(await call(`/api/sessions/${sessionId}/events`));
    await waitUntil(() => loadAutomations().find((x) => x.id === a.id).lastRunAt);
    assert.equal(fs.readFileSync(path.join(dirs.workspace, "allowed.txt"), "utf8"), "ran\n");
    assert.equal(fs.existsSync(path.join(dirs.workspace, "denied.txt")), false);
    const ran = loadAutomations().find((x) => x.id === a.id);
    assert.equal(ran.lastProblems, 1);
    // The UI edits the list through the API; junk is refused.
    const upd = await (await call("/api/automations", { method: "POST", body: JSON.stringify({ mode: "update", id: a.id, allowedTools: ["bash", "edit_file"] }) })).json();
    assert.deepEqual(upd.allowedTools, ["bash", "edit_file"]);
    assert.equal((await call("/api/automations", { method: "POST", body: JSON.stringify({ mode: "update", id: a.id, allowedTools: ["rm -rf /"] }) })).status, 400);
  });
});

test("granting tools to an automation is asked every time, even after 'always allow'", async () => {
  const { runTurn } = await import("../src/agent.js");
  const { createSession } = await import("../src/sessions.js");
  const { stubModel: sm } = await import("./helpers.js");
  const stub = await sm([
    { toolCalls: [{ name: "automation_update", args: { mode: "create", title: "a", prompt: "p", scheduleType: "once", scheduledAt: "2099-01-01T00:00:00Z" } }] },
    { toolCalls: [{ name: "automation_update", args: { mode: "create", title: "b", prompt: "p", scheduleType: "once", scheduledAt: "2099-01-01T00:00:00Z", allowedTools: ["bash"] } }] },
    { content: "ok" },
  ]);
  try {
    const asked = [];
    const session = createSession(dirs.workspace);
    await runTurn({ session, text: "go", mode: "agent", config: testConfig(stub.apiBase), approve: async (c) => { asked.push(c.args.title); return c.args.title === "a" ? "always" : false; } });
    assert.deepEqual(asked, ["a", "b"], "the grant was shown although automation_update was 'always' allowed");
  } finally { await stub.close(); }
});

test("scheduler: a long automation does not hold up another, and a run past its time limit is stopped", async () => {
  const { loadAutomations } = await import("../src/automations.js");
  // The model answers "slow" prompts only after a long wait, "fast" ones at once.
  const http = await import("node:http");
  const server = http.createServer((req, res) => {
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
      const slow = b.includes("SLOW");
      const reply = () => { res.writeHead(200, { "content-type": "text/event-stream" }); res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "done" }, finish_reason: "stop" }] })}\n\n`); res.end("data: [DONE]\n\n"); };
      if (slow) setTimeout(reply, 5000); else reply();
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const srv = await startServer({ workspace: dirs.workspace, config: { ...testConfig(`http://127.0.0.1:${server.address().port}/v1`), streamIdleMs: 60000 }, port: 0, scheduler: false, mcp: false, channels: false });
  try {
    const past = new Date(Date.now() - 1000).toISOString();
    const slow = automationUpdate({ mode: "create", title: "slow", prompt: "SLOW job", scheduleType: "once", scheduledAt: "2099-01-01T00:00:00Z", maxMinutes: 1 }, dirs.workspace);
    const fast = automationUpdate({ mode: "create", title: "fast", prompt: "fast job", scheduleType: "once", scheduledAt: "2099-01-01T00:00:00Z" }, dirs.workspace);
    const list = loadAutomations();
    for (const x of list) if ([slow.id, fast.id].includes(x.id)) x.nextRunAt = past;
    fs.writeFileSync(path.join(process.env.WORKMATE_HOME, "automations.json"), JSON.stringify(list));
    const t0 = Date.now();
    const ticking = srv.tick();
    await waitUntil(() => loadAutomations().find((x) => x.id === fast.id).lastRunAt, 4000);
    assert.ok(Date.now() - t0 < 4000, "the fast automation finished while the slow one was still running");
    srv.tick(); // a second tick while 'slow' runs must not start it twice
    assert.equal((await srv.app.busy.size), 1);
    await ticking;
    assert.equal(loadAutomations().find((x) => x.id === slow.id).lastOutcome, "completed");
  } finally { await srv.close(); server.closeAllConnections(); server.close(); }
});

test("an automation run that exceeds its time limit is stopped and recorded as a timeout", async () => {
  const { loadAutomations } = await import("../src/automations.js");
  await withServer([{ toolCalls: [{ name: "bash", args: { command: "sleep 30" } }] }, { content: "x" }], async ({ srv }) => {
    const a = automationUpdate({ mode: "create", title: "stuck", prompt: "hang", scheduleType: "once", scheduledAt: "2099-01-01T00:00:00Z", allowedTools: ["bash"], maxMinutes: 1 }, dirs.workspace);
    const list = loadAutomations();
    const me = list.find((x) => x.id === a.id);
    me.nextRunAt = new Date(Date.now() - 1000).toISOString();
    me.maxMinutes = 0.01; // 0.6 s, set directly: the API only accepts whole minutes
    fs.writeFileSync(path.join(process.env.WORKMATE_HOME, "automations.json"), JSON.stringify(list));
    const t0 = Date.now();
    await srv.tick();
    assert.ok(Date.now() - t0 < 6000, `took ${Date.now() - t0} ms`);
    const ran = loadAutomations().find((x) => x.id === a.id);
    assert.equal(ran.lastOutcome, "timeout");
    assert.match(ran.lastProblemSample.join("\n"), /time limit/);
  });
});
