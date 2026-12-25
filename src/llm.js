import net from "node:net";

// Node gives each address of a host 250 ms to connect (Node 24, the app's runtime) before it drops it. From the owner's
// network OpenRouter takes 280 ms, so every address was dropped and every call failed as ETIMEDOUT (2026-12-25).
// Set for the whole process: connectors, search and channels connect the same way.
net.setDefaultAutoSelectFamilyAttemptTimeout(3000);
// OpenAI-compatible chat-completions client with streaming and tool calls.
// Works with OpenRouter and any other OpenAI-compatible endpoint.

export class LLMError extends Error {
  constructor(message, { status, retryable = false, network = false } = {}) {
    super(message);
    this.name = "LLMError";
    this.status = status;
    this.retryable = retryable;
    this.network = network; // no answer at all from the API host: the connection, not the model
  }
}

// OpenRouter reserves the whole max_tokens against the key's remaining credit and answers 402 "...but can only afford N".
// WorkMate then lowers the reply limit to what the key can pay for (and remembers it for a while) instead of failing.
const MIN_AFFORDED_TOKENS = 1024;
const AFFORD_MEMORY_MS = 10 * 60000;
const affordCap = new Map(); // apiBase|model -> { tokens, until }
export const resetAffordCap = () => affordCap.clear();
export const affordedTokens = (body) => { const m = /can only afford (\d+)/i.exec(String(body)); return m ? Math.floor(Number(m[1]) * 0.9) : null; };

export const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000]; // one retry per entry, then give up
const MAX_RETRY_AFTER_MS = 30000;
// A request with no bytes at all (not even SSE keep-alive comments) for this long is stalled.
// Generous on purpose: a provider may be silent while it composes a large tool call.
export const STREAM_IDLE_MS = 180000;
// Errors a provider reports inside the stream that are worth waiting out.
const TRANSIENT_RE = /overload|temporarily|rate.?limit|too many requests|capacity|timeout|timed out|unavailable|\b(429|500|502|503|504|529)\b/i;

function explain(status, body) {
  const snippet = String(body).slice(0, 400);
  if (status === 401) return `Authentication failed (401). Check the API key in Settings. ${snippet}`;
  if (status === 402) return `The provider refused for lack of credit (402); requests reserve max_tokens, so a lower max tokens setting or a top-up may help. ${snippet}`;
  if ((status === 403 || status === 400) && /only available (on|to|for)|restricted to/i.test(snippet)) return `The provider limits this model to certain apps or plans (HTTP ${status}), so WorkMate cannot use it. Pick another model in Settings; backup models are used meanwhile. ${snippet}`;
  if (status === 404 && /no longer available|no provider serves|not a valid model|model.*not found/i.test(snippet)) return `The model is not available any more (HTTP 404): the provider has retired it or the name is wrong. Pick another model in Settings. ${snippet}`;
  if (status === 429) return `Rate limited (429) after ${RETRY_DELAYS_MS.length} retries. Free models are often rate limited; try again later or pick another model. ${snippet}`;
  // An opaque provider refusal says nothing useful; point at the usual cause.
  const hint = status === 400 && /Provider returned error/i.test(snippet) ? " The provider gave no reason. If a new task works but this one keeps failing, something in this task's history is the cause (details in Problems)." : "";
  return `Model request failed with HTTP ${status}.${hint} ${snippet}`;
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(signal.reason);
  const t = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(t); reject(signal.reason); }, { once: true });
});

function retryAfterMs(res, fallback) {
  const v = res?.headers?.get("retry-after");
  const s = v && Number(v);
  return Number.isFinite(s) && s > 0 ? Math.min(s * 1000, MAX_RETRY_AFTER_MS) : fallback;
}

/**
 * Stream one completion. Calls onDelta(text) for content as it arrives and
 * returns { content, toolCalls, finishReason, usage }; usage is null when the provider reports none. Transient failures are retried
 * with backoff, but only while nothing has been streamed to the caller yet.
 */
