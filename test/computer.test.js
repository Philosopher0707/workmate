// Computer use (src/computer.js) without touching the real screen: a fake runner stands in for the Swift helper,
// screencapture and sips. One test compiles the real helper source when swiftc is present.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Computer, computerTools, parseCombo, helperErrorText, captureErrorText, HELPER_SOURCE, SCREEN_DENIED, INPUT_DENIED, SCREEN_LOCKED } from "../src/computer.js";
import { ToolError } from "../src/tools.js";

const OK = { screen: true, input: true, locked: false, asleep: false, w: 1710, h: 1112 };

/** A runner that records calls; status and helper results can be changed per test. */
function fakeRunner({ status = OK, helperDelay = 0, imageSize = { w: 1366, h: 888 } } = {}) {
  const r = {
    calls: [], status, active: 0, maxActive: 0,
    async resetGrant(service, bundle) { r.calls.push(["reset", service, bundle]); },
    async helper(args) {
      r.calls.push(args.map(String));
      if (args[0] === "status" || args[0] === "request") return JSON.stringify(r.status);
      r.active++; r.maxActive = Math.max(r.maxActive, r.active);
      await new Promise((res) => setTimeout(res, helperDelay));
      r.active--;
      return "";
    },
    async capture(file) { r.calls.push(["capture"]); fs.writeFileSync(file, Buffer.from([0xff, 0xd8, 0xff, 0xd9])); },
    async resize() { return imageSize; },
  };
  return r;
}
const comp = (runner, extra = {}) => new Computer({ runner, platform: "darwin", settleMs: 0, ...extra });
const ctx = (id, title = id) => ({ session: { id, title } });

test("a refused Screen Recording permission is named, with the fix (the owner's logs only ever said 'Error: 1')", async () => {
  const r = fakeRunner({ status: { ...OK, screen: false } });
  await assert.rejects(comp(r).screenshot({}, ctx("a")), (e) => e instanceof ToolError && e.message === SCREEN_DENIED);
  assert.ok(!r.calls.some((c) => c[0] === "capture"), "no capture is attempted without permission");
  assert.match(SCREEN_DENIED, /Screen & System Audio Recording/);
  assert.match(SCREEN_DENIED, /older build of the app/, "the stale-grant case (shown as allowed, refused anyway) is explained");
  // The exit code screencapture gives when refused is turned into the same words, never a bare number.
  assert.equal(captureErrorText(Object.assign(new Error("Command failed"), { code: 1, stderr: "" })), SCREEN_DENIED);
  assert.equal(captureErrorText({ code: 1, stderr: "could not create image from display" }), SCREEN_DENIED);
  assert.doesNotMatch(captureErrorText({ code: 2, stderr: "" }), /^\d+$/);
});

test("missing Accessibility and a locked screen are reported as such", async () => {
  assert.equal(helperErrorText({ code: 3, stderr: "input-denied\n" }), INPUT_DENIED);
  assert.equal(helperErrorText({ code: 4, stderr: "locked\n" }), SCREEN_LOCKED);
  assert.match(helperErrorText({ code: 1, stderr: "dyld: Library load denied by system policy" }), /code-signing/);
  assert.match(helperErrorText({ code: 9 }), /input helper failed \(9\)/);
  const locked = fakeRunner({ status: { ...OK, locked: true } });
  await assert.rejects(comp(locked).screenshot({}, ctx("a")), (e) => e.message === SCREEN_LOCKED);
  const s = await comp(fakeRunner({ status: { ...OK, input: false } })).status();
  assert.deepEqual(s.problems, [INPUT_DENIED]);
});

