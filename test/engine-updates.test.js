// Engine updates (src/engine-updates.js): how each install is updated, what is behind, and that an update runs only
// when no task uses the engine. Fake engines are small scripts that print a version kept in a file; a fake "brew"
// is the injected runner, so nothing is downloaded.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tempDirs } from "./helpers.js";
import { howToUpdate, checkEngineUpdates, updateEngine, autoUpdateEngines, defaultsChanged } from "../src/engine-updates.js";
const noCat = async () => null; // no catalog probe in these tests

const dirs = tempDirs();
after(() => dirs.cleanup());

/** A fake engine program at root/<rel> that prints the version in its .version file; a symlink to it at root/bin/<name>. */
function fakeEngine(rel, name, version) {
  const real = path.join(dirs.home, "fake", rel);
  fs.mkdirSync(path.dirname(real), { recursive: true });
  fs.writeFileSync(`${real}.version`, version);
  fs.writeFileSync(real, `#!/bin/sh\ncat "${real}.version"\n`, { mode: 0o755 });
  const link = path.join(dirs.home, "fake", "bin", name);
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.rmSync(link, { force: true });
  fs.symlinkSync(real, link);
  return { link, setVersion: (v) => fs.writeFileSync(`${real}.version`, v) };
}
const fresh = () => fs.rmSync(path.join(dirs.home, "engine-updates.json"), { force: true });

test("the way to update follows where the program really lives", () => {
  const cask = fakeEngine("Caskroom/claude-code/2.1.0/claude", "claude", "2.1.0 (Claude Code)");
  const formula = fakeEngine("Cellar/opencode/2.0.20/bin/opencode", "opencode", "2.0.20");
  const npm = fakeEngine("lib/node_modules/@openai/codex/bin/codex", "codex", "codex-cli 0.1.0");
  const copilot = fakeEngine("Caskroom/copilot-cli/1.0.24/copilot", "copilot", "1.0.114");
  const loose = fakeEngine("somewhere/agy", "agy", "1.5.20");
  assert.deepEqual(howToUpdate("claude", cask.link), { via: "brew", brewCask: "claude-code" });
  assert.deepEqual(howToUpdate("opencode", formula.link), { via: "brew", brewFormula: "opencode" });
  assert.deepEqual(howToUpdate("codex", npm.link), { via: "npm", npmPackage: "@openai/codex" });
  // Copilot's own updater decides what runs (it was at 1.0.114 while its cask said 1.0.24); Homebrew still names the newest.
  assert.deepEqual(howToUpdate("copilot", copilot.link), { via: "self", args: ["update"], brewCask: "copilot-cli" });
  assert.equal(howToUpdate("antigravity", loose.link).via, "self");
  assert.equal(howToUpdate("claude", loose.link).via, "none", "an unknown install is never guessed at");
  assert.equal(howToUpdate("workbuddy", "/x").via, "app");
});

test("a check compares what the engine reports with what Homebrew offers, and an update runs brew upgrade on that cask", async () => {
  fresh();
  const claude = fakeEngine("Caskroom/claude-code/2.1.325/claude", "claude", "2.1.325 (Claude Code)");
  const config = { claudeBin: claude.link };
  const calls = [];
  const run = async (cmd, args) => {
    calls.push([path.basename(cmd), ...args]);
    if (args[0] === "info") return { ok: true, out: JSON.stringify({ casks: [{ token: "claude-code", version: "2.1.330" }], formulae: [] }), err: "" };
    if (args[0] === "upgrade") { claude.setVersion("2.1.330 (Claude Code)"); return { ok: true, out: "upgraded", err: "" }; }
    return { ok: true, out: "", err: "" };
  };
  const engines = [{ id: "claude", label: "Claude Code", available: true, version: "2.1.325 (Claude Code)" }];
  const rec = await checkEngineUpdates(config, { run, engines, brew: "/fake/brew", force: true });
  assert.equal(rec.engines.claude.installed, "2.1.325");
  assert.equal(rec.engines.claude.latest, "2.1.330");
  assert.equal(rec.engines.claude.behind, true);
  assert.deepEqual(calls.map((c) => c[1]), ["update", "info"], "Homebrew's index is refreshed before it is asked");

  // In use: nothing runs.
  calls.length = 0;
  const busy = await updateEngine("claude", config, { catalog: noCat, run, brew: "/fake/brew", inUse: (id) => id === "claude" });
  assert.equal(busy.ok, false); assert.equal(busy.busy, true); assert.equal(calls.length, 0);

  const u = await updateEngine("claude", config, { catalog: noCat, run, brew: "/fake/brew" });
  assert.deepEqual(calls[0], ["brew", "upgrade", "--cask", "--greedy", "claude-code"]);
  assert.equal(u.ok, true); assert.equal(u.changed, true);
  assert.equal(u.before, "2.1.325"); assert.equal(u.after, "2.1.330");
  const logged = JSON.parse(fs.readFileSync(path.join(dirs.home, "engine-updates.json"), "utf8"));
  assert.equal(logged.engines.claude.behind, false, "the record is current after the update");
});

