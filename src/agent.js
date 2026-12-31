// The agent loop: model -> tool calls -> observations -> model, until the model
// answers without calling a tool, the turn budget runs out, or the run is aborted.
import { streamChat } from "./llm.js";
import { buildSystemPromptParts } from "./prompt.js";
import { compactSession, contextSize, COMPACT_TRIGGER } from "./compact.js";
import { contextBudget, learnModelWindows, DEFAULT_CONTEXT_CHARS, CHARS_PER_TOKEN, calibrateCharsPerToken } from "./context.js";
import { missingClaims } from "./claims.js";
import { screenUntrusted, injectionNote } from "./injection.js";
import { BUILTIN_TOOLS, ToolError, toSchema, describeError } from "./tools.js";
import { DEV_TOOLS } from "./devtools.js";
import { saveSession } from "./sessions.js";
import { schemaProblem } from "./schema.js";
import { noteUrls } from "./provenance.js";
import { runTask, MODES } from "./run.js";
import { effectOf } from "./permissions.js";
import { chatWithFallback, modelChain } from "./models.js";
import { workmateToolRules } from "./mcp.js";
import { resolveInWorkspace } from "./tools.js";
import { runEngineTurn, ENGINES } from "./engines.js";
import { worktreeOpen, worktreeClose } from "./worktree.js";
import { accountFor, envFor, configFor } from "./accounts.js";
import { withChoice, pinChoice } from "./catalog.js";
import { argSummary } from "./journal.js";
import { capTranscript, keepSubagent } from "./subagents.js";
import { registerBackground, bgEvent, bgKeep, bgReport } from "./background.js";
import { recordUsage } from "./usage.js";
import { stuckWatch } from "./stuck.js";
export { capTranscript, keepSubagent } from "./subagents.js";

export { MODES };
const KEEP_IMAGES = 2; // only the newest screenshots are sent back to the model
const SUBAGENT_MAX_TURNS = 15;
const SUBAGENT_STAGGER_MS = 400; // spread sub-agent starts so free-tier providers are not hit all at once
const SUB_PROMPT_CHARS = 4000; // the delegated prompt as shown on its card
const SUB_REPORT_CHARS = 20000; // the report the main agent received
const STUCK_TURN_NOTE = "[WorkMate: the same step failed repeatedly, so this run is wrapping up. Do not call tools. Say plainly what was done, what failed and why, and what the user could do about it.]";
const FINAL_TURN_NOTE = "[WorkMate: this is your last model turn for this message. Do not call tools. Give your best final answer now from what you already have, and say plainly what is missing or unverified.]";

/** Which tools a mode offers. Ask and Plan get read-only tools; Plan may also keep a task list. */
export function toolsForMode(mode, all) {
  return all.filter((t) => {
    if (mode === "agent") return true;
    if (t.access === "read") return true;
    if (mode === "plan" && t.name === "todo_write") return true;
    return false;
  });
}

/**
 * Wrap connected MCP clients as tools. Their side effects are unknown, so they need approval, unless the server marks
 * a tool read-only (annotations.readOnlyHint): the server is code the user trusted to run, so its own word on a tool
 * that only reads is taken, as developer tools do; it then runs without a card, like read_file.
 */
export function mcpToTools(clients, rule = workmateToolRules()) {
  const out = [];
  for (const c of clients) {
    for (const t of c.tools) {
      const name = `mcp__${c.name}__${t.name}`.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
      // The owner's own Claude Code rules apply here too: a denied tool is not offered; an allowed one runs without a
      // card (it stays a write tool, so Ask and Plan still leave it out unless the server marks it read-only).
      const r = rule(name);
      if (r === "deny") continue;
      out.push({
        name,
        ...(r === "allow" ? { readOnly: () => true, allowedBy: "your Claude Code settings" } : {}),
        access: t.annotations?.readOnlyHint === true ? "read" : "write",
        effect: t.annotations?.readOnlyHint === true ? "read" : "external", // a connector acts outside this computer
        description: `[${c.name}] ${t.description || t.name}`,
        parameters: t.inputSchema || { type: "object", properties: {} },
        run: (args) => c.call(t.name, args),
      });
    }
  }
  return out;
}

/**
 * The sub-agent tool. Children read and research only: they have no approver and cannot spawn. Nothing they do is
 * hidden: every task is announced (queued), each child's own events reach the page wrapped as `sub` events, each can be
 * stopped on its own (parent.controls, keyed by its sub id), and its transcript and report are kept with the task.
 * With background: true the call returns at once and the turn can end (knowledge/subagent-window-design.md D2): the
 * children go on under src/background.js (their events to open pages, records into the task), and their reports reach
 * the main agent in a follow-up turn when the last one ends. Only for a person's task (someone to see the result), never
 * for a sub-agent in its own worktree (its edits are asked of whoever is present, so it runs inside the turn).
 */
