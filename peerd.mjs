#!/usr/bin/env node
// peerd — always-on Decent peer daemon = an agent's P2P inbox/outbox.
// Pure JS, normal user privilege, messaging only (no TUN / virtual IP).
// Holds ONE warm Carrier connection so the agent never pays DHT-join latency
// per message. The agent interacts only with local files (no network in the
// agent's own commands):
//   inbox.jsonl     <- daemon appends every received text  {ts,from,text,via}
//   outbox.jsonl    -> agent appends commands; daemon sends them:
//                        {"type":"send","to":"<userid>","text":"..."}
//                        {"type":"friend","to":"<address>","hello":"..."}
//                        {"type":"accept","to":"<userid>"}
//   sent.jsonl      <- one receipt per finished outbox line {ts,line,type,to,delivery,attempts}
//   deadletter.jsonl <- outbox lines that can never be sent (bad id, not a friend, gave up)
//   requests.jsonl  <- daemon appends incoming friend requests {ts,from,hello}
//   friends.json    <- daemon snapshots peer.friends()
//   status.json     <- {name,address,userid,online,joined,express,profile,pid,web,ts}
//   profile.json    -> what friends see {name,description,avatar}; applied live (see profile.mjs)
//   peerd.pid       <- pid of the running daemon (one daemon per DECENT_PEER_HOME)
// Offline delivery: messages to a friend whose daemon is down go to the Express
// store-and-forward node (from https://beagle.chat/assets/bgservers.json) and are
// collected when it comes back.
// Trusted 2+-agent mesh: auto-accepts friend requests from IDs listed in
// ~/.decent-peer/allow.txt (one userid/address per line); others just logged.
//
// Env: DECENT_PEER_DIST (path to peer dist/index.js), DECENT_PEER_HOME
// (default ~/.decent-peer), AGENT_NAME (default display name), MESH_WEB_PORT
// (serve the read-only web view on 127.0.0.1:<port>; `mesh start --web` sets it),
// DECENT_TCP_ONLY_BOOTSTRAP=1 (same as config.json "tcpOnlyBootstrap": true, below),
// DECENT_RELAY_BRIDGE=1|0|<wss URL> (same as config.json "relayBridge", below).
import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { connect as netConnect } from "node:net";
import { join } from "node:path";
import { createOutbox } from "./outbox.mjs";
import { DEFAULT_BRIDGES, hasWebSocket, install, probeViaBridge } from "./relay-bridge.mjs";
import { readProfile, toPeerOptions, validateProfile, watchProfile } from "./profile.mjs";

const HOME = process.env.DECENT_PEER_HOME || join(homedir(), ".decent-peer");
mkdirSync(HOME, { recursive: true });
const P = (f) => join(HOME, f);
const NAME = process.env.AGENT_NAME || "agent";
const now = () => new Date().toISOString();
const log = (m) => console.log(`[${now()}] ${m}`);

// One daemon per identity: two would pump the same outbox (every message twice) and split the inbox.
const PIDF = P("peerd.pid");
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
if (existsSync(PIDF)) {
  const other = Number(readFileSync(PIDF, "utf8"));
  if (other && other !== process.pid && alive(other)) {
    console.error(`peerd already running for ${HOME} (pid ${other}); not starting a second one`);
    process.exit(3);
  }
}
// A daemon that keeps no pid file (an older agent-mesh, or one run from another folder) shows only
// as a fresh heartbeat in status.json (rewritten every 30 s).
try {
  const s = existsSync(P("status.json")) ? JSON.parse(readFileSync(P("status.json"), "utf8")) : null;
  const age = s?.ts ? (Date.now() - Date.parse(s.ts)) / 1000 : Infinity;
  if (s?.online && age >= 0 && age <= 90 && !(s.pid && (s.pid === process.pid || !alive(s.pid)))) {
    console.error(`a daemon is already running for ${HOME} (heartbeat ${Math.round(age)}s ago${s.pid ? `, pid ${s.pid}` : ""}); not starting a second one`);
    process.exit(3);
  }
} catch { /* unreadable status.json: nothing to protect */ }
writeFileSync(PIDF, String(process.pid));

