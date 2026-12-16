// Computer use on macOS: screenshots with `screencapture`, mouse and keyboard through a
// small Swift helper (CoreGraphics events) compiled on first use into ~/.workmate/bin.
// Needs Screen Recording (screenshots) and Accessibility (input) permission for the app
// that runs WorkMate. Off unless enabled in Settings; each action asks unless the task is on Auto-approve or "Always
// allow computer use" was chosen (one allowKey for every computer_* tool).
//
// Robustness rules (2026-12-16, after every real screenshot in the owner's logs failed as "Error: 1"):
// - permissions are checked before acting, and a refusal says which permission and how to fix it, including
//   the stale case (macOS shows the app as allowed but the grant belongs to an older build);
// - a locked screen is reported as such, not as a broken screenshot;
// - one task controls the screen at a time (a lease), and actions never interleave (a queue);
// - every action returns a fresh screenshot unless asked not to, so the model sees what happened;
// - key names are parsed here (testable) and the helper gets key codes; modifiers are pressed as real keys.
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { userDir } from "./config.js";
import { ToolError, obj } from "./tools.js";

const execFileP = promisify(execFile);
const SHOT_MAX = 1366; // longest side of the screenshot sent to the model, in pixels
const SETTLE_MS = 600; // wait after an action before the confirming screenshot
const LEASE_MS = 120000; // after its last action a task keeps the screen this long
const TYPE_MAX = 4000; // characters per computer_type call

export const SCREEN_DENIED = "macOS refused the screenshot: the app running WorkMate does not have Screen Recording permission. Open System Settings > Privacy & Security > Screen & System Audio Recording and allow WorkMate, then quit and reopen WorkMate. If WorkMate already shows as allowed there, the permission belongs to an older build of the app and switching it off and on does not help: press 'Ask macOS for permission' in WorkMate's Settings (it clears the old grant), or remove WorkMate with the minus button and add it again with plus; then quit and reopen WorkMate.";
export const INPUT_DENIED = "macOS refused mouse and keyboard control: the app running WorkMate does not have Accessibility permission. Open System Settings > Privacy & Security > Accessibility and allow WorkMate, then quit and reopen WorkMate. If WorkMate already shows as allowed there, the permission belongs to an older build of the app and switching it off and on does not help: press 'Ask macOS for permission' in WorkMate's Settings (it clears the old grant), or remove WorkMate with the minus button and add it again with plus; then quit and reopen WorkMate.";
export const SCREEN_LOCKED = "The Mac's screen is locked (or the display is asleep), so nothing can be seen or clicked. Ask the user to unlock it, then try again.";