export async function streamChat(config, { messages, tools, toolChoice, signal, cacheUpto, onDelta = () => {}, onRetry = () => {} }) {
  if (!config.apiKey) throw new LLMError("No API key: set OPENROUTER_API_KEY (or WORKMATE_API_KEY).");
  messages = withCacheBreakpoint(config.model, messages, cacheUpto);
  const body = { model: config.model, messages, stream: true, max_tokens: config.maxTokens };
  const capKey = `${config.apiBase}|${config.model}`;
  const known = affordCap.get(capKey);
  if (known && known.until > Date.now() && known.tokens < body.max_tokens) body.max_tokens = known.tokens;
  if (config.reasoningEffort) body.reasoning = { effort: config.reasoningEffort }; // OpenRouter's unified reasoning setting
  if (tools && tools.length) body.tools = tools;
  if (toolChoice && body.tools) body.tool_choice = toolChoice;
  const delays = config.retryDelaysMs ?? RETRY_DELAYS_MS;
  const idleMs = config.streamIdleMs ?? STREAM_IDLE_MS;

  for (let attempt = 0; ; attempt++) {
    const canRetry = attempt < delays.length;
    // One watchdog per attempt: reset by every chunk, it aborts a request that went silent.
    const idle = new AbortController();
    let timer = null;
    const kick = () => { clearTimeout(timer); timer = setTimeout(() => idle.abort(new LLMError(`No data from the model for ${Math.round(idleMs / 1000)} s; the request was stopped.`, { retryable: true })), idleMs); };
    const reqSignal = signal ? AbortSignal.any([signal, idle.signal]) : idle.signal;
    const stalled = () => idle.signal.aborted && !signal?.aborted;
    kick();
    let res;
    try {
      res = await fetch(`${config.apiBase.replace(/\/$/, "")}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${config.apiKey}`, "x-title": "WorkMate" },
        body: JSON.stringify(body),
        signal: reqSignal,
      });
    } catch (err) {
      clearTimeout(timer);
      if (signal?.aborted) throw err;
      const silent = stalled();
      if (silent) err = idle.signal.reason;
      // Nothing came back from the API host at all (connect timeout, DNS, refused): every model goes over this same
      // connection, so it is said as it is and never blamed on the model.
      const host = (() => { try { return new URL(config.apiBase).host; } catch { return "the model provider"; } })();
      const code = err.cause?.code || err.cause?.errors?.find((x) => x.code)?.code || err.code || ""; // dual-stack connects report an AggregateError
      if (canRetry) { onRetry({ attempt: attempt + 1, kind: silent ? "stalled" : "network", host, code, reason: silent ? err.message : `network error: ${code || err.message}` }); await sleep(delays[attempt], signal); continue; }
      if (silent) throw err;
      throw new LLMError(`Cannot reach ${host}${code ? ` (${code})` : ""}: ${err.message}. Check the internet connection; WorkMate did not switch models, since every model goes over it.`, { retryable: true, network: true });
    }
    if (!res.ok) {
      clearTimeout(timer);
      const text = await res.text().catch(() => "");
      const retryable = res.status === 429 || res.status >= 500;
      const afford = res.status === 402 ? affordedTokens(text) : null;
      if (afford && afford >= MIN_AFFORDED_TOKENS && afford < body.max_tokens) {
        body.max_tokens = afford;
        affordCap.set(capKey, { tokens: afford, until: Date.now() + AFFORD_MEMORY_MS });
        onRetry({ attempt: attempt + 1, kind: "afford", reason: `the key's credit covers ${afford} tokens per reply, so the reply limit was lowered to that` });
        continue;
      }
      if (retryable && canRetry) { onRetry({ attempt: attempt + 1, kind: "http", status: res.status, reason: `HTTP ${res.status}` }); await sleep(retryAfterMs(res, delays[attempt]), signal); continue; }
      throw new LLMError(explain(res.status, text), { status: res.status, retryable });
    }
    const out = { streamed: false };
    try {
      return await readStream(res, (d) => { out.streamed = true; onDelta(d); }, kick);
    } catch (err) {
      if (signal?.aborted) throw err;
      if (stalled()) err = idle.signal.reason;
      const transient = err instanceof LLMError ? err.retryable : true; // a dropped stream is transient
      if (transient && !out.streamed && canRetry) { onRetry({ attempt: attempt + 1, kind: stalled() ? "stalled" : err instanceof LLMError && /^Provider error: /.test(err.message) ? "provider" : "stream", reason: err.message }); await sleep(delays[attempt], signal); continue; }
      throw err instanceof LLMError ? err : new LLMError(`The model stream broke: ${err.message}`, { retryable: true });
    } finally {
      clearTimeout(timer);
    }
  }
}

