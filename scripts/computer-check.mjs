#!/usr/bin/env node
// Live check of computer use through the RUNNING app: what macOS allows the app right now (Screen Recording,
// Accessibility, locked screen), read by the app's own helper, so the answer is about WorkMate.app and not about
// the terminal running this script (TCC grants belong to the app that asks).
//   node scripts/computer-check.mjs            print the state
//   node scripts/computer-check.mjs --ok       also exit 1 when anything blocks computer use
import { connectDaemon } from "./lib/daemon-client.mjs";

const d = await connectDaemon({ timeoutMs: 90000 });
const res = await d.call("/api/computer");
if (!res.ok) { console.error(`GET /api/computer: HTTP ${res.status} (is the deployed app older than this check?)`); process.exit(2); }
const s = await res.json();
console.log(`app ${d.url}`);
if (!s.available) { console.log(`not available: ${s.reason}`); process.exit(process.argv.includes("--ok") ? 1 : 0); }
console.log(`screen recording: ${s.screen ? "allowed" : "REFUSED"}; accessibility: ${s.input ? "allowed" : "REFUSED"}; locked: ${s.locked}; asleep: ${s.asleep}; screen ${s.w}x${s.h} points`);
for (const p of s.problems) console.log(`- ${p}`);
process.exit(process.argv.includes("--ok") && s.problems.length ? 1 : 0);
