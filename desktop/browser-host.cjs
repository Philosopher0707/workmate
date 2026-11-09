// Electron as a plain browser for WorkMate's browser use, when no Chrome is installed.
// Started with --remote-debugging-port=0 and --user-data-dir=<profile> like Chrome.
const { app, BrowserWindow } = require("electron");

const dirArg = process.argv.find((a) => a.startsWith("--user-data-dir="));
if (dirArg) app.setPath("userData", dirArg.slice("--user-data-dir=".length));
app.on("window-all-closed", () => app.quit());
app.whenReady().then(() => {
  const win = new BrowserWindow({ width: 1280, height: 900, title: "WorkMate browser", webPreferences: { sandbox: true, contextIsolation: true } });
  win.loadURL("about:blank");
});