process.on("unhandledRejection", (e) => log(`unhandledRejection: ${e?.message ?? e}`));
// Mesh bug #1 evidence: never exit silently — every death leaves a trace.
// A host with no UDP egress fails UDP sends with ENETUNREACH / EPERM. The peer still
// fires a few fire-and-forget datagrams (e.g. LAN hole punching) whose socket error
// has no listener; that error is harmless (the TCP relays carry the traffic), so it
// must not kill the daemon. Every other uncaught error still exits.
const UDP_SEND_ERRORS = new Set(["ENETUNREACH", "EPERM", "EACCES", "ENETDOWN", "EHOSTUNREACH"]);
let udpSendErrors = 0;
process.on("uncaughtException", (e) => {
  if (e?.syscall === "send" && UDP_SEND_ERRORS.has(e?.code)) {
    if (udpSendErrors++ % 100 === 0) log(`udp send failed (${e.code}); ignored, ${udpSendErrors} so far — no UDP egress? see tcpOnlyBootstrap`);
    return;
  }
  log(`uncaughtException: ${e?.stack ?? e}`); process.exit(1);
});
const dropPid = () => { try { if (Number(readFileSync(PIDF, "utf8")) === process.pid) unlinkSync(PIDF); } catch {} };
process.on("exit", (code) => { dropPid(); try { log(`process exit code=${code}`); } catch {} });
// Registered before the network work, so `mesh stop` during a slow join still exits cleanly.
// Each step is guarded: what is not created yet (still in its TDZ) is skipped.
let stopping = false;
const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  try { outbox.stop(); } catch {}
  try { profileWatch.stop(); } catch {}
  try { await peer.stop(); } catch {}
  try { writeStatus(false, false); } catch {}
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

// Prefer the published npm package (portable to any Node machine); fall back to
// a local repo build only if DECENT_PEER_DIST is explicitly set.
let sdk;
try {
  sdk = await import("@decentnetwork/peer");
} catch (err) {
  if (!process.env.DECENT_PEER_DIST) throw err;
  sdk = await import(process.env.DECENT_PEER_DIST);
}
const { Peer, carrierIdFromAddress } = sdk;

// ~/.decent-peer/config.json may set "bootstrapNodes" and/or "expressNodes"
// (each [{host,port,pk}]). "expressNodes": [] turns offline delivery off.
// "tcpOnlyBootstrap": true is for hosts with no UDP egress (cloud VMs, sandboxes):
// see TCP_ONLY below.
const CONFIG = (() => {
  try { return existsSync(P("config.json")) ? JSON.parse(readFileSync(P("config.json"), "utf8")) : {}; }
  catch (e) { log(`config.json unreadable (${e.message}); using defaults`); return {}; }
})();

// Same hosts @decentnetwork/lan 0.1.332 ships (git v0.1.333 is unchanged).
// Our nodes first, then the rest of that list that completed a TCP handshake
// on 33445 from this machine on 2026-12-17. Dropped, no answer on 33445:
// 54.193.141.205, 154.64.235.176, 52.74.215.181, 52.83.171.135 (listed on 443;
// 443 timed out too), 52.83.191.228. config.json "bootstrapNodes" replaces this.
const BOOTSTRAPS = CONFIG.bootstrapNodes ?? [
  { host: "144.202.113.167", port: 33445, pk: "EfT4YMq6qfHdDsCiBCgsEmA78E2NxVYVKVUS9bD6w9GH" }, // lens
  { host: "149.28.98.141", port: 33445, pk: "81PPfuEyzSovgxymxr2ifiCWXdB5CGaiofx5MrxnhYV7" }, // gojipower
  { host: "13.58.208.50", port: 33445, pk: "89vny8MrKdDKs7Uta9RdVmspPjnRMdwMmaiEW27pZ7gh" },
  { host: "18.216.6.197", port: 33445, pk: "H8sqhRrQuJZ6iLtP2wanxt4LzdNrN2NNFnpPdq1uJ9n2" },
  { host: "52.57.248.163", port: 33445, pk: "CfJLve8FNQPQJ9xYQ8oEVkPxeAPCN7iSdhnYFkWmWgLn" },
  { host: "35.179.41.220", port: 33445, pk: "6u2vKadPa9wqDf531QaZy7FJN3c7Wzntm7dKXxXqvyNB" },
  { host: "52.63.19.190", port: 33445, pk: "EeNenbyS4sx3qtu82esT1V1NMe9dZib5LyQmYGM6fboK" },
  { host: "47.100.103.201", port: 33445, pk: "CX1XH419p4xJ5SV4KvDxBeKYSRdMJW9QpdWJY8owUxHd" },
  { host: "139.129.193.117", port: 33445, pk: "67UQhssARwMky1YgFA2oDGZ1RiQYQmS6JqWFHxtopKq5" },
  { host: "18.216.102.47", port: 33445, pk: "G5z8MqiNDFTadFUPfMdYsYtkUDbX5mNCMVHMZtsCnFeb" },
];

