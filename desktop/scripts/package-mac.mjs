// Build dist/WorkMate.app from the Electron runtime plus WorkMate's sources.
// No packager dependency: copy Electron.app, add our app folder, set names and the
// icon, and sign ad hoc so macOS will open it locally.
//   node scripts/package-mac.mjs
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const DESKTOP = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = path.join(DESKTOP, "..");
const DIST = path.join(DESKTOP, "dist");
const APP = process.env.WORKMATE_APP_OUT ? path.resolve(process.env.WORKMATE_APP_OUT) : path.join(DIST, "WorkMate.app");
// WORKMATE_ELECTRON_APP: build from another copy of the same Electron runtime (for example an existing
// WorkMate.app) when node_modules/electron has no binary; our app folder is replaced either way.
const ELECTRON_APP = process.env.WORKMATE_ELECTRON_APP ? path.resolve(process.env.WORKMATE_ELECTRON_APP) : path.join(DESKTOP, "node_modules/electron/dist/Electron.app");

if (process.platform !== "darwin") { console.error("package-mac builds a macOS app; run it on macOS"); process.exit(2); }
if (!fs.existsSync(ELECTRON_APP) && !process.env.WORKMATE_ELECTRON_APP) execFileSync(process.execPath, [path.join(DESKTOP, "node_modules/electron/cli.js"), "--version"], { stdio: "inherit" }); // fetches the binary
if (!fs.existsSync(ELECTRON_APP)) { console.error("Electron binary missing: run npm install in desktop/"); process.exit(1); }

const plist = (file, key, value) => execFileSync("/usr/libexec/PlistBuddy", ["-c", `Set :${key} ${value}`, file]);
const plistAdd = (file, key, type, value) => { try { execFileSync("/usr/libexec/PlistBuddy", ["-c", `Add :${key} ${type} ${value}`, file], { stdio: "ignore" }); } catch { plist(file, key, value); } };

fs.rmSync(APP, { recursive: true, force: true });
fs.mkdirSync(DIST, { recursive: true });
// ditto keeps the framework symlinks and extended attributes intact.
execFileSync("ditto", [ELECTRON_APP, APP]);

const res = path.join(APP, "Contents/Resources");
fs.rmSync(path.join(res, "default_app.asar"), { force: true });
const appDir = path.join(res, "app");
fs.rmSync(appDir, { recursive: true, force: true }); // a runtime copied from a built app carries the old one
fs.mkdirSync(appDir, { recursive: true });
for (const f of ["main.cjs", "preload.cjs", "icon.cjs", "browser-host.cjs"]) fs.copyFileSync(path.join(DESKTOP, f), path.join(appDir, f));
const pkg = JSON.parse(fs.readFileSync(path.join(DESKTOP, "package.json"), "utf8"));
delete pkg.devDependencies; delete pkg.scripts;
fs.writeFileSync(path.join(appDir, "package.json"), JSON.stringify(pkg, null, 1));
// The daemon: WorkMate's runtime files only (no tests, no desktop folder).
const wm = path.join(appDir, "workmate");
for (const d of ["bin", "src", "public", "skills"]) fs.cpSync(path.join(ROOT, d), path.join(wm, d), { recursive: true });
fs.copyFileSync(path.join(ROOT, "package.json"), path.join(wm, "package.json"));
fs.copyFileSync(path.join(ROOT, "README.md"), path.join(wm, "README.md"));

// Icon: render PNGs at every iconset size and build an .icns.
const { makeIcon } = require(path.join(DESKTOP, "icon.cjs"));
const iconset = fs.mkdtempSync(path.join(os.tmpdir(), "workmate-icon-")) + "/WorkMate.iconset";
fs.mkdirSync(iconset);
for (const s of [16, 32, 128, 256, 512]) {
  fs.writeFileSync(path.join(iconset, `icon_${s}x${s}.png`), makeIcon(s));
  fs.writeFileSync(path.join(iconset, `icon_${s}x${s}@2x.png`), makeIcon(s * 2));
}
execFileSync("iconutil", ["-c", "icns", iconset, "-o", path.join(res, "WorkMate.icns")]);
fs.rmSync(path.dirname(iconset), { recursive: true, force: true });
fs.rmSync(path.join(res, "electron.icns"), { force: true });

const info = path.join(APP, "Contents/Info.plist");
plist(info, "CFBundleName", "WorkMate");
plistAdd(info, "CFBundleDisplayName", "string", "WorkMate");
plist(info, "CFBundleIdentifier", "dev.workmate.desktop");
plist(info, "CFBundleIconFile", "WorkMate.icns");
plist(info, "CFBundleShortVersionString", pkg.version);
plist(info, "CFBundleVersion", pkg.version);
plistAdd(info, "NSAppleEventsUsageDescription", "string", "WorkMate controls apps only when you approve an action.");

execFileSync("codesign", ["--force", "--deep", "--sign", "-", APP], { stdio: "inherit" });
execFileSync("codesign", ["--verify", "--deep", "--strict", APP], { stdio: "inherit" });
const size = execFileSync("du", ["-sh", APP]).toString().split("\t")[0];
const electronVersion = execFileSync("/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleVersion", path.join(APP, "Contents/Frameworks/Electron Framework.framework/Resources/Info.plist")]).toString().trim();
console.log(`built ${APP} (${size}), Electron ${electronVersion}`);
