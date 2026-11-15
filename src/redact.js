// Secret scrubbing for what WorkMate writes to disk (task history, daemon log). A tool result can contain a key the
// agent just read from an .env file or a command's output; stored as-is it sits in a file every later run, export
// and backup can read. Known token formats and the keys WorkMate itself holds are replaced with a marker. The model
// still sees the live value during the turn it appeared in; only the stored copy loses it.
const known = new Set(); // exact secret values registered at runtime (the configured API keys, channel tokens)
export function registerSecret(value) { const v = String(value ?? "").trim(); if (v.length >= 12) known.add(v); }
export const forgetSecrets = () => known.clear();

export const REDACT_VERSION = 2; // bump when the patterns change, so stored data is scrubbed again once
const PATTERNS = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "private-key"],
  [/\bsk-or-v1-[A-Za-z0-9]{20,}/g, "openrouter-key"],
  [/\bsk-[A-Za-z0-9][A-Za-z0-9_-]{22,}/g, "api-key"],
  [/\bgithub_pat_[A-Za-z0-9_]{40,}/g, "github-token"],
  [/\bgh[pousr]_[A-Za-z0-9]{30,}/g, "github-token"],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, "slack-token"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "aws-key"],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, "google-key"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, "jwt"],
  [/\b\d{8,10}:[A-Za-z0-9_-]{35}\b/g, "bot-token"],
  [/(\bauthorization["']?\s*[:=]\s*["']?bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi, null, "bearer"],
  // NAME=value / NAME: value where the name says it is a secret and the value looks like one (12+ characters with a
  // digit and a letter, so `process.env.OPENROUTER_API_KEY`, numeric limits like max_output_tokens and prose stay
  // readable). The name stays, the value goes.
  [/(\b[A-Za-z0-9_]*(?:API[_-]?KEY|SECRET|TOKEN(?!S)|PASSWORD|PASSWD|PRIVATE[_-]?KEY)(?!_?(?:LIMIT|COUNT|MAX|BOX))[A-Za-z0-9_]*["']?\s*[=:]\s*\\?["']?)(?!\[redacted)(?=[^\s"'\\,;)}\]]*\d)(?=[^\s"'\\,;)}\]]*[A-Za-z])[^\s"'\\,;)}\]]{12,}/gi, null, "secret"],
];

/** The text with every known secret replaced by [redacted:kind]. Idempotent. */
export function redactSecrets(text) {
  if (typeof text !== "string" || text.length < 8) return text;
  let out = text;
  for (const v of known) if (out.includes(v)) out = out.split(v).join("[redacted:configured-key]");
  for (const [re, kind, prefixKind] of PATTERNS) out = kind ? out.replace(re, `[redacted:${kind}]`) : out.replace(re, `$1[redacted:${prefixKind}]`);
  return out;
}

/** Where secrets are in a text, by the same patterns: [{ kind, index, length }], sorted by position. The values are not returned. */
export function findSecrets(text) {
  if (typeof text !== "string" || text.length < 8) return [];
  const out = [];
  for (const v of known) for (let i = text.indexOf(v); i !== -1; i = text.indexOf(v, i + v.length)) out.push({ kind: "configured-key", index: i, length: v.length });
  for (const [re, kind, prefixKind] of PATTERNS) {
    for (const m of text.matchAll(re)) {
      const skip = kind ? 0 : m[1].length; // the name part of NAME=value stays out of the match
      out.push({ kind: kind || prefixKind, index: m.index + skip, length: m[0].length - skip });
    }
  }
  // One secret can match two patterns (an OpenRouter key is also an "sk-" key): keep the first, most specific one.
  out.sort((a, b) => a.index - b.index); // stable: at one position the earlier (more specific) pattern stays first
  const kept = [];
  for (const f of out) if (!kept.length || f.index >= kept.at(-1).index + kept.at(-1).length) kept.push(f);
  return kept;
}

/** JSON.stringify that masks every string value (works on real text, not on JSON escapes such as "\\nKEY=..."). */
export const stringifyRedacted = (value, space) => JSON.stringify(value, (k, v) => (typeof v === "string" ? redactSecrets(v) : v), space);
