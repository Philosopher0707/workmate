// The running application: one owner for live state (workspace, config, connectors,
// channels, browser, computer) and for which tools a turn gets.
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
import { registerSecret } from "./redact.js";
import { registerAccountKeys } from "./accounts.js";
import { journalRecorder } from "./journal.js";
import { saveSession } from "./sessions.js";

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
    computer: computer || new Computer(),
    channels: null,

    features() {
      const env = { ...parseEnvFile(envFile()), ...process.env };
      return {
        browserUse: env.WORKMATE_BROWSER_USE !== "0",
        computerUse: env.WORKMATE_COMPUTER_USE === "1" && process.platform === "darwin",
        browserFound: Boolean(findBrowser()),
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
      // Every run, whatever started it, leaves its journal with the task (src/journal.js).
      const journal = journalRecorder(opts.session, opts.emit, { mode: opts.mode, engine: opts.session.engine });
      try {
        const outcome = await agentRunTurn({ config: app.config, extraTools: app.extraTools(), chat: app.chat, ...opts, emit: journal.emit, approve: journal.approve(opts.approve, opts.ask ? "you" : "rule"), ask: journal.ask(opts.ask) });
        journal.end(outcome);
        return outcome;
      } catch (err) { journal.end("error"); throw err; }
      finally {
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
      if (mcp) await app.mcp.startAll();
      app.channels = new ChannelManager(app);
      if (channels) await app.channels.restart();
      return app;
    },

    async close() {
      app.channels?.stopAll();
      app.mcp.closeAll();
      await app.browser.close();
      await killShellGroups();
      await stopAllJobs();
    },
  };
  return app;
}

// Feature flags live in ~/.workmate/.env next to the model settings.
function saveFeatureEnv(env) {
  fs.mkdirSync(path.dirname(envFile()), { recursive: true });
  const current = parseEnvFile(envFile());
  Object.assign(current, env);
  fs.writeFileSync(envFile(), Object.entries(current).map(([k, v]) => `${k}=${v}`).join("\n") + "\n", { mode: 0o600 });
}
