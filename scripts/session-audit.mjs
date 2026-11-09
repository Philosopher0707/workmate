#!/usr/bin/env node
// Audit your WorkMate sessions now: node scripts/session-audit.mjs [--days 7]
// Prints the report and writes ~/.workmate/logs/audit-YYYY-MM-DD.md (the daemon also does this daily).
import { writeAudit, auditMarkdown } from "../src/audit.js";
const i = process.argv.indexOf("--days");
const r = writeAudit({ days: i > 0 ? Number(process.argv[i + 1]) : 7 });
process.stdout.write(auditMarkdown(r));
