// MCP connectors: stdio (newline-delimited JSON-RPC) and Streamable HTTP clients,
// and a manager that only starts servers the user has trusted.
// Config: ~/.workmate/mcp.json  { "mcpServers": { name: { command, args, env } | { url, headers } } }
// Trust:  ~/.workmate/mcp-trust.json  { name: fingerprint }  (a changed config needs trusting again)
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { userDir, readJsonFile, writeJsonFile, childPath } from "./config.js";

const REQUEST_TIMEOUT_MS = 60000;
const PROTOCOL_VERSION = "2025-06-18";
const NAME_RE = /^[A-Za-z0-9_-]{1,40}$/;
const RESTART_DELAYS_MS = [1000, 5000, 30000]; // a crashed stdio server is restarted at most this many times...
const RESTART_WINDOW_MS = 10 * 60 * 1000; // ...within this window; after that it stays off until trusted again
const configFile = () => path.join(userDir(), "mcp.json");
const trustFile = () => path.join(userDir(), "mcp-trust.json");

// The owner's Claude Code servers (~/.claude.json, top-level mcpServers) are offered too, read from there each time (no
// copy, so nothing in their env is duplicated). WorkMate's own mcp.json wins on a name clash. Each still needs the
// user's trust here, like any server. WORKMATE_CLAUDE_MCP=0 leaves them out (tests do).
const claudeConfigFile = () => path.join(os.homedir(), ".claude.json");
export function claudeMcpServers() {
  if (process.env.WORKMATE_CLAUDE_MCP === "0") return {};
  const out = {};
  for (const [name, s] of Object.entries(readJsonFile(claudeConfigFile(), {}).mcpServers || {})) {
    if (!NAME_RE.test(name) || !s || typeof s !== "object") continue;
    if (s.command && (!s.type || s.type === "stdio")) out[name] = { command: s.command, args: s.args || [], env: s.env || {}, source: "claude" };
    else if (s.url && (s.type === "http" || s.type === "streamable-http")) out[name] = { url: s.url, headers: s.headers || {}, source: "claude" };
  }
  return out;
}
/**
 * The owner's own Claude Code permission rules for MCP tools, read once; returns a matcher (~/.claude/settings.json and settings.local.json, the
 * user level only: a project folder's settings could grant themselves anything). "allow" | "deny" | null for a tool
 * name like mcp__server__tool; a rule may name the tool, the server (mcp__server) or all its tools (mcp__server__*).
 */
export function claudeToolRules() {
  if (process.env.WORKMATE_CLAUDE_MCP === "0") return () => null;
  const rules = { allow: [], deny: [] };
  for (const f of ["settings.json", "settings.local.json"]) {
    const p = readJsonFile(path.join(os.homedir(), ".claude", f), {}).permissions || {};
    for (const k of ["allow", "deny"]) for (const r of Array.isArray(p[k]) ? p[k] : []) if (typeof r === "string" && r.startsWith("mcp__")) rules[k].push(r);
  }
  return (toolName) => {
    const parts = toolName.split("__");
    const server = parts.slice(0, 2).join("__");
    // A server-wide rule covers that server's tools (mcp__server__tool), never a name without a tool part.
    const hit = (r) => r === toolName || (parts.length > 2 && (r === server || r === `${server}__*`));
    return rules.deny.some(hit) ? "deny" : rules.allow.some(hit) ? "allow" : null;
  };
}

export const loadMcpConfig = () => ({ ...claudeMcpServers(), ...(readJsonFile(configFile(), {}).mcpServers || {}) });

export function fingerprint(spec) {
  const { disabled, ...rest } = spec;
  return crypto.createHash("sha256").update(JSON.stringify(rest, Object.keys(rest).sort())).digest("hex").slice(0, 16);
}

const contentToText = (res) => {
  const text = (res.content || []).map((c) => (c.type === "text" ? c.text : `[${c.type} content]`)).join("\n");
  return res.isError ? `MCP tool error: ${text}` : text;
};

class BaseClient {
  async start() {
    await this.request("initialize", { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "workmate", version: "0.3.0" } });
    await this.notify("notifications/initialized", {});
    const res = await this.request("tools/list", {});
    this.tools = res.tools || [];
    return this.tools;
  }
  async call(tool, args) { return contentToText(await this.request("tools/call", { name: tool, arguments: args })); }
}