test("key names are parsed into key codes and modifiers before anything is pressed", () => {
  assert.deepEqual(parseCombo("cmd+shift+t"), { code: 17, mods: 3 });
  assert.deepEqual(parseCombo("Return"), { code: 36, mods: 0 });
  assert.deepEqual(parseCombo("enter"), { code: 36, mods: 0 });
  assert.deepEqual(parseCombo("cmd+plus"), { code: 24, mods: 1 });
  assert.deepEqual(parseCombo("cmd++"), { code: 24, mods: 1 });
  assert.deepEqual(parseCombo("cmd+-"), { code: 27, mods: 1 });
  assert.deepEqual(parseCombo("cmd+,"), { code: 43, mods: 1 });
  assert.deepEqual(parseCombo("ctrl+option+F5"), { code: 96, mods: 12 });
  assert.deepEqual(parseCombo("page_up"), { code: 116, mods: 0 });
  assert.deepEqual(parseCombo("ArrowDown"), { code: 125, mods: 0 });
  assert.throws(() => parseCombo("cmd+hyper"), /unknown key "hyper"/);
  assert.throws(() => parseCombo("cmd+shift"), /only modifiers/);
  assert.throws(() => parseCombo("a+b"), /more than one/);
  assert.throws(() => parseCombo(""), /no key/);
});

test("coordinates map from the screenshot to screen points and stay on the screen", async () => {
  const r = fakeRunner({ status: { ...OK, w: 1710, h: 1112 }, imageSize: { w: 1366, h: 888 } });
  const c = comp(r);
  await assert.rejects(c.click({ x: 10, y: 10 }, ctx("a")), /take a computer_screenshot first/);
  await c.screenshot({}, ctx("a"));
  assert.deepEqual(c.point(683, 444), [855, 556]);
  assert.deepEqual(c.point(1366, 888), [1709, 1111], "the far edge is clamped inside the screen");
  assert.throws(() => c.point(1367, 10), /outside the 1366x888 screenshot/);
  assert.throws(() => c.point(Number.NaN, 1), /must be numbers/);
});

