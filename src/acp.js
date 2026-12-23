// Agent Client Protocol (ACP) client: WorkMate drives an engine that speaks ACP over stdio (JSON-RPC, one message per
// line), as Antigravity does with `agy acp` (1.5.9, checked live 2026-11-16). Through it a run gets what the print
// mode cannot give: WorkMate's identity as a system-prompt addition, WorkMate's own tools as a per-session MCP server,
// the engine's questions per action, and its conversation resumed by id. Updates become WorkMate events (translateAcp).
const PROTOCOL = 1;
export const CHILD_UPDATES = "opencode/child-session-updates"; // client capability (OpenCode 2.0.20)
export const CHILD_UPDATE_METHOD = "opencode/session/child_update"; // its notification: { childSessionId, title, type: status|update, status, update }
const CHILD_META = "opencode/child-session";

/** The option that sets reasoning effort: OpenCode calls it "effort", Antigravity "thought_level" (checked 2026-11-26). */
export function effortOptionOf(options = []) {
  return (Array.isArray(options) ? options : []).find((o) => o && (["effort", "thought_level", "reasoning_effort"].includes(o.id) || o.category === "thought_level")) || null;
}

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
  let st = hooks.st;
  let sessionId = null, options = null; // kept for later turns on the same process (next())

  async function start() {
    // OpenCode (2.0.20) sends its sub-agents' events as their own notifications when the client says it reads them
    // (CHILD_UPDATES); without it they arrive on the main session, marked only in _meta (handled in feed, too).
    const init = await request("initialize", { protocolVersion: PROTOCOL, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, _meta: { [CHILD_UPDATES]: true } } });
    if (init.error) return fail(`could not start its ACP session: ${init.error.message || "initialize failed"}`);
    const caps = init.result?.agentCapabilities || {};
    let prompt = setup.prompt;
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
    await turn(prompt, setup);
  }
  /** One prompt on the open session: mode and model set again (a session keeps what it was left with), then the turn. */
  async function turn(prompt, { modeId, modeVia, model: wantModel, effort: wantEffort } = setup) {
    if (modeId) {
      // ACP's session modes, or (OpenCode) a "mode" configuration option with the same values.
      const r = modeVia === "config" ? await request("session/set_config_option", { sessionId, configId: "mode", value: modeId }) : await request("session/set_mode", { sessionId, modeId });
      if (r.error) return fail(`could not switch to ${modeId} mode: ${r.error.message}`); // read-only must hold: fail closed
    }
    const modelOption = Array.isArray(options) ? options.find((o) => o?.id === "model") : null;
    let model = modelOption?.currentValue || null;
    if (wantModel) {
      // The setting may hold a model's name as the engine shows it ("DeepSeek V4.1 Flash Free"): use its id.
      const pick = modelOption ? resolveModel(wantModel, modelOption.options) : { value: wantModel };
      if (!pick.value) return fail(`${setup.label || "the engine"} does not offer the model "${wantModel}"${pick.near.length ? `; close matches: ${pick.near.join(", ")}` : ""}. Change it under Settings (the model's id, as listed by the engine).`);
      const r = await request("session/set_config_option", { sessionId, configId: "model", value: pick.value });
      if (r.error) return fail(`model ${pick.value} could not be chosen: ${String(r.error.message || "").slice(0, 160)}`); // never a different model than the one set
      model = pick.value;
      if (Array.isArray(r.result?.configOptions)) options = r.result.configOptions; // a model brings its own effort levels
    }
    if (wantEffort) {
      // Reasoning effort: OpenCode's "effort" option, Antigravity's "thought_level". A level the model does not take is
      // said once and the turn runs at the engine's own level (the effort changes depth, not who or what runs).
      const opt = effortOptionOf(options);
      const values = (opt?.options || []).flatMap((v) => (Array.isArray(v?.options) ? v.options : [v])).map((v) => v?.value);
      if (!opt || !values.includes(wantEffort)) hooks.onNotice?.(`${setup.label || "The engine"} does not offer effort "${wantEffort}"${opt ? ` for this model (it offers ${values.filter(Boolean).join(", ")})` : ""}; it runs at its own level.`);
      else {
        const r = await request("session/set_config_option", { sessionId, configId: opt.id, value: wantEffort });
        if (r.error) hooks.onNotice?.(`Effort ${wantEffort} could not be set: ${String(r.error.message || "").slice(0, 160)}`);
        else st.effort = wantEffort;
      }
    }
    st.model = model;
    if (model) hooks.emit({ type: "diagnostic", kind: "engine_model", engine: setup.engine, model: String(model) }); // the model this turn really runs on
    const r = await request("session/prompt", { sessionId, prompt: [{ type: "text", text: prompt }] });
    closeText(st, hooks.emit); // the answer's last message ends with the turn, failed or not
    // The engine's own error class (OpenCode: data.errorName such as provider.quota) says whose problem it is; the model
    // is named only when the error is the model's provider's.
    if (r.error) { const kind = r.error.data?.errorName ? String(r.error.data.errorName) : ""; return fail(`${r.error.message || "the turn failed"}${model && (!kind || /^provider\./.test(kind)) ? ` (model ${model})` : ""}`, kind); }
    const u = r.result?.usage;
    if (u) hooks.emit({ type: "usage", engine: setup.engine, input: Number(u.inputTokens) || 0, output: (Number(u.outputTokens) || 0) + (Number(u.thoughtTokens) || 0) });
    if (r.result?.stopReason === "cancelled") st.error = st.error || "stopped";
    else if (r.result?.stopReason === "refusal") { st.error = "the engine refused this request"; st.outcome = "error"; }
    else st.outcome = "completed";
    hooks.onDone?.();
  }
  // WorkMate's own reason (a time limit, a stop) was set first and stays: the engine's answer to being ended
  // ("Internal service failure" from OpenCode) is a consequence, not the cause (seen 2026-11-22: eight runs).
  function fail(message, kind = "") { if (!st.error) st.error = message; if (kind && !st.errorKind) st.errorKind = kind; st.outcome = "error"; hooks.onDone?.(); }

  /** A parsed line from the engine. */
  async function feed(msg) {
    if (!msg || typeof msg !== "object") return;
    if (msg.id !== undefined && !msg.method) { const done = pending.get(msg.id); pending.delete(msg.id); done?.(msg); return; }
    if (msg.method === CHILD_UPDATE_METHOD) { if (!loading) hooks.onChild?.(msg.params || {}); return; }
    if (msg.method === "session/update") {
      if (loading) return;
      const u = msg.params?.update || {};
      const child = u._meta?.[CHILD_META];
      // A sub-agent's event on the main session (OpenCode without CHILD_UPDATES): never the main agent's text or step.
      if (child?.id) { hooks.onChild?.({ type: "update", childSessionId: String(child.id), parentSessionId: child.parentID, depth: child.depth, title: child.title, update: u }); return; }
      translateAcp(u, st, hooks.emit);
      return;
    }
    if (msg.method === "session/request_permission" && msg.id !== undefined) {
      let pick = null;
      try { pick = await hooks.onPermission(msg.params || {}); } catch { pick = null; }
      write({ jsonrpc: "2.0", id: msg.id, result: { outcome: pick ? { outcome: "selected", optionId: pick.optionId } : { outcome: "cancelled" } } });
      return;
    }
    // Anything else the engine asks (files, terminals): this client offers none of it.
    if (msg.id !== undefined && msg.method) write({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `WorkMate does not offer ${msg.method}` } });
  }
  return {
    start, feed,
    /** Hand the open session to the next turn: its own state, events and end (OpenCode kept for background sub-agents). */
    rebind(next) { Object.assign(hooks, next); st = hooks.st; st.sessionId = sessionId; },
    next: (prompt, turnSetup) => turn(prompt, { ...setup, ...turnSetup }).catch((err) => fail(err.message)),
    cancel: () => { if (st.sessionId) write({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: st.sessionId } }); } };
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
  // The same words with other separators ("Gemini 4 Hydrogen" for gemini-4-hydrogen, 2026-12-23): taken only when one model fits.
  const flat = (x) => norm(x).replace(/[\s_-]+/g, "-");
  const same = opts.filter((o) => flat(o.value) === flat(w) || flat(o.name) === flat(w));
  if (same.length === 1) return { value: same[0].value };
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

const WHERE_KEYS = new Set(["cwd", "workdir", "directory"]);

/** ACP has no "message finished" update: a message ends where a step starts or the turn ends. Said as assistant_done, as
 * every other driver does; the chat channels send a message on it (2026-12-23: Telegram never got ACP engines' answers). */
function closeText(st, emit) { if (st.textOpen) { st.textOpen = false; emit({ type: "assistant_done" }); } }

/** One ACP session update as WorkMate events; st collects the final answer and open writes. */
export function translateAcp(u, st, emit) {
  switch (u.sessionUpdate) {
    case "agent_message_chunk": { const t = textOf(u.content); if (t) { st.final += t; st.textOpen = true; emit({ type: "text", delta: t }); } return; }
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
    // OpenCode reports a call as pending with only where it runs ({cwd}), then the real input (the command) with
    // in_progress: a row drawn at "pending" showed 1,778 shell steps without their command (2026-11-22).
    const says = input && Object.keys(input).some((k) => !WHERE_KEYS.has(k));
    if (!t.shown && (says || ended || x.status === "in_progress")) {
      t.shown = true;
      closeText(st, emit);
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