export class McpClient extends BaseClient {
  constructor(name, { command, args = [], env = {}, cwd }) {
    super();
    this.name = name;
    this.nextId = 1;
    this.pending = new Map();
    this.tools = [];
    // Minimal environment: PATH (with the usual install folders: the desktop app starts with a minimal one) and HOME
    // plus what the config names, not every secret in the shell.
    const baseEnv = { PATH: childPath(), HOME: process.env.HOME };
    this.proc = spawn(command, args, { env: { ...baseEnv, ...env }, cwd, stdio: ["pipe", "pipe", "pipe"] });
    this.stderr = "";
    this.proc.stdin.on("error", () => {}); // EPIPE after the server dies; the exit handler rejects pending calls
    this.proc.stderr.on("data", (d) => { this.stderr = (this.stderr + d).slice(-4000); });
    let buf = "";
    this.proc.stdout.on("data", (d) => {
      buf += d;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        const p = msg.id !== undefined && this.pending.get(msg.id);
        if (!p) continue;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        msg.error ? p.reject(new Error(`${name}: ${msg.error.message}`)) : p.resolve(msg.result);
      }
    });
    const failAll = (err) => { for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(err); } this.pending.clear(); };
    this.proc.on("exit", (code) => {
      failAll(new Error(`${name} exited (${code}). ${this.stderr.slice(-500)}`));
      if (!this.closed) this.onExit?.(code, this.stderr.slice(-300));
    });
    this.proc.on("error", failAll);
  }

  request(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${this.name}: ${method} timed out`)); }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  notify(method, params) { this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n"); }
  close() { this.closed = true; try { this.proc.kill(); } catch { /* already gone */ } }
}

/** Streamable HTTP transport: POST JSON-RPC; the reply is JSON or an SSE stream. */
export class McpHttpClient extends BaseClient {
  constructor(name, { url, headers = {} }) {
    super();
    this.name = name;
    this.url = url;
    this.headers = headers;
    this.nextId = 1;
    this.sessionId = null;
    this.tools = [];
  }

  async post(body) {
    const res = await fetch(this.url, {
      method: "POST",
      headers: {
        "content-type": "application/json", accept: "application/json, text/event-stream",
        "mcp-protocol-version": PROTOCOL_VERSION, ...(this.sessionId ? { "mcp-session-id": this.sessionId } : {}), ...this.headers,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (res.headers.get("mcp-session-id")) this.sessionId = res.headers.get("mcp-session-id");
    if (!res.ok && res.status !== 202) throw new Error(`${this.name}: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
    return res;
  }

  async request(method, params) {
    const id = this.nextId++;
    const res = await this.post({ jsonrpc: "2.0", id, method, params });
    const type = res.headers.get("content-type") || "";
    let msg;
    if (type.includes("text/event-stream")) {
      const text = await res.text();
      for (const block of text.split(/\n\n/)) {
        const data = block.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("\n");
        if (!data) continue;
        try { const m = JSON.parse(data); if (m.id === id) { msg = m; break; } } catch { /* skip */ }
      }
    } else {
      msg = await res.json();
    }
    if (!msg) throw new Error(`${this.name}: no response to ${method}`);
    if (msg.error) throw new Error(`${this.name}: ${msg.error.message}`);
    return msg.result;
  }

  async notify(method, params) { await this.post({ jsonrpc: "2.0", method, params }); }
  close() {
    if (this.sessionId) fetch(this.url, { method: "DELETE", headers: { "mcp-session-id": this.sessionId, ...this.headers } }).catch(() => {});
  }
}

export function createClient(name, spec) {
  if (spec.url) return new McpHttpClient(name, spec);
  if (spec.command) return new McpClient(name, spec);
  throw new Error("needs either command (stdio) or url (HTTP)");
}

/** Owns the connector lifecycle: config, trust and running clients. */
export class McpManager {
  constructor({ restartDelaysMs = RESTART_DELAYS_MS } = {}) {
    this.clients = new Map();
    this.errors = new Map();
    this.starting = new Set(); // names whose start is in flight
    this.stopped = false;
    this.restarts = new Map(); // name -> times of recent automatic restarts
    this.timers = new Map();
    this.restartDelaysMs = restartDelaysMs;
  }

  trusted() { return readJsonFile(trustFile(), {}); }

  status() {
    const cfg = loadMcpConfig();
    const trust = this.trusted();
    return Object.entries(cfg).map(([name, spec]) => ({
      name,
      transport: spec.url ? "http" : "stdio",
      source: spec.source || "workmate",
      target: spec.url || [spec.command, ...(spec.args || [])].join(" "),
      trusted: trust[name] === fingerprint(spec),
      disabled: Boolean(spec.disabled),
      connected: this.clients.has(name),
      tools: this.clients.get(name)?.tools.length ?? 0,
      error: this.errors.get(name) || null,
    }));
  }

