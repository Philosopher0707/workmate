#!/usr/bin/env node
// Live check of the chat channels with the REAL engines and their real sign-ins: WorkMate's Telegram channel runs against
// a local stand-in for Telegram's API, one message per engine, in a temporary WORKMATE_HOME and workspace (the owner's
// bot, tasks and settings are not touched). OK means the answer's own word arrived in the chat as a message.
// (2026-12-23: Antigravity and OpenCode answered, and Telegram never got the text.)
// Usage: node scripts/channel-live.mjs [--mode plan] antigravity: opencode:opencode/big-pickle claude:haiku codex: copilot: workmate:
// An empty model is the one in the owner's settings. Uses the engines' own accounts; it never picks a paid model by itself. Exit 0 all OK, 1 any not.
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.js";

const LIMIT_MS = 180000; // per engine
const argv = process.argv.slice(2);
const at = argv.indexOf("--mode");
const mode = at >= 0 ? argv.splice(at, 2)[1] : "plan";
const cases = argv.map((c) => { const i = c.indexOf(":"); return i < 0 ? { engine: c, model: "" } : { engine: c.slice(0, i), model: c.slice(i + 1) }; });
if (!cases.length) { console.error("usage: node scripts/channel-live.mjs [--mode plan|ask|agent] engine:model ..."); process.exit(2); }

const root = fs.mkdtempSync(path.join(os.tmpdir(), "workmate-channel-live-"));
const workspace = path.join(fs.realpathSync(root), "ws");
fs.mkdirSync(workspace);
const base = loadConfig(); // the owner's settings (read only), before the data folder is switched
process.env.WORKMATE_HOME = path.join(root, "home");
fs.mkdirSync(process.env.WORKMATE_HOME);
process.env.WORKMATE_BROWSER_USE = "0"; process.env.WORKMATE_COMPUTER_USE = "0";

const sent = [], reacted = [], queue = [];
const server = http.createServer(async (req, res) => {
  const parts = []; for await (const c of req) parts.push(c);
  const method = req.url.split("/").pop();
  let body = {}; try { body = JSON.parse(Buffer.concat(parts)); } catch { /* a file upload */ }
  let result = true;
  if (method === "getMe") result = { id: 1, username: "live_check" };
  else if (method === "getUpdates") { if (!queue.some((u) => u.update_id >= (body.offset || 0))) await new Promise((r) => setTimeout(r, 200)); result = queue.filter((u) => u.update_id >= (body.offset || 0)); }
  else if (method === "sendMessage") { sent.push({ chat: String(body.chat_id), text: body.text }); result = { message_id: sent.length }; }
  else if (method === "setMessageReaction") reacted.push({ chat: String(body.chat_id), emoji: body.reaction[0].emoji });
  res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true, result }));
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));

const { createApp } = await import("../src/app.js");
const { createSession, saveSession } = await import("../src/sessions.js");
const { TelegramChannel } = await import("../src/channels.js");
const chatId = (i) => 1000 + i;
const map = {}, apps = [];
let bad = 0;
try {
  // One channel (and settings) per case, so each engine gets its own model; all run at the same moment.
  const rows = await Promise.all(cases.map(async ({ engine, model }, i) => {
    const s = createSession(workspace, `live ${engine}`);
    if (engine !== "workmate") s.engine = engine;
    saveSession(s);
    map[`telegram:${chatId(i)}`] = { sessionId: s.id, mode };
    return { engine, model, i };
  }));
  fs.writeFileSync(path.join(process.env.WORKMATE_HOME, "channel-sessions.json"), JSON.stringify(map));
  await Promise.all(rows.map(async ({ engine, model, i }) => {
    const chat = String(chatId(i)), word = `PONG${i}${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
    const config = { ...base, ...(engine === "workmate" ? (model ? { model } : {}) : model ? { [`${engine}Model`]: model } : {}) };
    const app = createApp({ workspace, config });
    const ch = new TelegramChannel(app, { token: `live${i}`, allowedChatIds: [chat] }, { apiBase: `http://127.0.0.1:${server.address().port}` });
    apps.push(app);
    const t0 = Date.now();
    ch.loop = async () => {}; // messages are handed over directly: the stand-in's queue is shared between the cases
    await ch.start();
    let error = "";
    const timer = setTimeout(() => { error = `no end within ${LIMIT_MS / 1000} s`; ch.conv.running.get(chat)?.ac.abort(); }, LIMIT_MS);
    await ch.conv.handleText(ch.transport(), { key: chat, chatId: Number(chat), messageId: 1 }, `Reply with exactly ${word} and nothing else.`).catch((err) => { error = err.message; });
    clearTimeout(timer);
    await new Promise((r) => setTimeout(r, 500)); // the last sends
    await ch.stop();
    const got = sent.filter((m) => m.chat === chat).map((m) => m.text);
    const ok = got.some((x) => x.includes(word)) && !error;
    if (!ok) bad++;
    console.log(`${ok ? "OK  " : "FAIL"} ${engine}:${model || "(default)"} ${((Date.now() - t0) / 1000).toFixed(1)}s ${reacted.filter((r) => r.chat === chat).map((r) => r.emoji).join("")} chat got: ${JSON.stringify(got).slice(0, 500)}${error ? ` | ${error}` : ""}`);
  }));
} finally {
  await Promise.all(apps.map((a) => a.close().catch(() => {})));
  server.closeAllConnections(); server.close();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
process.exit(bad ? 1 : 0);