function taskTool(parent) {
  return {
    name: "task",
    effect: "delegate", // asked only for isolation "worktree" (needsApproval); its sub-agents' own steps are asked as theirs
    access: "read",
    description: "Delegate self-contained work to sub-agents. By default they run with read-only tools (files, web search, web fetch) and return their findings. Set isolation \"worktree\" on a task (agent mode, git repository) to let that sub-agent edit files and run commands in its own git worktree, away from the user's checkout; its changes come back as a branch you can merge with git. Pass several tasks to run them in parallel. Set background true for long research: the call returns at once, you tell the user what you started and end your turn (the user can keep talking to you), and their reports are sent to you when they finish; do not wait or poll. Each prompt must contain everything the sub-agent needs; it does not see this conversation.",
    parameters: {
      type: "object",
      properties: { tasks: { type: "array", items: { type: "object", properties: { description: { type: "string" }, prompt: { type: "string" }, isolation: { type: "string", enum: ["worktree"], description: "worktree: the sub-agent may edit and run commands in its own git worktree" } }, required: ["description", "prompt"] }, minItems: 1, maxItems: 8 }, background: { type: "boolean", description: "true: return at once; the reports are sent to you when the sub-agents finish" } },
      required: ["tasks"],
    },
    // One task sent the way other agents' task tools take it ({description, prompt}): seen 4 times in real tasks.
    // A sub-agent in its own worktree changes things (a branch, its edits), so starting one is asked like an edit.
    needsApproval: (a) => Array.isArray(a.tasks) && a.tasks.some((t) => t?.isolation === "worktree"),
    approvalName: (a) => (Array.isArray(a.tasks) && a.tasks.some((t) => t?.isolation === "worktree") ? "task_worktree" : "task"),
    normalize: (a) => (a.tasks === undefined && typeof a.prompt === "string" ? { tasks: [{ description: String(a.description || a.prompt.slice(0, 60)), prompt: a.prompt }] } : a),
    run: async ({ tasks, background }, ctx) => {
      const results = new Array(tasks.length);
      // In the background: allowed for a person's top-level task with read-only children; otherwise it runs here, said so.
      const bgWhy = !background ? null : parent.config.subagentBackground === false ? "background sub-agents are off in Settings"
        : !parent.ask || ctx.session.ephemeral ? "nobody is present to receive their reports" : tasks.some((t) => t?.isolation === "worktree") ? "a sub-agent in its own worktree runs inside the turn" : "";
      const bg = background && bgWhy === "";
      const taskId = ctx.session.id;
      const out = bg ? (ev) => bgEvent(taskId, ev) : ctx.emit;
      const keep = bg ? (rec) => bgKeep(taskId, rec) : (rec) => keepSubagent(ctx.session, rec);
      const subStops = new Map(); // in the background: sub id -> stop, for the registry (the run's controls end with it)
      const parallel = Math.max(1, Math.min(8, Number(parent.config.subagentParallel) || 3));
      const subOf = (i) => `${ctx.callId || "task"}:${i}`;
      const card = (i) => ({ type: "subagent", sub: subOf(i), call: ctx.callId, index: i, description: String(tasks[i].description).slice(0, 300), ...(bg ? { background: true } : {}) });
      // A stop can come before a child starts (it is then never run) or while it runs (its own signal is aborted).
      const stopAsked = new Set();
      const running = new Map(); // index -> AbortController
      tasks.forEach((t, i) => {
        const stopOne = () => { stopAsked.add(i); running.get(i)?.abort(); return true; };
        if (bg) subStops.set(subOf(i), stopOne); else parent.controls?.set(subOf(i), stopOne);
        ctx.emit({ ...card(i), status: "queued", prompt: String(t.prompt).slice(0, SUB_PROMPT_CHARS), parallel: Math.min(parallel, tasks.length) });
      });
      let next = 0;
      const worker = async (w) => {
        if (w) await new Promise((r) => setTimeout(r, w * SUBAGENT_STAGGER_MS));
        while (next < tasks.length) {
          const i = next++;
          const sub = subOf(i);
          const child = { id: `${ctx.session.id}-sub${i}`, workspace: ctx.workspace, title: tasks[i].description, messages: [], todos: [], ephemeral: true, knownUrls: [...(ctx.session.knownUrls || [])] };
          const stats = { turns: 0, tools: 0, input: 0, output: 0, cost: null };
          const steps = []; // its tool steps, kept with its record (bounded)
          const started = Date.now();
          let answer = "";
          const errors = [];
          let outcome = "stopped";
          // Isolated: the worktree is the child's workspace from its first step, so all its tools work there.
          let wt = null, isolation = "";
          if (tasks[i].isolation === "worktree") {
            try {
              if ((parent.mode || "agent") !== "agent") throw new Error("isolation needs agent mode (this task is in another mode)");
              wt = await worktreeOpen(ctx.workspace, tasks[i].description, { config: parent.config, signal: ctx.signal });
              child.workspace = wt.dir;
            } catch (err) { isolation = `\n(not run: ${err.message})`; stopAsked.add(i); }
          }
          if (!stopAsked.has(i)) {
            const ac = new AbortController();
            const onParentAbort = () => ac.abort();
            ctx.signal?.addEventListener("abort", onParentAbort, { once: true });
            if (ctx.signal?.aborted) ac.abort();
            running.set(i, ac);
            out({ ...card(i), status: "running", startedAt: new Date(started).toISOString() });
            try {
              outcome = await runTurn({
                session: child, text: tasks[i].prompt, mode: wt ? "agent" : "ask", depth: (parent.depth || 0) + 1,
                // Its edits and commands are asked like the main agent's (the task's permission mode applies), naming it.
                ...(wt && parent.approve ? { approve: (req) => parent.approve({ ...req, who: `sub-agent ${i + 1} (${String(tasks[i].description).slice(0, 80)}), in its worktree` }) } : {}),
                config: { ...parent.config, maxTurns: Math.min(parent.config.maxTurns, SUBAGENT_MAX_TURNS) },
                extraTools: (parent.extraTools || []).filter((t) => t.access === "read" && !t.name.startsWith("browser_") && !t.name.startsWith("computer_")),
                chat: parent.chat, signal: ac.signal, budget: parent.budget,
                emit: (e) => {
                  if (e.type === "text") answer += e.delta;
                  if (e.type === "assistant_done") answer += "\n";
                  if (e.type === "error") errors.push(e.message);
                  if (e.type === "turn") stats.turns++;
                  if (e.type === "tool_call") { stats.tools++; if (steps.length < 200) steps.push({ id: e.id, name: e.name, args: argSummary(e.name, e.args) }); }
                  if (e.type === "tool_result") { const st = steps.find((x) => x.id === e.id); if (st) Object.assign(st, { ok: e.ok, ms: e.ms }); }
                  if (e.type === "usage") { stats.input += e.input || 0; stats.output += e.output || 0; if (typeof e.cost === "number") stats.cost = (stats.cost || 0) + e.cost; if (bg) parent.budget?.add(e); } // the run's emit counts it inside the turn
                  if (e.type === "notice" && /retrying/.test(e.message)) out({ ...e, message: `sub-agent ${i + 1}: ${e.message}` }); // the daemon logs model retries
                  if (e.type !== "done") out({ type: "sub", sub, e });
                },
              });
            } finally {
              ctx.signal?.removeEventListener("abort", onParentAbort);
              running.delete(i);
            }
          }
          if (wt) { try { isolation = `\n\n${await worktreeClose(wt, { message: tasks[i].description, config: parent.config })}`; } catch (err) { isolation = `\n\n(Its worktree ${wt.dir} on branch ${wt.branch} could not be closed: ${err.message})`; } }
          parent.controls?.delete(sub); subStops.delete(sub);
          const status = stopAsked.has(i) ? (wt || !tasks[i].isolation ? "stopped" : "error") : outcome;
          const final = child.messages.filter((m) => m.role === "assistant" && m.content).at(-1)?.content || answer.trim();
          const why = status === "stopped" ? `\n(stopped by the user ${stats.turns ? "before it finished" : "before it started"})` : errors.length ? `\n(${outcome}: ${errors.at(-1)})` : "";
          results[i] = `## ${tasks[i].description} (${status})\n${final || "(no answer)"}${why}${isolation}`;
          const ended = Date.now();
          const record = {
            ...card(i), status, startedAt: new Date(started).toISOString(), endedAt: new Date(ended).toISOString(), ms: ended - started,
            turns: stats.turns, tools: stats.tools, usage: { input: stats.input, output: stats.output, ...(stats.cost !== null ? { cost: stats.cost } : {}) },
            ...(errors.length ? { error: errors.at(-1) } : {}), report: results[i].slice(0, SUB_REPORT_CHARS),
          };
          keep({ ...record, type: undefined, prompt: String(tasks[i].prompt).slice(0, SUB_PROMPT_CHARS), steps, transcript: capTranscript(child.messages) });
          out(record);
          // After the turn, what it spent is not in the run's totals: it goes to the day's ledger itself.
          if (bg) recordUsage({ session: taskId, engine: "workmate", mode: "background", input: stats.input, output: stats.output, ...(stats.cost !== null ? { cost: stats.cost } : {}) });
        }
      };
      const all = () => Promise.all(Array.from({ length: Math.min(parallel, tasks.length) }, (_, w) => worker(w)));
      if (bg) {
        let stoppedAll = false; // the person stopped the task: the reports wait for their next message, no follow-up turn
        const off = registerBackground(taskId, { label: "WorkMate", subs: subStops, stop: () => { stoppedAll = true; for (const s of [...subStops.values()]) s(); tasks.forEach((_, i) => stopAsked.add(i)); } });
        all().catch((err) => { results.forEach((r, i) => { if (!r) results[i] = `## ${tasks[i].description} (error)\n${err.message}`; }); })
          .finally(() => { off(); bgReport(taskId, { label: "WorkMate", text: results.join("\n\n"), ...(stoppedAll ? { stopped: true } : {}) }); });
        return `Started ${tasks.length} sub-agent${tasks.length === 1 ? "" : "s"} in the background: ${tasks.map((t) => `"${String(t.description).slice(0, 80)}"`).join(", ")}. Tell the user what you started and end your turn now; their reports will be sent to you when they finish (do not wait or poll).`;
      }
      try { await all(); }
      finally { tasks.forEach((_, i) => parent.controls?.delete(subOf(i))); }
      const note = background && bgWhy ? `(Run inside this turn, not in the background: ${bgWhy}.)\n\n` : "";
      return note + results.join("\n\n");
    },
  };
}

