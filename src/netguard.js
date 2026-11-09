// Network guard: the one place that decides whether the model may make WorkMate open a URL.
// web_fetch and browser_navigate run without approval, so they must not reach this machine or
// the local network (other local services, routers, cloud metadata at 169.254.169.254).
// WORKMATE_ALLOW_PRIVATE_NETWORK=1 lifts the guard (local development, tests).
import dns from "node:dns/promises";
import net from "node:net";
import { ToolError } from "./tools.js";

export const privateNetworkAllowed = (config = {}) => Boolean(config.allowPrivateNetwork) || process.env.WORKMATE_ALLOW_PRIVATE_NETWORK === "1";

const V4_BLOCKED = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 3],
];
const v4num = (ip) => ip.split(".").reduce((n, o) => n * 256 + Number(o), 0);

/** True when an IP address is loopback, private, link-local, shared, multicast or reserved. */
export function isPrivateAddress(ip) {
  if (net.isIPv4(ip)) {
    const n = v4num(ip);
    return V4_BLOCKED.some(([base, bits]) => Math.floor(n / 2 ** (32 - bits)) === Math.floor(v4num(base) / 2 ** (32 - bits)));
  }
  if (net.isIPv6(ip)) {
    const a = ip.toLowerCase();
    const mapped = a.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateAddress(mapped[1]);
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
  if (privateNetworkAllowed(config)) return u;
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const refuse = () => new ToolError(`refused: ${u.host} is on this computer or the local network. WorkMate only opens public web addresses without asking; to work with a local service, use bash in Agent mode (it needs your approval).`);
  if (/^localhost$|\.localhost$|\.local$|\.internal$/i.test(host)) throw refuse();
  let addrs;
  if (net.isIP(host)) addrs = [host];
  else {
    try { addrs = (await dns.lookup(host, { all: true })).map((a) => a.address); }
    catch (err) { throw new ToolError(`could not resolve ${host} (${err.code || err.message})`); }
  }
  if (!addrs.length || addrs.some(isPrivateAddress)) throw refuse();
  return u;
}