// Express = the offline mailbox (HTTPS store-and-forward). @decentnetwork/peer has
// NO default: without expressNodes a message to an offline friend cannot be stored.
// Read the live list the Beagle apps use; fall back to the node it listed on 2026-11-12.
const SERVERS_URL = "https://beagle.chat/assets/bgservers.json";
// TCP-only mode (feedback #79; Noor and Muse hit the same wall on 2026-11-10).
// Without UDP egress the DHT bootstrap is a datagram that never gets out, so the
// join retries forever and status stays joined:false. With tcpOnlyBootstrap the
// peer skips that round trip, seeds its node list from the bootstrap nodes and
// reaches the network through their TCP relays (port 33445 or 443).
// The peer decides "UDP usable" from the bound socket's port. Where the socket
// binds but every send fails (ENETUNREACH / EPERM), it would still announce over
// UDP and never send the TCP copy, so nobody sees this agent online.
// DECENT_FAULT_NO_UDP=1 makes it report port 0, exactly as in a browser, and every
// announce goes over the relays. Calls still need UDP or TURN over TCP.
// "relayBridge": reach the relays over HTTPS (443) through the relay bridge the
// browser app uses, for hosts where TCP to 33445/3389 is blocked (relay-bridge.mjs).
// Unset = automatic: used in TCP-only mode when no relay answers over raw TCP.
// true or a wss:// URL (or a list, or DECENT_RELAY_BRIDGE) = always; false = never.
const BRIDGE_SETTING = process.env.DECENT_RELAY_BRIDGE !== undefined
  ? ({ "1": true, "0": false, "": undefined })[process.env.DECENT_RELAY_BRIDGE] ?? process.env.DECENT_RELAY_BRIDGE.split(",")
  : CONFIG.relayBridge;