async function readStream(res, onDelta, onBytes = () => {}) {
  let content = "";
  let finishReason = null;
  let usage = null; // OpenRouter sends it (tokens, cost, the upstream provider) on the last chunk without being asked
  const calls = []; // indexed by tool_call index
  const decoder = new TextDecoder();
  let buf = "";
  for await (const chunk of res.body) {
    onBytes();
    buf += decoder.decode(chunk, { stream: true });
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith("data:")) continue; // SSE comments such as ": OPENROUTER PROCESSING"
      const data = line.slice(5).trim();
      if (data === "[DONE]") continue;
      let evt;
      try { evt = JSON.parse(data); } catch { continue; }
      if (evt.error) {
        const msg = evt.error.message || JSON.stringify(evt.error);
        throw new LLMError(`Provider error: ${msg}`, { status: evt.error.code, retryable: TRANSIENT_RE.test(`${msg} ${evt.error.code ?? ""}`) });
      }
      if (evt.usage && typeof evt.usage === "object") usage = readUsage(evt);
      const choice = evt.choices?.[0];
      if (!choice) continue;
      const d = choice.delta || {};
      if (d.content) { content += d.content; onDelta(d.content); }
      for (const tc of d.tool_calls || []) {
        const i = tc.index ?? calls.length;
        calls[i] ??= { id: "", type: "function", function: { name: "", arguments: "" } };
        if (tc.id) calls[i].id = tc.id;
        if (tc.function?.name) calls[i].function.name += tc.function.name;
        if (tc.function?.arguments) calls[i].function.arguments += tc.function.arguments;
      }
      if (choice.finish_reason) finishReason = choice.finish_reason;
    }
  }
  const toolCalls = calls.filter(Boolean).map((c, i) => ({ ...c, id: c.id || `call_${i}` }));
  return { content, toolCalls, finishReason, usage };
}

const num = (v) => (Number.isFinite(Number(v)) && v !== null && v !== "" ? Number(v) : undefined);
/** The usage block in WorkMate's words: tokens in and out, cost in USD when reported, and who served the call. */
export function readUsage(evt) {
  const u = evt.usage;
  const out = { input: num(u.prompt_tokens), output: num(u.completion_tokens), cached: num(u.prompt_tokens_details?.cached_tokens), cost: num(u.cost) };
  if (typeof evt.provider === "string") out.provider = evt.provider.slice(0, 60);
  if (typeof evt.model === "string") out.model = evt.model.slice(0, 120);
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return out;
}

/**
 * Whether the configured model is still offered, from the provider's public model list (OpenRouter and
 * other OpenAI-compatible endpoints with GET /models). Returns { ok, checked, reason?, suggestions? };
 * checked=false when the list could not be read (then nothing is claimed either way).
 */
export async function checkModel(config, { signal } = {}) {
  try {
    const r = await fetch(`${config.apiBase.replace(/\/$/, "")}/models`, { headers: config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}, signal: signal || AbortSignal.timeout(15000) });
    if (!r.ok) return { ok: true, checked: false };
    const data = (await r.json()).data || [];
    if (!data.length) return { ok: true, checked: false };
    if (data.some((m) => m.id === config.model)) return { ok: true, checked: true };
    const free = data.filter((m) => String(m.pricing?.prompt) === "0" && String(m.pricing?.completion) === "0" && (m.supported_parameters || []).includes("tools")).map((m) => m.id);
    return { ok: false, checked: true, reason: `${config.model} is not offered by ${new URL(config.apiBase).host} any more`, suggestions: free.slice(0, 5) };
  } catch { return { ok: true, checked: false }; }
}

/**
 * Anthropic models (through OpenRouter, "anthropic/…") cache only up to an explicit breakpoint; other providers cache an
 * unchanged beginning on their own. The system prompt's unchanged part (`cacheUpto` characters, see prompt.js) gets the
 * breakpoint, so later turns of a task pay the cached rate for it.
 */
export function withCacheBreakpoint(model, messages, cacheUpto) {
  const sys = messages[0];
  if (!/^anthropic\//.test(String(model)) || !(cacheUpto > 0) || sys?.role !== "system" || typeof sys.content !== "string") return messages;
  const head = sys.content.slice(0, cacheUpto), tail = sys.content.slice(cacheUpto);
  const content = [{ type: "text", text: head, cache_control: { type: "ephemeral" } }, ...(tail ? [{ type: "text", text: tail }] : [])];
  return [{ ...sys, content }, ...messages.slice(1)];
}
