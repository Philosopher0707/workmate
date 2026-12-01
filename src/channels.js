// Chat channels: talk to WorkMate from Telegram or Slack. Each conversation maps to a
// WorkMate session; approvals and questions become buttons. Only allow-listed chats or
// users are served (an empty allow-list serves nobody).
// Config: ~/.workmate/channels.json (mode 600)
//   { telegram: { enabled, token, allowedChatIds: [], allowedUserIds: [] (who may act in group chats) }, slack: { enabled, appToken, botToken, allowedUserIds: [] } }
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { userDir, readJsonFile, writeJsonFile } from "./config.js";
import { createSession, getSession, saveSession, rebindWorkspace } from "./sessions.js";
import { MODES } from "./agent.js";
import { logEvent } from "./log.js";

const configFile = () => path.join(userDir(), "channels.json");
const mapFile = () => path.join(userDir(), "channel-sessions.json");
const APPROVAL_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_BACKOFF_MS = 30000;

export const loadChannelConfig = () => readJsonFile(configFile(), {});

/** Merge changes into channels.json. Tokens are write-only from the UI's point of view. */
export function saveChannelConfig(changes) {
  const cfg = loadChannelConfig();
  for (const [ch, fields] of Object.entries(changes)) {
    if (!["telegram", "slack"].includes(ch)) throw new Error(`unknown channel: ${ch}`);
    cfg[ch] = { ...(cfg[ch] || {}) };
    for (const [k, v] of Object.entries(fields)) {
      if (v === undefined || v === "") continue; // empty means "keep the stored value"
      if (/Ids$/.test(k)) cfg[ch][k] = (Array.isArray(v) ? v : String(v).split(/[\s,]+/)).map(String).filter(Boolean);
      else cfg[ch][k] = v;
    }
  }
  writeJsonFile(configFile(), cfg, { secret: true });
  return cfg;
}

export function publicChannelConfig(cfg = loadChannelConfig()) {
  return {
    telegram: { enabled: Boolean(cfg.telegram?.enabled), hasToken: Boolean(cfg.telegram?.token), allowedChatIds: cfg.telegram?.allowedChatIds || [], allowedUserIds: cfg.telegram?.allowedUserIds || [], notify: Boolean(cfg.telegram?.notify) },
    slack: { enabled: Boolean(cfg.slack?.enabled), hasAppToken: Boolean(cfg.slack?.appToken), hasBotToken: Boolean(cfg.slack?.botToken), allowedUserIds: cfg.slack?.allowedUserIds || [] },
  };
}

const chunks = (s, n) => { const out = []; for (let i = 0; i < s.length; i += n) out.push(s.slice(i, i + n)); return out.length ? out : [""]; };
const sleep = (ms, signal) => new Promise((r) => { const t = setTimeout(r, ms); signal?.addEventListener("abort", () => { clearTimeout(t); r(); }, { once: true }); });

/**
 * Shared conversation logic. A transport supplies:
 *   send(conv, text), sendFile(conv, absPath), askButtons(conv, prompt, buttons:[{label,data}]), clearButtons(conv, ref)
 */
class Conversations {
  constructor(app, channel) {
    this.app = app;
    this.channel = channel;
    this.running = new Map(); // conv key -> { ac, pendingQuestion }
    this.pending = new Map(); // button id -> resolve
  }

  sessionFor(key, fresh = false) {
    const map = readJsonFile(mapFile(), {});
    const k = `${this.channel}:${key}`;
    let s = !fresh && map[k]?.sessionId ? getSession(map[k].sessionId) : null;
    if (s && s.workspace !== this.app.workspace) { Object.assign(s, rebindWorkspace(s, this.app.workspace)); saveSession(s); } // follow the chosen folder
    if (!s) {
      s = createSession(this.app.workspace, `💬 ${this.channel}`);
      map[k] = { sessionId: s.id, mode: map[k]?.mode || "agent" };
      writeJsonFile(mapFile(), map);
    }
    return { session: s, mode: map[k].mode || "agent" };
  }

  setMode(key, mode) {
    const map = readJsonFile(mapFile(), {});
    const k = `${this.channel}:${key}`;
    map[k] = { ...(map[k] || {}), mode };
    writeJsonFile(mapFile(), map);
  }

