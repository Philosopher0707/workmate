// Stuck detection: a model that repeats a failing step burns turns until the turn limit (seen in the owner's tasks:
// 38 calls to a local server that was not running, 11 edits whose old_string did not match). One watch per run:
// - the same call (tool + arguments) failing the same way twice: the second result carries a note saying so;
// - a third identical attempt is not run, and the run wraps up with what it has (outcome "stuck");
// - the same tool failing with the same error 3 times, whatever the arguments: one note, once per error.
// A success of that exact call clears its count (something changed). Bounded: counts live for one run.

export const SAME_CALL_NOTE_AT = 2;
export const SAME_ERROR_NOTE_AT = 3;

const stable = (v) => (v && typeof v === "object" ? (Array.isArray(v) ? v.map(stable) : Object.fromEntries(Object.keys(v).sort().map((k) => [k, stable(v[k])]))) : v);
const firstLine = (t) => String(t || "").split("\n").find((l) => l.trim()) || "";
// The same error about different things is the same error: its first sentence, with the call's own argument values
// (paths, URLs) and numbers (ports, counts) taken out. "no such file or folder: a.txt" and "...: b.txt" are one error.
const errorKey = (name, args, text) => {
  let t = firstLine(text).split(/\.\s/)[0];
  for (const v of Object.values(args ?? {})) if (typeof v === "string" && v.length >= 2) t = t.split(v).join("…");
  return `${name}\u0000${t.replace(/\d+/g, "N").slice(0, 200)}`;
};

export function stuckWatch() {
  const failed = new Map(); // call signature -> { n, error }
  const errors = new Map(); // tool + error -> count
  const noted = new Set();
  const sig = (name, args) => `${name}\u0000${JSON.stringify(stable(args ?? {}))}`;
  const watch = {
    stuck: null, // { name, error } once a repeat was refused
    /** Before running a call: a reason not to run it, or null. */
    before(name, args) {
      const f = failed.get(sig(name, args));
      if (!f || f.n < SAME_CALL_NOTE_AT) return null;
      watch.stuck = { name, error: f.error };
      return `Not run: this exact ${name} call already failed ${f.n} times with the same result ("${f.error.slice(0, 160)}"). WorkMate stopped repeating it. Do not try it again; say what you found and what is blocking.`;
    },
    /** After a call ran: a note to add to its result, or null. */
    after(name, args, ok, text) {
      const key = sig(name, args);
      if (ok) { failed.delete(key); return null; }
      const error = firstLine(text);
      const prev = failed.get(key);
      const f = prev && prev.error === error ? { n: prev.n + 1, error } : { n: 1, error };
      failed.set(key, f);
      const ek = errorKey(name, args, text);
      const en = (errors.get(ek) || 0) + 1;
      errors.set(ek, en);
      if (f.n === SAME_CALL_NOTE_AT) return `[WorkMate: this exact call has now failed ${f.n} times the same way. Running it again will not change the result, and a third identical try will not be run. Check the cause first (is the file there, is the server running, does the text match exactly?), change the approach, or tell the user what is blocking.]`;
      if (en === SAME_ERROR_NOTE_AT && !noted.has(ek)) {
        noted.add(ek);
        return `[WorkMate: ${name} has failed ${en} times in this run with the same error ("${error.slice(0, 160)}"). Find out why before trying again, or stop and report it.]`;
      }
      return null;
    },
  };
  return watch;
}
