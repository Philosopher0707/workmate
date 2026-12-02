// scripts/lib/daemon-client.mjs against a real WorkMate server: it finds the token on the page, sets a task's engine and
// model, reads a turn to its end, and two tasks on different models at the same moment each get their own answer and
// model (the live check the owner asked for, 2026-12-02, here with the fake Claude Code).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tempDirs, stubModel, testConfig } from "./helpers.js";
import { startServer } from "../src/server.js";
import { connectDaemon, readEvents, summarize } from "../scripts/lib/daemon-client.mjs";

const dirs = tempDirs();
after(() => dirs.cleanup());
const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");

test("the daemon client drives tasks on different models at the same moment, each with its own answer and model", async () => {
  const stub = await stubModel([{ content: "workmate-answer" }]);
  const srv = await startServer({ workspace: dirs.workspace, config: { ...testConfig(stub.apiBase), claudeBin: path.join(FIX, "fake-claude.cjs"), engineSandbox: false, engineEffortCheck: "off" }, port: 0, scheduler: false, mcp: false, channels: false });
  try {
    const d = await connectDaemon({ url: srv.url }); // token read from the page, as for the owner's app
    const [a, b] = await Promise.all([d.createTask({ engine: "claude", model: "sonnet" }), d.createTask({ engine: "claude", model: "haiku" })]);
    const t0 = Date.now();
    const [ra, rb] = await Promise.all([d.send(a.id, "Reply with exactly PONGA1 and nothing else."), d.send(b.id, "Reply with exactly PONGB2 and nothing else.")]);
    assert.equal(ra.outcome, "completed", ra.errors.join(" | "));
    assert.equal(rb.outcome, "completed", rb.errors.join(" | "));
    assert.match(ra.text, /PONGA1/); assert.doesNotMatch(ra.text, /PONGB2/);
    assert.match(rb.text, /PONGB2/); assert.doesNotMatch(rb.text, /PONGA1/);
    assert.deepEqual([ra.models, rb.models], [["claude-sonnet-fake"], ["claude-haiku-fake"]], "each reports the model it was started with");
    assert.ok(Date.now() - t0 < 2 * 300 + 5000, "sanity bound only");
    assert.equal((await d.getTask(a.id)).engineModel?.model, "claude-sonnet-fake", "the app keeps what the engine reported");
    assert.equal(await d.removeTask(a.id), true);
    assert.equal(await d.removeTask(b.id), true);
    const w = await d.createTask({ engine: "workmate" });
    const rw = await d.send(w.id, "hello", { mode: "ask" });
    assert.equal(rw.outcome, "completed"); assert.match(rw.text, /workmate-answer/);
    await d.removeTask(w.id);
    await assert.rejects(connectDaemon({ url: srv.url, token: "0".repeat(32) }).then((x) => x.state()), /HTTP 401/, "a wrong token is refused, not ignored");
  } finally { srv.close?.(); stub.close?.(); }
});

test("events split across chunks are read whole", async () => {
  const enc = new TextEncoder();
  const body = (async function* () { yield enc.encode('data: {"type":"text","del'); yield enc.encode('ta":"hi"}\n\ndata: {"type":"done","reason":"completed"}\n\n'); })();
  const s = summarize(await readEvents({ body }));
  assert.deepEqual([s.text, s.outcome], ["hi", "completed"]);
});
