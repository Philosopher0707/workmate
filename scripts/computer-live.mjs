#!/usr/bin/env node
// Live end-to-end check of computer use through the RUNNING app (its own permissions, its model, its tools):
// opens a throwaway TextEdit document, asks WorkMate to type a phrase into it and save with cmd+s, approves only
// computer_* calls (everything else is declined), then checks the file on disk. The task is on Auto-approve ("Allow
// everything in this task"), so the check fails if any computer action still asks. Uses the screen: run it only when
// nobody is working on the Mac.
//   node scripts/computer-live.mjs [--model <id>]
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { connectDaemon } from "./lib/daemon-client.mjs";

const PHRASE = `WorkMate computer use ${Date.now() % 100000}`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wm-cu-live-"));
const file = path.join(dir, "cu-live.txt");
fs.writeFileSync(file, "");
const modelArg = process.argv.indexOf("--model");
const d = await connectDaemon({ timeoutMs: 8 * 60000 });
const status = await (await d.call("/api/computer")).json();
if (!status.screen || !status.input) { console.error(`FAIL permissions: ${status.problems?.join(" ") || status.reason}`); process.exit(1); }

execFileSync("open", ["-a", "TextEdit", file]);
await new Promise((r) => setTimeout(r, 2500));
execFileSync("osascript", ["-e", 'tell application "TextEdit" to activate']);

const t = await d.createTask({ title: "computer use live check", ...(modelArg > 0 ? { engine: "workmate", model: process.argv[modelArg + 1] } : {}) });
await d.call(`/api/sessions/${t.id}`, { method: "PATCH", body: JSON.stringify({ approvalMode: "auto" }) });
const calls = [];
let asked = 0;
let ok = false;
try {
  const r = await d.send(t.id, `A TextEdit window with an empty document named cu-live.txt is in front on the screen. Using the computer tools only: take a screenshot, click inside the document's text area, type exactly: ${PHRASE}\nthen press cmd+s to save. Take a final screenshot and say in one sentence what the document shows.`, {
    mode: "agent",
    onEvent: async (e) => {
      if (e.type === "tool_result" && String(e.name).startsWith("computer_")) calls.push(`${e.name} ${e.ok ? "ok" : `FAILED: ${String(e.output).slice(0, 200)}`}`);
      if (e.type !== "approval") return;
      asked++;
      const allow = String(e.name).startsWith("computer_");
      await d.call("/api/approvals", { method: "POST", body: JSON.stringify({ pendingId: e.pendingId, value: allow }) });
    },
  });
  const text = fs.readFileSync(file, "utf8");
  ok = text.includes(PHRASE) && asked === 0;
  console.log(`approvals asked on Auto-approve: ${asked} (expected 0)`);
  console.log(`calls:\n  ${calls.join("\n  ") || "(none)"}`);
  console.log(`outcome: ${r.outcome}; models: ${r.models.join(", ") || "-"}; errors: ${r.errors.join(" | ") || "none"}`);
  console.log(`answer: ${String(r.text).slice(0, 300)}`);
  console.log(`${ok ? "PASS" : "FAIL"} file on disk ${ok ? "holds" : "does not hold"} the phrase (got ${JSON.stringify(text.slice(0, 120))})`);
} finally {
  try { execFileSync("osascript", ["-e", 'tell application "TextEdit" to close (every document whose name is "cu-live.txt") saving no']); } catch { /* already closed */ }
  await d.removeTask(t.id).catch(() => {});
  fs.rmSync(dir, { recursive: true, force: true });
}
process.exit(ok ? 0 : 1);
