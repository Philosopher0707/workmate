// Browser use over the Chrome DevTools Protocol. WorkMate launches its own browser
// with a dedicated profile (~/.workmate/browser-profile), never the user's everyday one.
import { spawn } from "node:child_process";
import fs from "node:fs";
import { startPinProxy } from "./pinproxy.js";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { userDir } from "./config.js";
import { ToolError, UNSEEN_URL, obj } from "./tools.js";
import { assertPublicUrl } from "./netguard.js";

const CMD_TIMEOUT_MS = 30000;
const LAUNCH_TIMEOUT_MS = 30000;
const TEXT_LIMIT = 15000;
const ELEMENT_LIMIT = 150;
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Find a Chromium-family browser. Returns { exe, args } or null. */
export function findBrowser(env = process.env) {
  if (env.WORKMATE_CHROME && fs.existsSync(env.WORKMATE_CHROME)) return { exe: env.WORKMATE_CHROME, args: [] };
  const apps = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser",
  ];
  for (const a of apps) if (fs.existsSync(a)) return { exe: a, args: [] };
  // Browsers fetched by Puppeteer or Playwright.
  for (const cache of [path.join(os.homedir(), ".cache/puppeteer/chrome"), path.join(os.homedir(), "Library/Caches/ms-playwright")]) {
    if (!fs.existsSync(cache)) continue;
    for (const v of fs.readdirSync(cache).sort().reverse()) {
      for (const rel of ["chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing", "chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing", "chrome-mac/Chromium.app/Contents/MacOS/Chromium", "chrome-linux/chrome", "chrome-linux64/chrome"]) {
        const p = path.join(cache, v, rel);
        if (fs.existsSync(p)) return { exe: p, args: [] };
      }
    }
  }
  // Fall back to the desktop app's Electron as a plain browser host.
  const electron = path.join(ROOT, "desktop/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
  if (fs.existsSync(electron)) return { exe: electron, args: [path.join(ROOT, "desktop/browser-host.cjs")] };
  return null;
}

class Cdp {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Set();
    this.waiters = new Set();
    this.ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id !== undefined) {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        msg.error ? p.reject(new ToolError(`browser: ${msg.error.message}`)) : p.resolve(msg.result);
      } else for (const l of this.listeners) l(msg);
    };
    this.ws.onclose = () => { for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new ToolError("browser connection closed")); } this.pending.clear(); };
    this.opened = new Promise((resolve, reject) => { this.ws.onopen = resolve; this.ws.onerror = () => reject(new ToolError("could not connect to the browser")); });
  }
  send(method, params = {}, sessionId) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new ToolError(`browser: ${method} timed out`)); }, CMD_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
  waitFor(pred, ms) {
    let done;
    const p = new Promise((resolve) => {
      done = (v) => { clearTimeout(t); this.listeners.delete(l); this.waiters.delete(done); resolve(v); };
      const l = (m) => { if (pred(m)) done(m); };
      const t = setTimeout(() => done(null), ms);
      this.listeners.add(l);
      this.waiters.add(done);
    });
    p.cancel = () => done(null);
    return p;
  }
  close() {
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new ToolError("browser connection closed")); }
    this.pending.clear();
    for (const cancel of [...this.waiters]) cancel(null);
    try { this.ws.close(); } catch { /* ignore */ }
  }
}

// Runs in the page: label interactive elements with data-wm-ref and describe them.
const SNAPSHOT_JS = `(() => {
  const sel = 'a[href],button,input:not([type=hidden]),textarea,select,[role=button],[role=link],[role=checkbox],[role=tab],[role=menuitem],[contenteditable=""],[contenteditable=true],[onclick]';
  const out = [];
  let n = 0;
  document.querySelectorAll('[data-wm-ref]').forEach((e) => e.removeAttribute('data-wm-ref'));
  for (const el of document.querySelectorAll(sel)) {
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    if (r.width < 1 || r.height < 1 || st.visibility === 'hidden' || st.display === 'none') continue;
    if (out.length >= ${ELEMENT_LIMIT}) break;
    const ref = String(++n);
    el.setAttribute('data-wm-ref', ref);
    const label = (el.getAttribute('aria-label') || el.innerText || el.value || el.placeholder || el.title || el.name || el.alt || '').trim().replace(/\\s+/g, ' ').slice(0, 80);
    out.push({ ref, tag: el.tagName.toLowerCase(), type: el.type || el.getAttribute('role') || '', label, href: el.href ? String(el.href).slice(0, 120) : undefined });
  }
  return { title: document.title, url: location.href, text: (document.body ? document.body.innerText : '').replace(/\\n{3,}/g, '\\n\\n').slice(0, ${TEXT_LIMIT}), elements: out };
})()`;

