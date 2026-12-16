// The running application: one owner for live state (workspace, config, connectors,
// channels, browser, computer) and for which tools a turn gets.
import { engineUpdating } from "./engine-updates.js";
import fs from "node:fs";
import path from "node:path";
import { runTurn as agentRunTurn, mcpToTools } from "./agent.js";
import { loadConfig, saveSettings, publicSettings, parseEnvFile, envFile } from "./config.js";
import { McpManager } from "./mcp.js";
import { ChannelManager, saveChannelConfig } from "./channels.js";
import { BrowserSession, browserTools, findBrowser } from "./browser.js";
import { Computer, computerTools } from "./computer.js";
import { killShellGroups } from "./tools.js";
import { stopAllJobs } from "./jobs.js";
import { stopAllBackground } from "./background.js";
import { registerSecret } from "./redact.js";
import { registerAccountKeys } from "./accounts.js";
import { journalRecorder } from "./journal.js";
import { saveSession } from "./sessions.js";
import { approvalModeOf, autoAllows } from "./permissions.js";

export function createApp({ workspace, config = loadConfig(), chat, browser, computer } = {}) {
  // Exact values WorkMate holds, so a copy that lands in a task's history or the log is masked even in an odd format.
  registerSecret(config.apiKey);
  for (const [k, v] of Object.entries(parseEnvFile(envFile()))) if (/KEY|TOKEN|SECRET|PASSWORD/i.test(k)) registerSecret(v);
  registerAccountKeys();
  const app = {
    workspace,
    config,
    chat,
    mcp: new McpManager(),
    browser: browser || new BrowserSession(),
    computer: computer || new Computer({ isRunning: (id) => app.busy.has(id) }),
    channels: null,

    features() {
      const env = { ...parseEnvFile(envFile()), ...process.env };
      return {
        browserUse: env.WORKMATE_BROWSER_USE !== "0",
        computerUse: env.WORKMATE_COMPUTER_USE === "1" && process.platform === "darwin",
        browserFound: Boolean(findBrowser()),
        engineAutoUpdate: env.WORKMATE_ENGINE_AUTO_UPDATE !== "0", // on unless turned off (owner, 2026-12-01)
      };
    },

    extraTools() {
      const f = app.features();
      return [
        ...mcpToTools(app.mcp.connected()),
        ...(f.browserUse ? browserTools(app.browser) : []),
        ...(f.computerUse ? computerTools(app.computer) : []),
      ];
    },

    // One registry of running sessions for every surface (window, channels, automations), so the
    // same session never runs twice at once (each run saves the whole session; the last save would win).
    busy: new Set(),

    async runTurn(opts) {
      const id = opts.session.id;
      if (app.busy.has(id)) throw new Error("this task is already running; wait for it or stop it first");
      app.busy.add(id);
      if (app.mcpReady) await waitForConnectors(app.mcpReady); // only right after launch
      // Its engine being updated right now (src/engine-updates.js): wait for that, bounded by the update's own limit.
      for (let i = 0; i < 600 && engineUpdating() === (opts.session.engine || "workmate"); i++) await new Promise((r) => setTimeout(r, 1000));
      // Every run, whatever started it, leaves its journal with the task (src/journal.js).
      const journal = journalRecorder(opts.session, opts.emit, { mode: opts.mode, engine: opts.session.engine });
      // Marked while it runs (saved with the task's first save), so a run cut by a crash is found at the next start
      // (markInterruptedRuns); cleared when it ends.
      opts.session.running = { since: new Date().toISOString(), pid: process.pid, m: opts.session.messages?.length || 0, mode: opts.mode };
      try {
        // The task's permission mode answers what it covers (src/permissions.js); the rest goes to the person. Only
        // attended runs (someone can be asked) use a mode; an automation's own permission list stays the approver.
        const asked = journal.approve(opts.approve, opts.ask ? "you" : "rule");
        const approve = asked && opts.ask ? async (req) => {
          const mode = approvalModeOf(opts.session, app.config);
          if (!autoAllows(mode, req)) return asked(req);
          req.auto = mode; // the step's row says who let it run
          journal.auto(req, mode);
          return true;
        } : asked;
        const outcome = await agentRunTurn({ config: app.config, extraTools: app.extraTools(), chat: app.chat, ...opts, emit: journal.emit, approve, ask: journal.ask(opts.ask) });
        journal.end(outcome);
        // Stopped because WorkMate is quitting, not by the person: say so on the task.
        if (outcome === "aborted" && app.closing) {
          const end = opts.session.activity?.findLast((x) => x.k === "end");
          if (end) end.why = "WorkMate was quit while this ran";
          opts.session.lastError = { at: new Date().toISOString(), message: "Stopped: WorkMate was quit while this was running. The run did not finish." };
        }
        return outcome;
      } catch (err) { journal.end("error"); throw err; }
      finally {
        delete opts.session.running;
        app.busy.delete(id);
        if (!opts.session.ephemeral) { try { saveSession(opts.session); } catch { /* a run's last save failing does not hide its result */ } }
      }
    },

    /** Persist settings and apply them to the running app (an explicit change beats the environment). */
    updateSettings(changes) {
      const { channels, features, ...model } = changes;
      if (Object.keys(model).length) {
        const fresh = saveSettings(model);
        for (const [k, v] of Object.entries(model)) {
          if (v === undefined) continue;
          const s = String(v).trim();
          // A cleared value falls back to the environment or default; a set value applies now.
          app.config[k] = s === "" ? fresh[k] : (["maxTokens", "maxTurns", "subagentParallel"].includes(k) ? Number(s) : s);
        }
      }
      if (features) {
        const env = {};
        if (features.browserUse !== undefined) env.WORKMATE_BROWSER_USE = features.browserUse ? "1" : "0";
        if (features.computerUse !== undefined) env.WORKMATE_COMPUTER_USE = features.computerUse ? "1" : "0";
        if (features.engineAutoUpdate !== undefined) env.WORKMATE_ENGINE_AUTO_UPDATE = features.engineAutoUpdate ? "1" : "0";
        saveFeatureEnv(env);
        for (const [k, v] of Object.entries(env)) process.env[k] = v;
      }
      if (channels) saveChannelConfig(channels);
      return app.settings();
    },

    settings() {
      return { ...publicSettings(app.config), features: app.features(), channels: app.channels?.status() };
    },

    async start({ mcp = true, channels = true } = {}) {
      // Connectors start in the background: the window must not wait on them (after a restart of the Mac
      // a cold Python server can take longer than the desktop shell waits). A run waits for them, bounded.
      app.mcpReady = mcp ? app.mcp.startAll().catch(() => {}).finally(() => { app.mcpReady = null; }) : null;
      app.channels = new ChannelManager(app);
      if (channels) await app.channels.restart();
      return app;
    },

    async close() {
      await app.channels?.stopAll(); // chats with a running task are told first (bounded)
      app.mcp.closeAll();
      await app.browser.close();
      await killShellGroups();
      await stopAllJobs();
      stopAllBackground("quit"); // sub-agents kept working after their turn end with WorkMate (their cards say so)
    },
  };
  return app;
}

/** A run started right after launch gets the connectors' tools, unless they take longer than this to start. */
export const CONNECTOR_WAIT_MS = 30000;
async function waitForConnectors(ready) {
  let timer;
  await Promise.race([ready, new Promise((r) => { timer = setTimeout(r, CONNECTOR_WAIT_MS); })]);
  clearTimeout(timer);
}

// Feature flags live in ~/.workmate/.env next to the model settings.
function saveFeatureEnv(env) {
  fs.mkdirSync(path.dirname(envFile()), { recursive: true });
  const current = parseEnvFile(envFile());
  Object.assign(current, env);
  fs.writeFileSync(envFile(), Object.entries(current).map(([k, v]) => `${k}=${v}`).join("\n") + "\n", { mode: 0o600 });
}
