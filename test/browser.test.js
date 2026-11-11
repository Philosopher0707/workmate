// Browser use against a real headless Chromium (skipped when none is installed).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tempDirs, httpStub } from "./helpers.js";
import { BrowserSession, browserTools, findBrowser } from "../src/browser.js";

const dirs = tempDirs();
process.env.WORKMATE_ALLOW_PRIVATE_NETWORK = "1"; // the test site is on 127.0.0.1
after(() => dirs.cleanup());
const found = findBrowser();

const PAGE = `<!doctype html><title>Form</title>
<h1>Sign-up sheet</h1>
<input id="name" placeholder="Your name">
<button onclick="document.title = 'Thanks ' + document.getElementById('name').value; document.querySelector('h1').textContent = 'Saved'">Save</button>
<a href="/second">Next page</a>`;

test("navigate, snapshot, type, click and screenshot in a real browser", { skip: found ? false : "no Chromium-based browser found" }, async () => {
  const site = await httpStub((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(req.url === "/second" ? "<title>Second</title><p>Second page</p>" : PAGE);
  });
  const browser = new BrowserSession({ headless: true, profileDir: path.join(dirs.root, "profile") });
  const tools = Object.fromEntries(browserTools(browser).map((t) => [t.name, t]));
  try {
    const snap = await tools.browser_navigate.run({ url: site.url + "/" });
    assert.match(snap, /<untrusted_page url="http:\/\/127\.0\.0\.1:\d+\/" title="Form">/);
    assert.match(snap, /Sign-up sheet/);
    const input = snap.match(/\[(\d+)\] input\(text\) Your name/)[1];
    const button = snap.match(/\[(\d+)\] button\S* Save/)[1];
    await tools.browser_type.run({ ref: input, text: "Ada" });
    const after = await tools.browser_click.run({ ref: button });
    assert.match(after, /title="Thanks Ada"/);
    assert.match(after, /Saved/);
    const link = after.match(/\[(\d+)\] a Next page/)[1];
    assert.match(await tools.browser_click.run({ ref: link }), /Second page/);
    const shot = await tools.browser_screenshot.run({});
    assert.match(shot.images[0], /^data:image\/jpeg;base64,\/9j\//);
    await assert.rejects(tools.browser_click.run({ ref: "999" }), /no element with ref 999/);
    await assert.rejects(tools.browser_navigate.run({ url: "file:///etc/passwd" }), /only http and https/);
    assert.ok(fs.existsSync(path.join(dirs.root, "profile")), "a dedicated profile is used");
  } finally {
    await browser.close();
    await site.close();
  }
  assert.equal(browser.proc, null, "the browser process is gone after close");
});

test("the agent's browser refuses a redirect or a script request that points at an address on this computer", { skip: found ? false : "no Chromium-based browser found" }, async () => {
  delete process.env.WORKMATE_ALLOW_PRIVATE_NETWORK; // from here the guard must apply as in real use
  const internal = await httpStub((req, res) => { res.writeHead(200, { "content-type": "text/html" }); res.end("<title>INTERNAL</title><p>router admin secret</p>"); });
  const iport = new URL(internal.url).port;
  // The "public" site: allowed by config (the one local address the user listed), but it redirects and scripts at the internal one.
  const site = await httpStub((req, res) => {
    if (req.url === "/redirect") { res.writeHead(302, { location: `http://127.0.0.1:${iport}/` }); return res.end(); }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<title>Public</title><p id="r">waiting</p><script>fetch("http://127.0.0.1:${iport}/").then(r => r.text()).then(t => { document.getElementById("r").textContent = "LEAK:" + t; }).catch(() => { document.getElementById("r").textContent = "blocked"; });</script>`);
  });
  const sport = new URL(site.url).port;
  const browser = new BrowserSession({ headless: true, profileDir: path.join(dirs.root, "profile-guard") });
  const tools = Object.fromEntries(browserTools(browser).map((t) => [t.name, t]));
  const ctx = { config: { localOrigins: `127.0.0.1:${sport}` } };
  try {
    const page = await tools.browser_navigate.run({ url: site.url + "/" }, ctx);
    await new Promise((r) => setTimeout(r, 800));
    const after = await tools.browser_snapshot.run({}, ctx);
    assert.doesNotMatch(page + after, /router admin secret|LEAK:/, "the script request to the internal address never completed");
    assert.match(after, /blocked/);
    await assert.rejects(() => tools.browser_navigate.run({ url: site.url + "/redirect" }, ctx), /navigation failed|ERR_BLOCKED/i, "a redirect to the internal address is refused");
    const still = await tools.browser_snapshot.run({}, ctx);
    assert.doesNotMatch(still, /router admin secret/);
  } finally { await browser.close(); await site.close(); await internal.close(); process.env.WORKMATE_ALLOW_PRIVATE_NETWORK = "1"; }
});