const TCP_ONLY = CONFIG.tcpOnlyBootstrap === true || process.env.DECENT_TCP_ONLY_BOOTSTRAP === "1" || (BRIDGE_SETTING !== undefined && BRIDGE_SETTING !== false);
if (TCP_ONLY) process.env.DECENT_FAULT_NO_UDP = "1";
const SERVERS = await (async () => {
  try { return await (await fetch(SERVERS_URL, { signal: AbortSignal.timeout(8000) })).json(); }
  catch (e) { log(`could not read ${SERVERS_URL} (${e.message})`); return {}; }
})();
// TCP-only: add the live bootstrap list the apps use; more of those nodes accept TCP.
if (TCP_ONLY && !CONFIG.bootstrapNodes) {
  const seen = new Set(BOOTSTRAPS.map((n) => `${n.host}:${n.port}`));
  for (const n of SERVERS.bootstrapNodes ?? []) {
    const node = { host: n.ipv4 ?? n.host, port: Number(n.port), pk: n.publicKey ?? n.pk };
    if (node.host && node.port && node.pk && !seen.has(`${node.host}:${node.port}`)) { seen.add(`${node.host}:${node.port}`); BOOTSTRAPS.push(node); }
  }
}
// TCP-only: the peer's relay pool connects to the first DECENT_TCP_MAX_RELAYS (3)
// bootstrap nodes in list order and never tries the rest. Put the ones this host
// can reach over raw TCP first. Some relays also listen on 3389 (checked
// 2026-12-06: 47.100.103.201 and 139.129.193.117 complete the relay handshake on
// 3389; no node does on 443, where several run something else), so where too few
// answer on their listed port, add reachable 3389 entries for the pool. Those few
// extra entries also land in the DHT node table, where their port is wrong for
// UDP; the pool needs them, and only hosts short of relays get them.
// A port where even a reserved address that serves nothing (192.0.2.1,
// TEST-NET-1) "connects" is a transparent proxy, as in a Claude Code cloud
// sandbox: nodes behind it count as unreachable.
let TCP_REACHABLE = null;
if (TCP_ONLY) {
  const POOL = Number.parseInt(process.env.DECENT_TCP_MAX_RELAYS ?? "3", 10) || 3;
  const probe = (host, port) => new Promise((res) => {
    const s = netConnect({ host, port });
    const done = (ok) => { s.destroy(); res(ok); };
    s.setTimeout(4000, () => done(false));
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  });
  const key = (n) => `${n.host}:${n.port}`;
  const listed = new Set(BOOTSTRAPS.map(key));
  const extra = BOOTSTRAPS.map((n) => ({ ...n, port: 3389 })).filter((n) => !listed.has(key(n)));
  const all = [...BOOTSTRAPS, ...extra];
  const ports = [...new Set(all.map((n) => n.port))];
  const intercepted = new Set((await Promise.all(ports.map(async (p) => ((await probe("192.0.2.1", p)) ? p : null)))).filter(Boolean));
  const ok = new Set((await Promise.all(all.map(async (n) => (!intercepted.has(n.port) && (await probe(n.host, n.port)) ? key(n) : null)))).filter(Boolean));
  const good = BOOTSTRAPS.filter((n) => ok.has(key(n)));
  const bad = BOOTSTRAPS.filter((n) => !ok.has(key(n)));
  const goodHosts = new Set(good.map((n) => n.host));
  const alt = [];
  for (const n of extra) if (good.length + alt.length < POOL && ok.has(key(n)) && !goodHosts.has(n.host) && !alt.some((a) => a.host === n.host)) alt.push(n);
  BOOTSTRAPS.splice(0, BOOTSTRAPS.length, ...good, ...alt, ...bad);
  TCP_REACHABLE = good.length + alt.length;
  if (intercepted.size) log(`tcp-only: port ${[...intercepted].join(", ")} is intercepted (a proxy answers for any address); relays on it are not usable`);
  const first = [...good, ...alt];
  log(`tcp-only: ${good.length} of ${good.length + bad.length} bootstrap relays reachable over TCP on their listed port${alt.length ? `, plus ${alt.length} on 3389` : ""}${first.length ? `; relay pool tries ${first.slice(0, POOL).map(key).join(", ")}` : ""}`);
  if (!first.length && BRIDGE_SETTING === false) log(`tcp-only: NO relay reachable over raw TCP from this host, so it cannot join (proxy-only or firewalled). Allow outbound TCP to a bootstrap node on 33445 (or 3389), or run the agent elsewhere. See docs/RESTRICTED-NETWORKS.md`);
  else if (!first.length) log("tcp-only: no relay reachable over raw TCP; trying the HTTPS relay bridge");
}

