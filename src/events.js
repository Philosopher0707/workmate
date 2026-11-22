// The run event protocol: every event a run sends to the page, the channels, the journal and the event log, in one
// place with its version. A field listed here is required with that type; other fields may be added (the page ignores
// what it does not know). A new event type, or a changed required field, is added here first; WORKMATE_CHECK_EVENTS=1
// (set by the test helpers) makes the run kernel fail a run that sent an event this schema does not describe.
export const EVENT_VERSION = 1;

export const DONE_REASONS = ["completed", "error", "aborted", "turn_limit", "stuck", "budget", "not_running", "interrupted"];

const S = "string", N = "number", B = "boolean", O = "object", A = "array";
export const EVENT_SCHEMA = {
  text: { delta: S },                       // the answer as it streams
  thinking: { text: S },                    // an engine's visible reasoning
  assistant_done: {},                       // one assistant message finished
  notice: { message: S },                   // something the person should know (not an error)
  error: { message: S },
  diagnostic: { kind: S },                  // a decision WorkMate made (journal "decision"), e.g. model_switch
  done: { reason: S },                      // the run ended (exactly one per top-level run; src/run.js)
  turn: { n: N },                           // a model call starts
  context: { system: A },                   // what the call carries (sections, memory, tools)
  usage: {},                                // tokens and cost of a call (input, output, cost, chosen, engine: optional)
  tool_call: { id: S, name: S, args: O },
  tool_result: { id: S, name: S, ok: B, output: S },
  tool_info: { id: S },                     // extra facts about a running step (sandbox, background)
  todos: { todos: A },
  present_files: { paths: A },
  changes: { files: A },                    // what the run changed (src/checkpoints.js)
  subagent: { sub: S },                     // a sub-agent's card (queued, running, finished)
  sub: { sub: S, e: O },                    // an event inside a sub-agent (e is itself an event)
  // Sent by the daemon around a run (not by drivers):
  user: { text: S },                        // optional note: the kind of message WorkMate wrote (never typed by the person)
  approval: { name: S },
  question: { question: S },
  notify: {},
};

const typeOf = (v) => (Array.isArray(v) ? A : v === null ? "null" : typeof v);

/** Why this event does not match the protocol, or null when it does. */
export function eventProblem(e, depth = 0) {
  if (!e || typeof e !== "object" || Array.isArray(e)) return "not an object";
  const spec = EVENT_SCHEMA[e.type];
  if (!spec) return `unknown event type ${JSON.stringify(e.type)}`;
  for (const [k, t] of Object.entries(spec)) if (typeOf(e[k]) !== t) return `${e.type}.${k} should be ${t}, is ${typeOf(e[k])}`;
  if (e.type === "done" && !DONE_REASONS.includes(e.reason)) return `done.reason ${JSON.stringify(e.reason)} is not one of ${DONE_REASONS.join(", ")}`;
  if (e.type === "sub") {
    if (depth > 3) return "sub nested too deep";
    const inner = eventProblem(e.e, depth + 1);
    if (inner) return `sub.e: ${inner}`;
  }
  return null;
}