  /** Resolve a button press. Returns false when it matched nothing (stale button). */
  press(data) {
    const [id, value] = String(data).split("|");
    const done = this.pending.get(id);
    if (!done) return false;
    done(value);
    return true;
  }

  async handleText(t, conv, text) {
    const key = conv.key;
    const run = this.running.get(key);
    const cmd = text.trim().match(/^\/(\w+)(?:@\w+)?\s*(.*)$/);
    if (cmd?.[1] === "stop") { run?.ac.abort(); return t.send(conv, run ? "Stopping." : "Nothing is running."); }
    if (run) {
      if (run.pendingQuestion) { run.pendingQuestion(text); return; }
      return t.send(conv, "Still working on the last request. Send /stop to cancel it.");
    }
    if (cmd?.[1] === "new") { this.sessionFor(key, true); return t.send(conv, "Started a new task."); }
    if (cmd?.[1] === "mode") {
      const m = cmd[2].trim().toLowerCase();
      if (!MODES.includes(m)) return t.send(conv, `Modes: ${MODES.join(", ")}. Current: ${this.sessionFor(key).mode}.`);
      this.setMode(key, m);
      return t.send(conv, `Mode set to ${m}.`);
    }
    if (cmd?.[1] === "start" || cmd?.[1] === "help") return t.send(conv, "Send a task and I'll work on it in your WorkMate workspace. Commands: /new, /mode agent|plan|ask, /stop.");

    const { session, mode } = this.sessionFor(key);
    const ac = new AbortController();
    const state = { ac, pendingQuestion: null };
    this.running.set(key, state);
    let buffer = "";
    const button = (prompt, options) => new Promise((resolve) => {
      const id = crypto.randomBytes(6).toString("hex");
      let ref = null;
      const t0 = setTimeout(() => finish(null), APPROVAL_TIMEOUT_MS);
      const finish = (v) => { clearTimeout(t0); this.pending.delete(id); if (ref !== null) t.clearButtons(conv, ref).catch(() => {}); resolve(v); };
      this.pending.set(id, finish);
      ac.signal.addEventListener("abort", () => finish(null), { once: true });
      t.askButtons(conv, prompt, options.map((o) => ({ label: o.label, data: `${id}|${o.value}` }))).then((r) => { ref = r; }).catch(() => finish(null));
    });
    try {
      await this.app.runTurn({
        session, text, mode, signal: ac.signal,
        emit: (e) => {
          if (e.type === "text") buffer += e.delta;
          if (e.type === "assistant_done" && buffer.trim()) { t.send(conv, buffer.trim()).catch(() => {}); buffer = ""; }
          if (e.type === "present_files") for (const p of e.paths) t.sendFile(conv, path.resolve(session.workspace, p)).catch((err) => t.send(conv, `Could not send ${p}: ${err.message}`));
          if (e.type === "error") t.send(conv, `⚠️ ${e.message}`).catch(() => {});
        },
        approve: async ({ name, args }) => {
          const detail = name === "bash" ? args.command : name === "write_file" ? `${args.path} (${String(args.content).length} chars)` : JSON.stringify(args).slice(0, 600);
          const v = await button(`Allow ${name}?\n${detail}`, [{ label: "Allow", value: "1" }, { label: "Always in this task", value: "2" }, { label: "Deny", value: "0" }]);
          return v === "2" ? "always" : v === "1";
        },
        ask: ({ question, options }) => new Promise((resolve) => {
          state.pendingQuestion = (answer) => { state.pendingQuestion = null; resolve(answer); };
          if (options.length) button(`${question}\n(or reply with your own answer)`, options.map((o) => ({ label: o.slice(0, 60), value: o.slice(0, 40) }))).then((v) => { if (v !== null && state.pendingQuestion) state.pendingQuestion(v); });
          else t.send(conv, `❓ ${question}`).catch(() => {});
          ac.signal.addEventListener("abort", () => state.pendingQuestion?.(""), { once: true });
        }),
      });
    } finally {
      this.running.delete(key);
    }
  }

  stop() { for (const r of this.running.values()) r.ac.abort(); }
}

