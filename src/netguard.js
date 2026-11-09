// Network guard: the one place that decides whether the model may make WorkMate open a URL.
// web_fetch and browser_navigate run without approval, so they must not reach this machine or
// the local network (other local services, routers, cloud metadata at 169.254.169.254).
// WORKMATE_ALLOW_PRIVATE_NETWORK=1 lifts the guard (local development, tests).
import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { ToolError } from "./tools.js";

/**
 * Local addresses the user allows (config.localOrigins, "localhost:3000, localhost:3001"): their own dev
 * servers. Only loopback hosts count, and the port must match. Data sent there stays on this computer,
 * so these also skip the seen-URL rule.
 */
const LOOPBACK_NAMES = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
export function isAllowedLocal(raw, config = {}) {
  let u;
  try { u = raw instanceof URL ? raw : new URL(raw); } catch { return false; }
  if (!LOOPBACK_NAMES.has(u.hostname)) return false;
  const port = u.port || (u.protocol === "https:" ? "443" : "80");
  return String(config.localOrigins || "").split(/[\s,]+/).filter(Boolean).some((o) => {
    const m = o.trim().replace(/^https?:\/\//, "").match(/^(.*):(\d+)$/);
    return m && LOOPBACK_NAMES.has(m[1]) && m[2] === port;
  });
}

export const privateNetworkAllowed = (config = {}) => Boolean(config.allowPrivateNetwork) || process.env.WORKMATE_ALLOW_PRIVATE_NETWORK === "1";

const V4_BLOCKED = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 3],
];
const v4num = (ip) => ip.split(".").reduce((n, o) => n * 256 + Number(o), 0);

/**
 * True when an IP address is loopback, private, link-local, shared, multicast or reserved.
 * `trusted` lists addresses to treat as public anyway (config.trustedAddresses; tests and odd networks).
 */
export function isPrivateAddress(ip, trusted = []) {
  if (trusted.includes(ip)) return false;
  if (net.isIPv4(ip)) {
    const n = v4num(ip);
    return V4_BLOCKED.some(([base, bits]) => Math.floor(n / 2 ** (32 - bits)) === Math.floor(v4num(base) / 2 ** (32 - bits)));
  }
  if (net.isIPv6(ip)) {
    const a = ip.toLowerCase();
    const mapped = a.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateAddress(mapped[1], trusted);
    if (a === "::" || a === "::1") return true;
    return /^(fc|fd|fe[89ab]|ff)/.test(a.replace(/^:+/, ""));
  }
  return true; // not an address we understand: refuse
}

/**
 * Throw a ToolError unless `url` is http(s) and its host resolves only to public addresses.
 * Fails closed: a host that does not resolve is refused here rather than fetched blindly.
 */
export async function assertPublicUrl(url, config = {}) {
  let u;
  try { u = new URL(url); } catch { throw new ToolError("invalid URL"); }
  if (!["http:", "https:"].includes(u.protocol)) throw new ToolError("only http and https URLs are allowed");
  if (privateNetworkAllowed(config) || isAllowedLocal(u, config)) return u;
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const refuse = () => new ToolError(`refused: ${u.host} is on this computer or the local network. WorkMate only opens public web addresses without asking; to work with a local service, use bash in Agent mode (it needs your approval).`);
  if (/^localhost$|\.localhost$|\.local$|\.internal$/i.test(host)) throw refuse();
  let addrs;
  if (net.isIP(host)) addrs = [host];
  else {
    try { addrs = await lookupAll(host, config); }
    catch (err) { throw new ToolError(`could not resolve ${host} (${err.code || err.message})`); }
  }
  if (!addrs.length || addrs.some((a) => isPrivateAddress(a, config.trustedAddresses))) throw refuse();
  return u;
}

// config.lookup (host -> addresses) replaces DNS in tests.
const lookupAll = async (host, config = {}) => (config.lookup ? await config.lookup(host) : (await dns.lookup(host, { all: true })).map((a) => a.address));

/**
 * A socket lookup that refuses private addresses. The connection uses exactly the addresses checked
 * here, so a host cannot pass assertPublicUrl and then resolve to 127.0.0.1 at connect time
 * (DNS rebinding).
 */
export function guardedLookup(config = {}, { loopbackOk = false } = {}) {
  const loopback = (a) => /^(127\.|::1$|::ffff:127\.)/.test(a);
  return (hostname, options, cb) => {
    lookupAll(hostname, config).then((addrs) => {
      const bad = (a) => isPrivateAddress(a, config.trustedAddresses) && !(loopbackOk && loopback(a));
      if (!addrs.length || (!privateNetworkAllowed(config) && addrs.some(bad))) {
        return cb(Object.assign(new Error(`refused: ${hostname} resolved to an address on this computer or the local network`), { code: "EWM_PRIVATE" }));
      }
      const fam = (a) => (net.isIPv6(a) ? 6 : 4);
      if (options?.all) cb(null, addrs.map((a) => ({ address: a, family: fam(a) })));
      else cb(null, addrs[0], fam(addrs[0]));
    }, (err) => cb(err));
  };
}

/** GET a URL over node:http(s) through guardedLookup. Resolves to the response stream (not followed). */
export function guardedGet(u, { config = {}, signal } = {}) {
  return new Promise((resolve, reject) => {
    const mod = u.protocol === "https:" ? https : http;
    // An allowed local origin may resolve to loopback, and only to loopback.
    const req = mod.request(u, { method: "GET", lookup: guardedLookup(config, { loopbackOk: isAllowedLocal(u, config) }), signal, headers: { "user-agent": "Mozilla/5.0 (Macintosh) WorkMate/0.2", accept: "*/*", "accept-encoding": "identity" } });
    req.on("response", resolve);
    req.on("error", (err) => reject(err.code === "EWM_PRIVATE" ? new ToolError(`${err.message}. WorkMate only opens public web addresses without asking.`) : err));
    req.end();
  });
}
