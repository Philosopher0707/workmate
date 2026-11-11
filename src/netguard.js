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

/** An IPv6 address as eight 16-bit numbers (handles "::" and an embedded dotted quad), or null. */
function expandV6(ip) {
  let a = ip.toLowerCase().split("%")[0];
  const dotted = a.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) { const o = dotted[1].split(".").map(Number); if (o.some((x) => x > 255)) return null; a = a.slice(0, -dotted[1].length) + ((o[0] << 8) | o[1]).toString(16) + ":" + ((o[2] << 8) | o[3]).toString(16); }
  const halves = a.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [], right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - left.length - right.length;
  if ((halves.length === 1 && missing !== 0) || missing < 0) return null;
  const parts = [...left, ...Array(halves.length === 2 ? missing : 0).fill("0"), ...right];
  const nums = parts.map((x) => (/^[0-9a-f]{1,4}$/.test(x) ? parseInt(x, 16) : NaN));
  return nums.length === 8 && nums.every((x) => !Number.isNaN(x)) ? nums : null;
}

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
    const h = expandV6(ip);
    if (!h) return true;
    const v4 = (hi, lo) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
    const first = h.slice(0, 6).every((x) => x === 0);
    if (h.every((x) => x === 0) || (h.slice(0, 7).every((x) => x === 0) && h[7] === 1)) return true; // :: and ::1
    if (first) return isPrivateAddress(v4(h[6], h[7]), trusted); // IPv4-compatible ::a.b.c.d
    if (h.slice(0, 5).every((x) => x === 0) && h[5] === 0xffff) return isPrivateAddress(v4(h[6], h[7]), trusted); // IPv4-mapped
    if (h[0] === 0x64 && h[1] === 0xff9b && h.slice(2, 6).every((x) => x === 0)) return isPrivateAddress(v4(h[6], h[7]), trusted); // NAT64 64:ff9b::/96
    if (h[0] === 0x64 && h[1] === 0xff9b && h[2] === 1) return true; // local-use NAT64
    if (h[0] === 0x2002) return isPrivateAddress(v4(h[1], h[2]), trusted); // 6to4 embeds the v4 address
    if (h[0] === 0x2001 && h[1] === 0) return true; // Teredo
    if (h[0] === 0x2001 && h[1] === 0xdb8) return true; // documentation
    if (h[0] === 0x100 && h.slice(1, 4).every((x) => x === 0)) return true; // discard-only 100::/64
    return (h[0] & 0xfe00) === 0xfc00 || (h[0] & 0xffc0) === 0xfe80 || (h[0] & 0xffc0) === 0xfec0 || (h[0] & 0xff00) === 0xff00; // ULA, link-local, site-local, multicast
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
    const req = mod.request(u, { method: "GET", lookup: guardedLookup(config, { loopbackOk: isAllowedLocal(u, config) }), signal, headers: { "user-agent": "Mozilla/5.0 (Macintosh) WorkMate/0.3", accept: "*/*", "accept-encoding": "identity" } });
    req.on("response", resolve);
    req.on("error", (err) => reject(err.code === "EWM_PRIVATE" ? new ToolError(`${err.message}. WorkMate only opens public web addresses without asking.`) : err));
    req.end();
  });
}
