// WorkMate desktop shell. Like WorkBuddy, the window is a thin client: the agent runs in
// a separate daemon process (bin/workmate.js serve) that this shell starts, supervises and
// stops. The page talks to the daemon over local HTTP; the preload bridge only adds a
// few shell actions (pick a folder, notify).
const { app, BrowserWindow, Menu, Tray, dialog, ipcMain, nativeImage, Notification, shell } = require("electron");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { makeIcon } = require("./icon.cjs");

const RESTART_LIMIT = 3; // daemon restarts allowed per minute before giving up
const READY_TIMEOUT_MS = 60000; // a cold start right after a restart of the Mac is slow (2026-12-01: over 30 s)
const SMOKE = process.env.WORKMATE_DESKTOP_SMOKE === "1";

const daemonEntry = [path.join(__dirname, "workmate", "bin", "workmate.js"), path.join(__dirname, "..", "bin", "workmate.js")].find((p) => fs.existsSync(p));
const prefsFile = () => path.join(app.getPath("userData"), "desktop.json");
const readPrefs = () => { try { return JSON.parse(fs.readFileSync(prefsFile(), "utf8")); } catch { return {}; } };
const writePrefs = (p) => { fs.mkdirSync(path.dirname(prefsFile()), { recursive: true }); fs.writeFileSync(prefsFile(), JSON.stringify(p, null, 1)); };

let win = null;
let tray = null;
let daemon = null; // { proc, url, origin }
let quitting = false;
let restarts = [];

function workspace() {
  const ws = process.env.WORKMATE_DESKTOP_WORKSPACE || readPrefs().workspace || path.join(os.homedir(), "WorkMate");
  fs.mkdirSync(ws, { recursive: true });
  return ws;
}

function startDaemon() {
  return new Promise((resolve, reject) => {
    if (!daemonEntry) return reject(new Error("WorkMate daemon not found next to the desktop shell"));
    // Run the daemon with Electron's own Node, so the app needs no separate Node install.
    const proc = spawn(process.execPath, [daemonEntry, "serve", "--port", "0", "--ready-json", "--workspace", workspace()], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "", err = "";
    const timer = setTimeout(() => { proc.kill(); reject(new Error(`daemon did not start in ${READY_TIMEOUT_MS / 1000}s\n${err.slice(-800)}`)); }, READY_TIMEOUT_MS);
    proc.stderr.on("data", (d) => { err = (err + d).slice(-8000); });
    proc.stdout.on("data", (d) => {
      out += d;
      const line = out.split("\n").find((l) => l.startsWith("{"));
      if (!line || daemon?.proc === proc) return;
      try {
        const info = JSON.parse(line);
        if (!info.ready) return;
        clearTimeout(timer);
        daemon = { proc, url: info.url, origin: new URL(info.url).origin };
        resolve(daemon);
      } catch { /* wait for a full line */ }
    });
    proc.on("exit", (code, signal) => {
      clearTimeout(timer);
      if (daemon?.proc !== proc) return reject(new Error(`daemon exited before it was ready (${code ?? signal})\n${err.slice(-800)}`));
      daemon = null;
      if (!quitting) onDaemonCrash(code ?? signal, err);
    });
  });
}

async function onDaemonCrash(code, err) {
  const now = Date.now();
  restarts = restarts.filter((t) => now - t < 60000);
  if (restarts.length >= RESTART_LIMIT) {
    dialog.showErrorBox("WorkMate stopped", `The WorkMate agent stopped repeatedly (last exit: ${code}).\n\n${String(err).slice(-1500)}`);
    return;
  }
  restarts.push(now);
  try { await startDaemon(); win?.loadURL(daemon.url); } catch (e) { dialog.showErrorBox("WorkMate could not restart", e.message); }
}

function stopDaemon() {
  const d = daemon;
  daemon = null;
  if (!d) return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(() => { d.proc.kill("SIGKILL"); resolve(); }, 4000);
    d.proc.once("exit", () => { clearTimeout(t); resolve(); });
    d.proc.stdin.end(); // the daemon stops when its stdin closes
    d.proc.kill("SIGTERM");
  });
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280, height: 860, minWidth: 760, minHeight: 520,
    title: "WorkMate", backgroundColor: "#161615", show: false,
    icon: nativeImage.createFromBuffer(makeIcon(512)),
    webPreferences: { preload: path.join(__dirname, "preload.cjs"), contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: true },
  });
  win.once("ready-to-show", () => { if (!SMOKE) win.show(); });
  // Only the daemon's own pages load in this window; everything else opens elsewhere.
  win.webContents.on("will-navigate", (e, url) => { if (!daemon || new URL(url).origin !== daemon.origin) { e.preventDefault(); openExternal(url); } });
  win.webContents.setWindowOpenHandler(({ url }) => {
    // The daemon's own file viewer, and a sub-agent's window (/?task=…&sub=…, knowledge/subagent-window-design.md).
    const u = new URL(url);
    const ours = daemon && u.origin === daemon.origin && (u.pathname === "/api/file" || (u.pathname === "/" && u.searchParams.has("task") && u.searchParams.has("sub")));
    if (ours) {
      return { action: "allow", overrideBrowserWindowOptions: { width: 1000, height: 760, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } } };
    }
    openExternal(url);
    return { action: "deny" };
  });
  win.on("close", (e) => { if (!quitting && process.platform === "darwin") { e.preventDefault(); win.hide(); } });
  win.loadURL(daemon.url);
  if (SMOKE) {
    win.webContents.once("did-finish-load", async () => {
      // Give the page a moment to call the API, then report what it sees and quit.
      await new Promise((r) => setTimeout(r, 1500));
      const r = await win.webContents.executeJavaScript(`JSON.stringify({ title: document.title, bridge: typeof window.workmateDesktop, meta: document.querySelector('#meta')?.textContent || '', skills: document.querySelectorAll('#skills .row-item').length })`);
      process.stdout.write(`SMOKE ${r}\n`);
      quitting = true;
      await stopDaemon();
      app.exit(0);
    });
  }
}

