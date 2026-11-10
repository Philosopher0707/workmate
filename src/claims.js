// Claim checker. An answer that says "I created report.md" is a claim; the disk is the evidence. Before a turn ends,
// the files the answer says it wrote are looked up in the workspace. Missing ones are reported back to the agent once,
// so it either does the work or corrects the answer. Only file claims with an action verb in the same sentence count,
// and only paths inside the workspace, so ordinary prose and URLs are left alone.
import fs from "node:fs";
import { resolveInWorkspace } from "./tools.js";

const VERBS = /\b(created|wrote|written|saved|generated|added|exported|produced|updated|modified|edited|appended|rewrote|renamed|moved to|stored|put (?:it|them) in)\b/i;
const EXT = "md|txt|json|jsonl|csv|tsv|html?|css|js|jsx|mjs|cjs|ts|tsx|py|rb|go|rs|java|c|h|cpp|sh|yaml|yml|toml|xml|sql|pdf|docx?|xlsx?|pptx?|png|jpe?g|gif|svg|webp|zip|log|ipynb|env|lock";
const BACKTICK = /`([^`\n]{1,200})`/g;
const BARE = new RegExp(`(?<![\\w/.:~-])((?:[\\w.-]+/)*[\\w.-]+\\.(?:${EXT}))(?![\\w/])`, "gi");

function candidate(token) {
  const t = token.trim().replace(/^\.\//, "").replace(/[),.;:]+$/, "");
  if (!t || /\s/.test(t) || t.includes("://") || /^[~/]/.test(t) || t.includes("*") || t.includes("{{") || t.includes("<")) return null;
  if (!new RegExp(`\\.(?:${EXT})$`, "i").test(t)) return null;
  return t;
}

/** Paths the answer says it wrote that do not exist in the workspace. */
export function missingClaims(answer, workspace) {
  const found = new Set();
  const sentences = String(answer || "").replace(/```[\s\S]*?```/g, " ").split(/(?<=[.!?])\s+|\n+/);
  for (const sentence of sentences) {
    if (!VERBS.test(sentence.replace(BACKTICK, " ").replace(BARE, " "))) continue;
    // a negated or conditional sentence is not a claim ("I did not create", "you can create", "will create")
    const prose = sentence.replace(BACKTICK, " ").replace(BARE, " "); // file names must not trigger the word tests
    if (/\b(not|never|n't|cannot|can't|couldn't|unable|would|will|could|should|can create|to create|if you|want me to|let me|ready to)\b/i.test(prose)) continue;
    for (const m of sentence.matchAll(BACKTICK)) { const c = candidate(m[1]); if (c) found.add(c); }
    for (const m of sentence.replace(BACKTICK, " ").matchAll(BARE)) { const c = candidate(m[1]); if (c) found.add(c); }
  }
  const missing = [];
  for (const rel of [...found].slice(0, 12)) {
    let abs; try { abs = resolveInWorkspace(workspace, rel); } catch { continue; } // outside the workspace: not ours to judge
    if (!fs.existsSync(abs)) missing.push(rel);
  }
  return missing;
}
