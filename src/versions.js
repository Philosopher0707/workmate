// Runtime patch level. WorkMate ships Electron (which carries Chromium) and drives a Chromium browser; both get security fixes
// every few weeks, and an old one is the most common way a desktop app gets owned. This compares what is installed with the
// newest release (npm registry for Electron, Chrome for Testing for Chrome), caches the answer for a day, never throws and never
// blocks, and turns "behind" into audit findings (session audit, daily log). Electron supports its newest three majors.
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { userDir } from "./config.js";
import { findBrowser } from "./browser.js";

const DAY = 24 * 3600000;
const cacheFile = () => path.join(userDir(), "versions.json");
const major = (v) => Number(String(v || "").split(".")[0]) || 0;
const parts = (v) => String(v || "").split(".").map((x) => Number(x) || 0);
export const newer = (a, b) => { const x = parts(a), y = parts(b); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); return false; }; // a > b

/** Electron version of the installed app bundle (or null when there is no bundle). */
export function installedElectron(appDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "..", "..", "..")) {
  const candidates = [
    path.join(appDir, "Frameworks", "Electron Framework.framework", "Resources", "Info.plist"),
    path.join(process.env.WORKMATE_APP_DIR || "", "Contents", "Frameworks", "Electron Framework.framework", "Resources", "Info.plist"),
    path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "desktop", "dist", "WorkMate.app", "Contents", "Frameworks", "Electron Framework.framework", "Resources", "Info.plist"), // a source checkout next to its built app
  ];
  for (const f of candidates) { try { const m = /<key>CFBundleVersion<\/key>\s*<string>([^<]+)<\/string>/.exec(fs.readFileSync(f, "utf8")); if (m) return m[1]; } catch { /* next */ } }
  return process.versions.electron || null;
}

const exec = (file, args) => new Promise((resolve) => execFile(file, args, { timeout: 15000 }, (err, out) => resolve(err ? "" : String(out))));
export async function installedChrome() {
  const found = findBrowser();
  if (!found) return null;
  const m = /(\d+\.\d+\.\d+\.\d+)/.exec(await exec(found.exe, ["--version"]));
  return m ? { version: m[1], exe: found.exe } : null;
}

const getJson = async (url, fetchFn = fetch) => { const r = await fetchFn(url, { signal: AbortSignal.timeout(10000), headers: { accept: "application/json" } }); if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); };

/**
 * Ask the registries and remember the answer. Returns the cached record; on failure keeps the old one and says why.
 * `fetchFn` and `installed` are injectable for tests.
 */
export async function refreshVersions({ fetchFn = fetch, installed, now = Date.now(), force = false } = {}) {
  let old = {}; try { old = JSON.parse(fs.readFileSync(cacheFile(), "utf8")); } catch { /* none */ }
  if (!force && old.checkedAt && now - old.checkedAt < DAY) return old;
  const inst = installed || { electron: installedElectron(), chrome: (await installedChrome())?.version || null };
  const rec = { checkedAt: now, installed: inst, latest: {}, error: null };
  try {
    const [latest, tags, chrome] = await Promise.all([
      getJson("https://registry.npmjs.org/electron/latest", fetchFn),
      getJson("https://registry.npmjs.org/-/package/electron/dist-tags", fetchFn),
      getJson("https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions.json", fetchFn),
    ]);
    rec.latest = { electron: latest.version, electronOfInstalledMajor: inst.electron ? tags[`${major(inst.electron)}-x-y`] || null : null, chrome: chrome?.channels?.Stable?.version || null };
  } catch (err) { rec.error = String(err.message || err).slice(0, 120); rec.latest = old.latest || {}; }
  try { fs.mkdirSync(path.dirname(cacheFile()), { recursive: true }); fs.writeFileSync(cacheFile(), JSON.stringify(rec), { mode: 0o600 }); } catch { /* best effort */ }
  return rec;
}

/** Audit findings from the cached record (no network). Empty when current, or when nothing was ever checked. */
export function versionFindings(rec) {
  if (!rec) { try { rec = JSON.parse(fs.readFileSync(cacheFile(), "utf8")); } catch { return []; } }
  const out = [], f = (level, kind, title, detail) => out.push({ level, kind, session: "-", title, detail });
  const { installed = {}, latest = {} } = rec;
  if (installed.electron && latest.electron) {
    const lag = major(latest.electron) - major(installed.electron);
    if (lag >= 3) f("error", "runtime_outdated", `Electron ${installed.electron}`, `out of support: the newest is ${latest.electron}; only the newest three majors get security fixes. Rebuild the desktop app with a current Electron (npm --prefix desktop install electron@latest, then package).`);
    else if (latest.electronOfInstalledMajor && newer(latest.electronOfInstalledMajor, installed.electron)) f("warn", "runtime_outdated", `Electron ${installed.electron}`, `behind on patch releases of its own major (${latest.electronOfInstalledMajor} is out); patch releases carry Chromium security fixes. Update the desktop bundle.`);
    else if (lag >= 1) f("info", "runtime_newer_major", `Electron ${installed.electron}`, `still supported; a newer major exists (${latest.electron}).`);
  }
  if (installed.chrome && latest.chrome && major(latest.chrome) - major(installed.chrome) >= 2) f("warn", "runtime_outdated", `Chrome ${installed.chrome}`, `the browser the agent drives is ${major(latest.chrome) - major(installed.chrome)} major versions behind stable (${latest.chrome}); update it (it opens untrusted web pages).`);
  if (rec.error) f("info", "runtime_check_failed", "runtime versions", `could not check for newer releases (${rec.error}); showing the last known answer.`);
  return out;
}
