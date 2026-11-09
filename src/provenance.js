// URL provenance: which web addresses a task has already seen. Unapproved fetches and navigation
// are limited to these, so the model cannot build a new URL that carries data out (for example
// https://attacker.example/?d=<file contents>) without the user seeing it first. A URL is "seen"
// when it appears verbatim in the user's messages or in any tool output (search results, pages, files).
const URL_RE = /https?:\/\/[^\s"'<>()[\]{}`\\]+/gi;
const MAX_KNOWN = 3000;

/** Normalize for comparison: parsed href without the fragment, or null when it is not a URL. */
export function normalizeUrl(raw) {
  try {
    const u = new URL(String(raw).replace(/[.,;:!?]+$/, ""));
    if (!["http:", "https:"].includes(u.protocol)) return null;
    u.hash = "";
    return u.href;
  } catch { return null; }
}

/** Remember every URL in `text` as seen by this session (bounded, newest kept). */
export function noteUrls(session, text) {
  if (!text || typeof text !== "string") return;
  const found = (text.match(URL_RE) || []).map(normalizeUrl).filter(Boolean);
  if (!found.length) return;
  const known = new Set(session.knownUrls || []);
  for (const u of found) { known.delete(u); known.add(u); }
  session.knownUrls = [...known].slice(-MAX_KNOWN);
}

/**
 * True when the session has seen this exact URL, or it is the bare root of a host it has seen
 * (a root carries no path or query to hide data in).
 */
export function isKnownUrl(session, raw) {
  const href = normalizeUrl(raw);
  if (!href) return false;
  const known = session.knownUrls || [];
  if (known.includes(href)) return true;
  const u = new URL(href);
  return u.pathname === "/" && !u.search && known.some((k) => new URL(k).host === u.host);
}
