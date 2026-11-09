// Task management through the daemon: rename, pin, delete with restore, export, and the list order.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tempDirs, stubModel, testConfig } from "./helpers.js";
import { startServer } from "../src/server.js";
import { getSession, saveSession, pruneTrash } from "../src/sessions.js";

const dirs = tempDirs();
after(() => dirs.cleanup());

async function withServer(script, fn) {
  const stub = await stubModel(script);
  const srv = await startServer({ workspace: dirs.workspace, config: testConfig(stub.apiBase), port: 0, scheduler: false, mcp: false, channels: false });
  const call = (p, init = {}) => fetch(new URL(p, srv.url), { ...init, headers: { "content-type": "application/json", "x-workmate-token": srv.token, ...(init.headers || {}) } });
  try { return await fn({ srv, call }); } finally { await srv.close(); await stub.close(); }
}
const state = async (call) => (await call("/api/state")).json();

test("rename and pin; pinned tasks list first, then the most recently active", async () => {
  await withServer([{ content: "x" }], async ({ call }) => {
    const a = await (await call("/api/sessions", { method: "POST" })).json();
    await new Promise((r) => setTimeout(r, 20));
    const b = await (await call("/api/sessions", { method: "POST" })).json();
    let st = await state(call);
    assert.deepEqual(st.sessions.slice(0, 2).map((s) => s.id), [b.id, a.id], "newest activity first");
    const renamed = await (await call(`/api/sessions/${a.id}`, { method: "PATCH", body: JSON.stringify({ title: "  Quarterly   report  ", pinned: true }) })).json();
    assert.equal(renamed.title, "Quarterly report");
    st = await state(call);
    assert.equal(st.sessions[0].id, a.id);
    assert.equal(st.sessions[0].pinned, true);
    assert.equal(st.sessions[0].title, "Quarterly report");
    assert.equal((await call(`/api/sessions/${a.id}`, { method: "PATCH", body: JSON.stringify({ title: "   " }) })).status, 400);
    assert.equal((await call(`/api/sessions/${a.id}`, { method: "PATCH", body: JSON.stringify({ title: "x".repeat(121) }) })).status, 400);
    await call(`/api/sessions/${a.id}`, { method: "PATCH", body: JSON.stringify({ pinned: false }) });
    assert.equal(getSession(a.id).pinned, false);
  });
});

test("delete moves a task to the trash; restore brings it back; old trash is pruned", async () => {
  await withServer([{ content: "the answer" }], async ({ call }) => {
    const s = await (await call("/api/sessions", { method: "POST" })).json();
    await (await call(`/api/sessions/${s.id}/messages`, { method: "POST", body: JSON.stringify({ text: "keep me", mode: "ask" }) })).text();
    assert.deepEqual(await (await call(`/api/sessions/${s.id}`, { method: "DELETE" })).json(), { ok: true, restorable: true });
    assert.equal((await call(`/api/sessions/${s.id}`)).status, 404);
    assert.ok(!(await state(call)).sessions.some((x) => x.id === s.id));
    const back = await (await call(`/api/sessions/${s.id}/restore`, { method: "POST" })).json();
    assert.equal(back.messages.at(-1).content, "the answer");
    assert.ok((await state(call)).sessions.some((x) => x.id === s.id));
    assert.equal((await call(`/api/sessions/${s.id}/restore`, { method: "POST" })).status, 404, "nothing left to restore");
    // Trash older than 30 days goes.
    await call(`/api/sessions/${s.id}`, { method: "DELETE" });
    const t = path.join(dirs.home, "trash", "sessions", `${s.id}.json`);
    const old = new Date(Date.now() - 31 * 86400000);
    fs.utimesSync(t, old, old);
    pruneTrash();
    assert.equal(fs.existsSync(t), false);
  });
});

test("a running task cannot be deleted, but renaming it survives the run's own saves", async () => {
  await withServer([{ toolCalls: [{ name: "write_file", args: { path: "r.txt", content: "x" } }] }, { content: "done" }], async ({ call }) => {
    const s = await (await call("/api/sessions", { method: "POST" })).json();
    const res = await call(`/api/sessions/${s.id}/messages`, { method: "POST", body: JSON.stringify({ text: "write", mode: "agent" }) });
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "", pid = null;
    while (!pid) { const { value } = await reader.read(); buf += dec.decode(value); const m = buf.match(/"pendingId":"([^"]+)"/); if (m) pid = m[1]; }
    assert.equal((await call(`/api/sessions/${s.id}`, { method: "DELETE" })).status, 409);
    await call(`/api/sessions/${s.id}`, { method: "PATCH", body: JSON.stringify({ title: "Renamed while running", pinned: true }) });
    await call("/api/approvals", { method: "POST", body: JSON.stringify({ pendingId: pid, value: true }) });
    while (!(await reader.read()).done) { /* to the end */ }
    const saved = getSession(s.id);
    assert.equal(saved.title, "Renamed while running");
    assert.equal(saved.pinned, true);
    assert.equal(saved.messages.at(-1).content, "done");
  });
});

test("export gives the conversation as Markdown", async () => {
  await withServer([{ content: "Here is the summary." }], async ({ call }) => {
    const s = await (await call("/api/sessions", { method: "POST" })).json();
    await (await call(`/api/sessions/${s.id}/messages`, { method: "POST", body: JSON.stringify({ text: "Summarise it", mode: "ask" }) })).text();
    const r = await call(`/api/sessions/${s.id}/export`);
    assert.match(r.headers.get("content-type"), /text\/markdown/);
    assert.match(r.headers.get("content-disposition"), /attachment; filename="Summarise-it\.md"/);
    const md = await r.text();
    assert.match(md, /^# Summarise it\n[\s\S]*## You\n\nSummarise it\n[\s\S]*## WorkMate\n\nHere is the summary\./);
  });
});

test("renaming or pinning a task does not move it in the activity order", async () => {
  await withServer([{ content: "x" }], async ({ call }) => {
    const a = await (await call("/api/sessions", { method: "POST" })).json();
    await new Promise((r) => setTimeout(r, 30));
    const b = await (await call("/api/sessions", { method: "POST" })).json();
    await call(`/api/sessions/${a.id}`, { method: "PATCH", body: JSON.stringify({ title: "Older task, renamed" }) });
    const st = await state(call);
    assert.deepEqual(st.sessions.filter((s) => [a.id, b.id].includes(s.id)).map((s) => s.id), [b.id, a.id], "rename is not activity");
    assert.equal(st.sessions.find((s) => s.id === a.id).title, "Older task, renamed");
  });
});
