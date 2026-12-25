// The model chain: the configured model first, then the backups (Settings → Backup models). When a model is
// retired, rate-limited past its retries or failing, the turn moves to the next one instead of dying, and the
// model is rested for a while so later turns do not hit it again at once. Nothing is switched for problems a
// different model cannot fix (a bad key, no credit) or once any text has been shown (no duplicated output).

export const REST_MS = { retired: 24 * 3600000, restricted: 24 * 3600000, credit: 15 * 60000, rate_limited: 15 * 60000, failing: 5 * 60000, refused: 5 * 60000 };
const resting = new Map(); // model -> { until, kind, message }

/** Why switching to another model may help with this error, or null when it would not. */
export function switchReason(err) {
  if (err?.network) return null; // the connection, not the model: every model goes over it (seen 2026-11-12: a backup burned retries too)
  const status = err?.status;
  const msg = String(err?.message || "");
  // "unavailable for free ... use this slug": the free model ended. The paid slug it names is never taken up: the next backup is.
  if ((status === 404 || status === 400) && /no longer available|unavailable for free|no provider serves|not a valid model|model.{0,40}not found|no endpoints found/i.test(msg)) return "retired";
  // A model the provider limits to certain apps or plans (OpenRouter: "only available on agentic harnesses").
  if ((status === 403 || status === 400) && /only available (on|to|for)|not available (on|to|for) (this|your)|restricted to|requires .{0,40}(plan|tier|approval)/i.test(msg)) return "restricted";
  if (status === 429) return "rate_limited";
  if (status === 400 && /Provider returned error/i.test(msg)) return "refused"; // opaque: often model-specific
  // No credit: a free backup model needs none, so moving on can help (it is not an account error for free models).
  if (status === 402) return "credit";
  if (status === 401 || status === 403) return null; // the account, not the model
  if ((typeof status === "number" && status >= 500) || err?.retryable) return "failing";
  return null;
}

const LABEL = { credit: "needs credit the account does not have", restricted: "is limited by the provider to other apps", retired: "is no longer available", rate_limited: "is rate-limited", failing: "is failing", refused: "refused the request" };

/** Models to try, in order: configured first, then backups; resting ones last (still tried if all rest). */
export function modelChain(config, now = Date.now()) {
  const all = [config.model, ...String(config.fallbackModels || "").split(/[\s,]+/)].filter(Boolean);
  const unique = [...new Set(all)];
  const ready = unique.filter((m) => !(resting.get(m)?.until > now));
  return [...ready, ...unique.filter((m) => !ready.includes(m))];
}

/** Current health of the chain, for the UI. */
export function modelHealth(config, now = Date.now()) {
  return modelChain(config, now).map((m) => {
    const r = resting.get(m);
    return r?.until > now ? { model: m, resting: true, kind: r.kind, until: new Date(r.until).toISOString(), message: r.message } : { model: m, resting: false };
  });
}

export const resetModelHealth = () => resting.clear();

/**
 * Call `chat` with the first model of the chain that answers. `onSwitch({ from, to, kind, message })` reports
 * each move. Returns the reply with `model` set to the model that produced it.
 */
export async function chatWithFallback(chat, config, opts, { onSwitch = () => {}, now = () => Date.now() } = {}) {
  const chain = modelChain(config, now());
  let lastErr;
  for (let i = 0; i < chain.length; i++) {
    const model = chain[i];
    let shown = false;
    try {
      const reply = await chat({ ...config, model }, { ...opts, onDelta: (d) => { shown = true; opts.onDelta?.(d); } });
      if (resting.get(model)) resting.delete(model); // it answered: healthy again
      return { ...reply, model };
    } catch (err) {
      if (opts.signal?.aborted) throw err;
      const kind = switchReason(err);
      if (!kind || shown) throw err;
      resting.set(model, { until: now() + REST_MS[kind], kind, message: String(err.message).slice(0, 300) });
      lastErr = err;
      const to = chain[i + 1];
      if (!to) break;
      onSwitch({ from: model, to, kind, message: `${model} ${LABEL[kind]}; continuing with ${to}.` });
    }
  }
  throw lastErr;
}
