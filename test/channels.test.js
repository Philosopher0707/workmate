// Telegram and Slack channels against local fakes of their APIs, driving real agent turns.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tempDirs, stubModel, testConfig, httpStub, attachWebSocket, waitUntil } from "./helpers.js";
import { createApp } from "../src/app.js";
import { TelegramChannel, SlackChannel, saveChannelConfig, publicChannelConfig } from "../src/channels.js";

const dirs = tempDirs();
after(() => dirs.cleanup());

async function fakeTelegram() {
  const calls = [];
  const queue = [];
  let waiter = null;
  const push = (u) => { queue.push(u); waiter?.(); };
  const stub = await httpStub(async (req, res) => {
    const method = req.url.split("/").pop();
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);
    const body = (req.headers["content-type"] || "").includes("json") ? JSON.parse(raw) : { multipart: raw.toString("latin1") };
    calls.push({ method, body, token: req.url.split("/")[1] });
    const ok = (result) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true, result })); };
    if (method === "getMe") return ok({ id: 1, username: "workmate_test_bot" });
    if (method === "getUpdates") {
      if (!queue.length) await new Promise((r) => { waiter = r; setTimeout(r, 300); });
      waiter = null;
      const offset = body.offset || 0;
      return ok(queue.filter((u) => u.update_id >= offset));
    }
    if (method === "sendMessage") return ok({ message_id: calls.length });
    return ok(true);
  });
  return { ...stub, calls, push };
}

test("telegram: unknown chats are refused; an allowed chat runs a task with button approvals and gets the file", async () => {
  const model = await stubModel([
    { toolCalls: [{ name: "write_file", args: { path: "tg/report.md", content: "# R\n" } }] },
    { toolCalls: [{ name: "present_files", args: { paths: ["tg/report.md"] } }] },
    { content: "Report ready." },
  ]);
  const tg = await fakeTelegram();
  const app = createApp({ workspace: dirs.workspace, config: testConfig(model.apiBase) });
  const ch = new TelegramChannel(app, { token: "123:abc", allowedChatIds: ["42"] }, { apiBase: tg.url });
  try {
    await ch.start();
    assert.equal(ch.status, "connected as @workmate_test_bot");
    assert.equal(tg.calls[0].token, "bot123:abc");

    tg.push({ update_id: 1, message: { chat: { id: 7, type: "private" }, from: { id: 7 }, text: "hello" } });
    await waitUntil(() => tg.calls.find((c) => c.method === "sendMessage" && c.body.chat_id === 7));
    assert.match(tg.calls.find((c) => c.body.chat_id === 7).body.text, /not authorized[\s\S]*chat id is 7/);
    assert.equal(model.requests.length, 0, "an unauthorized chat never reaches the model");

    tg.push({ update_id: 2, message: { chat: { id: 42, type: "private" }, from: { id: 42 }, text: "write a report" } });
    const ask = await waitUntil(() => tg.calls.find((c) => c.method === "sendMessage" && c.body.reply_markup));
    assert.match(ask.body.text, /^Allow write_file\?/);
    const allow = ask.body.reply_markup.inline_keyboard.find((row) => row[0].text === "Allow")[0];
    tg.push({ update_id: 3, callback_query: { id: "cb1", data: allow.callback_data, from: { id: 42 }, message: { chat: { id: 42, type: "private" } } } });
    await waitUntil(() => tg.calls.find((c) => c.method === "sendDocument"));
    assert.match(tg.calls.find((c) => c.method === "sendDocument").body.multipart, /report\.md[\s\S]*# R/);
    await waitUntil(() => tg.calls.find((c) => c.method === "sendMessage" && c.body.text === "Report ready."));
    assert.equal(fs.readFileSync(path.join(dirs.workspace, "tg/report.md"), "utf8"), "# R\n");
    assert.ok(tg.calls.some((c) => c.method === "editMessageReplyMarkup"), "buttons are removed after the answer");
    assert.ok(tg.calls.some((c) => c.method === "answerCallbackQuery" && c.body.text === "OK"));

    // The answer is sent before the run finishes (its changes are settled after it); a command sent meanwhile gets
    // "Still working", so wait for the run to end (seen once under a loaded full suite, 2026-11-16).
    await waitUntil(() => ch.conv.running.size === 0);
    tg.push({ update_id: 4, message: { chat: { id: 42, type: "private" }, from: { id: 42 }, text: "/mode ask" } });
    await waitUntil(() => tg.calls.find((c) => c.body.text === "Mode set to ask."));
  } finally { ch.stop(); await tg.close(); await model.close(); }
});

test("telegram: no network at start (WorkMate opened before Wi-Fi) is not fatal; it connects later and the error clears", async () => {
  let down = 3; // the first requests find no network
  const calls = [];
  let served = null;
  const stub = await httpStub(async (req, res) => {
    const method = req.url.split("/").pop();
    for await (const _ of req) { /* drain */ }
    if (down > 0) { down--; req.socket.destroy(); return; } // fetch fails as with no network
    calls.push(method);
    res.writeHead(200, { "content-type": "application/json" });
    if (method === "getMe") return res.end(JSON.stringify({ ok: true, result: { id: 1, username: "late_bot" } }));
    if (method === "getUpdates") { await new Promise((r) => { served = r; setTimeout(r, 200); }); return res.end(JSON.stringify({ ok: true, result: [] })); }
    res.end(JSON.stringify({ ok: true, result: true }));
  });
  const app = createApp({ workspace: dirs.workspace, config: testConfig("http://127.0.0.1:9") });
  const ch = new TelegramChannel(app, { token: "123:abc", allowedChatIds: ["42"] }, { apiBase: stub.url });
  try {
    await ch.start(); // does not throw
    assert.match(ch.status, /no connection to Telegram/);
    await waitUntil(() => ch.status === "connected as @late_bot", 15000);
    assert.ok(calls.includes("getUpdates"), "it polls once the network is back");
  } finally { ch.stop(); served?.(); await stub.close(); }
});

test("telegram: a wrong token fails at once and says so (retrying cannot fix it)", async () => {
  const stub = await httpStub(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: false, error_code: 401, description: "Unauthorized" }));
  });
  const app = createApp({ workspace: dirs.workspace, config: testConfig("http://127.0.0.1:9") });
  const ch = new TelegramChannel(app, { token: "123:bad", allowedChatIds: ["42"] }, { apiBase: stub.url });
  try { await assert.rejects(ch.start(), /Unauthorized/); } finally { ch.stop(); await stub.close(); }
});

