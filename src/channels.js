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
const PROGRESS_AFTER_MS = 12000;  // a run longer than this gets a "working" message, edited as it goes
const PROGRESS_EVERY_MS = 15000;
const TYPING_EVERY_MS = 4500;     // Telegram shows "typing…" for about 5 s per call
const LATE_MS = 5 * 60 * 1000;    // a message older than this was waiting while WorkMate was offline
const SEND_RETRIES = [1000, 3000, 8000];
const clock = (d) => new Date(d).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const took = (ms) => (ms < 60000 ? `${Math.max(1, Math.round(ms / 1000))} s` : `${Math.round(ms / 60000)} min`);
const ENDED = { stopped: "⏹ Stopped.", budget: "⚠️ Stopped: the spend limit was reached.", max_turns: "⚠️ Stopped: it used all its steps. Send \"continue\" to go on.", interrupted: "⚠️ Interrupted." };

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
 * and optionally (Telegram) the signs that a message arrived and a task is alive:
 *   react(conv, messageId, emoji), typing(conv), post(conv, text) -> message id, edit(conv, messageId, text)
 * The person always learns what happened: 👀 when a message arrives, "typing…" and an edited progress message while a
 * task runs, 👍 or 👎 and a final line when it ends, and a message when WorkMate stops under a running task.
 */