export const HELPER_SOURCE = String.raw`
import Foundation
import CoreGraphics
import ApplicationServices

let a = CommandLine.arguments
func fail(_ m: String, _ code: Int32 = 2) -> Never { FileHandle.standardError.write((m + "\n").data(using: .utf8)!); exit(code) }
func num(_ i: Int) -> Double { guard a.count > i, let v = Double(a[i]) else { fail("missing number at \(i)") }; return v }
func int(_ i: Int, _ d: Int = 0) -> Int { a.count > i ? (Int(a[i]) ?? d) : d }
let src = CGEventSource(stateID: .hidSystemState)
func post(_ e: CGEvent?) { e?.post(tap: .cghidEventTap) }
func locked() -> Bool {
  guard let d = CGSessionCopyCurrentDictionary() as? [String: Any] else { return true } // no GUI session at all
  return (d["CGSSessionScreenIsLocked"] as? Bool) == true || (d["CGSSessionScreenIsLocked"] as? Int) == 1
}
func status() -> String {
  let b = CGDisplayBounds(CGMainDisplayID())
  return "{\"screen\":\(CGPreflightScreenCaptureAccess()),\"input\":\(AXIsProcessTrusted()),\"locked\":\(locked()),\"asleep\":\(CGDisplayIsAsleep(CGMainDisplayID()) != 0),\"w\":\(Int(b.width)),\"h\":\(Int(b.height))}"
}
func needInput() {
  if !AXIsProcessTrusted() { fail("input-denied", 3) }
  if locked() { fail("locked", 4) }
}
// Modifier mask bits from WorkMate: 1 cmd, 2 shift, 4 option, 8 control.
let modKeys: [(Int, CGKeyCode, CGEventFlags)] = [(1, 55, .maskCommand), (2, 56, .maskShift), (4, 58, .maskAlternate), (8, 59, .maskControl)]
func flags(_ m: Int) -> CGEventFlags { var f = CGEventFlags(); for (bit, _, fl) in modKeys where m & bit != 0 { f.insert(fl) }; return f }
func mods(_ m: Int, down: Bool) {
  var f = CGEventFlags()
  for (bit, code, fl) in (down ? modKeys : modKeys.reversed()) where m & bit != 0 {
    if down { f.insert(fl) }
    let e = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: down); e?.flags = down ? f : flags(m).subtracting(fl); post(e); usleep(8000)
  }
}
func mouse(_ t: CGEventType, _ p: CGPoint, _ b: CGMouseButton, _ clicks: Int64 = 1, _ m: Int = 0) {
  let e = CGEvent(mouseEventSource: src, mouseType: t, mouseCursorPosition: p, mouseButton: b)
  e?.setIntegerValueField(.mouseEventClickState, value: clicks); if m != 0 { e?.flags = flags(m) }; post(e)
}
func key(_ code: CGKeyCode, _ m: Int) {
  mods(m, down: true)
  for down in [true, false] { let e = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: down); e?.flags = flags(m); post(e); usleep(12000) }
  mods(m, down: false)
}
guard a.count > 1 else { fail("usage: wm-input status|request|screen|pos|move|click|drag|type|key|scroll") }
switch a[1] {
case "status": print(status())
case "request":
  if !CGPreflightScreenCaptureAccess() { _ = CGRequestScreenCaptureAccess() }
  if !AXIsProcessTrusted() { _ = AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary) }
  print(status())
case "screen": let b = CGDisplayBounds(CGMainDisplayID()); print("\(Int(b.width)) \(Int(b.height))")
case "pos": let p = CGEvent(source: nil)!.location; print("\(Int(p.x)) \(Int(p.y))")
case "trusted": print(AXIsProcessTrusted() ? "yes" : "no")
case "move": needInput(); mouse(.mouseMoved, CGPoint(x: num(2), y: num(3)), .left)
case "click":
  needInput()
  let p = CGPoint(x: num(2), y: num(3)); let right = a.count > 4 && a[4] == "right"; let n = max(1, min(3, int(5, 1))); let m = int(6)
  let (dn, up, b): (CGEventType, CGEventType, CGMouseButton) = right ? (.rightMouseDown, .rightMouseUp, .right) : (.leftMouseDown, .leftMouseUp, .left)
  mouse(.mouseMoved, p, .left); usleep(60000)
  mods(m, down: true)
  for i in 1...n { mouse(dn, p, b, Int64(i), m); usleep(30000); mouse(up, p, b, Int64(i), m); usleep(70000) }
  mods(m, down: false)
case "drag":
  needInput()
  let p0 = CGPoint(x: num(2), y: num(3)), p1 = CGPoint(x: num(4), y: num(5))
  mouse(.mouseMoved, p0, .left); usleep(60000); mouse(.leftMouseDown, p0, .left); usleep(80000)
  for i in 1...20 { let t = Double(i) / 20; mouse(.leftMouseDragged, CGPoint(x: p0.x + (p1.x - p0.x) * t, y: p0.y + (p1.y - p0.y) * t), .left); usleep(15000) }
  usleep(60000); mouse(.leftMouseUp, p1, .left)
case "type":
  needInput()
  guard a.count > 2 else { fail("missing text") }
  var chunk: [UniChar] = []
  func flush() {
    if chunk.isEmpty { return }
    for down in [true, false] { let e = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: down); e?.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: &chunk); post(e) }
    chunk = []; usleep(12000)
  }
  for ch in a[2] {
    if ch == "\n" || ch == "\r\n" || ch == "\r" { flush(); key(36, 0); continue }
    if ch == "\t" { flush(); key(48, 0); continue }
    let u = Array(String(ch).utf16)
    if chunk.count + u.count > 8 { flush() }
    chunk += u
  }
  flush()
case "key":
  needInput()
  guard a.count > 2, let c = UInt16(a[2]) else { fail("missing key code") }
  key(CGKeyCode(c), int(3))
case "scroll":
  needInput()
  // scroll <lines> <x|-1> <y|-1> <v|h>
  if num(3) >= 0 && num(4) >= 0 { mouse(.mouseMoved, CGPoint(x: num(3), y: num(4)), .left); usleep(40000) }
  let n = Int32(num(2)); let horizontal = a.count > 5 && a[5] == "h"
  // Several small wheel steps: one big step is ignored or clamped by some apps.
  let steps = max(1, min(30, abs(Int(n)))); let per = n / Int32(steps)
  for _ in 0..<steps { post(CGEvent(scrollWheelEvent2Source: src, units: .line, wheelCount: 2, wheel1: horizontal ? 0 : per, wheel2: horizontal ? per : 0, wheel3: 0)); usleep(20000) }
default: fail("unknown command \(a[1])")
}
`;

