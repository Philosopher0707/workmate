// How much conversation a model call may carry. The budget follows the model's own context window (from the provider's
// public model list, OpenRouter's GET /models `context_length`), so a 32k model is not sent 100k tokens and a 1M model is
// not cut at 100k. WORKMATE_CONTEXT_CHARS, when set, is a ceiling the owner chose. Unknown window → the old fixed default.
export const DEFAULT_CONTEXT_CHARS = 400000; // about 100k tokens
export const CHARS_PER_TOKEN = 3.5; // conservative for English and code; non-Latin scripts calibrate live from usage
const MIN_CHARS_PER_TOKEN = 1.2;
const MAX_CHARS_PER_TOKEN = 4.2;
const HISTORY_SHARE = 0.7; // the rest is the system prompt, tool schemas and the reply
const MIN_CHARS = 24000;
const LIST_TTL_MS = 6 * 3600000;
const LIST_TIMEOUT_MS = 10000;

const windows = new Map(); // apiBase -> { at, models: Map(id -> tokens) } | { at, pending: Promise }

/** Context window in tokens for this model at this provider, if the provider's list is known. */
export function modelWindow(config, model = config.model) {
  const tokens = windows.get(base(config))?.models?.get(model);
  return Number.isFinite(tokens) && tokens > 0 ? tokens : null;
}

/** Calibrate chars-per-token from live provider usage (exponential moving average, clamped). */
export function calibrateCharsPerToken(prev, sentChars, promptTokens) {
  if (!(sentChars >= 500) || !(promptTokens >= 100)) return prev || CHARS_PER_TOKEN;
  const observed = Math.max(MIN_CHARS_PER_TOKEN, Math.min(MAX_CHARS_PER_TOKEN, sentChars / promptTokens));
  if (!Number.isFinite(prev) || prev <= 0) return observed;
  return Number((prev * 0.5 + observed * 0.5).toFixed(2));
}

/** Characters of history one call may carry for `model` (see the file comment). */
export function contextBudget(config, model = config.model, { charsPerToken = CHARS_PER_TOKEN } = {}) {
  const ceiling = Number(config.contextChars) > 0 ? Number(config.contextChars) : null;
  const tokens = modelWindow(config, model);
  const ratio = Number.isFinite(charsPerToken) && charsPerToken > 0 ? Math.max(MIN_CHARS_PER_TOKEN, Math.min(MAX_CHARS_PER_TOKEN, charsPerToken)) : CHARS_PER_TOKEN;
  const fromModel = tokens ? Math.max(MIN_CHARS, Math.floor(tokens * ratio * HISTORY_SHARE)) : null;
  if (ceiling && fromModel) return Math.min(ceiling, fromModel);
  if (ceiling) return ceiling;
  if (fromModel) return fromModel;
  return ratio === CHARS_PER_TOKEN ? DEFAULT_CONTEXT_CHARS : Math.max(MIN_CHARS, Math.floor(DEFAULT_CONTEXT_CHARS * (ratio / CHARS_PER_TOKEN)));
}

/**
 * Read the provider's model list once per few hours (bounded wait, never throws). A turn calls it before its first
 * request; while it is unknown the default applies, so a slow or offline provider list never holds up a turn for long.
 */
export async function learnModelWindows(config, { fetchImpl = fetch } = {}) {
  const key = base(config);
  if (!key || isLocal(key)) return; // a local server (Ollama, a test stub) has no such list worth asking for
  const known = windows.get(key);
  if (known?.pending) return known.pending;
  if (known && Date.now() - known.at < LIST_TTL_MS) return;
  const pending = (async () => {
    let models = known?.models || new Map();
    try {
      const r = await fetchImpl(`${key}/models`, { headers: config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}, signal: AbortSignal.timeout(LIST_TIMEOUT_MS) });
      if (r.ok) {
        const fresh = new Map();
        for (const m of (await r.json())?.data || []) {
          const n = Number(m?.context_length ?? m?.top_provider?.context_length ?? m?.limit?.context); // OpenRouter; OpenCode Zen
          if (typeof m?.id === "string" && Number.isFinite(n) && n > 0) fresh.set(m.id, n);
        }
        if (fresh.size) models = fresh;
      }
    } catch { /* offline or no list: keep what was known */ }
    windows.set(key, { at: Date.now(), models });
  })();
  windows.set(key, { ...known, at: known?.at || 0, models: known?.models, pending });
  return pending;
}

/** For tests: forget what was learned. */
export function forgetModelWindows() { windows.clear(); }

function isLocal(url) {
  try { return /^(localhost|127\.|\[::1\]|0\.0\.0\.0)/.test(new URL(url).hostname); } catch { return true; }
}

const base = (config) => (config?.apiBase ? String(config.apiBase).replace(/\/$/, "") : "");