/**
 * Providers reject a request whose history holds a tool call with arguments that are not a JSON object
 * (a model once sent write_file with arguments "", and every later message in that session got HTTP 400).
 * The stored history keeps what the model sent; the request carries "{}" in its place.
 */
export function withValidToolArgs(messages) {
  const valid = (a) => { try { const v = JSON.parse(a); return v !== null && typeof v === "object" && !Array.isArray(v); } catch { return false; } };
  return messages.map((m) => {
    if (m.role !== "assistant" || !m.tool_calls?.some((c) => !valid(c.function?.arguments))) return m;
    return { ...m, tool_calls: m.tool_calls.map((c) => (valid(c.function?.arguments) ? c : { ...c, function: { ...c.function, arguments: "{}" } })) };
  });
}

/** Drop image payloads from all but the newest KEEP_IMAGES image messages. */
export function withRecentImages(messages) {
  let seen = 0;
  const out = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "user" && Array.isArray(m.content) && m.content.some((p) => p.type === "image_url")) {
      seen++;
      if (seen > KEEP_IMAGES) {
        out.unshift({ ...m, content: m.content.map((p) => (p.type === "image_url" ? { type: "text", text: "[earlier screenshot omitted]" } : p)) });
        continue;
      }
    }
    out.unshift(m);
  }
  return out;
}

const CONTEXT_CHARS = DEFAULT_CONTEXT_CHARS; // used when no budget is given; turns use contextBudget (context.js)
const KEEP_RECENT = 8; // the newest messages are always sent whole
const IMAGE_CHARS = 3000; // what one image part is counted as

