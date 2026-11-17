// Agent Client Protocol (ACP) client: WorkMate drives an engine that speaks ACP over stdio (JSON-RPC, one message per
// line), as Antigravity does with `agy acp` (1.5.9, checked live 2026-11-16). Through it a run gets what the print
// mode cannot give: WorkMate's identity as a system-prompt addition, WorkMate's own tools as a per-session MCP server,
// the engine's questions per action, and its conversation resumed by id. Updates become WorkMate events (translateAcp).
const PROTOCOL = 1;

/**
 * One ACP turn over an already started process. write(obj) sends a message; feed(msg) is called with each parsed line.
 * setup: { cwd, prompt, systemPrompt, mcpServers, resumeId, modeId, model, fallbackPrompt }.
 * hooks: { emit, st, onPermission(params) → { optionId } | null, onNotice(text), onDone() }.
 */
export function createAcpClient({ write, setup, hooks }) {
  let nextId = 0;
  const pending = new Map();
  let loading = false; // session/load replays the old conversation as updates: not shown again
  const request = (method, params) => new Promise((resolve) => { const id = ++nextId; pending.set(id, resolve); write({ jsonrpc: "2.0", id, method, params }); });
  const meta = setup.systemPrompt ? { _meta: { antigravity: { systemPrompt: { append: setup.systemPrompt } } } } : {};
  const { st } = hooks;

  async function start() {
    const init = await request("initialize", { protocolVersion: PROTOCOL, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
    if (init.error) return fail(`could not start its ACP session: ${init.error.message || "initialize failed"}`);
    const caps = init.result?.agentCapabilities || {};
    let sessionId = null;
    let prompt = setup.prompt;
    let options = null; // the session's configuration options (OpenCode: model, mode), when it lists them
    if (setup.resumeId && (caps.loadSession || caps.load_session)) {
      loading = true;
      const r = await request("session/load", { sessionId: setup.resumeId, cwd: setup.cwd, mcpServers: setup.mcpServers, ...meta });
      loading = false;
      if (!r.error) { sessionId = setup.resumeId; options = r.result?.configOptions || null; }
      else { hooks.onNotice?.(`The earlier ${setup.label || "engine"} conversation could not be continued (${String(r.error.message || "").slice(0, 120)}); it starts fresh with this task's conversation handed over.`); prompt = setup.fallbackPrompt ?? prompt; }
    }
    if (!sessionId) {
      const r = await request("session/new", { cwd: setup.cwd, mcpServers: setup.mcpServers, ...meta });
      if (r.error || !r.result?.sessionId) return fail(`could not open a session: ${r.error?.message || "no session id"}`);
      sessionId = r.result.sessionId;
      options = r.result.configOptions || null;
    }
    st.sessionId = sessionId;
    if (setup.modeId) {
      // ACP's session modes, or (OpenCode) a "mode" configuration option with the same values.
      const r = setup.modeVia === "config" ? await request("session/set_config_option", { sessionId, configId: "mode", value: setup.modeId }) : await request("session/set_mode", { sessionId, modeId: setup.modeId });
      if (r.error) return fail(`could not switch to ${setup.modeId} mode: ${r.error.message}`); // read-only must hold: fail closed
    }
    const modelOption = Array.isArray(options) ? options.find((o) => o?.id === "model") : null;
    let model = modelOption?.currentValue || null;
    if (setup.model) {
      // The setting may hold a model's name as the engine shows it ("DeepSeek V4.1 Flash Free"): use its id.
      const pick = modelOption ? resolveModel(setup.model, modelOption.options) : { value: setup.model };
      if (!pick.value) return fail(`${setup.label || "the engine"} does not offer the model "${setup.model}"${pick.near.length ? `; close matches: ${pick.near.join(", ")}` : ""}. Change it under Settings (the model's id, as listed by the engine).`);
      const r = await request("session/set_config_option", { sessionId, configId: "model", value: pick.value });
      if (r.error) return fail(`model ${pick.value} could not be chosen: ${String(r.error.message || "").slice(0, 160)}`); // never a different model than the one set
      model = pick.value;
    }
    st.model = model;
    const r = await request("session/prompt", { sessionId, prompt: [{ type: "text", text: prompt }] });
    if (r.error) return fail(`${r.error.message || "the turn failed"}${model ? ` (model ${model})` : ""}`);
    const u = r.result?.usage;
    if (u) hooks.emit({ type: "usage", engine: setup.engine, input: Number(u.inputTokens) || 0, output: (Number(u.outputTokens) || 0) + (Number(u.thoughtTokens) || 0) });
    if (r.result?.stopReason === "cancelled") st.error = st.error || "stopped";
    else if (r.result?.stopReason === "refusal") { st.error = "the engine refused this request"; st.outcome = "error"; }
    else st.outcome = "completed";
    hooks.onDone?.();
  }
  function fail(message) { st.error = message; st.outcome = "error"; hooks.onDone?.(); }

  /** A parsed line from the engine. */
  async function feed(msg) {
    if (!msg || typeof msg !== "object") return;
    if (msg.id !== undefined && !msg.method) { const done = pending.get(msg.id); pending.delete(msg.id); done?.(msg); return; }
    if (msg.method === "session/update") { if (!loading) translateAcp(msg.params?.update || {}, st, hooks.emit); return; }
    if (msg.method === "session/request_permission" && msg.id !== undefined) {
      let pick = null;
      try { pick = await hooks.onPermission(msg.params || {}); } catch { pick = null; }
      write({ jsonrpc: "2.0", id: msg.id, result: { outcome: pick ? { outcome: "selected", optionId: pick.optionId } : { outcome: "cancelled" } } });
      return;
    }
    // Anything else the engine asks (files, terminals): this client offers none of it.
    if (msg.id !== undefined && msg.method) write({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `WorkMate does not offer ${msg.method}` } });
  }
  return { start, feed, cancel: () => { if (st.sessionId) write({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: st.sessionId } }); } };
}

