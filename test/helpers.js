// Test helpers: a temporary WORKMATE_HOME and workspace, a local stub of an
// OpenAI-compatible streaming endpoint, and a minimal WebSocket server.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

export function tempDirs() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "workmate-test-"));
  const home = path.join(root, "home");
  const workspace = path.join(root, "ws");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  process.env.WORKMATE_HOME = home;
  process.env.WORKBUDDY_CLI_HOME = path.join(home, "workbuddy-cli-home"); // never the real one
  process.env.WORKMATE_BROWSER_USE = "0"; // tests opt in explicitly
  process.env.WORKMATE_OWNER_GUIDELINES = "0"; // ~/SKILLS/WORKFLOW.md likewise
  process.env.WORKMATE_CLAUDE_MCP = "0"; // the owner's Claude Code MCP servers likewise
  process.env.WORKMATE_CHECK_EVENTS = "1"; // a run that sends an event src/events.js does not describe fails
  process.env.WORKMATE_SHARED_SKILLS = "0"; // the owner's ~/SKILLS and ~/.claude/skills: tests must not depend on this machine
  // Retries: a browser a test started can still be writing its profile (ENOTEMPTY on CI, 2026-12-16).
  return { root, home, workspace: fs.realpathSync(workspace), cleanup: () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) };
}

/**
 * script: an array of steps used in order, or a function (requestBody, index) => step.
 * A step is { content?, toolCalls?: [{ name, args }] }, { status, body } for an HTTP error,
 * or { json } for a non-streaming JSON reply. Requests are recorded in `requests`. A step may add
 * { usage } (sent as the provider's usage chunk), { delayMs } (wait before answering, like a slow model) and { after }
 * (a promise: answer once it settles, for a test about order that must not depend on the machine's speed).
 */
export async function stubModel(script) {
  const requests = [];
  let i = 0;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      // Real providers also answer GET /models (WorkMate's model check); this stub has no list.
      if (req.method === "GET") { res.writeHead(404, { "content-type": "application/json" }); return res.end("{}"); }
      const parsed = JSON.parse(body);
      requests.push({ headers: req.headers, body: parsed });
      const n = i++;
      const step = typeof script === "function" ? script(parsed, n) : script[Math.min(n, script.length - 1)];
      if (step.after) { step.after.then(() => answer(step)); return; }
      if (step.delayMs && !step._waited) { setTimeout(() => answer(step), step.delayMs); return; }
      answer(step);
      function answer(step) {
      if (res.destroyed) return; // the client gave up (a stopped run) while this step was waiting
      if (step.status) { res.writeHead(step.status, { "content-type": "application/json" }); return res.end(step.body || "{}"); }
      if (step.json) { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify(step.json)); }
      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
      res.write(": OPENROUTER PROCESSING\n\n");
      if (step.streamError) {
        if (step.before) send({ choices: [{ delta: { content: step.before } }] });
        send({ error: { message: step.streamError, code: step.code ?? 502 } });
        return res.end();
      }
      if (step.content) for (const piece of step.content.match(/.{1,7}/gs)) send({ choices: [{ delta: { content: piece } }] });
      (step.toolCalls || []).forEach((tc, idx) => {
        const args = JSON.stringify(tc.args);
        send({ choices: [{ delta: { tool_calls: [{ index: idx, id: `call_${n}_${idx}`, function: { name: tc.name, arguments: args.slice(0, 5) } }] } }] });
        send({ choices: [{ delta: { tool_calls: [{ index: idx, function: { arguments: args.slice(5) } }] } }] });
      });
      send({ choices: [{ delta: {}, finish_reason: step.toolCalls ? "tool_calls" : "stop" }] });
      if (step.usage) send({ choices: [], usage: step.usage, provider: "StubProvider", model: "stub/served-model" });
      res.end("data: [DONE]\n\n");
      }
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const apiBase = `http://127.0.0.1:${server.address().port}/v1`;
  return { apiBase, requests, close: () => { server.closeAllConnections(); return new Promise((r) => server.close(r)); } };
}

export const testConfig = (apiBase) => ({ apiBase, apiKey: "test-key", model: "stub/model", imageModel: "stub/image", maxTokens: 256, maxTurns: 6, language: "English", retryDelaysMs: [5, 5, 5, 5] });

/** A plain HTTP server from a handler; returns { url, port, close }. */
export async function httpStub(handler) {
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  return { url: `http://127.0.0.1:${port}`, port, server, close: () => { server.closeAllConnections(); return new Promise((r) => server.close(r)); } };
}

/** Minimal WebSocket server (text frames only) for testing Slack Socket Mode. */
export function attachWebSocket(server, onConnection) {
  server.on("upgrade", (req, socket) => {
    const accept = crypto.createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const listeners = [];
    let buf = Buffer.alloc(0);
    socket.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        if (buf.length < 2) return;
        const op = buf[0] & 0x0f;
        let len = buf[1] & 0x7f, off = 2;
        if (len === 126) { len = buf.readUInt16BE(2); off = 4; } else if (len === 127) { len = Number(buf.readBigUInt64BE(2)); off = 10; }
        const masked = buf[1] & 0x80;
        const need = off + (masked ? 4 : 0) + len;
        if (buf.length < need) return;
        let payload = buf.subarray(off + (masked ? 4 : 0), need);
        if (masked) { const mask = buf.subarray(off, off + 4); payload = Buffer.from(payload.map((b, i) => b ^ mask[i % 4])); }
        buf = buf.subarray(need);
        if (op === 0x8) { socket.end(); return; }
        if (op === 0x1) for (const l of listeners) l(payload.toString("utf8"));
      }
    });
    socket.on("error", () => {});
    const conn = {
      send: (text) => {
        const p = Buffer.from(text);
        const head = p.length < 126 ? Buffer.from([0x81, p.length]) : p.length < 65536 ? Buffer.from([0x81, 126, p.length >> 8, p.length & 255]) : null;
        if (!head) throw new Error("frame too large for test server");
        socket.write(Buffer.concat([head, p]));
      },
      onMessage: (fn) => listeners.push(fn),
      close: () => { try { socket.write(Buffer.from([0x88, 0])); socket.end(); } catch { /* ignore */ } },
    };
    onConnection(conn);
  });
}

export const waitUntil = async (pred, ms = 10000, step = 25) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await pred(); if (v) return v; await new Promise((r) => setTimeout(r, step)); }
  throw new Error("timed out waiting for condition");
};