// Virtual key codes (US layout positions; letters follow the active layout's position, which is what shortcuts use).
export const KEY_CODES = {
  a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9, b: 11, q: 12, w: 13, e: 14, r: 15, y: 16, t: 17,
  1: 18, 2: 19, 3: 20, 4: 21, 6: 22, 5: 23, "=": 24, 9: 25, 7: 26, "-": 27, 8: 28, 0: 29, "]": 30, o: 31, u: 32,
  "[": 33, i: 34, p: 35, l: 37, j: 38, "'": 39, k: 40, ";": 41, "\\": 42, ",": 43, "/": 44, n: 45, m: 46, ".": 47, "`": 50,
  return: 36, tab: 48, space: 49, delete: 51, escape: 53, forwarddelete: 117, home: 115, end: 119, pageup: 116, pagedown: 121,
  left: 123, right: 124, down: 125, up: 126,
  f1: 122, f2: 120, f3: 99, f4: 118, f5: 96, f6: 97, f7: 98, f8: 100, f9: 101, f10: 109, f11: 103, f12: 111,
};
const KEY_ALIASES = {
  enter: "return", esc: "escape", backspace: "delete", del: "forwarddelete", spacebar: "space", " ": "space",
  arrowleft: "left", arrowright: "right", arrowup: "up", arrowdown: "down", pgup: "pageup", pgdn: "pagedown",
  minus: "-", equal: "=", equals: "=", plus: "=", comma: ",", period: ".", dot: ".", slash: "/", backslash: "\\",
  semicolon: ";", quote: "'", backquote: "`", grave: "`", bracketleft: "[", bracketright: "]",
};
const MOD_BITS = { cmd: 1, command: 1, meta: 1, super: 1, win: 1, shift: 2, alt: 4, option: 4, opt: 4, ctrl: 8, control: 8 };

/** "cmd+shift+t" -> { code, mods }; throws a ToolError that names the key it does not know. */
export function parseCombo(combo) {
  const raw = String(combo ?? "").trim().toLowerCase();
  if (!raw) throw new ToolError("no key given; examples: return, tab, escape, cmd+c, cmd+shift+t");
  // "+" is the separator, so a literal plus is written "plus"; a trailing "++" means the "=" key with shift held.
  const parts = raw.endsWith("++") ? [...raw.slice(0, -2).split("+").filter(Boolean), "plus"] : raw.split("+").map((p) => p.trim()).filter(Boolean);
  let mods = 0, code = null;
  for (const p of parts) {
    if (MOD_BITS[p]) { mods |= MOD_BITS[p]; continue; }
    const name = KEY_ALIASES[p] ?? p.replace(/[\s_-]/g, "") ?? p;
    const k = KEY_CODES[name] ?? KEY_CODES[p];
    if (k === undefined) throw new ToolError(`unknown key "${p}" in "${combo}"; use names like return, tab, escape, delete, space, up, down, left, right, home, end, pageup, f1-f12, a letter, a digit or punctuation, with cmd/shift/option/ctrl`);
    if (code !== null) throw new ToolError(`"${combo}" has more than one non-modifier key; press them one at a time`);
    code = k;
  }
  if (code === null) throw new ToolError(`"${combo}" has only modifiers; add the key to press, e.g. cmd+c`);
  return { code, mods };
}