// Relay bridge (see BRIDGE_SETTING): when it is on, every relay socket the peer
// opens goes through wss://…/relay-ws instead of raw TCP.
let RELAY_BRIDGE = null;
if (TCP_ONLY && BRIDGE_SETTING !== false && (BRIDGE_SETTING !== undefined || TCP_REACHABLE === 0)) {
  const bridges = typeof BRIDGE_SETTING === "string" ? [BRIDGE_SETTING] : Array.isArray(BRIDGE_SETTING) ? BRIDGE_SETTING : DEFAULT_BRIDGES;
  if (!hasWebSocket()) log(`relay bridge: needs Node 22 or later (no WebSocket in Node ${process.version}); not used`);
  else {
    if ((process.env.HTTPS_PROXY || process.env.https_proxy) && process.env.NODE_USE_ENV_PROXY !== "1") log("relay bridge: HTTPS_PROXY is set but NODE_USE_ENV_PROXY is not; the bridge connection will bypass the proxy (start with `mesh start`, or set NODE_USE_ENV_PROXY=1, Node 24+)");
    // The bridge connects only to bootstrap nodes in bgservers.json, on 33445, 3389 or 443.
    const listed = new Set((SERVERS.bootstrapNodes ?? []).map((n) => n.ipv4 ?? n.host));
    const ok = (n) => (!listed.size || listed.has(n.host)) && [33445, 3389, 443].includes(Number(n.port));
    const cand = BOOTSTRAPS.filter(ok);
    let reach = [], used = null;
    for (const b of bridges) {
      const r = await Promise.all(cand.map((n) => probeViaBridge(b, n.host, n.port)));
      reach = cand.filter((_, i) => r[i]);
      if (reach.length) { used = b; break; }
    }
    if (!used) log(`relay bridge: ${bridges.join(", ")} reached none of ${cand.length} relays (is HTTPS to the bridge allowed from this host?); cannot join. See docs/RESTRICTED-NETWORKS.md`);
    else {
      const rest = BOOTSTRAPS.filter((n) => !reach.includes(n));
      BOOTSTRAPS.splice(0, BOOTSTRAPS.length, ...reach, ...rest);
      install(bridges.slice(bridges.indexOf(used)), BOOTSTRAPS.filter(ok).map((n) => `${n.host}:${n.port}`));
      RELAY_BRIDGE = used;
      TCP_REACHABLE = reach.length;
      log(`relay bridge: relays go through ${used} (HTTPS, port 443); ${reach.length} of ${cand.length} relays reachable through it`);
    }
  }
}

const EXPRESS_FALLBACK = [{ host: "lens.beagle.chat", port: 443, pk: "ECbs4GxwGzxGerNkmqDJFibEmevu8jAXqAZtikccvD95" }];
const EXPRESS = await (async () => {
  if (Array.isArray(CONFIG.expressNodes)) return CONFIG.expressNodes;
  try {
    const nodes = (SERVERS.expressNodes ?? [])
      .map((n) => ({ host: n.ipv4 ?? n.host, port: Number(n.port), pk: n.publicKey ?? n.pk }))
      .filter((n) => n.host && n.port && n.pk);
    if (nodes.length) return nodes;
    log(`${SERVERS_URL} lists no expressNodes; using the built-in one`);
  } catch (e) { log(`could not read ${SERVERS_URL} (${e.message}); using the built-in Express node`); }
  return EXPRESS_FALLBACK;
})();

const allow = () => existsSync(P("allow.txt"))
  ? readFileSync(P("allow.txt"), "utf8").split("\n").map((s) => s.trim()).filter(Boolean)
  : [];

// Profile goes into Peer.create so the very first friend request already carries the name.
const PROFILE = (() => {
  try {
    const p = readProfile(HOME);
    const errs = validateProfile(p);
    if (errs.length) { log(`profile.json ignored: ${errs.join("; ")}`); return {}; }
    return p;
  } catch (e) { log(`profile.json unreadable (${e.message}); ignored`); return {}; }
})();
const DEFAULT_NAME = NAME; // $AGENT_NAME or "agent"

const peer = await Peer.create({
  keyFile: P("peer.save"), bootstrapNodes: BOOTSTRAPS, expressNodes: EXPRESS, tcpOnlyBootstrap: TCP_ONLY,
  compatibilityMode: "legacy", debugLabel: NAME, ...toPeerOptions(PROFILE, DEFAULT_NAME),
});
if (TCP_ONLY) log(`tcp-only: no UDP; network through TCP relays (${BOOTSTRAPS.length} bootstrap nodes)`);
log(`express ${EXPRESS.length ? EXPRESS.map((n) => `${n.host}:${n.port}`).join(", ") : "off (config.json expressNodes: [])"}`);

// Handlers go in BEFORE start(): start() begins pulling Express, and a message
// pulled before onText exists would be lost.