test("an action returns a fresh screenshot unless asked not to, and sends the helper key codes", async () => {
  const r = fakeRunner();
  const c = comp(r);
  await c.screenshot({}, ctx("a"));
  const out = await c.click({ x: 100, y: 50, count: 2, modifiers: "cmd" }, ctx("a"));
  assert.match(out.text, /double-clicked left at \(100, 50\) holding cmd\. Screenshot after the action/);
  assert.equal(out.images.length, 1);
  assert.ok(out.images[0].startsWith("data:image/jpeg;base64,"));
  const quiet = await c.key({ combo: "cmd+s", screenshot: false }, ctx("a"));
  assert.equal(typeof quiet, "string");
  assert.deepEqual(r.calls.find((x) => x[0] === "key"), ["key", "1", "1"]);
  await c.scroll({ amount: -5, x: 10, y: 20, screenshot: false }, ctx("a"));
  assert.deepEqual(r.calls.find((x) => x[0] === "scroll"), ["scroll", "-5", "13", "25", "v"]);
  await c.scroll({ amount: 3, direction: "horizontal", screenshot: false }, ctx("a"));
  assert.deepEqual(r.calls.filter((x) => x[0] === "scroll")[1], ["scroll", "3", "-1", "-1", "h"]);
  await assert.rejects(c.key({ combo: "cmd+nope" }, ctx("a")), /unknown key/);
  await assert.rejects(c.type({ text: "x".repeat(5000) }, ctx("a")), /at most 4000/);
  // A failed confirming screenshot does not turn a done action into a failure.
  r.status = { ...OK, locked: true };
  const after = await c.type({ text: "hi" }, ctx("a"));
  assert.match(after, /typed 2 characters\. \(The screenshot after it failed: .*locked/);
});

test("one task holds the screen while it runs; actions never overlap", async () => {
  const running = new Set(["a"]);
  let t = 1000;
  const r = fakeRunner({ helperDelay: 20 });
  const c = comp(r, { isRunning: (id) => running.has(id), now: () => t, leaseMs: 60000 });
  await c.screenshot({}, ctx("a", "Book a table"));
  await assert.rejects(c.screenshot({}, ctx("b")), /another task \("Book a table"\) is using the screen/);
  running.delete("a"); // task a finished: b may take over at once
  await c.screenshot({}, ctx("b"));
  running.add("b"); t += 61000; // b's lease ran out: a may take over even while b runs
  await c.screenshot({}, ctx("a"));
  // Actions of one task sent at once run one after another.
  await Promise.all([1, 2, 3].map((i) => c.move({ x: i, y: i, screenshot: false }, ctx("a"))));
  assert.equal(r.maxActive, 1);
});

test("the tools declare the control effect (always asked) and pass the run's context through", async () => {
  const seen = [];
  const fake = new Proxy({}, { get: (_, m) => (args, c) => { seen.push([m, args, c]); return "ok"; } });
  const tools = computerTools(fake);
  assert.deepEqual(tools.map((x) => x.name), ["computer_screenshot", "computer_click", "computer_move", "computer_drag", "computer_type", "computer_key", "computer_scroll"]);
  for (const x of tools) assert.equal(x.effect, "control");
  await tools[1].run({ x: 1, y: 2 }, { session: { id: "s" } });
  assert.deepEqual(seen[0], ["click", { x: 1, y: 2 }, { session: { id: "s" } }]);
});

test("off macOS the tools refuse clearly", async () => {
  const c = new Computer({ runner: fakeRunner(), platform: "linux" });
  await assert.rejects(c.screenshot({}, ctx("a")), /only available on macOS/);
  assert.equal((await c.status()).available, false);
});

let swiftc = false;
try { execFileSync("which", ["swiftc"], { stdio: "ignore" }); swiftc = process.platform === "darwin"; } catch { /* none */ }
test("the Swift helper source compiles and answers status", { skip: swiftc ? false : "no swiftc", timeout: 240000 }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wm-helper-"));
  try {
    fs.writeFileSync(path.join(dir, "h.swift"), HELPER_SOURCE);
    execFileSync("swiftc", ["-O", "-o", path.join(dir, "h"), path.join(dir, "h.swift")], { stdio: "pipe", timeout: 240000 });
    const s = JSON.parse(execFileSync(path.join(dir, "h"), ["status"], { encoding: "utf8" }));
    for (const k of ["screen", "input", "locked", "asleep"]) assert.equal(typeof s[k], "boolean", k);
    assert.ok(s.w > 0 && s.h > 0);
    assert.throws(() => execFileSync(path.join(dir, "h"), ["key"], { stdio: "pipe" }), "a missing key code fails instead of pressing something");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Settings reads what macOS allows through GET /api/computer; a helper failure is an answer, not a 500", async () => {
  const { tempDirs, testConfig } = await import("./helpers.js");
  const { createApp } = await import("../src/app.js");
  const { startServer } = await import("../src/server.js");
  const dirs = tempDirs();
  const r = fakeRunner({ status: { ...OK, screen: false } });
  const app = createApp({ workspace: dirs.workspace, config: testConfig("http://127.0.0.1:9"), browser: { close: async () => {} }, computer: comp(r) });
  const srv = await startServer({ workspace: dirs.workspace, config: app.config, app, port: 0, scheduler: false, mcp: false, channels: false });
  const call = async (p, init = {}) => (await fetch(new URL(p, srv.url), { ...init, headers: { "content-type": "application/json", "x-workmate-token": srv.token } })).json();
  try {
    const got = await call("/api/computer");
    assert.equal(got.screen, false);
    assert.deepEqual(got.problems, [SCREEN_DENIED]);
    await call("/api/computer/request", { method: "POST", body: "{}" });
    assert.ok(r.calls.some((c) => c[0] === "request"), "the button asks macOS for its prompts");
    r.helper = async () => { throw new ToolError(INPUT_DENIED); };
    assert.deepEqual(await call("/api/computer"), { available: false, reason: INPUT_DENIED });
  } finally {
    await srv.close?.();
    dirs.cleanup();
  }
});

test("asking for permission first clears a refused grant (an older build's, kept by switching it off and on), and only that one", async () => {
  const r = fakeRunner({ status: { ...OK, screen: false } });
  await comp(r, { bundleId: "dev.workmate.desktop" }).status({ request: true });
  assert.deepEqual(r.calls.filter((c) => c[0] === "reset"), [["reset", "ScreenCapture", "dev.workmate.desktop"]]);
  assert.ok(r.calls.findIndex((c) => c[0] === "reset") < r.calls.findIndex((c) => c[0] === "request"), "cleared before macOS is asked");
  const fine = fakeRunner();
  await comp(fine, { bundleId: "dev.workmate.desktop" }).status({ request: true });
  assert.ok(!fine.calls.some((c) => c[0] === "reset"), "a working grant is never cleared");
  const plain = fakeRunner({ status: { ...OK, screen: false } });
  await comp(plain, { bundleId: "dev.workmate.desktop" }).status();
  assert.ok(!plain.calls.some((c) => c[0] === "reset"), "reading the status changes nothing");
  assert.match(SCREEN_DENIED, /switching it off and on does not help/);
});

test("one 'always allow' covers every computer tool in the task; Auto-approve asks for none of them", { skip: process.platform === "darwin" ? false : "computer tools are offered on macOS only" }, async () => {
  const { tempDirs, stubModel, testConfig } = await import("./helpers.js");
  const { createApp } = await import("../src/app.js");
  const { createSession, getSession, updateSessionMeta } = await import("../src/sessions.js");
  const dirs = tempDirs();
  process.env.WORKMATE_COMPUTER_USE = "1";
  const fake = { screenshot: async () => "shot", click: async () => "clicked", type: async () => "typed", key: async () => "pressed" };
  const script = (body, n) => [
    { toolCalls: [{ name: "computer_screenshot", args: {} }] },
    { toolCalls: [{ name: "computer_click", args: { x: 1, y: 2 } }] },
    { toolCalls: [{ name: "computer_type", args: { text: "hi" } }] },
    { content: "done" },
  ][Math.min(n, 3)];
  const go = async (mode, answer) => {
    const stub = await stubModel(script);
    try {
      const app = createApp({ workspace: dirs.workspace, config: testConfig(stub.apiBase), browser: { close: async () => {} }, computer: fake });
      const s = createSession(dirs.workspace);
      if (mode) updateSessionMeta(s.id, { approvalMode: mode });
      const asked = [];
      const events = [];
      await app.runTurn({ session: getSession(s.id), text: "go", mode: "agent", emit: (e) => events.push(e), approve: async (req) => { asked.push([req.name, req.key]); return answer; }, ask: async () => "" });
      return { asked, gates: events.filter((e) => e.type === "tool_result").map((e) => [e.name, e.ok, e.gate]), session: getSession(s.id) };
    } finally { await stub.close(); }
  };
  try {
    const always = await go(null, "always");
    assert.deepEqual(always.asked, [["computer_screenshot", "computer"]], "asked once, for computer use as a whole");
    assert.deepEqual(always.gates.map((g) => g[2]), ["you", "always", "always"]);
    assert.deepEqual(always.session.allowedTools, ["computer"]);
    const auto = await go("auto", false);
    assert.deepEqual(auto.asked, [], "Allow everything in this task: nothing asked");
    assert.deepEqual(auto.gates, [["computer_screenshot", true, "auto"], ["computer_click", true, "auto"], ["computer_type", true, "auto"]]);
    const edit = await go("auto_edit", true);
    assert.equal(edit.asked.length, 3, "Auto-edit still asks for each computer action");
  } finally {
    delete process.env.WORKMATE_COMPUTER_USE;
    dirs.cleanup();
  }
});
