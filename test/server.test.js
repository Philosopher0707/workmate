// End to end through the real daemon: HTTP API, SSE stream, approvals, questions,
// MCP (stdio and HTTP, with trust), settings, skills, memory and the scheduler.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tempDirs, stubModel, testConfig, httpStub } from "./helpers.js";
import { startServer } from "../src/server.js";
import { McpClient, McpHttpClient } from "../src/mcp.js";
import { automationUpdate, loadAutomations } from "../src/automations.js";
import { getSession, listSessions } from "../src/sessions.js";
import { writeMemory } from "../src/memory.js";

const dirs = tempDirs();
after(() => dirs.cleanup());
const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "mcp-echo.js");

async function withServer(script, fn, opts = {}) {
  const stub = await stubModel(script);
  const srv = await startServer({ workspace: dirs.workspace, config: testConfig(stub.apiBase), port: 0, scheduler: false, mcp: opts.mcp ?? false, channels: false });
  const call = (p, init = {}) => fetch(new URL(p, srv.url), { ...init, headers: { "content-type": "application/json", "x-workmate-token": srv.token, ...(init.headers || {}) } });
  try { return await fn({ srv, stub, call }); } finally { await srv.close(); await stub.close(); }
}

/** Read an SSE response, answering approvals with `decide` and questions with `answer`. */
async function readEvents(res, call, { decide = () => true, answer = () => "yes" } = {}) {
  const events = [];
  const dec = new TextDecoder();
  let buf = "";
  for await (const chunk of res.body) {
    buf += dec.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const e = JSON.parse(buf.slice(6, i));
      buf = buf.slice(i + 2);
      events.push(e);
      if (e.type === "approval") await call("/api/approvals", { method: "POST", body: JSON.stringify({ pendingId: e.pendingId, value: decide(e) }) });
      if (e.type === "question") await call("/api/answers", { method: "POST", body: JSON.stringify({ pendingId: e.pendingId, value: answer(e) }) });
    }
  }
  return events;
}

const send = async (call, text, mode = "agent", opts) => {
  const s = await (await call("/api/sessions", { method: "POST" })).json();
  const events = await readEvents(await call(`/api/sessions/${s.id}/messages`, { method: "POST", body: JSON.stringify({ text, mode }) }), call, opts);
  return { session: s, events };
};

test("the API refuses requests without the token or with a foreign Host", async () => {
  await withServer([{ content: "x" }], async ({ srv }) => {
    assert.equal((await fetch(new URL("/api/state", srv.url))).status, 401);
    const html = await (await fetch(srv.url)).text();
    assert.ok(html.includes(srv.token), "the page carries the token");
    // fetch() replaces a custom Host header, so send this one with raw http.
    const status = (host) => new Promise((resolve) => http.get({ host: "127.0.0.1", port: srv.port, path: "/api/state", headers: { host, "x-workmate-token": srv.token } }, (r) => { r.resume(); resolve(r.statusCode); }));
    assert.equal(await status("evil.example:80"), 403);
    assert.equal(await status(`127.0.0.1:${srv.port}`), 200);
  });
});

test("a full turn over HTTP: stream, approval, file written, file served sandboxed", async () => {
  await withServer([
    { toolCalls: [{ name: "write_file", args: { path: "out/hello.html", content: "<h1>hi</h1>" } }] },
    { toolCalls: [{ name: "present_files", args: { paths: ["out/hello.html"] } }] },
    { content: "Your page is ready." },
  ], async ({ call }) => {
    const { session, events } = await send(call, "make a page");
    assert.equal(events.filter((e) => e.type === "approval").length, 1);
    assert.equal(events.at(-1).type, "done");
    assert.equal(events.at(-1).reason, "completed");
    assert.equal(fs.readFileSync(path.join(dirs.workspace, "out/hello.html"), "utf8"), "<h1>hi</h1>");
    const file = await call(`/api/file?path=${encodeURIComponent("out/hello.html")}`);
    assert.equal(file.headers.get("content-security-policy"), "sandbox");
    assert.equal(await file.text(), "<h1>hi</h1>");
    assert.equal((await call(`/api/file?path=${encodeURIComponent("../home/sessions")}`)).status, 400);
    const saved = getSession(session.id);
    assert.equal(saved.title, "make a page");
    assert.equal(saved.messages.at(-1).content, "Your page is ready.");
  });
});

