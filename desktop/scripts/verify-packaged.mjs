// Verify the built WorkMate.app itself, not the sources: its daemon answers the routes
// the UI uses, and the full app starts, loads the page with its bridge, and exits cleanly.
// Everything runs against temporary folders (Electron ignores $HOME, so --user-data-dir).
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DESKTOP = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const APP = process.env.WORKMATE_APP_OUT ? path.resolve(process.env.WORKMATE_APP_OUT) : path.join(DESKTOP, "dist/WorkMate.app");
const EXE = path.join(APP, "Contents/MacOS/Electron");
const DAEMON = path.join(APP, "Contents/Resources/app/workmate/bin/workmate.js");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "workmate-verify-"));
const env = { ...process.env, WORKMATE_HOME: path.join(tmp, "home"), WORKMATE_DESKTOP_WORKSPACE: path.join(tmp, "ws") };
fs.mkdirSync(env.WORKMATE_DESKTOP_WORKSPACE, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? "ok  " : "FAIL"} ${what}`); if (!ok) failed++; };

function run(args, extraEnv, onLine, ms = 60000) {
  return new Promise((resolve) => {
    const p = spawn(EXE, args, { env: { ...env, ...extraEnv }, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    const t = setTimeout(() => { p.kill("SIGKILL"); resolve({ code: "timeout", out }); }, ms);
    p.stdout.on("data", (d) => { out += d; for (const l of String(d).split("\n")) if (l) onLine?.(l, p); });
    p.stderr.on("data", (d) => { out += d; });
    p.on("exit", (code) => { clearTimeout(t); resolve({ code, out }); });
  });
}

try {
  check(fs.existsSync(EXE) && fs.existsSync(DAEMON), "app bundle contains the shell and the daemon");
  // 1. The bundled daemon, run by the bundled runtime.
  let routes = null;
  await run([DAEMON, "serve", "--port", "0", "--ready-json", "--workspace", env.WORKMATE_DESKTOP_WORKSPACE, "--no-channels"], { ELECTRON_RUN_AS_NODE: "1" }, async (line, p) => {
    if (!line.startsWith("{")) return;
    const { url, token } = JSON.parse(line);
    const h = { "x-workmate-token": token, "content-type": "application/json" };
    const get = async (r, init) => (await fetch(new URL(r, url), { headers: h, ...init })).status;
    routes = {
      page: (await fetch(url)).status,
      state: await get("/api/state"),
      settings: await get("/api/settings"),
      session: await get("/api/sessions", { method: "POST" }),
      automations: await get("/api/automations"),
      memory: await get("/api/memory?scope=project"),
      skill: await get("/api/skills/deep-research/disable", { method: "POST" }),
      noToken: (await fetch(new URL("/api/state", url))).status,
    };
    p.stdin.end(); // the daemon exits when the shell's pipe closes
  });
  check(routes && Object.entries(routes).every(([k, v]) => (k === "noToken" ? v === 401 : v === 200)), `daemon routes ${JSON.stringify(routes)}`);
  // 2. The whole app in smoke mode.
  const smoke = await run([`--user-data-dir=${path.join(tmp, "ud")}`], { WORKMATE_DESKTOP_SMOKE: "1" });
  const line = smoke.out.split("\n").find((l) => l.startsWith("SMOKE"));
  const info = line?.startsWith("SMOKE {") ? JSON.parse(line.slice(6)) : null;
  check(smoke.code === 0 && info?.title === "WorkMate" && info.bridge === "object" && info.skills >= 4, `app window loads with bridge: ${line || smoke.out.slice(-400)}`);
  check(fs.existsSync(path.join(tmp, "ud")), "Electron user data went to the temporary --user-data-dir");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(failed ? `${failed} check(s) failed` : "packaged app verified");
process.exit(failed ? 1 : 0);