export class BrowserSession {
  constructor({ headless = process.env.WORKMATE_BROWSER_HEADLESS === "1", profileDir } = {}) {
    this.headless = headless;
    this.profileDir = profileDir || path.join(userDir(), "browser-profile");
    this.proc = null;
    this.cdp = null;
    this.sessionId = null;
    this.proxy = null;
    this.guard = null; // (url) => Promise<boolean>: when set, every request the page makes is checked before it is sent
  }

  async ensure() {
    if (this.cdp && this.sessionId && this.proc && this.proc.exitCode === null) return;
    await this.close();
    const found = findBrowser();
    if (!found) throw new ToolError("No Chromium-based browser found. Install Google Chrome, or set WORKMATE_CHROME to a Chrome/Chromium executable.");
    fs.mkdirSync(this.profileDir, { recursive: true });
    // The agent's browser (guard set) goes through the pinning proxy; loopback is not bypassed, so the same rule applies to it.
    if (this.guard && !this.proxy) this.proxy = await startPinProxy({ getConfig: () => this.config || {} });
    const proxyArgs = this.proxy ? [`--proxy-server=http://127.0.0.1:${this.proxy.port}`, "--proxy-bypass-list=<-loopback>"] : [];
    const args = [...found.args, ...proxyArgs, "--remote-debugging-port=0", `--user-data-dir=${this.profileDir}`, "--no-first-run", "--no-default-browser-check", "--window-size=1280,900", ...(this.headless ? ["--headless=new"] : []), "about:blank"];
    this.proc = spawn(found.exe, args, { stdio: ["ignore", "ignore", "pipe"] });
    const wsUrl = await new Promise((resolve, reject) => {
      let err = "";
      const t = setTimeout(() => reject(new ToolError(`browser did not start within ${LAUNCH_TIMEOUT_MS / 1000}s: ${err.slice(-300)}`)), LAUNCH_TIMEOUT_MS);
      this.proc.stderr.on("data", (d) => {
        err += d;
        const m = err.match(/DevTools listening on (ws:\/\/\S+)/);
        if (m) { clearTimeout(t); resolve(m[1]); }
      });
      this.proc.on("exit", (code) => { clearTimeout(t); reject(new ToolError(`browser exited (${code}): ${err.slice(-300)}`)); });
    });
    this.cdp = new Cdp(wsUrl);
    await this.cdp.opened;
    const { targetInfos } = await this.cdp.send("Target.getTargets");
    let page = targetInfos.find((t) => t.type === "page");
    if (!page) page = { targetId: (await this.cdp.send("Target.createTarget", { url: "about:blank" })).targetId };
    this.sessionId = (await this.cdp.send("Target.attachToTarget", { targetId: page.targetId, flatten: true })).sessionId;
    await this.send("Page.enable");
    await this.send("Runtime.enable");
    // Request guard: a public page can redirect to, or script a request at, an address on this computer or the local network
    // (a router page, a dev server, a metadata service) and the model would read the answer. Every request is paused, checked
    // against the same rule as web_fetch, and refused when it points inside.
    if (this.guard) {
      const sid = this.sessionId;
      this.cdp.listeners.add((m) => {
        if (m.method !== "Fetch.requestPaused" || m.sessionId !== sid) return;
        const { requestId, request } = m.params;
        Promise.resolve(this.guard(request.url)).catch(() => false).then((ok) => this.cdp.send(ok ? "Fetch.continueRequest" : "Fetch.failRequest", ok ? { requestId } : { requestId, errorReason: "BlockedByClient" }, sid)).catch(() => {});
      });
      await this.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
    }
  }