test("denied and 'always' approvals over HTTP", async () => {
  await withServer([
    { toolCalls: [{ name: "bash", args: { command: "touch should-not-exist" } }] },
    { content: "Understood." },
  ], async ({ call }) => {
    const { events } = await send(call, "touch it", "agent", { decide: () => false });
    assert.equal(fs.existsSync(path.join(dirs.workspace, "should-not-exist")), false);
    assert.match(events.find((e) => e.type === "tool_result").output, /declined/);
  });
  await withServer([
    { toolCalls: [{ name: "bash", args: { command: "echo 1 >> always.txt" } }] },
    { toolCalls: [{ name: "bash", args: { command: "echo 2 >> always.txt" } }] },
    { content: "done" },
  ], async ({ call }) => {
    const { events } = await send(call, "twice", "agent", { decide: () => "always" });
    assert.equal(events.filter((e) => e.type === "approval").length, 1);
    assert.equal(fs.readFileSync(path.join(dirs.workspace, "always.txt"), "utf8"), "1\n2\n");
  });
});

test("questions from ask_user are answered through the API", async () => {
  await withServer([{ toolCalls: [{ name: "ask_user", args: { question: "Tone?", options: ["formal", "casual"] } }] }, { content: "ok" }], async ({ call, stub }) => {
    const { events } = await send(call, "write", "agent", { answer: () => "casual" });
    const q = events.find((e) => e.type === "question");
    assert.deepEqual([q.question, q.options], ["Tone?", ["formal", "casual"]]);
    assert.match(stub.requests[1].body.messages.at(-1).content, /answered: casual/);
  });
});

test("bad input is rejected with 4xx", async () => {
  await withServer([{ content: "x" }], async ({ call }) => {
    const s = await (await call("/api/sessions", { method: "POST" })).json();
    assert.equal((await call(`/api/sessions/${s.id}/messages`, { method: "POST", body: JSON.stringify({ text: "" }) })).status, 400);
    assert.equal((await call(`/api/sessions/${s.id}/messages`, { method: "POST", body: JSON.stringify({ text: "x", mode: "yolo" }) })).status, 400);
    assert.equal((await call(`/api/sessions/../../etc/messages`, { method: "POST", body: "{}" })).status, 404);
    assert.equal((await call("/api/automations", { method: "POST", body: JSON.stringify({ mode: "create", title: "t", prompt: "p", scheduleType: "recurring", rrule: "FREQ=SECONDLY" }) })).status, 400);
    assert.equal((await call("/api/approvals", { method: "POST", body: JSON.stringify({ pendingId: "nope", value: true }) })).status, 404);
    assert.equal((await call("/api/memory?name=../../etc/passwd")).status, 400);
  });
});

test("settings: the key is write-only and applies to the next turn", async () => {
  await withServer([{ content: "hi" }], async ({ call, stub }) => {
    const r = await (await call("/api/settings", { method: "POST", body: JSON.stringify({ apiKey: "sk-new", model: "vendor/new-model" }) })).json();
    assert.equal(r.apiKey, true);
    assert.equal(r.model, "vendor/new-model");
    assert.ok(!JSON.stringify(await (await call("/api/state")).json()).includes("sk-new"));
    await send(call, "hello");
    assert.equal(stub.requests.at(-1).headers.authorization, "Bearer sk-new");
    assert.equal(stub.requests.at(-1).body.model, "vendor/new-model");
    assert.equal((await call("/api/settings", { method: "POST", body: JSON.stringify({ maxTurns: "zero" }) })).status, 400);
  });
});

