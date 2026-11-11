// Safe regular expressions. WorkMate is one event loop: a pattern with catastrophic backtracking, supplied by a model
// (grep, job_output until) or a playbook (receipt matches), would freeze every task, stream and automation until a
// restart, and a synchronous RegExp cannot be interrupted. Patterns are checked before use for the families that
// backtrack exponentially or with a high polynomial: a repeated group that itself repeats, and a repeated group whose
// alternatives can start with the same character. Conservative on purpose; the error says how to rewrite.
export const MAX_PATTERN = 500;
export const MAX_SUBJECT = 200_000; // characters of text a pattern is ever run on at once

const REPEAT = /^(?:[*+]|\{\d+,\d*\})/; // unbounded repeats
function quantifierAt(src, i) { // -> { len, repeats } or null
  const c = src[i];
  let len = 0, repeats = false;
  if (c === "*" || c === "+") { len = 1; repeats = true; }
  else if (c === "?") { len = 1; }
  else if (c === "{") { const m = /^\{(\d+)(?:,(\d*))?\}/.exec(src.slice(i)); if (!m) return null; len = m[0].length; repeats = m[2] !== undefined ? (m[2] === "" || Number(m[2]) > 1) : Number(m[1]) > 1; }
  else return null;
  if (src[i + len] === "?" || src[i + len] === "+") len++; // lazy / possessive suffix
  return { len, repeats };
}

/** A reason the pattern is unsafe to run, or null. */
export function regexProblem(src) {
  src = String(src);
  if (src.length > MAX_PATTERN) return `the pattern is too long (${MAX_PATTERN} characters at most)`;
  if (/\\[1-9]|\\k</.test(src.replace(/\\\\/g, ""))) return "back-references are not supported";
  const stack = [];
  let frame = { repeat: false, firsts: [], cur: null, alt: false };
  const note = (tok) => { if (frame.cur === null) frame.cur = tok; };
  for (let i = 0; i < src.length;) {
    const c = src[i];
    let atom = null, group = null;
    if (c === "\\") { const n = src[i + 1] ?? ""; atom = /[dDwWsSbB]/.test(n) ? "class" : `lit:${n}`; i += 2; if (n === "u" || n === "x" || n === "p" || n === "P" || n === "c") atom = "class"; }
    else if (c === "[") { let j = i + 1; if (src[j] === "^") j++; if (src[j] === "]") j++; while (j < src.length && src[j] !== "]") j += src[j] === "\\" ? 2 : 1; atom = "class"; i = j + 1; }
    else if (c === ".") { atom = "class"; i++; }
    else if (c === "(") { stack.push(frame); frame = { repeat: false, firsts: [], cur: null, alt: false }; i++; if (src[i] === "?") { const m = /^\?(?::|=|!|<=|<!|<[^>]+>)/.exec(src.slice(i)); i += m ? m[0].length : 1; } continue; }
    else if (c === ")") {
      const inner = frame; if (inner.cur !== null || inner.firsts.length) inner.firsts.push(inner.cur);
      frame = stack.pop() ?? frame; i++;
      const overlap = inner.alt && (inner.firsts.some((f) => f === "class" || f === null) || new Set(inner.firsts).size < inner.firsts.length);
      group = { repeat: inner.repeat, overlap };
      atom = "group";
    }
    else if (c === "|") { frame.firsts.push(frame.cur); frame.cur = null; frame.alt = true; i++; continue; }
    else if (c === "^" || c === "$") { i++; continue; }
    else { atom = `lit:${c}`; i++; }
    if (atom !== "group") note(atom); else note("group");
    const q = quantifierAt(src, i);
    if (q) {
      i += q.len;
      if (q.repeats) {
        if (group && group.repeat) return "a repeated group contains another repetition (like (a+)+); this can hang. Use a simpler pattern or a plain word";
        if (group && group.overlap) return "a repeated group has alternatives that can start the same way (like (a|ab)+); this can hang. List the words without repeating the group";
        frame.repeat = true;
      }
    }
    if (group && group.repeat) frame.repeat = true; // a nested repeat anywhere inside still counts for the enclosing group
  }
  return null;
}

/** new RegExp for text that came from outside, or throws Error(reason). */
export function safeRegExp(pattern, flags = "") {
  const why = regexProblem(pattern);
  if (why) throw new Error(why);
  return new RegExp(pattern, flags);
}
