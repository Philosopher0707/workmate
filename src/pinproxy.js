// A small local forward proxy for the agent's browser. The browser's own DNS lookup could differ from the one our check made
// (DNS rebinding: a name answers with a public address when checked and 127.0.0.1 when connected). Routing Chrome through this
// proxy removes the gap: the proxy resolves the name ONCE, checks every address with the same rule as web_fetch (public, or a
// local address the user allowed), and connects to exactly the address it checked. Chrome never resolves names itself.
// http:// requests are forwarded; https:// and WebSocket use CONNECT, which is tunnelled byte for byte (no interception).
import http from "node:http";
import net from "node:net";
import { guardedLookup, isAllowedLocal } from "./netguard.js";

const MAX_CONNECTIONS = 256;
const IDLE_MS = 120000;

/** One checked address for host:port, or throws (code EWM_PRIVATE when the rule refuses it). */
export function resolvePinned(host, port, config = {}) {
  const h = host.replace(/^\[|\]$/g, "");
  const loopbackOk = isAllowedLocal(`http://${net.isIPv6(h) ? `[${h}]` : h}:${port}`, config);
  return new Promise((resolve, reject) => {
    if (net.isIP(h)) { // literals go through the same rule
      guardedLookup({ ...config, lookup: async () => [h] }, { loopbackOk })(h, {}, (err, address) => (err ? reject(err) : resolve(address)));
      return;
    }
    guardedLookup(config, { loopbackOk })(h, {}, (err, address) => (err ? reject(err) : resolve(address)));
  });
}

/** Start the proxy on 127.0.0.1. `getConfig()` is read at every request (settings can change). */
export function startPinProxy({ getConfig = () => ({}), log = () => {} } = {}) {
  const server = http.createServer();
  const sockets = new Set();
  const upstreams = new Set();
  let closed = false;
  const trackUpstream = (u) => { upstreams.add(u); u.once("close", () => upstreams.delete(u)); return u; };
  const refuse = (res, code, why) => { try { res.writeHead(code, { "content-type": "text/plain" }); res.end(`WorkMate: ${why}\n`); } catch { /* closed */ } };
  server.on("connection", (s) => { if (closed || sockets.size >= MAX_CONNECTIONS) return s.destroy(); sockets.add(s); s.setTimeout(IDLE_MS, () => s.destroy()); s.on("close", () => sockets.delete(s)); });

  // Plain http:// (absolute-form request line).
  server.on("request", async (req, res) => {
    let u; try { u = new URL(req.url); } catch { return refuse(res, 400, "bad request"); }
    if (u.protocol !== "http:") return refuse(res, 400, "only http is forwarded here");
    let address;
    try { address = await resolvePinned(u.hostname, u.port || 80, getConfig()); } catch (err) { log("blocked", u.host, err.message); return refuse(res, 403, `blocked ${u.host}: ${err.message}`); }
    if (closed) return refuse(res, 503, "proxy closed");
    const headers = { ...req.headers }; delete headers["proxy-connection"]; delete headers["proxy-authorization"];
    const up = trackUpstream(http.request({ host: address, port: Number(u.port || 80), method: req.method, path: u.pathname + u.search, headers, lookup: undefined }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); }));
    up.on("error", () => refuse(res, 502, "upstream error"));
    req.pipe(up);
  });

  // https:// and WebSocket: CONNECT host:port.
  server.on("connect", async (req, client, head) => {
    const m = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(req.url || "");
    const deny = (code, why) => { try { client.end(`HTTP/1.1 ${code} ${why}\r\nContent-Length: 0\r\n\r\n`); } catch { /* closed */ } };
    if (!m) return deny(400, "Bad Request");
    let address;
    try { address = await resolvePinned(m[1], Number(m[2]), getConfig()); } catch (err) { log("blocked", req.url, err.message); return deny(403, "Blocked by WorkMate"); }
    if (closed) return deny(503, "Proxy Closed");
    const up = trackUpstream(net.connect({ host: address, port: Number(m[2]) }, () => {
      if (closed) return up.destroy();
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head?.length) up.write(head);
      up.pipe(client); client.pipe(up);
    }));
    up.setTimeout(IDLE_MS, () => up.destroy());
    up.on("error", () => deny(502, "Bad Gateway"));
    client.on("error", () => up.destroy());
    up.on("close", () => client.destroy());
    client.on("close", () => up.destroy());
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve({
      port: server.address().port,
      close: () => new Promise((r) => {
        closed = true;
        for (const s of sockets) s.destroy();
        for (const u of upstreams) u.destroy();
        server.closeAllConnections?.();
        server.close(() => r());
      }),
    }));
  });
}
