// A provider that needs more than Node's 250 ms per address to accept a connection is reachable (2026-12-25: OpenRouter
// took 280 ms from the owner's network and every call of the app failed as ETIMEDOUT).
import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";

test("a connection gets seconds, not Node's 250 ms per address", async () => {
  net.setDefaultAutoSelectFamilyAttemptTimeout(250); // what the app's runtime starts with
  await import("../src/llm.js");
  assert.ok(net.getDefaultAutoSelectFamilyAttemptTimeout() >= 2000);
});
