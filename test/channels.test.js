// Telegram and Slack channels against local fakes of their APIs, driving real agent turns.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tempDirs, stubModel, testConfig, httpStub, attachWebSocket, waitUntil } from "./helpers.js";
import { createApp } from "../src/app.js";
import { TelegramChannel, SlackChannel, saveChannelConfig, publicChannelConfig } from "../src/channels.js";
import { resolveCommand } from "../src/engines.js";
import { createSession, getSession, saveSession } from "../src/sessions.js";

const dirs = tempDirs();
after(() => dirs.cleanup());

async function fakeTelegram({ failFirst = {} } = {}) {
  const fails = { ...failFirst }; // method -> how many times to fail ("network" drops the socket, 429 asks to wait)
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
    const f = fails[method];
    if (f && f.n > 0) {
      f.n--;
      if (f.kind === "network") { req.socket.destroy(); return; }
      res.writeHead(429, { "content-type": "application/json" });
      return res.end(JSON.stringify({ ok: false, error_code: 429, description: "Too Many Requests: retry after 1", parameters: { retry_after: 1 } }));
    }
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

// Everything the person sees around a task (the owner, 2026-12-01: "I cannot tell if my message arrived or the bot works").
const FAST = { progressAfter: 150, progressEvery: 100, typingEvery: 100 };
const msg = (update_id, text, extra = {}) => ({ update_id, message: { message_id: 500 + update_id, date: Math.floor(Date.now() / 1000), chat: { id: 42, type: "private" }, from: { id: 42 }, text, ...extra } });
const reactions = (tg, id) => tg.calls.filter((c) => c.method === "setMessageReaction" && c.body.message_id === id).map((c) => c.body.reaction[0].emoji);
const texts = (tg) => tg.calls.filter((c) => c.method === "sendMessage").map((c) => c.body.text);
async function withChannel(script, fn, opts = {}) {
  const model = await stubModel(script);
  const tg = await fakeTelegram(opts);
  const app = createApp({ workspace: dirs.workspace, config: { ...testConfig(model.apiBase), retryDelaysMs: [5] } });
  const ch = new TelegramChannel(app, { token: "123:abc", allowedChatIds: ["42"] }, { apiBase: tg.url, timing: { ...FAST, ...opts.timing } });
  try { await ch.start(); await fn({ tg, ch, model }); } finally { await ch.stop(); await tg.close(); await model.close(); }
}

test("telegram feedback: 👀 on arrival, typing while it works, the answer, then 👍; a short task gets no extra line", async () => {
  await withChannel([{ content: "Hello there." }], async ({ tg, ch }) => {
    tg.push(msg(1, "hey buddy"));
    await waitUntil(() => reactions(tg, 501).includes("👍"));
    assert.deepEqual(reactions(tg, 501), ["👀", "👍"]);
    assert.ok(tg.calls.some((c) => c.method === "sendChatAction" && c.body.action === "typing"));
    assert.deepEqual(texts(tg), ["Hello there."], "the answer alone; no progress message for a short task");
  }, { timing: { progressAfter: 60000 } }); // short = done before that; with 150 ms a busy Mac made it a long task (2026-12-25)
});

test("telegram feedback: a long task gets one progress message, edited with its steps, ending in Done", async () => {
  await withChannel([
    { toolCalls: [{ name: "read_file", args: { path: "missing.txt" } }], delayMs: 300 },
    { content: "All done.", delayMs: 700 },
  ], async ({ tg }) => {
    tg.push(msg(1, "do the long thing"));
    await waitUntil(() => reactions(tg, 501).includes("👍"), 15000).catch((e) => { throw new Error(`${e.message}: ${tg.calls.map((c) => `${c.method}:${c.body.text || c.body.reaction?.[0]?.emoji || ""}`).join(" | ")}`); });
    const progress = tg.calls.find((c) => c.method === "sendMessage" && /^⏳ Working on it/.test(c.body.text));
    assert.ok(progress, "a progress message was posted");
    const edits = tg.calls.filter((c) => c.method === "editMessageText").map((c) => c.body.text);
    const shown = [progress.body.text, ...edits];
    assert.ok(shown.some((t) => /1 steps · last: read_file/.test(t)), `the progress shows the step: ${shown.join(" | ")}`);
    assert.match(edits.at(-1), /^✔ Done in .* · 1 steps/);
    assert.ok(texts(tg).includes("All done."));
  }, {});
});

test("telegram feedback: a task that fails says why and gets 👎", async () => {
  await withChannel([{ status: 400, body: JSON.stringify({ error: { message: "model does not exist" } }) }], async ({ tg }) => {
    tg.push(msg(1, "do it"));
    await waitUntil(() => reactions(tg, 501).includes("👎"), 15000);
    const all = texts(tg).join("\n");
    assert.match(all, /⚠️/, `an error line was sent: ${all}`);
    assert.match(all, /model does not exist|ended without finishing|could not/i);
  });
});

// 2026-12-23: Antigravity and OpenCode answered, but Telegram got only "Done (No written answer.)": a message was sent on
// assistant_done, which the ACP driver never said. Every engine is driven through the channel here.
const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const ENGINE_BINS = { claude: ["claudeBin", "fake-claude.cjs"], codex: ["codexBin", "fake-codex.cjs"], copilot: ["copilotBin", "fake-copilot.cjs"], antigravity: ["antigravityBin", "fake-agy.cjs"], opencode: ["opencodeBin", "fake-agy.cjs"], workbuddy: ["workbuddyCli", "fake-codebuddy.cjs"] };
for (const [engine, [key, bin]] of Object.entries(ENGINE_BINS)) test(`telegram: the written answer of ${engine} reaches the chat`, async () => {
  const before = process.env.FAKE_AGY_VERSION;
  process.env.FAKE_AGY_VERSION = "1.5.21"; // Antigravity over ACP, as the owner runs it
  const tg = await fakeTelegram();
  const config = { ...testConfig("http://127.0.0.1:9/v1"), engineSandbox: false, [key]: path.join(FIX, bin) };
  assert.ok(JSON.stringify(resolveCommand(engine, config)).includes(bin), "the stand-in runs, never this Mac's real engine"); // a wrong key passed here and failed on CI
  const app = createApp({ workspace: dirs.workspace, config });
  const ch = new TelegramChannel(app, { token: "1:x", allowedChatIds: ["42"] }, { apiBase: tg.url });
  const s = Object.assign(createSession(dirs.workspace), { engine }); saveSession(s);
  fs.writeFileSync(path.join(dirs.home, "channel-sessions.json"), JSON.stringify({ "telegram:42": { sessionId: s.id, mode: "plan" } }));
  try {
    await ch.start();
    tg.push(msg(1, "hello"));
    await waitUntil(() => reactions(tg, 501).includes("👍") || reactions(tg, 501).includes("👎"), 20000);
    const got = texts(tg);
    assert.ok(!got.some((x) => /No written answer/.test(x)), JSON.stringify(got));
    const answer = getSession(s.id).messages.findLast((m) => m.role === "assistant").content;
    assert.ok(got.some((x) => answer.includes(x)), `the answer ${JSON.stringify(answer)} is in the chat: ${JSON.stringify(got)}`);
  } finally {
    await ch.stop(); await app.close(); await tg.close();
    fs.rmSync(path.join(dirs.home, "channel-sessions.json"), { force: true });
    if (before === undefined) delete process.env.FAKE_AGY_VERSION; else process.env.FAKE_AGY_VERSION = before;
  }
});

test("telegram: text a run ends with is sent even when its driver never says the message is finished", async () => {
  const tg = await fakeTelegram();
  const app = { workspace: dirs.workspace, config: {}, runTurn: async ({ emit }) => { emit({ type: "text", delta: "held " }); emit({ type: "text", delta: "answer" }); emit({ type: "done", reason: "completed" }); } };
  const ch = new TelegramChannel(app, { token: "1:x", allowedChatIds: ["42"] }, { apiBase: tg.url });
  try {
    await ch.start();
    tg.push(msg(1, "hello"));
    await waitUntil(() => reactions(tg, 501).includes("👍"));
    assert.deepEqual(texts(tg), ["held answer"]);
  } finally { await ch.stop(); await tg.close(); }
});

test("telegram feedback: voice notes and pictures get an answer, late messages are acknowledged, /status works", async () => {
  await withChannel([{ content: "ok", delayMs: 600 }, { content: "ok" }], async ({ tg }) => {
    tg.push({ update_id: 1, message: { message_id: 601, date: Math.floor(Date.now() / 1000), chat: { id: 42, type: "private" }, from: { id: 42 }, voice: { file_id: "v" } } });
    await waitUntil(() => texts(tg).some((t) => /Voice notes are not something I can read/.test(t)));
    assert.deepEqual(reactions(tg, 601), ["👀"], "it arrived, and nothing ran");

    tg.push(msg(2, "/status"));
    await waitUntil(() => texts(tg).some((t) => /online and ready/.test(t)));

    tg.push(msg(3, "old one", { date: Math.floor(Date.now() / 1000) - 3600 }));
    await waitUntil(() => texts(tg).some((t) => /reached me only now/.test(t))).catch((e) => { throw new Error(`${e.message}: ${texts(tg).join(" | ")}`); });
    await waitUntil(() => tg.calls.some((c) => c.method === "sendChatAction"));
    tg.push(msg(4, "/status"));
    await waitUntil(() => texts(tg).some((t) => /working on your task/.test(t))).catch((e) => { throw new Error(`${e.message}: ${texts(tg).join(" | ")}`); });
    await waitUntil(() => reactions(tg, 503).includes("👍"), 15000);
  });
});

test("telegram feedback: a reply is delivered through a network drop and Telegram's rate limit", async () => {
  await withChannel([{ content: "Survived." }], async ({ tg }) => {
    tg.push(msg(1, "hello"));
    await waitUntil(() => texts(tg).includes("Survived."), 20000);
  }, { failFirst: { sendMessage: { n: 1, kind: "network" } } });
  await withChannel([{ content: "Waited." }], async ({ tg }) => {
    tg.push(msg(1, "hello"));
    await waitUntil(() => texts(tg).includes("Waited."), 20000);
  }, { failFirst: { sendMessage: { n: 1, kind: 429 } } });
});

test("telegram feedback: WorkMate closing under a running task tells the chat once", async () => {
  await withChannel([{ content: "never", delayMs: 5000 }], async ({ tg, ch }) => {
    tg.push(msg(1, "slow"));
    await waitUntil(() => ch.conv.running.size === 1);
    await ch.stop();
    await new Promise((r) => setTimeout(r, 300));
    const sent = texts(tg);
    assert.equal(sent.filter((t) => /WorkMate is closing/.test(t)).length, 1, sent.join(" | "));
    assert.ok(!sent.some((t) => /Stopped/.test(t)), "no second message after the closing one");
  });
});

test("telegram feedback: a task cut off by a crash is reported in its chat at the next start", async () => {
  const { ChannelManager } = await import("../src/channels.js");
  const tg = await fakeTelegram();
  fs.writeFileSync(path.join(dirs.home, "channel-sessions.json"), JSON.stringify({ "telegram:42": { sessionId: "s-crashed", mode: "agent" } }));
  saveChannelConfig({ telegram: { enabled: true, token: "123:abc", allowedChatIds: ["42"] } });
  const prev = process.env.WORKMATE_TELEGRAM_API; process.env.WORKMATE_TELEGRAM_API = tg.url;
  const mgr = new ChannelManager({ workspace: dirs.workspace, config: {} });
  try {
    await mgr.restart();
    await mgr.tellInterrupted([{ id: "s-crashed", title: "x", since: new Date().toISOString() }, { id: "not-a-chat", since: new Date().toISOString() }]);
    const sent = texts(tg);
    assert.equal(sent.length, 1);
    assert.match(sent[0], /did not finish: WorkMate stopped while it ran/);
  } finally { await mgr.stopAll(); if (prev === undefined) delete process.env.WORKMATE_TELEGRAM_API; else process.env.WORKMATE_TELEGRAM_API = prev; await tg.close(); fs.rmSync(path.join(dirs.home, "channels.json"), { force: true }); }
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
