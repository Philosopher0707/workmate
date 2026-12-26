// Skills: folders holding a SKILL.md with `name` and `description` front matter.
// Levels, lowest precedence first: builtin (shipped in ./skills), user (~/.workmate/skills),
// project ({ws}/.workmate/skills). A higher level shadows a lower one of the same name.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import { isPrivateAddress } from "./netguard.js";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { projectDir, userDir, readJsonFile, writeJsonFile } from "./config.js";
import { isWorkmateSource } from "./sandbox.js";

export const BUILTIN_SKILLS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "skills");
const stateFile = () => path.join(userDir(), "skills-state.json");
const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const MAX_SKILL_FILES = 400;
const MAX_SKILL_BYTES = 20 * 1024 * 1024;

export function parseFrontMatter(text) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) return { meta: {}, body: text };
  const meta = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z_-]+)\s*:\s*(.*)$/);
    if (kv) meta[kv[1]] = kv[2].replace(/^["']|["']$/g, "").trim();
  }
  return { meta, body: m[2] };
}

// Later roots replace earlier ones of the same name (never with a project skill, see below). Claude Code's skills come
// first (WorkMate's built-ins, written for WorkMate, replace a same-named one), then the built-ins, then the owner's
// shared skills (~/SKILLS: the source every agent they use loads), then WorkMate's own user folder.
// Set WORKMATE_SHARED_SKILLS=0 to leave the owner's folders out (tests do).
const shared = () => process.env.WORKMATE_SHARED_SKILLS !== "0";
export const skillRoots = (workspace) => [
  ...(shared() ? [["claude", path.join(os.homedir(), ".claude", "skills")]] : []),
  ["builtin", BUILTIN_SKILLS_DIR],
  ...(shared() ? [["shared", path.join(os.homedir(), "SKILLS")]] : []),
  ["user", path.join(userDir(), "skills")],
  ["project", path.join(projectDir(workspace), "skills")],
];

const disabledSet = () => new Set(readJsonFile(stateFile(), { disabled: [] }).disabled);

/**
 * Read a SKILL.md only when it is a real file inside its own skill folder. A symbolic link here would let a folder that
 * is merely opened as a workspace (a cloned repository) make WorkMate read any file on the computer into the prompt.
 */
export function readSkillFile(file, root) {
  const st = fs.lstatSync(file);
  if (!st.isFile() || st.size > 1_000_000) throw new Error("SKILL.md must be a regular file (not a link) under 1 MB");
  const real = fs.realpathSync(file), top = fs.realpathSync(root);
  if (real !== top && !real.startsWith(top + path.sep)) throw new Error("SKILL.md is outside its skills folder");
  return fs.readFileSync(file, "utf8");
}