// ---------------------------------------------------------------------------
export class TelegramChannel {
  constructor(app, cfg, { apiBase = process.env.WORKMATE_TELEGRAM_API || "https://api.telegram.org" } = {}) {
    this.cfg = cfg;
    this.base = `${apiBase}/bot${cfg.token}`;
    this.conv = new Conversations(app, "telegram");
    this.ac = new AbortController();
    this.status = "starting";
  }

  async api(method, body, isForm = false) {
    const res = await fetch(`${this.base}/${method}`, {
      method: "POST",
      ...(isForm ? { body } : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      signal: AbortSignal.any([this.ac.signal, AbortSignal.timeout(60000)]),
    });
    const json = await res.json().catch(() => ({}));
    if (!json.ok) throw Object.assign(new Error(`telegram ${method}: ${json.description || res.status}`), { fromTelegram: true, code: res.status });
    return json.result;
  }

  transport() {
    return {
      send: async (conv, text) => { for (const c of chunks(text, 4000)) await this.api("sendMessage", { chat_id: conv.chatId, text: c }); },
      sendFile: async (conv, file) => {
        const form = new FormData();
        form.append("chat_id", String(conv.chatId));
        form.append("document", new Blob([fs.readFileSync(file)]), path.basename(file));
        await this.api("sendDocument", form, true);
      },
      askButtons: async (conv, prompt, buttons) => (await this.api("sendMessage", { chat_id: conv.chatId, text: prompt.slice(0, 4000), reply_markup: { inline_keyboard: buttons.map((b) => [{ text: b.label, callback_data: b.data.slice(0, 64) }]) } })).message_id,
      clearButtons: (conv, messageId) => this.api("editMessageReplyMarkup", { chat_id: conv.chatId, message_id: messageId, reply_markup: { inline_keyboard: [] } }),
    };
  }

  /**
   * Who may use the bot. A private chat's id is the person's id, so allowing it allows them. In a group
   * the chat must be allowed AND the sender must be in allowedUserIds: otherwise anyone in the group
   * could start tasks or press Allow. Returns null when authorized, else what is missing.
   */
  refusal(chat, from) {
    if (!(this.cfg.allowedChatIds || []).map(String).includes(String(chat?.id))) return "chat";
    if (chat.type !== "private" && !(this.cfg.allowedUserIds || []).map(String).includes(String(from?.id))) return "user";
    return null;
  }

  /**
   * Telegram's own refusal (a wrong or revoked token) fails at once: retrying cannot fix it. No network (WorkMate opened
   * at login before Wi-Fi was up, the Mac asleep) is not a reason to stay off: the loop keeps trying and connects later.
   */
  async start() {
    try {
      this.me = await this.api("getMe", {});
      this.status = `connected as @${this.me.username}`;
    } catch (err) {
      if (err.fromTelegram) throw err;
      this.failing(err);
    }
    this.loop();
    return this.me;
  }

  /** The first failure of a streak is logged and shown; the connection coming back is logged and shown too. */
  failing(err) {
    if (!this.down) logEvent("warn", "channel_error", { channel: "telegram", message: err.message });
    this.down = true;
    this.status = `no connection to Telegram (${err.message}); retrying`;
  }

  async loop() {
    let offset = 0;
    let backoff = 1000;
    const t = this.transport();
    while (!this.ac.signal.aborted) {
      let updates;
      try {
        if (!this.me) this.me = await this.api("getMe", {});
        updates = await this.api("getUpdates", { offset, timeout: 25, allowed_updates: ["message", "callback_query"] });
        backoff = 1000;
        if (this.down || !this.status.startsWith("connected")) {
          if (this.down) logEvent("info", "channel_reconnected", { channel: "telegram" });
          this.down = false;
          this.status = `connected as @${this.me.username}`;
        }
      } catch (err) {
        if (this.ac.signal.aborted) break;
        if (err.fromTelegram && err.code === 401) { this.status = `error: ${err.message}`; logEvent("error", "channel_error", { channel: "telegram", message: err.message }); break; }
        this.failing(err);
        await sleep(backoff, this.ac.signal);
        backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
        continue;
      }
      for (const u of updates) {
        offset = u.update_id + 1;
        if (u.callback_query) {
          const q = u.callback_query;
          const ok = !this.refusal(q.message?.chat, q.from) && this.conv.press(q.data);
          this.api("answerCallbackQuery", { callback_query_id: q.id, text: ok ? "OK" : "This button has expired." }).catch(() => {});
          continue;
        }
        const m = u.message;
        if (!m?.text) continue;
        const conv = { key: String(m.chat.id), chatId: m.chat.id };
        const why = this.refusal(m.chat, m.from);
        if (why) logEvent("warn", "channel_refused", { channel: "telegram", chatId: m.chat.id, userId: m.from?.id, missing: why });
        if (why === "chat") {
          t.send(conv, `This chat is not authorized. Its chat id is ${m.chat.id}; add it under Settings → Channels → Telegram in WorkMate.`).catch(() => {});
          continue;
        }
        if (why === "user") {
          t.send(conv, `This group is allowed, but you are not. Your Telegram user id is ${m.from?.id ?? "unknown"}; add it under Settings → Channels → Telegram → Allowed users in WorkMate.`).catch(() => {});
          continue;
        }
        this.conv.handleText(t, conv, m.text).catch((err) => {
          logEvent("warn", "channel_task_error", { channel: "telegram", chatId: m.chat.id, message: err.message });
          t.send(conv, `⚠️ ${err.message}`).catch(() => {});
        });
      }
    }
  }

  stop() { this.ac.abort(); this.conv.stop(); this.status = "stopped"; }
}

// ---------------------------------------------------------------------------
export class SlackChannel {
  constructor(app, cfg, { apiBase = process.env.WORKMATE_SLACK_API || "https://slack.com/api" } = {}) {
    this.cfg = cfg;
    this.base = apiBase;
    this.conv = new Conversations(app, "slack");
    this.ac = new AbortController();
    this.ws = null;
    this.status = "starting";
  }