function openExternal(url) {
  try { if (["http:", "https:", "mailto:"].includes(new URL(url).protocol)) shell.openExternal(url); } catch { /* ignore malformed */ }
}

function send(cmd) { if (!win) return; win.show(); win.webContents.send("workmate:command", cmd); }

async function changeWorkspace() {
  const r = await dialog.showOpenDialog(win, { title: "Choose the WorkMate folder", properties: ["openDirectory", "createDirectory"], defaultPath: workspace() });
  if (r.canceled || !r.filePaths[0]) return null;
  writePrefs({ ...readPrefs(), workspace: r.filePaths[0] });
  quitting = true; // not a crash
  await stopDaemon();
  quitting = false;
  await startDaemon();
  win.loadURL(daemon.url);
  buildTray();
  return r.filePaths[0];
}

function buildMenu() {
  const isMac = process.platform === "darwin";
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(isMac ? [{ label: "WorkMate", submenu: [
      { role: "about" }, { type: "separator" },
      { label: "Settings…", accelerator: "Cmd+,", click: () => send("settings") },
      { type: "separator" }, { role: "hide" }, { role: "hideOthers" }, { role: "unhide" }, { type: "separator" }, { role: "quit" },
    ] }] : []),
    { label: "File", submenu: [
      { label: "New Task", accelerator: "CmdOrCtrl+N", click: () => send("new-task") },
      { label: "Change Folder…", accelerator: "CmdOrCtrl+O", click: () => changeWorkspace() },
      { label: "Show Folder in Finder", click: () => shell.openPath(workspace()) },
      ...(isMac ? [] : [{ type: "separator" }, { role: "quit" }]),
    ] },
    { role: "editMenu" },
    { label: "View", submenu: [{ role: "reload" }, { role: "toggleDevTools" }, { type: "separator" }, { role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" }, { type: "separator" }, { role: "togglefullscreen" }] },
    { role: "windowMenu" },
  ]));
}

function buildTray() {
  if (!tray) {
    const img = nativeImage.createFromBuffer(makeIcon(32, { template: true }), { scaleFactor: 2 });
    img.setTemplateImage(true);
    tray = new Tray(img);
    tray.setToolTip("WorkMate");
    tray.on("click", () => { win?.show(); });
  }
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: "Open WorkMate", click: () => win?.show() },
    { label: "New Task", click: () => send("new-task") },
    { type: "separator" },
    { label: `Folder: ${path.basename(workspace())}`, enabled: false },
    { label: "Change Folder…", click: () => changeWorkspace() },
    { type: "separator" },
    { label: "Quit WorkMate", click: () => { quitting = true; app.quit(); } },
  ]));
}

// IPC from the page: accept only from the daemon's origin in our own window.
const fromOurPage = (e) => daemon && win && e.sender === win.webContents && new URL(e.senderFrame.url).origin === daemon.origin;
ipcMain.handle("workmate:pick-workspace", (e) => (fromOurPage(e) ? changeWorkspace() : null));
ipcMain.handle("workmate:notify", (e, title, body) => {
  if (!fromOurPage(e) || !Notification.isSupported()) return false;
  const n = new Notification({ title, body, silent: false });
  n.on("click", () => win?.show());
  n.show();
  return true;
});

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => { win?.show(); win?.focus(); });
  app.whenReady().then(async () => {
    if (process.platform === "darwin" && !SMOKE) app.dock?.setIcon(nativeImage.createFromBuffer(makeIcon(512)));
    buildMenu();
    try {
      await startDaemon();
    } catch (err) {
      if (SMOKE) { process.stdout.write(`SMOKE-FAIL ${err.message}\n`); app.exit(1); return; }
      dialog.showErrorBox("WorkMate could not start", err.message);
      app.quit();
      return;
    }
    createWindow();
    if (!SMOKE) buildTray();
  });
  app.on("activate", () => win?.show());
  app.on("before-quit", () => { quitting = true; });
  app.on("will-quit", async (e) => {
    if (!daemon) return;
    e.preventDefault();
    await stopDaemon();
    app.exit(0);
  });
}