test("skills can be disabled and memory files read through the API", async () => {
  await withServer([{ content: "x" }], async ({ call }) => {
    assert.equal((await call("/api/skills/html-slides/disable", { method: "POST" })).status, 200);
    let st = await (await call("/api/state")).json();
    assert.equal(st.skills.find((s) => s.name === "html-slides").enabled, false);
    await call("/api/skills/html-slides/enable", { method: "POST" });
    st = await (await call("/api/state")).json();
    assert.equal(st.skills.find((s) => s.name === "html-slides").enabled, true);
    assert.equal((await call("/api/skills/no-such/disable", { method: "POST" })).status, 404);
    writeMemory(dirs.workspace, { kind: "long_term", content: "Prefers tables." });
    assert.match((await (await call("/api/memory?scope=project")).json()).text, /Prefers tables/);
  });
});

test("MCP stdio client lists and calls tools of a real server", async () => {
  const c = new McpClient("echo", { command: process.execPath, args: [FIXTURE] });
  try {
    assert.deepEqual((await c.start()).map((t) => t.name), ["echo"]);
    assert.equal(await c.call("echo", { text: "ping" }), "echo: ping");
  } finally { c.close(); }
});

test("MCP HTTP client speaks Streamable HTTP with JSON and SSE replies and keeps the session id", async () => {
  const seen = [];
  const stub = await httpStub((req, res) => {
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
      const msg = JSON.parse(b);
      seen.push({ method: msg.method, session: req.headers["mcp-session-id"] || null });
      if (msg.id === undefined) { res.writeHead(202); return res.end(); }
      const reply = (result, sse) => {
        const body = JSON.stringify({ jsonrpc: "2.0", id: msg.id, result });
        if (sse) { res.writeHead(200, { "content-type": "text/event-stream" }); res.end(`event: message\ndata: ${body}\n\n`); }
        else { res.writeHead(200, { "content-type": "application/json", ...(msg.method === "initialize" ? { "mcp-session-id": "sess-1" } : {}) }); res.end(body); }
      };
      if (msg.method === "initialize") reply({ protocolVersion: "2025-06-18", capabilities: {} });
      else if (msg.method === "tools/list") reply({ tools: [{ name: "add", inputSchema: { type: "object" } }] }, true);
      else if (msg.method === "tools/call") reply({ content: [{ type: "text", text: String(msg.params.arguments.a + msg.params.arguments.b) }] }, true);
    });
  });
  const c = new McpHttpClient("calc", { url: `${stub.url}/mcp` });
  try {
    assert.deepEqual((await c.start()).map((t) => t.name), ["add"]);
    assert.equal(await c.call("add", { a: 2, b: 3 }), "5");
    assert.deepEqual(seen.map((s) => s.session), [null, "sess-1", "sess-1", "sess-1"]);
  } finally { c.close(); await stub.close(); }
});

test("MCP servers start only after the user trusts them, and their tools then reach the model", async () => {
  const cfg = path.join(dirs.home, "mcp.json");
  fs.writeFileSync(cfg, JSON.stringify({ mcpServers: { echo: { command: process.execPath, args: [FIXTURE] }, broken: { command: "/nonexistent/binary" } } }));
  try {
    await withServer([
      { content: "no tools yet" },
      { toolCalls: [{ name: "mcp__echo__echo", args: { text: "from model" } }] },
      { content: "done" },
    ], async ({ call, stub }) => {
      let st = await (await call("/api/state")).json();
      assert.deepEqual(st.mcp.map((s) => [s.name, s.trusted, s.connected]), [["echo", false, false], ["broken", false, false]], "untrusted servers are not started");
      await send(call, "first");
      assert.ok(!stub.requests[0].body.tools.some((t) => t.function.name.startsWith("mcp__")));
      const trusted = await (await call("/api/mcp/echo/trust", { method: "POST" })).json();
      assert.deepEqual([trusted.trusted, trusted.connected, trusted.tools], [true, true, 1]);
      const broken = await (await call("/api/mcp/broken/trust", { method: "POST" })).json();
      assert.equal(broken.connected, false);
      assert.ok(broken.error, "a failing server is reported, not fatal");
      const { events } = await send(call, "echo");
      assert.ok(events.some((e) => e.type === "approval" && e.name === "mcp__echo__echo"));
      assert.equal(events.find((e) => e.type === "tool_result").output, "echo: from model");
      // Changing a trusted server's config revokes the trust.
      fs.writeFileSync(cfg, JSON.stringify({ mcpServers: { echo: { command: process.execPath, args: [FIXTURE, "--changed"] } } }));
      st = await (await call("/api/state")).json();
      assert.equal(st.mcp.find((s) => s.name === "echo").trusted, false);
    }, { mcp: true });
  } finally { fs.rmSync(cfg, { force: true }); fs.rmSync(path.join(dirs.home, "mcp-trust.json"), { force: true }); }
});

