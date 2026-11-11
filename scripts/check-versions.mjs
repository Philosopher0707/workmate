#!/usr/bin/env node
// Is the Electron inside WorkMate (and the Chrome the agent drives) current? node scripts/check-versions.mjs
import { refreshVersions, versionFindings } from "../src/versions.js";
const rec = await refreshVersions({ force: true });
console.log("installed:", JSON.stringify(rec.installed), "| newest:", JSON.stringify(rec.latest), rec.error ? `| error: ${rec.error}` : "");
const f = versionFindings(rec);
for (const x of f) console.log(`${x.level.toUpperCase()} ${x.title}: ${x.detail}`);
if (!f.length) console.log("current");
process.exit(f.some((x) => x.level === "error") ? 1 : 0);
