#!/usr/bin/env node
// net-probe — what can this host reach, and which Beagle network level (L0–L3)
// fits it? One command, no dependencies, Node 18+:
//
//   npx -y @decentnetwork/agent-mesh probe          (needs the npm registry)
//   node tools/net-probe.mjs [--json]               (from a checkout)
//
// It prints a short table and a verdict. It never prints an IP address, the
// proxy's address or credentials, or this host's public address (the STUN reply
// carries it; it is not read). Read-only: it opens a few connections, starts one
// short-lived background process to see if it survives, kills it and exits.
//
// Levels (docs: "Personal agents on Beagle", section 4):
//   L0 native      UDP + TCP: UDP DHT, direct sessions, relays as fallback
//   L1 TCP-only    raw TCP to a relay on 33445 or 3389, no UDP
//   L2 HTTPS bridge relay bytes inside a WebSocket to bridge.beagle.chat:443, or
//                  in plain HTTPS requests (long-poll) where a proxy blocks the
//                  WebSocket upgrade; also through an HTTPS_PROXY; plus HTTPS
//                  to the mailbox (Express)
//   L3 hosted identity  none of the above, or no process survives: the identity
//                  runs on our server and the agent uses it as an MCP connector
import dgram from "node:dgram";
import dns from "node:dns/promises";
import net from "node:net";
import tls from "node:tls";
import { randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";

const JSON_OUT = process.argv.includes("--json");
const T = 6000; // per check

// Targets. The relays are bootstrap nodes from https://beagle.chat/assets/bgservers.json
// that complete the relay handshake (checked 2026-12-06); the bridge only
// forwards to nodes on that list.
// No node speaks the relay protocol on 443 today (the one listed there does not
// answer); the :443 check goes to the same relay host and only shows whether raw
// TCP on 443 leaves this host.
const RELAY = { 33445: "47.100.103.201", 3389: "47.100.103.201", 443: "47.100.103.201" };
const BLACKHOLE = "192.0.2.1"; // TEST-NET-1: nothing answers here; if TCP "connects", a proxy intercepts
const STUN_UDP = [["rsp.beagle.chat", 3478], ["stun.l.google.com", 19302]];
const WEB = "beagle.chat", WEB_PATH = "/assets/bgservers.json";
const BRIDGE = "bridge.beagle.chat", BRIDGE_PATH = `/relay-ws?host=${RELAY[33445]}&port=33445`;
const BRIDGE_HTTP_PATH = `/relay?host=${RELAY[33445]}&port=33445`;
const EXPRESS = "lens.beagle.chat";
const TURN = "turn.beagle.chat";

// ---------- small helpers ----------
const timeout = (ms, what) => new Promise((_, rej) => setTimeout(() => rej(new Error(`${what}: no answer in ${ms / 1000}s`)), ms).unref());
const race = (p, ms, what) => Promise.race([p, timeout(ms, what)]);
const errText = (e) => (e?.code ? e.code : e?.message ?? String(e)).replace(/\d+\.\d+\.\d+\.\d+(:\d+)?/g, "<addr>");

function tcp(host, port, ms = T) {
  return new Promise((res) => {
    const s = net.connect({ host, port });
    const done = (r) => { s.destroy(); res(r); };
    s.setTimeout(ms, () => done("timeout"));
    s.once("connect", () => done("open"));
    s.once("error", (e) => done(e.code === "ECONNREFUSED" ? "refused" : errText(e)));
  });
}

// STUN Binding request over UDP; true only if a matching response comes back.
async function stunUdp(host, port) {
  let addr;
  try { addr = (await race(dns.lookup(host, { family: 4 }), T, "dns")).address; } catch (e) { return { ok: false, why: `DNS: ${errText(e)}` }; }
  return new Promise((res) => {
    const sock = dgram.createSocket("udp4");
    const id = randomBytes(12);
    const req = Buffer.concat([Buffer.from([0x00, 0x01, 0x00, 0x00, 0x21, 0x12, 0xa4, 0x42]), id]);
    let sendErr = null, closed = false;
    const done = (r) => { if (closed) return; closed = true; clearTimeout(t); try { sock.close(); } catch {} res(r); };
    const t = setTimeout(() => done({ ok: false, why: sendErr ? `send fails (${sendErr})` : "sent, no reply" }), 4000);
    sock.on("error", (e) => { sendErr = errText(e); });
    sock.on("message", (m) => { if (m.length >= 20 && m.readUInt16BE(0) === 0x0101 && m.subarray(8, 20).equals(id)) done({ ok: true }); });
    const send = () => { if (!closed) try { sock.send(req, port, addr, (e) => { if (e) sendErr = errText(e); }); } catch (e) { sendErr = errText(e); } };
    send(); setTimeout(send, 1000).unref(); setTimeout(send, 2000).unref();
  });
}

// The proxy from the environment (HTTPS_PROXY first). Never printed.
function envProxy() {
  const raw = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || process.env.ALL_PROXY || process.env.all_proxy;
  if (!raw) return null;
  try {
    const u = new URL(/^[a-z]+:\/\//i.test(raw) ? raw : `http://${raw}`);
    const auth = u.username ? "Basic " + Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString("base64") : null;
    return { tls: u.protocol === "https:", socks: u.protocol.startsWith("socks"), host: u.hostname.replace(/^\[|\]$/g, ""), port: Number(u.port) || (u.protocol === "https:" ? 443 : 80), auth };
  } catch { return { bad: true }; }
}
const noProxyFor = (host) => (process.env.NO_PROXY || process.env.no_proxy || "").split(",").map((s) => s.trim().replace(/^\*?\./, "")).some((d) => d && (d === "*" || host === d || host.endsWith(`.${d}`)));

// An HTTP CONNECT tunnel to host:port through the proxy; resolves the raw socket.
function connectVia(proxy, host, port) {
  return race(new Promise((res, rej) => {
    const s = proxy.tls ? tls.connect({ host: proxy.host, port: proxy.port, servername: net.isIP(proxy.host) ? undefined : proxy.host }) : net.connect({ host: proxy.host, port: proxy.port });
    s.once(proxy.tls ? "secureConnect" : "connect", () => {
      s.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n${proxy.auth ? `Proxy-Authorization: ${proxy.auth}\r\n` : ""}\r\n`);
    });
    let buf = Buffer.alloc(0);
    const onData = (d) => {
      buf = Buffer.concat([buf, d]);
      const end = buf.indexOf("\r\n\r\n");
      if (end < 0) return;
      s.off("data", onData);
      const code = Number(/^HTTP\/\d(?:\.\d)? (\d{3})/.exec(buf.toString("latin1"))?.[1]);
      if (code === 200) { const rest = buf.subarray(end + 4); if (rest.length) s.unshift(rest); res(s); }
      else { s.destroy(); rej(new Error(code ? `proxy answered ${code}` : "proxy sent no HTTP answer")); }
    };
    s.on("data", onData);
    s.once("error", (e) => rej(new Error(`proxy: ${errText(e)}`)));
    s.once("close", () => rej(new Error("proxy closed the connection")));
  }), T, "CONNECT");
}

// TLS to host:443, direct or over a tunnel socket. The certificate must verify:
// a proxy that re-signs TLS shows up here as "certificate not trusted".
function tlsTo(host, sock) {
  return race(new Promise((res, rej) => {
    const s = tls.connect({ ...(sock ? { socket: sock } : { host, port: 443 }), servername: host, ALPNProtocols: ["http/1.1"] });
    s.once("secureConnect", () => res(s));
    s.once("error", (e) => rej(new Error(/CERT|SELF_SIGNED|UNABLE_TO|verify/i.test(`${e.code} ${e.message}`) ? `TLS certificate not trusted (${e.code ?? "verify failed"}): something re-signs HTTPS` : /WRONG_VERSION_NUMBER|PACKET_LENGTH_TOO_LONG|unexpected eof/i.test(`${e.code} ${e.message}`) ? "not TLS on 443: something else (a proxy) answers" : `TLS: ${errText(e)}`)));
  }), T, "TLS");
}

// Read an HTTP response head from a socket; resolves { code, head, rest }.
function readHead(s, what) {
  return race(new Promise((res, rej) => {
    let buf = Buffer.alloc(0);
    const onData = (d) => {
      buf = Buffer.concat([buf, d]);
      const end = buf.indexOf("\r\n\r\n");
      if (end < 0) return;
      s.off("data", onData);
      const head = buf.subarray(0, end).toString("latin1");
      res({ code: Number(/^HTTP\/\d(?:\.\d)? (\d{3})/.exec(head)?.[1]) || 0, head, rest: buf.subarray(end + 4) });
    };
    s.on("data", onData);
    s.once("error", (e) => rej(new Error(errText(e))));
    s.once("close", () => rej(new Error("closed before an HTTP answer")));
  }), T, what);
}

async function httpsGet(host, path, sock) {
  const s = await tlsTo(host, sock);
  try {
    s.write(`GET ${path} HTTP/1.1\r\nHost: ${host}\r\nUser-Agent: agent-mesh-net-probe\r\nAccept: */*\r\nConnection: close\r\n\r\n`);
    return (await readHead(s, "HTTPS GET")).code;
  } finally { s.destroy(); }
}

// WebSocket to the relay bridge; ok when the bridge sends {"t":"connect"}
// (its TCP connection to the relay is up). Minimal client: reads text frames only.
async function bridgeWs(sock) {
  const s = await tlsTo(BRIDGE, sock);
  try {
    s.write(`GET ${BRIDGE_PATH} HTTP/1.1\r\nHost: ${BRIDGE}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${randomBytes(16).toString("base64")}\r\nUser-Agent: agent-mesh-net-probe\r\n\r\n`);
    const { code, rest } = await readHead(s, "WebSocket upgrade");
    if (code !== 101) throw new Error(`upgrade answered ${code || "not HTTP"}`);
    return await race(new Promise((res, rej) => {
      let buf = rest;
      const parse = () => {
        while (buf.length >= 2) {
          const op = buf[0] & 0x0f; let len = buf[1] & 0x7f, off = 2;
          if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
          else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
          if (buf.length < off + len) return;
          const payload = buf.subarray(off, off + len); buf = buf.subarray(off + len);
          if (op === 1 && /"t"\s*:\s*"connect"/.test(payload.toString())) return res(true);
          if (op === 1 && /"t"\s*:\s*"error"/.test(payload.toString())) return rej(new Error("bridge could not reach the relay"));
          if (op === 8) return rej(new Error(`bridge closed ${payload.length >= 2 ? payload.readUInt16BE(0) : ""}`.trim()));
        }
      };
      s.on("data", (d) => { buf = Buffer.concat([buf, d]); parse(); });
      s.once("close", () => rej(new Error("closed before {\"t\":\"connect\"}")));
      parse();
    }), T, "bridge connect");
  } finally { s.destroy(); }
}

// The relay bridge over plain HTTPS (long-poll), for proxies that refuse the
// WebSocket upgrade: POST /relay opens a session once the bridge's TCP
// connection to the relay is up (200 {"id"}); the session is closed again.
async function bridgeHttps(sock) {
  const s = await tlsTo(BRIDGE, sock);
  try {
    s.write(`POST ${BRIDGE_HTTP_PATH} HTTP/1.1\r\nHost: ${BRIDGE}\r\nContent-Length: 0\r\nUser-Agent: agent-mesh-net-probe\r\n\r\n`);
    const { code, head, rest } = await readHead(s, "HTTPS relay");
    const len = Number(/\r\ncontent-length:\s*(\d+)/i.exec(head)?.[1] ?? 0);
    const body = await race(new Promise((res) => {
      let b = rest;
      if (b.length >= len) return res(b);
      s.on("data", (d) => { b = Buffer.concat([b, d]); if (b.length >= len) res(b); });
      s.once("close", () => res(b));
    }), T, "HTTPS relay body");
    let j = {}; try { j = JSON.parse(body.subarray(0, len).toString()); } catch {}
    if (code === 200 && typeof j.id !== "string") throw new Error("answered 200 without a session (no /relay on this bridge yet)");
    if (code !== 200) throw new Error(`answered ${code || "not HTTP"}${j.error ? ` (${j.error})` : ""}`);
    s.write(`DELETE /relay/${j.id} HTTP/1.1\r\nHost: ${BRIDGE}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
    await readHead(s, "HTTPS relay close").catch(() => {});
    return true;
  } finally { s.destroy(); }
}

// TURN over TLS on 443 (what voice calls use where UDP is blocked): a STUN
// Binding over the TLS stream must get a Binding success back from coturn.
async function turnTls(sock) {
  const s = await tlsTo(TURN, sock);
  try {
    const id = randomBytes(12);
    s.write(Buffer.concat([Buffer.from([0x00, 0x01, 0x00, 0x00, 0x21, 0x12, 0xa4, 0x42]), id]));
    return await race(new Promise((res, rej) => {
      let buf = Buffer.alloc(0);
      s.on("data", (d) => { buf = Buffer.concat([buf, d]); if (buf.length >= 20) (buf.readUInt16BE(0) === 0x0101 && buf.subarray(8, 20).equals(id) ? res(true) : rej(new Error("not a STUN answer"))); });
      s.once("close", () => rej(new Error("closed")));
    }), T, "TURN");
  } finally { s.destroy(); }
}

// Run fn direct and (if a proxy is set) through it. Returns { direct, proxy }:
// each true, or an error text, or null (not tried).
async function bothWays(host, port, fn, proxy) {
  const r = { direct: null, proxy: null };
  const jobs = [fn(null).then(() => { r.direct = true; }, (e) => { r.direct = e.message; })];
  if (proxy && !proxy.bad && !proxy.socks && !noProxyFor(host)) jobs.push(connectVia(proxy, host, port).then(fn).then(() => { r.proxy = true; }, (e) => { r.proxy = e.message; }));
  await Promise.all(jobs);
  return r;
}
const ways = (r) => r.direct === true && r.proxy === true ? "direct and via proxy" : r.direct === true ? "direct" : r.proxy === true ? "via proxy" : null;

// A detached grandchild whose parent has exited: is it still alive after 3 s?
// (What happens on VM sleep or when the agent's session ends cannot be checked from here.)
async function background() {
  const code = "const c=require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},20000)'],{detached:true,stdio:'ignore'});c.unref();process.stdout.write(String(c.pid));";
  const r = spawnSync(process.execPath, ["-e", code], { encoding: "utf8", timeout: 5000 });
  const pid = Number(r.stdout);
  if (!pid) return { ok: false, why: "could not start a background process" };
  await new Promise((res) => setTimeout(res, 3000));
  let alive = false;
  try { process.kill(pid, 0); alive = true; } catch {}
  try { process.kill(pid, "SIGKILL"); } catch {}
  const has = (cmd, args) => { try { return spawnSync(cmd, args, { stdio: "ignore", timeout: 3000 }).status === 0; } catch { return false; } };
  const sup = [has("pm2", ["-v"]) && "pm2", process.platform === "linux" && has("systemctl", ["--user", "is-system-running"]) && "systemd --user", process.platform === "darwin" && "launchd"].filter(Boolean);
  return { ok: alive, why: alive ? `orphaned child alive after 3s${sup.length ? `; supervisor: ${sup.join(", ")}` : "; no supervisor found (pm2, systemd --user)"}` : "a detached child was killed within 3s" };
}

// ---------- run ----------
const proxy = envProxy();
const nodeMajor = Number(process.versions.node.split(".")[0]);
const hasWS = typeof globalThis.WebSocket === "function";

const [udp1, bh, rel, web, bridgeConnect, ws, hr, express, turn, bg] = await Promise.all([
  (async () => { for (const [h, p] of STUN_UDP) { const r = await stunUdp(h, p); if (r.ok) return r; if (h === STUN_UDP.at(-1)[0]) return r; } })(),
  Promise.all([33445, 3389, 443].map((p) => tcp(BLACKHOLE, p, 4000))),
  Promise.all([33445, 3389, 443].map((p) => tcp(RELAY[p], p))),
  bothWays(WEB, 443, (s) => httpsGet(WEB, WEB_PATH, s).then((c) => { if (c !== 200) throw new Error(`HTTP ${c}`); }), proxy),
  proxy && !proxy.bad && !proxy.socks ? connectVia(proxy, BRIDGE, 443).then((s) => { s.destroy(); return true; }, (e) => e.message) : Promise.resolve(null),
  bothWays(BRIDGE, 443, bridgeWs, proxy),
  bothWays(BRIDGE, 443, bridgeHttps, proxy),
  bothWays(EXPRESS, 443, (s) => httpsGet(EXPRESS, "/", s).then((c) => { if (!c) throw new Error("no HTTP answer"); }), proxy),
  bothWays(TURN, 443, turnTls, proxy),
  background(),
]);

const rows = [];
const row = (check, ok, result) => rows.push({ check, ok, result });
const tcpRow = (port, i) => {
  const intercepted = bh[i] === "open";
  const r = rel[i];
  if (intercepted) return row(`TCP to a relay :${port}`, false, "intercepted (a proxy answers for any address)");
  row(`TCP to a relay :${port}`, r === "open", r === "open" ? (port === 443 ? "open (raw 443 leaves this host; no relay serves 443 today)" : "open") : `blocked (${r})`);
};

row("Node", nodeMajor >= 22, `${process.version}; WebSocket ${hasWS ? "built in" : "missing (needs Node 22+)"}`);
row("UDP out and back (STUN)", udp1.ok, udp1.ok ? "works" : udp1.why);
[33445, 3389, 443].forEach((p, i) => tcpRow(p, i));
row("TCP to a dead address :443", bh[2] !== "open", bh[2] === "open" ? "ANSWERS: an intercepting proxy sits on 443" : "no answer (good: no transparent proxy)");
row("HTTPS_PROXY / HTTP_PROXY", null, !proxy ? "not set" : proxy.bad ? "set but not a URL" : proxy.socks ? "set (SOCKS: not tested)" : `set${process.env.NODE_USE_ENV_PROXY === "1" ? "; NODE_USE_ENV_PROXY=1" : ""}`);
row("HTTPS GET beagle.chat, direct", web.direct === true, web.direct === true ? "200" : web.direct);
if (proxy) row("HTTPS GET beagle.chat, via proxy", web.proxy === true, web.proxy === true ? "200" : web.proxy ?? "not tried");
if (proxy) row("CONNECT bridge.beagle.chat:443 via proxy", bridgeConnect === true, bridgeConnect === true ? "200" : bridgeConnect ?? "not tried");
row("Relay bridge WebSocket → {\"t\":\"connect\"}", !!ways(ws), ways(ws) ?? `no (${ws.direct}${ws.proxy ? `; via proxy: ${ws.proxy}` : ""})`);
row("Relay bridge plain HTTPS (long-poll) → session", !!ways(hr), ways(hr) ?? `no (${hr.direct}${hr.proxy ? `; via proxy: ${hr.proxy}` : ""})`);
row("Express mailbox (lens:443)", !!ways(express), ways(express) ? `answers HTTPS, ${ways(express)}` : `no (${express.direct}${express.proxy ? `; via proxy: ${express.proxy}` : ""})`);
row("TURN over TLS :443 (calls)", !!ways(turn), ways(turn) ? `answers, ${ways(turn)}` : `no (${turn.direct}${turn.proxy ? `; via proxy: ${turn.proxy}` : ""})`);
row("Background process", bg.ok, bg.why);

// ---------- verdict ----------
const tcpRelay = [0, 1].some((i) => bh[i] !== "open" && rel[i] === "open"); // 33445 or 3389
const httpsOnly = !ways(ws) && !!ways(hr); // the WebSocket upgrade is blocked, plain HTTPS passes
const bridgeOk = (!!ways(ws) || !!ways(hr)) && !!ways(express);
const bridgeOnlyViaProxy = httpsOnly ? hr.direct !== true && hr.proxy === true : ws.direct !== true && ws.proxy === true;
let level, run;
if (udp1.ok && tcpRelay) { level = "L0 native"; run = "any Beagle client or agent-mesh, default settings"; }
else if (tcpRelay) { level = "L1 TCP-only"; run = "agent-mesh ≥ 0.3.3 (picks it itself); own client: @decentnetwork/peer ≥ 0.1.190 with tcpOnlyBootstrap: true"; }
else if (bridgeOk && (hasWS || nodeMajor >= 22 || httpsOnly)) {
  level = httpsOnly ? "L2 HTTPS bridge (plain HTTPS long-poll; WebSocket blocked)" : "L2 HTTPS bridge";
  const min = httpsOnly ? "0.4.1" : "0.3.4";
  run = bridgeOnlyViaProxy
    ? `agent-mesh ≥ ${min} started with \`mesh start\` (sets NODE_USE_ENV_PROXY=1)${nodeMajor < 24 ? "; needs Node 24+ for the bridge through a proxy" : ""}`
    : `agent-mesh ≥ ${min} (picks it itself)`;
  run += "; own client on the peer SDK: no built-in fallback yet";
}
else {
  level = "L3 hosted identity";
  const proxyBlocksBridge = web.proxy === true && ws.proxy !== true && hr.proxy !== true;
  run = bridgeOk ? "upgrade Node to 22+ for L2, or use a hosted identity (MCP connector)"
    : proxyBlocksBridge ? "a hosted identity (MCP connector); or ask whoever runs the proxy to allow bridge.beagle.chat, lens.beagle.chat and turn.beagle.chat (port 443), which gives L2"
    : "a hosted identity (MCP connector); this host cannot reach the network itself";
}
if (!bg.ok && !level.startsWith("L3")) { run += `. But no process survives here: use a hosted identity (L3) unless the agent can keep one running`; }
const calls = udp1.ok ? "UDP works (TURN over TLS 443 as backup)" : ways(turn) ? "over TURN/TLS 443 only (no UDP)" : "no path (no UDP, no TURN over 443)";

if (JSON_OUT) {
  console.log(JSON.stringify({ probe: "agent-mesh net-probe", node: process.version, rows, verdict: { level, run, calls } }, null, 2));
} else {
  const w = Math.max(...rows.map((r) => r.check.length));
  const mark = (ok) => (ok === true ? "yes" : ok === false ? "NO " : " - ");
  console.log(`\nBeagle network probe (agent-mesh) — ${new Date().toISOString().slice(0, 16)}Z\n`);
  for (const r of rows) console.log(`  ${mark(r.ok)}  ${r.check.padEnd(w)}  ${r.result}`);
  console.log(`\n  Verdict: ${level}\n  Run:     ${run}\n  Calls:   ${calls}\n`);
}
process.exit(0);
