// A small client for a RUNNING WorkMate app (the daemon the owner uses), for live checks that must go through the real
// thing: WorkMate's tools mounted, the owner's accounts and settings, the deployed code. Used by
// scripts/concurrent-check.mjs; reuse it for any new live check instead of copying fetch code.
//
//   const d = await connectDaemon();                       // finds the running app (or pass { url, token })
//   const t = await d.createTask({ title, engine, model, effort });
//   const r = await d.send(t.id, "Reply with exactly PONG", { mode: "plan" });
//   r.outcome, r.text, r.models (what the engine reported it ran on), r.errors, r.notices, r.events
//   await d.removeTask(t.id);
//
// Discovery reads the app's own page for its token (the same token the page uses); the token is never printed or
// written anywhere. Plan mode is the default for send(): a check should change nothing on disk.
import { execFileSync } from "node:child_process";

const sh = (cmd, args) => { try { return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }); } catch { return ""; } };

/** The URL of the running WorkMate app: the listening port of its `workmate.js serve` process. */
export function findDaemonUrl() {
  const pids = sh("pgrep", ["-f", "workmate.js serve"]).split("\n").map((s) => s.trim()).filter(Boolean);
  for (const pid of pids) {
    const out = sh("lsof", ["-Pan", "-p", pid, "-iTCP", "-sTCP:LISTEN"]);
    const port = /127\.0\.0\.1:(\d+)\s+\(LISTEN\)/.exec(out)?.[1] || /:(\d+)\s+\(LISTEN\)/.exec(out)?.[1];
    if (port) return `http://127.0.0.1:${port}`;
  }
  return null;
}

/** Read a server-sent-event response to its end; calls onEvent for each event. Returns all events. */
export async function readEvents(res, onEvent = () => {}) {
  const events = [];
  const dec = new TextDecoder();
  let buf = "";
  const take = (block) => {
    const data = block.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, "")).join("\n");
    if (!data) return;
    try { const e = JSON.parse(data); events.push(e); onEvent(e); } catch { /* not JSON: ignored */ }
  };
  for await (const chunk of res.body) {
    buf += dec.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf("\n\n")) >= 0) { take(buf.slice(0, i)); buf = buf.slice(i + 2); }
  }
  if (buf.trim()) take(buf);
  return events;
}

/** What a turn's events say: outcome, answer text, the model(s) the engine reported, errors and notices. */
export function summarize(events) {
  return {
    outcome: events.findLast?.((e) => e.type === "done")?.reason ?? [...events].reverse().find((e) => e.type === "done")?.reason ?? null,
    text: events.filter((e) => e.type === "text").map((e) => e.delta || "").join(""),
    models: [...new Set(events.filter((e) => e.type === "diagnostic" && (e.kind === "engine_model" || e.kind === "model_switch")).map((e) => e.model || `${e.from} → ${e.to}`))],
    errors: events.filter((e) => e.type === "error").map((e) => String(e.message || "")),
    notices: events.filter((e) => e.type === "notice").map((e) => String(e.message || "")),
    events,
  };
}

/**
 * Connect to a WorkMate app. With no arguments, the running one on this Mac. Throws when none answers.
 * Returns { url, state, createTask, setTask, getTask, removeTask, send, call }.
 */
export async function connectDaemon({ url = null, token = null, timeoutMs = 10 * 60000 } = {}) {
  url = url || findDaemonUrl();
  if (!url) throw new Error("no running WorkMate app found (no `workmate.js serve` process listening)");
  if (!token) {
    const page = await (await fetch(url)).text();
    token = /const TOKEN = "([0-9a-f]{16,})"/.exec(page)?.[1];
    if (!token) throw new Error(`the app at ${url} did not give its page token`);
  }
  const call = async (path, init = {}) => {
    const res = await fetch(new URL(path, url), { ...init, headers: { "content-type": "application/json", "x-workmate-token": token, ...(init.headers || {}) }, signal: init.signal || AbortSignal.timeout(timeoutMs) });
    return res;
  };
  const json = async (path, init) => { const r = await call(path, init); const body = await r.text(); if (!r.ok) throw new Error(`${init?.method || "GET"} ${path}: HTTP ${r.status} ${body.slice(0, 200)}`); return body ? JSON.parse(body) : null; };
  const d = {
    url,
    call,
    state: () => json("/api/state"),
    getTask: (id) => json(`/api/sessions/${id}`),
    /** Set a task's engine, model, effort, account, title (only the fields given). */
    setTask: (id, { engine, model, effort, account, title } = {}) => {
      const body = {};
      if (title !== undefined) body.title = title;
      if (engine !== undefined) body.engine = engine || "workmate";
      if (account !== undefined) body.account = account;
      if (model !== undefined || effort !== undefined) body.modelChoice = { engine: engine || "workmate", model: model || "", effort: effort || "" };
      return json(`/api/sessions/${id}`, { method: "PATCH", body: JSON.stringify(body) });
    },
    /** A new task, set up as asked. Returns the task (with .id). */
    createTask: async ({ title = "live check", engine, model, effort, account } = {}) => {
      const s = await json("/api/sessions", { method: "POST", body: JSON.stringify({ title }) });
      const id = s.id || s.session?.id;
      if (engine !== undefined || model !== undefined || effort !== undefined || account !== undefined) await d.setTask(id, { engine, model, effort, account });
      return { ...s, id };
    },
    removeTask: async (id) => { const r = await call(`/api/sessions/${id}`, { method: "DELETE" }); return r.ok; },
    /** Send one message and read the turn to its end. mode: plan (default), ask or agent. */
    send: async (id, text, { mode = "plan", onEvent } = {}) => {
      const r = await call(`/api/sessions/${id}/messages`, { method: "POST", body: JSON.stringify({ text, mode }) });
      if (!r.ok) throw new Error(`send: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
      return summarize(await readEvents(r, onEvent));
    },
  };
  return d;
}