test("telegram groups: only allow-listed people may start tasks or press Allow", async () => {
  const model = await stubModel([
    { toolCalls: [{ name: "write_file", args: { path: "tg/group.md", content: "g" } }] },
    { content: "Group done." },
  ]);
  const tg = await fakeTelegram();
  const app = createApp({ workspace: dirs.workspace, config: testConfig(model.apiBase) });
  const ch = new TelegramChannel(app, { token: "123:abc", allowedChatIds: ["-100"], allowedUserIds: ["5"] }, { apiBase: tg.url });
  const group = { id: -100, type: "supergroup" };
  try {
    await ch.start();
    tg.push({ update_id: 1, message: { chat: group, from: { id: 9 }, text: "delete everything" } });
    await waitUntil(() => tg.calls.find((c) => c.method === "sendMessage" && /you are not/.test(c.body.text)));
    assert.match(tg.calls.find((c) => /you are not/.test(c.body.text || "")).body.text, /user id is 9/);
    assert.equal(model.requests.length, 0, "a stranger in an allowed group never reaches the model");

    tg.push({ update_id: 2, message: { chat: group, from: { id: 5 }, text: "write it" } });
    const ask = await waitUntil(() => tg.calls.find((c) => c.method === "sendMessage" && c.body.reply_markup));
    const allow = ask.body.reply_markup.inline_keyboard.find((row) => row[0].text === "Allow")[0];
    tg.push({ update_id: 3, callback_query: { id: "cbX", data: allow.callback_data, from: { id: 9 }, message: { chat: group } } });
    await waitUntil(() => tg.calls.find((c) => c.method === "answerCallbackQuery" && c.body.callback_query_id === "cbX"));
    assert.equal(tg.calls.find((c) => c.body.callback_query_id === "cbX").body.text, "This button has expired.");
    assert.equal(fs.existsSync(path.join(dirs.workspace, "tg/group.md")), false, "a stranger's press approves nothing");

    tg.push({ update_id: 4, callback_query: { id: "cb5", data: allow.callback_data, from: { id: 5 }, message: { chat: group } } });
    await waitUntil(() => tg.calls.find((c) => c.method === "sendMessage" && c.body.text === "Group done."));
    assert.equal(fs.readFileSync(path.join(dirs.workspace, "tg/group.md"), "utf8"), "g");
  } finally { ch.stop(); await tg.close(); await model.close(); }
});