/** What a helper failure means, in words the model and the user can act on. */
export function helperErrorText(err) {
  const stderr = String(err?.stderr || "").trim();
  if (/input-denied/.test(stderr) || err?.code === 3) return INPUT_DENIED;
  if (/^locked/m.test(stderr) || err?.code === 4) return SCREEN_LOCKED;
  if (err?.killed || err?.signal === "SIGTERM" || err?.name === "AbortError") return "the input helper was stopped (timed out or the task was stopped)";
  if (/library load denied|code signature|not valid for use in process/i.test(stderr + (err?.message || ""))) return "macOS refused to run WorkMate's input helper (code-signing check). Restarting the Mac usually clears this.";
  if (stderr) return stderr.slice(0, 400);
  return `the input helper failed (${err?.code ?? err?.signal ?? err?.message ?? "unknown"})`;
}

/** screencapture exits 1 ("could not create image from display") when Screen Recording is refused: never "Error: 1". */
export function captureErrorText(err) {
  const why = String(err?.stderr || "").trim();
  if (err?.code === 1 || /could not create image/i.test(why)) return SCREEN_DENIED;
  if (err?.killed || err?.name === "AbortError") return "the screenshot was stopped (timed out or the task was stopped)";
  return `screencapture failed: ${why || err?.code || err?.message}`.slice(0, 400);
}

const compiling = new Map();
/** Compile the helper once per source version; concurrent first uses share one compile. */
export async function helperPath() {
  const hash = crypto.createHash("sha256").update(HELPER_SOURCE).digest("hex").slice(0, 12);
  const dir = path.join(userDir(), "bin");
  const bin = path.join(dir, `wm-input-${hash}`);
  if (fs.existsSync(bin)) return bin;
  if (process.platform !== "darwin") throw new ToolError("computer use is only available on macOS");
  if (!compiling.has(bin)) {
    compiling.set(bin, (async () => {
      fs.mkdirSync(dir, { recursive: true });
      const tag = `${process.pid}-${Date.now()}`;
      const src = path.join(dir, `wm-input-${hash}.${tag}.swift`);
      fs.writeFileSync(src, HELPER_SOURCE);
      try {
        await execFileP("swiftc", ["-O", "-o", `${bin}.${tag}.tmp`, src], { timeout: 240000 });
        fs.renameSync(`${bin}.${tag}.tmp`, bin);
      } catch (err) {
        fs.rmSync(`${bin}.${tag}.tmp`, { force: true });
        throw new ToolError(`could not compile the input helper (needs Xcode command line tools: xcode-select --install): ${String(err.stderr || err.message).slice(0, 400)}`);
      } finally {
        fs.rmSync(src, { force: true });
        compiling.delete(bin);
      }
    })());
  }
  await compiling.get(bin);
  return bin;
}

