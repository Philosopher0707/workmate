// Computer use on macOS: screenshots with `screencapture`, mouse and keyboard through a
// small Swift helper (CoreGraphics events) compiled on first use into ~/.workmate/bin.
// Needs Screen Recording (screenshots) and Accessibility (input) permission for the app
// that runs WorkMate. Off unless enabled in Settings; every action needs approval.
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { userDir } from "./config.js";
import { ToolError } from "./tools.js";

const run = promisify(execFile);
const SHOT_MAX = 1366; // longest side of the screenshot sent to the model, in pixels

export const HELPER_SOURCE = String.raw`
import Foundation
import CoreGraphics
import ApplicationServices

let a = CommandLine.arguments
func fail(_ m: String, _ code: Int32 = 2) -> Never { FileHandle.standardError.write((m + "\n").data(using: .utf8)!); exit(code) }
func num(_ i: Int) -> Double { guard a.count > i, let v = Double(a[i]) else { fail("missing number at \(i)") }; return v }
func post(_ e: CGEvent?) { e?.post(tap: .cghidEventTap) }
func needInput() { if !AXIsProcessTrusted() { fail("Accessibility permission is missing: System Settings > Privacy & Security > Accessibility, then allow the app running WorkMate.", 3) } }
func mouse(_ t: CGEventType, _ p: CGPoint, _ b: CGMouseButton, _ clicks: Int64 = 1) {
  let e = CGEvent(mouseEventSource: nil, mouseType: t, mouseCursorPosition: p, mouseButton: b)
  e?.setIntegerValueField(.mouseEventClickState, value: clicks); post(e)
}
let keys: [String: CGKeyCode] = ["a":0,"s":1,"d":2,"f":3,"h":4,"g":5,"z":6,"x":7,"c":8,"v":9,"b":11,"q":12,"w":13,"e":14,"r":15,"y":16,"t":17,"1":18,"2":19,"3":20,"4":21,"6":22,"5":23,"9":25,"7":26,"8":28,"0":29,"o":31,"u":32,"i":34,"p":35,"l":37,"j":38,"k":40,"n":45,"m":46,
  "return":36,"enter":36,"tab":48,"space":49,"delete":51,"backspace":51,"escape":53,"esc":53,"left":123,"right":124,"down":125,"up":126,"home":115,"end":119,"pageup":116,"pagedown":121,"forwarddelete":117]
guard a.count > 1 else { fail("usage: wm-input screen|pos|move|click|type|key|scroll") }
switch a[1] {
case "screen": let b = CGDisplayBounds(CGMainDisplayID()); print("\(Int(b.width)) \(Int(b.height))")
case "pos": let p = CGEvent(source: nil)!.location; print("\(Int(p.x)) \(Int(p.y))")
case "trusted": print(AXIsProcessTrusted() ? "yes" : "no")
case "move": needInput(); mouse(.mouseMoved, CGPoint(x: num(2), y: num(3)), .left)
case "click":
  needInput()
  let p = CGPoint(x: num(2), y: num(3)); let right = a.count > 4 && a[4] == "right"; let n = a.count > 5 ? max(1, min(3, Int(a[5]) ?? 1)) : 1
  mouse(.mouseMoved, p, .left); usleep(50000)
  for i in 1...n { mouse(right ? .rightMouseDown : .leftMouseDown, p, right ? .right : .left, Int64(i)); usleep(30000); mouse(right ? .rightMouseUp : .leftMouseUp, p, right ? .right : .left, Int64(i)); usleep(60000) }
case "type":
  needInput()
  guard a.count > 2 else { fail("missing text") }
  let u = Array(a[2].utf16); var i = 0
  while i < u.count { var chunk = Array(u[i..<min(i + 16, u.count)]); i += 16
    for down in [true, false] { let e = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: down); e?.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: &chunk); post(e) }
    usleep(15000) }
case "key":
  needInput()
  guard a.count > 2 else { fail("missing key") }
  var flags = CGEventFlags(); var code: CGKeyCode? = nil
  for part in a[2].lowercased().split(separator: "+").map(String.init) {
    switch part { case "cmd", "command": flags.insert(.maskCommand); case "ctrl", "control": flags.insert(.maskControl)
    case "alt", "option": flags.insert(.maskAlternate); case "shift": flags.insert(.maskShift)
    default: guard let c = keys[part] else { fail("unknown key: \(part)") }; code = c } }
  guard let k = code else { fail("no key in combo") }
  for down in [true, false] { let e = CGEvent(keyboardEventSource: nil, virtualKey: k, keyDown: down); e?.flags = flags; post(e) }
case "scroll": needInput(); post(CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 1, wheel1: Int32(num(2)), wheel2: 0, wheel3: 0))
default: fail("unknown command \(a[1])")
}
`;

