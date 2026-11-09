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
    assert.deepEqual(seen.slice(0, 2).map((e) => e.type), ["user", "text"]);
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