/** The real runner: the compiled helper, screencapture and sips. Tests pass a fake with the same shape. */
export const macRunner = {
  async helper(args, { signal, timeout = 15000 } = {}) {
    const bin = await helperPath();
    try {
      const { stdout } = await execFileP(bin, args.map(String), { timeout, signal });
      return stdout.trim();
    } catch (err) {
      throw new ToolError(helperErrorText(err));
    }
  },
  /** Clear this app's own grant for one service (tccutil needs no extra rights for that). */
  async resetGrant(service, bundleId) {
    await execFileP("tccutil", ["reset", service, bundleId], { timeout: 15000 });
  },
  async capture(file, { signal } = {}) {
    try {
      await execFileP("screencapture", ["-x", "-m", "-t", "jpg", file], { timeout: 20000, signal });
    } catch (err) {
      throw new ToolError(captureErrorText(err));
    }
  },
  async resize(file, max) {
    await execFileP("sips", ["-Z", String(max), file], { timeout: 20000 });
    const { stdout } = await execFileP("sips", ["-g", "pixelWidth", "-g", "pixelHeight", file], { timeout: 20000 });
    const w = Number(stdout.match(/pixelWidth: (\d+)/)?.[1]), h = Number(stdout.match(/pixelHeight: (\d+)/)?.[1]);
    if (!(w > 0 && h > 0)) throw new ToolError("the screenshot could not be read back (sips gave no size)");
    return { w, h };
  },
};

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(new ToolError("stopped"));
  const t = setTimeout(resolve, ms);
  signal?.addEventListener?.("abort", () => { clearTimeout(t); reject(new ToolError("stopped")); }, { once: true });
});

export class Computer {
  constructor({ runner = macRunner, platform = process.platform, settleMs = SETTLE_MS, leaseMs = LEASE_MS, now = Date.now, isRunning = () => true, bundleId = process.env.__CFBundleIdentifier || null } = {}) {
    Object.assign(this, { runner, platform, settleMs, leaseMs, now, isRunning, bundleId }); // isRunning(id): the holder's task is still running
    this.scale = null;
    this.queue = Promise.resolve();
    this.lease = null; // { session, title, until }
  }

  /** Run one action at a time, and only for the task that holds the screen. */
  exclusive(ctx, fn) {
    const job = this.queue.then(async () => {
      if (this.platform !== "darwin") throw new ToolError("computer use is only available on macOS");
      const id = ctx?.session?.id;
      const l = this.lease;
      if (id && l && l.session !== id && l.until > this.now() && this.isRunning(l.session)) {
        throw new ToolError(`another task ("${l.title || l.session}") is using the screen right now. Wait for it to finish (or about ${Math.ceil((l.until - this.now()) / 1000)} s), then take a new screenshot.`);
      }
      if (id) this.lease = { session: id, title: ctx.session.title, until: this.now() + this.leaseMs };
      try { return await fn(ctx?.signal); } finally { if (id && this.lease?.session === id) this.lease.until = this.now() + this.leaseMs; }
    });
    this.queue = job.catch(() => {});
    return job;
  }

  /** Permissions and screen state, for Settings and before every screenshot. */
  async status({ request = false, signal } = {}) {
    if (this.platform !== "darwin") return { available: false, reason: "computer use is only available on macOS" };
    if (request && this.bundleId) {
      // A refused permission that System Settings shows as allowed is a grant for an older build of the app, and
      // switching it off and on keeps that old grant. Clearing it lets macOS ask again for this build (2026-12-16).
      const now = JSON.parse(await this.runner.helper(["status"], { signal }));
      const reset = [!now.screen && "ScreenCapture", !now.input && "Accessibility"].filter(Boolean);
      for (const service of reset) { try { await this.runner.resetGrant(service, this.bundleId); } catch { /* the prompt below still runs */ } }
    }
    const s = JSON.parse(await this.runner.helper([request ? "request" : "status"], { signal, timeout: request ? 60000 : 15000 }));
    return { available: true, ...s, problems: [!s.screen && SCREEN_DENIED, !s.input && INPUT_DENIED, (s.locked || s.asleep) && SCREEN_LOCKED].filter(Boolean) };
  }