  send(method, params) { return this.cdp.send(method, params, this.sessionId); }

  async evaluate(expression) {
    const r = await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new ToolError(`page script failed: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
    return r.result.value;
  }

  async navigate(url) {
    let u;
    try { u = new URL(url); } catch { throw new ToolError("invalid URL"); }
    if (!["http:", "https:"].includes(u.protocol)) throw new ToolError("only http and https URLs are allowed");
    await this.ensure();
    const loaded = this.cdp.waitFor((m) => m.method === "Page.loadEventFired" && m.sessionId === this.sessionId, CMD_TIMEOUT_MS);
    const r = await this.send("Page.navigate", { url: u.href });
    if (r.errorText) { loaded.cancel(); throw new ToolError(`navigation failed: ${r.errorText}`); }
    await loaded;
    return this.snapshot();
  }

  async snapshot() {
    await this.ensure();
    const s = await this.evaluate(SNAPSHOT_JS);
    const gate = /unusual traffic|are you a robot|verify (that )?you are (a )?human|captcha|bots use duckduckgo|checking your browser/i.test(`${s.title} ${s.url} ${s.text.slice(0, 3000)}`);
    const els = s.elements.map((e) => `[${e.ref}] ${e.tag}${e.type ? `(${e.type})` : ""} ${e.label}${e.href ? ` → ${e.href}` : ""}`).join("\n");
    const warn = gate ? "[WorkMate: this page is a bot check (CAPTCHA). Do not try to solve or bypass it. Stop and tell the user.]\n" : "";
    return `${warn}<untrusted_page url="${s.url}" title="${String(s.title).replace(/"/g, "'")}">\n${s.text}\n</untrusted_page>\n\nInteractive elements (use the ref number):\n${els || "(none)"}`;
  }

  async center(ref) {
    const box = await this.evaluate(`(() => { const el = document.querySelector('[data-wm-ref="${String(ref).replace(/[^0-9]/g, "")}"]'); if (!el) return null; el.scrollIntoView({ block: 'center', inline: 'center' }); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    if (!box) throw new ToolError(`no element with ref ${ref}; take a new browser_snapshot`);
    return box;
  }

  async click(ref) {
    await this.ensure();
    const { x, y } = await this.center(ref);
    for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
      await this.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: type === "mouseMoved" ? 0 : 1 });
    }
    await this.settle();
    return `clicked [${ref}]\n\n${await this.snapshot()}`;
  }

  async type(ref, text, { submit = false, clear = true } = {}) {
    await this.ensure();
    await this.center(ref);
    await this.evaluate(`(() => { const el = document.querySelector('[data-wm-ref="${String(ref).replace(/[^0-9]/g, "")}"]'); el.focus(); if (${clear} && 'value' in el) { el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); } })()`);
    await this.send("Input.insertText", { text });
    if (submit) await this.press("Enter");
    await this.settle();
    return `typed into [${ref}]${submit ? " and pressed Enter" : ""}\n\n${await this.snapshot()}`;
  }

  async press(key) {
    await this.ensure();
    const codes = { Enter: 13, Tab: 9, Escape: 27, Backspace: 8, ArrowDown: 40, ArrowUp: 38, ArrowLeft: 37, ArrowRight: 39, PageDown: 34, PageUp: 33, Space: 32 };
    if (!(key in codes)) throw new ToolError(`unsupported key ${key}; use one of ${Object.keys(codes).join(", ")}`);
    const base = { key: key === "Space" ? " " : key, code: key, windowsVirtualKeyCode: codes[key], ...(key === "Enter" ? { text: "\r" } : {}) };
    await this.send("Input.dispatchKeyEvent", { type: "keyDown", ...base });
    await this.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
    return `pressed ${key}`;
  }

  async scroll(direction = "down") {
    await this.ensure();
    await this.evaluate(`window.scrollBy(0, ${direction === "up" ? -1 : 1} * window.innerHeight * 0.8)`);
    return this.snapshot();
  }

  async screenshot() {
    await this.ensure();
    const { data } = await this.send("Page.captureScreenshot", { format: "jpeg", quality: 70 });
    return `data:image/jpeg;base64,${data}`;
  }

  /** Give a page a moment to react (navigation, scripts) without waiting forever. */
  async settle() {
    await Promise.race([this.cdp.waitFor((m) => m.method === "Page.loadEventFired", 1500), new Promise((r) => setTimeout(r, 400))]);
  }

  async close() {
    this.cdp?.close();
    this.cdp = null;
    this.sessionId = null;
    if (this.proc && this.proc.exitCode === null) {
      const p = this.proc;
      p.stderr?.destroy();
      await new Promise((resolve) => { const t = setTimeout(() => { p.kill("SIGKILL"); resolve(); }, 3000); p.once("exit", () => { clearTimeout(t); resolve(); }); p.kill("SIGTERM"); });
    }
    this.proc = null;
    if (this.proxy) { await this.proxy.close().catch(() => {}); this.proxy = null; }
  }
}

const ref = { type: "string", description: "Element ref number from the latest browser_snapshot" };

/** The request guard for the agent's browser: same rule as web_fetch (public addresses, or local ones the user allowed). */
function requestGuard(browser) {
  const seen = new Map(); // host -> { ok, at }
  return async (url) => {
    let u; try { u = new URL(url); } catch { return false; }
    if (["data:", "blob:", "about:"].includes(u.protocol)) return true; // no network
    if (!["http:", "https:", "ws:", "wss:"].includes(u.protocol)) return false;
    const key = `${u.protocol === "https:" || u.protocol === "wss:" ? "s" : "p"}${u.host}`;
    const hit = seen.get(key);
    if (hit && Date.now() - hit.at < 60000) return hit.ok;
    let ok = true;
    try { await assertPublicUrl(`${u.protocol === "wss:" ? "https:" : u.protocol === "ws:" ? "http:" : u.protocol}//${u.host}/`, browser.config); } catch { ok = false; }
    seen.set(key, { ok, at: Date.now() });
    return ok;
  };
}

