#!/usr/bin/env node
// WorkMate command line.
//   workmate serve [--workspace DIR] [--port N] [--no-mcp] [--no-channels] [--no-scheduler] [--open] [--ready-json]
//   workmate run "task" [--workspace DIR] [--mode agent|plan|ask] [--yes] [--no-mcp]
import path from "node:path";
import readline from "node:readline/promises";
import { spawn } from "node:child_process";
import { loadConfig } from "../src/config.js";
import { MODES } from "../src/agent.js";
import { createApp } from "../src/app.js";
import { createSession } from "../src/sessions.js";
import { startServer } from "../src/server.js";
import { logEvent } from "../src/log.js";

function parseArgs(argv) {
  const out = { _: [] };
  const flags = { "--no-mcp": ["mcp", false], "--no-channels": ["channels", false], "--no-scheduler": ["scheduler", false], "--yes": ["yes", true], "-y": ["yes", true], "--open": ["open", true], "--ready-json": ["readyJson", true] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (flags[a]) out[flags[a][0]] = flags[a][1];
    else if (a.startsWith("--")) out[a.slice(2)] = argv[++i];
    else out._.push(a);
  }
  return out;
}

const USAGE = `usage:
  workmate serve [--workspace DIR] [--port N] [--no-mcp] [--no-channels] [--no-scheduler] [--open] [--ready-json]
  workmate run "task" [--workspace DIR] [--mode agent|plan|ask] [--yes] [--no-mcp]

environment: OPENROUTER_API_KEY (or WORKMATE_API_KEY), WORKMATE_MODEL, WORKMATE_API_BASE,
             WORKMATE_MAX_TOKENS, WORKMATE_MAX_TURNS; also read from ~/.workmate/.env`;

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if ([cmd, ...rest].some((x) => x === "--help" || x === "-h")) return console.log(USAGE); // asking for help never starts anything
  const args = parseArgs(rest);
  const workspace = path.resolve(args.workspace || process.cwd());
  const config = loadConfig(args.model ? { WORKMATE_MODEL: args.model } : {});

  if (cmd === "serve") {
    // A crash leaves a line in the log before the desktop shell restarts the daemon.
    process.on("unhandledRejection", (err) => logEvent("warn", "unhandled_rejection", { message: String(err?.stack || err).slice(0, 1500) }));
    process.on("uncaughtException", (err) => { logEvent("error", "daemon_crash", { message: String(err?.stack || err).slice(0, 1500) }); process.exit(1); });
    const srv = await startServer({ workspace, config, port: Number(args.port ?? 4317), mcp: args.mcp !== false, channels: args.channels !== false, scheduler: args.scheduler !== false });
    if (args.readyJson) {
      // Machine-readable handshake for the desktop shell, which owns this process.
      process.stdout.write(JSON.stringify({ ready: true, url: srv.url, port: srv.port, token: srv.token }) + "\n");
    } else {
      console.log(`WorkMate is running at ${srv.url}`);
      console.log(`workspace: ${workspace}\nmodel: ${config.model}${config.apiKey ? "" : "\nwarning: no API key set (OPENROUTER_API_KEY, or Settings in the app)"}`);
      if (args.scheduler === false) console.log("scheduler: off (no automations, morning brief or engine updates)");
    }
    if (args.open) spawn("open", [srv.url], { stdio: "ignore", detached: true }).unref();
    let stopping = false;
    const stop = async () => { if (stopping) return; stopping = true; await srv.close(); process.exit(0); };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    // The desktop shell closes our stdin when it exits; do not outlive it.
    if (args.readyJson) { process.stdin.resume(); process.stdin.on("end", stop); }
    return;
  }

  if (cmd === "run") {
    const text = args._.join(" ").trim();
    if (!text) { console.error(USAGE); process.exit(2); }
    const mode = args.mode || "agent";
    if (!MODES.includes(mode)) { console.error(`unknown mode: ${mode}`); process.exit(2); }
    const app = createApp({ workspace, config });
    await app.start({ mcp: args.mcp !== false, channels: false });
    for (const s of app.mcp.status()) if (s.error) console.error(`mcp ${s.name}: ${s.error}`);
    const session = createSession(workspace);
    const ac = new AbortController();
    process.on("SIGINT", () => ac.abort());
    const rl = process.stdin.isTTY ? readline.createInterface({ input: process.stdin, output: process.stderr }) : null;
    const approve = args.yes ? async () => true
      : rl ? async ({ name, args: a }) => {
        const r = await rl.question(`\n? allow ${name} ${JSON.stringify(a).slice(0, 300)} [y/N/a(lways)] `);
        return /^a/i.test(r) ? "always" : /^y/i.test(r);
      }
      : undefined; // not interactive and no --yes: gated tools are refused
    const ask = rl ? async ({ question, options }) => rl.question(`\n? ${question}${options.length ? ` (${options.join(" / ")})` : ""} `) : undefined;
    const emit = (e) => {
      if (e.type === "text") process.stdout.write(e.delta);
      else if (e.type === "tool_call") process.stderr.write(`\n→ ${e.name} ${JSON.stringify(e.args).slice(0, 200)}\n`);
      else if (e.type === "tool_result") process.stderr.write(`${e.ok ? "✓" : "✗"} ${e.output.split("\n")[0].slice(0, 200)}\n`);
      else if (e.type === "present_files") process.stderr.write(`\n📎 ${e.paths.join(", ")}\n`);
      else if (e.type === "subagent") process.stderr.write(`  ↳ sub-agent ${e.index + 1}: ${e.description} (${e.status})\n`);
      else if (e.type === "error") process.stderr.write(`\nerror: ${e.message}\n`);
    };
    const outcome = await app.runTurn({ session, text, mode, emit, approve, ask, signal: ac.signal });
    process.stdout.write("\n");
    rl?.close();
    await app.close();
    process.exit(outcome === "completed" ? 0 : 1);
  }

  console.error(USAGE);
  process.exit(cmd ? 2 : 0);
}

main().catch((err) => { console.error(err.message); process.exit(1); });