  async capture(signal) {
    const s = await this.status({ signal });
    if (!s.screen) throw new ToolError(SCREEN_DENIED);
    if (s.locked || s.asleep) throw new ToolError(SCREEN_LOCKED);
    const file = path.join(os.tmpdir(), `workmate-shot-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}.jpg`);
    try {
      await this.runner.capture(file, { signal });
      if (!fs.existsSync(file) || fs.statSync(file).size === 0) throw new ToolError(SCREEN_DENIED);
      const { w, h } = await this.runner.resize(file, SHOT_MAX);
      this.scale = { x: s.w / w, y: s.h / h, w, h, screen: [s.w, s.h] };
      return { w, h, url: `data:image/jpeg;base64,${fs.readFileSync(file).toString("base64")}` };
    } finally {
      fs.rmSync(file, { force: true });
    }
  }

  screenshot({ wait_ms } = {}, ctx) {
    return this.exclusive(ctx, async (signal) => {
      if (wait_ms > 0) await sleep(Math.min(10000, wait_ms), signal);
      const shot = await this.capture(signal);
      return { text: `screenshot ${shot.w}x${shot.h} pixels; use coordinates in this image`, images: [shot.url] };
    });
  }

  /** Map image pixels from the last screenshot to screen points (clamped inside the screen). */
  point(x, y) {
    if (!this.scale) throw new ToolError("take a computer_screenshot first so coordinates can be mapped");
    if (!(Number.isFinite(x) && Number.isFinite(y))) throw new ToolError("x and y must be numbers in the screenshot's pixels");
    if (!(x >= 0 && y >= 0 && x <= this.scale.w && y <= this.scale.h)) throw new ToolError(`(${x}, ${y}) is outside the ${this.scale.w}x${this.scale.h} screenshot`);
    const [sw, sh] = this.scale.screen;
    return [Math.min(sw - 1, Math.round(x * this.scale.x)), Math.min(sh - 1, Math.round(y * this.scale.y))];
  }

  /** An action, then (unless screenshot is false) a fresh screenshot so the model sees its effect. */
  act(ctx, { screenshot = true } = {}, fn) {
    return this.exclusive(ctx, async (signal) => {
      const did = await fn(signal);
      if (screenshot === false) return `${did}. Take a computer_screenshot to see the result.`;
      try {
        await sleep(this.settleMs, signal);
        const shot = await this.capture(signal);
        return { text: `${did}. Screenshot after the action: ${shot.w}x${shot.h} pixels.`, images: [shot.url] };
      } catch (err) {
        return `${did}. (The screenshot after it failed: ${err.message})`;
      }
    });
  }

  helper(args, signal, timeout) { return this.runner.helper(args, { signal, timeout }); }

  click({ x, y, button = "left", count = 1, modifiers, screenshot } = {}, ctx) {
    return this.act(ctx, { screenshot }, async (signal) => {
      const [px, py] = this.point(x, y);
      const n = Math.max(1, Math.min(3, Number(count) || 1));
      const mods = modifiers ? parseCombo(`${modifiers}+a`).mods : 0;
      await this.helper(["click", px, py, button === "right" ? "right" : "left", n, mods], signal);
      return `${n === 2 ? "double-" : n === 3 ? "triple-" : ""}clicked ${button === "right" ? "right" : "left"} at (${x}, ${y})${modifiers ? ` holding ${modifiers}` : ""}`;
    });
  }

  move({ x, y, screenshot } = {}, ctx) {
    return this.act(ctx, { screenshot }, async (signal) => {
      const [px, py] = this.point(x, y);
      await this.helper(["move", px, py], signal);
      return `moved the pointer to (${x}, ${y})`;
    });
  }

  drag({ from_x, from_y, to_x, to_y, screenshot } = {}, ctx) {
    return this.act(ctx, { screenshot }, async (signal) => {
      const [ax, ay] = this.point(from_x, from_y), [bx, by] = this.point(to_x, to_y);
      await this.helper(["drag", ax, ay, bx, by], signal);
      return `dragged from (${from_x}, ${from_y}) to (${to_x}, ${to_y})`;
    });
  }

