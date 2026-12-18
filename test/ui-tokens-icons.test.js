// UI upgrade slice 1 (design 2026-12-14, knowledge/design-2026-12-14/): colour tokens for "needs you" / Plan / Ask in
// both themes with readable contrast, SVG icons instead of emoji in the page chrome, and an icon in the tab.
// Static checks on public/index.html; the rendered page is checked by scripts/ui-check-icons.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const html = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public", "index.html"), "utf8");
const lightBlock = html.match(/:root \{([^}]*)\}/)[1];
const darkBlock = html.match(/@media \(prefers-color-scheme: dark\) \{\s*:root \{([^}]*)\}/)[1];
const tokens = (block) => Object.fromEntries([...block.matchAll(/--([a-z-]+):\s*(#[0-9a-f]{6})/gi)].map((m) => [m[1], m[2]]));
const light = tokens(lightBlock), dark = tokens(darkBlock);

function lum(hex) {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((x) => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}
const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

const NEW = ["plan", "plan-soft", "ask", "ask-soft", "accent-soft", "ok-soft", "bad-soft"];

test("the new colour tokens exist in the light and the dark theme", () => {
  for (const t of NEW) {
    assert.ok(light[t], `light theme lacks --${t}`);
    assert.ok(dark[t], `dark theme lacks --${t}`);
  }
});

test("state colours stay readable as text on the page, on panels and on their own tint (WCAG AA 4.5:1)", () => {
  for (const [name, theme] of [["light", light], ["dark", dark]]) {
    for (const fg of ["plan", "ask", "accent", "ok", "bad"]) {
      for (const bg of ["bg", "panel", `${fg}-soft`]) {
        const r = contrast(theme[fg], theme[bg]);
        assert.ok(r >= 4.5, `${name}: --${fg} on --${bg} is ${r.toFixed(2)}:1`);
      }
    }
  }
});

test("the sidebar surface and muted text stay readable in both themes (design 2026-12-18)", () => {
  for (const [name, theme] of [["light", light], ["dark", dark]]) {
    assert.ok(theme.side, `${name} theme lacks --side`);
    for (const fg of ["ink", "muted", "accent", "plan", "ok", "bad"]) {
      const r = contrast(theme[fg], theme.side);
      assert.ok(r >= 4.5, `${name}: --${fg} on --side is ${r.toFixed(2)}:1`);
    }
    for (const bg of ["bg", "panel", "code"]) {
      const r = contrast(theme.muted, theme[bg]);
      assert.ok(r >= 4.5, `${name}: --muted on --${bg} is ${r.toFixed(2)}:1`);
    }
  }
});

test("no literal amber is left where the --plan token belongs", () => {
  assert.equal(/#d68a00/i.test(html), false);
});

test("the tab has an icon (no 404 for /favicon.ico)", () => {
  assert.match(html, /<link rel="icon"[^>]*href="data:image\/svg\+xml,/);
});

test("the page chrome uses SVG icons; emoji left only where later slices replace them", () => {
  for (const id of ["i-folder", "i-gear", "i-user", "i-pin", "i-play", "i-plus", "i-shield", "i-send", "i-stop"]) assert.ok(html.includes(`<symbol id="${id}"`), `missing ${id}`);
  // Ratchet (2026-12-14, after slice 4): only two pictographs are left, and both are data, not icons. ⏰ marks
  // automation task titles (the server writes it); ❌ is part of the pattern that finds FAIL lines in a run's output.
  // Never grow this list.
  const ALLOWED = new Set(["⏰", "❌"]);
  const found = new Set(html.match(/\p{Extended_Pictographic}/gu) || []);
  const extra = [...found].filter((c) => !ALLOWED.has(c));
  assert.deepEqual(extra, [], `pictographs used as icons: ${extra.join(" ")}`);
  for (const gone of ["📁", "📌", "◉", "◑", "🔒", "⚡", "⚠", "🧠", "🤖", "📝", "👁"]) assert.equal(html.includes(gone), false, `${gone} is back`);
});

test("browser checks assert on elements, not on emoji (they broke three times on 2026-12-14 when glyphs became icons)", () => {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts");
  const bad = [];
  for (const f of fs.readdirSync(dir).filter((n) => /^(ui-check|audit)-.*\.mjs$/.test(n))) {
    fs.readFileSync(path.join(dir, f), "utf8").split("\n").forEach((line, i) => {
      const hit = line.match(/\p{Extended_Pictographic}/gu)?.filter((c) => c !== "⏰"); // ⏰ is data: automation task titles
      if (hit?.length) bad.push(`${f}:${i + 1} ${hit.join("")}`);
    });
  }
  assert.deepEqual(bad, [], `assert on an element or class instead:\n${bad.join("\n")}`);
});

test("a browser script changes HOME only after Chrome has started (2026-12-18: under a made-up HOME Chrome hung on load)", () => {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts");
  const bad = [];
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith(".mjs"))) {
    const src = fs.readFileSync(path.join(dir, f), "utf8");
    if (!src.includes("BrowserSession")) continue;
    const home = src.search(/process\.env\.HOME\s*=/), started = src.search(/\.ensure\(\)|\.navigate\(/);
    if (home >= 0 && (started < 0 || home < started)) bad.push(f);
  }
  assert.deepEqual(bad, [], `set HOME after b.ensure(): Chrome needs the real home (keychain) — ${bad.join(", ")}`);
});
