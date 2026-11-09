// The only bridge between the WorkMate page and the desktop shell. It exposes a few
// shell actions; the page never gets Node or Electron APIs.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("workmateDesktop", {
  pickWorkspace: () => ipcRenderer.invoke("workmate:pick-workspace"),
  notify: (title, body) => ipcRenderer.invoke("workmate:notify", String(title).slice(0, 120), String(body).slice(0, 300)),
  onCommand: (fn) => ipcRenderer.on("workmate:command", (_e, cmd) => fn(String(cmd))),
});