const sizeOf = (m) => (typeof m.content === "string" ? m.content.length : (m.content || []).reduce((n, p) => n + (p.type === "image_url" ? IMAGE_CHARS : String(p.text || "").length), 0))
  + (m.tool_calls ? JSON.stringify(m.tool_calls).length : 0);

/**
 * Keep the request inside a character budget: replace the output of the oldest tool calls with a
 * short note until the rest fits. Messages are never dropped, so every tool call keeps its result.
 */
// Tools whose output comes from outside (web pages, search results, connectors): once one has run, the run is tainted.
const isUntrustedSource = (name) => /^(web_fetch|web_search|http_probe|browser_|mcp__)/.test(name);

const TOOL_SEARCH_CHARS = 8000; // MCP tool schemas beyond this many characters are loaded on demand

/** The tool that loads deferred tools: matches the query against their names and descriptions. */
function toolSearchTool(deferred, loaded, session) {
  const score = (t, words) => words.reduce((n, w) => n + (t.name.toLowerCase().includes(w) ? 3 : 0) + (String(t.description || "").toLowerCase().includes(w) ? 1 : 0), 0);
  return {
    name: "tool_search", access: "read",
    description: "Load connector tools by keyword so you can call them. Connected tools are listed by name only until loaded. Query with words ('slack send message') or exact names ('select:mcp__a__x,mcp__a__y'). Loaded tools are available from your next step.",
    parameters: { type: "object", properties: { query: { type: "string", description: "Keywords, or select:name1,name2" } }, required: ["query"], additionalProperties: false },
    run: ({ query }) => {
      const q = String(query || "").trim();
      let hits;
      if (/^select:/i.test(q)) hits = q.slice(7).split(/[\s,]+/).filter((n) => deferred.has(n)).map((n) => deferred.get(n));
      else {
        const words = q.toLowerCase().split(/[^a-z0-9_]+/).filter((w) => w.length > 1);
        hits = [...deferred.values()].map((t) => [t, score(t, words)]).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([t]) => t);
      }
      if (!hits.length) return `No connector tool matches "${q}". Connected tools: ${[...deferred.keys()].join(", ")}`;
      for (const t of hits) loaded.add(t.name);
      session.loadedTools = [...loaded];
      return `Loaded ${hits.length} tool(s), available from your next step:\n${hits.map((t) => `- ${t.name}: ${String(t.description || "").slice(0, 160)}`).join("\n")}`;
    },
  };
}

const NET_TEXT = { UND_ERR_CONNECT_TIMEOUT: "connection timed out", ETIMEDOUT: "connection timed out", ECONNREFUSED: "connection refused", ENOTFOUND: "host name not found", EAI_AGAIN: "DNS lookup failed", ECONNRESET: "connection reset", ENETUNREACH: "network unreachable", EHOSTUNREACH: "host unreachable", UND_ERR_SOCKET: "connection closed" };
/** What a retry is waiting out, said as it is (the daemon's model_retry log keys on "retrying"). */
export function retryText({ attempt, reason, kind, host, code, status }) {
  const r = String(reason || "").slice(0, 120);
  if (kind === "network") return `Can't reach ${host || "the model provider"} (${NET_TEXT[code] || code || "network error"}); retrying (${attempt})…`;
  if (kind === "http" && status === 429) return `The model is rate-limited (HTTP 429); retrying (${attempt})…`;
  if (kind === "http") return `The provider had an error (HTTP ${status}); retrying (${attempt})…`;
  if (kind === "afford") return `${r.charAt(0).toUpperCase()}${r.slice(1)}; retrying (${attempt})…`;
  if (kind === "stalled") return `The model went silent (${r}); retrying (${attempt})…`;
  if (kind === "provider") return `The provider reported a problem (${r.replace(/^Provider error: /, "")}); retrying (${attempt})…`;
  return `The model's reply broke off (${r}); retrying (${attempt})…`;
}

/** True when a provider error indicates the prompt exceeded the model's context window. */
export function isContextOverflowError(err) {
  if (!err) return false;
  const status = err.status ?? err.cause?.status;
  if (status !== undefined && status !== 400 && status !== 413) return false;
  return /context.?length|maximum context|too many tokens|context window|prompt is too long|exceeds.*context|input is too long|request too large|token limit/i.test(String(err.message || ""));
}

/** How many messages a context step replaced (each step returns the same object for a message it left alone). */
const changedCount = (before, after) => before.reduce((n, m, i) => n + (m !== after[i] ? 1 : 0), 0);

/** The messages as a provider gets them: WorkMate's own bookkeeping fields (meta, compacted) never leave the app. */
export function forModel(messages) {
  return messages.map((m) => {
    if (m.meta === undefined && m.compacted === undefined) return m;
    const { meta, compacted, ...rest } = m;
    return rest;
  });
}

export function summarizeToolBreadcrumb(content) {
  if (typeof content !== "string" || content.length < 500) return content;
  const lines = content.split("\n");
  const first = lines.slice(0, 2).join("\n").slice(0, 180);
  const last = lines.length > 2 ? lines.at(-1).slice(0, 140) : "";
  return `${first}\n… [${lines.length} lines, ${content.length} chars total; older tool output omitted to save context] …${last ? `\n${last}` : ""}`;
}