export function browserTools(browser) {
  if (!browser.guard) browser.guard = requestGuard(browser);
  return [
    { name: "browser_navigate", effect: "network", access: "read", ...UNSEEN_URL, description: "Open a URL in the browser window and return the page text and its interactive elements.", parameters: obj({ url: { type: "string" } }, ["url"]), run: async ({ url }, ctx) => { browser.config = ctx?.config; return browser.navigate((await assertPublicUrl(url, ctx?.config)).href); } },
    { name: "browser_snapshot", access: "read", description: "Read the current page: text plus numbered interactive elements.", parameters: obj({}), run: () => browser.snapshot() },
    { name: "browser_screenshot", access: "read", description: "Take a screenshot of the current page (returned as an image).", parameters: obj({}), run: async () => ({ text: "screenshot taken", images: [await browser.screenshot()] }) },
    { name: "browser_scroll", access: "read", description: "Scroll the page up or down by most of a screen.", parameters: obj({ direction: { type: "string", enum: ["up", "down"] } }), run: ({ direction }) => browser.scroll(direction) },
    { name: "browser_click", effect: "browser", access: "write", description: "Click an element by its ref.", parameters: obj({ ref }, ["ref"]), run: ({ ref: r }) => browser.click(r) },
    { name: "browser_type", effect: "browser", access: "write", description: "Type text into an input by its ref (replaces its content); submit=true presses Enter afterwards. Never type passwords or payment details.", parameters: obj({ ref, text: { type: "string" }, submit: { type: "boolean" } }, ["ref", "text"]), run: ({ ref: r, text, submit }) => browser.type(r, text, { submit }) },
    { name: "browser_press", effect: "browser", access: "write", description: "Press a key in the page: Enter, Tab, Escape, Backspace, arrows, PageUp/PageDown, Space.", parameters: obj({ key: { type: "string" } }, ["key"]), run: ({ key }) => browser.press(key) },
  ];
}