  async type({ text, screenshot } = {}, ctx) {
    const t = String(text ?? "");
    if (!t) throw new ToolError("no text to type");
    if (t.length > TYPE_MAX) throw new ToolError(`text is ${t.length} characters; type at most ${TYPE_MAX} per call (or paste it: write it to a file and use the app's open or paste)`);
    return this.act(ctx, { screenshot }, async (signal) => {
      await this.helper(["type", t], signal, 15000 + t.length * 10);
      return `typed ${t.length} characters`;
    });
  }

  async key({ combo, screenshot } = {}, ctx) {
    const { code, mods } = parseCombo(combo); // a bad name fails before anything is pressed
    return this.act(ctx, { screenshot }, async (signal) => {
      await this.helper(["key", code, mods], signal);
      return `pressed ${combo}`;
    });
  }

  async scroll({ amount, x, y, direction, screenshot } = {}, ctx) {
    const n = Math.trunc(Number(amount));
    if (!n) throw new ToolError("amount must be a non-zero whole number of lines (positive up/left, negative down/right)");
    return this.act(ctx, { screenshot }, async (signal) => {
      const at = x !== undefined && y !== undefined ? this.point(x, y) : null;
      await this.helper(["scroll", Math.max(-50, Math.min(50, n)), ...(at || [-1, -1]), direction === "horizontal" ? "h" : "v"], signal);
      return `scrolled ${n} lines${direction === "horizontal" ? " sideways" : ""}${at ? ` at (${x}, ${y})` : ""}`;
    });
  }
}

const SHOT_ARG = { screenshot: { type: "boolean", description: "Default true: a screenshot taken after the action is returned. Set false when chaining several actions." } };

export function computerTools(computer) {
  const tool = (name, description, parameters, method) => ({ name, effect: "control", allowKey: "computer", access: "write", description, parameters, run: (args, ctx) => computer[method](args || {}, ctx) });
  return [
    tool("computer_screenshot", "Capture the main screen (sent to the model as an image). Coordinates for the other computer_* tools are in this image's pixels. wait_ms waits first (for a page or app to load, up to 10000).", obj({ wait_ms: { type: "integer" } }), "screenshot"),
    tool("computer_click", "Click at (x, y) in the latest screenshot's pixels. count 2 = double-click, 3 = triple-click (select a line). modifiers e.g. \"cmd\" or \"shift\" to hold while clicking.", obj({ x: { type: "number" }, y: { type: "number" }, button: { type: "string", enum: ["left", "right"] }, count: { type: "integer" }, modifiers: { type: "string" }, ...SHOT_ARG }, ["x", "y"]), "click"),
    tool("computer_move", "Move the pointer to (x, y) without clicking (to show a hover menu or tooltip).", obj({ x: { type: "number" }, y: { type: "number" }, ...SHOT_ARG }, ["x", "y"]), "move"),
    tool("computer_drag", "Press at (from_x, from_y), drag to (to_x, to_y) and release (move a file, a slider, a window, select text).", obj({ from_x: { type: "number" }, from_y: { type: "number" }, to_x: { type: "number" }, to_y: { type: "number" }, ...SHOT_ARG }, ["from_x", "from_y", "to_x", "to_y"]), "drag"),
    tool("computer_type", "Type text at the current focus (click the field first). Newlines press return and tabs press tab. Never type passwords or payment details.", obj({ text: { type: "string" }, ...SHOT_ARG }, ["text"]), "type"),
    tool("computer_key", "Press a key or combination, e.g. return, tab, escape, delete, up, f5, cmd+c, cmd+shift+t, cmd+plus, ctrl+a.", obj({ combo: { type: "string" }, ...SHOT_ARG }, ["combo"]), "key"),
    tool("computer_scroll", "Scroll by lines: positive up, negative down (with direction horizontal: positive left, negative right). Give x and y to scroll the part of the screen under that point.", obj({ amount: { type: "integer" }, x: { type: "number" }, y: { type: "number" }, direction: { type: "string", enum: ["vertical", "horizontal"] }, ...SHOT_ARG }, ["amount"]), "scroll"),
  ];
}
