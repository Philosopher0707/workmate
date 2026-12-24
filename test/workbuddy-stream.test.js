// WorkBuddy's answer is shown while it is written (--include-partial-messages), and never twice.
import test from "node:test";
import assert from "node:assert/strict";
import { engineArgs, translate } from "../src/engines.js";

const run = (events) => {
  const out = [], st = { tools: new Map(), final: "" };
  for (const e of events) translate("workbuddy", e, st, (x) => out.push(x));
  return { out, st };
};
const ev = (event, parent = null) => ({ type: "stream_event", event, parent_tool_use_id: parent });
const delta = (d) => ev({ type: "content_block_delta", index: 0, delta: d });
const stop = ev({ type: "content_block_stop", index: 0 });
const whole = (...content) => ({ type: "assistant", message: { content }, parent_tool_use_id: null });
const done = { type: "result", subtype: "success", is_error: false, result: "Hello", session_id: "s" };

test("WorkBuddy is asked to send its answer in pieces", () => {
  assert.ok(engineArgs("workbuddy", { mode: "agent", config: {}, prompt: "hi", workspace: "/tmp" }).args.includes("--include-partial-messages"));
});
test("thoughts and text come piece by piece, and their whole copies are not shown again", () => {
  const { out, st } = run([delta({ type: "thinking_delta", thinking: "" }), delta({ type: "thinking_delta", thinking: "Let me " }), delta({ type: "thinking_delta", thinking: "see." }), stop,
    delta({ type: "text_delta", text: "Hel" }), delta({ type: "text_delta", text: "lo" }), stop,
    whole({ type: "thinking", thinking: "Let me see." }), whole({ type: "text", text: "Hello" }), done]);
  assert.deepEqual(out.filter((x) => x.type === "thinking").map((x) => x.text), ["Let me ", "see."]);
  assert.deepEqual(out.filter((x) => x.type === "text").map((x) => x.delta), ["Hel", "lo"]);
  assert.equal(out.filter((x) => x.type === "assistant_done").length, 1);
  assert.equal(st.final, "Hello");
});
test("a message that was not streamed is still shown, also after a streamed one", () => {
  const { out, st } = run([delta({ type: "text_delta", text: "One" }), stop, whole({ type: "text", text: "One" }), whole({ type: "text", text: "Two" }), done]);
  assert.deepEqual(out.filter((x) => x.type === "text").map((x) => x.delta), ["One", "Two"]);
  assert.equal(st.final, "Two");
});
test("an answer cut off in the middle is closed and kept", () => {
  const { out, st } = run([delta({ type: "text_delta", text: "Half" }), { ...done, result: "" }]);
  assert.equal(out.filter((x) => x.type === "assistant_done").length, 1);
  assert.equal(st.final, "Half");
});