  /** Start every trusted, enabled server; return the status list. Failures are recorded, not thrown. */
  async startAll() {
    this.stopped = false;
    const cfg = loadMcpConfig();
    const trust = this.trusted();
    // All at once: one slow server (a cold boot) must not hold back the others.
    await Promise.all(Object.entries(cfg)
      .filter(([name, spec]) => !spec.disabled && trust[name] === fingerprint(spec) && !this.clients.has(name))
      .map(([name, spec]) => this.startOne(name, spec)));
    return this.status();
  }

  async startOne(name, spec) {
    if (this.starting.has(name)) return;
    this.starting.add(name);
    let c;
    try {
      c = createClient(name, spec);
      c.onExit = (code, stderr) => this.lost(name, c, code, stderr);
      await c.start();
      // WorkMate shut down while this server was still starting: do not leave it running.
      if (this.stopped) { c.close(); return; }
      this.clients.get(name)?.close();
      this.clients.set(name, c);
      this.errors.delete(name);
    } catch (err) {
      this.errors.set(name, err.message);
      c?.close();
    } finally {
      this.starting.delete(name);
    }
  }

  /** A running stdio server died: drop it (its tools disappear) and restart it, a bounded number of times. */
  lost(name, client, code, stderr = "") {
    if (this.clients.get(name) !== client) return;
    this.clients.delete(name);
    const now = Date.now();
    const recent = (this.restarts.get(name) || []).filter((t) => now - t < RESTART_WINDOW_MS);
    if (recent.length >= this.restartDelaysMs.length) {
      this.errors.set(name, `exited (${code}) ${recent.length + 1} times in ${RESTART_WINDOW_MS / 60000} minutes; stopped. Click Trust to start it again. ${stderr}`.trim());
      return;
    }
    const delay = this.restartDelaysMs[recent.length];
    this.restarts.set(name, [...recent, now]);
    this.errors.set(name, `exited (${code}); restarting in ${Math.round(delay / 1000)} s`);
    this.timers.set(name, setTimeout(() => {
      this.timers.delete(name);
      const spec = loadMcpConfig()[name];
      // Only the same, still-trusted, enabled definition comes back.
      if (!spec || spec.disabled || this.trusted()[name] !== fingerprint(spec) || this.clients.has(name)) return;
      this.startOne(name, spec);
    }, delay));
  }

  async trust(name) {
    const spec = loadMcpConfig()[name];
    if (!spec) throw new Error(`no MCP server named ${name}`);
    writeJsonFile(trustFile(), { ...this.trusted(), [name]: fingerprint(spec) });
    this.restarts.delete(name);
    clearTimeout(this.timers.get(name));
    this.clients.get(name)?.close();
    this.clients.delete(name);
    if (!spec.disabled) await this.startOne(name, spec);
    return this.status().find((s) => s.name === name);
  }

  untrust(name) {
    const t = this.trusted();
    delete t[name];
    writeJsonFile(trustFile(), t);
    clearTimeout(this.timers.get(name));
    this.clients.get(name)?.close();
    this.clients.delete(name);
  }

  connected() { return [...this.clients.values()]; }
  closeAll() {
    this.stopped = true;
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    for (const c of this.clients.values()) c.close();
    this.clients.clear();
  }
}

/** Add, remove or list servers in mcp.json. Adding never starts a server: the user must trust it. */
export function mcpConfigUpdate({ action, name, command, args, env, url, headers }) {
  const file = readJsonFile(configFile(), {});
  const servers = file.mcpServers || {};
  const all = { ...claudeMcpServers(), ...servers };
  if (action === "list") return Object.keys(all).map((n) => ({ name: n, ...(all[n].source === "claude" ? { from: "Claude Code (~/.claude.json)" } : {}), ...(all[n].url ? { url: all[n].url } : { command: all[n].command, args: all[n].args }) }));
  if (!NAME_RE.test(name || "")) throw new Error("name must be 1-40 letters, digits, _ or -");
  if (action === "remove") {
    if (!servers[name] && all[name]) throw new Error(`${name} comes from Claude Code's settings (~/.claude.json); remove it there, or untrust it in Connectors to stop WorkMate using it`);
    if (!servers[name]) throw new Error(`no MCP server named ${name}`);
    delete servers[name];
  } else if (action === "add") {
    if (!command === !url) throw new Error("give either command (stdio) or url (HTTP)");
    if (url && !/^https?:\/\//.test(url)) throw new Error("url must be http(s)");
    servers[name] = url ? { url, ...(headers ? { headers } : {}) } : { command, args: args || [], ...(env ? { env } : {}) };
  } else throw new Error(`unknown action: ${action}`);
  writeJsonFile(configFile(), { ...file, mcpServers: servers }, { secret: true });
  return action === "add"
    ? `Added "${name}" to ${configFile()}. It is not active yet: the user must open Connectors and click Trust.`
    : `Removed "${name}".`;
}
