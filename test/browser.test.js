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