export function fitContext(messages, budget = CONTEXT_CHARS) {
  let total = messages.reduce((n, m) => n + sizeOf(m), 0);
  if (total <= budget) return messages;
  const out = messages.slice();
  // Pass 1: compress older large tool results into informative breadcrumbs (keeping first & last lines)
  for (let i = 0; i < out.length - KEEP_RECENT && total > budget; i++) {
    const m = out[i];
    if (m.role !== "tool" || typeof m.content !== "string" || m.content.length < 600) continue;
    const crumb = summarizeToolBreadcrumb(m.content);
    total -= m.content.length - crumb.length;
    out[i] = { ...m, content: crumb };
  }
  if (total <= budget) return out;
  // Pass 2: if still over budget, omit older tool results
  for (let i = 0; i < out.length - KEEP_RECENT && total > budget; i++) {
    const m = out[i];
    if (m.role !== "tool" || typeof m.content !== "string" || m.content.length < 400) continue;
    const note = `[older tool output omitted to fit the context window (${m.content.length} characters); run the tool again if you need it]`;
    total -= m.content.length - note.length;
    out[i] = { ...m, content: note };
  }
  return out;
}

/**
 * Run one user turn.
 * @param {object} o
 * @param {object} o.session     persisted session (messages are appended in place)
 * @param {string} o.text        the user's message
 * @param {string} o.mode        agent | plan | ask
 * @param {object} o.config      model configuration
 * @param {Function} o.emit      receives UI events
 * @param {Function} [o.approve] async ({id,name,args}) => boolean | "always"; absent means nothing gated runs
 * @param {Function} [o.ask]     async ({question, options}) => string; absent means nobody can answer
 * @param {Array} [o.extraTools] MCP, browser, computer and other tools beyond the built-ins
 * @param {AbortSignal} [o.signal]
 */
/**
 * One turn of a task. A top-level turn goes through the run kernel (src/run.js), which owns its lifecycle; the work is
 * done by WorkMate's own loop or by the engine the task is set to (Claude Code, Codex, …). A sub-agent's turn is
 * WorkMate's loop on its own short session.
 */
export async function runTurn(o) {
  if ((o.depth || 0) > 0) return subagentTurn(o);
  return runTask({ ...o, chat: o.chat || streamChat, runTurn: (x) => runTurn({ controls: o.controls, ...x }) }, driverFor);
}

const WORKMATE_DRIVER = {
  label: "WorkMate",
  changeLabel: "command",
  // The task's key account (or the default one) supplies the key and base; sub-agents inherit it through o.config.
  prepare: (o) => {
    const account = accountFor("workmate", o.session.account);
    const config = withChoice(configFor(account, o.config), "workmate", o.session.modelChoice?.workmate);
    pinChoice(o.session, "workmate", config, account?.id || null);
    return { config };
  },
  run: (ctx) => workmateLoop(ctx),
};

function driverFor(session) {
  if (!session.engine || session.engine === "workmate") return WORKMATE_DRIVER;
  const label = ENGINES[session.engine]?.label || session.engine;
  return {
    label,
    prepare: (o) => {
      const account = accountFor(session.engine, session.account);
      const config = withChoice(o.config, session.engine, session.modelChoice?.[session.engine]);
      pinChoice(session, session.engine, config, account?.id || null);
      return { config, account, accountEnv: envFor(account) };
    },
    run: (ctx) => runEngineTurn({ ...ctx, engine: session.engine, workmateTools: { execute: executeCall, toolsForMode } }),
  };
}

async function subagentTurn(o) {
  const { session, text } = o;
  if (!MODES.includes(o.mode || "agent")) throw new Error(`unknown mode: ${o.mode}`);
  session.messages.push({ role: "user", content: text });
  noteUrls(session, text);
  const outcome = await workmateLoop({ ...o, persist: () => { if (!session.ephemeral) saveSession(session); } });
  o.emit?.({ type: "done", reason: outcome });
  return outcome;
}