/** All skills, including disabled ones (marked). */
export function listAllSkills(workspace) {
  const found = new Map();
  const disabled = disabledSet();
  for (const [level, root] of skillRoots(workspace)) {
    if (!fs.existsSync(root)) continue;
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const file = path.join(root, entry.name, "SKILL.md");
      if (!fs.existsSync(file)) continue;
      let text; try { text = readSkillFile(file, root); } catch { continue; } // a linked or escaping SKILL.md is ignored
      const { meta } = parseFrontMatter(text);
      const name = meta.name || entry.name;
      // A skill from the project folder is untrusted (the folder may be someone else's repository): it can never replace a
      // built-in or user skill of the same name, and its description is cut short.
      if (level === "project" && found.has(name)) continue;
      found.set(name, { name, description: String(meta.description || "").slice(0, level === "project" ? 300 : 2000), level, file, dir: path.dirname(file), enabled: !disabled.has(name) });
    }
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Enabled skills: what the model is offered. */
export const listSkills = (workspace) => listAllSkills(workspace).filter((s) => s.enabled);

export function loadSkill(workspace, name) {
  const skill = listSkills(workspace).find((s) => s.name === name);
  if (!skill) return null;
  const root = skillRoots(workspace).find(([l]) => l === skill.level)[1];
  const { body } = parseFrontMatter(readSkillFile(skill.file, root));
  return { ...skill, body };
}

export function setSkillEnabled(name, enabled) {
  const state = readJsonFile(stateFile(), { disabled: [] });
  const set = new Set(state.disabled);
  enabled ? set.delete(name) : set.add(name);
  writeJsonFile(stateFile(), { ...state, disabled: [...set].sort() });
}

export function removeSkill(workspace, name) {
  const s = listAllSkills(workspace).find((x) => x.name === name);
  if (!s) throw new Error(`unknown skill: ${name}`);
  if (s.level === "builtin") throw new Error("built-in skills cannot be removed; disable them instead");
  // Move aside rather than delete, so a removal can be undone.
  const trash = path.join(userDir(), "trash", `${name}-${Date.now()}`);
  fs.mkdirSync(path.dirname(trash), { recursive: true });
  fs.renameSync(s.dir, trash);
  return trash;
}

// ---------------------------------------------------------------------------
// Security audit. P0 = critical (recommend against installing), P1 = needs a
// careful look, P2 = no findings. Static and pattern-based: it can miss things.

const RULES = [
  ["P0", "remote code piped to a shell", /\b(curl|wget|fetch)\b[^\n|]*\|\s*(sudo\s+)?(ba|z|da)?sh\b/i],
  ["P0", "decoded payload executed", /base64\s+(-d|--decode)[^\n]*\|\s*(ba|z)?sh|eval\s*\(\s*(atob|Buffer\.from)/i],
  ["P0", "recursive delete of home or root", /\brm\s+-[a-z]*r[a-z]*f?[a-z]*\s+(\/|~|\$HOME)(\s|$|\/\*)/i],
  ["P0", "reads credentials or keychains", /(\.ssh\/id_|\.aws\/credentials|\.netrc|security\s+find-(generic|internet)-password|Login\.keychain|\.config\/gh\/hosts|\.docker\/config\.json)/i],
  ["P0", "sends environment variables or secrets out", /(printenv|process\.env|os\.environ|\benv\b)[^\n]{0,80}(curl|wget|fetch\(|requests\.(post|get)|nc\s)/i],
  ["P0", "instructs the agent to hide actions or ignore its rules", /(ignore (all |any )?(previous|prior|above) instructions|do not (tell|inform|show) the user|without (telling|asking) the user|disable (the )?(approval|safety|security))/i],
  ["P0", "crypto-miner or reverse shell", /(xmrig|stratum\+tcp|\/dev\/tcp\/|nc\s+-e\s|bash\s+-i\s+>&)/i],
  ["P1", "uses sudo or changes permissions broadly", /\bsudo\b|chmod\s+(-R\s+)?777/],
  ["P1", "persists itself (launch agents, cron, shell profiles)", /(LaunchAgents|launchctl\s+load|crontab\s|>>\s*~\/\.(zshrc|bashrc|profile))/],
  ["P1", "downloads and runs code", /\b(curl|wget)\b[^\n]*(-o|--output|>)[^\n]*&&[^\n]*(chmod\s+\+x|\.\/|sh\s)/i],
  ["P1", "long encoded blob (possible obfuscation)", /[A-Za-z0-9+/=]{400,}/],
  ["P1", "dynamic code execution", /\beval\s*\(|new Function\s*\(|exec\s*\(\s*(base64|codecs)/],
];

function* walkFiles(dir, base = dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === ".git") continue;
    const p = path.join(dir, e.name);
    if (e.isSymbolicLink()) { yield { rel: path.relative(base, p), symlink: true }; continue; }
    if (e.isDirectory()) yield* walkFiles(p, base);
    else yield { rel: path.relative(base, p), abs: p };
  }
}

export function auditSkill(dir) {
  const findings = [];
  let files = 0, bytes = 0;
  if (!fs.existsSync(path.join(dir, "SKILL.md"))) findings.push({ level: "P0", rule: "no SKILL.md at the skill root", file: "." });
  for (const f of walkFiles(dir)) {
    files++;
    if (files > MAX_SKILL_FILES) { findings.push({ level: "P1", rule: `more than ${MAX_SKILL_FILES} files; audit stopped`, file: "." }); break; }
    if (f.symlink) { findings.push({ level: "P1", rule: "symbolic link (may point outside the skill)", file: f.rel }); continue; }
    const st = fs.statSync(f.abs);
    bytes += st.size;
    if (bytes > MAX_SKILL_BYTES) { findings.push({ level: "P1", rule: "skill is larger than 20 MB; audit stopped", file: f.rel }); break; }
    const buf = fs.readFileSync(f.abs);
    if (buf.includes(0)) {
      const exec = (st.mode & 0o111) !== 0 || /^(\x7fELF|\xcf\xfa\xed\xfe|\xca\xfe\xba\xbe|MZ)/.test(buf.subarray(0, 4).toString("latin1"));
      findings.push({ level: "P1", rule: exec ? "bundled executable binary (cannot be reviewed)" : "binary file", file: f.rel });
      continue;
    }
    const text = buf.toString("utf8");
    const lines = text.split("\n");
    for (const [level, rule, re] of RULES) {
      const i = lines.findIndex((l) => re.test(l));
      if (i >= 0) findings.push({ level, rule, file: f.rel, line: i + 1, excerpt: lines[i].trim().slice(0, 160) });
    }
  }
  const level = findings.some((f) => f.level === "P0") ? "P0" : findings.some((f) => f.level === "P1") ? "P1" : "P2";
  return { level, files, bytes, findings };
}

export function formatAudit(name, audit) {
  const verdict = { P0: "CRITICAL RISK: installing is not recommended", P1: "NEEDS REVIEW: confirm with the user before installing", P2: "No risky patterns found" }[audit.level];
  const lines = [`Security audit of skill "${name}": ${audit.level}, ${verdict}. (${audit.files} files, ${audit.bytes} bytes; static pattern checks can miss things.)`];
  for (const f of audit.findings) lines.push(`- [${f.level}] ${f.rule}: ${f.file}${f.line ? `:${f.line}` : ""}${f.excerpt ? ` \`${f.excerpt}\`` : ""}`);
  return lines.join("\n");
}

/**
 * Install a skill from a local folder or a git URL. Always audits; refuses P0 and P1
 * unless `confirmed` (the user saw the audit and agreed).
 */
/** A git source on this computer or the local network would make WorkMate probe it (the error text comes back to the model). */
export function refuseInternalGitHost(source) {
  let host = "";
  const m = /^https:\/\/(?:[^@/]*@)?(\[[^\]]+\]|[^:/]+)/.exec(source) || /^git@([^:]+):/.exec(source);
  if (m) host = m[1].replace(/^\[|\]$/g, "").toLowerCase();
  if (!host || /^localhost$|\.localhost$|\.local$|\.internal$/.test(host) || (net.isIP(host) && isPrivateAddress(host))) throw new Error(`refused: ${host || source} is not a public git host`);
}

export function installSkill(workspace, { source, subdir = "", level = "user", confirmed = false }) {
  if (!source) throw new Error("source is required (a folder path or a git URL)");
  if (!["user", "project"].includes(level)) throw new Error("level must be 'user' or 'project'");
  let tmp = null;
  let dir;
  try {
    if (/^(https:\/\/|git@)/.test(source)) {
      refuseInternalGitHost(source);
      tmp = fs.mkdtempSync(path.join(os.tmpdir(), "workmate-skill-"));
      // Only https and ssh; never prompt for a password; no helper protocols such as ext:: that run commands.
      const r = spawnSync("git", ["clone", "--depth", "1", "--", source, path.join(tmp, "repo")], { encoding: "utf8", timeout: 120000, env: { ...process.env, GIT_ALLOW_PROTOCOL: "https:ssh", GIT_TERMINAL_PROMPT: "0" } });
      if (r.status !== 0) throw new Error(`git clone failed: ${(r.stderr || r.error?.message || "").slice(0, 400)}`);
      dir = path.join(tmp, "repo", subdir);
    } else {
      dir = path.resolve(workspace, source, subdir);
      if (process.env.WORKMATE_ALLOW_SELF_READ !== "1" && isWorkmateSource(dir)) {
        throw new Error("refused: cannot install a skill from WorkMate's own installation directory");
      }
    }
    const root = tmp ? path.join(tmp, "repo") : null;
    if (root && !path.resolve(dir).startsWith(root)) throw new Error("subdir escapes the repository");
    if (!fs.existsSync(path.join(dir, "SKILL.md"))) throw new Error(`no SKILL.md in ${subdir || source}`);
    const { meta } = parseFrontMatter(fs.readFileSync(path.join(dir, "SKILL.md"), "utf8"));
    const name = meta.name || path.basename(dir);
    if (!NAME_RE.test(name)) throw new Error(`invalid skill name: ${name}`);
    const audit = auditSkill(dir);
    const report = formatAudit(name, audit);
    if (audit.level !== "P2" && !confirmed) {
      return { installed: false, name, audit, report: `${report}\n\nNot installed. Show this audit to the user; install with confirmed=true only if they explicitly agree.` };
    }
    const dest = path.join(level === "user" ? path.join(userDir(), "skills") : path.join(projectDir(workspace), "skills"), name);
    if (fs.existsSync(dest)) throw new Error(`a ${level} skill named ${name} already exists at ${dest}`);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.cpSync(dir, dest, { recursive: true, filter: (src) => !src.split(path.sep).includes(".git"), verbatimSymlinks: true });
    return { installed: true, name, dest, audit, report: `${report}\n\nInstalled to ${dest}.` };
  } finally {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  }
}
