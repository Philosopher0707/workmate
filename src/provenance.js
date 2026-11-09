// URL provenance: which web addresses a task has already seen. Unapproved fetches and navigation
// are limited to these, so the model cannot build a new URL that carries data out (for example
// https://attacker.example/?d=<file contents>) without the user seeing it first. A URL is "seen"
// when it appears verbatim in the user's messages or in any tool output (search results, pages, files).
import { isAllowedLocal } from "./netguard.js";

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
export function isKnownUrl(session, raw, config = {}) {
  const href = normalizeUrl(raw);
  if (!href) return false;
  if (isAllowedLocal(href, config)) return true; // the user's own local service: nothing leaves the computer
  const known = session.knownUrls || [];
  if (known.includes(href)) return true;
  const u = new URL(href);
  return u.pathname === "/" && !u.search && known.some((k) => new URL(k).host === u.host);
}

// Search queries go to a third party without approval, so a query must not be a vehicle for data.
// A query is held for approval when it is very long or contains something shaped like a secret:
// key prefixes, private-key blocks, long unbroken tokens (keys, hashes, base64) or long digit runs.
const QUERY_MAX = 200;
const SECRET_SHAPES = [
  /\b(sk|pk|rk)-[A-Za-z0-9_-]{8,}/, /\bxox[abpr]-/, /\bgh[pousr]_[A-Za-z0-9]{10,}/, /\bAKIA[0-9A-Z]{12,}/, /\bAIza[0-9A-Za-z_-]{20,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY/, /[A-Za-z0-9+/=_-]{32,}/, /\d{12,}/,
];

/** Why a search query should be shown to the user first, or null when it can go out as is. */
export function queryConcern(query) {
  const q = String(query || "");
  if (q.length > QUERY_MAX) return `it is longer than ${QUERY_MAX} characters`;
  if (SECRET_SHAPES.some((re) => re.test(q))) return "it contains something shaped like a key, token or long number";
  return null;
}
