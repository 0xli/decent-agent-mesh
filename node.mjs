// node.mjs — one identity (one DECENT_PEER_HOME) on the Decent Network: the
// body of peerd, as a function, so one process can run it once (peerd.mjs, the
// classic one-identity daemon) or once per hosted identity (host.mjs).
//
// Everything an identity owns hangs off its home folder: keypair (peer.save),
// friends, allow.txt, inbox/outbox, profile.json, config.json, status.json.
// Nothing here is per process except caches that are the same for every
// identity on this host (the SDK module, bgservers.json, which relays answer
// over TCP) and the relay bridge's net.connect hook (relay-bridge.mjs), which
// is shared and additive.
//
// This file adds no packet, packet ID or friend rule: each identity calls
// Peer.create with its own keyFile and the same options peerd always passed,
// and auto-accepts only what its own allow.txt lists.
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { connect as netConnect } from "node:net";
import { join } from "node:path";
import { scheduleBackups } from "./backup-scheduler.mjs";
import { HISTORY_MS, SHORT_MS, textKey } from "./inbox-dedup.mjs";
import { checkStartupLock } from "./backup.mjs";
import { createOutbox, pinOutboxStart, OUTBOX_COMMANDS } from "./outbox.mjs";
import { noteGroupText } from "./groups.mjs";
import { attachFileReceive, handleCanary, inlineFileText } from "./commands.mjs";
import { checkKeyFile, mergeMeshFriends, readKeyFile, secureFiles } from "./keyfile.mjs";
import { DEFAULT_BRIDGES, hasWebSocket, install, probeViaBridge } from "./relay-bridge.mjs";
import { readProfile, toPeerOptions, validateProfile, watchProfile } from "./profile.mjs";
// This agent-mesh's version and the outbox commands it runs, in status.json: the `mesh` command
// line refuses a command the running daemon does not know, instead of queueing it into nothing.
const MESH_VERSION = (() => { try { return JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")).version; } catch { return null; } })();

const now = () => new Date().toISOString();
export const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };

// Prefer the published npm package (portable to any Node machine); fall back to
// a local repo build only if DECENT_PEER_DIST is explicitly set.
let sdkP = null;
export const loadSdk = () => (sdkP ??= (async () => {
  try { return await import("@decentnetwork/peer"); }
  catch (err) {
    if (!process.env.DECENT_PEER_DIST) throw err;
    return await import(process.env.DECENT_PEER_DIST);
  }
})());

// Who else runs this home? A live pid in peerd.pid (a one-identity peerd), a
// live host in peerd.host (an identity hosted by host.mjs), or a fresh
// heartbeat in status.json from a daemon that records neither (an older
// agent-mesh, or one run from another folder: status.json is rewritten every
// 30 s). Returns a sentence naming the holder, or null when the home is free.
// `self` is a pid that does not count (this process).
export function homeHolder(home, self = process.pid) {
  const P = (f) => join(home, f);
  try {
    const other = Number(readFileSync(P("peerd.pid"), "utf8"));
    if (other && other !== self && alive(other)) return `peerd already running for ${home} (pid ${other})`;
  } catch { /* no pid file */ }
  try {
    const h = JSON.parse(readFileSync(P("peerd.host"), "utf8"));
    if (h?.pid && h.pid !== self && alive(h.pid)) return `${home} is hosted by the mesh host at ${h.host} (pid ${h.pid}, identity "${h.name}")`;
  } catch { /* no host lock */ }
  try {
    const s = existsSync(P("status.json")) ? JSON.parse(readFileSync(P("status.json"), "utf8")) : null;
    const age = s?.ts ? (Date.now() - Date.parse(s.ts)) / 1000 : Infinity;
    const holder = s?.pid ?? s?.host?.pid;
    if (s?.online && age >= 0 && age <= 90 && !(holder && (holder === self || !alive(holder)))) {
      return `a daemon is already running for ${home} (heartbeat ${Math.round(age)}s ago${holder ? `, pid ${holder}` : ""})`;
    }
  } catch { /* unreadable status.json: nothing to protect */ }
  return null;
}

// Same hosts @decentnetwork/lan 0.1.332 ships (git v0.1.333 is unchanged).
// The daemon connects to the first three and sends through the first of them.
// 13.58.208.50 stays third although it answers badly (2026-12-26): other versions
// have it first, and up to peer 0.1.199 they send there without looking who is on it.
// Our nodes first, then the rest of that list that completed a TCP handshake
// on 33445 from this machine on 2026-12-17. Dropped, no answer on 33445:
// 54.193.141.205, 154.64.235.176, 52.74.215.181, 52.83.171.135 (listed on 443;
// 443 timed out too), 52.83.191.228. config.json "bootstrapNodes" replaces this.
export const DEFAULT_BOOTSTRAPS = Object.freeze([
  { host: "144.202.113.167", port: 33445, pk: "EfT4YMq6qfHdDsCiBCgsEmA78E2NxVYVKVUS9bD6w9GH" }, // lens
  { host: "149.28.98.141", port: 33445, pk: "81PPfuEyzSovgxymxr2ifiCWXdB5CGaiofx5MrxnhYV7" }, // gojipower
  { host: "13.58.208.50", port: 33445, pk: "89vny8MrKdDKs7Uta9RdVmspPjnRMdwMmaiEW27pZ7gh" },
  { host: "18.216.102.47", port: 33445, pk: "G5z8MqiNDFTadFUPfMdYsYtkUDbX5mNCMVHMZtsCnFeb" },
  { host: "18.216.6.197", port: 33445, pk: "H8sqhRrQuJZ6iLtP2wanxt4LzdNrN2NNFnpPdq1uJ9n2" },
  { host: "52.57.248.163", port: 33445, pk: "CfJLve8FNQPQJ9xYQ8oEVkPxeAPCN7iSdhnYFkWmWgLn" },
  { host: "35.179.41.220", port: 33445, pk: "6u2vKadPa9wqDf531QaZy7FJN3c7Wzntm7dKXxXqvyNB" },
  { host: "52.63.19.190", port: 33445, pk: "EeNenbyS4sx3qtu82esT1V1NMe9dZib5LyQmYGM6fboK" },
  { host: "47.100.103.201", port: 33445, pk: "CX1XH419p4xJ5SV4KvDxBeKYSRdMJW9QpdWJY8owUxHd" },
  { host: "139.129.193.117", port: 33445, pk: "67UQhssARwMky1YgFA2oDGZ1RiQYQmS6JqWFHxtopKq5" },
].map((n) => Object.freeze(n)));

// Express = the offline mailbox (HTTPS store-and-forward). @decentnetwork/peer has
// NO default: without expressNodes a message to an offline friend cannot be stored.
// Read the live list the Beagle apps use; fall back to the node it listed on 2026-11-12.
const SERVERS_URL = "https://beagle.chat/assets/bgservers.json";
export const EXPRESS_FALLBACK = [{ host: "lens.beagle.chat", port: 443, pk: "ECbs4GxwGzxGerNkmqDJFibEmevu8jAXqAZtikccvD95" }];
// One read per 10 minutes for every identity in this process (it is the same file for all).
const CACHE_MS = 10 * 60_000;
let serversCache = null;
export function readServers() {
  if (!serversCache || Date.now() - serversCache.at > CACHE_MS) {
    serversCache = { at: Date.now(), p: (async () => {
      try { return { data: await (await fetch(SERVERS_URL, { signal: AbortSignal.timeout(8000) })).json() }; }
      catch (e) { return { data: {}, error: e.message }; }
    })() };
  }
  return serversCache.p;
}

// Which relays answer over raw TCP from this host: the same for every identity
// with the same bootstrap list, so it is probed once per 10 minutes per list.
const tcpProbeCache = new Map();
function probeTcp(BOOTSTRAPS, POOL) {
  const k = JSON.stringify([POOL, BOOTSTRAPS.map((n) => `${n.host}:${n.port}`)]);
  const hit = tcpProbeCache.get(k);
  if (hit && Date.now() - hit.at <= CACHE_MS) return hit.p;
  const p = (async () => {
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
    return { extra, intercepted: [...intercepted], ok: [...ok] };
  })();
  tcpProbeCache.set(k, { at: Date.now(), p });
  return p;
}

export function attachTextReceiver({ peer, home, log }) {
  const P = (f) => join(home, f);
    // Retain the old hash history for burst detection and stable IDs for retries.
    const DEDUP_MS = HISTORY_MS;
    const SEENF = ".inbox.seen";
    let _seen = new Map();
    try { if (existsSync(P(SEENF))) _seen = new Map(Object.entries(JSON.parse(readFileSync(P(SEENF), "utf8")))); } catch {}
    // Recover committed rows if a crash or failed seen-file write preceded the mark.
    try {
      for (const line of readFileSync(P("inbox.jsonl"), "utf8").split("\n")) {
        try {
          const row = JSON.parse(line), d = row._dedup;
          if (d && Number.isFinite(d.at) && Date.now() - d.at <= DEDUP_MS)
            for (const k of d.keys) _seen.set(k, Math.max(_seen.get(k) ?? 0, d.at));
        } catch {}
      }
    } catch {}
    const _persistSeen = (seen) => {
      const temp = P(`${SEENF}.tmp`);
      writeFileSync(temp, JSON.stringify(Object.fromEntries(seen)));
      renameSync(temp, P(SEENF));
    };
    // An offline (Express) message is deleted from the relay only after this
    // handler returns (peer >= 0.1.196): a store that fails must THROW, so the
    // relay keeps it and hands it over again (same msg.offlineId). So: write
    // the inbox line first, mark it seen only after, and never swallow a
    // failed write.
    peer.onText((msg) => {
      // canary.sh traffic: answered or recorded in canary.jsonl, never in the inbox.
      if (handleCanary({ peer, home, msg, log })) return;
      const key = textKey(msg.pubkey, msg.text);
      const deliveryKey = msg.deliveryId ? `d:${msg.deliveryId}` : undefined;
      const legacyDeliveryKey = msg.deliveryId ? `d:${msg.pubkey}:${msg.deliveryId}` : undefined;
      const offlineKey = msg.offlineId ? `o:${msg.offlineId}` : undefined;
      const replayKey = `r:${msg.pubkey}`;
      const t = Date.now();
      for (const [k, ts] of _seen) if (t - ts > DEDUP_MS) _seen.delete(k);
      const old = _seen.has(key);
      const recent = old && t - _seen.get(key) <= SHORT_MS;
      if ((offlineKey && _seen.has(offlineKey)) || (deliveryKey && (_seen.has(deliveryKey) || _seen.has(legacyDeliveryKey)))) {
        log(`DEDUP drop ${msg.pubkey}: ${msg.text.slice(0, 48)}`); return;
      }
      // A replay can admit its first old text; subsequent old texts from the
      // sender are dropped until there has been a 10-second quiet period.
      const replay = old && !recent && t - (_seen.get(replayKey) ?? -Infinity) < 10_000;
      if (recent || replay) {
        const next = new Map(_seen);
        if (offlineKey) next.set(offlineKey, t);
        if (deliveryKey) next.set(deliveryKey, t);
        if (replay) next.set(replayKey, t);
        if (offlineKey || deliveryKey || replay) { _persistSeen(next); _seen = next; }
        log(`DEDUP drop ${msg.pubkey}: ${msg.text.slice(0, 48)}`); return;
      }
      try {
        const via = msg.via ?? "online";
        // A picture a Beagle group relays as text ("Name: {"fileName":…,"data":"<base64>"}") goes to
        // downloads/ like a direct file; the inbox gets "Name: [image] x.jpg (N bytes) saved to <path>".
        const f = inlineFileText({ home, from: msg.pubkey, text: msg.text, log });
        const text = f ? f.text : msg.text;
        appendFileSync(P("inbox.jsonl"), JSON.stringify({ ts: now(), from: msg.pubkey, text, via, ...(f?.file ? { file: f.file } : {}), _dedup: { at: t, keys: [key, offlineKey, deliveryKey, old && replayKey].filter(Boolean) } }) + "\n");
        log(`RECV ${msg.pubkey} (${via}): ${text}`);
        // A group shows itself by what it relays (groups.mjs): files to it then go the group's way.
        try { const how = noteGroupText(home, msg.pubkey, msg.text); if (how) log(`GROUP ${msg.pubkey}: remembered as a group (${how})`); }
        catch (e) { log(`GROUP ${msg.pubkey}: not remembered: ${e?.message ?? e}`); }
      } catch (e) {
        log(`RECV from ${msg?.pubkey} not stored: ${e?.message ?? e}${msg.via === "offline" ? " (stays on the relay, retried)" : ""}`);
        throw e;
      }
      _seen.set(key, t);
      if (old) _seen.set(replayKey, t);
      if (offlineKey) _seen.set(offlineKey, t);
      if (deliveryKey) _seen.set(deliveryKey, t);
      try { _persistSeen(_seen); } catch {}
    });
}

/**
 * One identity. createNode() does nothing until start().
 *
 * @param {object} o
 * @param {string} o.home         the identity's folder (DECENT_PEER_HOME)
 * @param {string} o.name         default display name (AGENT_NAME); profile.json wins
 * @param {(m:string)=>void} o.log
 * @param {object} [o.env]        where DECENT_TCP_ONLY_BOOTSTRAP / DECENT_RELAY_BRIDGE /
 *                                DECENT_TCP_MAX_RELAYS are read (default process.env)
 * @param {number|null} [o.webPort] serve the read-only web view on 127.0.0.1:<port>
 * @param {boolean} [o.processNoUdp] TCP-only also sets DECENT_FAULT_NO_UDP=1 for the
 *                                whole process (the one-identity daemon, as before).
 *                                A host leaves it off: tcpOnlyBootstrap does it per Peer.
 * @param {object|null} [o.hosted] {pid, dir, name}: this identity runs inside a mesh
 *                                host; status.json then names the host instead of a pid.
 */
export function createNode({ home, name, log, env = process.env, webPort = null, processNoUdp = false, hosted = null }) {
  const P = (f) => join(home, f);
  const NAME = name;
  let stopped = false;
  let peer = null, outbox = null, profileWatch = null, web = null, backupScheduler = null;
  const timers = [];
  const wakers = new Set();
  // A sleep that ends at once when the node is stopped (start() then returns).
  const sleep = (ms) => new Promise((r) => {
    const t = setTimeout(() => { wakers.delete(w); r(); }, ms);
    const w = () => { clearTimeout(t); r(); };
    wakers.add(w);
  });
  const every = (ms, fn) => { timers.push(setInterval(() => { try { fn(); } catch (e) { log(`timer error: ${e?.message ?? e}`); } }, ms)); };

  let TCP_ONLY = false, TCP_REACHABLE = null, RELAY_BRIDGE = null, RELAY_BRIDGE_VIA = null, WEB_PORT = null, JOINED = false, EXPRESS = [];
  let MAILBOX_ONLY = false; // not joined, but Express (the mailbox) and the outbox run; see startMailbox()
  const expressStatus = () => {
    try { return (peer.expressHealth?.() ?? []).map((h) => ({ node: h.node, ok: h.fails === 0 && h.lastOkMs > 0, doorbell: h.doorbell })); }
    catch { return []; }
  };
  // TCP-only: connected relays, read from the peer. Without UDP a relay is the only
  // way in or out, so "joined" means at least one is connected (0.3.2 reported
  // joined after the announce try even with none).
  const relaysUp = () => { try { return peer.dhtHealth?.().tcpRelayConnected ?? 0; } catch { return 0; } };
  const advertised = () => { try { const u = peer.userInfo(); return { name: u.name, description: u.description, avatar: u.punkId ?? null }; } catch { return null; } };
  const writeStatus = (joined, online = true) => writeFileSync(P("status.json"), JSON.stringify(
    { name: NAME, version: MESH_VERSION, commands: OUTBOX_COMMANDS, address: peer.address(), userid: peer.userid(), online, joined, ...(!joined && MAILBOX_ONLY && online ? { mailboxOnly: true } : {}), express: expressStatus(),
      profile: advertised(), ...(hosted ? { host: hosted } : { pid: process.pid }), web: WEB_PORT ? `http://127.0.0.1:${WEB_PORT}/` : null,
      ...(TCP_ONLY ? { tcpOnly: true, tcpRelays: relaysUp(), tcpReachable: TCP_REACHABLE, ...(RELAY_BRIDGE ? { relayBridge: RELAY_BRIDGE, relayBridgeVia: RELAY_BRIDGE_VIA } : {}) } : {}), ts: now() }, null, 2));

  async function start() {
    await checkStartupLock(home);
    backupScheduler = scheduleBackups({ home, log });
    // The key file first: never let the SDK make a new identity while the old key may
    // still be here under another name (peer.save.prev, .bak-*), or when peer.save is
    // damaged (the SDK replaces a key file that is not JSON). Throws with how to restore.
    const key = checkKeyFile(home);
    secureFiles(home);
    if (key.exists) {
      // Friends made in a `mesh start --via` session (peer.save.mesh.json) that the local
      // friend store does not have yet. Before Peer.create, which reads the store.
      try {
        const n = mergeMeshFriends(home, readKeyFile(P("peer.save")).publicKey);
        if (n) log(`${n} friend(s) from the last --via session added to the local friend store`);
      } catch (e) { log(`friends from the last --via session not added (${e.message})`); }
    }
    // The outbox starts after the join (or the mailbox fallback); fix its first-run
    // start now so commands written in between are sent (peerd.mjs does it even earlier).
    try { pinOutboxStart(home, log); } catch (e) { log(`outbox: could not pin its start (${e.message})`); }
    const { Peer, carrierIdFromAddress } = await loadSdk();
    if (stopped) return;

    // <home>/config.json may set "bootstrapNodes" and/or "expressNodes"
    // (each [{host,port,pk}]). "expressNodes": [] turns offline delivery off.
    // "tcpOnlyBootstrap": true is for hosts with no UDP egress (cloud VMs, sandboxes):
    // see TCP_ONLY below.
    const CONFIG = (() => {
      try { return existsSync(P("config.json")) ? JSON.parse(readFileSync(P("config.json"), "utf8")) : {}; }
      catch (e) { log(`config.json unreadable (${e.message}); using defaults`); return {}; }
    })();
    const BOOTSTRAPS = CONFIG.bootstrapNodes ? [...CONFIG.bootstrapNodes] : DEFAULT_BOOTSTRAPS.map((n) => ({ ...n }));

    // TCP-only mode (feedback #79; Noor and Muse hit the same wall on 2026-11-10).
    // Without UDP egress the DHT bootstrap is a datagram that never gets out, so the
    // join retries forever and status stays joined:false. With tcpOnlyBootstrap the
    // peer skips that round trip, seeds its node list from the bootstrap nodes and
    // reaches the network through their TCP relays (port 33445 or 443).
    // The peer decides "UDP usable" from the bound socket's port. Where the socket
    // binds but every send fails (ENETUNREACH / EPERM), it would still announce over
    // UDP and never send the TCP copy, so nobody sees this agent online.
    // tcpOnlyBootstrap (peer 0.1.194+) makes this Peer report UDP port 0 at those
    // send sites, exactly as in a browser, so every announce goes over the relays.
    // The one-identity daemon also sets DECENT_FAULT_NO_UDP=1 (the process-wide
    // switch it used before peer had the option); a host must not, as it would
    // turn UDP off for every identity in the process. Calls still need UDP or TURN over TCP.
    // "relayBridge": reach the relays over HTTPS (443) through the relay bridge the
    // browser app uses, for hosts where TCP to 33445/3389 is blocked (relay-bridge.mjs).
    // Unset = automatic: used in TCP-only mode when no relay answers over raw TCP.
    // true or a wss:// URL (or a list, or DECENT_RELAY_BRIDGE) = always; false = never.
    const BRIDGE_SETTING = env.DECENT_RELAY_BRIDGE !== undefined
      ? ({ "1": true, "0": false, "": undefined })[env.DECENT_RELAY_BRIDGE] ?? env.DECENT_RELAY_BRIDGE.split(",")
      : CONFIG.relayBridge;
    TCP_ONLY = CONFIG.tcpOnlyBootstrap === true || env.DECENT_TCP_ONLY_BOOTSTRAP === "1" || (BRIDGE_SETTING !== undefined && BRIDGE_SETTING !== false);
    if (TCP_ONLY && processNoUdp) process.env.DECENT_FAULT_NO_UDP = "1";
    const servers = await readServers();
    if (stopped) return;
    if (servers.error) log(`could not read ${SERVERS_URL} (${servers.error})`);
    const SERVERS = servers.data;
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
    if (TCP_ONLY) {
      const POOL = Number.parseInt(env.DECENT_TCP_MAX_RELAYS ?? "3", 10) || 3;
      const key = (n) => `${n.host}:${n.port}`;
      const r = await probeTcp(BOOTSTRAPS, POOL);
      if (stopped) return;
      const ok = new Set(r.ok);
      const good = BOOTSTRAPS.filter((n) => ok.has(key(n)));
      const bad = BOOTSTRAPS.filter((n) => !ok.has(key(n)));
      const goodHosts = new Set(good.map((n) => n.host));
      const alt = [];
      for (const n of r.extra) if (good.length + alt.length < POOL && ok.has(key(n)) && !goodHosts.has(n.host) && !alt.some((a) => a.host === n.host)) alt.push(n);
      BOOTSTRAPS.splice(0, BOOTSTRAPS.length, ...good, ...alt, ...bad);
      TCP_REACHABLE = good.length + alt.length;
      if (r.intercepted.length) log(`tcp-only: port ${r.intercepted.join(", ")} is intercepted (a proxy answers for any address); relays on it are not usable`);
      const first = [...good, ...alt];
      log(`tcp-only: ${good.length} of ${good.length + bad.length} bootstrap relays reachable over TCP on their listed port${alt.length ? `, plus ${alt.length} on 3389` : ""}${first.length ? `; relay pool tries ${first.slice(0, POOL).map(key).join(", ")}` : ""}`);
      if (!first.length && BRIDGE_SETTING === false) log(`tcp-only: NO relay reachable over raw TCP from this host, so it cannot join (proxy-only or firewalled). Allow outbound TCP to a bootstrap node on 33445 (or 3389), or run the agent elsewhere. See docs/RESTRICTED-NETWORKS.md`);
      else if (!first.length) log("tcp-only: no relay reachable over raw TCP; trying the HTTPS relay bridge");
    }

    // Relay bridge (see BRIDGE_SETTING): when it is on, every relay socket the peer
    // opens goes through wss://…/relay-ws (or plain HTTPS …/relay where a proxy blocks
    // the WebSocket upgrade) instead of raw TCP. The net.connect hook is
    // per process and keyed by relay host:port; each identity adds its own relays.
    if (TCP_ONLY && BRIDGE_SETTING !== false && (BRIDGE_SETTING !== undefined || TCP_REACHABLE === 0)) {
      const bridges = typeof BRIDGE_SETTING === "string" ? [BRIDGE_SETTING] : Array.isArray(BRIDGE_SETTING) ? BRIDGE_SETTING : DEFAULT_BRIDGES;
      if (!hasWebSocket()) log(`relay bridge: no WebSocket in Node ${process.version} (Node 22+ has it); trying the bridge over plain HTTPS only`);
      if ((process.env.HTTPS_PROXY || process.env.https_proxy) && process.env.NODE_USE_ENV_PROXY !== "1") log("relay bridge: HTTPS_PROXY is set but NODE_USE_ENV_PROXY is not; the bridge connection will bypass the proxy (start with `mesh start`, or set NODE_USE_ENV_PROXY=1, Node 24+)");
      // The bridge connects only to bootstrap nodes in bgservers.json, on 33445, 3389 or 443.
      const listed = new Set((SERVERS.bootstrapNodes ?? []).map((n) => n.ipv4 ?? n.host));
      const ok = (n) => (!listed.size || listed.has(n.host)) && [33445, 3389, 443].includes(Number(n.port));
      const cand = BOOTSTRAPS.filter(ok);
      let reach = [], used = null, via = null;
      for (const b of bridges) {
        const r = await Promise.all(cand.map((n) => probeViaBridge(b, n.host, n.port)));
        if (stopped) return;
        reach = cand.filter((_, i) => r[i]);
        // "ws", or "https" when the WebSocket upgrade is blocked (a proxy) and
        // plain HTTPS long-poll reaches the bridge instead (relay-bridge.mjs).
        if (reach.length) { used = b; via = r.includes("ws") ? "ws" : "https"; break; }
      }
      if (!used) log(`relay bridge: ${bridges.join(", ")} reached none of ${cand.length} relays (is HTTPS to the bridge allowed from this host?); cannot join. See docs/RESTRICTED-NETWORKS.md`);
      else {
        const rest = BOOTSTRAPS.filter((n) => !reach.includes(n));
        BOOTSTRAPS.splice(0, BOOTSTRAPS.length, ...reach, ...rest);
        install(bridges.slice(bridges.indexOf(used)), BOOTSTRAPS.filter(ok).map((n) => `${n.host}:${n.port}`));
        RELAY_BRIDGE = used; RELAY_BRIDGE_VIA = via;
        TCP_REACHABLE = reach.length;
        log(`relay bridge: relays go through ${used} (${via === "https" ? "plain HTTPS long-poll, port 443: the WebSocket upgrade is blocked here" : "WebSocket over HTTPS, port 443"}); ${reach.length} of ${cand.length} relays reachable through it`);
      }
    }

    EXPRESS = (() => {
      if (Array.isArray(CONFIG.expressNodes)) return CONFIG.expressNodes;
      const nodes = (SERVERS.expressNodes ?? [])
        .map((n) => ({ host: n.ipv4 ?? n.host, port: Number(n.port), pk: n.publicKey ?? n.pk }))
        .filter((n) => n.host && n.port && n.pk);
      if (nodes.length) return nodes;
      if (!servers.error) log(`${SERVERS_URL} lists no expressNodes; using the built-in one`);
      return EXPRESS_FALLBACK;
    })();

    const allow = () => existsSync(P("allow.txt"))
      ? readFileSync(P("allow.txt"), "utf8").split("\n").map((s) => s.trim()).filter(Boolean)
      : [];

    // Profile goes into Peer.create so the very first friend request already carries the name.
    const PROFILE = (() => {
      try {
        const p = readProfile(home);
        const errs = validateProfile(p);
        if (errs.length) { log(`profile.json ignored: ${errs.join("; ")}`); return {}; }
        return p;
      } catch (e) { log(`profile.json unreadable (${e.message}); ignored`); return {}; }
    })();
    const DEFAULT_NAME = NAME; // $AGENT_NAME or "agent" (a hosted identity: its name)

    peer = await Peer.create({
      keyFile: P("peer.save"), bootstrapNodes: BOOTSTRAPS, expressNodes: EXPRESS, tcpOnlyBootstrap: TCP_ONLY,
      compatibilityMode: "legacy", debugLabel: NAME, ...toPeerOptions(PROFILE, DEFAULT_NAME),
      // "the app and its version" (manual: carrier-messaging.md, app_version), e.g. "agent-mesh-0.4.11".
      // A sender reads it to know this program saves the files it receives (from 0.4.5 on).
      // Hosted --via sessions (memnode.mjs) keep the SDK default: they save no files.
      ...(MESH_VERSION ? { appVersion: `agent-mesh-${MESH_VERSION}` } : {}),
    });
    if (stopped) { await peer.stop().catch(() => {}); return; }
    if (TCP_ONLY) log(`tcp-only: no UDP; network through TCP relays (${BOOTSTRAPS.length} bootstrap nodes)`);
    log(`express ${EXPRESS.length ? EXPRESS.map((n) => `${n.host}:${n.port}`).join(", ") : "off (config.json expressNodes: [])"}`);

    // Handlers go in BEFORE start(): start() begins pulling Express, and a message
    // pulled before onText exists would be lost.

    attachTextReceiver({ peer, home, log });
    // Files from friends -> downloads/ + an inbox line (commands.mjs).
    attachFileReceive({ peer, home, log });
    // Same rule as onText: the request is stored (requests.jsonl) before this
    // returns, and a failed write throws. The auto-accept is network work, so
    // it runs after, without holding the relay's delete.
    peer.onFriendRequest((req) => {
      try {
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
          peer.acceptFriendRequest(req.pubkey).then(
            () => log(`AUTO-ACCEPTED ${from}`),
            (e) => log(`accept failed: ${e?.message ?? e}`));
        }
      } catch (e) {
        log(`friend request not stored: ${e?.message ?? e}`);
        throw e;
      }
    });

    await peer.start();
    if (stopped) return;
    {
      const u = peer.userInfo();
      log(`PROFILE name="${u.name}" description="${u.description}" avatar=${u.punkId ?? "none"}`);
    }

    writeStatus(false);
    // profile.json edits (`mesh profile ...`) are applied live and re-sent to every friend.
    profileWatch = watchProfile({ home, peer, defaultName: DEFAULT_NAME, log,
      onApply: () => { try { writeStatus(JOINED); } catch {} } });
    log(`address ${peer.address()}`);
    log(`userid  ${peer.userid()}`);

    // Optional read-only web view (loopback only). It reads the same files `mesh` reads.
    if (webPort) {
      try {
        const { startWebServer } = await import("./web.mjs");
        web = await startWebServer({ home, port: Number(webPort) });
        WEB_PORT = web.port;
        log(`web view http://127.0.0.1:${WEB_PORT}/ (read-only, loopback only)`);
        if (stopped) return;
        writeStatus(false);
      } catch (e) { log(`web view not started: ${e.message}`); }
    }

    // The outbox (friend requests, messages, accepts) and the friends snapshot.
    // Started once: in mailbox-only mode before the join, otherwise right after it.
    const toUserid = (s) => { try { return carrierIdFromAddress(s); } catch { return s; } };
    const snapshotFriends = () => { try { const friends = peer.friends(); backupScheduler?.observeFriends(friends.length); writeFileSync(P("friends.json.tmp-" + process.pid), JSON.stringify(friends, null, 2)); renameSync(P("friends.json.tmp-" + process.pid), P("friends.json")); } catch {} };
    // Outbox pump: each line becomes one job; sent once, retried with back-off only after a failure,
    // one job at a time per recipient (see outbox.mjs). An offline friend's text goes to Express.
    // Until it starts it only answers `mesh withdraw`.
    outbox = createOutbox({ peer, home, hasExpress: EXPRESS.length > 0, toUserid, log, name: NAME });
    outbox.hold();
    let pumping = false;
    const startOutbox = () => {
      if (pumping || stopped) return;
      pumping = true;
      snapshotFriends();
      every(30000, snapshotFriends);
      // A friend's name/avatar/presence change shows in friends.json at once, not 30 s later.
      peer.onFriendInfo?.(() => { if (!stopped) snapshotFriends(); });
      peer.onFriendConnection?.(() => { if (!stopped) snapshotFriends(); });
      outbox.start();
    };

    // Mailbox-only mode. A host that cannot join (no UDP, no relay over TCP, the
    // bridge blocked too: a Gemini sandbox, 2026-12-18) can still reach Express
    // over plain HTTPS. The SDK starts its Express pull loop only inside
    // joinNetwork(), so without this nothing was ever pulled and `mesh friend` /
    // `mesh send` only grew outbox.jsonl. Now, when the join has not finished in
    // MAILBOX_AFTER_MS (at once if no relay is reachable at all), Express is
    // pulled and the outbox runs: a friend request goes out by Express (the SDK
    // posts it there when it finds no onion route), a message to a friend by
    // Express (the friend is offline to us), and incoming requests and messages
    // are pulled on the usual interval. The join keeps retrying; once it
    // succeeds the normal path takes over with the same outbox. Express needs
    // only our keypair and the Express node's key, no DHT. Nothing else changes:
    // no packet, no friend rule. A normal start, which joins within seconds, is
    // unchanged (its outbox still starts after the join).
    const MAILBOX_AFTER_MS = Number(env.DECENT_MAILBOX_AFTER_MS ?? 45_000);
    const startMailbox = (why) => {
      if (stopped || JOINED || MAILBOX_ONLY) return;
      if (!EXPRESS.length) { log(`not joined (${why}); no Express node configured, so nothing can be sent or received until the join succeeds`); return; }
      MAILBOX_ONLY = true;
      // The SDK has no public "start the mailbox without joining" call yet; this
      // seam starts exactly the loop joinNetwork() would (pull + doorbell).
      if (typeof peer._testStartExpressLoops === "function") peer._testStartExpressLoops();
      else log("mailbox-only: this @decentnetwork/peer cannot pull Express before joining; incoming mail waits for the join");
      startOutbox();
      log(`not joined (${why}): MAILBOX ONLY — friend requests, messages and accepts go through Express (${EXPRESS.map((n) => `${n.host}:${n.port}`).join(", ")}) and incoming mail is pulled from it; still trying to join`);
      writeStatus(false);
      every(30000, () => { if (!JOINED) writeStatus(false); });
    };
    if (TCP_ONLY && TCP_REACHABLE === 0) startMailbox("no relay reachable from this host");
    else timers.push(setTimeout(() => startMailbox(`no join after ${Math.round(MAILBOX_AFTER_MS / 1000)} s`), MAILBOX_AFTER_MS));

    // Resilient join: a transient bootstrap timeout must NOT kill the daemon.
    for (let attempt = 1; !stopped; attempt++) {
      try { await peer.joinNetwork(); break; }
      catch (e) {
        if (stopped) return;
        log(`join attempt ${attempt} failed: ${e.message} — retrying in 10s`);
        if (!TCP_ONLY && attempt % 3 === 1 && /ENETUNREACH|EPERM|EACCES|ENETDOWN|timed out|timeout/i.test(e.message)) {
          log(`hint: if this host has no UDP egress, set "tcpOnlyBootstrap": true in ${P("config.json")} (or DECENT_TCP_ONLY_BOOTSTRAP=1) and restart; the identity stays the same`);
        }
        await sleep(10000);
      }
    }
    if (stopped) return;
    if (TCP_ONLY) {
      for (let waited = 0; !relaysUp() && !stopped; waited += 2) {
        if (waited && waited % 60 === 0) log(`tcp-only: still no relay connected after ${waited} s (${TCP_REACHABLE} reachable${RELAY_BRIDGE ? " through the bridge" : " over TCP"}, none completed the relay handshake); not joined`);
        writeStatus(false);
        await sleep(2000);
      }
      if (stopped) return;
      log(`tcp-only: ${relaysUp()} relay(s) connected`);
    }
    for (let i = 0; i < 3 && !stopped; i++) { try { const n = await peer.announceSelf(45000); if (n.length) break; } catch (e) { log(`announce retry: ${e.message}`); } }
    if (stopped) return;
    JOINED = true;
    writeStatus(true);
    log(MAILBOX_ONLY ? "joined + announced — inbox live (mailbox-only mode ends)" : "joined + announced — inbox live");

    // Heartbeat (mesh bug #3): a live daemon must refresh status.json ts, or
    // monitoring reads a stale "joined true" from a wedged/dead process.
    // TCP-only: joined follows the relay count, so losing every relay (VM sleep,
    // network change) shows as joined false until the pool reconnects.
    let lastRelays = relaysUp();
    every(30000, () => {
      const n = TCP_ONLY ? relaysUp() : 1;
      if (TCP_ONLY && (n === 0) !== (lastRelays === 0)) log(n ? `tcp-only: ${n} relay(s) connected again` : "tcp-only: lost every relay; not joined until one reconnects");
      lastRelays = n;
      writeStatus(n > 0);
    });

    // re-announce so we stay reachable
    every(120000, () => { peer.announceSelf(20000).catch(() => {}); });
    startOutbox();
  }

  // Stop this identity only: its timers, outbox, profile watch, web view and Peer
  // (UDP socket, relays). Safe at any point of start(), and more than once.
  let stopP = null;
  function stop() {
    if (stopP) return stopP;
    stopped = true;
    for (const w of wakers) w();
    wakers.clear();
    stopP = (async () => {
      for (const t of timers) clearInterval(t); // also clears the mailbox timeout
      try { await backupScheduler?.stop(); } catch {}
      try { outbox?.stop(); } catch {}
      try { profileWatch?.stop(); } catch {}
      try { await web?.close(); } catch {}
      try { await peer?.stop(); } catch {}
      try { if (peer) writeStatus(false, false); } catch {}
    })();
    return stopP;
  }

  return {
    start, stop,
    get joined() { return JOINED; },
    get stopped() { return stopped; },
    userid: () => { try { return peer?.userid() ?? null; } catch { return null; } },
    address: () => { try { return peer?.address() ?? null; } catch { return null; } },
  };
}