/** WorkMate's own agent loop (the driver): model → tools → model until an answer. Returns the outcome; the kernel says "done". */
async function workmateLoop(o) {
  const { session, text, mode = "agent", config, emit = () => {}, approve, ask, extraTools = [], signal, chat = streamChat, depth = 0, persist, recorder, budget: spend } = o;
  const workspace = session.workspace;
  const all = [...BUILTIN_TOOLS, ...DEV_TOOLS, ...extraTools, ...(depth === 0 ? [taskTool(o)] : [])];
  const tools = toolsForMode(mode, all);
  const byName = new Map(all.map((t) => [t.name, t]));
  // Tool search: a connector with dozens of tools would put all their schemas in every request. Past a size threshold
  // the MCP tools are listed by name only; the model loads the ones it needs with tool_search (kept for the task).
  const mcpTools = tools.filter((t) => t.name.startsWith("mcp__"));
  const deferOn = depth === 0 && config.toolSearch !== "off" && JSON.stringify(mcpTools.map(toSchema)).length > (config.toolSearchChars ?? TOOL_SEARCH_CHARS);
  const deferred = new Map(deferOn ? mcpTools.map((t) => [t.name, t]) : []);
  const loaded = new Set((session.loadedTools || []).filter((n) => deferred.has(n)));
  const searchTool = deferOn ? toolSearchTool(deferred, loaded, session) : null;
  if (searchTool) byName.set(searchTool.name, searchTool);
  const offered = new Set();
  let schemas = [];
  const refreshTools = () => {
    const now = [...tools.filter((t) => !deferred.has(t.name) || loaded.has(t.name)), ...(searchTool ? [searchTool] : [])];
    offered.clear(); for (const t of now) offered.add(t.name);
    schemas = now.map(toSchema);
  };
  refreshTools();

  // The model's context window sets the budget (context.js); the list is read at most every few hours, waited on briefly.
  if (depth === 0) await Promise.race([learnModelWindows(config), new Promise((r) => setTimeout(r, 2000).unref())]);
  let compactions = 0;
  let charsPerToken = CHARS_PER_TOKEN;
  let overflowCeiling = null;
  // on: set once untrusted web or connector content has entered this run. acked: the person approved a shell command that
  // carried the warning, so later ones in this run are not held back by it (Auto-approve stops asking again; owner
  // 2026-11-26: "allowed once, on Auto-approve, still asked every time"). Content flagged as instruction-like re-arms it.
  const taint = { on: false, acked: false };
  let claimChecked = false;
  const watch = stuckWatch(); // repeated failing steps (src/stuck.js)
  let stuckFinal = false;
  for (let turn = 1; turn <= config.maxTurns; turn++) {
    if (deferOn) refreshTools(); // tools loaded by tool_search last turn are offered now
    if (signal?.aborted) return "aborted";
    const built = buildSystemPromptParts({ workspace, mode, config, style: session.style || config.outputStyle, extraToolNames: extraTools.map((t) => t.name), deferredTools: deferOn, subagent: depth > 0, unattended: depth === 0 && !ask });
    const system = built.text;
    // Past 60% of the context budget (including system prompt) the older turns are summarized (twice at most per message, so it cannot loop).
    const model = modelChain(config)[0] || config.model;
    const rawBudget = contextBudget(config, model, { charsPerToken });
    const budget = overflowCeiling ? Math.min(rawBudget, overflowCeiling) : rawBudget;
    if (depth === 0 && compactions < 2 && (system.length + contextSize(session.messages)) > budget * COMPACT_TRIGGER) {
      try {
        const r = await compactSession(session, { chat, config, signal });
        if (r) {
          compactions++;
          if (r.usage) emit({ type: "usage", turn, ...r.usage, chosen: r.model || model });
          persist();
          emit({ type: "notice", message: `Long conversation: ${r.replaced} earlier messages were summarized to save context (${Math.round(r.before / 1000)}k → ${Math.round(r.after / 1000)}k characters). The originals are archived.` });
        }
      } catch (err) {
        if (signal?.aborted) return "aborted";
        emit({ type: "diagnostic", kind: "compact_failed", message: String(err.message).slice(0, 200) }); // fitContext still applies
      }
    }
    // On the last allowed turn, ask for an answer instead of more tool calls, so a budget
    // stop still yields what was found.
    const last = (turn === config.maxTurns && turn > 1) || stuckFinal;
    const pack = (limit) => {
      const withImages = withRecentImages(session.messages);
      const validArgs = withValidToolArgs(withImages);
      const history = fitContext(validArgs, Math.max(8000, limit - system.length));
      const sentChars = system.length + history.reduce((n, m) => n + sizeOf(m), 0);
      return { withImages, validArgs, history, sentChars };
    };
    // What this call carries, as the page shows it: the request itself is built from exactly these pieces.
    let packed = pack(budget);
    emit({ type: "turn", n: turn, max: config.maxTurns, model, ...(last ? { last: true } : {}) });
    emit({ type: "context", turn, model, system: built.sections, memory: built.memory, skills: built.skills, tools: [...offered], deferred: [...deferred.keys()].filter((n) => !loaded.has(n)), messages: packed.history.length + 1, omitted: changedCount(packed.validArgs, packed.history), imagesDropped: changedCount(session.messages, packed.withImages), chars: packed.sentChars, budget });
    if (depth === 0) session.lastPrompt = { at: new Date().toISOString(), turn, model, mode, system, sections: built.sections, memory: built.memory, skills: built.skills, tools: [...offered], deferred: [...deferred.keys()].filter((n) => !loaded.has(n)) };
    // Over the task's spend limit: the person is asked to continue; otherwise the run ends here (src/run.js).
    if (spend && !(await spend.allow())) return "budget";
    const sendChat = (history) => chatWithFallback(chat, config, {
      cacheUpto: built.stableChars,
      messages: [{ role: "system", content: system }, ...forModel(history), ...(last ? [{ role: "user", content: stuckFinal ? STUCK_TURN_NOTE : FINAL_TURN_NOTE }] : [])],
      tools: schemas,
      toolChoice: last ? "none" : undefined,
      signal,
      onDelta: (delta) => emit({ type: "text", delta }),
      onRetry: (r) => emit({ type: "notice", message: retryText(r) }),
    }, {
      onSwitch: ({ from, to, kind, message }) => {
        emit({ type: "notice", message });
        emit({ type: "diagnostic", kind: "model_switch", from, to, reason: kind });
      },
    });
    let reply;
    try {
      reply = await sendChat(packed.history);
    } catch (err) {
      if (signal?.aborted) return "aborted";
      if (isContextOverflowError(err)) {
        emit({ type: "diagnostic", kind: "context_overflow", message: String(err.message).slice(0, 200) });
        emit({ type: "notice", message: "Prompt exceeded the model's context window; compacting and trimming older history to retry once…" });
        if (depth === 0) {
          try {
            const r = await compactSession(session, { chat, config, signal, keep: 1 });
            if (r) {
              compactions++;
              if (r.usage) emit({ type: "usage", turn, ...r.usage, chosen: r.model || model });
              persist();
            }
          } catch { /* fitContext with tightened ceiling still applies */ }
        }
        overflowCeiling = Math.max(16000, Math.floor(packed.sentChars * 0.55));
        packed = pack(Math.min(budget, overflowCeiling));
        try {
          reply = await sendChat(packed.history);
        } catch (retryErr) {
          if (signal?.aborted) return "aborted";
          emit({ type: "error", message: retryErr.message });
          persist();
          return "error";
        }
      } else {
        emit({ type: "error", message: err.message });
        persist();
        return "error";
      }
    }

    if (reply.usage) {
      emit({ type: "usage", turn, ...reply.usage, chosen: reply.model });
      if (reply.usage.input > 0 && packed.sentChars > 0) {
        charsPerToken = calibrateCharsPerToken(charsPerToken, packed.sentChars, reply.usage.input);
      }
    }
    if (last) {
      // Tool calls on the final turn are not run; keep only the text.
      session.messages.push({ role: "assistant", content: reply.content || "" });
      emit({ type: "assistant_done" });
      persist();
      const why = stuckFinal ? `Stopped: ${watch.stuck.name} kept failing the same way ("${watch.stuck.error.slice(0, 120)}"), so WorkMate ended the run instead of letting it repeat.` : `Stopped after ${config.maxTurns} model turns (the per-message limit in Settings).`;
      emit({ type: reply.content ? "notice" : "error", message: `${why}${reply.content ? " The answer above is what was found so far." : " No final answer was produced."}` });
      return stuckFinal ? "stuck" : "turn_limit";
    }

    const empty = reply.toolCalls.filter((c) => !c.function.arguments).map((c) => c.function.name);
    if (empty.length) emit({ type: "diagnostic", kind: "empty_tool_args", tools: empty.join(", "), finishReason: reply.finishReason ?? "none", maxTokens: config.maxTokens });
    const assistant = { role: "assistant", content: reply.content || "" };
    if (reply.toolCalls.length) assistant.tool_calls = reply.toolCalls;
    session.messages.push(assistant);
    emit({ type: "assistant_done" });

    if (!reply.toolCalls.length) {
      // Claim check: files the answer says it wrote must exist. One automatic correction per message.
      // Skip when the next turn would be the tool-less final turn (turn === maxTurns - 1).
      if (depth === 0 && mode === "agent" && !claimChecked && turn < config.maxTurns - 1) {
        const missing = missingClaims(reply.content, workspace);
        if (missing.length) {
          claimChecked = true;
          const list = missing.join(", ");
          session.messages.push({ role: "user", meta: { by: "workmate", kind: "claim_check", files: list }, content: `[Automatic check, not from the user] Your answer says you wrote ${list}, but ${missing.length === 1 ? "that file does" : "those files do"} not exist in the workspace. Either create ${missing.length === 1 ? "it" : "them"} now, or correct your answer to say plainly what was and was not done.` });
          emit({ type: "diagnostic", kind: "unverified_claim", files: list });
          emit({ type: "notice", message: `Checking: the answer mentioned ${list}, which does not exist here. Asking the assistant to fix that before finishing.` });
          persist();
          continue;
        }
      }
      persist();
      return "completed";
    }

    const images = [];
    for (const call of reply.toolCalls) {
      const name = call.function.name;
      let parsed = null;
      try { parsed = JSON.parse(call.function.arguments || "{}"); } catch { /* executeCall explains bad arguments */ }
      const skip = parsed && watch.before(name, parsed);
      const out = skip ? result(emit, call, name, false, skip, [], { gate: "refused" }) : await executeCall(call, { byName, offered, deferred, taint, mode, workspace, session, emit, approve, ask, signal, config, truncated: reply.finishReason === "length", recorder });
      const note = parsed && !skip ? watch.after(name, parsed, out.ok, out.text) : null;
      if (note) {
        emit({ type: "diagnostic", kind: "repeat_failure", tool: name });
        emit({ type: "notice", message: `${name} failed the same way again; WorkMate told the assistant to check the cause or change approach instead of repeating it.` });
      }
      if (skip) {
        emit({ type: "diagnostic", kind: "stuck", tool: name });
        emit({ type: "notice", message: `${name} already failed twice with the same call, so WorkMate did not run it a third time. The run is wrapping up with what it has.` });
      }
      session.messages.push({ role: "tool", tool_call_id: call.id, content: note ? `${out.text}\n\n${note}` : out.text });
      noteUrls(session, out.text);
      for (const url of out.images) images.push({ tool: call.function.name, url });
    }
    // Most providers reject images inside tool messages, so screenshots follow as one user message.
    if (images.length) {
      session.messages.push({ role: "user", meta: { by: "workmate", kind: "observation" }, content: [
        { type: "text", text: `[Observation: image output from ${[...new Set(images.map((i) => i.tool))].join(", ")}. This is tool output, not a message from the user.]` },
        ...images.map((i) => ({ type: "image_url", image_url: { url: i.url } })),
      ] });
    }
    if (watch.stuck) stuckFinal = true; // next turn writes the answer instead of more tool calls
    persist();
  }
  emit({ type: "error", message: `Stopped after ${config.maxTurns} model turns without a final answer (WORKMATE_MAX_TURNS).` });
  return "turn_limit";
}