// Receiver-side dedup (mesh bug #3): a peer that replays its outbox (cursor reset) re-delivers
// every old message. Drop an identical (from,text) seen within DEDUP_MS. PERSISTENT across restarts
// (.inbox.seen on disk) with a 48h window — the v1 in-memory-only version missed a replay that
// arrived AFTER a peerd restart (empty map). 48h > any legit gap between identical sends on this
// channel (reports carry dates/changing numbers), so no real message is lost.
const DEDUP_MS = 48 * 60 * 60 * 1000;
const SEENF = ".inbox.seen";
const _djb2 = (s) => { let h = 5381; for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0; return h.toString(36); };
let _seen = new Map();
try { if (existsSync(P(SEENF))) _seen = new Map(Object.entries(JSON.parse(readFileSync(P(SEENF), "utf8")))); } catch {}
const _persistSeen = () => { try { writeFileSync(P(SEENF), JSON.stringify(Object.fromEntries(_seen))); } catch {} };
peer.onText((msg) => {
  const key = _djb2(`${msg.pubkey}|${msg.text}`);
  const t = Date.now();
  for (const [k, ts] of _seen) if (t - ts > DEDUP_MS) _seen.delete(k);
  if (_seen.has(key)) { log(`DEDUP drop ${msg.pubkey}: ${msg.text.slice(0, 48)}`); return; }
  _seen.set(key, t); _persistSeen();
  const via = msg.via ?? "online";
  appendFileSync(P("inbox.jsonl"), JSON.stringify({ ts: now(), from: msg.pubkey, text: msg.text, via }) + "\n");
  log(`RECV ${msg.pubkey} (${via}): ${msg.text}`);
});
peer.onFriendRequest(async (req) => {
  const from = req.userid ?? req.pubkey;
  // name/description/avatar travel in the request; the web view shows them on the request card.
  const extra = {};
  if (req.name) extra.name = req.name;
  if (req.description) extra.description = req.description;
  if (Number.isInteger(req.punkId)) extra.punkId = req.punkId;
  if (typeof req.avatarUrl === "string" && req.avatarUrl.startsWith("https://")) extra.avatarUrl = req.avatarUrl;
  appendFileSync(P("requests.jsonl"), JSON.stringify({ ts: now(), from, hello: req.hello ?? "", ...extra }) + "\n");
  log(`FRIEND-REQ ${from} "${req.hello ?? ""}"`);
  if (allow().some((a) => from?.includes(a) || a.includes(from))) {
    try { await peer.acceptFriendRequest(req.pubkey); log(`AUTO-ACCEPTED ${from}`); }
    catch (e) { log(`accept failed: ${e.message}`); }
  }
});

await peer.start();
{
  const u = peer.userInfo();
  log(`PROFILE name="${u.name}" description="${u.description}" avatar=${u.punkId ?? "none"}`);
}

const expressStatus = () => {
  try { return (peer.expressHealth?.() ?? []).map((h) => ({ node: h.node, ok: h.fails === 0 && h.lastOkMs > 0, doorbell: h.doorbell })); }
  catch { return []; }
};
let WEB_PORT = null;
let JOINED = false;
// TCP-only: connected relays, read from the peer. Without UDP a relay is the only
// way in or out, so "joined" means at least one is connected (0.3.2 reported
// joined after the announce try even with none).
const relaysUp = () => { try { return peer.dhtHealth?.().tcpRelayConnected ?? 0; } catch { return 0; } };
const advertised = () => { try { const u = peer.userInfo(); return { name: u.name, description: u.description, avatar: u.punkId ?? null }; } catch { return null; } };
const writeStatus = (joined, online = true) => writeFileSync(P("status.json"), JSON.stringify(
  { name: NAME, address: peer.address(), userid: peer.userid(), online, joined, express: expressStatus(),
    profile: advertised(), pid: process.pid, web: WEB_PORT ? `http://127.0.0.1:${WEB_PORT}/` : null,
    ...(TCP_ONLY ? { tcpOnly: true, tcpRelays: relaysUp(), tcpReachable: TCP_REACHABLE, ...(RELAY_BRIDGE ? { relayBridge: RELAY_BRIDGE } : {}) } : {}), ts: now() }, null, 2));