/**
 * A configured model as one of the session's model options: its id, or its name with or without the provider in front
 * (OpenCode names them "opencode/DeepSeek V4.1 Flash Free"), case and spacing ignored. { value } or { near: [ids] }.
 */
export function resolveModel(wanted, list = []) {
  const opts = (Array.isArray(list) ? list : []).filter((o) => o && typeof o.value === "string");
  const norm = (x) => String(x || "").toLowerCase().replace(/\s+/g, " ").trim();
  const w = norm(wanted);
  const exact = opts.find((o) => norm(o.value) === w) || opts.find((o) => norm(o.name) === w);
  if (exact) return { value: exact.value };
  const byShortName = opts.filter((o) => norm(String(o.name || "").split("/").pop()) === w);
  if (byShortName.length) return { value: (byShortName.find((o) => o.value.startsWith("opencode/")) || byShortName[0]).value };
  const words = w.split(/[\s/._-]+/).filter((x) => x.length > 1);
  const score = (o) => words.filter((x) => norm(`${o.value} ${o.name}`).includes(x)).length;
  const near = opts.map((o) => [score(o), o.value]).filter(([n]) => n >= 1).sort((a, b) => b[0] - a[0]).slice(0, 3).map(([, v]) => v);
  return { value: null, near };
}

/** WorkMate's MCP server definition in ACP's shape (env as a list). */
export function acpMcpServers(name, server) {
  if (!server) return [];
  return [{ name, command: server.command, args: server.args || [], env: Object.entries(server.env || {}).map(([k, v]) => ({ name: k, value: String(v) })) }];
}

const textOf = (content) => {
  if (!content) return "";
  if (Array.isArray(content)) return content.map(textOf).join("");
  if (content.type === "text") return String(content.text || "");
  if (content.type === "content") return textOf(content.content);
  if (content.type === "diff") return `diff ${content.path || ""}`;
  return "";
};

/** One ACP session update as WorkMate events; st collects the final answer and open writes. */
export function translateAcp(u, st, emit) {
  switch (u.sessionUpdate) {
    case "agent_message_chunk": { const t = textOf(u.content); if (t) { st.final += t; emit({ type: "text", delta: t }); } return; }
    case "agent_thought_chunk": { const t = textOf(u.content); if (t) emit({ type: "thinking", text: t.slice(0, 8000) }); return; } // a piece of it: the page joins them, spaces included
    case "tool_call": {
      const id = String(u.toolCallId || "");
      st.tools.set(id, { name: String(u.name || u.title || u.kind || "tool"), kind: u.kind, done: false, shown: false });
      show(id, u);
      return;
    }
    case "tool_call_update": {
      const id = String(u.toolCallId || "");
      if (!st.tools.has(id)) st.tools.set(id, { name: String(u.name || u.title || u.kind || "tool"), kind: u.kind, done: false, shown: false });
      show(id, u);
      return;
    }
    case "plan": if (Array.isArray(u.entries)) emit({ type: "todos", todos: u.entries.map((e) => ({ content: String(e.content || ""), status: e.status === "completed" ? "completed" : e.status === "in_progress" ? "in_progress" : "pending" })) }); return;
    default: return; // usage, titles, commands, mode changes, the echoed user message
  }
  // The step's row appears once its input is known: OpenCode first reports a pending call with empty input, then the
  // input in an update; Antigravity sends it at once.
  function show(id, x) {
    const t = st.tools.get(id);
    const input = x.rawInput && typeof x.rawInput === "object" ? x.rawInput : x.args && typeof x.args === "object" ? x.args : null;
    const ended = x.status === "completed" || x.status === "failed";
    if (!t.shown && ((input && Object.keys(input).length) || ended || x.status === "in_progress")) {
      t.shown = true;
      emit({ type: "tool_call", id, name: t.name, args: input || {} });
      const kind = x.kind || t.kind;
      if (kind === "edit" && st.writeStarted) {
        const paths = [...(x.locations || []).map((l) => l?.path), input?.path, input?.filePath, input?.file_path, input?.Path].filter(Boolean);
        for (const p of new Set(paths)) st.writeStarted(id, p, t.name);
      }
    }
    if (ended) finish(id, x);
  }
  function finish(id, x) {
    const t = st.tools.get(id);
    if (!t || t.done) return;
    t.done = true;
    st.writeEnded?.(id);
    emit({ type: "tool_result", id, name: t.name, ok: x.status === "completed", output: textOf(x.content).slice(0, 4000) || (x.status === "completed" ? "done" : "failed") });
  }
}
