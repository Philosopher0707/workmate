// OS sandbox for the commands the agent runs (bash tool and background jobs), macOS sandbox-exec.
// Default: a command can WRITE only in the workspace, temp folders and the usual tool caches, and cannot READ the places that
// hold secrets (ssh/cloud keys, WorkMate's own keys and sign-ins, shell rc files with exported keys, the keychain folder). Network
// stays on (builds need it) except after untrusted web content was read in an unattended run (see taint in agent.js).
// Going outside it is a separate, stronger approval (`bash_unsandboxed`, never covered by "always"). A confined command that
// hits the wall gets a plain-language hint so the model asks instead of looping.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { userDir } from "./config.js";

export const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

// Folders tools write to as part of normal work (package caches, language caches), relative to HOME. Anything else needs the user.
const WRITE_HOME = [".npm", ".cache", ".pnpm-store", ".yarn", ".bun", ".cargo/registry", ".cargo/git", ".rustup", ".gradle", ".m2/repository", ".nvm/.cache", ".config/configstore", ".local/share/pnpm", ".local/state", "Library/Caches", "Library/pnpm", "Library/Logs", "Library/Application Support/Code/CachedData", ".node_repl_history", ".python_history", ".lesshst", ".viminfo", ".zcompdump"];
// Never readable from a confined command.
const DENY_HOME = [".ssh", ".aws", ".gnupg", ".kube", ".docker", ".config/gh", ".config/gcloud", ".azure", ".workmate", "Library/Keychains", "Library/Cookies", "Library/Mail", "Library/Messages", "Library/Safari"];
const DENY_HOME_FILES = [".zshrc", ".zprofile", ".zshenv", ".zsh_history", ".bash_history", ".bashrc", ".bash_profile", ".profile", ".netrc", ".git-credentials", ".npmrc.secret"];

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
  // `allowRead`: single folders inside a hidden one that this program must read (a WorkMate tools run file), listed after the deny.
  // `unhide` lists home folders a particular program must read to sign in (Copilot CLI uses GitHub CLI's credentials and the keychain);
  // everything else about the policy stays. writeWorkspace=false makes the workspace read-only too (denied last, so a workspace inside temp stays read-only).
  // WorkMate's own folder is hidden wherever it is (WORKMATE_HOME may move it out of ~/.workmate): keys, sign-ins, run tokens.
  const own = []; try { const u = userDir(); own.push(u); try { own.push(fs.realpathSync(u)); } catch { /* not created yet */ } } catch { /* no home */ }
  const d = [...each(DENY_HOME.filter((x) => !unhide.includes(x)), sub), ...[...new Set(own)].map(sub)].join(" ");
  const f = each(DENY_HOME_FILES, (x) => `(literal ${q(x)})`).join(" ");
  return `(version 1)
(allow default)
(deny file-write*)
(allow file-write* ${w} (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/dtracehelper") (regex #"^/dev/(tty|pty)[a-z0-9]*$") (subpath "/dev/fd"))
(deny file-write* ${d} ${f})
(deny file-read* ${d} ${f})
${allowRead.length ? `(allow file-read* ${[...new Set(allowRead.flatMap((p) => { try { return [p, fs.realpathSync(p)]; } catch { return [p]; } }))].map(sub).join(" ")})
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
  return { cmd: SANDBOX_EXEC, args: ["-p", profile({ workspace: ws, home: os.homedir(), ...opts }), cmd, ...args], sandboxed: true };
}

const WALL = /Operation not permitted|Read-only file system|operation not permitted|EPERM|Permission denied/;
/** A hint to append to a confined command's output when it probably hit the wall. */
export function wallHint(output, sandboxed, network) {
  if (!sandboxed || !WALL.test(output)) return "";
  return `\n[sandbox: this command runs confined: it can write only in the workspace, temp folders and tool caches, and cannot read keys or WorkMate's own files${network ? "" : "; network is off because untrusted web content was read earlier in this unattended run"}. If it needs more, do not retry: say what it needs and ask the user; a command that must run outside needs bash with unsandboxed=true, which the user approves separately.]`;
}