test("the mcp_config tool adds a server that stays untrusted", async () => {
  await withServer([
    { toolCalls: [{ name: "mcp_config", args: { action: "add", name: "files", command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"] } }] },
    { content: "added" },
  ], async ({ call }) => {
    const { events } = await send(call, "add the filesystem connector");
    assert.match(events.find((e) => e.type === "tool_result").output, /not active yet[\s\S]*Trust/);
    const st = await (await call("/api/state")).json();
    assert.deepEqual(st.mcp.map((s) => [s.name, s.trusted, s.connected]), [["files", false, false]]);
    assert.equal(fs.statSync(path.join(dirs.home, "mcp.json")).mode & 0o777, 0o600);
  });
  fs.rmSync(path.join(dirs.home, "mcp.json"), { force: true });
});

test("scheduler: a due automation runs unattended and cannot write", async () => {
  const a = automationUpdate({ mode: "create", title: "nightly", prompt: "write a file", scheduleType: "once", scheduledAt: new Date(Date.now() + 60000).toISOString() }, dirs.workspace);
  const list = loadAutomations();
  list.find((x) => x.id === a.id).nextRunAt = new Date(Date.now() - 1000).toISOString();
  fs.writeFileSync(path.join(dirs.home, "automations.json"), JSON.stringify(list));
  await withServer([
    { toolCalls: [{ name: "write_file", args: { path: "auto.txt", content: "x" } }] },
    { content: "I could not write the file." },
  ], async ({ srv }) => {
    await srv.tick();
    assert.equal(fs.existsSync(path.join(dirs.workspace, "auto.txt")), false);
    const ran = loadAutomations().find((x) => x.id === a.id);
    assert.equal(ran.lastOutcome, "completed");
    assert.equal(ran.enabled, false);
    const s = getSession(listSessions().find((x) => x.title === "⏰ nightly").id);
    assert.match(s.messages.find((m) => m.role === "tool").content, /not allowed to use write_file with nobody present/);
    assert.equal(ran.lastProblems, 1, "the refused step is recorded, not hidden behind 'completed'");
    assert.match(ran.lastProblemSample[0], /^write_file: Refused/);
  });
});

test("hardening: the data folder is private, the page and API carry security headers, the token is checked", async () => {
  fs.chmodSync(dirs.home, 0o755); // as an older install left it
  await withServer([], async ({ srv, call }) => {
    assert.equal(fs.statSync(dirs.home).mode & 0o077, 0, "starting the daemon closes the folder to other accounts");
    const page = await fetch(srv.url);
    assert.match(page.headers.get("content-security-policy"), /default-src 'self'.*frame-ancestors 'none'/);
    assert.equal(page.headers.get("x-frame-options"), "DENY");
    assert.equal(page.headers.get("referrer-policy"), "no-referrer");
    const state = await call("/api/state");
    assert.equal(state.status, 200);
    assert.equal(state.headers.get("x-content-type-options"), "nosniff");
    for (const bad of ["", "x", srv.token.slice(0, -1), srv.token + "0"]) {
      assert.equal((await fetch(new URL("/api/state", srv.url), { headers: { "x-workmate-token": bad } })).status, 401, `token ${JSON.stringify(bad)}`);
    }
  });
});

test("a task from another folder works in the folder chosen now, never silently in the old one", async () => {
  const oldDir = fs.mkdtempSync(path.join(dirs.root, "old-"));
  const { createSession } = await import("../src/sessions.js");
  const task = createSession(oldDir, "from the old folder");
  await withServer([
    { toolCalls: [{ name: "write_file", args: { path: "made.txt", content: "x" } }] },
    { content: "done" },
  ], async ({ call }) => {
    const res = await call(`/api/sessions/${task.id}/messages`, { method: "POST", body: JSON.stringify({ text: "make a file" }) });
    const events = await readEvents(res, call);
    assert.match(events.find((e) => e.type === "notice").message, /started in .*old-.*now works in the folder you chose/);
    assert.equal(fs.existsSync(path.join(dirs.workspace, "made.txt")), true, "written in the chosen folder");
    assert.equal(fs.existsSync(path.join(oldDir, "made.txt")), false, "nothing written in the old folder");
    assert.equal(getSession(task.id).workspace, dirs.workspace);
  });
});

test("memory_write to user scope (outside the chosen folder) is always shown for approval, project daily is not", async () => {
  const { BUILTIN_TOOLS } = await import("../src/tools.js");
  const mw = BUILTIN_TOOLS.find((t) => t.name === "memory_write");
  assert.equal(mw.readOnly({ kind: "daily", scope: "user" }), false);
  assert.equal(mw.readOnly({ kind: "daily" }), true);
  assert.equal(mw.readOnly({ kind: "long_term", scope: "project" }), false);
});

test("memory review: every note file is listed, an edit is saved (secrets masked), delete moves to the trash", async () => {
  const { writeMemory } = await import("../src/memory.js");
  writeMemory(dirs.workspace, { scope: "project", kind: "long_term", content: "x".repeat(9000) });
  writeMemory(dirs.workspace, { scope: "user", kind: "daily", content: "user note" });
  const old = path.join(dirs.workspace, ".workmate", "memory", "2020-01-01.md");
  fs.writeFileSync(old, "# old\n");
  await withServer([], async ({ call }) => {
    const files = (await (await call("/api/memory/files")).json()).files;
    const byName = Object.fromEntries(files.map((f) => [`${f.scope}:${f.name}`, f]));
    assert.equal(byName["project:MEMORY.md"].overLimit, true, "long note flagged: its end never reaches a prompt");
    assert.equal(byName["project:2020-01-01.md"].loaded, false, "older log is listed but not loaded");
    assert.equal(byName["user:" + files.find((f) => f.scope === "user").name].loaded, true);
    assert.equal(files[0].name, "MEMORY.md", "curated notes first");
    const key = "sk-or-v1-" + "q1w2e3r4t5".repeat(5);
    const put = await call("/api/memory", { method: "PUT", body: JSON.stringify({ scope: "project", name: "MEMORY.md", text: `Short note. key ${key}` }) });
    assert.equal(put.status, 200);
    const got = await (await call("/api/memory?scope=project&name=MEMORY.md")).json();
    assert.match(got.text, /^Short note\. key \[redacted:openrouter-key\]\n$/);
    assert.equal((await call("/api/memory", { method: "PUT", body: JSON.stringify({ scope: "project", name: "../../etc/passwd", text: "x" }) })).status, 400, "only note file names");
    assert.equal((await call("/api/memory", { method: "PUT", body: JSON.stringify({ scope: "project", name: "MEMORY.md", text: "x".repeat(100001) }) })).status, 400);
    const del = await call("/api/memory?scope=project&name=2020-01-01.md", { method: "DELETE" });
    assert.equal(del.status, 200);
    assert.equal(fs.existsSync(old), false);
    assert.equal(fs.readdirSync(path.join(dirs.workspace, ".workmate", "memory", ".trash")).some((n) => n.startsWith("2020-01-01.md.")), true, "kept in .trash, not erased");
    assert.equal((await call("/api/memory?scope=project&name=2020-01-01.md", { method: "DELETE" })).status, 400, "already gone");
  });
});