class Conversations {
  constructor(app, channel, timing = {}) {
    this.app = app;
    this.channel = channel;
    this.timing = { progressAfter: PROGRESS_AFTER_MS, progressEvery: PROGRESS_EVERY_MS, typingEvery: TYPING_EVERY_MS, ...timing }; // tests shorten these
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
    if (cmd?.[1] === "status" || cmd?.[1] === "ping") return t.send(conv, this.statusText(key)); // answered while a task runs too
    if (run) {
      if (run.pendingQuestion) { run.pendingQuestion(text); return; }
      return t.send(conv, `Still working on the last request (${this.progressLine(run)}). Send /stop to cancel it, or /status to see it.`);
    }
    if (cmd?.[1] === "new") { this.sessionFor(key, true); return t.send(conv, "Started a new task."); }
    if (cmd?.[1] === "mode") {
      const m = cmd[2].trim().toLowerCase();
      if (!MODES.includes(m)) return t.send(conv, `Modes: ${MODES.join(", ")}. Current: ${this.sessionFor(key).mode}.`);
      this.setMode(key, m);
      return t.send(conv, `Mode set to ${m}.`);
    }
    if (cmd?.[1] === "start" || cmd?.[1] === "help") return t.send(conv, "Send a task and I'll work on it in your WorkMate workspace. I react 👀 when your message arrives, show \"typing…\" while I work, and 👍 or 👎 when I finish. Commands: /status, /new, /mode agent|plan|ask, /stop.");

    const { session, mode } = this.sessionFor(key);
    const ac = new AbortController();
    const state = { ac, pendingQuestion: null, t, conv, started: Date.now(), steps: 0, last: "", notice: "", sentText: false, files: [], reason: null };
    this.running.set(key, state);
    let buffer = "";
    // Signs of life: "typing…" all the time, and after a while one message edited with the steps so far.
    const typing = () => t.typing?.(conv).catch(() => {});
    typing();
    const typer = setInterval(typing, this.timing.typingEvery);
    let progressId = null, progressText = "", progressBusy = false;
    const progress = async (final) => {
      if (!t.post || progressBusy) return;
      const text = final || `⏳ Working on it · ${this.progressLine(state)}${state.notice ? `\n${state.notice}` : ""}`;
      if (text === progressText) return;
      progressBusy = true;
      try {
        if (progressId === null) { if (!final) progressId = await t.post(conv, text); }
        else await t.edit(conv, progressId, text);
        progressText = text;
      } catch { /* a missed update is fine; the next one comes in 15 s */ } finally { progressBusy = false; }
    };
    const ticker = setInterval(() => { if (Date.now() - state.started >= this.timing.progressAfter) progress(); }, Math.min(this.timing.progressEvery, this.timing.progressAfter));
    const button = (prompt, options) => new Promise((resolve) => {
      const id = crypto.randomBytes(6).toString("hex");
      let ref = null;
      const t0 = setTimeout(() => { finish(null); t.send(conv, `⌛ No answer within ${APPROVAL_TIMEOUT_MS / 60000} minutes, so I took it as No.`).catch(() => {}); }, APPROVAL_TIMEOUT_MS);
      const finish = (v) => { clearTimeout(t0); this.pending.delete(id); if (ref !== null) t.clearButtons(conv, ref).catch(() => {}); resolve(v); };
      this.pending.set(id, finish);
      ac.signal.addEventListener("abort", () => finish(null), { once: true });
      t.askButtons(conv, prompt, options.map((o) => ({ label: o.label, data: `${id}|${o.value}` }))).then((r) => { ref = r; }).catch(() => finish(null));
    });
    // What the engine has said so far goes out as a message.
    const flush = () => { const said = buffer.trim(); buffer = ""; if (said) { state.sentText = true; t.send(conv, said).catch((err) => this.lost(conv, err)); } };
    let failed = null;
    try {
      await this.app.runTurn({
        session, text, mode, signal: ac.signal,
        emit: (e) => {
          if (e.type === "text") buffer += e.delta;
          // A run that ends with text still held (a driver that never said assistant_done, a run cut off) sends it too.
          if (["assistant_done", "error", "done"].includes(e.type)) flush();
          if (e.type === "present_files") for (const p of e.paths) t.sendFile(conv, path.resolve(session.workspace, p)).catch((err) => t.send(conv, `Could not send ${p}: ${err.message}`).catch(() => {}));
          if (e.type === "error") { state.error = e.message; t.send(conv, `⚠️ ${e.message}`).catch((err) => this.lost(conv, err)); }
          if (e.type === "tool_call") { state.steps++; state.last = e.name; state.notice = ""; }
          if (e.type === "notice") state.notice = e.message;
          if (e.type === "changes") state.files = (e.files || []).map((f) => f.path || f).filter(Boolean);
          if (e.type === "done") state.reason = e.reason;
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
    } catch (err) {
      failed = err;
      logEvent("warn", "channel_task_error", { channel: this.channel, chatId: conv.chatId, message: err.message });
    } finally {
      flush();
      clearInterval(typer); clearInterval(ticker);
      this.running.delete(key);
    }
    // The end, always said: the reason, how long, and 👍 or 👎 on the person's message.
    if (this.closing) return; // the chat was already told that WorkMate is closing
    const ok = !failed && state.reason === "completed";
    const line = failed ? `⚠️ I could not do this: ${failed.message}`
      : state.reason === "completed" ? `✔ Done in ${took(Date.now() - state.started)}${state.steps ? ` · ${state.steps} steps` : ""}${state.files.length ? ` · changed ${state.files.slice(0, 5).join(", ")}${state.files.length > 5 ? ` and ${state.files.length - 5} more` : ""}` : ""}.`
      : ENDED[state.reason] || `⚠️ The task ended without finishing (${state.reason || "no reason given"})${state.error ? "" : ". Send /status or try again."}`;
    if (progressId !== null) await progress(line);
    if (progressId === null || failed || !state.sentText && ok) {
      // Without a progress message (a short task), the final line goes out only when it adds something.
      if (failed || !ok || !state.sentText) await t.send(conv, ok && !state.sentText ? `${line} (No written answer.)` : line).catch((err) => this.lost(conv, err));
    }
    if (conv.messageId) t.react?.(conv, conv.messageId, ok ? "👍" : "👎").catch(() => {});
  }

  /** "3 min · 12 steps · last: bash" for /status and the progress message. */
  progressLine(r) {
    return [`${took(Date.now() - r.started)}`, r.steps ? `${r.steps} steps` : "starting", r.last ? `last: ${r.last}` : null].filter(Boolean).join(" · ");
  }

  statusText(key) {
    const r = this.running.get(key);
    const model = this.app.config?.model ? ` Model: ${this.app.config.model}.` : "";
    return r ? `✅ WorkMate is online and working on your task: ${this.progressLine(r)}.${r.notice ? `\n${r.notice}` : ""}${model}`
      : `✅ WorkMate is online and ready. No task is running.${model}`;
  }

  /** A reply that could not be delivered even after retries: logged, so the owner can see it in the daily log. */
  lost(conv, err) { logEvent("error", "channel_send_failed", { channel: this.channel, chatId: conv.chatId, message: err.message }); }

  /** WorkMate is closing: say so in every chat with a running task (bounded), then stop the tasks. */
  async stop() {
    this.closing = true;
    const notes = [...this.running.values()].map((r) => r.t.send(r.conv, "⚠️ WorkMate is closing, so this task stopped. Send it again when WorkMate is back.").catch(() => {}));
    await Promise.race([Promise.all(notes), sleep(3000)]);
    for (const r of this.running.values()) r.ac.abort();
  }
}

// ---------------------------------------------------------------------------
export class TelegramChannel {
  constructor(app, cfg, { apiBase = process.env.WORKMATE_TELEGRAM_API || "https://api.telegram.org", timing } = {}) {
    this.cfg = cfg;
    this.base = `${apiBase}/bot${cfg.token}`;
    this.conv = new Conversations(app, "telegram", timing);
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
    if (!json.ok) throw Object.assign(new Error(`telegram ${method}: ${json.description || res.status}`), { fromTelegram: true, code: res.status, retryAfter: json.parameters?.retry_after });
    return json.result;
  }

  /** A call that must arrive: retried on a network failure or Telegram's "too many requests", never on a refusal. */
  async deliver(method, body) {
    for (let i = 0; ; i++) {
      try { return await this.api(method, body); } catch (err) {
        const again = !err.fromTelegram || err.code === 429;
        if (!again || i >= SEND_RETRIES.length || this.ac.signal.aborted) throw err;
        await sleep(err.retryAfter ? err.retryAfter * 1000 : SEND_RETRIES[i], this.ac.signal);
      }
    }
  }

  transport() {
    return {
      send: async (conv, text) => { for (const c of chunks(text, 4000)) await this.deliver("sendMessage", { chat_id: conv.chatId, text: c }); },
      post: async (conv, text) => (await this.deliver("sendMessage", { chat_id: conv.chatId, text: text.slice(0, 4000) })).message_id,
      edit: (conv, messageId, text) => this.api("editMessageText", { chat_id: conv.chatId, message_id: messageId, text: text.slice(0, 4000) }).catch((err) => { if (!/not modified/.test(err.message)) throw err; }),
      react: (conv, messageId, emoji) => this.api("setMessageReaction", { chat_id: conv.chatId, message_id: messageId, reaction: [{ type: "emoji", emoji }] }),
      typing: (conv) => this.api("sendChatAction", { chat_id: conv.chatId, action: "typing" }),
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
        if (!m) continue;
        const conv = { key: String(m.chat.id), chatId: m.chat.id, messageId: m.message_id };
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
        // Arrived: 👀 at once, so the person knows the bot has it.
        t.react(conv, m.message_id, "👀").catch(() => {});
        let text = m.text ?? m.caption;
        if (!text) {
          const what = m.voice || m.audio ? "Voice notes" : m.photo ? "Pictures" : m.document ? "Files" : m.sticker ? "Stickers" : "Messages like this";
          t.send(conv, `${what} are not something I can read yet. Please type your request as text.`).catch(() => {});
          continue;
        }
        if (!m.text && m.caption) t.send(conv, "I can read only the caption; the attachment itself is not used.").catch(() => {});
        if (m.date && Date.now() - m.date * 1000 > LATE_MS) t.send(conv, `📬 Your message from ${clock(m.date * 1000)} reached me only now (WorkMate was offline or the Mac was asleep). Working on it.`).catch(() => {});
        this.conv.handleText(t, conv, text).catch((err) => {
          logEvent("warn", "channel_task_error", { channel: "telegram", chatId: m.chat.id, message: err.message });
          t.send(conv, `⚠️ ${err.message}`).catch(() => {});
        });
      }
    }
  }

  async stop() { this.status = "stopped"; await this.conv.stop(); this.ac.abort(); }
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

  async stop() { this.status = "stopped"; await this.conv.stop(); this.ac.abort(); this.ws?.close(); }
}

/** Starts and stops channels from channels.json. */
export class ChannelManager {
  constructor(app) { this.app = app; this.active = {}; this.errors = {}; }

  async restart() {
    await this.stopAll();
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
      try { await ch.start(); this.active[name] = ch; } catch (err) { this.errors[name] = err.message; logEvent("error", "channel_error", { channel: name, message: err.message }); await ch.stop(); }
    }
    return this.status();
  }

  status() {
    const pub = publicChannelConfig();
    for (const n of ["telegram", "slack"]) pub[n].status = this.active[n]?.status || this.errors[n] || (pub[n].enabled ? "not started" : "off");
    return pub;
  }

  async stopAll() { const all = Object.values(this.active); this.active = {}; await Promise.all(all.map((ch) => ch.stop())); }

  /**
   * Runs that WorkMate found cut off at start (a crash, the Mac shut down): the chat they came from is told, so a
   * person waiting on Telegram is not left guessing. `runs` is markInterruptedRuns()'s list.
   */
  async tellInterrupted(runs) {
    const map = readJsonFile(mapFile(), {});
    const tg = this.active.telegram;
    for (const r of runs) {
      const k = Object.keys(map).find((x) => map[x].sessionId === r.id);
      if (!k?.startsWith("telegram:") || !tg) continue;
      const chatId = k.slice("telegram:".length);
      await tg.transport().send({ key: chatId, chatId }, `⚠️ Your task from ${clock(r.since)} did not finish: WorkMate stopped while it ran (closed, crashed or the Mac restarted). Send it again, or "continue", to go on.`).catch(() => {});
    }
  }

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
