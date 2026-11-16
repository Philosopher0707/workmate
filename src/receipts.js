// Receipts: checks WorkMate runs itself to decide whether a step really happened. A model's "done" is a claim; a receipt
// is a file that exists and is fresh, a local URL that answers, a command that exits 0. A file can be typed by an agent with
// a shell, so for anything that matters prefer a `command` receipt: WorkMate runs the proof itself. A playbook step counts as done
// only when its receipt verifies. Every check is read-only except `command`, which needs the same approval as bash.
import fs from "node:fs";
import { resolveInWorkspace, runShell } from "./tools.js";
import { isAllowedLocal, assertPublicUrl } from "./netguard.js";
import { safeRegExp, regexProblem, MAX_SUBJECT } from "./safere.js";

const KINDS = ["file", "http", "command"];
const FIELDS = { file: ["file", "fresh_minutes", "contains", "matches", "json", "not_empty", "not_written_by_agent"], http: ["http", "status", "json", "contains"], command: ["command", "exit", "stdout_contains", "timeout_s"] };

/** Substitute {{date}} (UTC), {{local_date}}, {{workspace}}. An unknown variable is an error, not an empty string. */
export function fill(text, { workspace, now = new Date() }) {
  const pad = (n) => String(n).padStart(2, "0");
  const vars = { date: now.toISOString().slice(0, 10), local_date: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`, workspace };
  return String(text).replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k) => { if (!(k in vars)) throw new Error(`unknown variable {{${k}}}`); return vars[k]; });
}

/** Problems with a receipt definition (empty when fine). `expect` is one object or an array of them; all must hold. */
export function validateExpect(expect, where = "expect") {
  const list = Array.isArray(expect) ? expect : [expect];
  if (!list.length || list.length > 8) return [`${where}: one to eight checks`];
  const errors = [];
  list.forEach((e, i) => {
    const at = `${where}[${i}]`;
    if (!e || typeof e !== "object" || Array.isArray(e)) return errors.push(`${at}: must be an object`);
    const kinds = KINDS.filter((k) => k in e);
    if (kinds.length !== 1) return errors.push(`${at}: needs exactly one of ${KINDS.join(", ")}`);
    const kind = kinds[0];
    for (const k of Object.keys(e)) if (!FIELDS[kind].includes(k)) errors.push(`${at}: unknown field "${k}" for a ${kind} check`);
    if (typeof e[kind] !== "string" || !e[kind].trim()) errors.push(`${at}: ${kind} must be a non-empty string`);
    if (e.fresh_minutes !== undefined && !(e.fresh_minutes > 0 && e.fresh_minutes <= 10080)) errors.push(`${at}: fresh_minutes must be 1-10080`);
    if (e.timeout_s !== undefined && !(e.timeout_s >= 1 && e.timeout_s <= 1800)) errors.push(`${at}: timeout_s must be 1-1800`);
    if (e.matches !== undefined) { const why = regexProblem(e.matches); if (why) errors.push(`${at}: matches: ${why}`); else { try { new RegExp(e.matches); } catch { errors.push(`${at}: matches is not a valid regular expression`); } } }
    if (e.json !== undefined && (typeof e.json !== "object" || Array.isArray(e.json) || !e.json)) errors.push(`${at}: json must be an object of path: value`);
  });
  return errors;
}

const dig = (obj, path) => path.split(".").reduce((o, k) => (o != null ? o[k] : undefined), obj);
function checkJson(text, want) {
  let data; try { data = JSON.parse(text); } catch { return "is not valid JSON"; }
  for (const [path, value] of Object.entries(want)) {
    const got = dig(data, path);
    if (JSON.stringify(got) !== JSON.stringify(value)) return `${path} is ${JSON.stringify(got)}, wanted ${JSON.stringify(value)}`;
  }
  return null;
}
function checkText(text, e) {
  if (e.contains !== undefined && !text.includes(e.contains)) return `does not contain ${JSON.stringify(e.contains)}`;
  if (e.matches !== undefined && !safeRegExp(e.matches).test(text.slice(0, MAX_SUBJECT))) return `does not match /${e.matches}/`;
  if (e.json !== undefined) { const j = checkJson(text, e.json); if (j) return j; }
  return null;
}

async function checkOne(e, ctx) {
  const { workspace, config = {}, signal, now = new Date() } = ctx;
  if ("file" in e) {
    const rel = fill(e.file, ctx);
    let abs; try { abs = resolveInWorkspace(workspace, rel); } catch (err) { return { ok: false, evidence: `file ${rel}: ${err.message}` }; }
    let st; try { st = fs.statSync(abs); } catch { return { ok: false, evidence: `file ${rel} does not exist` }; }
    if (!st.isFile()) return { ok: false, evidence: `${rel} is not a file` };
    // A report that is supposed to come from a command is not evidence if the agent typed it with its own file tools.
    if (e.not_written_by_agent && ctx.agentWritten?.has(abs)) return { ok: false, evidence: `file ${rel} was written by the agent's own file tools, not produced by a command, so it proves nothing` };
    if (e.not_empty !== false && st.size === 0) return { ok: false, evidence: `file ${rel} is empty` };
    if (e.fresh_minutes !== undefined) {
      const age = (now.getTime() - st.mtimeMs) / 60000;
      if (age > e.fresh_minutes) return { ok: false, evidence: `file ${rel} is stale: ${Math.round(age)} min old, limit ${e.fresh_minutes}` };
    }
    const text = (e.contains !== undefined || e.matches !== undefined || e.json !== undefined) ? fs.readFileSync(abs, "utf8") : "";
    const why = text ? checkText(text, e) : null;
    return why ? { ok: false, evidence: `file ${rel} ${why}` } : { ok: true, evidence: `file ${rel} (${st.size} bytes, ${Math.round((now.getTime() - st.mtimeMs) / 60000)} min old)` };
  }
  if ("http" in e) {
    const url = fill(e.http, ctx);
    try {
      if (!isAllowedLocal(url, config)) await assertPublicUrl(url, config); // local addresses only when the user allowed them
      const res = await fetch(url, { signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(15000)]), redirect: "manual" });
      const want = e.status ?? 200;
      if (res.status !== want) return { ok: false, evidence: `GET ${url} answered ${res.status}, wanted ${want}` };
      const body = e.json !== undefined || e.contains !== undefined ? (await res.text()).slice(0, 200000) : "";
      const why = body ? checkText(body, e) : null;
      return why ? { ok: false, evidence: `GET ${url} ${why}` } : { ok: true, evidence: `GET ${url} → ${res.status}` };
    } catch (err) { return { ok: false, evidence: `GET ${url}: ${String(err.message).split("\n")[0].slice(0, 140)}` }; }
  }
  // command: runs through the same approval as bash (an unattended run needs bash allowed for it)
  const command = fill(e.command, ctx);
  const verdict = ctx.approve ? await ctx.approve({ id: `receipt-${Date.now()}`, name: "bash", effect: "shell", args: { command, why: "playbook receipt check" } }) : false;
  if (verdict !== true && verdict !== "always") return { ok: false, evidence: `command not run: ${typeof verdict === "string" ? verdict : "no approval to run it"}` };
  const out = await runShell(command, workspace, signal, (e.timeout_s ?? 120) * 1000);
  const exit = Number((/^exit: (\S+)/.exec(out) || [])[1]);
  const want = e.exit ?? 0;
  if (exit !== want) return { ok: false, evidence: `\`${command.slice(0, 80)}\` exited ${Number.isNaN(exit) ? "abnormally" : exit}, wanted ${want}: ${out.split("\n").slice(1).join(" ").trim().slice(-120)}` };
  if (e.stdout_contains !== undefined && !out.includes(e.stdout_contains)) return { ok: false, evidence: `\`${command.slice(0, 80)}\` output lacks ${JSON.stringify(e.stdout_contains)}` };
  return { ok: true, evidence: `\`${command.slice(0, 80)}\` exited ${exit}` };
}

/** Run every check; all must hold. Returns { ok, evidence } with the first failure's reason, or every success. */
export async function checkReceipt(expect, ctx) {
  const list = Array.isArray(expect) ? expect : [expect];
  const evidence = [];
  for (const e of list) {
    let r;
    try { r = await checkOne(e, ctx); } catch (err) { r = { ok: false, evidence: `check could not run: ${err.message}` }; }
    if (!r.ok) return r;
    evidence.push(r.evidence);
  }
  return { ok: true, evidence: evidence.join("; ") };
}