test("a failed update says why and changes nothing", async () => {
  fresh();
  const oc = fakeEngine("Cellar/opencode/2.0.20/bin/opencode", "opencode", "opencode v2.0.20");
  const run = async (cmd, args) => (args[0] === "upgrade" ? { ok: false, out: "", err: "Error: opencode: download failed (HTTP 503)", code: 1 } : { ok: true, out: "", err: "" });
  const u = await updateEngine("opencode", { catalog: noCat, opencodeBin: oc.link }, { run, brew: "/fake/brew" });
  assert.equal(u.ok, false); assert.equal(u.changed, false);
  assert.match(u.message, /failed: .*HTTP 503/);
});

test("the daily pass updates what is behind and idle, leaves a busy one, and runs Antigravity's updater once a day", async () => {
  fresh();
  const claude = fakeEngine("Caskroom/claude-code/2.1.325/claude", "claude", "2.1.325");
  const codex = fakeEngine("Caskroom/codex/0.171.0/bin/codex", "codex", "codex-cli 0.171.0");
  const agy = fakeEngine("local/agy", "agy", "1.5.20");
  const config = { claudeBin: claude.link, codexBin: codex.link, antigravityBin: agy.link };
  const ran = [];
  const run = async (cmd, args) => {
    ran.push([path.basename(cmd), ...args].join(" "));
    if (args[0] === "info") return { ok: true, out: JSON.stringify({ casks: [{ token: "claude-code", version: "2.1.330" }, { token: "codex", version: "0.172.0" }], formulae: [] }), err: "" };
    if (args.join(" ") === "upgrade --cask --greedy claude-code") claude.setVersion("2.1.330");
    if (args.join(" ") === "update" && cmd.endsWith("agy")) agy.setVersion("1.5.21");
    return { ok: true, out: "", err: "" };
  };
  const engines = [
    { id: "claude", label: "Claude Code", available: true, version: "2.1.325" },
    { id: "codex", label: "Codex", available: true, version: "codex-cli 0.171.0" },
    { id: "antigravity", label: "Antigravity", available: true, version: "1.5.20" },
  ];
  const now = Date.now();
  const { done, waiting } = await autoUpdateEngines(config, { catalog: noCat, run, engines, brew: "/fake/brew", now, inUse: (id) => id === "codex" });
  assert.deepEqual(waiting, ["codex"], "a busy engine is reported, to be tried again");
  assert.deepEqual(done.map((d) => [d.engine, d.after]).sort(), [["antigravity", "1.5.21"], ["claude", "2.1.330"]]);
  assert.ok(!ran.some((r) => r.includes("upgrade --cask --greedy codex")), "codex was in use");
  ran.length = 0;
  await autoUpdateEngines(config, { catalog: noCat, run, engines, brew: "/fake/brew", now: now + 3600000, inUse: () => false });
  assert.ok(!ran.some((r) => r.startsWith("agy")), "Antigravity's updater runs at most once a day");
  assert.ok(ran.includes("brew upgrade --cask --greedy codex"), "the engine that was busy is updated on the next pass");
});

test("an update that changes the engine's default effort or model is said in its message (Antigravity 1.5.21, 2026-12-01)", async () => {
  fresh();
  assert.equal(defaultsChanged({ defaultEffort: "medium", defaultModel: "m" }, { defaultEffort: "medium", defaultModel: "m" }), "");
  assert.equal(defaultsChanged(null, { defaultEffort: "high" }), "", "unknown before: says nothing rather than guess");
  const agy = fakeEngine("local/agy2", "agy", "1.5.20");
  const cats = [{ defaultEffort: "medium", defaultModel: "gemini-4-hydrogen" }, { defaultEffort: "high", defaultModel: "gemini-4-hydrogen" }];
  const calls = [];
  const catalog = async (id, _c, fresh) => { calls.push(fresh); return cats[fresh ? 1 : 0]; };
  const run = async () => { agy.setVersion("1.5.21"); return { ok: true, out: "", err: "" }; };
  const u = await updateEngine("antigravity", { antigravityBin: agy.link }, { run, catalog });
  assert.equal(u.defaultsChanged, true);
  assert.match(u.message, /updated 1\.5\.20 → 1\.5\.21\. It now defaults to a different reasoning effort medium → high/);
  assert.deepEqual(calls, [false, true], "read before (cached) and after (fresh)");
});