  async api(method, body, token = this.cfg.botToken) {
    const res = await fetch(`${this.base}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8", authorization: `Bearer ${token}` },
      body: JSON.stringify(body || {}),
      signal: AbortSignal.any([this.ac.signal, AbortSignal.timeout(60000)]),
    });
    const json = await res.json().catch(() => ({}));
    if (!json.ok) throw new Error(`slack ${method}: ${json.error || res.status}`);
    return json;
  }

  transport() {
    const post = (conv, extra) => this.api("chat.postMessage", { channel: conv.channel, ...(conv.thread ? { thread_ts: conv.thread } : {}), ...extra });
    return {
      send: async (conv, text) => { for (const c of chunks(text, 3500)) await post(conv, { text: c }); },
      sendFile: async (conv, file) => {
        const bytes = fs.readFileSync(file);
        const res = await fetch(`${this.base}/files.getUploadURLExternal`, {
          method: "POST", headers: { authorization: `Bearer ${this.cfg.botToken}`, "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ filename: path.basename(file), length: String(bytes.length) }),
        });
        const up = await res.json();
        if (!up.ok) throw new Error(`slack upload: ${up.error}`);
        const put = await fetch(up.upload_url, { method: "POST", body: bytes });
        if (!put.ok) throw new Error(`slack upload: HTTP ${put.status}`);
        await this.api("files.completeUploadExternal", { files: [{ id: up.file_id, title: path.basename(file) }], channel_id: conv.channel, ...(conv.thread ? { thread_ts: conv.thread } : {}) });
      },
      askButtons: async (conv, prompt, buttons) => {
        const r = await post(conv, {
          text: prompt.slice(0, 2900),
          blocks: [
            { type: "section", text: { type: "mrkdwn", text: prompt.slice(0, 2900) } },
            { type: "actions", elements: buttons.map((b, i) => ({ type: "button", action_id: `wm_${i}`, text: { type: "plain_text", text: b.label.slice(0, 75) }, value: b.data, ...(b.label === "Allow" ? { style: "primary" } : b.label === "Deny" ? { style: "danger" } : {}) })) },
          ],
        });
        return { channel: r.channel, ts: r.ts, prompt };
      },
      clearButtons: (conv, ref) => this.api("chat.update", { channel: ref.channel, ts: ref.ts, text: ref.prompt.slice(0, 2900), blocks: [{ type: "section", text: { type: "mrkdwn", text: ref.prompt.slice(0, 2900) } }] }),
    };
  }

  allowed(user) { return (this.cfg.allowedUserIds || []).includes(String(user)); }

  async start() {
    const auth = await this.api("auth.test", {});
    this.botUserId = auth.user_id;
    this.loop();
    return auth;
  }

  async loop() {
    let backoff = 1000;
    const t = this.transport();
    while (!this.ac.signal.aborted) {
      try {
        const { url } = await this.api("apps.connections.open", {}, this.cfg.appToken);
        await new Promise((resolve) => {
          const ws = new WebSocket(url);
          this.ws = ws;
          ws.onopen = () => { this.status = "connected"; backoff = 1000; };
          ws.onclose = () => resolve();
          ws.onerror = () => {};
          this.ac.signal.addEventListener("abort", () => ws.close(), { once: true });
          ws.onmessage = (ev) => {
            let env;
            try { env = JSON.parse(ev.data); } catch { return; }
            if (env.envelope_id) ws.send(JSON.stringify({ envelope_id: env.envelope_id }));
            if (env.type === "disconnect") { ws.close(); return; }
            if (env.type === "interactive" && env.payload?.type === "block_actions") {
              if (this.allowed(env.payload.user?.id)) for (const a of env.payload.actions || []) this.conv.press(a.value);
              return;
            }
            if (env.type !== "events_api") return;
            const e = env.payload?.event;
            if (!e || e.bot_id || e.subtype || e.user === this.botUserId) return;
            const isDm = e.type === "message" && e.channel_type === "im";
            if (!isDm && e.type !== "app_mention") return;
            const text = String(e.text || "").replace(/<@[A-Z0-9]+>/g, "").trim();
            const thread = isDm ? null : e.thread_ts || e.ts;
            const conv = { key: `${e.channel}:${thread || "dm"}`, channel: e.channel, thread };
            if (!this.allowed(e.user)) { t.send(conv, `You are not authorized to use this WorkMate. Your Slack user id is ${e.user}; add it under Settings → Channels → Slack.`).catch(() => {}); return; }
            this.conv.handleText(t, conv, text).catch((err) => t.send(conv, `⚠️ ${err.message}`).catch(() => {}));
          };
        });
      } catch (err) {
        this.status = `error: ${err.message}`;
      }
      if (this.ac.signal.aborted) break;
      await sleep(backoff, this.ac.signal);
      backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
    }
  }

  stop() { this.ac.abort(); this.ws?.close(); this.conv.stop(); this.status = "stopped"; }
}

/** Starts and stops channels from channels.json. */
export class ChannelManager {
  constructor(app) { this.app = app; this.active = {}; this.errors = {}; }

  async restart() {
    this.stopAll();
    const cfg = loadChannelConfig();
    const specs = [
      ["telegram", cfg.telegram, (c) => c.token, TelegramChannel],
      ["slack", cfg.slack, (c) => c.appToken && c.botToken, SlackChannel],
    ];
    for (const [name, c, ready, Cls] of specs) {
      delete this.errors[name];
      if (!c?.enabled) continue;
      if (!ready(c)) { this.errors[name] = "missing token"; continue; }
      const ch = new Cls(this.app, c);
      try { await ch.start(); this.active[name] = ch; } catch (err) { this.errors[name] = err.message; ch.stop(); }
    }
    return this.status();
  }

  status() {
    const pub = publicChannelConfig();
    for (const n of ["telegram", "slack"]) pub[n].status = this.active[n]?.status || this.errors[n] || (pub[n].enabled ? "not started" : "off");
    return pub;
  }

  stopAll() { for (const ch of Object.values(this.active)) ch.stop(); this.active = {}; }

  /** Send a notification to the chats of channels that have alerts on (Telegram: its allowed chats). */
  async notify(text) {
    const tg = this.active.telegram;
    if (!tg || !tg.cfg.notify) return 0;
    let sent = 0;
    const t = tg.transport();
    for (const id of tg.cfg.allowedChatIds || []) {
      try { await t.send({ key: String(id), chatId: id }, text); sent++; } catch { /* reported by the caller's log */ }
    }
    return sent;
  }
}