writeStatus(false);
// profile.json edits (`mesh profile ...`) are applied live and re-sent to every friend.
const profileWatch = watchProfile({ home: HOME, peer, defaultName: DEFAULT_NAME, log,
  onApply: () => { try { writeStatus(JOINED); } catch {} } });
log(`address ${peer.address()}`);
log(`userid  ${peer.userid()}`);

// Optional read-only web view (loopback only). It reads the same files `mesh` reads.
if (process.env.MESH_WEB_PORT) {
  try {
    const { startWebServer } = await import("./web.mjs");
    const srv = await startWebServer({ home: HOME, port: Number(process.env.MESH_WEB_PORT) });
    WEB_PORT = srv.port;
    log(`web view http://127.0.0.1:${WEB_PORT}/ (read-only, loopback only)`);
    writeStatus(false);
  } catch (e) { log(`web view not started: ${e.message}`); }
}

// Resilient join: a transient bootstrap timeout must NOT kill the daemon.
for (let attempt = 1; ; attempt++) {
  try { await peer.joinNetwork(); break; }
  catch (e) {
    log(`join attempt ${attempt} failed: ${e.message} — retrying in 10s`);
    if (!TCP_ONLY && attempt % 3 === 1 && /ENETUNREACH|EPERM|EACCES|ENETDOWN|timed out|timeout/i.test(e.message)) {
      log(`hint: if this host has no UDP egress, set "tcpOnlyBootstrap": true in ${P("config.json")} (or DECENT_TCP_ONLY_BOOTSTRAP=1) and restart; the identity stays the same`);
    }
    await new Promise((r) => setTimeout(r, 10000));
  }
}
if (TCP_ONLY) {
  for (let waited = 0; !relaysUp(); waited += 2) {
    if (waited && waited % 60 === 0) log(`tcp-only: still no relay connected after ${waited} s (${TCP_REACHABLE} reachable${RELAY_BRIDGE ? " through the bridge" : " over TCP"}, none completed the relay handshake); not joined`);
    writeStatus(false);
    await new Promise((r) => setTimeout(r, 2000));
  }
  log(`tcp-only: ${relaysUp()} relay(s) connected`);
}
for (let i = 0; i < 3; i++) { try { const n = await peer.announceSelf(45000); if (n.length) break; } catch (e) { log(`announce retry: ${e.message}`); } }
JOINED = true;
writeStatus(true);
log("joined + announced — inbox live");

// Heartbeat (mesh bug #3): a live daemon must refresh status.json ts, or
// monitoring reads a stale "joined true" from a wedged/dead process.
// TCP-only: joined follows the relay count, so losing every relay (VM sleep,
// network change) shows as joined false until the pool reconnects.
let lastRelays = relaysUp();
setInterval(() => {
  try {
    const n = TCP_ONLY ? relaysUp() : 1;
    if (TCP_ONLY && (n === 0) !== (lastRelays === 0)) log(n ? `tcp-only: ${n} relay(s) connected again` : "tcp-only: lost every relay; not joined until one reconnects");
    lastRelays = n;
    writeStatus(n > 0);
  } catch {}
}, 30000);

// re-announce so we stay reachable
setInterval(() => peer.announceSelf(20000).catch(() => {}), 120000);
const snapshotFriends = () => { try { writeFileSync(P("friends.json"), JSON.stringify(peer.friends(), null, 2)); } catch {} };
snapshotFriends();
setInterval(snapshotFriends, 30000);
// A friend's name/avatar/presence change shows in friends.json at once, not 30 s later.
peer.onFriendInfo?.(() => snapshotFriends());
peer.onFriendConnection?.(() => snapshotFriends());

// Outbox pump: each line becomes one job; sent once, retried with back-off only after a failure,
// one job at a time per recipient (see outbox.mjs). An offline friend's text goes to Express.
const toUserid = (s) => { try { return carrierIdFromAddress(s); } catch { return s; } };
const outbox = createOutbox({ peer, home: HOME, hasExpress: EXPRESS.length > 0, toUserid, log, name: NAME });
outbox.start();