/** Compile the helper once per source version. */
export async function helperPath() {
  const hash = crypto.createHash("sha256").update(HELPER_SOURCE).digest("hex").slice(0, 12);
  const dir = path.join(userDir(), "bin");
  const bin = path.join(dir, `wm-input-${hash}`);
  if (fs.existsSync(bin)) return bin;
  if (process.platform !== "darwin") throw new ToolError("computer use is only available on macOS");
  fs.mkdirSync(dir, { recursive: true });
  const src = path.join(dir, `wm-input-${hash}.swift`);
  fs.writeFileSync(src, HELPER_SOURCE);
  try {
    await run("swiftc", ["-O", "-o", `${bin}.tmp`, src], { timeout: 180000 });
  } catch (err) {
    throw new ToolError(`could not compile the input helper (needs Xcode command line tools): ${String(err.stderr || err.message).slice(0, 400)}`);
  }
  fs.renameSync(`${bin}.tmp`, bin);
  return bin;
}

async function helper(...args) {
  try {
    const { stdout } = await run(await helperPath(), args.map(String), { timeout: 15000 });
    return stdout.trim();
  } catch (err) {
    throw new ToolError(String(err.stderr || err.message).trim().slice(0, 400));
  }
}

export class Computer {
  constructor() { this.scale = null; }

  async screenshot() {
    if (process.platform !== "darwin") throw new ToolError("computer use is only available on macOS");
    const [pw, ph] = (await helper("screen")).split(" ").map(Number);
    const file = path.join(os.tmpdir(), `workmate-shot-${process.pid}-${Date.now()}.jpg`);
    try {
      await run("screencapture", ["-x", "-m", "-t", "jpg", file], { timeout: 15000 });
      if (!fs.existsSync(file) || fs.statSync(file).size === 0) throw new ToolError("screenshot failed: grant Screen Recording permission to the app running WorkMate (System Settings > Privacy & Security > Screen Recording)");
      await run("sips", ["-Z", String(SHOT_MAX), file], { timeout: 15000 });
      const { stdout } = await run("sips", ["-g", "pixelWidth", "-g", "pixelHeight", file]);
      const w = Number(stdout.match(/pixelWidth: (\d+)/)[1]);
      const h = Number(stdout.match(/pixelHeight: (\d+)/)[1]);
      this.scale = { x: pw / w, y: ph / h, w, h };
      return { text: `screenshot ${w}x${h} pixels; use coordinates in this image`, images: [`data:image/jpeg;base64,${fs.readFileSync(file).toString("base64")}`] };
    } finally {
      fs.rmSync(file, { force: true });
    }
  }

  /** Map image pixels from the last screenshot to screen points. */
  point(x, y) {
    if (!this.scale) throw new ToolError("take a computer_screenshot first so coordinates can be mapped");
    if (!(x >= 0 && y >= 0 && x <= this.scale.w && y <= this.scale.h)) throw new ToolError(`(${x}, ${y}) is outside the ${this.scale.w}x${this.scale.h} screenshot`);
    return [Math.round(x * this.scale.x), Math.round(y * this.scale.y)];
  }

  async click(x, y, button = "left", count = 1) { const [px, py] = this.point(x, y); await helper("click", px, py, button, count); return `clicked ${button} ×${count} at (${x}, ${y})`; }
  async type(text) { await helper("type", text); return `typed ${text.length} characters`; }
  async key(combo) { await helper("key", combo); return `pressed ${combo}`; }
  async scroll(amount) { await helper("scroll", amount); return `scrolled ${amount}`; }
}

const obj = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: false });

export function computerTools(computer) {
  return [
    { name: "computer_screenshot", access: "write", description: "Capture the main screen (sent to the model as an image). Coordinates for other computer_* tools are in this image's pixels.", parameters: obj({}), run: () => computer.screenshot() },
    { name: "computer_click", access: "write", description: "Click at (x, y) in the latest screenshot's pixels.", parameters: obj({ x: { type: "number" }, y: { type: "number" }, button: { type: "string", enum: ["left", "right"] }, count: { type: "integer", description: "1 = click, 2 = double-click" } }, ["x", "y"]), run: ({ x, y, button, count }) => computer.click(x, y, button, count) },
    { name: "computer_type", access: "write", description: "Type text at the current focus. Never type passwords or payment details.", parameters: obj({ text: { type: "string" } }, ["text"]), run: ({ text }) => computer.type(text) },
    { name: "computer_key", access: "write", description: "Press a key or combination, e.g. return, tab, escape, cmd+c, cmd+shift+t.", parameters: obj({ combo: { type: "string" } }, ["combo"]), run: ({ combo }) => computer.key(combo) },
    { name: "computer_scroll", access: "write", description: "Scroll by lines: positive up, negative down.", parameters: obj({ amount: { type: "integer" } }, ["amount"]), run: ({ amount }) => computer.scroll(amount) },
  ];
}