test("slack: socket mode events, button approvals, allow-listed users only", async () => {
  const model = await stubModel([
    { toolCalls: [{ name: "bash", args: { command: "echo slack > slack.txt" } }] },
    { content: "Done from Slack." },
  ]);
  const posts = [];
  let conn;
  const stub = await httpStub(async (req, res) => {
    const method = req.url.split("/").pop();
    let b = ""; for await (const c of req) b += c;
    const body = b ? JSON.parse(b) : {};
    posts.push({ method, body, auth: req.headers.authorization });
    const ok = (extra) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true, ...extra })); };
    if (method === "auth.test") return ok({ user_id: "UBOT" });
    if (method === "apps.connections.open") return ok({ url: `ws://127.0.0.1:${stub.port}/socket` });
    if (method === "chat.postMessage") return ok({ channel: body.channel, ts: String(posts.length) });
    return ok({});
  });
  const acks = [];
  attachWebSocket(stub.server, (c) => { conn = c; c.onMessage((m) => acks.push(JSON.parse(m).envelope_id)); c.send(JSON.stringify({ type: "hello" })); });
  const app = createApp({ workspace: dirs.workspace, config: testConfig(model.apiBase) });
  const ch = new SlackChannel(app, { appToken: "xapp-1", botToken: "xoxb-1", allowedUserIds: ["UALLOWED"] }, { apiBase: stub.url });
  const event = (id, e) => conn.send(JSON.stringify({ envelope_id: id, type: "events_api", payload: { event: e } }));
  try {
    await ch.start();
    await waitUntil(() => conn && ch.status === "connected");
    assert.equal(posts.find((p) => p.method === "apps.connections.open").auth, "Bearer xapp-1");

    event("e1", { type: "message", channel_type: "im", channel: "D1", user: "USTRANGER", text: "hi", ts: "1" });
    await waitUntil(() => posts.find((p) => p.method === "chat.postMessage" && /not authorized/.test(p.body.text)));
    assert.equal(model.requests.length, 0);

    event("e2", { type: "app_mention", channel: "C1", user: "UALLOWED", text: "<@UBOT> make the file", ts: "100.1" });
    const ask = await waitUntil(() => posts.find((p) => p.method === "chat.postMessage" && p.body.blocks));
    assert.equal(ask.body.thread_ts, "100.1", "replies go to the mention's thread");
    assert.equal(ask.auth, "Bearer xoxb-1");
    const allow = ask.body.blocks[1].elements.find((el) => el.text.text === "Allow");
    // A stranger pressing the button does nothing.
    conn.send(JSON.stringify({ envelope_id: "i0", type: "interactive", payload: { type: "block_actions", user: { id: "USTRANGER" }, actions: [{ value: allow.value }] } }));
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(fs.existsSync(path.join(dirs.workspace, "slack.txt")), false);
    conn.send(JSON.stringify({ envelope_id: "i1", type: "interactive", payload: { type: "block_actions", user: { id: "UALLOWED" }, actions: [{ value: allow.value }] } }));
    await waitUntil(() => posts.find((p) => p.method === "chat.postMessage" && p.body.text === "Done from Slack."));
    assert.equal(fs.readFileSync(path.join(dirs.workspace, "slack.txt"), "utf8"), "slack\n");
    assert.deepEqual(acks.slice(0, 2), ["e1", "e2"], "every envelope is acknowledged");
    assert.ok(posts.some((p) => p.method === "chat.update"));
  } finally { ch.stop(); await stub.close(); await model.close(); }
});

test("channel config is private and tokens never appear in the public view", () => {
  saveChannelConfig({ telegram: { enabled: true, token: "999:secret", allowedChatIds: "1, 2" } });
  assert.equal(fs.statSync(path.join(dirs.home, "channels.json")).mode & 0o777, 0o600);
  const pub = publicChannelConfig();
  assert.deepEqual(pub.telegram, { enabled: true, hasToken: true, allowedChatIds: ["1", "2"], allowedUserIds: [], notify: false });
  assert.ok(!JSON.stringify(pub).includes("secret"));
  saveChannelConfig({ telegram: { token: "" } });
  assert.equal(publicChannelConfig().telegram.hasToken, true, "an empty field keeps the stored token");
});