export async function executeCall(call, { byName, offered, deferred, taint, mode, workspace, session, emit, approve, ask, signal, config, truncated, recorder }) {
  const name = call.function.name;
  let args;
  try {
    // Empty arguments on a reply cut off by max_tokens mean the call never got written.
    if (truncated && !call.function.arguments) throw new Error("no arguments");
    // A call with required parameters but no arguments at all: seen six times with large write_file calls
    // (the provider dropped the unfinished arguments). Tell the model how to avoid it, not "path is required".
    const tool0 = byName.get(name);
    if (!call.function.arguments && tool0?.parameters?.required?.length) {
      return result(emit, call, name, false, `Not run: this ${name} call arrived with no arguments at all, which happens when a reply is cut off while writing something very large. Send it again in smaller pieces${name === "write_file" ? ": write the first part with write_file, then the rest with write_file append=true" : ""}.`);
    }
    args = call.function.arguments ? JSON.parse(call.function.arguments) : {};
    if (typeof args !== "object" || args === null || Array.isArray(args)) throw new Error("arguments must be a JSON object");
    // A tool may accept common near-miss shapes (other agents' conventions) before its schema is checked.
    if (tool0?.normalize) args = tool0.normalize(args);
  } catch (err) {
    // A reply cut off by max_tokens leaves the last tool call's JSON unfinished; say so, so the model
    // splits the work instead of retrying the same oversized call.
    if (truncated) return result(emit, call, name, false, `Not run: your reply hit the output limit (max_tokens ${config.maxTokens}) before this tool call's arguments were complete. Split the work into smaller steps: write a large file in parts (write_file, then write_file with append=true).`);
    return result(emit, call, name, false, `Invalid arguments: ${err.message}`);
  }
  emit({ type: "tool_call", id: call.id, name, args });

  const tool = byName.get(name);
  if (!tool) return result(emit, call, name, false, `Unknown tool: ${name}`);
  if (!offered.has(name)) return result(emit, call, name, false, deferred?.has(name) ? `${name} is a connector tool that is not loaded yet. Call tool_search with its name (select:${name}) first, then use it on your next step.` : `${name} is not available in ${mode} mode. Do not change anything in this mode.`);
  // Arguments are checked against the tool's own schema before the gate and before the tool runs,
  // so nothing the schema does not allow (an extra field, a wrong type) reaches a tool.
  const problem = schemaProblem(tool.parameters, args);
  if (problem) return result(emit, call, name, false, `Invalid arguments: ${problem}`);

  // Write tools are gated unless this call changes nothing; a read tool may still ask for approval
  // for a particular call (an unseen URL, see provenance.js).
  const gated = (tool.access === "write" && !(tool.readOnly && tool.readOnly(args))) || Boolean(tool.needsApproval?.(args, { session, config }));
  const sticky = !tool.alwaysAsk?.(args); // some calls are asked every time, whatever was "always" allowed
  // Who let this call run, shown on its row: free (nothing to approve), you, always (allowed for this task),
  // rule (an automation's permission list); or why not: declined, refused.
  let gate = "free";
  // One "always allow" can cover a family of tools (allowKey: every computer_* tool is "computer"), so the person is
  // not asked again for each of them (owner, 2026-12-16: "baar baar permission").
  const allowKey = tool.allowKey || name;
  if (gated && sticky && (session.allowedTools || []).includes(allowKey)) gate = "always";
  else if (gated) {
    // No approver is not an approval: unattended runs cannot use gated tools. An approver may answer
    // with a string, which is the reason it refused (an automation's permission list, for example).
    // key: what "always allow in this task" stores (session.allowedTools); none when this call is asked every time.
    const req = { id: call.id, name: tool.approvalName?.(args) || name, key: sticky ? allowKey : null, effect: effectOf(tool, args), args, ...(taint?.on && !taint.acked && name === "bash" ? { note: "Web content was read earlier in this run. Check this command is what you asked for, not something a page suggested." } : {}) };
    const answer = approve ? await approve(req) : false;
    if (answer === "always" && sticky) {
      session.allowedTools = [...new Set([...(session.allowedTools || []), allowKey])];
      gate = "you";
    } else if (answer !== true && answer !== "always") {
      const why = typeof answer === "string" ? answer : approve ? "The user declined this action." : (tool.refusedText?.(args) || "Refused: this run has no one to approve actions that change things.");
      return result(emit, call, name, false, why, [], { gate: approve && typeof answer !== "string" ? "declined" : "refused" });
    } else gate = req.auto ? "auto" : ask ? "you" : "rule";
    if (req.note && gate === "you" && taint) taint.acked = true; // the person saw the warning and allowed it
  }
  // Files this call will write: keep their current content first (the tool itself checks the boundary).
  const touched = [];
  if (recorder && tool.touches) for (const p of tool.touches(args) || []) { try { const abs = resolveInWorkspace(workspace, p); recorder.before(abs); touched.push(abs); } catch { /* the tool reports it */ } }
  const t0 = Date.now();
  const timing = () => ({ gate, ms: Date.now() - t0 });
  try {
    const out = await tool.run(args, { workspace, session, emit, signal, ask, config, tainted: Boolean(taint?.on), callId: call.id });
    if (isUntrustedSource(name)) { if (taint) taint.on = true; }
    for (const abs of touched) recorder.after(abs, name);
    if (recorder && name === "bash") recorder.command(args.command);
    let text = out && typeof out === "object" && !Array.isArray(out) ? String(out.text ?? "") : String(out);
    if (isUntrustedSource(name)) {
      const screened = screenUntrusted(text);
      text = screened.text;
      if (screened.signals.length) {
        if (taint) taint.acked = false; // instruction-like content: the next shell command asks again
        text = injectionNote(screened.signals) + text;
        emit({ type: "diagnostic", kind: "injection_signal", tool: name, signals: screened.signals.join("; ") });
        emit({ type: "notice", message: `Heads up: content from ${name} ${screened.signals.join("; ")}. WorkMate treated it as data and told the assistant not to follow it.` });
      }
    }
    if (out && typeof out === "object" && !Array.isArray(out)) return result(emit, call, name, true, text, out.images || [], timing());
    return result(emit, call, name, true, text, [], timing());
  } catch (err) {
    const msg = err instanceof ToolError ? err.message : describeError(err, { workspace });
    return result(emit, call, name, false, `Error: ${msg}`, [], timing());
  }
}

function result(emit, call, name, ok, text, images = [], extra = {}) {
  emit({ type: "tool_result", id: call.id, name, ok, output: text.slice(0, 4000), images: images.length, ...extra });
  return { text, images, ok };
}
