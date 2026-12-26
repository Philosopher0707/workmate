// OS sandbox for the commands the agent runs (bash tool and background jobs), macOS sandbox-exec.
// Default: a command can WRITE only in the workspace, temp folders and the usual tool caches, and cannot READ the places that
// hold secrets (ssh/cloud keys, WorkMate's own keys and sign-ins, shell rc files with exported keys, the keychain folder). Network
// stays on (builds need it) except after untrusted web content was read in an unattended run (see taint in agent.js).
// Going outside it is a separate, stronger approval (`bash_unsandboxed`, never covered by "always"). A confined command that
// hits the wall gets a plain-language hint so the model asks instead of looping.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { userDir } from "./config.js";

export const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

// WorkMate's own source/install root. Never readable or writable by API agents unless explicitly opted in
// (WORKMATE_ALLOW_SELF_READ=1 for developing WorkMate itself).
export const WORKMATE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function workmateInstallPaths() {
  const out = [WORKMATE_ROOT];
  try { out.push(fs.realpathSync(WORKMATE_ROOT)); } catch { /* as given */ }
  return [...new Set(out)];
}

/** Whether `p` (resolved or raw) points inside WorkMate's own source/install directory. */
export function isWorkmateSource(p) {
  if (!p || process.env.WORKMATE_ALLOW_SELF_READ === "1") return false;
  let real = path.resolve(p);
  try { real = fs.realpathSync(real); } catch { /* keep resolved */ }
  return workmateInstallPaths().some((root) => real === root || real.startsWith(root + path.sep));
}

// Single authoritative secret-file predicate shared by file tools (read_file, grep) for parity with the OS sandbox.
const SECRET_BASENAMES = new Set([".npmrc", ".netrc", ".pypirc", ".pgpass", ".my.cnf", ".git-credentials", ".vault-token", "id_rsa", "id_ed25519", "id_ecdsa", "id_dsa", "credentials.json"]);
const SECRET_ENV_SAFE = /^\.env\.(example|sample|template|dist|schema)$/i;
export function isSecretFile(filePath) {
  if (!filePath) return false;
  const base = path.basename(String(filePath));
  const lower = base.toLowerCase();
  if (lower === ".env" || (lower.startsWith(".env.") && !SECRET_ENV_SAFE.test(lower))) return true;
  if (SECRET_BASENAMES.has(lower)) return true;
  if (/\.(pem|key|p12|pfx|jks|kdbx)$/i.test(lower)) return true;
  if (/^service[-_]?account.*\.json$/i.test(lower)) return true;
  return false;
}

// Folders tools write to as part of normal work (package caches, language caches), relative to HOME. Anything else needs the user.
const WRITE_HOME = [".npm", ".cache", ".pnpm-store", ".yarn", ".bun", ".cargo/registry", ".cargo/git", ".rustup", ".gradle", ".m2/repository", ".nvm/.cache", ".config/configstore", ".local/share/pnpm", ".local/state", "Library/Caches", "Library/pnpm", "Library/Logs", "Library/Application Support/Code/CachedData", ".node_repl_history", ".python_history", ".lesshst", ".viminfo", ".zcompdump"];
// Never readable from a confined command (keys, cloud/AI/CLI credentials, WorkMate's own state, Apple private stores).
const DENY_HOME = [".ssh", ".aws", ".gnupg", ".kube", ".docker", ".config/gh", ".config/gcloud", ".azure", ".workmate", ".claude", ".codex", ".copilot", ".gemini", ".config/opencode", ".local/share/opencode", ".workbuddy-cli-home", ".terraform.d", "Library/Keychains", "Library/Cookies", "Library/Mail", "Library/Messages", "Library/Safari"];
const DENY_HOME_FILES = [".zshrc", ".zprofile", ".zshenv", ".zsh_history", ".bash_history", ".bashrc", ".bash_profile", ".profile", ".netrc", ".git-credentials", ".npmrc", ".npmrc.secret", ".pypirc", ".pgpass", ".my.cnf", ".vault-token"];

export const sandboxAvailable = (config = {}) => process.platform === "darwin" && fs.existsSync(SANDBOX_EXEC) && config.bashSandbox !== "off" && process.env.WORKMATE_BASH_SANDBOX !== "0";

const q = (s) => `"${String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`; // SBPL string literal

/** The profile text. Paths go in as literals (quoted), so no workspace name can alter the policy. */
export function profile({ workspace, home, network = true, extraWrite = [], unhide = [], writeWorkspace = true, allowRead = [] }) {
  const sub = (p) => `(subpath ${q(p)})`;
  // The sandbox matches real paths: a home reached through a symlink (/var -> /private/var) must be listed by both spellings.
  let real = home; try { real = fs.realpathSync(home); } catch { /* as given */ }
  const homes = [...new Set([home, real])];
  const each = (list, fn) => homes.flatMap((h) => list.map((x) => fn(path.join(h, x))));
  const w = [workspace, "/private/tmp", "/private/var/folders", "/private/var/tmp", ...each(WRITE_HOME, (x) => x), ...extraWrite].map(sub).join(" ");
  // Any folder explicitly granted in extraWrite (e.g. Copilot's ~/.copilot) is automatically unhidden for that command.
  const extraWriteSet = new Set(extraWrite.flatMap((p) => { try { return [p, fs.realpathSync(p)]; } catch { return [p]; } }));
  const isUnhidden = (x) => unhide.includes(x) || homes.some((h) => extraWriteSet.has(path.join(h, x)));
  // WorkMate's own data folder (~/.workmate or WORKMATE_HOME) and its own source/install directory are both hidden.
  const own = [];
  try { const u = userDir(); own.push(u); try { own.push(fs.realpathSync(u)); } catch { /* not created yet */ } } catch { /* no home */ }
  if (process.env.WORKMATE_ALLOW_SELF_READ !== "1") own.push(...workmateInstallPaths());
  const d = [...each(DENY_HOME.filter((x) => !isUnhidden(x)), sub), ...[...new Set(own)].map(sub)].join(" ");
  const f = each(DENY_HOME_FILES, (x) => `(literal ${q(x)})`).join(" ");
  const expandedAllowRead = [...new Set(allowRead.flatMap((p) => { try { return [p, fs.realpathSync(p)]; } catch { return [p]; } }))];
  const allowReadAncestors = [];
  for (const p of expandedAllowRead) {
    let cur = path.dirname(p);
    while (cur && cur !== path.dirname(cur)) {
      allowReadAncestors.push(cur);
      cur = path.dirname(cur);
    }
  }
  const uniqueAncestors = [...new Set(allowReadAncestors)];
  return `(version 1)
(allow default)
(deny file-write*)
(allow file-write* ${w} (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/dtracehelper") (regex #"^/dev/(tty|pty)[a-z0-9]*$") (subpath "/dev/fd"))
(deny file-write* ${d} ${f})
(deny file-read* ${d} ${f})
${uniqueAncestors.length ? `(allow file-read-metadata ${uniqueAncestors.map((p) => `(literal ${q(p)})`).join(" ")})
` : ""}${expandedAllowRead.length ? `(allow file-read* ${expandedAllowRead.map(sub).join(" ")})
` : ""}${unhide.includes("Library/Keychains") ? "" : `(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd"))
`}${writeWorkspace ? "" : `(deny file-write* ${sub(workspace)})
`}${network ? "" : `(deny network*)
(allow network-outbound (remote ip "localhost:*"))
(allow network-bind (local ip "localhost:*"))
(allow network-inbound (local ip "localhost:*"))
`}`;
}

/** { cmd, args } that run `bash -c command` inside the sandbox. Falls back to plain bash only when asked (sandbox unavailable). */
export function sandboxedBash(command, { workspace, network = true, config = {} } = {}) {
  if (!sandboxAvailable(config)) return { cmd: "/bin/bash", args: ["-c", command], sandboxed: false };
  let ws = workspace; try { ws = fs.realpathSync(workspace); } catch { /* as given */ }
  return { cmd: SANDBOX_EXEC, args: ["-p", profile({ workspace: ws, home: os.homedir(), network }), "/bin/bash", "-c", command], sandboxed: true };
}

/** { cmd, args } that run an arbitrary program inside the same sandbox (used for engine CLIs). Plain when the sandbox is unavailable. */
export function sandboxedCommand(cmd, args, { workspace, config = {}, ...opts } = {}) {
  if (!sandboxAvailable(config)) return { cmd, args, sandboxed: false };
  let ws = workspace; try { ws = fs.realpathSync(workspace); } catch { /* as given */ }
  // If the executable itself lives inside a denied subtree (e.g. test/fixtures/fake-copilot.cjs), allow reading its own folder (never WorkMate's root or src/).
  const cmdDir = path.isAbsolute(cmd) ? path.dirname(cmd) : null;
  let realCmdDir = cmdDir;
  if (cmdDir) { try { realCmdDir = fs.realpathSync(cmdDir); } catch { /* as given */ } }
  const wmRoots = workmateInstallPaths();
  const isRootOrSrc = (p) => wmRoots.some((r) => p === r || p === path.join(r, "src") || p.startsWith(path.join(r, "src") + path.sep));
  const allowCmdDir = realCmdDir && isWorkmateSource(realCmdDir) && !isRootOrSrc(realCmdDir) ? [realCmdDir] : [];
  const allowRead = [...(opts.allowRead || []), ...allowCmdDir];
  return { cmd: SANDBOX_EXEC, args: ["-p", profile({ workspace: ws, home: os.homedir(), ...opts, allowRead }), cmd, ...args], sandboxed: true };
}

const WALL = /Operation not permitted|Read-only file system|operation not permitted|EPERM|Permission denied/;
/** A hint to append to a confined command's output when it probably hit the wall. */
export function wallHint(output, sandboxed, network) {
  if (!sandboxed || !WALL.test(output)) return "";
  return `\n[sandbox: this command runs confined: it can write only in the workspace, temp folders and tool caches, and cannot read keys or WorkMate's own files${network ? "" : "; network is off because untrusted web content was read earlier in this unattended run"}. If it needs more, do not retry: say what it needs and ask the user; a command that must run outside needs bash with unsandboxed=true, which the user approves separately.]`;
}
